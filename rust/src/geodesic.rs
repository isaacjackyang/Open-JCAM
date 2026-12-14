//! Finite-triangle fast marching followed by level-set tracing and swept ball compensation.
use crate::{surface::Facet, Result};
use serde_json::{json, Value};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet, BinaryHeap};
type P = [f64; 3];
type Tri = [P; 3];
type Edge = (usize, usize);
type Segment = (Edge, Edge);
type Lines = BTreeMap<Segment, usize>;
fn edge<T: Ord>(a: T, b: T) -> (T, T) {
    if a < b {
        (a, b)
    } else {
        (b, a)
    }
}
fn sub(a: P, b: P) -> P {
    std::array::from_fn(|k| a[k] - b[k])
}
fn length(a: P) -> f64 {
    a[0].hypot(a[1]).hypot(a[2])
}
fn dist(a: P, b: P) -> f64 {
    length(sub(a, b))
}
fn orient(a: P, b: P, p: P) -> f64 {
    (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])
}
pub(crate) fn normal(t: Tri) -> Result<P> {
    let u = sub(t[1], t[0]);
    let v = sub(t[2], t[0]);
    let n = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0],
    ];
    let len = length(n);
    if n[2].abs() <= 1e-12f64.max(len * 1e-8) {
        return Err("vertical or degenerate machining facet".into());
    }
    Ok(n.map(|x| x / len.copysign(n[2])))
}
fn bounds(t: Tri) -> [f64; 4] {
    [
        t[0][0].min(t[1][0]).min(t[2][0]),
        t[0][0].max(t[1][0]).max(t[2][0]),
        t[0][1].min(t[1][1]).min(t[2][1]),
        t[0][1].max(t[1][1]).max(t[2][1]),
    ]
}
pub(crate) struct FacetIndex {
    bounds: [f64; 4],
    ids: Vec<usize>,
    children: Option<Box<[FacetIndex; 2]>>,
}
impl FacetIndex {
    pub(crate) fn new(boxes: &[[f64; 4]], mut ids: Vec<usize>) -> Self {
        let mut rect = [
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
        ];
        for &i in &ids {
            for k in [0, 2] {
                rect[k] = rect[k].min(boxes[i][k]);
                rect[k + 1] = rect[k + 1].max(boxes[i][k + 1]);
            }
        }
        let children = if ids.len() > 8 {
            let axis = if rect[1] - rect[0] >= rect[3] - rect[2] {
                0
            } else {
                2
            };
            let mid = |i: usize| boxes[i][axis] + boxes[i][axis + 1];
            ids.sort_by(|&i, &j| mid(i).total_cmp(&mid(j)).then(i.cmp(&j)));
            let right = ids.split_off(ids.len() / 2);
            Some(Box::new([
                Self::new(boxes, std::mem::take(&mut ids)),
                Self::new(boxes, right),
            ]))
        } else {
            None
        };
        Self {
            bounds: rect,
            ids,
            children,
        }
    }
    pub(crate) fn query(&self, [l, r, b, t]: [f64; 4], out: &mut Vec<usize>) {
        let [x, xmax, y, ymax] = self.bounds;
        if x > r || xmax < l || y > t || ymax < b {
            return;
        }
        out.extend_from_slice(&self.ids);
        if let Some(children) = &self.children {
            for c in children.iter() {
                c.query([l, r, b, t], out);
            }
        }
    }
}
struct Patch {
    indices: Vec<[usize; 3]>,
    sources: BTreeSet<Edge>,
}
fn patch(
    mesh: &[Tri],
    seeds: &[[usize; 2]],
    boxes: &[[f64; 4]],
    index: &FacetIndex,
    scale: usize,
) -> Result<Patch> {
    let mut vertices = BTreeMap::new();
    let mut indices = Vec::new();
    let mut owners: BTreeMap<Edge, Vec<usize>> = BTreeMap::new();
    for (i, t) in mesh.iter().enumerate() {
        let ids = t.map(|p| {
            let n = vertices.len();
            *vertices
                .entry(p.map(|v| if v == 0. { 0 } else { v.to_bits() }))
                .or_insert(n)
        });
        for k in 0..3 {
            owners
                .entry(edge(ids[k], ids[(k + 1) % 3]))
                .or_default()
                .push(i);
        }
        indices.push(ids);
    }
    let mut faces = vec![Vec::new(); mesh.len()];
    let mut degree = BTreeMap::new();
    for (&(a, b), list) in &owners {
        match list.as_slice() {
            [_] => {
                for i in [a, b] {
                    *degree.entry(i).or_insert(0) += 1
                }
            }
            &[i, j] => {
                faces[i].push(j);
                faces[j].push(i)
            }
            _ => return Err("non-manifold mesh edge".into()),
        }
    }
    if degree.values().any(|&x| x != 2) {
        return Err("non-manifold boundary".into());
    }
    let mut seen = BTreeSet::from([0]);
    let mut stack = vec![0];
    while let Some(i) = stack.pop() {
        for &j in &faces[i] {
            if seen.insert(j) {
                stack.push(j)
            }
        }
    }
    if seen.len() != mesh.len() {
        return Err("machining patch must be edge-connected".into());
    }
    let mut sources = BTreeSet::new();
    for &[i, k] in seeds {
        let t = indices.get(i).ok_or("unknown seed facet")?;
        if k > 2 {
            return Err("invalid edge index".into());
        }
        let ab = edge(t[k], t[(k + 1) % 3]);
        if owners[&ab].len() != 1 {
            return Err("select boundary edges as seeds".into());
        }
        sources.insert(ab);
    }
    let mut pairs = 0;
    let mut candidates = Vec::new();
    for (i, &[left, right, low, high]) in boxes.iter().enumerate() {
        candidates.clear();
        index.query(boxes[i], &mut candidates);
        for &j in &candidates {
            if j <= i {
                continue;
            }
            let [xl, xh, yl, yh] = boxes[j];
            if xl >= right || xh <= left || yl >= high || yh <= low {
                continue;
            }
            pairs += 1;
            if pairs > 2_000_000 * scale {
                return Err("mesh overlap check exceeds budget".into());
            }
            let f = mesh[i];
            let g = mesh[j];
            let separate = [(f, g), (g, f)].iter().any(|(t, u)| {
                let s = orient(t[0], t[1], t[2]).signum();
                (0..3).any(|k| {
                    u.iter()
                        .all(|&p| orient(t[k], t[(k + 1) % 3], p) * s <= 1e-12)
                })
            });
            if !separate {
                return Err("overlapping XY projection".into());
            }
        }
    }
    Ok(Patch { indices, sources })
}
struct Refined {
    points: Vec<P>,
    triangles: Vec<[usize; 4]>,
    fixed: BTreeSet<usize>,
    seeds: Lines,
}
fn refine(mesh: &[Tri], patch: Patch, n: usize, scale: usize) -> Result<Refined> {
    if mesh.len() * n * n > 60000 * scale {
        return Err("subdivision exceeds mesh budget".into());
    }
    let mut r = Refined {
        points: vec![],
        triangles: vec![],
        fixed: BTreeSet::new(),
        seeds: Lines::new(),
    };
    let mut ids = BTreeMap::new();
    for (face, f) in mesh.iter().enumerate() {
        let original = patch.indices[face];
        let flags: [bool; 3] = std::array::from_fn(|k| {
            patch
                .sources
                .contains(&edge(original[k], original[(k + 1) % 3]))
        });
        let mut local = vec![vec![0; n + 1]; n + 1];
        for i in 0..=n {
            for j in 0..=n - i {
                let w = [n - i - j, i, j];
                let mut key: Vec<_> = (0..3)
                    .filter(|&h| w[h] > 0)
                    .map(|h| (original[h], w[h]))
                    .collect();
                key.sort();
                let idx = *ids.entry(key).or_insert_with(|| {
                    let id = r.points.len();
                    r.points.push(std::array::from_fn(|k| {
                        (0..3).map(|h| w[h] as f64 * f[h][k]).sum::<f64>() / n as f64
                    }));
                    id
                });
                local[i][j] = idx;
                if (0..3).any(|k| flags[k] && w[(k + 2) % 3] == 0) {
                    r.fixed.insert(idx);
                }
            }
        }
        for (k, &flag) in flags.iter().enumerate() {
            if flag {
                let chain: Vec<_> = (0..=n)
                    .map(|t| match k {
                        0 => local[t][0],
                        1 => local[n - t][t],
                        _ => local[0][t],
                    })
                    .collect();
                for pair in chain.windows(2) {
                    let (a, b) = (pair[0], pair[1]);
                    r.seeds.insert(edge((a, a), (b, b)), face);
                }
            }
        }
        for i in 0..n {
            for j in 0..n - i {
                r.triangles
                    .push([local[i][j], local[i + 1][j], local[i][j + 1], face]);
                if i + j + 1 < n {
                    r.triangles
                        .push([local[i + 1][j], local[i + 1][j + 1], local[i][j + 1], face]);
                }
            }
        }
    }
    Ok(r)
}
fn arrival(p: P, a: P, b: P, da: f64, db: f64) -> f64 {
    let pa = dist(p, a);
    let mut best = da + pa;
    if !db.is_finite() {
        return best;
    }
    let pb = dist(p, b);
    let ab = dist(a, b);
    best = best.min(db + pb);
    if ab <= 1e-12 {
        return best;
    }
    let slope = (db - da) / ab;
    if slope.abs() < 1. {
        let along = (pa * pa + ab * ab - pb * pb) / (2. * ab);
        let height = (pa * pa - along * along).max(0.).sqrt();
        let s = along - slope * height / (1. - slope * slope).sqrt();
        if s > 0. && s < ab {
            let v = da + s * slope + (along - s).hypot(height);
            if v >= da.max(db) - 1e-10 {
                best = best.min(v)
            }
        }
    }
    best
}
fn distances(r: &Refined) -> Vec<f64> {
    let points = &r.points;
    let mut adj = vec![Vec::new(); points.len()];
    for &[a, b, c, _] in &r.triangles {
        adj[a].push((b, c));
        adj[b].push((c, a));
        adj[c].push((a, b));
    }
    let mut d = vec![f64::INFINITY; points.len()];
    let mut done = vec![false; points.len()];
    let mut queue = BinaryHeap::new();
    // Positive finite f64 bit patterns sort in the same order as their distances.
    for &i in &r.fixed {
        d[i] = 0.;
        queue.push(Reverse((0u64, i)))
    }
    while let Some(Reverse((_, a))) = queue.pop() {
        if done[a] {
            continue;
        }
        done[a] = true;
        for &(u, v) in &adj[a] {
            for (p, b) in [(u, v), (v, u)] {
                if done[p] {
                    continue;
                }
                let val = arrival(
                    points[p],
                    points[a],
                    points[b],
                    d[a],
                    if done[b] { d[b] } else { f64::INFINITY },
                );
                if val < d[p] - 1e-12 {
                    d[p] = val;
                    queue.push(Reverse((val.to_bits(), p)));
                }
            }
        }
    }
    d
}
fn contours(r: &Refined, d: &[f64], step: f64, scale: usize) -> Result<Vec<Lines>> {
    let max = d.iter().copied().fold(0., f64::max);
    if (max + 1e-9) / step >= 4000. {
        return Err("too many surface passes".into());
    }
    let levels = 1 + ((max + 1e-9) / step).floor() as usize;
    let mut groups = vec![Lines::new(); levels];
    groups[0] = r.seeds.clone();
    let mut count = r.seeds.len();
    for &[a, b, c, face] in &r.triangles {
        let lo = (((d[a].min(d[b]).min(d[c]) - 1e-9) / step).ceil() as usize).max(1);
        let hi = (((d[a].max(d[b]).max(d[c]) + 1e-9) / step).floor() as usize).min(levels - 1);
        for level in lo..=hi {
            let z = level as f64 * step;
            let mut hits = BTreeSet::new();
            for (i, j) in [(a, b), (b, c), (c, a)] {
                let (u, v) = (d[i] - z, d[j] - z);
                if u.abs() <= 1e-9 {
                    hits.insert((i, i));
                } else if v.abs() > 1e-9 && (u < 0.) != (v < 0.) {
                    hits.insert(edge(i, j));
                }
            }
            if hits.len() == 2 {
                let mut it = hits.into_iter();
                groups[level]
                    .entry((it.next().unwrap(), it.next().unwrap()))
                    .or_insert(face);
                count += 1;
                if count > 39000 * scale {
                    return Err("surface contour budget exceeded".into());
                }
            }
        }
    }
    Ok(groups)
}
fn chains(mut segments: Lines) -> Vec<Vec<(Edge, Edge, usize)>> {
    let mut adj: BTreeMap<Edge, Vec<Edge>> = BTreeMap::new();
    for &(u, v) in segments.keys() {
        adj.entry(u).or_default().push(v);
        adj.entry(v).or_default().push(u);
    }
    let mut starts: Vec<_> = adj.keys().copied().collect();
    starts.sort_by_key(|k| (adj[k].len() == 2, *k));
    let mut paths = vec![];
    for start in starts {
        for &next in &adj[&start] {
            let (mut u, mut v) = (start, next);
            let mut path = vec![];
            while let Some(face) = segments.remove(&edge(u, v)) {
                path.push((u, v, face));
                u = v;
                if adj[&u].len() != 2 {
                    break;
                }
                v = adj[&u]
                    .iter()
                    .copied()
                    .find(|&n| segments.contains_key(&edge(u, n)))
                    .unwrap_or(u);
            }
            if !path.is_empty() {
                paths.push(path);
            }
        }
    }
    paths
}
pub(crate) fn plan(params: &Value) -> Result<Value> {
    let full: Vec<Tri> =
        serde_json::from_value(params["surface_mesh"].clone()).map_err(|e| e.to_string())?;
    plan_on(params, &full, 1, 1)
}

/// Plan on facets given apart from the parameters, such as a cached mesh's selected faces.
/// `scale` multiplies the size budgets (facets, refined triangles, contours, cutter locations)
/// and `work` the contact-test budgets: 1 for inline faces, as the recipe library has them;
/// the native engine allows more on a cached mesh.
pub(crate) fn plan_on(params: &Value, full: &[Tri], scale: usize, work: usize) -> Result<Value> {
    let mut selected = Vec::new();
    let mesh = if let Some(ids) = params["drive_facets"].as_array() {
        let mut previous = None;
        for id in ids {
            let i = id.as_f64().unwrap() as usize;
            if i >= full.len() || previous.is_some_and(|k| i <= k) {
                return Err("invalid surface facet selection".into());
            }
            selected.push(full[i]);
            previous = Some(i);
        }
        selected.as_slice()
    } else {
        full
    };
    let seeds: Vec<[usize; 2]> = params["seed_edges"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| {
            [
                q[0].as_f64().unwrap() as usize,
                q[1].as_f64().unwrap() as usize,
            ]
        })
        .collect();
    let step = params["surface_step"].as_f64().unwrap();
    let r = params["dia"].as_f64().unwrap() / 2.;
    let reach = r + params["allow"].as_f64().unwrap() + 0.001;
    let clearance = params["safe"].as_f64().unwrap();
    let normals = mesh
        .iter()
        .copied()
        .map(normal)
        .collect::<Result<Vec<_>>>()?;
    let boxes: Vec<_> = mesh.iter().copied().map(bounds).collect();
    let index = FacetIndex::new(&boxes, (0..mesh.len()).collect());
    let patch = patch(mesh, &seeds, &boxes, &index, work)?;
    let refined = refine(
        mesh,
        patch,
        params["subdivisions"].as_f64().unwrap() as usize,
        scale,
    )?;
    let d = distances(&refined);
    // Use the complete model for swept clearance around a drive patch.
    let (boxes, index) = if !selected.is_empty() {
        let all: Vec<_> = full.iter().copied().map(bounds).collect();
        let tree = FacetIndex::new(&all, (0..full.len()).collect());
        (all, tree)
    } else {
        (boxes, index)
    };
    let facets: Vec<_> = full.iter().copied().map(Facet::new).collect();
    let mut safe = full
        .iter()
        .flatten()
        .map(|p| p[2])
        .fold(f64::NEG_INFINITY, f64::max)
        + params["allow"].as_f64().unwrap()
        + clearance;
    let mut moves = vec![];
    let mut strokes = vec![];
    let mut max_lift = 0_f64;
    let mut cost = 0usize;
    let mut candidates = Vec::new();
    for (k, group) in contours(&refined, &d, step, scale)?.into_iter().enumerate() {
        let offset = k as f64 * step;
        let locate = |(a, b): Edge| -> P {
            let u = refined.points[a];
            if a == b {
                return u;
            }
            let v = refined.points[b];
            let t = (offset - d[a]) / (d[b] - d[a]);
            std::array::from_fn(|j| u[j] + t * (v[j] - u[j]))
        };
        for chain in chains(group) {
            let mut contact = vec![locate(chain[0].0)];
            let mut path: Vec<P> = vec![];
            for (a, b, fi) in chain {
                let (u, v) = (locate(a), locate(b));
                contact.push(v);
                for q in [u, v] {
                    let tip = std::array::from_fn(|j| {
                        q[j] + reach * normals[fi][j] - if j == 2 { r } else { 0. }
                    });
                    if path.last().is_none_or(|&old| dist(old, tip) > 1e-10) {
                        path.push(tip)
                    }
                }
            }
            if path.len() < 2 {
                continue;
            }
            cost += path.len();
            let mut lift = vec![0_f64; path.len()];
            for (i, pair) in path.windows(2).enumerate() {
                let (a, b) = (pair[0], pair[1]);
                candidates.clear();
                index.query(
                    [
                        a[0].min(b[0]) - reach,
                        a[0].max(b[0]) + reach,
                        a[1].min(b[1]) - reach,
                        a[1].max(b[1]) + reach,
                    ],
                    &mut candidates,
                );
                cost += candidates.len();
                for &fi in &candidates {
                    let facet = &facets[fi];
                    let [xl, xh, yl, yh] = boxes[fi];

                    if xl > a[0].max(b[0]) + reach
                        || xh < a[0].min(b[0]) - reach
                        || yl > a[1].max(b[1]) + reach
                        || yh < a[1].min(b[1]) - reach
                    {
                        continue;
                    }
                    cost += 8;
                    let h = facet.swept_contact(a, b, reach) - r - a[2];
                    lift[i] = lift[i].max(h);
                    lift[i + 1] = lift[i + 1].max(h);
                }
                if cost > 2_000_000 * work {
                    return Err("operation workload exceeds budget".into());
                }
            }
            for (p, h) in path.iter_mut().zip(lift) {
                p[2] += h;
                safe = safe.max(p[2] + clearance);
                max_lift = max_lift.max(h)
            }
            let id = strokes.len();
            let first = path[0];
            let last = *path.last().unwrap();
            if moves.len() + path.len() + 2 > 40000 * scale {
                return Err("operation exceeds cutter location budget".into());
            }
            let mut push =
                |kind: &str, xyz: P| moves.push(json!({"kind":kind,"xyz":xyz,"path":id}));
            push("rapid", [first[0], first[1], safe]);
            for (i, p) in path.into_iter().enumerate() {
                push(if i == 0 { "entry" } else { "cut" }, p)
            }
            push("retract", [last[0], last[1], safe]);
            strokes.push(json!({"offset_mm":offset,"contact_mm":contact}));
        }
    }
    if strokes.is_empty() {
        return Err("no surface contour found".into());
    }
    for m in &mut moves {
        if matches!(m["kind"].as_str(), Some("rapid" | "retract")) {
            m["xyz"][2] = json!(safe)
        }
    }
    let mesh_edge = mesh
        .iter()
        .flat_map(|f| (0..3).map(move |k| dist(f[k], f[(k + 1) % 3])))
        .fold(0.0, f64::max)
        / params["subdivisions"].as_f64().unwrap();
    Ok(
        json!({"method":"surface_equidistant","machine":"xyz","coordinates":"XYZ","verification":"intrinsic_mesh_ball_sweep","moves":moves,"surface_passes":strokes,"nc_margin_mm":0.001,"max_ball_lift_mm":max_lift,"refined_triangles":refined.triangles.len(),"max_distance_mesh_edge_mm":mesh_edge}),
    )
}
