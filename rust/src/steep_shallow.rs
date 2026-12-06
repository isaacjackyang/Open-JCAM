//! Steep/shallow zoned ball finishing (SDD §12 G5): constant-Z contours on steep zones and a
//! raster on shallow ones, with overlapping zones and stay-down links.
//!
//! A grid of ball tip heights (drop cutter on every loaded facet) is classified by the slope of
//! the tip surface, which is the slope of the surface where the ball touches it. Nodes whose
//! touching facet is a selected (drive) facet and whose slope exceeds the split angle are steep,
//! the other drive nodes shallow; each zone is widened by the overlap. Steep zones are cut along
//! the level lines of the tip grid, from the top down, with the higher side (the wall) on the
//! right for climb milling; shallow zones are cut along X rows. Level spacing step·sin(split)
//! and row spacing step·cos(split) keep the distance between neighbouring passes, measured on
//! the surface of their own zone, within the surface stepover. Every cut, link included, is a
//! chord lifted so the swept ball clears all loaded facets by the allowance.
use crate::meshcam::{ball_chord, drop_ball_facet, par_map_report, Index, Moves, Surface};
use crate::methods::{progress_span, report_part};
use crate::Result;
use serde_json::{json, Value};
use std::collections::HashMap;

type P = [f64; 3];

fn number(v: &Value, what: &str) -> Result<f64> {
    v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| format!("missing {what}"))
}

/// Ball tip heights and zone masks on a regular grid.
struct Grid {
    x0: f64,
    y0: f64,
    g: f64,
    nx: usize,
    ny: usize,
    /// Tip height; negative infinity where no facet is within reach.
    h: Vec<f64>,
    steep: Vec<bool>,
    shallow: Vec<bool>,
}

impl Grid {
    fn at(&self, i: usize, j: usize) -> f64 {
        self.h[j * self.nx + i]
    }
    fn xy(&self, i: usize, j: usize) -> [f64; 2] {
        [self.x0 + i as f64 * self.g, self.y0 + j as f64 * self.g]
    }
    fn nearest(&self, x: f64, y: f64) -> Option<usize> {
        let i = ((x - self.x0) / self.g).round();
        let j = ((y - self.y0) / self.g).round();
        if i < 0.0 || j < 0.0 || i as usize >= self.nx || j as usize >= self.ny {
            return None;
        }
        Some(j as usize * self.nx + i as usize)
    }
}

/// Widens a mask by `radius` within `allowed`.
fn dilate(mask: &[bool], allowed: &[bool], nx: usize, ny: usize, radius: f64, g: f64) -> Vec<bool> {
    let k = (radius / g).floor() as isize;
    if k <= 0 {
        return mask.to_vec();
    }
    let disk: Vec<(isize, isize)> = (-k..=k).flat_map(|dj| (-k..=k).map(move |di| (di, dj))).filter(|&(di, dj)| ((di * di + dj * dj) as f64).sqrt() * g <= radius + 1e-9).collect();
    let mut out = mask.to_vec();
    for j in 0..ny {
        for i in 0..nx {
            if !mask[j * nx + i] {
                continue;
            }
            for &(di, dj) in &disk {
                let (u, v) = (i as isize + di, j as isize + dj);
                if u >= 0 && v >= 0 && (u as usize) < nx && (v as usize) < ny {
                    let n = v as usize * nx + u as usize;
                    if allowed[n] {
                        out[n] = true;
                    }
                }
            }
        }
    }
    out
}

/// Level lines of the tip grid at `z` inside the steep mask, each oriented with the higher
/// side on its right; closed lines repeat their first point.
/// Crossing points are found by bisection on the exact tip height `tip`, since the grid alone
/// would misplace them where the tip surface creases (at inside corners).
fn contours(gr: &Grid, z: f64, tip: &(dyn Fn(f64, f64) -> f64 + Sync)) -> Vec<Vec<[f64; 2]>> {
    // Crossing points are keyed by edge: (node index, 0 for the +X edge, 1 for the +Y edge).
    type Key = (usize, u8);
    let point = |a: (usize, usize), b: (usize, usize)| -> [f64; 2] {
        let (mut pa, mut pb) = (gr.xy(a.0, a.1), gr.xy(b.0, b.1));
        if gr.at(a.0, a.1) > z {
            std::mem::swap(&mut pa, &mut pb);
        }
        // pa below the level, pb above.
        for _ in 0..16 {
            let m = [(pa[0] + pb[0]) / 2.0, (pa[1] + pb[1]) / 2.0];
            if tip(m[0], m[1]) > z {
                pb = m;
            } else {
                pa = m;
            }
        }
        [(pa[0] + pb[0]) / 2.0, (pa[1] + pb[1]) / 2.0]
    };
    let mut segs: Vec<(Key, Key, [f64; 2], [f64; 2])> = Vec::new();
    for j in 0..gr.ny - 1 {
        for i in 0..gr.nx - 1 {
            let c = [(i, j), (i + 1, j), (i + 1, j + 1), (i, j + 1)];
            let v = c.map(|(a, b)| gr.at(a, b));
            if v.iter().any(|h| !h.is_finite()) {
                continue;
            }
            // Lines through a cell with a steep corner belong to the steep zone.
            if !c.iter().any(|&(a, b)| gr.steep[b * gr.nx + a]) {
                continue;
            }
            let above = v.map(|h| h > z);
            // Cell edges in order: bottom, right, top, left, with their keys.
            let edges: [((usize, usize), (usize, usize), Key); 4] = [
                (c[0], c[1], (j * gr.nx + i, 0)),
                (c[1], c[2], (j * gr.nx + i + 1, 1)),
                (c[3], c[2], ((j + 1) * gr.nx + i, 0)),
                (c[0], c[3], (j * gr.nx + i, 1)),
            ];
            let crossing: Vec<usize> = (0..4).filter(|&e| above[e] != above[(e + 1) % 4]).collect();
            let pairs: Vec<(usize, usize)> = match crossing.len() {
                2 => vec![(crossing[0], crossing[1])],
                4 => {
                    // A saddle: the cell centre decides which corners join.
                    let centre = v.iter().sum::<f64>() / 4.0 > z;
                    if centre == above[0] {
                        vec![(0, 1), (2, 3)]
                    } else {
                        vec![(3, 0), (1, 2)]
                    }
                }
                _ => continue,
            };
            for (ea, eb) in pairs {
                let (pa, pb) = (point(edges[ea].0, edges[ea].1), point(edges[eb].0, edges[eb].1));
                // The higher corner of the first crossed edge goes on the right.
                let (u, w) = (edges[ea].0, edges[ea].1);
                let high = if gr.at(u.0, u.1) > z { gr.xy(u.0, u.1) } else { gr.xy(w.0, w.1) };
                let d = [pb[0] - pa[0], pb[1] - pa[1]];
                let right = d[0] * (high[1] - pa[1]) - d[1] * (high[0] - pa[0]) < 0.0;
                if right {
                    segs.push((edges[ea].2, edges[eb].2, pa, pb));
                } else {
                    segs.push((edges[eb].2, edges[ea].2, pb, pa));
                }
            }
        }
    }
    let by_start: HashMap<Key, usize> = segs.iter().enumerate().map(|(k, s)| (s.0, k)).collect();
    let by_end: HashMap<Key, usize> = segs.iter().enumerate().map(|(k, s)| (s.1, k)).collect();
    let mut used = vec![false; segs.len()];
    let mut out = Vec::new();
    for k in 0..segs.len() {
        if used[k] {
            continue;
        }
        // Walk back to the start of an open line, then forward.
        let mut first = k;
        while let Some(&b) = by_end.get(&segs[first].0) {
            if b == k || used[b] {
                break;
            }
            first = b;
            if first == k {
                break;
            }
        }
        let mut line = vec![segs[first].2];
        let mut at = first;
        loop {
            used[at] = true;
            line.push(segs[at].3);
            match by_start.get(&segs[at].1) {
                Some(&n) if !used[n] => at = n,
                _ => break,
            }
        }
        if line.len() >= 2 {
            out.push(line);
        }
    }
    out
}

struct Planner<'a> {
    s: &'a Surface,
    ix: &'a Index,
    r: f64,
    allow: f64,
    seg: f64,
    safe: f64,
    link: f64,
    moves: Moves,
    last: Option<P>,
    links: usize,
    retracts: usize,
}

impl Planner<'_> {
    /// Lifted chords along a polyline, split into pieces no longer than the segment length.
    fn chords(&self, pts: &[[f64; 2]]) -> Result<Vec<([f64; 2], [f64; 2], [f64; 2])>> {
        let mut out = Vec::new();
        for w in pts.windows(2) {
            let (a, b) = (w[0], w[1]);
            let n = ((b[0] - a[0]).hypot(b[1] - a[1]) / self.seg).ceil().max(1.0) as usize;
            for k in 0..n {
                let s = [a[0] + (b[0] - a[0]) * k as f64 / n as f64, a[1] + (b[1] - a[1]) * k as f64 / n as f64];
                let e = [a[0] + (b[0] - a[0]) * (k + 1) as f64 / n as f64, a[1] + (b[1] - a[1]) * (k + 1) as f64 / n as f64];
                if (e[0] - s[0]).hypot(e[1] - s[1]) < 1e-9 {
                    continue;
                }
                let h = ball_chord(self.s, self.ix, [s[0], s[1], 0.0], [e[0], e[1], 0.0], self.r, self.allow)?;
                out.push((s, e, h));
            }
        }
        Ok(out)
    }
    /// Cuts a polyline, linking to its start at the surface when it is near enough.
    fn pass(&mut self, pts: &[[f64; 2]]) -> Result<()> {
        let cuts = self.chords(pts)?;
        let Some(first) = cuts.first() else { return Ok(()) };
        let start = first.0;
        let mut linked = false;
        if let Some(l) = self.last {
            let gap = (start[0] - l[0]).hypot(start[1] - l[1]);
            if gap <= self.link {
                if gap < 1e-9 {
                    linked = true;
                } else if let Ok(link) = self.chords(&[[l[0], l[1]], start]) {
                    for (s, e, h) in link {
                        self.moves.put("cut", [s[0], s[1], h[0]])?;
                        self.moves.put("cut", [e[0], e[1], h[1]])?;
                    }
                    linked = true;
                    self.links += 1;
                }
            }
            if !linked {
                self.moves.put("retract", [l[0], l[1], self.safe])?;
                self.retracts += 1;
            }
        }
        if !linked {
            self.moves.put("rapid", [start[0], start[1], self.safe])?;
            self.moves.put("entry", [start[0], start[1], first.2[0]])?;
        }
        for (s, e, h) in &cuts {
            self.moves.put("cut", [s[0], s[1], h[0]])?;
            self.moves.put("cut", [e[0], e[1], h[1]])?;
        }
        let end = cuts.last().unwrap();
        self.last = Some([end.1[0], end.1[1], end.2[1]]);
        Ok(())
    }
}

/// Plans contour zoning of mesh_steep_shallow on a loaded surface.
pub fn plan(job: &Value, spec: &Value, s: &Surface) -> Result<Value> {
    let p = &job["parameters"];
    let dia = number(&p["dia"], "dia")?;
    let r = dia / 2.0;
    let allow = number(&p["allow"], "allow")?;
    let step = number(&p["surface_step"], "surface_step")?;
    if step > dia {
        return Err("mesh stepover exceeds cutter diameter".into());
    }
    let split = p.get("split_angle").map(|v| number(v, "split angle")).transpose()?.unwrap_or(45.0);
    let overlap = p.get("overlap_mm").map(|v| number(v, "zone overlap")).transpose()?.unwrap_or(0.0).max(0.0);
    let link = p.get("link_mm").map(|v| number(v, "link")).transpose()?.unwrap_or(0.0).max(0.0);
    let climb = job["cut_direction"].as_str() != Some("conventional");
    let reach = r + allow + 0.001;
    let ix = Index::new(s);
    let bounds = |tris: &[[[f32; 3]; 3]]| {
        let (mut lo, mut hi) = ([f64::INFINITY; 3], [f64::NEG_INFINITY; 3]);
        for t in tris {
            for q in t {
                for k in 0..3 {
                    lo[k] = lo[k].min(q[k] as f64);
                    hi[k] = hi[k].max(q[k] as f64);
                }
            }
        }
        (lo, hi)
    };
    let (lo, hi) = bounds(&s.tris[..s.drive]);
    let top = bounds(&s.tris).1;
    let safe = top[2] + number(&p["safe"], "safe")? + allow + 0.002;
    // Ball centres stay over the extent of the drive faces.
    let (x0, y0, x1, y1) = (lo[0], lo[1], hi[0], hi[1]);
    let mut g = (step / 2.0).min(r / 4.0);
    while ((x1 - x0) / g + 1.0) * ((y1 - y0) / g + 1.0) > 4_000_000.0 {
        g *= 1.25;
    }
    let (nx, ny) = (((x1 - x0) / g).ceil() as usize + 1, ((y1 - y0) / g).ceil() as usize + 1);
    // Shares of the plan: the tip-height grid, the steep contours, the shallow rows.
    let rows = progress_span(0.0, 0.6, || {
        par_map_report(Some("mesh"), ny, |j| {
            Ok((0..nx)
                .map(|i| {
                    let (z, t) = drop_ball_facet(s, &ix, x0 + i as f64 * g, y0 + j as f64 * g, reach);
                    (if z.is_finite() { z - r } else { f64::NEG_INFINITY }, t < s.drive)
                })
                .collect::<Vec<_>>())
        })
    })?;
    let h: Vec<f64> = rows.iter().flatten().map(|v| v.0).collect();
    let drive: Vec<bool> = rows.iter().flatten().map(|v| v.1 && v.0.is_finite()).collect();
    let tan = split.to_radians().tan();
    let mut steep = vec![false; nx * ny];
    let mut shallow = vec![false; nx * ny];
    for j in 0..ny {
        for i in 0..nx {
            let n = j * nx + i;
            if !drive[n] {
                continue;
            }
            // Central differences where both neighbours exist, one-sided otherwise.
            let slope = |a: Option<f64>, b: Option<f64>, c: f64| match (a.filter(|v| v.is_finite()), b.filter(|v| v.is_finite())) {
                (Some(a), Some(b)) => (b - a) / (2.0 * g),
                (Some(a), None) => (c - a) / g,
                (None, Some(b)) => (b - c) / g,
                _ => 0.0,
            };
            let c = h[n];
            let gx = slope((i > 0).then(|| h[n - 1]), (i + 1 < nx).then(|| h[n + 1]), c);
            let gy = slope((j > 0).then(|| h[n - nx]), (j + 1 < ny).then(|| h[n + nx]), c);
            if gx.hypot(gy) > tan {
                steep[n] = true;
            } else {
                shallow[n] = true;
            }
        }
    }
    // One grid step more than the overlap asked for, so the zones always meet.
    let steep = dilate(&steep, &drive, nx, ny, overlap + g, g);
    let shallow = dilate(&shallow, &drive, nx, ny, overlap + g, g);
    let gr = Grid { x0, y0, g, nx, ny, h, steep, shallow };
    let mut pl = Planner { s, ix: &ix, r, allow, seg: step.min(r), safe, link, moves: Moves::new(), last: None, links: 0, retracts: 0 };

    // Steep zones: level lines from the top down, each started nearest the previous end.
    // Levels span the steep nodes and their neighbours, so the lowest level reaches the crease
    // where a wall meets the floor.
    let zs: Vec<f64> = (0..nx * ny)
        .filter(|&n| {
            let (i, j) = ((n % nx) as isize, (n / nx) as isize);
            (-1..=1).any(|dj| (-1..=1).any(|di| {
                let (u, v) = (i + di, j + dj);
                u >= 0 && v >= 0 && (u as usize) < nx && (v as usize) < ny && gr.steep[v as usize * nx + u as usize]
            }))
        })
        .map(|n| gr.h[n])
        .filter(|z| z.is_finite())
        .collect();
    let mut levels = 0;
    if let (Some(zmax), Some(zmin)) = (zs.iter().cloned().reduce(f64::max), zs.iter().cloned().reduce(f64::min)) {
        let dz = step * split.to_radians().sin();
        let n = ((zmax - zmin) / dz).ceil().max(1.0) as usize;
        for k in 0..=n {
            report_part("mesh", 0.6, 0.9, k as f64 / n as f64);
            let z = (zmax - (zmax - zmin) * k as f64 / n as f64).clamp(zmin + 1e-6, zmax - 1e-6);
            let mut lines = contours(&gr, z, &|x, y| drop_ball_facet(s, &ix, x, y, reach).0 - r);
            if lines.is_empty() {
                continue;
            }
            levels += 1;
            if !climb {
                for l in &mut lines {
                    l.reverse();
                }
            }
            while !lines.is_empty() {
                let at = pl.last.map_or([lines[0][0][0], lines[0][0][1]], |l| [l[0], l[1]]);
                // The nearest line, entered at its nearest point when it is closed.
                let mut best = (f64::INFINITY, 0, 0);
                for (k, l) in lines.iter().enumerate() {
                    let closed = l.len() > 3 && (l[0][0] - l[l.len() - 1][0]).hypot(l[0][1] - l[l.len() - 1][1]) < 1e-9;
                    let candidates = if closed { 0..l.len() - 1 } else { 0..1 };
                    for v in candidates {
                        let d = (l[v][0] - at[0]).hypot(l[v][1] - at[1]);
                        if d < best.0 {
                            best = (d, k, v);
                        }
                    }
                }
                let mut l = lines.swap_remove(best.1);
                if best.2 > 0 {
                    l.pop();
                    l.rotate_left(best.2);
                    l.push(l[0]);
                }
                pl.pass(&l)?;
            }
        }
    }

    // Shallow zones: X rows split where they leave the zone. The next run is the one with an end
    // nearest the last position, so rows alternate within each region and regions finish in turn.
    let dy = step * split.to_radians().cos();
    let ys: Vec<usize> = (0..nx * ny).filter(|&n| gr.shallow[n]).map(|n| n / nx).collect();
    let mut runs: Vec<[[f64; 2]; 2]> = Vec::new();
    let mut rows_cut = 0;
    if let (Some(&jlo), Some(&jhi)) = (ys.iter().min(), ys.iter().max()) {
        let (ya, yb) = (y0 + jlo as f64 * g, y0 + jhi as f64 * g);
        let n = ((yb - ya) / dy).ceil().max(0.0) as usize;
        for k in 0..=n {
            report_part("mesh", 0.9, 1.0, k as f64 / n.max(1) as f64);
            let y = if n == 0 { ya } else { ya + (yb - ya) * k as f64 / n as f64 };
            let before = runs.len();
            let mut open: Option<f64> = None;
            for i in 0..=nx {
                let x = x0 + i as f64 * g;
                let inside = i < nx && gr.nearest(x, y).is_some_and(|m| gr.shallow[m]);
                match (inside, open) {
                    (true, None) => open = Some(x),
                    (false, Some(a)) => {
                        // Out to the neighbouring nodes, so a run meets the zone it borders.
                        runs.push([[(a - g).max(x0), y], [x.min(x1), y]]);
                        open = None;
                    }
                    _ => {}
                }
            }
            if runs.len() > before {
                rows_cut += 1;
            }
        }
    }
    let mut done = vec![false; runs.len()];
    for _ in 0..runs.len() {
        let at = pl.last.map_or(runs[0][0], |l| [l[0], l[1]]);
        let mut best = (f64::INFINITY, 0, false);
        for (k, run) in runs.iter().enumerate().filter(|(k, _)| !done[*k]) {
            for (e, flip) in [(0, false), (1, true)] {
                let d = (run[e][0] - at[0]).hypot(run[e][1] - at[1]);
                if d < best.0 - 1e-9 {
                    best = (d, k, flip);
                }
            }
        }
        done[best.1] = true;
        let run = runs[best.1];
        if best.2 {
            pl.pass(&[run[1], run[0]])?;
        } else {
            pl.pass(&[run[0], run[1]])?;
        }
    }
    let l = pl.last.ok_or("no steep or shallow zone to cut")?;
    pl.moves.put("retract", [l[0], l[1], safe])?;
    pl.retracts += 1;
    Ok(json!({
        "method": job["method"],
        "machine": spec["machine"],
        "coordinates": spec["axes"],
        "verification": "virtual_feature_geometry",
        // Steep contours are oriented here (climb unless conventional is asked for).
        "cut_direction": job["cut_direction"].as_str().unwrap_or("planned"),
        "native_mesh": {"triangles": s.tris.len(), "drive": s.drive, "ball_radius_mm": r, "ball_clearance_mm": allow + 0.001},
        "zones": {
            "grid_mm": g,
            "steep_nodes": gr.steep.iter().filter(|&&b| b).count(),
            "shallow_nodes": gr.shallow.iter().filter(|&&b| b).count(),
            "levels": levels,
            "level_step_mm": step * split.to_radians().sin(),
            "rows": rows_cut,
            "row_step_mm": dy,
            "links": pl.links,
            "retracts": pl.retracts,
        },
        "moves": pl.moves.list,
    }))
}

/// A surface from inline facets ([[x, y, z] x 3] each), all of them drive faces.
pub fn inline_surface(mesh: &Value) -> Result<Surface> {
    let tris = mesh.as_array().ok_or("invalid surface mesh")?;
    let mut out = Vec::with_capacity(tris.len());
    for t in tris {
        let t = t.as_array().filter(|t| t.len() == 3).ok_or("invalid surface facet")?;
        let mut tri = [[0f32; 3]; 3];
        for (k, v) in t.iter().enumerate() {
            let v = v.as_array().filter(|v| v.len() == 3).ok_or("invalid surface facet")?;
            for c in 0..3 {
                tri[k][c] = number(&v[c], "surface facet")? as f32;
            }
        }
        out.push(tri);
    }
    if out.is_empty() {
        return Err("surface mesh is empty".into());
    }
    Ok(Surface { drive: out.len(), tris: out })
}
