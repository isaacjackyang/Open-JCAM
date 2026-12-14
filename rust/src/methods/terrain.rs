//! Flat-end roughing, rest and grid finishing in setup-local coordinates.
//! Same cell clipping and pass order as axiscam.recipes.terrain.
use super::{merge, number, point, spans, Machine, Point, Result};
use serde_json::{json, Value};
type Grid = Vec<Vec<f64>>;
type Triangle = [Point; 3];

fn grid_profile(ctx: &mut Machine, lo: f64, hi: f64, cells: &[[f64; 4]]) -> Result<Vec<[f64; 4]>> {
    let mut edges = vec![lo, hi];
    for cell in cells {
        for &v in &cell[..2] {
            if lo < v && v < hi {
                edges.push(v);
            }
        }
    }
    edges.sort_unstable_by(f64::total_cmp);
    edges.dedup();
    ctx.spend(edges.len() + cells.len() + edges.len() * cells.len() / 64)?;
    let mut profile: Vec<[f64; 4]> = Vec::new();
    for pair in edges.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let (mut z, mut stock) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
        for &[l, h, target, remaining] in cells {
            if l < b && h > a {
                z = z.max(target);
                stock = stock.max(remaining);
            }
        }
        if stock > z + 1e-9 {
            if let Some(prev) = profile.last_mut() {
                if prev[1] == a && (prev[2] - z).abs() < 1e-9 && (prev[3] - stock).abs() < 1e-9 {
                    prev[1] = b;
                    prev[2] = prev[2].max(z);
                    prev[3] = prev[3].max(stock);
                    continue;
                }
            }
            profile.push([a, b, z, stock]);
        }
    }

    Ok(profile)
}

fn contains([a, b, c]: Triangle, x: f64, y: f64) -> bool {
    let d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if d.abs() < 1e-12 {
        return false;
    }
    let u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d;
    let v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d;
    u >= -1e-12 && v >= -1e-12 && u + v <= 1. + 1e-12
}

fn mesh_top(ctx: &mut Machine, p: &Value, cell: f64) -> Result<Grid> {
    let nx = number(&p["nx"])? as usize;
    let ny = number(&p["ny"])? as usize;
    let base = number(&p["base"])?;
    let origin = point(p.get("grid_origin_mm").unwrap_or(&p["mesh_origin"]))?;
    let mut mesh: Vec<Triangle> =
        serde_json::from_value(p["mesh"].clone()).map_err(|e| e.to_string())?;
    let drive = p["cad_drive_count"].as_f64().unwrap_or(0.) as usize;
    let mut bounds = Vec::with_capacity(mesh.len());
    ctx.spend(mesh.len() * 4)?;
    for tri in &mut mesh {
        for q in &mut *tri {
            for k in 0..3 {
                q[k] -= origin[k]
            }
            if p.get("grid_origin_mm").is_some()
                && (q[0] < -1e-7
                    || q[1] < -1e-7
                    || q[0] > cell * nx as f64 + 1e-7
                    || q[1] > cell * ny as f64 + 1e-7
                    || q[2] < base - 1e-7)
            {
                return Err("placed CAD exceeds roughing stock grid".into());
            }
        }
        if tri.iter().any(|q| q[2] > 0.) {
            return Err("model exceeds stock top Z=0".into());
        }
        let range = |k: usize| {
            [
                tri[0][k].min(tri[1][k]).min(tri[2][k]),
                tri[0][k].max(tri[1][k]).max(tri[2][k]),
            ]
        };
        bounds.push([range(0), range(1)]);
    }
    if drive > mesh.len() {
        return Err("STEP drive facets exceed mesh".into());
    }
    let mut grid = vec![vec![base; nx]; ny];
    let mut face = Vec::with_capacity(8);
    let mut clipped = Vec::with_capacity(8);
    for j in ctx.steps(ny)? {
        let y = j as f64 * cell;
        ctx.spend(bounds.len())?;
        let candidates: Vec<_> = bounds
            .iter()
            .enumerate()
            .filter(|(_, b)| b[1][0] <= y + cell && b[1][1] >= y)
            .collect();
        for i in ctx.steps(nx)? {
            let x = i as f64 * cell;
            let mut highest = base;
            let mut hits = [false; 4];
            ctx.spend(candidates.len())?;
            for &(idx, b) in &candidates {
                if b[0][0] > x + cell || b[0][1] < x {
                    continue;
                }
                let tri = mesh[idx];
                if idx < drive {
                    let [a, b, c, d] = [(x, y), (x + cell, y), (x + cell, y + cell), (x, y + cell)]
                        .map(|(u, v)| contains(tri, u, v));
                    hits[0] |= a && b && c;
                    hits[1] |= a && c && d;
                    hits[2] |= a && b && d;
                    hits[3] |= b && c && d;
                }
                // Clip the entire polygon, retaining vertical facets and
                // sub-cell features that sampling at a cell centre would lose.
                face.clear();
                face.extend_from_slice(&tri);
                for (axis, edge, sign) in [
                    (0, x, 1.),
                    (0, x + cell, -1.),
                    (1, y, 1.),
                    (1, y + cell, -1.),
                ] {
                    clipped.clear();
                    ctx.spend(face.len())?;
                    for t in 0..face.len() {
                        let a = face[(t + face.len() - 1) % face.len()];
                        let b = face[t];
                        let da = (a[axis] - edge) * sign;
                        let db = (b[axis] - edge) * sign;
                        if (da >= 0.) != (db >= 0.) {
                            let t = da / (da - db);
                            clipped.push(std::array::from_fn(|k| a[k] + (b[k] - a[k]) * t));
                        }
                        if db >= 0. {
                            clipped.push(b)
                        }
                    }
                    std::mem::swap(&mut face, &mut clipped);
                }
                ctx.spend(face.len())?;
                for q in &face {
                    highest = highest.max(q[2]);
                }
            }
            grid[j][i] = if drive == 0 || hits[0] && hits[1] || hits[2] && hits[3] {
                highest
            } else {
                0.
            };
        }
    }
    Ok(grid)
}

struct Terrain {
    grid: Grid,
    stock: Option<Grid>,
    cell: f64,
    radius: f64,
    corner: f64,
    margin: f64,
    floor: f64,
    width: f64,
}

impl Terrain {
    fn corners(&self, ctx: &mut Machine, level: f64) -> Result<Vec<[f64; 2]>> {
        let mut out = Vec::new();
        let g = &self.grid;
        for j in ctx.steps(g.len())? {
            let row = &g[j];
            for i in ctx.steps(row.len())? {
                if row[i] <= level
                    && (i > 0 && row[i - 1] > level || i + 1 < row.len() && row[i + 1] > level)
                    && (j > 0 && g[j - 1][i] > level || j + 1 < g.len() && g[j + 1][i] > level)
                {
                    out.push([(i as f64 + 0.5) * self.cell, (j as f64 + 0.5) * self.cell]);
                }
            }
        }
        Ok(out)
    }

    fn link_clear(&self, ctx: &mut Machine, a: Point, b: Point) -> Result<bool> {
        let c = self.cell;
        for j in ctx.steps(self.grid.len())? {
            let y0 = j as f64 * c;
            let y1 = (j + 1) as f64 * c;
            if y0 >= b[1] + self.margin || y1 <= a[1] - self.margin {
                continue;
            }
            let dy = (y0 - b[1].max(a[1])).max(a[1].min(b[1]) - y1).max(0.);
            for i in ctx.steps(self.grid[j].len())? {
                if self.grid[j][i] + self.floor > b[2] + 1e-9 {
                    let dx = (i as f64 * c - a[0].max(b[0]))
                        .max(a[0].min(b[0]) - (i + 1) as f64 * c)
                        .max(0.);
                    if dx.hypot(dy) < self.margin - 1e-9 {
                        return Ok(false);
                    }
                }
            }
        }
        Ok(true)
    }

    // A row can be evaluated at one Z level or as a piecewise height profile.
    fn row(&self, ctx: &mut Machine, y: f64, level: Option<f64>) -> Result<Vec<[f64; 4]>> {
        let c = self.cell;
        let r = self.radius;
        let mut blocked = vec![];
        let mut wanted = vec![];
        let mut cells = vec![];
        for j in ctx.steps(self.grid.len())? {
            let dy = (j as f64 * c - y).max(y - (j + 1) as f64 * c).max(0.);
            if dy >= self.margin {
                continue;
            }
            let dx = (self.margin * self.margin - dy * dy).max(0.).sqrt();
            let q = (dy - (self.margin - self.corner)).max(0.);
            let relief = self.corner - (self.corner * self.corner - q * q).max(0.).sqrt();
            let reach = (r * r - dy * dy).max(0.).sqrt();
            for i in ctx.steps(self.grid[j].len())? {
                let l = i as f64 * c;
                let h = (i + 1) as f64 * c;
                let height = self.grid[j][i] + self.floor;
                let stock = self.stock.as_ref().map_or(0., |s| s[j][i]);
                if let Some(z) = level {
                    if height > z + 1e-9 {
                        let lift = height - z;
                        let mut envelope = self.margin;
                        if lift < self.corner {
                            envelope += (lift * (2. * self.corner - lift)).sqrt() - self.corner;
                        }
                        if dy < envelope {
                            let extent = (envelope * envelope - dy * dy).max(0.).sqrt();
                            blocked.push([l - extent, h + extent])
                        }
                    }
                    if self.stock.is_some() && dy < r && stock > z + 1e-9 {
                        wanted.push([l - reach, h + reach])
                    }
                } else {
                    cells.push([l - dx, h + dx, height - relief, stock])
                }
            }
        }
        if let Some(z) = level {
            if self.stock.is_none() {
                wanted.push([0., self.width])
            }
            Ok(spans(r, self.width - r, blocked, wanted)
                .into_iter()
                .map(|[a, b]| [a, b, z, 0.])
                .collect())
        } else {
            grid_profile(ctx, r, self.width - r, &cells)
        }
    }
}

fn finish_spans(profile: &[[f64; 4]], z: f64, previous: f64) -> Vec<[f64; 4]> {
    let mut spans: Vec<[f64; 4]> = vec![];
    for &[a, b, h, stock] in profile {
        let height = z.max(h);
        if h < previous - 1e-9 && stock > height + 1e-9 {
            if let Some(last) = spans.last_mut() {
                if last[1] == a && last[2] == height {
                    last[1] = b;
                    continue;
                }
            }
            spans.push([a, b, height, 0.])
        }
    }
    spans
}

pub(super) fn plan(
    ctx: &mut Machine,
    p: &Value,
    method: &str,
    zigzag: bool,
    connect: bool,
) -> Result<usize> {
    let c = number(&p["cell"])?;
    let r = number(&p["dia"])? / 2.;
    let step = number(&p["step"])?;
    let down = number(&p["down"])?;
    let floor = number(&p["floor"])?;
    let safe = number(&p["safe"])?;
    let margin = r + number(&p["side"])?;
    let origin = p
        .get("grid_origin_mm")
        .map(point)
        .transpose()?
        .unwrap_or([0.; 3]);
    let read = |key: &str| -> Result<Grid> {
        serde_json::from_value(p[key].clone()).map_err(|e| e.to_string())
    };
    let grid = if method == "mesh_rough" {
        let g = mesh_top(ctx, p, c)?;
        ctx.target_grid = Some(json!(g));
        g
    } else {
        read("top")?
    };
    let ny = grid.len();
    let nx = grid[0].len();
    let width = nx as f64 * c;
    if step > 2. * r || width <= 2. * r || ny as f64 * c <= 2. * r {
        return Err("incompatible grid or cutter size".into());
    }
    let stock = if matches!(method, "rest_rough" | "rest_flat") {
        let s = read("stock_grid")?;
        if s.len() != ny {
            return Err("stock and target grid mismatch".into());
        }
        Some(s)
    } else {
        None
    };
    let mut deepest = 0_f64;
    for j in ctx.steps(ny)? {
        if grid[j].len() != nx {
            return Err("ragged target grid".into());
        }
        if stock.as_ref().is_some_and(|g| g[j].len() != nx) {
            return Err("ragged stock grid".into());
        }
        for i in ctx.steps(nx)? {
            let height = grid[j][i];
            if height > 0. {
                return Err("target above initial stock".into());
            }
            if stock
                .as_ref()
                .is_some_and(|g| g[j][i] < height || g[j][i] > 0.)
            {
                return Err("previous stock outside target and blank".into());
            }
            deepest = deepest.max(-height - floor);
        }
    }
    let terrain = Terrain {
        grid,
        stock,
        cell: c,
        radius: r,
        corner: p["corner_radius_mm"].as_f64().unwrap_or(0.),
        margin,
        floor,
        width,
    };
    let rows = ((ny as f64 * c - 2. * r) / step).ceil() as usize;
    let y_at = |h: usize| r + (ny as f64 * c - 2. * r) * h as f64 / rows as f64;
    let band = p["corner_band_mm"].as_f64().unwrap_or(0.);
    let follow = p["follow_grid"] == true;
    let mut profiles = vec![];
    if follow {
        if band > 0. {
            return Err("cannot combine profile finishing with corner restriction".into());
        }
        for h in ctx.steps(rows + 1)? {
            profiles.push(terrain.row(ctx, y_at(h), None)?)
        }
    }
    let bulk = follow || p["layer_only"] == true;
    let mut levels = vec![];
    let mut shallow = deepest;
    ctx.spend(ny * (nx + 1))?;
    for &z in terrain.grid.iter().flatten() {
        if z + floor < 0. {
            if bulk {
                shallow = shallow.min(-z - floor)
            } else {
                levels.push(-z - floor)
            }
        }
    }
    if bulk && !follow && shallow > 0. {
        levels.push(shallow)
    }
    for k in ctx.steps((deepest / down).ceil() as usize)? {
        levels.push(deepest.min((k + 1) as f64 * down))
    }
    levels.sort_unstable_by(f64::total_cmp);
    levels.dedup();
    let mut flips = 0;
    let put = |ctx: &mut Machine, kind: &str, q: Point| {
        ctx.put(kind, std::array::from_fn(|k| q[k] + origin[k]))
    };
    let retract = |ctx: &mut Machine, last: Option<Point>| -> Result<()> {
        if let Some([x, y, _]) = last {
            put(ctx, "retract", [x, y, safe])?
        }
        Ok(())
    };
    for k in ctx.steps(levels.len())? {
        let z = -levels[k];
        let corners = if band > 0. {
            terrain.corners(ctx, z - floor + 1e-9)?
        } else {
            vec![]
        };
        let mut last: Option<Point> = None;
        for h in ctx.steps(rows + 1)? {
            let y = y_at(h);
            let mut cuts = if follow {
                ctx.spend(profiles[h].len())?;
                finish_spans(&profiles[h], z, -(k as f64) * down)
            } else {
                terrain.row(ctx, y, Some(z))?
            };
            if band > 0. {
                ctx.spend(corners.len() + cuts.len())?;
                let zones: Vec<_> = corners
                    .iter()
                    .filter(|q| (q[1] - y).abs() <= band)
                    .map(|q| [q[0] - band, q[0] + band])
                    .collect();
                let mut clipped = vec![];
                for [a, b, _, _] in cuts {
                    let pieces = merge(a, b, zones.clone());
                    ctx.spend(pieces.len())?;
                    clipped.extend(pieces.into_iter().map(|[l, r]| [l, r, z, 0.]));
                }
                cuts = clipped;
            }
            let reverse = zigzag && h % 2 == 1;
            if reverse {
                flips += cuts.len();
                cuts.reverse();
            }
            if cuts.is_empty() {
                retract(ctx, last.take())?
            }
            ctx.spend(cuts.len())?;
            for (i, [a, b, height, _]) in cuts.into_iter().enumerate() {
                let (x, u) = if reverse { (b, a) } else { (a, b) };
                let start = [x, y, height];
                let end = [u, y, height];
                let join = if let Some(q) = last {
                    connect
                        && i == 0
                        && (q[0] - x).abs() < 1e-8
                        && (q[2] - height).abs() < 1e-9
                        && terrain.link_clear(ctx, q, start)?
                } else {
                    false
                };
                if join {
                    put(ctx, "cut", start)?
                } else {
                    retract(ctx, last)?;
                    put(ctx, "rapid", [x, y, safe])?;
                    put(ctx, "entry", start)?;
                }
                put(ctx, "cut", end)?;
                last = Some(end);
                if !zigzag {
                    retract(ctx, last.take())?
                }
            }
        }
        retract(ctx, last)?;
    }
    if p.get("grid_origin_mm").is_some() {
        ctx.spend(ctx.moves.len())?
    }
    Ok(flips)
}
