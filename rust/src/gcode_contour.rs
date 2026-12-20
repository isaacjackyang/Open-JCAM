//! Plan a complete compensated G17 contour before appending samples.
//! The normal interpreter flattens arcs, resolves modal coordinates and
//! validates the nominal feed moves. Offset those chords, trim inside
//! intersections, and roll the cutter around outside corners.
use super::*;

fn normal(a: Q, b: Q) -> Option<[f64; 2]> {
    let (x, y) = (b[0] - a[0], b[1] - a[1]);
    let len = x.hypot(y);
    (len > 1e-8).then(|| [-y / len, x / len])
}
fn shift(mut p: Q, n: [f64; 2], d: f64) -> Q {
    p[0] += n[0] * d;
    p[1] += n[1] * d;
    p
}

impl Run<'_> {
    pub(super) fn contour(&mut self, blocks: &[Block]) -> Result<usize> {
        let first = &blocks[0];
        let line = first.line;
        let stop = blocks
            .iter()
            .position(|b| b.has_code('G', 400))
            .ok_or_else(|| format!("line {line}: G41/G42 needs an explicit G40 exit"))?;
        if stop == 0
            || self.plane != Plane::XY
            || self.tcp
            || self.frame.is_some()
            || self.cycle.is_some()
            || self.feed_mode == FeedMode::InverseTime
        {
            return Err(format!("line {line}: expected a G17 feed contour outside TCP, frames and cycles"));
        }
        let tool = self.current_tool(line)?;
        let offset = match first.value('D') {
            None => tool,
            Some(d) if d > 0. && d.fract() == 0. => self.resolve_slot(line, d as i64)?,
            _ => return Err(format!("line {line}: D must name a tool-table slot")),
        };
        let radius = num(&self.part["tools"][offset]["diameter_mm"]) * 0.5;
        if radius <= 0. {
            return Err(format!("line {line}: missing cutter diameter"));
        }
        let d = if first.has_code('G', 410) { radius } else { -radius };
        let mut nominal = Run::new(self.part, &Value::Null)?;
        nominal.tool = Some(tool);
        nominal.setup = self.setup;
        nominal.local = self.local;
        nominal.units = self.units;
        nominal.absolute = self.absolute;
        nominal.arc_absolute = self.arc_absolute;
        nominal.feed_mode = self.feed_mode;
        nominal.motion = self.motion;
        nominal.feed = self.feed;
        nominal.rpm = self.rpm;
        nominal.spindle = self.spindle;
        nominal.q = self.q;
        nominal.contour_radius = radius;
        nominal.dialect.clone_from(&self.dialect);
        let mut points = vec![self.program_of(self.q)];
        let mut src = Vec::new();
        let mut norms = Vec::new();
        for (i, b) in blocks[..stop].iter().enumerate() {
            let modes = b.codes('G');
            if b.words.iter().any(|w| !"NGXYZIJRFD".contains(w.letter))
                || b.tool_name.is_some()
                || !b.keywords.is_empty()
                || b.words.iter().filter(|w| w.letter == 'D').count() > usize::from(i == 0)
                || modes.iter().filter(|&&g| g == 410 || g == 420).count() != usize::from(i == 0)
                || modes.iter().any(|g| !matches!(g, 10 | 20 | 30 | 170 | 410 | 420 | 900 | 910))
            {
                return Err(format!("line {}: unsupported word inside cutter compensation", b.line));
            }
            let mut plain = b.clone();
            plain
                .words
                .retain(|w| w.letter != 'D' && !(w.letter == 'G' && [41., 42.].contains(&w.value)));
            let start = nominal.rows.len();
            nominal.arc_center = None;
            nominal.block(&plain)?;
            for row in &nominal.rows[start..] {
                if row["kind"] == "begin" {
                    continue;
                }
                let q: Q = std::array::from_fn(|k| num(&row["q"][k]));
                let p = nominal.program_of(q);
                let a = *points.last().unwrap();
                if row["kind"] == "rapid" || (a[2] - p[2]).abs() > 1e-6 {
                    return Err(format!("line {}: radius compensation requires planar feed moves", b.line));
                }
                let n = normal(a, p).ok_or_else(|| format!("line {}: zero length XY compensation move", b.line))?;
                if norms.is_empty() && (dist3(&a, &p) + 1e-7 < radius || nominal.motion != Some(Motion::Linear)) {
                    return Err(format!("line {}: linear entry must be at least a cutter radius long", b.line));
                }
                src.push((b, nominal.feed, row["arc_tolerance_mm"].as_f64()));
                if let Some([x, y]) = nominal.arc_center {
                    // Exact radial offsets at both ends avoid a half-chord
                    // tangent error at arc/line transitions.
                    let sign = if nominal.motion == Some(Motion::Cw) { 1. } else { -1. };
                    let radial = |point: Q| -> Result<[f64; 2]> {
                        let (dx, dy) = (point[0] - x, point[1] - y);
                        let r = dx.hypot(dy);
                        if r < 1e-8 || r + sign * d <= 1e-8 {
                            return Err(format!("line {}: cutter radius collapses the programmed arc", b.line));
                        }
                        Ok([sign * dx / r, sign * dy / r])
                    };
                    norms.push((radial(a)?, radial(p)?, n, true));
                } else {
                    norms.push((n, n, n, false));
                }
                points.push(p);
            }
        }
        if norms.is_empty() {
            return Err(format!("line {line}: empty cutter compensation contour"));
        }
        self.absolute = nominal.absolute;
        self.motion = nominal.motion;
        self.blocks += stop;
        for (message, source, count) in nominal.warnings {
            self.warn_count(source, message, count);
        }
        let mut prev = self.program_of(self.q);
        for (j, &(_, n, chord, arc)) in norms.iter().enumerate() {
            let (b, feed, sagitta) = src[j];
            self.feed = feed;
            let p = points[j + 1];
            let next = norms.get(j + 1).map_or(n, |v| v.0);
            let dot = (n[0] * next[0] + n[1] * next[1]).clamp(-1., 1.);
            let cross = n[0] * next[1] - n[1] * next[0];
            if dot < -0.999999 {
                return Err(format!("line {}: reversed cutter compensation path", b.line));
            }
            if cross * d > 1e-6 && (arc || norms.get(j + 1).is_some_and(|v| v.3)) {
                return Err(format!(
                    "line {}: an inside compensated arc must meet its neighbour tangentially",
                    b.line
                ));
            }
            let outside = cross * d < -1e-10;
            let end = if outside {
                shift(p, n, d)
            } else {
                shift(p, [n[0] + next[0], n[1] + next[1]], d / (1. + dot))
            };
            if (end[0] - prev[0]) * chord[1] - (end[1] - prev[1]) * chord[0] < -1e-7 {
                return Err(format!("line {}: cutter radius exceeds the available inside corner", b.line));
            }
            // Collision queries must include the arc between the samples,
            // for both the programmed arcs and the added corner rolls.
            self.linear_segment(b, end, false, sagitta)?;
            prev = end;
            if outside {
                let a = n[1].atan2(n[0]);
                let angle = cross.atan2(dot);
                let step = 2. * (1. - (ARC_TOLERANCE_MM / radius).min(1.)).acos();
                let count = (angle.abs() / step).ceil().max(1.) as usize;
                if count > ROW_LIMIT {
                    return Err(format!("line {}: excessive compensation arc", b.line));
                }
                let pad = radius * (1. - (angle / (2. * count as f64)).cos());
                for k in 1..=count {
                    let theta = a + angle * (k as f64 / count as f64);
                    prev = shift(p, [theta.cos(), theta.sin()], d);
                    self.linear_segment(b, prev, false, Some(pad))?;
                }
            }
        }
        let exit = &blocks[stop];
        self.feed = nominal.feed;
        let modes = exit.codes('G');
        if exit.words.iter().any(|w| !"NGXYF".contains(w.letter))
            || !exit.keywords.is_empty()
            || exit.tool_name.is_some()
            || modes.iter().any(|g| !matches!(g, 10 | 400 | 900))
        {
            return Err(format!("line {}: use G40 alone or with an absolute G1 XY exit", exit.line));
        }
        if exit.has('X') || exit.has('Y') {
            // Validate the modes block() will use for this move, including G90 after a G91 contour.
            let absolute = self.absolute || modes.contains(&900);
            let linear = self.motion == Some(Motion::Linear) || modes.contains(&10);
            if !absolute || !linear || exit.words.iter().any(|w| w.incremental == Some(true)) {
                return Err(format!("line {}: expected absolute G1 exit", exit.line));
            }
            let mut cancel = exit.clone();
            for (i, letter) in ['X', 'Y'].into_iter().enumerate() {
                if !exit.has(letter) {
                    cancel.words.push(Word {
                        letter,
                        value: points.last().unwrap()[i] / self.units,
                        point: true,
                        incremental: None,
                    });
                }
            }
            self.block(&cancel)?;
        } else {
            self.block(exit)?;
            self.warn(exit.line, "G40 without an XY lead-out holds the compensated tool position".into());
        }
        Ok(stop + 1)
    }
}
