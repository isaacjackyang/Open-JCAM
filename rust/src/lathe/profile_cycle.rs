//! Type I OD cycles. The planner works in tool-reference coordinates on the
//! compensated CAM envelope. The NC reader independently consumes diameter words
//! and P/Q blocks, and checks the expanded motion against this plan.
use super::*;

pub(in crate::lathe) struct ProfileCycle {
    pub start: P,
    pub points: Vec<P>,
    pub doc: f64,
    pub retract: f64,
    pub feed: f64,
    pub allowances: P,
    pub finish: Option<f64>,
}

pub(in crate::lathe) fn profile(part: &Part, tool: &Tool, op: &Value) -> R<ProfileCycle> {
    check_turn(tool, Side::Od)?;
    if tool.left
        || op["side"] == "id"
        || op["method"] != "rough"
        || op.get("z_from_mm").is_some()
        || op.get("z_to_mm").is_some()
        || part.od.is_empty()
        || part
            .od
            .iter()
            .any(|s| !matches!(s, Seg::Line { .. }) || s.start()[1] > s.end()[1])
    {
        return Err(
            "G71 needs a complete monotone linear OD profile, roughing and a right-hand tool"
                .into(),
        );
    }
    let doc = num(op, "doc_mm", 2.)?;
    let retract = num(op, "retract_mm", 0.5)?;
    let feed = num(op, "feed_mm_rev", 0.25)?;
    let clr = num(op, "clearance_mm", 1.)?;
    let allow = num(op, "allowance_mm", 0.2)?;
    let allowances = [
        num(op, "allowance_z_mm", 0.)? + allow,
        num(op, "allowance_x_mm", 0.)? + allow,
    ];
    let finish = if op["use_g70"] == true {
        Some(num(op, "finish_feed_mm_rev", 0.1)?)
    } else {
        None
    };
    if doc <= 0. || retract <= 0. || feed <= 0. || finish.is_some_and(|v| v <= 0.) || clr <= 0. {
        return Err("G71 needs positive feeds, depth, retract and clearance".into());
    }
    let r = tool.radius;
    let start = [part.front + r + clr + allowances[0], part.stock_r + r + clr];
    let end = part.od.last().unwrap().end();
    let extra = num(op, "overrun_mm", r + allowances[0] + 0.2)?;
    let z_stop = end[0] - extra + r;
    if z_stop - r <= part.chuck_z + clr
        || z_stop > end[0]
        || start[1] >= part.home[1]
        || start[0] >= part.home[0]
    {
        return Err(
            "G71 needs room for nose overrun before the jaws and a clear home position".into(),
        );
    }
    let mut profile = frame_chain(part, Side::Od, [0., 0.], start[1] + 1., extra)?;
    let first = profile[0].start();
    profile.insert(
        0,
        Seg::Line {
            a: [start[0], first[1]],
            b: first,
        },
    );
    let reach = shadow(&profile, tool.minor_deg, tool.major_deg);
    if !gaps(&reach, &profile, 1e-4).is_empty() {
        return Err("G71 tool cannot reach the full OD contour".into());
    }
    let env = envelope(&reach, r);
    let (segments, clipped) = env.follow(start[0], z_stop, first[1] + r, start[1]);
    if clipped || segments.is_empty() {
        return Err("G71 cannot follow the full compensated profile".into());
    }
    let mut points = vec![segments[0].start()];
    for segment in merged(&segments) {
        // Tangent intersections keep the nose outside fillets. G1 only.
        if let Seg::Arc { c, r, .. } = segment {
            for pair in segment.flatten(0.0004).windows(2) {
                let v = add(sub(pair[0], c), sub(pair[1], c));
                let d = dot(v, v);
                if d < 1e-16 {
                    return Err("G71 degenerate nose fillet".into());
                }
                points.push(add(c, mul(v, 2. * r * r / d)));
            }
        }
        points.push(segment.end());
        if points.len() > 4096 {
            return Err("G71 contour exceeds 4096 points".into());
        }
    }
    // Express P/Q vertices on the output grid so short coincident facets
    // cannot acquire an accidental reversal when written as decimal words.
    for p in &mut points {
        for (i, k) in [1000., 2000.].into_iter().enumerate() {
            p[i] = ((p[i] + tool.tip[i]) * k).round() / k - tool.tip[i];
        }
    }
    points[0][0] = start[0];
    points.dedup_by(|a, b| dist(*a, *b) < 1e-9);
    if points.len() < 2
        || points[0][1] + tool.tip[1] < 0.
        || points.last().unwrap()[1] + allowances[1] >= start[1]
        || points
            .windows(2)
            .any(|ab| ab[1][1] < ab[0][1] || ab[1][0] > ab[0][0])
        || points[1][0] + allowances[0] > start[0]
        || (allowances[0] > 0. && points[0][1] != points[1][1])
    {
        return Err("G71 needs a clear straight approach and monotone compensated contour".into());
    }
    Ok(ProfileCycle {
        start,
        points,
        doc,
        retract,
        feed,
        allowances,
        finish,
    })
}

pub(in crate::lathe) fn plan(part: &Part, tool: &Tool, op: &Value) -> R<Plan> {
    let cycle = profile(part, tool, op)?;
    let ProfileCycle {
        start,
        points,
        feed,
        allowances,
        doc,
        retract,
        finish,
    } = cycle;
    let mut path = Path::new(Frame(Side::Od), part.home, speed(op, part, 180.));
    path.approach(part.home, start[0], start[1]);
    let mut rough: Vec<_> = points.iter().map(|p| add(*p, allowances)).collect();
    rough[0][0] = start[0];
    let floor = rough[0][1];
    if (start[1] - floor) / doc > 4096. + 1e-10 {
        return Err("G71 exceeds 4096 passes".into());
    }
    for pass in 1..=4096 {
        let depth = start[1] - doc * pass as f64;
        let level = if depth <= floor + 1e-10 { floor } else { depth };
        // The first profile point strictly above the layer ends this pass.
        let i = rough.partition_point(|p| p[1] <= level + 1e-10);
        let a = rough[i - 1];
        let z = if let Some(&b) = rough.get(i) {
            a[0] - (a[0] - b[0]) * (level - a[1]) / (b[1] - a[1])
        } else {
            a[0]
        };
        path.rapid([start[0], level]);
        path.feed([z, level], feed);
        path.feed([(z + retract).min(start[0]), level + retract], feed);
        path.rapid([start[0], level + retract]);
        if level == floor {
            break;
        }
    }
    let mut follow = |profile: &[P], f: f64| {
        path.rapid(profile[0]);
        for &p in &profile[1..] {
            path.feed(p, f);
        }
        path.rapid(start);
    };
    follow(&rough, feed);
    if let Some(f) = finish {
        follow(&points, f);
    }
    path.leave(part.home, start[0]);
    Ok(Plan {
        moves: path.moves,
        warnings: vec![],
        unreachable: vec![],
    })
}
