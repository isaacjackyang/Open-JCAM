//! Bounded virtual FANUC System A readback. Material removal, contact checks and
//! comparison with the CAM path consume the expanded moves, never the words alone.
use super::super::{
    geom::*,
    tools::{Kind, Side, Tool},
};
use super::{strip, words, Move, MoveKind, Section, Speed, R};
use std::collections::HashMap;

type Block = Vec<(char, f64, String)>;
const LIMIT: usize = 50_000;

#[derive(Default)]
pub(super) struct Cycles {
    profiles: HashMap<(u32, u32), Vec<(usize, Block)>>,
    count: usize,
}

fn validate(w: &Block, allowed: &str) -> R<()> {
    for (i, (key, v, _)) in w.iter().enumerate() {
        if !allowed.contains(*key)
            || !v.is_finite()
            || v.abs() > 1e6
            || w[..i].iter().any(|x| x.0 == *key)
        {
            return Err(format!("unexpected, repeated or invalid {key}"));
        }
    }
    Ok(())
}
fn get(w: &Block, ch: char) -> Option<f64> {
    w.iter().find(|x| x.0 == ch).map(|x| x.1)
}
fn required(w: &Block, ch: char) -> R<f64> {
    get(w, ch).ok_or_else(|| format!("missing {ch}"))
}
fn integer(w: &Block, ch: char) -> R<u32> {
    let x = required(w, ch)?;
    if x.fract() != 0. || x < 0. {
        return Err(format!("invalid {ch}"));
    }
    Ok(x as u32)
}
fn next(lines: &[&str], mut start: usize) -> R<(usize, Block)> {
    while let Some(raw) = lines.get(start) {
        start += 1;
        let block = words(&strip(raw)?)?;
        if !block.is_empty() {
            return Ok((start, block));
        }
    }
    Err("incomplete canned cycle".into())
}
fn feed(f: Option<f64>) -> R<f64> {
    f.filter(|v| v.is_finite() && *v > 0.)
        .ok_or("a positive F is required".into())
}

struct Path<'a> {
    section: &'a mut Section,
    tool: &'a Tool,
    speed: Speed,
    at: P,
    remaining: usize,
}
impl Path<'_> {
    fn go(&mut self, line: usize, point: P, kind: MoveKind, feed: f64) -> R<()> {
        if dist(self.at, point) < 1e-9 {
            return Ok(());
        }
        if self.remaining == 0 {
            return Err("cycle expansion exceeds 50000 moves".into());
        }
        self.remaining -= 1;
        let seg = Seg::Line {
            a: sub(self.at, self.tool.tip),
            b: sub(point, self.tool.tip),
        };
        self.section.moves.push(Move {
            kind,
            seg,
            feed,
            speed: self.speed,
        });
        self.section.lines.push(line);
        self.at = point;
        Ok(())
    }
    fn rapid(&mut self, line: usize, p: P) -> R<()> {
        self.go(line, p, MoveKind::Rapid, 0.)
    }
}

impl Cycles {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn expand(
        &mut self,
        code: u32,
        first: &Block,
        line: usize,
        lines: &[&str],
        start: P,
        tool: &Tool,
        speed: Speed,
        modal_feed: Option<f64>,
        section: &mut Section,
    ) -> R<usize> {
        if self.count >= LIMIT {
            return Err("cycle expansion limit exceeded".into());
        }
        let mut path = Path {
            section,
            tool,
            speed,
            at: start,
            remaining: LIMIT - self.count,
        };
        let last = match code {
            76 => {
                let (k, w) = next(lines, line)?;
                validate(first, "NGPQR")?;
                validate(&w, "NGXZRPQF")?;
                if integer(&w, 'G')? != 76 {
                    return Err("expected a second G76 block".into());
                }
                thread(&mut path, first, &w, k, start)?;
                k
            }
            71 | 70 => {
                if tool.kind != Kind::Turn || tool.side != Side::Od {
                    return Err("requires an OD turning tool".into());
                }
                let (k, w) = if code == 71 {
                    validate(first, "NGUR")?;
                    let (k, w) = next(lines, line)?;
                    validate(&w, "NGPQUWF")?;
                    if integer(&w, 'G')? != 71 {
                        return Err("expected a second G71 block".into());
                    }
                    (k, w)
                } else {
                    validate(first, "NGPQF")?;
                    (line, first.clone())
                };
                let key = (integer(&w, 'P')?, integer(&w, 'Q')?);
                if key.0 == 0 || key.1 <= key.0 {
                    return Err("requires ascending N labels P and Q".into());
                }
                let mut last = k;
                if code == 71 || !self.profiles.contains_key(&key) {
                    if self.profiles.contains_key(&key) {
                        return Err("duplicate P/Q contour".into());
                    }
                    let mut blocks = vec![];
                    let mut prev = 0;
                    loop {
                        let (i, row) = next(lines, last)?;
                        validate(&row, "NGXZF")?;
                        if blocks.is_empty() && integer(&row, 'N')? != key.0 {
                            return Err("P must name the next profile block".into());
                        }
                        if get(&row, 'N').is_some() {
                            let label = integer(&row, 'N')?;
                            if label <= prev || label > key.1 {
                                return Err(format!(
                                    "out-of-order N label in P/Q contour at line {i}"
                                ));
                            }
                            prev = label;
                        }
                        let done = prev == key.1;
                        blocks.push((i, row));
                        last = i;
                        if done {
                            break;
                        }
                        if blocks.len() >= 4096 {
                            return Err("missing Q or contour exceeds 4096 blocks".into());
                        }
                    }
                    self.profiles.insert(key, blocks);
                }
                let profile = &self.profiles[&key];
                let mut points = vec![];
                let mut f = get(&w, 'F').or(modal_feed);
                let (mut pos, mut motion) = (start, None);
                for (i, (n, row)) in profile.iter().enumerate() {
                    if get(row, 'G').is_some() {
                        motion = Some(integer(row, 'G')?);
                    }
                    if code == 70 {
                        f = get(row, 'F').or(f);
                    }
                    let x = get(row, 'X');
                    let z = get(row, 'Z');
                    if (x.is_none() && z.is_none())
                        || (i == 0
                            && (x.is_none() || z.is_some() || !matches!(motion, Some(0 | 1))))
                        || (i > 0 && motion != Some(1))
                    {
                        return Err(format!(
                            "N{} needs an X-only G0/G1 approach followed by G1 profile moves",
                            key.0
                        ));
                    }
                    let p = [z.unwrap_or(pos[0]), x.map(|v| v * 0.5).unwrap_or(pos[1])];
                    if p[1] < 0. || p[1] >= start[1] || p[0] > pos[0] || (i > 0 && p[1] < pos[1]) {
                        return Err(format!(
                            "unsupported OD profile or insufficient approach clearance at line {n}"
                        ));
                    }
                    points.push((*n, p, motion == Some(0), f));
                    pos = p;
                }
                if pos[0] >= start[0] {
                    return Err("profile must advance toward -Z".into());
                }
                if code == 71 {
                    let (step, retract) = (required(first, 'U')?, required(first, 'R')?);
                    let (ax, az) = (get(&w, 'U').unwrap_or(0.) * 0.5, get(&w, 'W').unwrap_or(0.));
                    let f = feed(f)?;
                    let min = points[0].1[1] + ax;
                    if step <= 0.
                        || retract <= 0.
                        || ax < 0.
                        || az < 0.
                        || pos[1] + ax >= start[1]
                        || pos[0] + az >= start[0]
                    {
                        return Err(
                            "check cut depth U, retract R, allowances and start position".into(),
                        );
                    }
                    // Clip the shifted contour to the approach plane. The first
                    // edge that exceeds a pass radius terminates that cut.
                    let mut rough = vec![[start[0], min]];
                    for pair in points.windows(2) {
                        let (a, b) = (pair[0].1, pair[1].1);
                        if b[0] + az > start[0] {
                            return Err("Z allowance extends past cycle start".into());
                        }
                        if a[0] + az > start[0] && a[1] != b[1] {
                            return Err("Z allowance needs a straight lead-in".into());
                        }
                        rough.push([b[0] + az, b[1] + ax]);
                    }
                    // Avoid a duplicate cut when a decimal step divides the
                    // depth exactly but the quotient is a few ulps too high.
                    let passes = (((start[1] - min) / step) - 1e-10).ceil().max(1.);
                    if passes > 4096. {
                        return Err("G71 exceeds 4096 passes".into());
                    }
                    for pass in 1..=passes as usize {
                        let r = if pass == passes as usize {
                            min
                        } else {
                            start[1] - step * pass as f64
                        };
                        let mut stop = rough.last().unwrap()[0];
                        for pair in rough.windows(2) {
                            let (a, b) = (pair[0], pair[1]);
                            if b[1] > r + 1e-10 {
                                stop = a[0] + (b[0] - a[0]) * (r - a[1]) / (b[1] - a[1]);
                                break;
                            }
                        }
                        path.rapid(k, [start[0], r])?;
                        path.go(k, [stop, r], MoveKind::Feed, f)?;
                        path.go(
                            k,
                            [(stop + retract).min(start[0]), r + retract],
                            MoveKind::Feed,
                            f,
                        )?;
                        path.rapid(k, [start[0], r + retract])?;
                    }
                    path.rapid(k, rough[0])?;
                    for p in rough.into_iter().skip(1) {
                        path.go(k, p, MoveKind::Feed, f)?;
                    }
                } else {
                    for (n, p, rapid, f) in points {
                        if rapid {
                            path.rapid(n, p)?;
                        } else {
                            path.go(n, p, MoveKind::Feed, feed(f)?)?;
                        }
                    }
                }
                path.rapid(k, start)?;
                last
            }
            _ => unreachable!(),
        };
        self.count = LIMIT - path.remaining;
        Ok(last)
    }
}

// Straight, single-start OD thread. P and Q depths in micrometres.
// No taper or chamfer. A nonzero included angle uses one-flank infeed.
fn thread(path: &mut Path, first: &Block, second: &Block, line: usize, start: P) -> R<()> {
    if path.tool.kind != Kind::Thread
        || path.tool.side != Side::Od
        || !matches!(path.speed, Speed::Rpm(_))
    {
        return Err("G76 requires an OD thread insert and G97".into());
    }
    let packed = integer(first, 'P')?;
    let (finish, chamfer, angle) = (packed / 10000, (packed / 100) % 100, packed % 100);
    let min = integer(first, 'Q')? as f64 / 1000.;
    let finish_stock = get(first, 'R').unwrap_or(0.);
    let root = required(second, 'X')? / 2.;
    let end = required(second, 'Z')?;
    let height = integer(second, 'P')? as f64 / 1000.;
    let step = integer(second, 'Q')? as f64 / 1000.;
    let lead = feed(get(second, 'F'))?;
    if finish > 99
        || chamfer != 0
        || get(second, 'R').unwrap_or(0.) != 0.
        || (angle != 0 && (angle as f64 - path.tool.thread_angle).abs() > 1e-6)
    {
        return Err("unsupported G76 finish count, chamfer, taper or insert angle".into());
    }
    if root <= 0.
        || end >= start[0]
        || root + height >= start[1]
        || min <= 0.
        || step <= 0.
        || finish_stock < 0.
        || finish_stock >= height
        || (finish == 0 && finish_stock > 0.)
    {
        return Err("invalid G76 lengths, depths or cycle approach".into());
    }
    let mut d = 0.;
    let mut depths = vec![];
    let limit = height - finish_stock;
    while d < limit - 1e-10 {
        if depths.len() >= 4096 {
            return Err("G76 exceeds 4096 passes".into());
        }
        let cut = (step * ((depths.len() + 1) as f64).sqrt()).max(d + min);
        d = cut.min(limit);
        depths.push(d);
    }
    depths.extend(std::iter::repeat_n(height, finish as usize));
    if ((start[0] - end) / lead + 2.) * depths.len() as f64 > 500_000. {
        return Err("G76 exceeds section budget".into());
    }
    for d in depths {
        let shift = (height - d) * (angle as f64 * 0.5).to_radians().tan();
        let r = root + height - d;
        path.rapid(line, [start[0] + shift, start[1]])?;
        path.rapid(line, [start[0] + shift, r])?;
        path.go(line, [end + shift, r], MoveKind::Thread, lead)?;
        path.rapid(line, [end + shift, start[1]])?;
        path.rapid(line, [start[0] + shift, start[1]])?;
    }
    path.rapid(line, start)
}
