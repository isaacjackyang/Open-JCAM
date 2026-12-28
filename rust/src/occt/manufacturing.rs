//! Native manufacturing copies. Topology identifiers are always read from the
//! source exchange bytes, never from the lower resolution viewport mesh.
use super::{c_char, c_path, CStr, CString, Path, Scratch, Value, MAX_BYTES};
use serde_json::json;

type R<T> = Result<T, String>;
type Point = [f64; 3];

#[repr(C)]
struct Edit {
    op: *const c_char,
    mode: *const c_char,
    source: *const c_char,
    tool: *const c_char,
    result: *const c_char,
    profile: *const [f64; 2],
    second: *const Point,
    selection: *const i32,
    n_profile: i32,
    n_second: i32,
    n_selection: i32,
    source_iges: i32,
    tool_iges: i32,
    placement: [[f64; 4]; 3],
    tool_placement: [[f64; 4]; 3],
    axes: [Point; 3],
    origin: Point,
    size: Point,
    amount: f64,
}
extern "C" {
    fn ojc_manufacture(edit: *const Edit) -> *mut c_char;
}

fn array<const N: usize>(v: &Value) -> R<[f64; N]> {
    let items = v.as_array().filter(|a| a.len() == N).ok_or_else(|| format!("expected {N} coordinates"))?;
    let a: [f64; N] = std::array::from_fn(|i| items[i].as_f64().unwrap_or(f64::NAN));
    if !a.iter().all(|x| x.is_finite() && x.abs() <= 100000.) {
        return Err("manufacturing coordinate out of range".into());
    }
    Ok(a)
}

const IDENTITY: [Point; 3] = [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]];
fn axes(input: Option<&Value>) -> R<[Point; 3]> {
    let Some(a) = input else { return Ok(IDENTITY) };
    let rows = a.as_array().filter(|a| a.len() == 3).ok_or("expected a 3x3 frame")?;
    let [x, y, z] = [array::<3>(&rows[0])?, array::<3>(&rows[1])?, array::<3>(&rows[2])?];
    let dot = |p: Point, q: Point| p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
    let cross = [
        x[1] * y[2] - x[2] * y[1],
        x[2] * y[0] - x[0] * y[2],
        x[0] * y[1] - x[1] * y[0],
    ];
    if [x, y, z].iter().any(|&p| (dot(p, p) - 1.).abs() > 1e-8)
        || dot(x, y).abs() > 1e-8
        || dot(x, z).abs() > 1e-8
        || dot(y, z).abs() > 1e-8
        || dot(cross, z) < 0.99999999
    {
        return Err("expected a right-handed orthonormal frame".into());
    }
    Ok([x, y, z])
}

fn exchange(cad: &Value) -> R<(Vec<u8>, bool)> {
    let iges = match cad["kind"].as_str() {
        Some("step_topology") => false,
        Some("iges_topology") => true,
        _ => return Err("manufacturing edits require STEP or IGES geometry".into()),
    };
    let asset = axiscam::asset_store::exchange_asset(cad)?;
    let encoded = asset
        .as_deref()
        .or_else(|| cad["exchange_base64"].as_str())
        .filter(|s| s.len() <= 4 * MAX_BYTES.div_ceil(3))
        .ok_or("missing or oversized original CAD exchange data")?;
    let data = axiscam::stl::base64_decode(encoded).map_err(|_| "invalid CAD exchange encoding")?;
    if cad["sha256"] != axiscam::stl::sha256_hex(&data) {
        return Err("CAD exchange data does not match the source revision".into());
    }
    super::is_iges(&data, if iges { "part.igs" } else { "part.step" })?;
    Ok((data, iges))
}

fn write_source(cad: Option<&Value>, path: &Path) -> R<(CString, i32, [[f64; 4]; 3])> {
    let Some(cad) = cad else {
        return Ok((CString::default(), 0, [[0.; 4]; 3]));
    };
    let (data, iges) = exchange(cad)?;
    let pose = cad.get("exchange_placement");
    let r = axes(pose.map(|p| &p["rotation"]))?;
    let shift = pose.map(|p| array::<3>(&p["offset_mm"])).transpose()?.unwrap_or_default();
    let tr = std::array::from_fn(|i| [r[i][0], r[i][1], r[i][2], shift[i]]);
    std::fs::write(path, data).map_err(|e| e.to_string())?;
    Ok((c_path(path)?, iges as i32, tr))
}

fn list<'a>(v: &'a Value, key: &str) -> R<&'a [Value]> {
    match v.get(key) {
        None => Ok(&[]),
        Some(a) => a
            .as_array()
            .filter(|a| a.len() <= 512)
            .map(Vec::as_slice)
            .ok_or_else(|| format!("{key} must be an array of up to 512 items")),
    }
}

pub(super) fn worker(folder: &Path) -> R<Value> {
    let text = std::fs::read(folder.join("edit.json")).map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_slice(&text).map_err(|e| e.to_string())?;
    let (source, source_iges, placement) = write_source(v.get("cad"), &folder.join("part.stp"))?;
    let (tool, tool_iges, tool_placement) = write_source(v.get("tool"), &folder.join("tool.stp"))?;
    let op = v["op"].as_str().ok_or("missing manufacturing operation")?;
    let mode = v["mode"].as_str().ok_or("missing manufacturing mode")?;
    match mode {
        "new" if v.get("cad").is_none() => (),
        "add" | "subtract" | "intersect" | "edit" if v.get("cad").is_some() => (),
        _ => return Err("invalid manufacturing mode or missing source".into()),
    }
    if (op == "boolean") != v.get("tool").is_some() {
        return Err("external tool body is only valid for a Boolean operation".into());
    }
    let prefix = if matches!(op, "fillet" | "chamfer" | "patch") {
        "Edge"
    } else {
        "Face"
    };
    let mut selection = Vec::new();
    for value in list(&v, "selection")? {
        let i = value
            .as_str()
            .and_then(|s| s.strip_prefix(prefix))
            .and_then(|s| s.parse::<i32>().ok())
            .filter(|i| *i > 0)
            .ok_or_else(|| format!("expected a {prefix} identifier"))?;
        if selection.contains(&i) || value != &json!(format!("{prefix}{i}")) {
            return Err("repeated or invalid selection".into());
        }
        selection.push(i);
    }
    let profile: Vec<[f64; 2]> = list(&v, "profile_mm")?.iter().map(array).collect::<R<_>>()?;
    let second: Vec<Point> = list(&v, "second_mm")?.iter().map(array).collect::<R<_>>()?;
    let mode = CString::new(mode).map_err(|e| e.to_string())?;
    let op = CString::new(op).map_err(|e| e.to_string())?;
    let result = c_path(&folder.join("output.step"))?;
    let args = Edit {
        op: op.as_ptr(),
        mode: mode.as_ptr(),
        result: result.as_ptr(),
        source: source.as_ptr(),
        tool: tool.as_ptr(),
        source_iges,
        tool_iges,
        placement,
        tool_placement,
        profile: profile.as_ptr(),
        second: second.as_ptr(),
        selection: selection.as_ptr(),
        n_profile: profile.len() as i32,
        n_second: second.len() as i32,
        n_selection: selection.len() as i32,
        axes: axes(v.get("axes"))?,
        origin: v.get("origin_mm").map(array).transpose()?.unwrap_or_default(),
        size: v.get("size_mm").map(array).transpose()?.unwrap_or_default(),
        amount: v
            .get("amount")
            .map(|n| n.as_f64().filter(|x| x.abs() <= 100000.).ok_or("invalid feature size"))
            .transpose()?
            .unwrap_or(0.),
    };
    // All backing arrays and nul-terminated strings live until the synchronous call returns.
    let raw = unsafe { ojc_manufacture(&args) };
    if raw.is_null() {
        return Err("empty manufacturing geometry response".into());
    }
    let text = unsafe { CStr::from_ptr(raw) }.to_string_lossy().into_owned();
    unsafe { super::ojc_free(raw) };
    super::parse_bridge(&text)
}

pub fn generate(request: &Value) -> R<Value> {
    let deflection = request
        .get("deflection_mm")
        .map(|d| d.as_f64().ok_or("invalid CAD chord tolerance"))
        .transpose()?
        .unwrap_or(0.05);
    if !(super::MIN_DEFLECTION_MM..=1000.).contains(&deflection) {
        return Err("invalid CAD chord tolerance".into());
    }
    if request["op"] == "original" {
        // Use the exact original bytes. Placement remains a separate transform in the editor.
        let (bytes, iges) = exchange(&request["cad"])?;
        let name = if iges { "design.igs" } else { "design.step" };
        return Ok(json!({"cad":super::import(&bytes, name, deflection, 0, true)?}));
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let dir = Scratch(std::env::temp_dir().join(format!("open-jcam-model-{}-{stamp}", std::process::id())));
    std::fs::create_dir(&dir.0).map_err(|e| e.to_string())?;
    std::fs::write(
        dir.0.join("edit.json"),
        serde_json::to_vec(request).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let path = dir.0.to_str().ok_or("temporary path is not UTF-8")?;
    let result = super::isolated(&["manufacture", path], "manufacturing model")?;
    let report = super::parse_bridge(&result)?;
    let file = dir.0.join("output.step");
    if std::fs::metadata(&file).map_err(|e| e.to_string())?.len() > MAX_BYTES as u64 {
        return Err("manufacturing model exceeds 32 MiB".into());
    }
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    let cad = super::import(&bytes, "manufacturing.step", deflection, 0, true)?;
    Ok(json!({"cad":cad,"report":report}))
}
