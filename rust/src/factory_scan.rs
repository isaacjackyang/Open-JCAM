//! Bidirectional inspection of single-solid STEP plates. A circular edge is only
//! a candidate. A closed wall, both end conditions and the section through the
//! centre must agree before this module assigns a drilling direction.
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

type Point = [f64; 3];
type XY = [f64; 2];
const EPS: f64 = 1e-5;
const PLANE: &str = "Part::GeomPlane";
const CYLINDER: &str = "Part::GeomCylinder";

#[derive(Deserialize)]
struct Model {
    bounds_mm: [Point; 2],
    edges: Vec<Edge>,
    faces: Vec<Face>,
}

#[derive(Deserialize)]
struct Edge {
    id: String,
    curve: String,
    points_mm: Vec<Point>,
    circle: Option<Circle>,
}

#[derive(Deserialize)]
struct Circle {
    center_mm: Point,
    radius_mm: f64,
    axis: Point,
}

#[derive(Deserialize)]
struct Face {
    id: String,
    surface: String,
    edges: Vec<String>,
    triangles_mm: Vec<[Point; 3]>,
}

#[derive(Clone, Copy)]
struct Ring<'a> {
    id: &'a str,
    p: Point,
    r: f64,
}

struct Topology<'a> {
    model: &'a Model,
    edge: BTreeMap<&'a str, &'a Edge>,
    owners: BTreeMap<&'a str, Vec<&'a Face>>,
}

fn near(a: f64, b: f64) -> bool {
    (a - b).abs() <= EPS
}

fn mm(v: f64) -> f64 {
    (v * 1e6).round() / 1e6 + 0.0
}

fn height([a, b, c]: &[Point; 3], [x, y]: XY) -> Option<f64> {
    let d = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if d.abs() < 1e-12 {
        return None;
    }
    let u = ((x - a[0]) * (c[1] - a[1]) - (y - a[1]) * (c[0] - a[0])) / d;
    let v = ((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])) / d;
    (u >= -1e-9 && v >= -1e-9 && u + v <= 1.0 + 1e-9).then_some(a[2] + u * (b[2] - a[2]) + v * (c[2] - a[2]))
}

impl Face {
    fn horizontal(&self, z: f64) -> bool {
        self.surface == PLANE
            && !self.triangles_mm.is_empty()
            && self.triangles_mm.iter().flatten().all(|p| near(p[2], z))
    }
    fn covers(&self, p: XY) -> bool {
        self.triangles_mm.iter().any(|t| height(t, p).is_some())
    }
}

impl Model {
    fn local(&self, side: usize, [x, y, z]: Point) -> Point {
        let [lo, hi] = self.bounds_mm;
        if side == 0 {
            [mm(x - lo[0]), mm(y - lo[1]), mm(z - hi[2])]
        } else {
            [mm(x - lo[0]), mm(hi[1] - y), mm(lo[2] - z)]
        }
    }
    fn levels(&self, p: XY) -> Vec<f64> {
        self.faces
            .iter()
            .flat_map(|f| &f.triangles_mm)
            .filter_map(|t| height(t, p))
            .collect()
    }
    fn above(&self, side: usize, p: XY, z: f64) -> bool {
        self.faces
            .iter()
            .flat_map(|f| &f.triangles_mm)
            .filter_map(|t| height(t, p))
            .any(|h| if side == 0 { h > z + EPS } else { h < z - EPS })
    }
}

impl<'a> Topology<'a> {
    fn new(model: &'a Model) -> Result<Self, String> {
        let [lo, hi] = model.bounds_mm;
        if (0..3).any(|k| hi[k] - lo[k] <= EPS || lo[k].abs().max(hi[k].abs()) > 1e9)
            || model.edges.is_empty()
            || model.faces.is_empty()
        {
            return Err("模型缺少有效的實體尺寸或拓樸。".into());
        }
        let mut edge = BTreeMap::new();
        let mut owners = BTreeMap::new();
        for e in &model.edges {
            if e.id.is_empty() || edge.insert(e.id.as_str(), e).is_some() || e.points_mm.len() < 2 {
                return Err("模型邊線資料不完整或識別碼重複。".into());
            }
            owners.insert(e.id.as_str(), Vec::new());
        }
        let mut ids = BTreeSet::new();
        for f in &model.faces {
            if !ids.insert(&f.id) || f.id.is_empty() {
                return Err("模型面識別碼缺漏或重複。".into());
            }
            for id in &f.edges {
                owners.get_mut(id.as_str()).ok_or("模型面參照了不存在的邊。")?.push(f);
            }
        }
        Ok(Self { model, edge, owners })
    }

    // An interrupted cylinder (e.g. a cross drilled hole) has other trimming
    // edges. A normal full OCCT cylinder may also have one axial seam.
    fn wall(&self, a: Ring, b: Ring) -> bool {
        near(a.r, b.r)
            && !near(a.p[2], b.p[2])
            && self.owners[a.id].iter().any(|f| {
                f.surface == CYLINDER
                    && !f.triangles_mm.is_empty()
                    && f.edges.len() <= 3
                    && f.edges.iter().any(|id| id == b.id)
                    && f.edges
                        .iter()
                        .all(|id| id == a.id || id == b.id || self.edge[id.as_str()].curve == "Part::GeomLine")
                    && f.triangles_mm.iter().flatten().all(|q| {
                        near((q[0] - a.p[0]).hypot(q[1] - a.p[1]), a.r)
                            && q[2] >= a.p[2].min(b.p[2]) - EPS
                            && q[2] <= a.p[2].max(b.p[2]) + EPS
                    })
            })
    }

    fn entrance(&self, ring: Ring, side: usize) -> bool {
        let [x, y, z] = ring.p;
        near(z, self.model.bounds_mm[1 - side][2])
            && self.owners[ring.id]
                .iter()
                .any(|f| f.horizontal(z) && f.edges.len() > 1 && !f.covers([x, y]))
    }

    fn floor(&self, ring: Ring) -> bool {
        let [x, y, z] = ring.p;
        self.owners[ring.id]
            .iter()
            .any(|f| f.horizontal(z) && f.edges.len() == 1 && f.covers([x, y]))
    }

    fn shoulder(&self, u: Ring, v: Ring) -> bool {
        near(u.p[2], v.p[2])
            && self.owners[u.id].iter().any(|f| {
                f.horizontal(u.p[2])
                    && f.edges.len() == 2
                    && f.edges.iter().any(|id| id == v.id)
                    && !f.covers([u.p[0], u.p[1]])
            })
    }

    fn faces(&self, rings: &[Ring]) -> BTreeSet<&'a str> {
        rings
            .iter()
            .flat_map(|r| &self.owners[r.id])
            .map(|f| f.id.as_str())
            .collect()
    }

    fn hole(&self, side: usize, start: Ring, end: Ring, through: bool, rings: &[Ring]) -> Value {
        let [x, y, top] = self.model.local(side, start.p);
        let bottom = self.model.local(side, end.p)[2];
        // Position in the model, not STEP numbering, is the repeat-order key.
        // Nominal size, depth, threading and setup changes are compared separately.
        let id = format!(
            "{}@{:.6},{:.6}",
            if through {
                "T"
            } else if side == 0 {
                "A"
            } else {
                "B"
            },
            mm(start.p[0]),
            mm(start.p[1])
        );
        json!({"x":x,"y":y,"top":top,"bottom":bottom,"through":through,"opening":start.id,
            "id":id,"kind":"hole","dia":mm(end.r*2.0),
            "edges":rings.iter().map(|r|r.id).collect::<Vec<_>>(),"faces":self.faces(rings)})
    }

    // Every accepted configuration consumes the whole stack. In particular,
    // opposite blind holes are never interpreted as one through hole.
    fn classify(&self, stack: &[Ring]) -> Option<Vec<(usize, Value)>> {
        let a = *stack.first()?;
        let b = *stack.last()?;
        let [x, y, _] = a.p;
        if stack
            .iter()
            .any(|r| self.owners[r.id].len() != 2 || !near(r.p[0], x) || !near(r.p[1], y))
        {
            return None;
        }
        let levels = self.model.levels([x, y]);
        let (front, back) = (self.entrance(a, 0), self.entrance(b, 1));
        let clear = front && back && levels.is_empty();
        let blind = |side, end: Ring| {
            self.floor(end)
                && levels.iter().all(|&h| {
                    if side == 0 {
                        h <= end.p[2] + EPS
                    } else {
                        h >= end.p[2] - EPS
                    }
                })
        };
        if stack.len() == 2 && self.wall(a, b) {
            if clear {
                let mut hole = self.hole(0, a, b, true, stack);
                let mut reverse = self.hole(1, b, a, true, stack);
                reverse["id"] = hole["id"].clone();
                hole["reverse"] = reverse;
                return Some(vec![(0, hole)]);
            }
            if front && !back && blind(0, b) {
                return Some(vec![(0, self.hole(0, a, b, false, stack))]);
            }
            if back && !front && blind(1, a) {
                return Some(vec![(1, self.hole(1, b, a, false, stack))]);
            }
        }
        if stack.len() != 4 {
            return None;
        }
        let (mut u, mut v) = (stack[1], stack[2]);
        let web = u.p[2] - v.p[2];
        if web > EPS
            && front
            && back
            && self.wall(a, u)
            && self.wall(b, v)
            && blind(0, u)
            && blind(1, v)
            && levels.iter().all(|&h| near(h, u.p[2]) || near(h, v.p[2]))
        {
            let mut one = self.hole(0, a, u, false, &[a, u]);
            let mut two = self.hole(1, b, v, false, &[b, v]);
            one["web"] = json!(mm(web));
            two["web"] = one["web"].clone();
            return Some(vec![(0, one), (1, two)]);
        }
        if !near(a.r, b.r) && self.shoulder(u, v) {
            if !near(u.r, a.r) {
                std::mem::swap(&mut u, &mut v);
            }
            let (side, start, end, entry) = if a.r > b.r { (0, a, b, front) } else { (1, b, a, back) };
            if entry && self.wall(a, u) && self.wall(v, b) && (clear || blind(side, end)) {
                let mut hole = self.hole(side, start, end, clear, stack);
                hole["kind"] = json!("counterbore");
                hole["bore"] = json!(mm(2.0 * start.r));
                hole["step"] = json!(self.model.local(side, u.p)[2]);
                return Some(vec![(side, hole)]);
            }
        }
        None
    }
}

// Pockets and open steps are review items. Reassemble the native planar edge
// loops, ignoring holes through the floor when determining islands.
fn area(path: &[XY]) -> f64 {
    path.iter()
        .zip(path.iter().cycle().skip(1))
        .map(|(a, b)| a[0] * b[1] - a[1] * b[0])
        .sum::<f64>()
        / 2.0
}

fn edge_probe(a: XY, b: XY, left: bool) -> XY {
    let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
    let distance = 0.02_f64.min(dx.hypot(dy) * 0.1);
    let s = distance / dx.hypot(dy).max(EPS) * if left { 1.0 } else { -1.0 };
    [(a[0] + b[0]) * 0.5 - dy * s, (a[1] + b[1]) * 0.5 + dx * s]
}

impl Topology<'_> {
    fn pocket(&self, f: &Face, side: usize, z: f64) -> Option<Value> {
        let mut pending: Vec<_> = f.edges.iter().map(|e| &self.edge[e.as_str()].points_mm).collect();
        let same = |a: Point, b: Point| near(a[0], b[0]) && near(a[1], b[1]);
        let mut paths = Vec::new();
        while let Some(first) = pending.pop() {
            let mut points = first.clone();
            while !same(points[0], *points.last()?) {
                let end = *points.last()?;
                let i = pending
                    .iter()
                    .position(|p| same(p[0], end) || same(p[p.len() - 1], end))?;
                let next = pending.swap_remove(i);
                if same(next[0], end) {
                    points.extend_from_slice(&next[1..]);
                } else {
                    points.extend(next.iter().rev().skip(1));
                }
            }
            points.pop();
            let mut ring: Vec<XY> = points
                .iter()
                .map(|&p| {
                    let [x, y, _] = self.model.local(side, p);
                    [x, y]
                })
                .collect();
            if ring.len() < 3 || area(&ring).abs() < EPS {
                return None;
            }
            if area(&ring) < 0.0 {
                ring.reverse();
            }
            paths.push(ring);
        }
        paths.sort_by(|a, b| area(a).total_cmp(&area(b)));
        let boundary = paths.pop()?;
        let [lo, hi] = self.model.bounds_mm;
        let material = |[x, y]: XY| {
            self.model
                .above(side, [lo[0] + x, if side == 0 { lo[1] + y } else { hi[1] - y }], z)
        };
        paths.retain(|p| material(edge_probe(p[0], p[1], true)));
        let closed = boundary
            .iter()
            .zip(boundary.iter().cycle().skip(1))
            .all(|(&a, &b)| material(edge_probe(a, b, false)));
        let size = [0, 1].map(|k| {
            let values = boundary.iter().map(|p| p[k]);
            mm(values.clone().fold(f64::NEG_INFINITY, f64::max) - values.fold(f64::INFINITY, f64::min))
        });
        let depth = mm((z - self.model.bounds_mm[1 - side][2]).abs());
        Some(json!({"face":f.id,"depth":depth,"boundary":boundary,"islands":paths,"closed":closed,"size":size}))
    }
}

/// Inspect the original unmodified CAD. Units are mm. The model-to-setup
/// transform for B is a 180-degree turn about X with a fresh top-left Z datum.
pub fn scan(cad: &Value) -> Result<Value, String> {
    if cad["kind"] != "step_topology" || cad["components"].as_array().is_none_or(|items| items.len() != 1) {
        return Err("請匯入只含一個實體的 STEP 板件。".into());
    }
    if cad["mesh"]["exact_faces"] == false {
        return Err("模型僅含簡化網格，無法核對孔底。請以完整的面資料重新匯入。".into());
    }
    let model = Model::deserialize(cad).map_err(|e| format!("STEP 拓樸資料不完整，{e}"))?;
    let topo = Topology::new(&model)?;
    let [lo, hi] = model.bounds_mm;
    let mut stacks: Vec<Vec<Ring>> = Vec::new();
    let mut unresolved = Vec::new();
    for e in &model.edges {
        let Some(circle) = &e.circle else { continue };
        let p = circle.center_mm;
        let r = circle.radius_mm;
        let ring = Ring { id: &e.id, p, r };
        let reason = if circle.axis[0].hypot(circle.axis[1]) > 1e-6 || !near(circle.axis[2].abs(), 1.0) {
            Some("側孔或斜孔需另行規劃。")
        } else if r <= EPS
            || e.curve != "Part::GeomCircle"
            || e.points_mm.len() < 4
            || (0..3).any(|k| !near(e.points_mm[0][k], e.points_mm[e.points_mm.len() - 1][k]))
            || !e
                .points_mm
                .iter()
                .all(|q| near(q[2], p[2]) && near((q[0] - p[0]).hypot(q[1] - p[1]), r))
        {
            Some("圓邊資料不完整，請核對剖面。")
        } else {
            None
        };
        if let Some(reason) = reason {
            unresolved.push(json!({"reason":format!("{}　{reason}",e.id),"edges":[e.id],"faces":topo.faces(&[ring])}));
            continue;
        }
        if let Some(group) = stacks
            .iter_mut()
            .find(|g| (g[0].p[0] - p[0]).hypot(g[0].p[1] - p[1]) <= 0.001)
        {
            group.push(ring);
        } else {
            stacks.push(vec![ring]);
        }
    }
    let mut setups = [
        json!({"id":"A","model_origin_mm":[lo[0],lo[1],hi[2]],"model_axes":[[1,0,0],[0,1,0],[0,0,1]],"holes":[],"pockets":[]}),
        json!({"id":"B","model_origin_mm":[lo[0],hi[1],lo[2]],"model_axes":[[1,0,0],[0,-1,0],[0,0,-1]],"holes":[],"pockets":[]}),
    ];
    let mut shared = 0;
    for mut stack in stacks {
        stack.sort_by(|a, b| b.p[2].total_cmp(&a.p[2]));
        if let Some(holes) = topo.classify(&stack) {
            for (side, hole) in holes {
                if hole["through"] == true {
                    shared += 1;
                }
                setups[side]["holes"].as_array_mut().unwrap().push(hole);
            }
        } else {
            let [x, y, _] = stack[0].p;
            let reason = format!("模型 X{} Y{} 的孔口、孔底或連通性未判定，請核對剖面。", mm(x), mm(y));
            unresolved.push(json!({"reason":reason,"edges":stack.iter().map(|r|r.id).collect::<Vec<_>>(),"faces":topo.faces(&stack)}));
        }
    }
    for f in &model.faces {
        let circle = |id: &String| topo.edge[id.as_str()].circle.is_some();
        if f.surface == CYLINDER && f.edges.iter().any(circle) && !f.triangles_mm.is_empty() {
            continue;
        }
        let mut issue = "曲面或不完整的孔壁需另行規劃。";
        if f.surface == PLANE && !f.triangles_mm.is_empty() {
            let z = f.triangles_mm[0][0][2];
            if f.horizontal(z) {
                if near(z, hi[2]) || near(z, lo[2]) || f.edges.iter().all(circle) {
                    continue;
                }
                let mut found = false;
                for (side, setup) in setups.iter_mut().enumerate() {
                    if f.triangles_mm.iter().take(24).all(|[a, b, c]| {
                        !model.above(side, [(a[0] + b[0] + c[0]) / 3.0, (a[1] + b[1] + c[1]) / 3.0], z)
                    }) {
                        if let Some(pocket) = topo.pocket(f, side, z) {
                            setup["pockets"].as_array_mut().unwrap().push(pocket);
                            found = true;
                        }
                    }
                }
                if found {
                    continue;
                }
                issue = "無法確認台階或口袋的可達範圍。";
            } else {
                // Outer walls of a box are stock boundaries, not hole operations.
                if (0..2).any(|axis| {
                    [lo[axis], hi[axis]]
                        .iter()
                        .any(|&x| f.triangles_mm.iter().flatten().all(|p| near(p[axis], x)))
                }) {
                    continue;
                }
                issue = "內壁、斜面或外形輪廓需另行規劃。";
            }
        }
        unresolved.push(json!({"reason":format!("{}　{issue}",f.id),"faces":[f.id],"edges":f.edges}));
    }
    let warnings: Vec<_> = unresolved.iter().map(|v| &v["reason"]).collect();
    Ok(json!({"setups":setups,"shared":shared,"unresolved":unresolved,"warnings":warnings}))
}
