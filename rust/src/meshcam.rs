//! Machining on large cached meshes, for the native core only.
//!
//! An operation on a large STL refers to the cached mesh by a handle instead of carrying its
//! triangles: {"mesh_cache", "faces", "model_origin_mm", "model_axes", "limit_to_faces"}. The
//! selected faces are loaded in the setup frame and indexed on a uniform XY grid, so a drop
//! test or a projected line only visits the triangles near it. Mesh roughing builds its target
//! heightfield natively and clears it level by level; radial, spiral and steep/shallow
//! finishing project lines onto the surface with the same ball contact and swept-lift checks
//! as the recipe library, computed on all cores. Equidistant, scallop and rest-corner finishing
//! run their recipe planners on the selected faces loaded from the cache.
use crate::{bigmesh, methods::merge, methods::report_progress, surface, Result};
use serde_json::{json, Value};
use std::f64::consts::PI;

/// Cutter locations one native operation may produce.
pub const MAX_MOVES: usize = 3_000_000;
/// Cells along X or Y of a native roughing heightfield.
pub const MAX_GRID: usize = 2000;
/// Methods that accept a cached-mesh handle.
pub const METHODS: [&str; 9] = [
    "mesh_rough",
    "mesh_adaptive",
    "mesh_radial",
    "mesh_spiral",
    "mesh_trace",
    "mesh_steep_shallow",
    "surface_equidistant",
    "mesh_scallop",
    "mesh_rest_corner",
];
/// How many times the inline budgets the recipe planners get on a cached mesh: size budgets
/// (refined triangles, grid nodes, cutter locations), which bound memory, and contact-test
/// budgets, which only bound time on the desktop.
const FACET_PLANNER_SCALE: usize = 50;
const FACET_PLANNER_WORK: usize = 1000;
/// Methods planned by the recipe planners on the selected faces alone.
const FACET_PLANNERS: [&str; 3] = ["surface_equidistant", "mesh_scallop", "mesh_rest_corner"];

type P = [f64; 3];
type Tri = [P; 3];

/// The mesh handle of a job, if its geometry refers to the cache.
pub fn handle(job: &Value) -> Option<&Value> {
    let p = &job["parameters"];
    [&p["surface_mesh"], &p["mesh"]].into_iter().find(|v| v.is_object())
}

fn number(v: &Value, what: &str) -> Result<f64> {
    v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| format!("missing {what}"))
}
fn vec3(v: &Value, what: &str) -> Result<P> {
    let a = v.as_array().filter(|a| a.len() == 3).ok_or_else(|| format!("invalid {what}"))?;
    Ok([number(&a[0], what)?, number(&a[1], what)?, number(&a[2], what)?])
}

/// The selected triangles of a cached mesh in the setup frame, single precision.
pub struct Surface {
    pub tris: Vec<[[f32; 3]; 3]>,
    /// Triangles before this index drive roughing; the rest only bound it.
    pub drive: usize,
}

impl Surface {
    pub fn tri(&self, i: usize) -> Tri {
        self.tris[i].map(|p| p.map(f64::from))
    }
}

/// Load the faces a handle names, transformed by the setup frame.
pub fn load(handle: &Value) -> Result<Surface> {
    let key = handle["mesh_cache"].as_str().ok_or("missing mesh cache")?;
    let mesh = bigmesh::load(key)?;
    let origin = vec3(&handle["model_origin_mm"], "model origin")?;
    let axes = handle["model_axes"].as_array().filter(|a| a.len() == 3).ok_or("invalid model axes")?;
    let axes = [vec3(&axes[0], "model axes")?, vec3(&axes[1], "model axes")?, vec3(&axes[2], "model axes")?];
    let mut chosen = vec![false; mesh.faces as usize];
    for id in handle["faces"].as_array().ok_or("missing mesh faces")? {
        let n: usize = id
            .as_str()
            .and_then(|s| s.strip_prefix("Face"))
            .and_then(|s| s.parse().ok())
            .filter(|&n| n >= 1 && n <= chosen.len())
            .ok_or("unknown mesh face")?;
        chosen[n - 1] = true;
    }
    // The scene placement first (rotation, then offset), as the page places the preview.
    let (shift, turn) = match handle.get("placement") {
        Some(pl) => {
            let r = pl["rotation"].as_array().filter(|a| a.len() == 3).ok_or("invalid mesh placement")?;
            (vec3(&pl["offset_mm"], "mesh placement")?, [vec3(&r[0], "mesh placement")?, vec3(&r[1], "mesh placement")?, vec3(&r[2], "mesh placement")?])
        }
        None => ([0.0; 3], [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]),
    };
    // An indexed trial turns the setup-frame part about the pivot, A after C, as the recipe
    // library's rotate_about does.
    let index = match handle.get("index") {
        Some(ix) => {
            let ac = ix["ac_deg"].as_array().filter(|a| a.len() == 2).ok_or("invalid mesh index")?;
            let (a, c) = (number(&ac[0], "mesh index")?.to_radians(), number(&ac[1], "mesh index")?.to_radians());
            Some((vec3(&ix["pivot_mm"], "mesh index pivot")?, a.sin_cos(), c.sin_cos()))
        }
        None => None,
    };
    let local = |v: [f32; 3]| -> [f32; 3] {
        let v = [v[0] as f64, v[1] as f64, v[2] as f64];
        let v: P = std::array::from_fn(|k| turn[k][0] * v[0] + turn[k][1] * v[1] + turn[k][2] * v[2] + shift[k]);
        let u = [v[0] - origin[0], v[1] - origin[1], v[2] - origin[2]];
        let q = axes.map(|a| u[0] * a[0] + u[1] * a[1] + u[2] * a[2]);
        let q = match index {
            Some((p, (sa, ca), (sc, cc))) => {
                let (x, y, z) = (q[0] - p[0], q[1] - p[1], q[2] - p[2]);
                let (u, v) = (x * cc - y * sc, x * sc + y * cc);
                [p[0] + u, p[1] + v * ca - z * sa, p[2] + v * sa + z * ca]
            }
            None => q,
        };
        q.map(|n| n as f32)
    };
    let pick = |want: bool| -> Vec<[[f32; 3]; 3]> {
        (0..mesh.triangles.len())
            .filter(|&t| chosen[mesh.face_of[t] as usize] == want)
            .map(|t| mesh.triangles[t].map(|v| local(mesh.vertices[v as usize])))
            .collect()
    };
    let mut tris = pick(true);
    let drive = tris.len();
    if drive == 0 {
        return Err("selected mesh faces are empty".into());
    }
    if handle["limit_to_faces"] == true {
        tris.extend(pick(false));
    }
    Ok(Surface { tris, drive })
}

/// Every face of a cached part mesh in a setup frame: the workpiece for assembly sweeps.
pub fn workpiece(cad: &Value, setup: &Value) -> Result<Surface> {
    let mesh = &cad["mesh"];
    let faces = mesh["faces"].as_u64().ok_or("missing mesh faces")?;
    let mut handle = json!({
        "mesh_cache": mesh["cache"],
        "faces": (1..=faces).map(|n| format!("Face{n}")).collect::<Vec<_>>(),
        "model_origin_mm": setup["model_origin_mm"],
        "model_axes": setup["model_axes"],
    });
    if let Some(pl) = cad.get("exchange_placement") {
        let identity = json!([[1, 0, 0], [0, 1, 0], [0, 0, 1]]);
        handle["placement"] = json!({"offset_mm": pl["offset_mm"], "rotation": pl.get("rotation").unwrap_or(&identity)});
    }
    load(&handle)
}

/// Shank, holder and ball sweeps of one operation's trace against a cached workpiece, with the
/// same contact test and tolerances as the assembly check on CAD faces. Bins of the index that
/// lie below a band or out of its reach are skipped whole. Reports the first hit of each band.
pub fn assembly_sweep(
    ws: &Surface,
    op: &Value,
    trace: &Value,
    origin: P,
    envelopes: &[crate::access::Envelope],
    ball: bool,
    flat_holder: bool,
) -> Result<Vec<Value>> {
    // Native finishing lifts every cut until a ball of the tool's radius plus a margin clears
    // every facet it loaded; when that was the whole workpiece the ball test of those cuts
    // repeats the planner's own, so only links and other moves are swept.
    let native = &op["plan"]["native_mesh"];
    let planned_cuts_clear = native["triangles"].as_u64() == Some(ws.tris.len() as u64)
        && native["ball_clearance_mm"].as_f64().is_some_and(|c| c > 0.0)
        && envelopes.iter().any(|e| e.1 == "ball" && native["ball_radius_mm"].as_f64().is_some_and(|r| (r - e.3).abs() < 1e-9));
    let ix = Index::new(ws);
    let rows: Vec<(usize, P, P, f64, &Value, bool)> = {
        let mut prev = None;
        let mut rows = Vec::new();
        for (i, m) in trace.as_array().ok_or("missing trace")?.iter().enumerate() {
            if m["op"] != op["id"] {
                continue;
            }
            let q: P = std::array::from_fn(|k| m["q"][k].as_f64().unwrap_or(0.0) - origin[k]);
            let a = prev.unwrap_or(q);
            prev = Some(q);
            rows.push((i, a, q, m["arc_tolerance_mm"].as_f64().unwrap_or(0.0), &m["source"], m["kind"] == "cut"));
        }
        rows
    };
    let mut hits = Vec::new();
    for &(_, name, z, r0) in envelopes {
        if name == "ball" && !ball {
            continue;
        }
        let flat = name == "holder" && flat_holder;
        let first = |k: usize| -> Option<usize> {
            let (_, a, q, pad, _, cut) = rows[k];
            if name == "ball" && cut && planned_cuts_clear {
                return None;
            }
            let r = r0 + pad;
            let (a2, q2) = ([a[0], a[1]], [q[0], q[1]]);
            let limit = a[2] + z + if name == "ball" { 1e-6 } else { -1e-6 };
            // A cap of radius r over a point at XY distance g reaches at most sqrt(r² - g²)
            // above it, and sweeping downwards adds at most the descent.
            let descent = (a[2] - q[2]).max(0.0);
            let reach = |top: f32, gap: f64| reach_bound(top, gap, r) + descent + 1e-6 >= limit;
            let found = std::cell::Cell::new(None::<usize>);
            ix.rect_pruned(
                a[0].min(q[0]) - r,
                a[0].max(q[0]) + r,
                a[1].min(q[1]) - r,
                a[1].max(q[1]) + r,
                |b| found.get().is_none() && reach(b[4], segment_gap(b, a2, q2)),
                |t| {
                    if found.get().is_some_and(|f| f < t) || !reach(ix.top[t], ix.segment_gap(t, a2, q2)) {
                        return;
                    }
                    if surface::Facet::new(ws.tri(t)).swept_cap_contact(a, q, r, flat) >= limit {
                        found.set(Some(t));
                    }
                },
            );
            found.get()
        };
        // Segments are independent: test them on all cores and keep the earliest hit.
        let chunk = 4096;
        let mut k = 0;
        while k < rows.len() {
            let n = chunk.min(rows.len() - k);
            let found = par_map(n, |i| Ok(first(k + i)))?;
            if let Some((i, t)) = found.iter().enumerate().find_map(|(i, f)| f.map(|t| (i, t))) {
                let (sample, _, _, _, source, _) = rows[k + i];
                hits.push(json!({"op": op["id"], "source": source, "sample": sample, "pair": [name, "workpiece"], "facet": t}));
                break;
            }
            k += n;
        }
    }
    Ok(hits)
}

/// XY distance from a point to a box [x0, x1, y0, y1].
fn point_gap(b: &[f32], x: f64, y: f64) -> f64 {
    let dx = (b[0] as f64 - x).max(x - b[1] as f64).max(0.0);
    let dy = (b[2] as f64 - y).max(y - b[3] as f64).max(0.0);
    dx.hypot(dy)
}

/// A lower bound of the XY distance from a segment to a box [x0, x1, y0, y1].
fn segment_gap(bx: &[f32], a: [f64; 2], b: [f64; 2]) -> f64 {
    let (x0, x1, y0, y1) = (bx[0] as f64, bx[1] as f64, bx[2] as f64, bx[3] as f64);
    let inside = |p: [f64; 2]| p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1;
    if inside(a) || inside(b) {
        return 0.0;
    }
    let d = [b[0] - a[0], b[1] - a[1]];
    let ll = d[0] * d[0] + d[1] * d[1];
    let to_seg = |p: [f64; 2]| {
        let s = if ll > 0.0 { (((p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1]) / ll).clamp(0.0, 1.0) } else { 0.0 };
        (p[0] - a[0] - s * d[0]).hypot(p[1] - a[1] - s * d[1])
    };
    let cross = |p: [f64; 2]| d[0] * (p[1] - a[1]) - d[1] * (p[0] - a[0]);
    let corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    let above = corners.iter().filter(|&&c| cross(c) >= 0.0).count();
    let along = |lo: f64, hi: f64, k: usize| a[k].min(b[k]) <= hi && a[k].max(b[k]) >= lo;
    if above > 0 && above < 4 && along(x0, x1, 0) && along(y0, y1, 1) {
        return 0.0; // the line crosses the box within the segment's extent: treat as touching
    }
    // Disjoint convex shapes: the gap is from a segment end to the box or a box corner to the segment.
    corners.iter().map(|&c| to_seg(c)).fold(point_gap(bx, a[0], a[1]).min(point_gap(bx, b[0], b[1])), f64::min)
}

// ---- Uniform XY grid index ----

pub struct Index {
    lo: [f64; 2],
    bin: f64,
    nx: usize,
    ny: usize,
    start: Vec<u32>,
    items: Vec<u32>,
    boxes: Vec<[f32; 4]>,
    top: Vec<f32>,
    /// Per bin: the union box of its facets and their highest point.
    bins: Vec<[f32; 5]>,
    /// The same per tile of TILE x TILE bins, so wide queries skip whole regions.
    tiles: Vec<[f32; 5]>,
    tnx: usize,
    /// Triangles spanning more than WIDE bins along X or Y (a solid's flat bottom or sides):
    /// kept out of the bins, whose union boxes they would blow up, and tested once per query.
    wide: Vec<u32>,
}

const WIDE: usize = 64;

const TILE: usize = 16;
const EMPTY: [f32; 5] = [f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY];
fn union(u: [f32; 5], b: &[f32; 5]) -> [f32; 5] {
    [u[0].min(b[0]), u[1].max(b[1]), u[2].min(b[2]), u[3].max(b[3]), u[4].max(b[4])]
}

impl Index {
    pub fn new(s: &Surface) -> Self {
        let boxes: Vec<[f32; 4]> = s
            .tris
            .iter()
            .map(|t| {
                let (mut x0, mut x1, mut y0, mut y1) = (f32::INFINITY, f32::NEG_INFINITY, f32::INFINITY, f32::NEG_INFINITY);
                for p in t {
                    x0 = x0.min(p[0]);
                    x1 = x1.max(p[0]);
                    y0 = y0.min(p[1]);
                    y1 = y1.max(p[1]);
                }
                [x0, x1, y0, y1]
            })
            .collect();
        let (mut lo, mut hi) = ([f64::INFINITY; 2], [f64::NEG_INFINITY; 2]);
        for b in &boxes {
            lo = [lo[0].min(b[0] as f64), lo[1].min(b[2] as f64)];
            hi = [hi[0].max(b[1] as f64), hi[1].max(b[3] as f64)];
        }
        let span = [(hi[0] - lo[0]).max(1e-6), (hi[1] - lo[1]).max(1e-6)];
        // About two triangles per bin, at most 4096 bins a side.
        let bin = (span[0] * span[1] * 2.0 / boxes.len() as f64).sqrt().max(span[0].max(span[1]) / 4096.0).max(1e-4);
        let nx = ((span[0] / bin).floor() as usize + 1).min(4097);
        let ny = ((span[1] / bin).floor() as usize + 1).min(4097);
        let cell = |v: f32, o: f64, n: usize| (((v as f64 - o) / bin).floor().max(0.0) as usize).min(n - 1);
        let wide_box = |b: &[f32; 4]| cell(b[1], lo[0], nx) - cell(b[0], lo[0], nx) > WIDE || cell(b[3], lo[1], ny) - cell(b[2], lo[1], ny) > WIDE;
        let wide: Vec<u32> = (0..boxes.len() as u32).filter(|&t| wide_box(&boxes[t as usize])).collect();
        let mut start = vec![0u32; nx * ny + 1];
        for b in boxes.iter().filter(|b| !wide_box(b)) {
            for j in cell(b[2], lo[1], ny)..=cell(b[3], lo[1], ny) {
                for i in cell(b[0], lo[0], nx)..=cell(b[1], lo[0], nx) {
                    start[j * nx + i + 1] += 1;
                }
            }
        }
        for k in 0..nx * ny {
            start[k + 1] += start[k];
        }
        let mut fill = start.clone();
        let mut items = vec![0u32; start[nx * ny] as usize];
        for (t, b) in boxes.iter().enumerate() {
            if wide_box(b) {
                continue;
            }
            for j in cell(b[2], lo[1], ny)..=cell(b[3], lo[1], ny) {
                for i in cell(b[0], lo[0], nx)..=cell(b[1], lo[0], nx) {
                    let k = j * nx + i;
                    items[fill[k] as usize] = t as u32;
                    fill[k] += 1;
                }
            }
        }
        let top: Vec<f32> = s.tris.iter().map(|t| t[0][2].max(t[1][2]).max(t[2][2])).collect();
        let bins: Vec<[f32; 5]> = (0..nx * ny)
            .map(|k| {
                items[start[k] as usize..start[k + 1] as usize].iter().fold(EMPTY, |u, &t| {
                    let b = boxes[t as usize];
                    union(u, &[b[0], b[1], b[2], b[3], top[t as usize]])
                })
            })
            .collect();
        let (tnx, tny) = (nx.div_ceil(TILE), ny.div_ceil(TILE));
        let mut tiles = vec![EMPTY; tnx * tny];
        for j in 0..ny {
            for i in 0..nx {
                let k = (j / TILE) * tnx + i / TILE;
                tiles[k] = union(tiles[k], &bins[j * nx + i]);
            }
        }
        Index { lo, bin, nx, ny, start, items, boxes, top, bins, tiles, tnx, wide }
    }
    /// XY distance from a point to a triangle's box.
    fn gap(&self, t: usize, x: f64, y: f64) -> f64 {
        point_gap(&self.boxes[t], x, y)
    }
    fn segment_gap(&self, t: usize, a: [f64; 2], b: [f64; 2]) -> f64 {
        segment_gap(&self.boxes[t], a, b)
    }
    fn cell(&self, v: f64, axis: usize) -> usize {
        let n = if axis == 0 { self.nx } else { self.ny };
        (((v - self.lo[axis]) / self.bin).floor().max(0.0) as usize).min(n - 1)
    }
    /// Every triangle whose XY box meets the rectangle, once each.
    pub fn rect(&self, x0: f64, x1: f64, y0: f64, y1: f64, f: impl FnMut(usize)) {
        self.rect_pruned(x0, x1, y0, y1, |_| true, f)
    }
    /// The same, skipping whole bins whose union box and top `keep` rejects. Skipping is safe
    /// for a bound that only tightens: every facet of a skipped bin fails it as well.
    pub fn rect_pruned(&self, x0: f64, x1: f64, y0: f64, y1: f64, mut keep: impl FnMut(&[f32; 5]) -> bool, mut f: impl FnMut(usize)) {
        let (i0, i1, j0, j1) = (self.cell(x0, 0), self.cell(x1, 0), self.cell(y0, 1), self.cell(y1, 1));
        for &t in &self.wide {
            let b = self.boxes[t as usize];
            if (b[0] as f64) <= x1 && (b[1] as f64) >= x0 && (b[2] as f64) <= y1 && (b[3] as f64) >= y0 && keep(&[b[0], b[1], b[2], b[3], self.top[t as usize]]) {
                f(t as usize);
            }
        }
        for tj in j0 / TILE..=j1 / TILE {
            for ti in i0 / TILE..=i1 / TILE {
                let tile = &self.tiles[tj * self.tnx + ti];
                if tile[4] == f32::NEG_INFINITY || !keep(tile) {
                    continue;
                }
                for j in j0.max(tj * TILE)..=j1.min(tj * TILE + TILE - 1) {
                    for i in i0.max(ti * TILE)..=i1.min(ti * TILE + TILE - 1) {
                        self.bin_items(i, j, i0, j0, [x0, x1, y0, y1], &mut keep, &mut f);
                    }
                }
            }
        }
    }
    fn bin_items(&self, i: usize, j: usize, i0: usize, j0: usize, [x0, x1, y0, y1]: [f64; 4], keep: &mut impl FnMut(&[f32; 5]) -> bool, f: &mut impl FnMut(usize)) {
        let k = j * self.nx + i;
        if self.start[k] == self.start[k + 1] || !keep(&self.bins[k]) {
            return;
        }
        for &t in &self.items[self.start[k] as usize..self.start[k + 1] as usize] {
            let b = self.boxes[t as usize];
            if (b[0] as f64) > x1 || (b[1] as f64) < x0 || (b[2] as f64) > y1 || (b[3] as f64) < y0 {
                continue;
            }
            // Report a triangle only in the first bin of its overlap with the query.
            if self.cell(b[0] as f64, 0).max(i0) == i && self.cell(b[2] as f64, 1).max(j0) == j {
                f(t as usize);
            }
        }
    }
    /// Triangles whose XY box meets the bins a segment crosses, sorted and unique.
    pub fn along(&self, a: [f64; 2], b: [f64; 2], out: &mut Vec<u32>) {
        out.clear();
        let len = (b[0] - a[0]).hypot(b[1] - a[1]);
        let n = (len / (self.bin / 4.0)).ceil().max(1.0) as usize;
        let mut last = usize::MAX;
        for s in 0..=n {
            let t = s as f64 / n as f64;
            let (i, j) = (self.cell(a[0] + (b[0] - a[0]) * t, 0), self.cell(a[1] + (b[1] - a[1]) * t, 1));
            let k = j * self.nx + i;
            if k == last {
                continue;
            }
            last = k;
            for (di, dj) in [(0i64, 0i64), (1, 0), (-1, 0), (0, 1), (0, -1)] {
                let (ii, jj) = (i as i64 + di, j as i64 + dj);
                if ii < 0 || jj < 0 || ii >= self.nx as i64 || jj >= self.ny as i64 {
                    continue;
                }
                let k = jj as usize * self.nx + ii as usize;
                out.extend_from_slice(&self.items[self.start[k] as usize..self.start[k + 1] as usize]);
            }
        }
        let pad = self.bin * 1.5;
        let (x0, x1, y0, y1) = (a[0].min(b[0]) - pad, a[0].max(b[0]) + pad, a[1].min(b[1]) - pad, a[1].max(b[1]) + pad);
        for &t in &self.wide {
            let w = self.boxes[t as usize];
            if (w[0] as f64) <= x1 && (w[1] as f64) >= x0 && (w[2] as f64) <= y1 && (w[3] as f64) >= y0 {
                out.push(t);
            }
        }
        out.sort_unstable();
        out.dedup();
    }
}

// ---- Parallel helper ----

/// Map `f` over 0..n on all cores; results come back in index order.
/// Worker threads for parallel stages: `OPEN_JCAM_THREADS` when set to a positive number, else the
/// available parallelism. Results never depend on it; the reproducibility tests compare outputs
/// with one thread and with several.
pub fn worker_threads() -> usize {
    std::env::var("OPEN_JCAM_THREADS")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n > 0)
        .unwrap_or_else(|| std::thread::available_parallelism().map_or(1, |v| v.get()))
}

pub(crate) fn par_map<R: Send>(n: usize, f: impl Fn(usize) -> Result<R> + Sync) -> Result<Vec<R>> {
    par_map_report(None, n, f)
}

/// As `par_map`; with a stage, the calling thread reports how many of the n items are done
/// while the workers run (progress reports belong to the calling thread).
pub(crate) fn par_map_report<R: Send>(stage: Option<&str>, n: usize, f: impl Fn(usize) -> Result<R> + Sync) -> Result<Vec<R>> {
    par_map_threads(stage, n, worker_threads(), f)
}

/// As `par_map_report` on at most `threads` workers, for stages whose items each need much memory.
pub(crate) fn par_map_threads<R: Send>(stage: Option<&str>, n: usize, threads: usize, f: impl Fn(usize) -> Result<R> + Sync) -> Result<Vec<R>> {
    let threads = threads.min(n.max(1));
    if threads <= 1 {
        let mut out = Vec::with_capacity(n);
        for i in 0..n {
            if let Some(stage) = stage.filter(|_| i % 16 == 0) {
                report_progress(stage, i as f64, n as f64);
            }
            out.push(f(i)?);
        }
        if let Some(stage) = stage {
            report_progress(stage, n as f64, n as f64);
        }
        return Ok(out);
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let finished = std::sync::atomic::AtomicUsize::new(0);
    let parts: Vec<Result<Vec<(usize, R)>>> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        if i >= n {
                            return Ok(out);
                        }
                        out.push((i, f(i)?));
                        finished.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    }
                })
            })
            .collect();
        if let Some(stage) = stage {
            let mut last = usize::MAX;
            while !workers.iter().all(|w| w.is_finished()) {
                let done = finished.load(std::sync::atomic::Ordering::Relaxed);
                if done != last {
                    report_progress(stage, done as f64, n as f64);
                    last = done;
                }
                std::thread::sleep(std::time::Duration::from_millis(40));
            }
            report_progress(stage, n as f64, n as f64);
        }
        workers.into_iter().map(|w| w.join().unwrap_or_else(|_| Err("native worker failed".into()))).collect()
    });
    let mut all = Vec::with_capacity(n);
    for part in parts {
        all.extend(part?);
    }
    all.sort_unstable_by_key(|(i, _)| *i);
    Ok(all.into_iter().map(|(_, r)| r).collect())
}

// ---- Cutter locations ----

pub(crate) struct Moves {
    pub(crate) list: Vec<Value>,
    path: usize,
    last_kind: &'static str,
    last_xyz: P,
}

impl Moves {
    pub(crate) fn new() -> Self {
        Moves { list: Vec::new(), path: 0, last_kind: "", last_xyz: [f64::NAN; 3] }
    }
    pub(crate) fn put(&mut self, kind: &'static str, xyz: P) -> Result<()> {
        if self.list.len() >= MAX_MOVES {
            return Err(format!("operation exceeds {MAX_MOVES} cutter locations; raise the stepover or split the faces"));
        }
        if xyz.iter().any(|v| !v.is_finite() || v.abs() > 100000.0) {
            return Err("invalid cutter coordinate".into());
        }
        // A path that continues from its own end point would repeat it as a zero-length cut.
        if kind == "cut" && xyz == self.last_xyz {
            return Ok(());
        }
        if kind == "rapid" && !self.list.is_empty() && self.last_kind != "rapid" {
            self.path += 1;
        }
        self.last_kind = kind;
        self.last_xyz = xyz;
        self.list.push(json!({"kind": kind, "xyz": xyz, "path": self.path}));
        Ok(())
    }
}

/// The most a facet group with this box and top can raise a ball centre (radius `reach`) whose
/// XY distance to the box is `gap`; minus infinity when it is out of reach.
fn reach_bound(top: f32, gap: f64, reach: f64) -> f64 {
    if gap * gap > reach * reach + 1e-9 {
        f64::NEG_INFINITY
    } else {
        top as f64 + (reach * reach - gap * gap).max(0.0).sqrt()
    }
}

/// Highest ball centre (radius `reach`) touching the surface above (x, y). Bins and facets
/// whose top plus the ball's height at their box distance cannot beat the best contact so far
/// are skipped, so only the facets that can decide the height are tested.
fn drop_ball(s: &Surface, ix: &Index, x: f64, y: f64, reach: f64) -> f64 {
    let best = std::cell::Cell::new(f64::NEG_INFINITY);
    let keep = |b: &[f32; 5]| reach_bound(b[4], point_gap(b, x, y), reach) > best.get();
    let test = |t: usize| {
        if reach_bound(ix.top[t], ix.gap(t, x, y), reach) > best.get() {
            best.set(best.get().max(surface::contact(x, y, &s.tri(t), reach)));
        }
    };
    // The facets right under the centre first, so the bound prunes the rest.
    ix.rect_pruned(x, x, y, y, keep, test);
    ix.rect_pruned(x - reach, x + reach, y - reach, y + reach, keep, test);
    best.get()
}

/// The highest ball centre (radius `reach`) above (x, y) and the facet that decides it.
pub(crate) fn drop_ball_facet(s: &Surface, ix: &Index, x: f64, y: f64, reach: f64) -> (f64, usize) {
    let best = std::cell::Cell::new((f64::NEG_INFINITY, usize::MAX));
    let keep = |b: &[f32; 5]| reach_bound(b[4], point_gap(b, x, y), reach) > best.get().0;
    let test = |t: usize| {
        if reach_bound(ix.top[t], ix.gap(t, x, y), reach) > best.get().0 {
            let z = surface::contact(x, y, &s.tri(t), reach);
            if z > best.get().0 {
                best.set((z, t));
            }
        }
    };
    ix.rect_pruned(x, x, y, y, keep, test);
    ix.rect_pruned(x - reach, x + reach, y - reach, y + reach, keep, test);
    best.get()
}

/// The recipe library's ball_chord: tip heights at both ends of a cut, lifted so the swept
/// ball clears every facet between them.
pub(crate) fn ball_chord(s: &Surface, ix: &Index, a: P, b: P, r: f64, allow: f64) -> Result<[f64; 2]> {
    let reach = r + allow + 0.001;
    let z0 = drop_ball(s, ix, a[0], a[1], reach);
    let z1 = drop_ball(s, ix, b[0], b[1], reach);
    if !z0.is_finite() || !z1.is_finite() {
        return Err("curve outside mesh".into());
    }
    // Moving down along the cut can only add the drop to what a facet demands at the start.
    let descent = (z0 - z1).max(0.0);
    let (pa, pb) = ([a[0], a[1]], [b[0], b[1]]);
    let lift = std::cell::Cell::new(0.0f64);
    let keep = |bx: &[f32; 5]| reach_bound(bx[4], segment_gap(bx, pa, pb), reach) + descent > z0 + lift.get();
    let test = |t: usize| {
        if reach_bound(ix.top[t], ix.segment_gap(t, pa, pb), reach) + descent > z0 + lift.get() {
            let h = surface::Facet::new(s.tri(t)).swept_contact([a[0], a[1], z0], [b[0], b[1], z1], reach) - z0;
            lift.set(lift.get().max(h));
        }
    };
    ix.rect_pruned(a[0].min(b[0]) - reach, a[0].max(b[0]) + reach, a[1].min(b[1]) - reach, a[1].max(b[1]) + reach, keep, test);
    Ok([z0 + lift.get() - r, z1 + lift.get() - r])
}

/// The same, testing every facet near the cut (for checking the pruned version).
#[cfg(test)]
fn ball_chord_full(s: &Surface, ix: &Index, a: P, b: P, r: f64, allow: f64) -> [f64; 2] {
    let reach = r + allow + 0.001;
    let all = |x: f64, y: f64| (0..s.tris.len()).map(|t| surface::contact(x, y, &s.tri(t), reach)).fold(f64::NEG_INFINITY, f64::max);
    let (z0, z1) = (all(a[0], a[1]), all(b[0], b[1]));
    let _ = ix;
    let lift = (0..s.tris.len())
        .map(|t| surface::Facet::new(s.tri(t)).swept_contact([a[0], a[1], z0], [b[0], b[1], z1], reach) - z0)
        .fold(0.0, f64::max);
    [z0 + lift - r, z1 + lift - r]
}

fn xy_cross(a: P, b: P, p: [f64; 2]) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}

/// The parameter interval of segment a-b inside a facet's XY projection (recipe facet_interval).
fn facet_interval(tri: &Tri, a: [f64; 2], b: [f64; 2], band: u8, threshold: f64) -> [f64; 2] {
    let area = xy_cross(tri[0], tri[1], [tri[2][0], tri[2][1]]);
    if area.abs() < 1e-10 {
        return [0.0, 0.0];
    }
    if band != 0 {
        let u = [tri[1][0] - tri[0][0], tri[1][1] - tri[0][1], tri[1][2] - tri[0][2]];
        let v = [tri[2][0] - tri[0][0], tri[2][1] - tri[0][1], tri[2][2] - tri[0][2]];
        let steep = (u[1] * v[2] - u[2] * v[1]).hypot(u[2] * v[0] - u[0] * v[2]) >= area.abs() * threshold;
        if steep != (band == 1) {
            return [0.0, 0.0];
        }
    }
    let (mut lo, mut hi): (f64, f64) = (0.0, 1.0);
    for k in 0..3 {
        let (left, right) = (tri[k], tri[(k + 1) % 3]);
        let f = xy_cross(left, right, a) / area;
        let g = xy_cross(left, right, b) / area;
        if f < 0.0 && g < 0.0 {
            return [0.0, 0.0];
        }
        if f < 0.0 && g >= 0.0 {
            lo = lo.max(f / (f - g));
        }
        if f >= 0.0 && g < 0.0 {
            hi = hi.min(f / (f - g));
        }
    }
    [lo, hi]
}

struct Projection<'a> {
    s: &'a Surface,
    ix: &'a Index,
    r: f64,
    allow: f64,
    step: f64,
    threshold: f64,
}

/// One projected cut: its XY ends and tip heights.
type Cut = ([f64; 2], [f64; 2], [f64; 2]);

impl Projection<'_> {
    /// The cuts of one projected line (recipe mesh_project_line without the move output).
    fn line(&self, a: [f64; 2], b: [f64; 2], band: u8, traced: bool) -> Result<Vec<Cut>> {
        // Only the selected faces are cut; the others, loaded with limit_to_faces, are check
        // surfaces that the ball contact below keeps the cutter clear of.
        let spans = if traced {
            vec![[0., 1.]] // Already clipped at gaps and jumps by trace::lines.
        } else {
            let mut near = Vec::new();
            self.ix.along(a, b, &mut near);
            let spans = near.iter()
                .filter(|&&t| (t as usize) < self.s.drive)
                .map(|&t| facet_interval(&self.s.tri(t as usize), a, b, band, self.threshold))
                .filter(|v| v[1] > v[0] + 1e-10)
                .collect();
            merge(0.0, 1.0, spans)
        };
        let mut cuts = Vec::new();
        for [v0, v1] in spans {
            let (x0, y0) = (a[0] + v0 * (b[0] - a[0]), a[1] + v0 * (b[1] - a[1]));
            let (x1, y1) = (a[0] + v1 * (b[0] - a[0]), a[1] + v1 * (b[1] - a[1]));
            let n = ((x1 - x0).hypot(y1 - y0) / self.step.min(self.r)).ceil().max(1.0) as usize;
            for k in 0..n {
                let start = [x0 + (x1 - x0) * k as f64 / n as f64, y0 + (y1 - y0) * k as f64 / n as f64];
                let end = [x0 + (x1 - x0) * (k + 1) as f64 / n as f64, y0 + (y1 - y0) * (k + 1) as f64 / n as f64];
                let h = ball_chord(self.s, self.ix, [start[0], start[1], 0.0], [end[0], end[1], 0.0], self.r, self.allow)?;
                cuts.push((start, end, h));
            }
        }
        Ok(cuts)
    }
}

fn surface_bounds(tris: &[[[f32; 3]; 3]]) -> (P, P) {
    let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
    for t in tris {
        for p in t {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k] as f64);
                hi[k] = hi[k].max(p[k] as f64);
            }
        }
    }
    (lo, hi)
}

/// Drawn, radial, spiral and steep/shallow finishing (recipe mesh_patterns).
fn patterns(p: &Value, method: &str, s: &Surface) -> Result<Vec<Value>> {
    let ix = Index::new(s);
    // Patterns span the selected faces; the safe height clears every loaded face.
    let (lo, hi) = surface_bounds(&s.tris[..s.drive]);
    let top = surface_bounds(&s.tris).1;
    let dia = number(&p["dia"], "dia")?;
    let allow = number(&p["allow"], "allow")?;
    let safe = top[2] + number(&p["safe"], "safe")? + allow + 0.002;
    let step = number(&p["surface_step"], "surface_step")?;
    if step > dia {
        return Err("mesh stepover exceeds cutter diameter".into());
    }
    let center = match p.get("pattern_center") {
        Some(c) => {
            let c = c.as_array().filter(|c| c.len() == 2).ok_or("invalid pattern center")?;
            [number(&c[0], "pattern center")?, number(&c[1], "pattern center")?]
        }
        None => [(lo[0] + hi[0]) / 2.0, (lo[1] + hi[1]) / 2.0],
    };
    let (x, y) = (center[0], center[1]);
    let radius = (lo[0] - x).abs().max((hi[0] - x).abs()).hypot((lo[1] - y).abs().max((hi[1] - y).abs()));
    if radius <= 0.0 {
        return Err("degenerate machining patch".into());
    }
    let split = p.get("split_angle").map(|v| number(v, "split angle")).transpose()?.unwrap_or(45.0);
    let proj = Projection { s, ix: &ix, r: dia / 2.0, allow, step, threshold: split.to_radians().tan() };
    let mut lines: Vec<([f64; 2], [f64; 2], u8)> = Vec::new();
    let mut lifts = Vec::new();
    match method {
        "mesh_trace" => {
            use crate::methods::trace;
            let mut near = Vec::new();
            let traced = trace::lines(&p["path"], |a, b| {
                ix.along(a, b, &mut near);
                let facets = near.iter().map(|&t| t as usize).filter(|&t| t < s.drive).map(|t| s.tri(t));
                trace::spans(a, b, facets)
            }, MAX_MOVES)?;
            for line in traced {
                lines.push((line.a, line.b, 0));
                lifts.push(line.retract);
            }
        }
        "mesh_radial" => {
            let n = ((2.0 * PI * radius / step).ceil() as usize).max(3);
            for i in 0..n {
                let t = 2.0 * PI * i as f64 / n as f64;
                lines.push((center, [x + radius * t.cos(), y + radius * t.sin()], 0));
            }
        }
        "mesh_spiral" => {
            let chord = number(&p["chord"], "chord")?;
            let turns = (radius / step).ceil() + 1.0;
            let angle = 2.0 * PI * turns;
            let n = (angle * ((turns * step + step / PI) / (8.0 * chord)).sqrt()).ceil() as usize;
            if n > 50_000_000 {
                return Err("spiral exceeds the projection budget; raise the chord tolerance".into());
            }
            let mut prior = center;
            for i in 0..n {
                let t = (i + 1) as f64 * angle / n as f64;
                let r = t * step / (2.0 * PI);
                let end = surface::spiral_xy(x, y, r, t);
                lines.push((prior, end, 0));
                prior = end;
            }
        }
        _ => {
            for band in 0..2usize {
                let span = hi[band] - lo[band];
                let n = ((span / step).ceil() as usize).max(1);
                for i in 0..=n {
                    let pos = lo[band] + span * i as f64 / n as f64;
                    let (a, b) = if band == 0 { ([pos, lo[1]], [pos, hi[1]]) } else { ([lo[0], pos], [hi[0], pos]) };
                    lines.push((a, b, band as u8 + 1));
                }
            }
        }
    }
    let mut moves = Moves::new();
    let mut last: Option<[f64; 2]> = None;
    let batch = 512;
    for first in (0..lines.len()).step_by(batch) {
        let chunk = &lines[first..(first + batch).min(lines.len())];
        let cuts = par_map(chunk.len(), |i| proj.line(chunk[i].0, chunk[i].1, chunk[i].2, method == "mesh_trace"))?;
        for (i, row) in cuts.into_iter().enumerate() {
          let mut lift = lifts.get(first + i).copied().unwrap_or(false);
          for (start, end, h) in row {
            if lift || last.is_none_or(|l| (start[0] - l[0]).hypot(start[1] - l[1]) > 1e-7) {
                if let Some(l) = last {
                    moves.put("retract", [l[0], l[1], safe])?;
                }
                moves.put("rapid", [start[0], start[1], safe])?;
                moves.put("entry", [start[0], start[1], h[0]])?;
            } else {
                moves.put("cut", [start[0], start[1], h[0]])?;
            }
            moves.put("cut", [end[0], end[1], h[1]])?;
            last = Some(end);
            lift = false;
          }
        }
        report_progress("mesh", (first + chunk.len()) as f64, lines.len() as f64);
    }
    let l = last.ok_or("no reachable projected mesh curve")?;
    moves.put("retract", [l[0], l[1], safe])?;
    Ok(moves.list)
}

// ---- Roughing ----

/// Clip a polygon to one side of an axis-aligned line (recipe clip_facet).
fn clip(face: &[P], axis: usize, edge: f64, sign: f64) -> Vec<P> {
    let mut out = Vec::with_capacity(face.len() + 1);
    for i in 0..face.len() {
        let a = face[(i + face.len() - 1) % face.len()];
        let b = face[i];
        let (da, db) = ((a[axis] - edge) * sign, (b[axis] - edge) * sign);
        if (da >= 0.0) != (db >= 0.0) {
            let t = da / (da - db);
            out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
        }
        if db >= 0.0 {
            out.push(b);
        }
    }
    out
}

fn contains_xy(tri: &Tri, x: f64, y: f64) -> bool {
    let (a, b, c) = (tri[0], tri[1], tri[2]);
    let d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if d.abs() < 1e-12 {
        return false;
    }
    let u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d;
    let v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d;
    u >= -1e-12 && v >= -1e-12 && u + v <= 1.0 + 1e-12
}

/// The target heightfield: per cell the highest model point over it (recipe mesh_top).
pub(crate) fn heightfield(p: &Value, s: &Surface) -> Result<Vec<Vec<f64>>> {
    let origin = vec3(&p["mesh_origin"], "mesh origin")?;
    let (nx, ny) = (number(&p["nx"], "nx")? as usize, number(&p["ny"], "ny")? as usize);
    if nx > MAX_GRID || ny > MAX_GRID {
        return Err(format!("roughing grid exceeds {MAX_GRID} cells a side"));
    }
    let cell = number(&p["cell"], "cell")?;
    let base = number(&p["base"], "base")?;
    let drive = if s.drive < s.tris.len() { s.drive } else { 0 };
    let tris = s.tris.len();
    let threads = worker_threads();
    let per = tris.div_ceil(threads);
    let partial = par_map(threads, |w| -> Result<(Vec<f64>, Vec<u8>)> {
        let mut top = vec![f64::NEG_INFINITY; nx * ny];
        let mut flags = vec![0u8; if drive > 0 { nx * ny } else { 0 }];
        for t in w * per..((w + 1) * per).min(tris) {
            // The cache keeps single precision while documents round bounds to 1e-6 mm, so a
            // stock top set from the bounds may sit a hair under the model: allow 0.001 mm.
            let tri = s.tri(t).map(|q| [q[0] - origin[0], q[1] - origin[1], q[2] - origin[2]]);
            if tri.iter().any(|q| q[2] > 1e-3) {
                return Err("model exceeds stock top Z=0".into());
            }
            let tri = tri.map(|q| [q[0], q[1], q[2].min(0.0)]);
            let bx = [tri[0][0].min(tri[1][0]).min(tri[2][0]), tri[0][0].max(tri[1][0]).max(tri[2][0])];
            let by = [tri[0][1].min(tri[1][1]).min(tri[2][1]), tri[0][1].max(tri[1][1]).max(tri[2][1])];
            // Cells whose closed square meets the triangle's box, as the recipe's candidate test.
            let range = |lo: f64, hi: f64, n: usize| -> (i64, i64) {
                (((lo / cell).ceil() as i64 - 1).max(0), ((hi / cell).floor() as i64).min(n as i64 - 1))
            };
            let (j0, j1) = range(by[0], by[1], ny);
            let (i0, i1) = range(bx[0], bx[1], nx);
            for j in j0..=j1 {
                let (j, y) = (j as usize, j as f64 * cell);
                if !(by[0] <= y + cell && by[1] >= y) {
                    continue;
                }
                for i in i0..=i1 {
                    let (i, x) = (i as usize, i as f64 * cell);
                    if !(bx[0] <= x + cell && bx[1] >= x) {
                        continue;
                    }
                    let k = j * nx + i;
                    if t < drive {
                        let a = contains_xy(&tri, x, y);
                        let b1 = contains_xy(&tri, x + cell, y);
                        let c = contains_xy(&tri, x + cell, y + cell);
                        let d = contains_xy(&tri, x, y + cell);
                        flags[k] |= (a && b1 && c) as u8 | ((a && c && d) as u8) << 1 | ((a && b1 && d) as u8) << 2 | ((b1 && c && d) as u8) << 3;
                        // A dense scan has triangles far smaller than a cell, so one covering a
                        // whole half cell is rare: the cell centre over a selected face counts too.
                        flags[k] |= (contains_xy(&tri, x + cell / 2.0, y + cell / 2.0) as u8) << 4;
                    }
                    let mut f = clip(&tri, 0, x, 1.0);
                    f = clip(&f, 0, x + cell, -1.0);
                    f = clip(&f, 1, y, 1.0);
                    f = clip(&f, 1, y + cell, -1.0);
                    for q in f {
                        top[k] = top[k].max(q[2]);
                    }
                }
            }
        }
        Ok((top, flags))
    })?;
    let mut top = vec![base; nx * ny];
    let mut flags = vec![0u8; nx * ny];
    for (t, f) in partial {
        for k in 0..nx * ny {
            top[k] = top[k].max(t[k]);
        }
        for (k, v) in f.into_iter().enumerate() {
            flags[k] |= v;
        }
    }
    Ok((0..ny)
        .map(|j| {
            (0..nx)
                .map(|i| {
                    let k = j * nx + i;
                    let f = flags[k];
                    if drive == 0 || (f & 3 == 3) || (f & 12 == 12) || (f & 16 != 0) { top[k] } else { 0.0 }
                })
                .collect()
        })
        .collect())
}

/// The depths below the stock top that a heightfield is cleared at, shallowest first: the
/// step-down levels and, since a fine native grid has a distinct height in almost every cell,
/// only the heights shared by at least a cutter footprint of cells.
pub(crate) fn levels(g: &[Vec<f64>], c: f64, r: f64, down: f64, floor: f64) -> Result<Vec<f64>> {
    let mut deepest: f64 = 0.0;
    let mut counts: std::collections::BTreeMap<u64, usize> = std::collections::BTreeMap::new();
    for row in g {
        for &v in row {
            if v > 0.0 {
                return Err("target above initial stock".into());
            }
            deepest = deepest.max(-v - floor);
            if v + floor < 0.0 {
                *counts.entry((-v - floor).to_bits()).or_insert(0) += 1;
            }
        }
    }
    let footprint = ((PI * r * r) / (c * c)).ceil().max(1.0) as usize;
    let mut levels: Vec<f64> = counts.into_iter().filter(|&(_, n)| n >= footprint).map(|(b, _)| f64::from_bits(b)).collect();
    for k in 0..(deepest / down).ceil() as usize {
        levels.push(deepest.min((k + 1) as f64 * down));
    }
    levels.sort_by(f64::total_cmp);
    levels.dedup();
    Ok(levels)
}

/// Level-by-level raster clearing of a heightfield (recipe terrain for mesh roughing).
fn rough(p: &Value, g: &[Vec<f64>]) -> Result<Vec<Value>> {
    let (ny, nx) = (g.len(), g[0].len());
    let c = number(&p["cell"], "cell")?;
    let r = number(&p["dia"], "dia")? / 2.0;
    let step = number(&p["step"], "step")?;
    let down = number(&p["down"], "down")?;
    let side = number(&p["side"], "side")?;
    let floor = number(&p["floor"], "floor")?;
    let safe = number(&p["safe"], "safe")?;
    if !(step <= 2.0 * r && nx as f64 * c > 2.0 * r && ny as f64 * c > 2.0 * r) {
        return Err("incompatible grid or cutter size".into());
    }
    let levels = levels(g, c, r, down, floor)?;
    let rows = ((ny as f64 * c - 2.0 * r) / step).ceil() as usize;
    let reach = r + side;
    let mut moves = Moves::new();
    for (li, depth) in levels.iter().enumerate() {
        let z = -depth;
        let spans = par_map(rows + 1, |h| -> Result<(f64, Vec<[f64; 2]>)> {
            let y = r + (ny as f64 * c - 2.0 * r) * h as f64 / rows as f64;
            let mut blocked = Vec::new();
            let j0 = (((y - reach) / c).floor() - 1.0).max(0.0) as usize;
            let j1 = (((y + reach) / c).ceil() as usize + 1).min(ny);
            for (j, row) in g.iter().enumerate().take(j1).skip(j0) {
                let dy = (j as f64 * c - y).max(y - (j + 1) as f64 * c).max(0.0);
                if dy < reach {
                    let dx = (reach * reach - dy * dy).max(0.0).sqrt();
                    for (i, &v) in row.iter().enumerate() {
                        if v + floor > z + 1e-9 {
                            blocked.push([i as f64 * c - dx, (i + 1) as f64 * c + dx]);
                        }
                    }
                }
            }
            let (lo, hi) = (r, nx as f64 * c - r);
            let blocked = merge(lo, hi, blocked);
            let mut out = Vec::new();
            for [mut a, zz] in merge(lo, hi, vec![[0.0, nx as f64 * c]]) {
                for &[l, h] in &blocked {
                    if l >= zz {
                        break;
                    }
                    if h <= a {
                        continue;
                    }
                    if l > a {
                        out.push([a, l]);
                    }
                    a = a.max(h);
                }
                if a < zz {
                    out.push([a, zz]);
                }
            }
            Ok((y, out))
        })?;
        for (y, row) in spans {
            for s in row {
                moves.put("rapid", [s[0], y, safe])?;
                moves.put("entry", [s[0], y, z])?;
                moves.put("cut", [s[1], y, z])?;
                moves.put("retract", [s[1], y, safe])?;
            }
        }
        report_progress("mesh", (li + 1) as f64, levels.len() as f64);
    }
    Ok(moves.list)
}

/// The first open boundary edge of a facet list as [facet, side]: the edge the page picks as the
/// start of equidistant and scallop finishing on inline faces.
fn first_boundary(mesh: &[Tri]) -> Result<[usize; 2]> {
    use std::collections::HashMap;
    let key = |q: P| q.map(|n| (n * 1e7).round() as i64);
    let mut seen: HashMap<([i64; 3], [i64; 3]), (usize, usize, bool)> = HashMap::new();
    for (i, t) in mesh.iter().enumerate() {
        for j in 0..3 {
            let (a, b) = (key(t[j]), key(t[(j + 1) % 3]));
            let id = if a <= b { (a, b) } else { (b, a) };
            seen.entry(id).and_modify(|e| e.2 = false).or_insert((i, j, true));
        }
    }
    seen.values().filter(|e| e.2).map(|e| [e.0, e.1]).min().ok_or_else(|| "equidistant finishing needs selected faces with an open boundary".into())
}

/// Plan an operation whose geometry is a cached-mesh handle.
pub fn plan(job: &Value, spec: &Value) -> Result<Value> {
    let method = job["method"].as_str().ok_or("missing method")?;
    if !METHODS.contains(&method) {
        return Err("cached meshes support mesh roughing and finishing methods".into());
    }
    let p = &job["parameters"];
    let handle = handle(job).ok_or("missing mesh handle")?;
    report_progress("mesh", 0.0, 1.0);
    let s = load(handle)?;
    if FACET_PLANNERS.contains(&method) {
        // As on inline faces, only the selected faces: they start at their first open boundary
        // edge, since seed edges picked on a preview do not number the cached facets.
        let mesh: Vec<Tri> = (0..s.drive).map(|i| s.tri(i)).collect();
        drop(s);
        let mut p = p.clone();
        let mut result = match method {
            "mesh_rest_corner" => crate::rest_corner::plan_on(&p, &mesh, &mut |st, d, t| report_progress(st, d, t), FACET_PLANNER_SCALE, FACET_PLANNER_WORK)?,
            _ => {
                p["seed_edges"] = json!([first_boundary(&mesh)?]);
                if method == "mesh_scallop" {
                    crate::scallop_mesh::plan_on(&p, &mesh, FACET_PLANNER_SCALE, FACET_PLANNER_WORK)?
                } else {
                    crate::geodesic::plan_on(&p, &mesh, FACET_PLANNER_SCALE, FACET_PLANNER_WORK)?
                }
            }
        };
        result["native_mesh"] = json!({"triangles": mesh.len(), "drive": mesh.len()});
        return Ok(result);
    }
    if method == "mesh_steep_shallow" && p["zones"] == "contour" {
        return crate::steep_shallow::plan(job, spec, &s);
    }
    let mut result = json!({"method": method, "machine": spec["machine"], "coordinates": spec["axes"], "verification": "virtual_feature_geometry", "native_mesh": {"triangles": s.tris.len(), "drive": s.drive}});
    let moves = if method == "mesh_rough" {
        let grid = heightfield(p, &s)?;
        drop(s);
        let moves = rough(p, &grid)?;
        result["target_grid"] = json!(grid);
        moves
    } else if method == "mesh_adaptive" {
        let grid = heightfield(p, &s)?;
        drop(s);
        let (moves, report) = crate::mesh_adaptive::clear(p, &grid)?;
        result["target_grid"] = json!(grid);
        result["adaptive"] = report;
        result["cut_direction"] = json!("climb");
        moves
    } else {
        // Every cut keeps a ball of this radius clear of all loaded facets by this margin.
        result["native_mesh"]["ball_radius_mm"] = json!(number(&p["dia"], "dia")? / 2.0);
        result["native_mesh"]["ball_clearance_mm"] = json!(number(&p["allow"], "allow")? + 0.001);
        patterns(p, method, &s)?
    };
    result["moves"] = Value::Array(moves);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plate() -> Surface {
        // A 20 x 10 mm plate at Z-2 with a 4 mm square boss to Z-1, as 0.5 mm facets.
        let mut tris = Vec::new();
        let z = |x: f32, y: f32| if (8.0..12.0).contains(&x) && (3.0..7.0).contains(&y) { -1.0 } else { -2.0 };
        for i in 0..40 {
            for j in 0..20 {
                let (x, y) = (i as f32 * 0.5, j as f32 * 0.5);
                let h = z(x + 0.25, y + 0.25);
                tris.push([[x, y, h], [x + 0.5, y, h], [x + 0.5, y + 0.5, h]]);
                tris.push([[x, y, h], [x + 0.5, y + 0.5, h], [x, y + 0.5, h]]);
            }
        }
        let drive = tris.len();
        Surface { tris, drive }
    }

    #[test]
    fn spiral_sampling_stabilizes_ulp_noise_and_preserves_gaps() {
        let x = 14.69761385669101_f64;
        let y = 11.073310492320672_f64;
        let a = surface::spiral_xy(x, y, 0., 0.);
        assert_eq!(a, surface::spiral_xy(f64::from_bits(x.to_bits() + 1), y, 0., 0.));
        assert!((a[0] - x).abs() < 1e-10 && (a[1] - y).abs() < 1e-10);
        let b = surface::spiral_xy(14.7721295, 10.9552330, 0., 0.);
        let first = [[0., 1e-8, 0.], [32., 24. + 1e-8, 0.], [0., 24., 0.]];
        let second = [[32., 24., 0.], [0., 0., 0.], [31., 0., 0.]];
        assert!(facet_interval(&first, a, b, 0, 0.)[1] < facet_interval(&second, a, b, 0, 0.)[0]);
    }

    #[test]
    fn wide_triangles_stay_out_of_the_bins_and_in_every_query() {
        // A dense 20 x 20 mm terrain over a solid bottom of two triangles spanning it all.
        let mut tris = Vec::new();
        let z = |x: f32, y: f32| -1.0 + 0.3 * (x * 0.7).sin() * (y * 0.5).cos();
        for j in 0..200 {
            for i in 0..200 {
                let (x, y) = (i as f32 * 0.1, j as f32 * 0.1);
                tris.push([[x, y, z(x, y)], [x + 0.1, y, z(x + 0.1, y)], [x + 0.1, y + 0.1, z(x + 0.1, y + 0.1)]]);
                tris.push([[x, y, z(x, y)], [x + 0.1, y + 0.1, z(x + 0.1, y + 0.1)], [x, y + 0.1, z(x, y + 0.1)]]);
            }
        }
        tris.push([[0.0, 0.0, -5.0], [20.0, 20.0, -5.0], [20.0, 0.0, -5.0]]);
        tris.push([[0.0, 0.0, -5.0], [0.0, 20.0, -5.0], [20.0, 20.0, -5.0]]);
        let s = Surface { drive: tris.len(), tris };
        let ix = Index::new(&s);
        assert_eq!(ix.wide, vec![80000, 80001]);
        assert!(ix.bins.iter().all(|b| b[1] - b[0] < 1.0), "bin boxes stay local");
        let mut got = Vec::new();
        ix.rect(5.0, 5.3, 7.0, 7.2, |t| got.push(t));
        assert!(got.contains(&80000) && got.contains(&80001));
        let mut line = Vec::new();
        ix.along([1.0, 1.0], [19.0, 3.0], &mut line);
        assert!(line.contains(&80000));
        for (x, y) in [(5.05, 7.31), (12.4, 3.3), (0.2, 19.7)] {
            let brute = (0..s.tris.len()).map(|t| surface::contact(x, y, &s.tri(t), 2.0)).fold(f64::NEG_INFINITY, f64::max);
            assert_eq!(drop_ball(&s, &ix, x, y, 2.0), brute);
        }
    }

    #[test]
    fn index_queries_match_a_full_scan() {
        let s = plate();
        let ix = Index::new(&s);
        let mut got = Vec::new();
        ix.rect(3.1, 4.2, 2.0, 2.6, |t| got.push(t));
        got.sort_unstable();
        let want: Vec<usize> = (0..s.tris.len())
            .filter(|&t| {
                let b = ix.boxes[t];
                !((b[0] as f64) > 4.2 || (b[1] as f64) < 3.1 || (b[2] as f64) > 2.6 || (b[3] as f64) < 2.0)
            })
            .collect();
        assert_eq!(got, want);
        let mut line = Vec::new();
        ix.along([0.1, 0.1], [19.9, 9.9], &mut line);
        for t in 0..s.tris.len() {
            if facet_interval(&s.tri(t), [0.1, 0.1], [19.9, 9.9], 0, 1.0) != [0.0, 0.0] {
                let v = facet_interval(&s.tri(t), [0.1, 0.1], [19.9, 9.9], 0, 1.0);
                if v[1] > v[0] + 1e-10 {
                    assert!(line.binary_search(&(t as u32)).is_ok(), "{t}");
                }
            }
        }
    }

    #[test]
    fn drop_and_chord_match_the_brute_force_recipe() {
        let s = plate();
        let ix = Index::new(&s);
        let r = 1.5;
        for (x, y) in [(5.0, 5.0), (9.0, 5.0), (7.2, 4.4), (12.6, 6.9)] {
            let brute = (0..s.tris.len()).map(|t| surface::contact(x, y, &s.tri(t), r)).fold(f64::NEG_INFINITY, f64::max);
            assert_eq!(drop_ball(&s, &ix, x, y, r), brute);
        }
        // Over the flat plate the tip sits on it; near the boss the ball rides up its edge.
        let h = ball_chord(&s, &ix, [2.0, 5.0, 0.0], [3.0, 5.0, 0.0], 1.0, 0.0).unwrap();
        assert!((h[0] + 1.999).abs() < 1e-9 && (h[1] + 1.999).abs() < 1e-9, "{h:?}");
        let h = ball_chord(&s, &ix, [6.5, 5.0, 0.0], [7.5, 5.0, 0.0], 1.0, 0.0).unwrap();
        assert!(h[1] > -1.999 && h[1] <= -0.999 + 1e-9, "{h:?}");
    }

    #[test]
    fn pruned_contacts_equal_the_full_scan_on_a_dome() {
        // A finely faceted dome: the pruning bounds must never drop the deciding facet.
        let mut tris = Vec::new();
        let h = |x: f32, y: f32| -> f32 { 3.0 - (x - 5.0).powi(2) * 0.08 - (y - 5.0).powi(2) * 0.05 + (x * 3.0).sin() * 0.05 };
        for i in 0..50 {
            for j in 0..50 {
                let (x, y) = (i as f32 * 0.2, j as f32 * 0.2);
                let p = |u: f32, v: f32| [u, v, h(u, v)];
                tris.push([p(x, y), p(x + 0.2, y), p(x + 0.2, y + 0.2)]);
                tris.push([p(x, y), p(x + 0.2, y + 0.2), p(x, y + 0.2)]);
            }
        }
        let drive = tris.len();
        let s = Surface { tris, drive };
        let ix = Index::new(&s);
        for (a, b) in [([1.0, 1.0], [1.3, 1.1]), ([5.0, 5.0], [4.7, 5.2]), ([8.9, 2.0], [8.9, 2.4]), ([2.5, 7.5], [2.2, 7.9])] {
            for r in [0.5, 1.5] {
                let got = ball_chord(&s, &ix, [a[0], a[1], 0.0], [b[0], b[1], 0.0], r, 0.1).unwrap();
                let want = ball_chord_full(&s, &ix, [a[0], a[1], 0.0], [b[0], b[1], 0.0], r, 0.1);
                assert_eq!(got, want, "{a:?} {b:?} {r}");
            }
        }
    }

    #[test]
    fn dense_selected_faces_keep_their_cells_when_others_bound_the_roughing() {
        // A 10 mm floor at Z-1 in 0.1 mm triangles is selected; a block beside it only bounds.
        let mut tris = Vec::new();
        for j in 0..100 {
            for i in 0..100 {
                let (x, y) = (i as f32 * 0.1, j as f32 * 0.1);
                tris.push([[x, y, -1.0], [x + 0.1, y, -1.0], [x + 0.1, y + 0.1, -1.0]]);
                tris.push([[x, y, -1.0], [x + 0.1, y + 0.1, -1.0], [x, y + 0.1, -1.0]]);
            }
        }
        let drive = tris.len();
        tris.push([[12.0, 0.0, -0.5], [14.0, 0.0, -0.5], [14.0, 10.0, -0.5]]);
        let s = Surface { tris, drive };
        let p = json!({"mesh_origin": [0, 0, 0], "nx": 28, "ny": 20, "cell": 0.5, "base": -5});
        let g = heightfield(&p, &s).unwrap();
        assert_eq!(g[10][10], -1.0, "selected floor");
        assert_eq!(g[10][26], 0.0, "bounding block stays at the stock top");
    }

    #[test]
    fn roughing_clears_around_the_boss_and_stops_at_the_floor() {
        let s = plate();
        let p = json!({"mesh_origin": [0, 0, 0], "nx": 40, "ny": 20, "cell": 0.5, "base": -5, "dia": 2, "step": 1, "down": 1.5, "side": 0, "floor": 0, "safe": 3});
        let g = heightfield(&p, &s).unwrap();
        assert_eq!(g[10][20], -1.0);
        assert_eq!(g[1][1], -2.0);
        let moves = rough(&p, &g).unwrap();
        let cuts: Vec<P> = moves.iter().filter(|m| m["kind"] == "cut").map(|m| serde_json::from_value(m["xyz"].clone()).unwrap()).collect();
        let zs: std::collections::BTreeSet<i64> = cuts.iter().map(|q| (q[2] * 1000.0).round() as i64).collect();
        assert_eq!(zs.into_iter().collect::<Vec<_>>(), vec![-2000, -1500, -1000]);
        // At Z-1.5 no cut crosses the boss footprint grown by the cutter radius.
        for m in moves.windows(2) {
            if m[1]["kind"] == "cut" && m[1]["xyz"][2] == -1.5 {
                let (a, b) = (m[0]["xyz"][0].as_f64().unwrap(), m[1]["xyz"][0].as_f64().unwrap());
                let y = m[1]["xyz"][1].as_f64().unwrap();
                if y > 2.0 && y < 8.0 {
                    assert!(b <= 7.0 + 1e-9 || a >= 13.0 - 1e-9, "{a} {b} {y}");
                }
            }
        }
    }
}
