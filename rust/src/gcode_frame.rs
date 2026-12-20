//! Indexed frames for the virtual A/C table. Index at fixed machine XYZ.
//! No controller-specific retract, calibration or implicit offsets.
use super::*;

pub(super) struct Frame {
    origin: [f64; 3],
    axes: [[f64; 3]; 3],
    indexed: bool,
}
fn rotate(mut p: [f64; 3], axis: usize, deg: f64) -> [f64; 3] {
    let (s, c) = deg.to_radians().sin_cos();
    let (u, v) = ((axis + 1) % 3, (axis + 2) % 3);
    (p[u], p[v]) = (p[u] * c - p[v] * s, p[u] * s + p[v] * c);
    p
}
impl Frame {
    fn new(origin: [f64; 3], angles: [f64; 3], order: [usize; 3]) -> Self {
        let axes = std::array::from_fn(|k| {
            let mut p = [0.; 3];
            p[k] = 1.;
            for j in (0..3).rev() {
                p = rotate(p, order[j], angles[j]);
            }
            p
        });
        Self {
            origin,
            axes,
            indexed: false,
        }
    }
    pub(super) fn apply(&self, p: Q) -> Q {
        std::array::from_fn(|i| {
            if i < 3 {
                self.origin[i] + (0..3).map(|j| p[j] * self.axes[j][i]).sum::<f64>()
            } else {
                p[i]
            }
        })
    }
    pub(super) fn inverse(&self, p: Q) -> Q {
        std::array::from_fn(|i| {
            if i < 3 {
                (0..3).map(|j| (p[j] - self.origin[j]) * self.axes[i][j]).sum::<f64>()
            } else {
                p[i]
            }
        })
    }
}
impl Run<'_> {
    fn index_frame(&mut self, b: &Block) -> Result<()> {
        let line = b.line;
        let Some(f) = self.frame.as_mut() else {
            return Err(format!("line {line}: G53.1 requires G68.2"));
        };
        let [x, y, z] = f.axes[2];
        let mut q = self.q;
        q[3] = x.hypot(y).atan2(z).to_degrees();
        if x.hypot(y) > 1e-10 {
            let c = x.atan2(y).to_degrees();
            q[4] = c + ((q[4] - c) / 360.).round() * 360.;
        }
        f.indexed = true;
        let t = self.rapid_time(self.q, q);
        self.sample(line, q, self.program_of(q), true, 0., t, None)?;
        self.warn(
            line,
            "virtual A/C indexing holds machine XYZ fixed; no OEM retract or swivel compensation".into(),
        );
        Ok(())
    }
    pub(super) fn frame_block(&mut self, b: &Block) -> Result<bool> {
        let line = b.line;
        let err = |s: &str| format!("line {line}: {s}");
        let swivel = b.swivel.as_deref();
        if self.frame.as_ref().is_some_and(|f| !f.indexed) && !b.has_code('G', 531) {
            return Err(err("expected G53.1 immediately after G68.2"));
        }
        if b.has_code('G', 690) || swivel.is_some_and(|s| s.trim().is_empty()) {
            if b.words.iter().any(|w| !"NG".contains(w.letter)) || b.codes('G').len() + b.keywords.len() != 1 {
                return Err(err("cancel a frame on a separate line"));
            }
            self.frame = None;
            return Ok(true);
        }
        if b.has_code('G', 531) {
            if b.words.iter().any(|w| !"NG".contains(w.letter)) || b.codes('G').len() != 1 || !b.keywords.is_empty() {
                return Err(err("G53.1 must be a separate block"));
            }
            if self.frame.as_ref().is_some_and(|f| f.indexed) {
                return Err(err("frame already indexed"));
            }
            self.index_frame(b)?;
            return Ok(true);
        }
        if b.has_code('G', 682) || swivel.is_some() {
            if self.frame.is_some() || self.tcp || self.cycle.is_some() || self.model != "xyzac" || !self.absolute {
                return Err(err(
                    "indexing requires an absolute XYZAC setup with TCP, cycles and previous frames cancelled",
                ));
            }
            let frame = if let Some(args) = swivel {
                let a: Vec<_> = args.split(',').map(str::trim).collect();
                if a.len() != 14 || a[1] != "\"OPEN_JCAM\"" || b.keywords.len() != 1 || b.words.iter().any(|w| w.letter != 'N') {
                    return Err(err("CYCLE800 requires the virtual OPEN_JCAM swivel data set with 14 fields"));
                }
                let mut values = [0.; 14];
                for (i, s) in a.iter().enumerate() {
                    if i != 1 {
                        values[i] = s
                            .parse::<f64>()
                            .ok()
                            .filter(|v| v.is_finite())
                            .ok_or_else(|| err("invalid numeric CYCLE800 field"))?;
                    }
                }
                if values[0] != 0. || values[2] != 0. || values[3] != 57. || values[10..13] != [0.; 3] || values[13] != 1. {
                    return Err(err("unsupported CYCLE800 mode, retract, offset or direction"));
                }
                Frame::new(
                    [values[4] * self.units, values[5] * self.units, values[6] * self.units],
                    [values[7], values[8], values[9]],
                    [0, 1, 2],
                )
            } else {
                if b.words
                    .iter()
                    .any(|w| !"NGPXYZIJK".contains(w.letter) || !w.value.is_finite() || w.incremental.is_some())
                    || !b.keywords.is_empty()
                    || b.codes('G').len() != 1
                    || b.value('P').unwrap_or(0.) != 0.
                {
                    return Err(err("G68.2 supports only a separate P0 Euler frame"));
                }
                Frame::new(
                    ['X', 'Y', 'Z'].map(|c| b.value(c).unwrap_or(0.) * self.units),
                    ['I', 'J', 'K'].map(|c| b.value(c).unwrap_or(0.)),
                    [2, 0, 2],
                )
            };
            self.frame = Some(frame);
            if swivel.is_some() {
                self.index_frame(b)?;
            }
            return Ok(true);
        }
        if self.frame.is_some() {
            if b.words.iter().any(|w| "ABC".contains(w.letter))
                || b.codes('G').iter().any(|g| {
                    !matches!(
                        g,
                        0 | 10 | 20 | 30 | 40 | 170 | 180 | 190 | 900 | 910 | 901 | 911 | 940 | 950 | 400 | 410 | 420
                    )
                })
                || !b.keywords.is_empty()
                || b.codes('M').iter().any(|m| !matches!(m, 30 | 40 | 50 | 70 | 80 | 90))
            {
                return Err(err("cancel the indexed frame before this operation"));
            }
        }
        Ok(false)
    }
}
