//! Virtual two-channel controller. Both opposed slides have independent XYZ
//! interpolation and share one workpiece. Only the scheduler owns spindle/C.
//! Never route a simultaneous job through a single-channel machine post.
use super::{json, Result, Value};

#[derive(PartialEq, Eq, Copy, Clone)]
pub(super) enum Request {
    Plan,
    Inspect,
    Preview,
    Replay,
    Post,
    Verify,
}
type Q = [f64; 5];
const EPS: f64 = 1e-8;
fn n(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.)
}
fn q(row: &Value) -> Q {
    std::array::from_fn(|i| n(&row["q"][i]))
}
fn feeds(r: &Value) -> bool {
    matches!(r["kind"].as_str(), Some("entry" | "cut"))
}
fn tool<'a>(part: &'a Value, row: &Value) -> Result<&'a Value> {
    part["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == row["tool"])
        .ok_or_else(|| "missing channel tool".into())
}

// An interval ends whenever either interpolator finishes its current block.
// The other channel continues from its partial position, without rounding time.
struct Lane<'a> {
    rows: &'a [Value],
    next: usize,
    pos: Q,
    left: f64,
    delay: f64,
    front: bool,
    rpm: f64,
}
impl<'a> Lane<'a> {
    fn new(rows: &'a [Value], delay: f64, front: bool, rpm: f64) -> Self {
        Self {
            rows,
            next: 1,
            pos: q(&rows[0]),
            left: rows.get(1).map(|r| n(&r["motion_s"])).unwrap_or(0.),
            delay,
            front,
            rpm,
        }
    }
    fn done(&self) -> bool {
        self.next >= self.rows.len()
    }
    fn block(&self) -> &Value {
        &self.rows[self.next.min(self.rows.len() - 1)]
    }
    fn time(&self) -> f64 {
        if self.done() {
            f64::INFINITY
        } else if self.delay > EPS {
            self.delay
        } else {
            self.left
        }
    }
    fn needs_c(&self) -> bool {
        !self.done() && self.delay <= EPS && (q(self.block())[4] - self.pos[4]).abs() > EPS
    }
    fn sample(&self, source: &Value, wait: bool) -> Value {
        let mut row = source.clone();
        let obj = row.as_object_mut().unwrap();
        obj.remove("nc_auxiliary");
        obj.remove("nc_line");
        if wait {
            row["kind"] = json!("wait");
        }
        row["q"] = json!(self.pos);
        row["front"] = json!(self.front);
        row["rpm"] = json!(self.rpm);
        row
    }
    fn advance(&mut self, dt: f64, rate: f64) -> Value {
        if self.done() || self.delay > EPS || rate == 0. {
            if self.delay > EPS {
                self.delay = (self.delay - dt).max(0.);
            }
            return self.sample(&self.rows[self.next - 1], true);
        }
        let target = q(self.block());
        let used = rate * dt;
        self.left -= used;
        let index = self.next;
        if self.left <= EPS {
            self.pos = target;
            self.next += 1;
            self.left = n(&self.block()["motion_s"]);
        } else {
            let fraction = used / (used + self.left);
            for (p, end) in self.pos.iter_mut().zip(target) {
                *p += (end - *p) * fraction;
            }
        }
        self.sample(&self.rows[index], false)
    }
}

fn place(row: &mut Value, step: usize, t: f64, dt: f64, c: f64) {
    row["elapsed_motion_s"] = json!(t);
    row["motion_s"] = json!(dt);
    row["nc_line"] = json!(step + 2);
    row["q"][4] = json!(c);
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Group {
    start: usize,
    end: usize,
    first: usize,
    second: Option<usize>,
    rotating: bool,
    clearance: f64,
}

impl Group {
    // CH2 shares the spinning workpiece even though its own tool is live.
    // Use the same scheduled operation for interference and stock replay.
    fn operation(&self, reports: &Value, index: usize) -> Value {
        let mut op = reports[index].clone();
        if self.rotating && self.second == Some(index) {
            op["rotating_envelope"] = json!(true);
        }
        op
    }
}

fn pair_rows(
    a: &mut Lane,
    b: &mut Lane,
    rotating: bool,
    time: &mut f64,
    trace: &mut Vec<Value>,
) -> Result<f64> {
    let mut overlap = 0.;
    let mut leader = None;
    let mut c: f64 = 0.;
    let mut begin = true;
    while begin || !a.done() || !b.done() {
        if trace.len() > 300_000 {
            return Err("dual channel sample limit exceeded".into());
        }
        let (mut ra, mut rb): (f64, f64) = (1., 1.);
        // Indexed moves with the same destination share the slower C block.
        // For unlike excursions one slide waits at clearance until C returns.
        if !rotating && !begin {
            if leader.is_some() && c.abs() < EPS {
                leader = None;
            }
            if let Some(first) = leader {
                if first {
                    rb = 0.;
                } else {
                    ra = 0.;
                }
            } else if a.needs_c() || b.needs_c() {
                let da = q(a.block())[4];
                let db = q(b.block())[4];
                if a.needs_c() && b.needs_c() && (da - db).abs() < EPS {
                    let span = a.left.max(b.left);
                    if span > EPS {
                        ra = a.left / span;
                        rb = b.left / span;
                    }
                } else {
                    let can_hold = |l: &Lane| {
                        l.done()
                            || l.delay > EPS
                            || (!feeds(&l.rows[l.next - 1])
                                && !feeds(l.block())
                                && l.block()["kind"] != "retract")
                    };
                    if a.needs_c() && !b.needs_c() && !b.done() && !can_hold(b) {
                        ra = 0.;
                    } else if b.needs_c() && !a.needs_c() && !a.done() && !can_hold(a) {
                        rb = 0.;
                    } else if a.needs_c() && can_hold(b) && c.abs() < EPS {
                        leader = Some(true);
                        rb = 0.;
                    } else if b.needs_c() && can_hold(a) && c.abs() < EPS {
                        leader = Some(false);
                        ra = 0.;
                    } else if a.needs_c() && !b.needs_c() && !b.done() {
                        ra = 0.;
                    } else if b.needs_c() && !a.needs_c() && !a.done() {
                        rb = 0.;
                    } else {
                        return Err("兩通道 C 軸位置衝突，請使用相同分度或分開加工。".into());
                    }
                }
            }
        }
        let (mut left, mut right, dt) = if begin {
            begin = false;
            (a.sample(&a.rows[0], false), b.sample(&b.rows[0], false), 0.)
        } else {
            let dt = (a.time() / ra).min(b.time() / rb);
            if !dt.is_finite() || dt < 0. {
                return Err("雙通道無法同步，請核對 C 軸分度。".into());
            }
            let left = a.advance(dt, ra);
            let right = b.advance(dt, rb);
            if !rotating {
                c = if leader == Some(false) {
                    b.pos[4]
                } else {
                    a.pos[4]
                };
                if leader.is_none() && (a.pos[4] - b.pos[4]).abs() > EPS {
                    return Err("雙通道無法同步，請核對 C 軸分度。".into());
                }
            }
            (left, right, dt)
        };
        if feeds(&left) && feeds(&right) {
            overlap += dt;
        }
        *time += dt;
        place(&mut left, trace.len(), *time, dt, c);
        place(&mut right, trace.len(), *time, dt, c);
        left["peer"] = right;
        left["work_rpm"] = json!(if rotating { a.rpm } else { 0. });
        trace.push(left);
    }
    if overlap <= EPS {
        return Err("兩通道沒有同時進給區段，請縮短延遲或改為分開加工。".into());
    }
    Ok(overlap)
}

fn schedule(part: &Value, plan: &Value) -> Result<(Vec<Value>, Vec<Group>, Value)> {
    if !matches!(part["machine"]["model"].as_str(), Some("xzc" | "xyzc"))
        || !part["machine"]["turn_blank"].is_object()
    {
        return Err("雙通道加工需要車銑複合機與圓棒毛坯。".into());
    }
    if n(&part["machine"]["park"][4]).abs() > EPS {
        return Err("雙通道的 C 軸停靠角須為 0°。".into());
    }
    let reports = plan["operations"].as_array().unwrap();
    let input = plan["trace"].as_array().unwrap();
    let pairs = part["dual_channels"].as_array().unwrap();
    let mut trace = vec![];
    let mut groups = vec![];
    let mut summary = vec![];
    let mut used = 0;
    let mut i = 0;
    let mut cursor = 0;
    let mut time = 0.;
    let mut ranges = vec![];
    for (op_index, op) in reports.iter().enumerate() {
        let start = cursor;
        while cursor < input.len() && input[cursor]["op"] == op["id"] {
            cursor += 1;
        }
        if cursor <= start + 1 {
            return Err("missing channel trace".into());
        }
        ranges.push(&input[start..cursor]);
        if ["before", "after"].iter().any(|&key| {
            part["operations"][op_index][key]
                .as_array()
                .is_some_and(|a| !a.is_empty())
        }) {
            return Err("雙通道虛擬程式不支援自訂機台動作。".into());
        }
        if op["setup"] != reports[0]["setup"] {
            return Err("雙通道加工須使用同一裝夾。".into());
        }
    }
    while i < reports.len() {
        let op = &reports[i];
        let start = trace.len();
        let begin = time;
        let a = tool(part, op)?;
        let front = a["mount_side"] == "front";
        let mut group = Group {
            start,
            end: 0,
            first: i,
            second: None,
            rotating: false,
            clearance: 0.,
        };
        let mut overlap = 0.;
        let mut second = Value::Null;
        if let Some(pair) = pairs.iter().find(|p| p["first"] == op["id"]) {
            let peer = reports
                .get(i + 1)
                .filter(|v| v["id"] == pair["second"])
                .ok_or("雙通道工序必須相鄰，請重新配對。")?;
            let b = tool(part, peer)?;
            let rotating = pair["mode"] == "turn_mill";
            let live = |t: &Value| matches!(t["role"].as_str(), Some("live_axial" | "live_radial"));
            if !live(b)
                || (!rotating && !live(a))
                || (a["role"] == "turn") != rotating
                || a["slot"] == b["slot"]
                || a["id"] == b["id"]
            {
                return Err("雙通道需使用不同刀具與工位，車銑同切時車刀須在第一通道。".into());
            }
            if op["plan"]["coordinates"] == "XZ+phase"
                || (rotating
                    && ranges[i + 1]
                        .windows(2)
                        .any(|w| feeds(&w[1]) && (q(&w[0])[4] - q(&w[1])[4]).abs() > EPS))
            {
                return Err("螺紋同步或連續 C 軸輪廓不能與車削共用主軸。".into());
            }
            // Continuous rotation replaces indexing. Do not charge the rapid
            // C-only moves or the rotary portion of the return to park.
            let mut live_rows = ranges[i + 1].to_vec();
            if rotating {
                for (row, w) in live_rows.iter_mut().skip(1).zip(ranges[i + 1].windows(2)) {
                    let (from, to) = (q(&w[0]), q(&w[1]));
                    if (from[4] - to[4]).abs() > EPS {
                        let distance = (from[0] - to[0])
                            .hypot(from[1] - to[1])
                            .hypot(from[2] - to[2]);
                        row["motion_s"] =
                            json!(60. * distance / n(&part["machine"]["linear_rate"]));
                        if distance < EPS {
                            row["kind"] = json!("wait");
                        }
                    }
                }
            }
            let mut ch1 = Lane::new(ranges[i], 0., front, n(&op["job"]["spindle_rpm"]));
            let mut ch2 = Lane::new(
                &live_rows,
                n(&pair["delay_s"]),
                !front,
                n(&peer["job"]["spindle_rpm"]),
            );
            overlap = pair_rows(&mut ch1, &mut ch2, rotating, &mut time, &mut trace)?;
            group.second = Some(i + 1);
            group.rotating = rotating;
            group.clearance = n(&pair["clearance_mm"]);
            second = peer["id"].clone();
            i += 1;
            used += 1;
        } else {
            for row in ranges[i] {
                let mut r = row.clone();
                let dt = n(&r["motion_s"]);
                time += dt;
                place(&mut r, trace.len(), time, dt, q(row)[4]);
                r["front"] = json!(front);
                r["rpm"] = op["job"]["spindle_rpm"].clone();
                r.as_object_mut().unwrap().remove("nc_auxiliary");
                trace.push(r);
            }
        }
        group.end = trace.len();
        summary.push(json!({"first":op["id"],"second":second,"start_s":begin,"end_s":time,"overlap_s":overlap,"start_step":start,"end_step":group.end-1,"rotating":group.rotating}));
        groups.push(group);
        i += 1;
    }
    if used != pairs.len() {
        return Err("雙通道配對重複或工序已變更，請重新設定。".into());
    }
    Ok((
        trace,
        groups,
        json!({"groups":summary,"elapsed_motion_s":time,"serial_motion_s":input.last().unwrap()["elapsed_motion_s"]}),
    ))
}

// Recover each slide's trajectory for the existing kinematic, envelope and
// stock kernels. CH2 is opposite CH1, hence a half-turn of its local C datum.
fn lane_rows(trace: &[Value], g: &Group, peer: bool) -> Vec<Value> {
    trace[g.start..g.end]
        .iter()
        .map(|r| {
            let mut row = if peer { r["peer"].clone() } else { r.clone() };
            row.as_object_mut().unwrap().remove("peer");
            if peer && !g.rotating {
                row["commanded_c"] = row["q"][4].clone();
                row["q"][4] = json!(n(&row["q"][4]) - 180.);
            }
            row
        })
        .collect()
}

fn inspect(part: &Value, reports: &Value, trace: &[Value], groups: &[Group]) -> Result<Value> {
    let mut samples = vec![];
    let mut indices = vec![];
    let mut ops = vec![];
    for group in groups {
        for (peer, index) in [(false, Some(group.first)), (true, group.second)] {
            let Some(index) = index else {
                continue;
            };
            ops.push(group.operation(reports, index));
            samples.extend(lane_rows(trace, group, peer));
            indices.extend((group.start..group.end).map(|k| (k, if peer { 2 } else { 1 })));
        }
    }
    let lanes = json!({"operations":ops,"trace":samples,"opposed_slides":true});
    // The serial NC readback precedes scheduling. Recheck fixtures after
    // replacing the live channel's indexed C moves by continuous rotation.
    if groups.iter().any(|g| g.rotating)
        && part["scene_objects"].as_array().is_some_and(|s| !s.is_empty())
    {
        super::call(
            "verify_rotary_fixture_nc",
            [part.clone(), lanes["operations"].clone(), lanes["trace"].clone()],
        )?;
    }
    let mut report = super::twin(part, &lanes)?;
    let remap = |hit: &mut Value| -> Result<()> {
        let (step, ch) = indices
            .get(n(&hit["sample"]) as usize)
            .ok_or("invalid channel contact")?;
        hit["sample"] = json!(step);
        hit["channel"] = json!(ch);
        Ok(())
    };
    for hit in report["issues"].as_array_mut().unwrap() {
        remap(hit)?;
    }
    if let Some(near) = report["coverage"]
        .get_mut("near")
        .and_then(Value::as_array_mut)
    {
        for item in near {
            remap(item)?;
        }
    }
    for g in groups.iter().filter(|g| g.second.is_some()) {
        crate::spindle::opposed_contacts(
            part,
            &trace[g.start..g.end],
            g.start,
            g.clearance,
            report["issues"].as_array_mut().unwrap(),
        )?;
    }
    report["issues"]
        .as_array_mut()
        .unwrap()
        .sort_by_key(|v| n(&v["sample"]) as usize);
    report["coverage"]["opposed_slides"] = json!(true);
    // The sequential cross-section from check_twin is not the shared result.
    report.as_object_mut().unwrap().remove("chuck_stock");
    report["turning"] = json!([]);
    Ok(report)
}

// Interleave the two removal streams by global step and sub-step. A voxel
// can only be removed once, even if both tools sweep it in the same interval.
fn stock(
    part: &Value,
    ops: &Value,
    trace: &[Value],
    groups: &[Group],
    final_only: bool,
) -> Result<Value> {
    let mut stock = Value::Null;
    let mut removed = Vec::new();
    let mut passes: Vec<Value> = vec![];
    let mut events = vec![];
    let mut fractions = vec![];
    let mut pass_ids = vec![];
    let mut volume = 0.;
    for g in groups {
        let mut streams = vec![];
        for (channel, index) in [(1, Some(g.first)), (2, g.second)] {
            let Some(index) = index else {
                continue;
            };
            let op = g.operation(ops, index);
            let path = Value::Array(lane_rows(trace, g, channel == 2));
            let mut r = crate::live_stock::replay(part, &json!([op]), &path)?
                .ok_or("missing dual chuck stock")?;
            let base = passes.len();
            for mut pass in r["passes"].take().as_array_mut().unwrap().drain(..) {
                pass["channel"] = json!(channel);
                pass["removed_cells"] = json!(0);
                pass["removed_mm3"] = json!(0.);
                passes.push(pass);
            }
            for (i, event) in r["events"].as_array().unwrap().iter().enumerate() {
                let step = g.start + n(&event[0]) as usize;
                let id = base + n(&r["event_passes"][i]) as usize;
                streams.push((step, n(&r["event_fractions"][i]), id, event[1].clone()));
            }
            if stock.is_null() {
                let size = r["shape"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| n(v) as usize)
                    .product();
                removed = vec![false; size];
                volume = n(&r["xy_pitch_mm"]).powi(2) * n(&r["z_pitch_mm"]);
                stock = r;
            }
        }
        streams.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1)).then(a.2.cmp(&b.2)));
        for (step, fraction, id, ranges) in streams {
            let mut cells = vec![];
            for range in ranges.as_array().unwrap().chunks_exact(2) {
                for i in n(&range[0]) as usize..n(&range[1]) as usize {
                    if !removed[i] {
                        removed[i] = true;
                        cells.push(i);
                    }
                }
            }
            if cells.is_empty() {
                continue;
            }
            let p = &mut passes[id];
            let old = n(&p["removed_cells"]) as usize;
            if old == 0 {
                p["first_step"] = json!(step);
            }
            p["last_step"] = json!(step);
            let count = old + cells.len();
            p["removed_cells"] = json!(count);
            p["removed_mm3"] = json!(count as f64 * volume);
            events.push((step, crate::live_stock::runs(cells.into_iter())));
            fractions.push(fraction);
            pass_ids.push(id);
        }
    }
    if final_only {
        let nx = n(&stock["shape"][0]) as usize;
        let mut rows = vec![];
        for (j, row) in stock["initial_rows"].as_array().unwrap().iter().enumerate() {
            let remaining = row
                .as_array()
                .unwrap()
                .chunks_exact(2)
                .flat_map(|r| n(&r[0]) as usize..n(&r[1]) as usize)
                .filter(|&x| !removed[j * nx + x]);
            rows.push(crate::live_stock::runs(remaining));
        }
        stock["rows"] = json!(rows);
        for k in [
            "initial_rows",
            "event_fractions",
            "event_passes",
            "events",
            "passes",
        ] {
            stock.as_object_mut().unwrap().remove(k);
        }
        return Ok(stock);
    }
    let mut map = vec![0; passes.len()];
    let mut next = 0;
    for (i, p) in passes.iter().enumerate() {
        if n(&p["removed_cells"]) > 0. {
            map[i] = next;
            next += 1;
        }
    }
    passes.retain(|p| n(&p["removed_cells"]) > 0.);
    for id in &mut pass_ids {
        *id = map[*id];
    }
    stock["passes"] = Value::Array(passes);
    stock["events"] = json!(events);
    stock["event_fractions"] = json!(fractions);
    stock["event_passes"] = json!(pass_ids);
    Ok(stock)
}

// Split the checked schedule without letting an idle slide vanish. Both files
// use the combined program's line numbers and a single physical C command.
// Match both acknowledgments at park before granting the next spindle lease.
fn channel_programs(part: &Value, trace: &[Value], groups: &[Group], nc: &str, supplied: Option<&Value>) -> Result<Value> {
    let digest = crate::stl::sha256_hex(nc.as_bytes());
    let park = &part["machine"]["park"];
    let mut result = json!({"format":"open-jcam-channel-pair-v1"});
    let mut waits = [0.; 2];
    for (lane, key) in ["ch1", "ch2"].into_iter().enumerate() {
        let ch = lane + 1;
        let mut input = supplied.map(|pair| pair[key].as_str()
            .ok_or_else(|| format!("missing CH{ch} program"))).transpose()?.map(str::lines);
        let mut output = String::new();
        let mut emit = |row: Value, line: usize| -> Result<()> {
            let text = row.to_string();
            if let Some(rows) = &mut input {
                if rows.next() != Some(text.as_str()) {
                    return Err(format!("CH{ch} handshake or motion mismatch at line {line}"));
                }
            } else {
                output.push_str(&text);
                output.push('\n');
            }
            Ok(())
        };
        emit(json!({"format":"open-jcam-channel-v1","virtual":true,"channel":ch,"dual_sha256":digest}), 1)?;
        let mut elapsed = 0.;
        for (index, group) in groups.iter().enumerate() {
            let id = index + 1;
            let mode = if group.rotating { "spin" } else if group.second.is_some() { "index" } else { "single" };
            for (step, tick) in trace.iter().enumerate().take(group.end).skip(group.start) {
                let dt = n(&tick["motion_s"]);
                elapsed += dt;
                let active = lane == 0 || group.second.is_some();
                let motion = if lane == 0 { tick } else { &tick["peer"] };
                let pose = if active { &motion["q"] } else { park };
                let kind = if active { motion["kind"].as_str().unwrap_or("") } else { "idle" };
                let start = step == group.start;
                let end = step + 1 == group.end;
                if active && (dt < 0. || (elapsed - n(&motion["elapsed_motion_s"])).abs() > EPS
                    || (dt - n(&motion["motion_s"])).abs() > EPS || (q(motion)[4] - q(tick)[4]).abs() > EPS
                    || (group.rotating && q(motion)[4].abs() > EPS)
                    || ((start || end) && q(motion).iter().enumerate().any(|(i,x)| (x - n(&park[i])).abs() > 1e-6))) {
                    return Err(format!("CH{ch} interlock failure at group {id}, line {}", step + 2));
                }
                if matches!(kind, "wait" | "idle") { waits[lane] += dt; }
                let mut row = json!({"group":id,"step":step,"mode":mode,"elapsed_s":elapsed,"duration_s":dt,
                    "op":motion["op"],"tool":motion["tool"],"kind":kind,"q":pose,"rpm":motion["rpm"],
                    "source":motion["source"],"front":motion["front"],"shared_c_deg":tick["q"][4],"work_rpm":tick["work_rpm"]});
                if start || end {
                    let state = if start { "ready" } else { "parked" };
                    row["signal"] = json!(format!("{id}.CH{ch}.{state}"));
                    row["await"] = json!(format!("{id}.CH{}.{state}", 3-ch));
                }
                emit(row, step + 2)?;
            }
        }
        if input.as_mut().is_some_and(|rows| rows.next().is_some()) {
            return Err(format!("extra CH{ch} command after final barrier"));
        }
        if supplied.is_none() { result[key] = Value::String(output); }
    }
    result["interlocks"] = json!({"virtual":true,"barriers":2*groups.len(),"wait_s":waits,"ticks":trace.len()});
    Ok(result)
}

// JSON Lines describes atomic two-slide blocks. A machine-specific channel
// post must implement its own controller and PLC protocol.
fn program(
    part: &Value,
    trace: &[Value],
    schedule: &Value,
    provided: Option<&str>,
) -> Result<(String, Value)> {
    let mut lines=vec![json!({"format":"open-jcam-dual-v1","virtual":true,"machine":part["machine"],"tools":part["tools"],
        "setups":part["setups"],"operations":part["operations"],"schedule":schedule,"pairs":part["dual_channels"]}).to_string()];
    let mut map = vec![];
    for (i, r) in trace.iter().enumerate() {
        lines.push(r.to_string());
        map.push(json!({"first_line":i+2,"last_line":i+2,"op":r["op"],"source":r["source"],"peer_op":r["peer"]["op"],"peer_source":r["peer"]["source"]}));
    }
    if let Some(text) = provided {
        let mut input = text.lines();
        for (i, line) in lines.iter().enumerate() {
            if input.next() != Some(line.as_str()) {
                return Err(format!("雙通道程式與專案不符，第 {} 行", i + 1));
            }
        }
        if input.next().is_some() {
            return Err("雙通道程式含額外指令。".into());
        }
    }
    Ok((
        lines.join("\n") + "\n",
        json!({"verification":"virtual_dual_readback","source_map":map,"lines":lines.len()}),
    ))
}

pub(super) fn preview(part: &Value, nc: Option<&str>, input: &Value, grid: Option<[usize;2]>) -> Result<Value> {
    let mut out = crate::preview_cache::prepared("dual", Some(input), ||
        run(part, nc, Request::Preview))?;
    let groups: Vec<Group> = serde_json::from_value(out.as_object_mut().unwrap().remove("groups")
        .ok_or("missing channel groups")?).map_err(|e| e.to_string())?;
    let mut base = part.clone();
    base.as_object_mut().unwrap().remove("dual_channels");
    let plan = &out["plan"];
    let rows = plan["trace"].as_array().ok_or("missing channel trace")?;
    out["chuck_replay"] = crate::live_stock::preview(&base, true, grid, |p|
        stock(p, &plan["operations"], rows, &groups, false))?;
    Ok(out)
}

pub(super) fn run(part: &Value, nc: Option<&str>, request: Request) -> Result<Value> {
    super::validate_inputs(part)?;
    let mut base = part.clone();
    base.as_object_mut().unwrap().remove("dual_channels");
    let mut plan = super::plan(&base)?;
    let (_, motion) = super::read_motion(&base, &plan, None, true)?;
    plan["trace"] = motion;
    let (trace, groups, timing) = schedule(part, &plan)?;
    plan["schedule"] = timing;
    let mut result = json!({});
    if request != Request::Plan {
        let simulation = inspect(&base, &plan["operations"], &trace, &groups)?;
        if request != Request::Inspect && !(matches!(request, Request::Preview) && nc.is_none()) {
            if let Some(hit) = simulation["issues"].get(0) {
                return Err(format!("雙通道干涉，禁止輸出 {hit}"));
            }
        }
        result["simulation"] = simulation;
        if request == Request::Inspect {
            result["simulation"]["chuck_stock"] =
                stock(&base, &plan["operations"], &trace, &groups, true)?;
            result["simulation"]["schedule"] = plan["schedule"].clone();
        }
        if matches!(
            request,
            Request::Post | Request::Verify | Request::Replay | Request::Preview
        ) {
            let pair = nc.filter(|s| s.trim_start().starts_with('{') && s.contains("\"open-jcam-channel-pair-v1\""))
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .filter(|v| v["format"] == "open-jcam-channel-pair-v1");
            let (text, mut read) = program(part, &trace, &plan["schedule"], nc.filter(|_| pair.is_none()))?;
            if request == Request::Post {
                let channels = channel_programs(part, &trace, &groups, &text, None)?;
                let mut posted = json!({"post":"virtual_dual","extension":"dual.jsonl","verification":"virtual_dual_program"});
                posted["nc"] = Value::String(text);
                posted["readback"] = read;
                posted["channel_programs"] = channels;
                return Ok(posted);
            } else if let Some(pair) = pair {
                let check = channel_programs(part, &trace, &groups, &text, Some(&pair))?;
                read["interlocks"] = check["interlocks"].clone();
                read["verification"] = json!("virtual_channel_pair_readback");
            }
            result["readback"] = read;
            if request == Request::Preview {
                result["groups"] = json!(groups);
            } else if request == Request::Replay {
                result["chuck_replay"] =
                    crate::live_stock::preview(&base, false, None, |p| {
                        stock(p, &plan["operations"], &trace, &groups, false)
                    })?;
            }
        }
    }
    result["elapsed_motion_s"] = plan["schedule"]["elapsed_motion_s"].clone();
    plan["trace"] = Value::Array(trace);
    plan["verification"] = json!("dual_channel_schedule");
    result["plan"] = plan;
    Ok(result)
}
