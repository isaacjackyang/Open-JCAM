//! Bounded execution of the numeric machining recipes embedded at build time.
//! Only the installed library is executable. Job JSON contains geometry and settings.
use crate::{surface, table, validate, Result};
use serde_json::{json, Map, Value};
use std::f64::consts::PI;

mod corner;
mod path_edit;
mod projection;
mod terrain;
pub(crate) mod trace;

use std::sync::LazyLock;
static RECIPES: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(PROGRAM).unwrap());
static CATALOG_DATA: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(CATALOG).unwrap());

type Env = Map<String, Value>;
type Point = [f64; 3];
pub const CATALOG: &str = include_str!("../../data/methods.json");
// Compiled from rust/recipes/*.recipe by build.rs.
const PROGRAM: &str = include_str!(concat!(env!("OUT_DIR"), "/recipes.json"));
// Planning stages reported by the recipes as progress(stage, done, total). The CLI writes
// them to stderr and the browser build forwards them to the page; both are optional.
// Each report also carries the share of the whole call that is done (0 to 1): a step that
// knows its part of the call runs inside `progress_span(lo, hi, ..)`, which maps the reports
// made inside onto that part of the bar. Within a span an `operation` report i of n gives
// operation i the slice [i/n, (i+1)/n] of the first 90 %, and the reports made while it runs
// fill that slice; `trace` and `fixtures` fill the last 10 %. The share never goes back.
type ProgressSink = Box<dyn Fn(&str, f64, f64, f64)>;
struct Track {
    sink: Option<ProgressSink>,
    spans: Vec<(f64, f64)>,
    unit: Option<(f64, f64)>,
    last: f64,
}
thread_local! {static PROGRESS: std::cell::RefCell<Track> = const { std::cell::RefCell::new(Track {sink: None, spans: Vec::new(), unit: None, last: 0.0}) };}
pub fn set_progress(sink: Option<ProgressSink>) {
    PROGRESS.with_borrow_mut(|p| *p = Track {sink, spans: Vec::new(), unit: None, last: 0.0});
}
fn share(done: f64, total: f64) -> f64 {
    if total > 0.0 && done.is_finite() { (done / total).clamp(0.0, 1.0) } else { 0.0 }
}
pub fn report_progress(stage: &str, done: f64, total: f64) {
    let fraction = PROGRESS.with_borrow_mut(|p| {
        p.sink.as_ref()?;
        let (a, b) = p.spans.last().copied().unwrap_or((0.0, 1.0));
        let at = |lo: f64, hi: f64, f: f64| a + (b - a) * (lo + (hi - lo) * f);
        let f = share(done, total);
        let overall = match stage {
            "operation" => {
                let n = total.max(1.0);
                p.unit = (done < total).then(|| (at(0.0, 0.9, done / n), at(0.0, 0.9, (done + 1.0) / n)));
                at(0.0, 0.9, f)
            }
            "trace" => { p.unit = None; at(0.9, 0.97, f) }
            "fixtures" => { p.unit = None; at(0.97, 1.0, f) }
            _ => match p.unit {
                Some((u0, u1)) => u0 + (u1 - u0) * f,
                None => at(0.0, 1.0, f),
            },
        };
        p.last = p.last.max(overall);
        Some(p.last)
    });
    if let Some(fraction) = fraction {
        PROGRESS.with_borrow(|p| {
            if let Some(sink) = &p.sink {
                sink(stage, done, total, fraction)
            }
        });
    }
}
/// Reports the fraction `f` of a step that fills [lo, hi] of the enclosing span.
pub fn report_part(stage: &str, lo: f64, hi: f64, f: f64) {
    report_progress(stage, lo + (hi - lo) * f.clamp(0.0, 1.0), 1.0);
}
/// Runs `work` as the part [lo, hi] of the enclosing span (the whole call at the top).
pub fn progress_span<T>(lo: f64, hi: f64, work: impl FnOnce() -> T) -> T {
    let saved = PROGRESS.with_borrow_mut(|p| {
        let (a, b) = match p.unit { Some(u) => u, None => p.spans.last().copied().unwrap_or((0.0, 1.0)) };
        p.spans.push((a + (b - a) * lo, a + (b - a) * hi));
        p.unit.take()
    });
    let out = work();
    PROGRESS.with_borrow_mut(|p| {
        if let Some((_, hi)) = p.spans.pop() {
            if p.sink.is_some() {
                p.last = p.last.max(hi);
            }
        }
        p.unit = saved;
    });
    out
}
const MAX_MOVES: usize = 40000;
fn projected_outline(tris: &Value) -> Result<Value> {
    use std::collections::BTreeMap;
    let mut sides = BTreeMap::new();
    for tri in tris.as_array().ok_or("missing facets")? {
        for i in 0..3 {
            let xy = |p: &Value| -> Result<[u64; 2]> {
                let bits = |v: &Value| number(v).map(|n| if n == 0. { 0 } else { n.to_bits() });
                Ok([bits(&p[0])?, bits(&p[1])?])
            };
            let a = xy(&tri[i])?;
            let b = xy(&tri[(i + 1) % 3])?;
            let (key, side) = if a < b { ((a, b), 1) } else { ((b, a), 2) };
            *sides.entry(key).or_insert(0u8) |= side;
        }
    }
    let boundary: Vec<_> = sides
        .into_iter()
        .filter(|(_, mask)| *mask != 3)
        .map(|((a, b), _)| [a.map(f64::from_bits), b.map(f64::from_bits)])
        .collect();
    Ok(json!(boundary))
}
fn number(v: &Value) -> Result<f64> {
    v.as_f64().ok_or_else(|| "expected a number".into())
}
fn finite(n: f64) -> Result<Value> {
    if n.is_finite() {
        Ok(json!(n))
    } else {
        Err("nonfinite recipe result".into())
    }
}
fn point(v: &Value) -> Result<Point> {
    serde_json::from_value(v.clone()).map_err(|_| "expected XYZ point".into())
}
fn dist(a: Point, b: Point) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1]).hypot(a[2] - b[2])
}
// Only the exact, already decoded G1 X Y Z F form is stateless. Modal
// changes and auxiliary words stay in the interpreter, as do all endpoint
// checks, feed errors, line attribution and the accumulation of elapsed time.
fn xyz_feed([group,setup,prev]: [&Value;3]) -> Option<Value> {
    let [row] = group["rows"].as_array()?.as_slice() else {return None};
    let [g,x,y,z,f] = row.as_array()?.as_slice() else {return None};
    if g[0]!="G" || g[1].as_f64()?!=1. || x[0]!="X" || y[0]!="Y" || z[0]!="Z" || f[0]!="F" {
        return None;
    }
    let feed=f[1].as_f64()?;
    if feed<=0. {return None;}
    let mut q=prev.clone();
    let mut delta=[0.;3];
    for (k,word) in [x,y,z].iter().enumerate() {
        let coord=word[1].as_f64()?+setup["origin_mm"][k].as_f64()?;
        delta[k]=coord-prev[k].as_f64()?;
        q[k]=finite(coord).ok()?;
    }
    let travel=delta[0].hypot(delta[1]).hypot(delta[2]);
    Some(Value::Array(vec![q,finite(60.*travel/feed).ok()?,group["line_numbers"][0].clone()]))
}

fn indexed<'a>(v: &'a Value, key: &Value) -> Result<&'a Value> {
    if let Some(k) = key.as_str() {
        return v.get(k).ok_or_else(|| format!("missing field {k}"));
    }
    let n = number(key)?;
    let a = v.as_array().ok_or("expected an array")?;
    let i = if n < 0. { a.len() as f64 + n } else { n };
    if i < 0. || i.fract() != 0. {
        return Err("invalid index".into());
    }
    a.get(i as usize)
        .ok_or_else(|| "index out of bounds".into())
}
/// SHA-256 of the compiled recipe library this engine runs: the algorithm version a traced NC
/// program records next to the engine version.
pub fn program_sha256() -> String {
    let mut h = crate::stl::Sha256::new();
    h.update(PROGRAM.as_bytes());
    h.hex()
}

pub fn schema(method: &str) -> Result<Value> {
    let cat = &*CATALOG_DATA;
    let spec = cat["methods"]
        .get(method)
        .ok_or("unknown machining method")?;
    let mut fields = json!({});
    for k in spec["fields"].as_array().unwrap() {
        let key = k.as_str().unwrap();
        fields[key] = cat["fields"][key].clone();
        if let Some(value) = spec["defaults"].get(key) {
            fields[key]["default"] = value.clone();
        }
    }
    // Optional fields take their catalog default when a project leaves them out.
    if let Some(options) = spec["options"].as_array() {
        for k in options {
            let key = k.as_str().unwrap();
            fields[key] = cat["fields"][key].clone();
        }
    }
    let mut props = cat["common"].clone();
    props["method"] = json!({"const":method});
    if cat["v_methods"]
        .as_array()
        .unwrap()
        .iter()
        .any(|k| k == method)
    {
        fields["tip_radius_mm"] = json!({"type":"number","minimum":0,"maximum":500});
        fields["v_diameter_mm"] = json!({"type":"number","minimum":0.01,"maximum":1000});
    }
    if cat["bull_methods"]
        .as_array()
        .unwrap()
        .iter()
        .any(|k| k == method)
    {
        fields["corner_radius_mm"] = json!({"type":"number","minimum":0.001,"maximum":500});
    }
    if matches!(method, "mesh_rough" | "mesh_adaptive" | "mesh_trace") {
        fields["cad_drive_count"] = json!({"type":"integer","minimum":1,"maximum":20000});
    }
    if matches!(method, "mesh_rough" | "rest_rough" | "rest_flat") {
        fields["grid_origin_mm"] = cat["fields"]["mesh_origin"].clone();
        fields["layer_only"] = json!({"type":"boolean"});
    }
    if method == "rest_flat" {
        fields["corner_band_mm"] = json!({"type":"number","minimum":0.01,"maximum":10000});
        fields["follow_grid"] = json!({"type":"boolean"});
    }
    if method == "mesh_rest_corner" {
        fields["previous_allow"] = cat["fields"]["allow"].clone();
    }
    if method == "mesh_steep_shallow" {
        fields["down"] = cat["fields"]["down"].clone();
        fields["stock_top_mm"] = json!({"type":"number","minimum":-100000,"maximum":100000});
    }
    if method == "surface_equidistant" {
        fields["drive_facets"] = json!({"type":"array","items":{"type":"integer","minimum":0,"maximum":14999},"minItems":1,"maxItems":15000});
    }
    if method == "face" {
        fields["stock_top_mm"] = json!({"type":"number","minimum":0,"maximum":10000});
        fields["face_origin"] = json!({"type":"array","items":{"type":"number","minimum":-10000,"maximum":10000},"minItems":2,"maxItems":2});
    }
    props["parameters"] = json!({"type":"object","additionalProperties":false,"properties":fields,"required":spec["fields"]});
    if matches!(
        spec["axes"].as_str(),
        Some("XYZC" | "XYZA" | "XYZAC" | "tool_pose")
    ) {
        let t: Value = serde_json::from_str(table::SCHEMA).unwrap();
        for k in ["limits", "pivot_mm"] {
            props[k] = t["properties"][k].clone();
        }
    }
    let required: Vec<_> = props.as_object().unwrap().keys().cloned().collect();
    props["tool_selection"] = cat["tool_selection_schema"].clone();
    props["cutting_setup"] = cat["cutting_setup_schema"].clone();
    props["cut_direction"] = cat["cut_direction"]["schema"].clone();
    props["zigzag_retract"] = cat["cut_direction"]["retract_schema"].clone();
    if matches!(spec["axes"].as_str(), Some("XYZA" | "XYZAC")) {
        for (k, v) in [("linear_mm_min", 3000), ("rotary_deg_min", 900)] {
            props[k] = json!({"type":"number","minimum":1,"maximum":100000,"default":v});
        }
    }
    Ok(json!({"type":"object","additionalProperties":false,"required":required,"properties":props}))
}
struct Machine {
    moves: Vec<Value>,
    target_grid: Option<Value>,
    remaining: usize,
    path: usize,
}
fn spans(lo: f64, hi: f64, blocked: Vec<[f64; 2]>, wanted: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    let blocked = merge(lo, hi, blocked);
    let mut out = Vec::new();
    for [mut a, z] in merge(lo, hi, wanted) {
        for &[l, h] in &blocked {
            if l >= z {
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
        if a < z {
            out.push([a, z]);
        }
    }

    out
}

impl Machine {
    fn new(remaining: usize) -> Self {
        Self {
            remaining,
            moves: Vec::new(),
            target_grid: None,
            path: 0,
        }
    }
    fn steps(&mut self, count: usize) -> Result<std::ops::Range<usize>> {
        if count > 100000 {
            return Err("invalid or excessive loop count".into());
        }
        self.spend(count)?;
        Ok(0..count)
    }
    fn ball_chord(
        &mut self,
        mesh: &[[Point; 3]],
        a: Point,
        b: Point,
        r: f64,
        allow: f64,
    ) -> Result<[f64; 2]> {
        let reach = r + allow + 0.001;
        self.spend(mesh.len())?;
        let near: Vec<_> = mesh
            .iter()
            .copied()
            .filter(|f| {
                (0..2).all(|k| {
                    f.iter().any(|q| q[k] <= a[k].max(b[k]) + reach)
                        && f.iter().any(|q| q[k] >= a[k].min(b[k]) - reach)
                })
            })
            .collect();
        self.spend(near.len() * 8)?;
        let height = |q: Point| {
            near.iter()
                .map(|f| surface::contact(q[0], q[1], f, reach))
                .fold(f64::NEG_INFINITY, f64::max)
        };
        let z0 = height(a);
        let z1 = height(b);
        let lift = near
            .iter()
            .map(|f| {
                surface::Facet::new(*f).swept_contact([a[0], a[1], z0], [b[0], b[1], z1], reach)
                    - z0
            })
            .fold(0., f64::max);
        if !z0.is_finite() || !z1.is_finite() {
            return Err("curve outside mesh".into());
        }

        Ok([z0 + lift - r, z1 + lift - r])
    }
    fn spend(&mut self, n: usize) -> Result<()> {
        self.remaining = self
            .remaining
            .checked_sub(n)
            .ok_or("operation workload exceeds budget")?;
        Ok(())
    }
    fn put(&mut self, kind: &str, xyz: Point) -> Result<()> {
        if self.moves.len() >= MAX_MOVES {
            return Err("operation exceeds cutter location budget".into());
        }
        if xyz.iter().any(|v| !v.is_finite() || v.abs() > 100000.) {
            return Err("invalid cutter coordinate".into());
        }
        if kind == "rapid" && self.moves.last().is_some_and(|v| v["kind"] != "rapid") {
            self.path += 1;
        }
        self.moves
            .push(json!({"kind":kind,"xyz":xyz,"path":self.path}));
        Ok(())
    }
    /// Call a recipe function with owned arguments, which move into its frame uncopied.
    fn invoke(&mut self, name: &str, args: Vec<Value>) -> Result<Value> {
        if name == "path_edit" {
            let mut args = args.into_iter();
            let plan = args.next().ok_or("missing toolpath")?;
            let config = args.next().ok_or("missing path edits")?;
            let context = args.next().ok_or("missing path edit context")?;
            return path_edit::apply(self, plan, &config, &context);
        }
        if name == "corner_slowdown" {
            let mut args = args.into_iter();
            let plan = args.next().ok_or("missing corner slowdown plan")?;
            let cfg = args.next().ok_or("missing corner slowdown settings")?;
            let feed = args.next().and_then(|n| n.as_f64()).ok_or("invalid corner feed")?;
            let budget = args.next().and_then(|n| n.as_f64()).ok_or("invalid part toolpath budget")?;
            self.spend(plan["moves"].as_array().ok_or("missing moves")?.len())?;
            return corner::schedule(plan, &cfg, feed, budget as usize);
        }
        let funcs = &*RECIPES;
        let Some(f) = funcs.get(name) else {
            return self.call(name, &args);
        };
        let mut env = Env::new();
        for (k, v) in f[0].as_array().unwrap().iter().zip(args) {
            env.insert(k.as_str().unwrap().into(), v);
        }
        Ok(self.block(&f[1], &mut env)?.unwrap_or(Value::Null))
    }
    fn call(&mut self, name: &str, args: &[Value]) -> Result<Value> {
        let x = |i: usize| number(&args[i]);
        match name {
            "progress" => {
                report_progress(args[0].as_str().unwrap_or(""), x(1)?, x(2)?);
                Ok(Value::Null)
            }
            "require" => {
                if args[0] != true {
                    return Err(args[1].as_str().unwrap().to_owned());
                }
                Ok(Value::Null)
            }
            "move" | "joint" | "sync" => {
                self.put(args[0].as_str().unwrap(), [x(1)?, x(2)?, x(3)?])?;
                let last = self.moves.last_mut().unwrap();
                if name == "move" {
                    preserve_feed(last, args.get(4));
                } else if name == "joint" {
                    last["ac_deg"] = json!([x(4)?, x(5)?]);
                }
                if name == "sync" {
                    last["spindle_phase_deg"] = finite(x(4)?)?;
                }
                Ok(Value::Null)
            }
            "pose" => {
                self.put(args[0].as_str().unwrap(), point(&args[1])?)?;
                self.moves.last_mut().unwrap()["axis"] = args[2].clone();
                Ok(Value::Null)
            }
            "arc_move" => {
                self.put("cut", [x(0)?, x(1)?, x(2)?])?;
                let m = self.moves.last_mut().unwrap();
                m["arc_end"] = args[3].clone();
                m["arc_tolerance_mm"] = args[4].clone();
                preserve_feed(m, args.get(5));
                Ok(Value::Null)
            }
            "keep_target" => {
                self.target_grid = Some(args[0].clone());
                Ok(Value::Null)
            }
            "take_moves" => {
                self.path = 0;
                Ok(Value::Array(std::mem::take(&mut self.moves)))
            }
            "voxel_rest_plan" => {
                crate::milling_stock::clip_rest(&args[0], &args[1], &args[2], &args[3], x(4)?)
            }
            "milling_stock_before" => {
                crate::parts::milling_stock_before(&args[0], args[1].clone(), args[2] == true)
            }
            "spans" => {
                let lo = x(0)?;
                let hi = x(1)?;
                let blocked = serde_json::from_value(args[2].clone()).map_err(|e| e.to_string())?;
                let wanted = serde_json::from_value(args[3].clone()).map_err(|e| e.to_string())?;
                Ok(json!(spans(lo, hi, blocked, wanted)))
            }
            "guides" => {
                self.guides(args)?;
                Ok(Value::Null)
            }
            "getv" => Ok(args[0]
                .get(args[1].as_str().unwrap())
                .cloned()
                .unwrap_or_else(|| args[2].clone())),
            "overlay" => {
                let mut v = args[0].as_object().ok_or("expected object")?.clone();
                v.extend(args[1].as_object().ok_or("expected changes")?.clone());
                Ok(Value::Object(v))
            }
            "lookup" => args[0]
                .as_array()
                .ok_or("expected records")?
                .iter()
                .find(|v| v["id"] == args[1])
                .cloned()
                .ok_or("missing record reference".into()),
            // A value as message text: whole numbers without a decimal point, others to 3 places.
            "text" => Ok(json!(match &args[0] {
                Value::String(s) => s.clone(),
                Value::Number(n) => {
                    let v = n.as_f64().unwrap_or(0.);
                    if v.fract() == 0. && v.abs() < 1e15 {
                        format!("{}", v as i64)
                    } else {
                        let t = format!("{v:.3}");
                        t.trim_end_matches('0').trim_end_matches('.').to_owned()
                    }
                }
                other => other.to_string(),
            })),
            "unique" => {
                let mut seen = std::collections::HashSet::new();
                let field = args[1].as_str().unwrap();
                Ok(json!(args[0]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|r| seen.insert(r[field].to_string()))))
            }
            "child_plan" => {
                let left = args.get(1).and_then(Value::as_str) == Some("left");
                let mut plan = plan_with_hand(&args[0], left)?;
                if plan["coordinates"] == "tool_pose" {
                    plan["samples"] = crate::ac_nc::samples_for_part(&args[0])?;
                }
                Ok(plan)
            }
            "trial_finish" => Ok(crate::methods::plan(&args[0]).unwrap_or(Value::Null)),
            "clear_access" => Ok(json!(
                crate::access::check(&args[0], &args[1], &args[2])?.is_empty()
            )),
            "child_stock" => crate::feature_stock::simulate_plan(&args[0], &args[1]),
            "speed_profile" => {
                let data: Value =
                    serde_json::from_str(include_str!("../../data/materials.json")).unwrap();
                data["speed_levels"]
                    .get(args[0].as_str().ok_or("invalid speed level")?)
                    .cloned()
                    .ok_or("unknown speed level".into())
            }
            "material_profile" => {
                let data: Value =
                    serde_json::from_str(include_str!("../../data/materials.json")).unwrap();
                let grade = &data["grades"][args[0].as_str().ok_or("invalid material")?];
                let mut profile =
                    data["profiles"][grade["family"].as_str().ok_or("unknown material")?].clone();
                profile["speed_factor"] = grade["speed_factor"].clone();
                Ok(profile)
            }
            "can_clip" => {
                let cat = &*CATALOG_DATA;
                Ok(json!(
                    cat["methods"][args[0].as_str().ok_or("unknown method")?]["machining_region"]
                        == true
                ))
            }
            "can_slow_corners" => {
                let key = args[0].as_str().ok_or("unknown method")?;
                let extra: Vec<&str> = serde_json::from_str(include_str!("../../data/corner-methods.json")).unwrap();
                Ok(json!(CATALOG_DATA["methods"][key]["machining_region"] == true || extra.contains(&key)))
            }
            "projected_outline" => projected_outline(&args[0]),
            "tool_class" | "method_machine" => {
                let field = if name == "tool_class" {
                    "tool_role"
                } else {
                    "machine"
                };
                let cat = &*CATALOG_DATA;
                cat["methods"]
                    .get(args[0].as_str().ok_or("invalid method")?)
                    .map(|v| v[field].clone())
                    .ok_or("unknown method".into())
            }
            "len" => Ok(json!(args[0].as_array().ok_or("expected array")?.len())),
            "unique_sorted" | "sorted" => {
                let mut a: Vec<f64> =
                    serde_json::from_value(args[0].clone()).map_err(|e| e.to_string())?;
                a.sort_by(f64::total_cmp);
                if name == "unique_sorted" {
                    a.dedup();
                }
                Ok(json!(a))
            }
            // Preserve integer sample IDs when an audit advances by a whole run.
            "next_index" => args[0].as_u64().and_then(|i|i.checked_add(1))
                .map(Value::from).ok_or_else(||"invalid trace index".into()),
            "ceil" => finite(x(0)?.ceil()),
            "floor" => finite(x(0)?.floor()),
            "abs" => finite(x(0)?.abs()),
            "hypot" => finite(x(0)?.hypot(x(1)?)),
            "sqrt" => finite(x(0)?.sqrt()),
            "sin" => finite(x(0)?.sin()),
            "cos" => finite(x(0)?.cos()),
            "tan" => finite(x(0)?.tan()),
            "acos" => finite(x(0)?.acos()),
            "atan2" => finite(x(0)?.atan2(x(1)?)),
            "degrees" => finite(x(0)?.to_degrees()),
            "radians" => finite(x(0)?.to_radians()),
            "min" | "max" => {
                let mut n = x(0)?;
                for v in &args[1..] {
                    n = if name == "min" {
                        n.min(number(v)?)
                    } else {
                        n.max(number(v)?)
                    };
                }
                finite(n)
            }
            _ => {
                let f = RECIPES.get(name).ok_or_else(||format!("unknown recipe function {name}"))?;
                let mut env = Env::new();
                for (k, v) in f[0].as_array().unwrap().iter().zip(args) {
                    env.insert(k.as_str().unwrap().into(), v.clone());
                }
                Ok(self.block(&f[1], &mut env)?.unwrap_or(Value::Null))
            }
        }
    }
    /// A variable, or a chain of indexes into one, resolved by reference without copying.
    fn place<'e>(&mut self, e: &Value, env: &'e Env) -> Result<Option<&'e Value>> {
        match e[0].as_str().unwrap() {
            "var" => Ok(env.get(e[1].as_str().unwrap())),
            "index" => {
                let Some(base) = self.place(&e[1], env)? else {
                    return Ok(None);
                };
                let key = self.expr(&e[2], env)?;
                indexed(base, &key).map(Some)
            }
            _ => Ok(None),
        }
    }
    fn expr(&mut self, e: &Value, env: &Env) -> Result<Value> {
        let tag = e[0].as_str().unwrap();
        match tag {
            "literal" => Ok(e[1].clone()),
            "object" => {
                let mut obj = Map::new();
                for pair in &e.as_array().unwrap()[1..] {
                    obj.insert(pair[0].as_str().unwrap().into(), self.expr(&pair[1], env)?);
                }
                Ok(Value::Object(obj))
            }

            "var" => {
                let k = e[1].as_str().unwrap();
                if k == "pi" {
                    Ok(json!(PI))
                } else {
                    env.get(k).cloned().ok_or_else(|| format!("undefined {k}"))
                }
            }
            "index" => {
                if let Some(v) = self.place(e, env)? {
                    return Ok(v.clone());
                }
                let key = self.expr(&e[2], env)?;
                Ok(indexed(&self.expr(&e[1], env)?, &key)?.clone())
            }
            "choose" => {
                let k = if self.expr(&e[1], env)? == true { 2 } else { 3 };
                self.expr(&e[k], env)
            }
            "call" if matches!(e[1].as_str(), Some("len" | "getv" | "lookup")) => {
                // Read-only builtins look into variables in place: copying a plan with a
                // hundred thousand moves on every call would make recipe loops quadratic.
                let Some(base) = self.place(&e[2], env)? else {
                    let mut vals = Vec::new();
                    for v in &e.as_array().unwrap()[2..] {
                        vals.push(self.expr(v, env)?);
                    }
                    return self.call(e[1].as_str().unwrap(), &vals);
                };
                match e[1].as_str().unwrap() {
                    "len" => Ok(json!(base.as_array().ok_or("expected array")?.len())),
                    "getv" => {
                        let key = self.expr(&e[3], env)?;
                        match base.get(key.as_str().unwrap()) {
                            Some(v) => Ok(v.clone()),
                            None => self.expr(&e[4], env),
                        }
                    }
                    _ => {
                        let id = self.expr(&e[3], env)?;
                        base.as_array()
                            .ok_or("expected records")?
                            .iter()
                            .find(|v| v["id"] == id)
                            .cloned()
                            .ok_or("missing record reference".into())
                    }
                }
            }
            "call" if e[1]=="xyz_feed" => {
                let mut args = [&Value::Null; 3];
                for (i,slot) in args.iter_mut().enumerate() {
                    *slot=self.place(&e[i+2],env)?.ok_or("expected NC input")?;
                }
                Ok(xyz_feed(args).unwrap_or(Value::Null))
            }
            "call" if e[1]=="clear_linear_run" => {
                // Read these inputs by reference, especially the full trace.
                let mut args = [&Value::Null; 7];
                for (i,slot) in args.iter_mut().enumerate() {
                    *slot=self.place(&e[i+2],env)?.ok_or("expected clearance input")?;
                }
                let result=crate::linear_clearance::run(args).unwrap_or(Value::Null);
                if let Some(end)=result[0].as_u64() {
                    self.spend(end as usize - number(args[1])? as usize)?;
                }
                Ok(result)
            }
            "call" | "list" => {
                // Reading a field or a length must not copy the whole toolpath
                // (or the complete CAD mesh) for each cutter position.
                if tag == "call" && e[2][0] == "var" && (e[1] == "getv" || e[1] == "len") {
                    let value = env
                        .get(e[2][1].as_str().unwrap())
                        .ok_or("missing variable")?;
                    if e[1] == "len" {
                        return Ok(json!(value.as_array().ok_or("expected array")?.len()));
                    }
                    let key = self.expr(&e[3], env)?;
                    let default = self.expr(&e[4], env)?;
                    return Ok(value
                        .get(key.as_str().ok_or("expected field name")?)
                        .cloned()
                        .unwrap_or(default));
                }
                let start = if tag == "call" { 2 } else { 1 };
                let mut vals = Vec::new();
                for v in &e.as_array().unwrap()[start..] {
                    vals.push(self.expr(v, env)?);
                }
                if tag == "call" {
                    self.invoke(e[1].as_str().unwrap(), vals)
                } else {
                    Ok(Value::Array(vals))
                }
            }
            "and" | "or" => {
                for v in &e.as_array().unwrap()[1..] {
                    let yes = self.expr(v, env)? == true;
                    if yes == (tag == "or") {
                        return Ok(json!(yes));
                    }
                }
                Ok(json!(tag == "and"))
            }
            "neg" => finite(-number(&self.expr(&e[1], env)?)?),
            "not" => Ok(json!(self.expr(&e[1], env)? != true)),
            _ => {
                let l = self.expr(&e[1], env)?;
                let r = self.expr(&e[2], env)?;
                if matches!(tag, "==" | "!=") {
                    let same = if l.is_number() && r.is_number() {
                        l.as_f64() == r.as_f64()
                    } else {
                        l == r
                    };
                    return Ok(json!(same == (tag == "==")));
                }
                if let ("+", Value::String(a), Value::String(b)) = (tag, &l, &r) {
                    return Ok(json!(format!("{a}{b}")));
                }
                let (a, b) = (number(&l)?, number(&r)?);
                match tag {
                    "+" => finite(a + b),
                    "-" => finite(a - b),
                    "*" => finite(a * b),
                    "//" => finite((a / b).floor()),
                    "/" => finite(a / b),
                    "%" => finite(a.rem_euclid(b)),
                    "**" => finite(a.powf(b)),
                    "<" => Ok(json!(a < b)),
                    ">" => Ok(json!(a > b)),
                    "<=" => Ok(json!(a <= b)),
                    ">=" => Ok(json!(a >= b)),
                    _ => Err("unsupported expression".into()),
                }
            }
        }
    }
    fn block(&mut self, code: &Value, env: &mut Env) -> Result<Option<Value>> {
        for s in code.as_array().unwrap() {
            match s[0].as_str().unwrap() {
                "set" => {
                    let v = self.expr(&s[2], env)?;
                    env.insert(s[1].as_str().unwrap().into(), v);
                }
                "append" => {
                    let v = self.expr(&s[2], env)?;
                    let list = env
                        .get_mut(s[1].as_str().unwrap())
                        .and_then(Value::as_array_mut)
                        .ok_or("expected list")?;
                    if list.len() >= 4_000_000 {
                        return Err("recipe list budget exceeded".into());
                    }
                    list.push(v);
                }
                "do" => {
                    self.expr(&s[1], env)?;
                }
                "return" => return Ok(Some(self.expr(&s[1], env)?)),
                "if" => {
                    let k = if self.expr(&s[1], env)? == true { 2 } else { 3 };
                    if let Some(v) = self.block(&s[k], env)? {
                        return Ok(Some(v));
                    }
                }
                "while" => {
                    while self.expr(&s[1], env)? == true {
                        self.spend(1)?;
                        if let Some(v) = self.block(&s[2], env)? {
                            return Ok(Some(v));
                        }
                    }
                }
                "for" => {
                    let n = number(&self.expr(&s[2], env)?)?;
                    if !(0. ..=4000000.).contains(&n) || n.fract() != 0. {
                        return Err("invalid or excessive loop count".into());
                    }
                    self.spend(n as usize)?;
                    for i in 0..n as usize {
                        env.insert(s[1].as_str().unwrap().into(), json!(i));
                        if let Some(v) = self.block(&s[3], env)? {
                            return Ok(Some(v));
                        }
                    }
                }
                _ => return Err("invalid recipe instruction".into()),
            }
        }
        Ok(None)
    }
    fn guides(&mut self, args: &[Value]) -> Result<()> {
        let connect = args[7] == true;
        let mut strip = Vec::new();
        let a: Vec<Point> = serde_json::from_value(args[0].clone()).map_err(|e| e.to_string())?;
        let b: Vec<Point> = serde_json::from_value(args[1].clone()).map_err(|e| e.to_string())?;
        let (diam, allow, safe, step, spacing) = (
            number(&args[2])?,
            number(&args[3])?,
            number(&args[4])?,
            number(&args[5])?,
            number(&args[6])?,
        );
        if step > diam {
            return Err("guide stepover exceeds diameter".into());
        }
        let mut tris = Vec::new();
        for i in 0..a.len() - 1 {
            tris.push([a[i], a[i + 1], b[i + 1]]);
            tris.push([a[i], b[i + 1], b[i]]);
        }
        let off = [b[0][0] - a[0][0], b[0][1] - a[0][1]];
        if a.iter()
            .zip(&b)
            .any(|(u, v)| (v[0] - u[0] - off[0]).hypot(v[1] - u[1] - off[1]) > 1e-7)
        {
            return Err("guide XY ruling must be constant".into());
        }
        let signs: Vec<_> = a
            .windows(2)
            .map(|p| (p[1][0] - p[0][0]) * off[1] - (p[1][1] - p[0][1]) * off[0])
            .collect();
        if !(signs.iter().all(|x| *x > 1e-10) || signs.iter().all(|x| *x < -1e-10)) {
            return Err("folded or degenerate projected guide strip".into());
        }
        let rows = (a
            .iter()
            .zip(&b)
            .map(|(&u, &v)| dist(u, v))
            .fold(0., f64::max)
            / step)
            .ceil()
            .max(1.) as usize;
        let r = diam / 2.;
        let reach = r + allow + 0.001;
        let clear = tris
            .iter()
            .flatten()
            .map(|q| q[2])
            .fold(f64::NEG_INFINITY, f64::max)
            + allow
            + safe
            + 0.001;
        let facets: Vec<_> = tris.iter().copied().map(surface::Facet::new).collect();
        self.spend(rows + 1)?;
        for j in 0..=rows {
            let line: Vec<Point> = a
                .iter()
                .zip(&b)
                .map(|(u, v)| {
                    std::array::from_fn(|k| u[k] + (v[k] - u[k]) * j as f64 / rows as f64)
                })
                .collect();
            let mut pts = Vec::new();
            for pair in line.windows(2) {
                let (u, v) = (pair[0], pair[1]);
                let d: Point = std::array::from_fn(|k| v[k] - u[k]);
                if (d[0] * off[1] - d[1] * off[0]).abs() < 1e-10 {
                    return Err("degenerate projected guide strip".into());
                }
                let n = (dist(u, v) / spacing).ceil().max(1.) as usize;
                if n >= MAX_MOVES - pts.len() {
                    return Err("guide exceeds cutter location budget".into());
                }
                self.spend(n)?;
                for k in 0..n {
                    pts.push([
                        u[0] + d[0] * k as f64 / n as f64,
                        u[1] + d[1] * k as f64 / n as f64,
                        0.,
                    ]);
                }
            }
            pts.push(*line.last().unwrap());
            if j % 2 == 1 {
                pts.reverse();
            }
            if connect {
                // Include the boundary rulings in the swept contact check.
                strip.append(&mut pts);
                if strip.len() > MAX_MOVES {
                    return Err("guide exceeds cutter location budget".into());
                }
                if j < rows {
                    continue;
                }
                pts = std::mem::take(&mut strip);
            }
            self.spend(10usize.saturating_mul(pts.len()).saturating_mul(tris.len()))?;
            for p in &mut pts {
                p[2] = tris
                    .iter()
                    .map(|f| surface::contact(p[0], p[1], f, reach))
                    .fold(f64::NEG_INFINITY, f64::max)
                    - r;
            }
            let mut lift = vec![0_f64; pts.len()];
            for (i, pair) in pts.windows(2).enumerate() {
                let a = pair[0];
                let b = pair[1];
                let extra = facets
                    .iter()
                    .map(|f| f.swept_contact(a, b, reach))
                    .fold(f64::NEG_INFINITY, f64::max)
                    - r
                    - a[2];
                lift[i] = lift[i].max(extra);
                lift[i + 1] = lift[i + 1].max(extra);
            }
            for (p, h) in pts.iter_mut().zip(lift) {
                p[2] += h;
            }
            let z = clear.max(
                pts.iter()
                    .map(|p| p[2] + safe)
                    .fold(f64::NEG_INFINITY, f64::max),
            );
            self.put("rapid", [pts[0][0], pts[0][1], z])?;
            for (i, p) in pts.iter().enumerate() {
                self.put(if i == 0 { "entry" } else { "cut" }, *p)?;
            }
            let last = pts.last().unwrap();
            self.put("retract", [last[0], last[1], z])?;
        }
        let z = self
            .moves
            .iter()
            .map(|m| m["xyz"][2].as_f64().unwrap())
            .fold(f64::NEG_INFINITY, f64::max);
        for m in &mut self.moves {
            if matches!(m["kind"].as_str(), Some("rapid" | "retract")) {
                m["xyz"][2] = json!(z);
            }
        }
        Ok(())
    }
}
// Z clipping rebuilds XYZ and path indices. Keep the feed of each surviving
// segment without carrying over geometry (e.g. an arc clipped to a chord).
fn preserve_feed(out: &mut Value, source: Option<&Value>) {
    if let Some(m) = source {
        for key in ["segment_role", "feed_mm_min", "spindle_rpm"] {
            if let Some(value) = m.get(key) {
                out[key] = value.clone();
            }
        }
    }
}

pub(crate) fn merge(lo: f64, hi: f64, mut a: Vec<[f64; 2]>) -> Vec<[f64; 2]> {
    a.sort_by(|u, v| u[0].total_cmp(&v[0]).then_with(|| u[1].total_cmp(&v[1])));
    let mut out: Vec<[f64; 2]> = Vec::new();
    for [l, h] in a {
        let (l, h) = (l.max(lo), h.min(hi));
        if l >= h {
            continue;
        }
        if let Some(last) = out.last_mut() {
            if last[1] >= l {
                last[1] = last[1].max(h);
                continue;
            }
        }
        out.push([l, h]);
    }
    out
}
/// Plan a job, then apply its cutting direction (climb, conventional or zigzag).
pub fn plan(job: &Value) -> Result<Value> {
    plan_with_hand(job, false)
}
fn plan_with_hand(job: &Value, left: bool) -> Result<Value> {
    let mut result = crate::direction::apply(planned(job, left)?, job)?;
    if job["cut_direction"] == "zigzag"
        && job["zigzag_retract"] == false
        && matches!(
            job["method"].as_str(),
            Some("surface_equidistant" | "mesh_scallop" | "mesh_rest_corner")
        )
    {
        let p = &job["parameters"];
        let step = number(result.get("step_used_mm").unwrap_or(&p["surface_step"]))?;
        let moves = result["moves"].take();
        result["moves"] = projection::link_rows(p, moves, step)?;
    }
    Ok(result)
}
fn planned(job: &Value, left: bool) -> Result<Value> {
    let method = job["method"].as_str().ok_or("missing method")?;
    validate(&schema(method)?, job, "$")?;
    let p = &job["parameters"];
    if matches!(method, "centerline" | "mesh_trace") {
        // The last point may repeat the first to close a contour, but adjacent
        // coincident points have no direction for the entry / exit routines.
        for pair in p["path"].as_array().ok_or("missing sketch path")?.windows(2) {
            let dx = number(&pair[1][0])? - number(&pair[0][0])?;
            let dy = number(&pair[1][1])? - number(&pair[0][1])?;
            if dx.hypot(dy) < 1e-7 {
                return Err("consecutive path points must be distinct".into());
            }
        }
    }
    if let Some(corner) = p["corner_radius_mm"].as_f64() {
        if 2. * corner >= number(&p["dia"])? {
            return Err("bull nose radius must be smaller than half the tool diameter".into());
        }
    }
    if p["surface_mesh"].is_object() || p["mesh"].is_object() {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let cat: Value = serde_json::from_str(CATALOG).unwrap();
            return crate::meshcam::plan(job, &cat["methods"][method]);
        }
        #[cfg(target_arch = "wasm32")]
        return Err("large STL meshes are machined by the desktop workbench's native engine".into());
    }
    if method == "mesh_adaptive" {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let cat: Value = serde_json::from_str(CATALOG).unwrap();
            return crate::mesh_adaptive::plan_inline(job, &cat["methods"][method]);
        }
        #[cfg(target_arch = "wasm32")]
        return Err("adaptive mesh roughing is planned by the native engine".into());
    }
    if method == "mesh_steep_shallow" && p["zones"] == "contour" {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let cat: Value = serde_json::from_str(CATALOG).unwrap();
            let s = crate::steep_shallow::inline_surface(&p["surface_mesh"])?;
            return crate::steep_shallow::plan(job, &cat["methods"][method], &s);
        }
        #[cfg(target_arch = "wasm32")]
        return Err("contour zoning is planned by the native engine".into());
    }
    if method == "mesh_scallop" {
        return crate::scallop_mesh::plan(&job["parameters"]);
    }
    if method == "surface_equidistant" {
        return crate::geodesic::plan(&job["parameters"]);
    }
    if method == "mesh_rest_corner" {
        return crate::rest_corner::plan(&job["parameters"], &mut |s, d, t| {
            report_progress(s, d, t)
        });
    }
    let cat = &*CATALOG_DATA;
    let spec = &cat["methods"][method];
    let mut ctx = Machine::new(40_000_000);
    let rows = cat["cut_direction"]["row_routines"]
        .as_array()
        .unwrap()
        .contains(&spec["routine"]);
    // Older projects omitted the selector. Keep their original direction pass and retracts.
    let zigzag = rows && job["cut_direction"] == "zigzag" && job["zigzag_retract"].is_boolean();
    let connect = zigzag && job["zigzag_retract"] == false;
    let p = &job["parameters"];
    let reversed = match spec["routine"].as_str().unwrap() {
        "terrain" if p["ramp_deg"].as_f64().unwrap_or(90.) >= 90. && p["link_mm"].as_f64().unwrap_or(0.) == 0. => json!(terrain::plan(&mut ctx, p, method, zigzag, connect)?),
        "mesh_patterns" => json!(projection::plan(&mut ctx, p, method, zigzag, connect)?),
        routine => {
            let mut args = vec![p.clone(), json!(method)];
            if routine == "turn_profile" {
                args[0]["_left"] = json!(left);
            }
            if routine == "planar" || routine == "terrain" {
                args[0]["_cut_direction"] = job.get("cut_direction").cloned().unwrap_or(json!("planned"));
                if zigzag {
                    args[0]["link_mm"] = if connect { p.get("step").cloned().unwrap_or(json!(0)) } else { json!(0) };
                }
            }
            if rows {
                args.push(json!(zigzag));
                args.push(json!(connect));
            }
            ctx.call(routine, &args)?
        }
    };
    let axes = &spec["axes"];
    let mut result = json!({"method":method,"machine":spec["machine"],"coordinates":axes,"verification":"virtual_feature_geometry"});
    if zigzag {
        result["cut_direction"] = json!("zigzag");
        result["reversed_passes"] = reversed;
    }
    if let Some(grid) = ctx.target_grid.take() {
        result["target_grid"] = grid;
    }
    if axes == "tool_pose" {
        let poses:Vec<_>=ctx.moves.iter().map(|m|json!({"kind":if matches!(m["kind"].as_str(), Some("rapid" | "approach" | "retract")){"position"}else{"cut"},"tip_mm":m["xyz"],"axis":m["axis"]})).collect();
        let mut motion = json!({"machine":"sim_ac","operation":"sim5","poses":poses,"pivot_mm":job["pivot_mm"],"limits":job["limits"]});
        if method == "native_ball_uv"
            && job["parameters"]["native_source"]["ball_center_interpolation"] == true
        {
            motion["ball_center_offset_mm"] = json!(number(&job["parameters"]["dia"])? / 2.0);
        }
        if method == "native_ball_uv" {
            if let Some(initial) = job["parameters"]["native_source"].get("initial_ac_deg") {
                motion["initial_ac_deg"] = initial.clone();
            }
        }
        result["samples"] = table::solve(&motion)?["samples"].take();
        result["motion"] = motion;
    } else if let Some(limits) = job.get("limits") {
        for (k, name) in ["X", "Y", "Z", "A", "C"].iter().enumerate() {
            let l = &limits[*name];
            let lo = number(&l[0])?;
            let hi = number(&l[1])?;
            if lo > hi {
                return Err("reversed axis travel".into());
            }
            for m in &mut ctx.moves {
                let v = if k < 3 {
                    let x = number(&m["xyz"][k])? + number(&job["pivot_mm"][k])?;
                    m["xyz"][k] = json!(x);
                    x
                } else {
                    number(&m["ac_deg"][k - 3])?
                };
                if v < lo || v > hi {
                    return Err(format!("{name} outside axis travel"));
                }
            }
        }
    }
    result["moves"] = Value::Array(ctx.moves);
    Ok(result)
}

pub(crate) fn machine_program(job: &Value, result: Value) -> Result<Value> {
    let mut vm = Machine::new(40_000_000);
    vm.call(
        "machine_program",
        &[
            job["parameters"].clone(),
            job["method"].clone(),
            result["coordinates"].clone(),
            result["moves"].clone(),
            job["spindle_rpm"].clone(),
            job["feed_mm_min"].clone(),
            job["entry_feed_mm_min"].clone(),
            json!(job["linear_mm_min"].as_f64().unwrap_or(3000.)),
            json!(job["rotary_deg_min"].as_f64().unwrap_or(900.)),
        ],
    )
}

pub(crate) fn workflow(name: &str, args: &[Value]) -> Result<Value> {
    workflow_owned(name, args.to_vec())
}
/// A workflow recipe on arguments the caller hands over, so large plans are not copied again.
pub(crate) fn workflow_owned(name: &str, args: Vec<Value>) -> Result<Value> {
    let mut vm = Machine::new(40_000_000);
    vm.invoke(name, args)
}
