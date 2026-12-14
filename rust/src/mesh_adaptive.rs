//! Adaptive roughing of a mesh's target heightfield (`mesh_adaptive`), native core only.
//!
//! Every clearing level of the heightfield (the step-down levels and the flat heights that mesh
//! roughing also stops at) is an open-stock pocket for the planar adaptive planner: the cells
//! whose target, plus the floor allowance, stands above the level are walls, the stock box holds
//! the material and a box around it closes the planning grid. Each step then cuts at most the
//! area of a straight cut at the stepover, with no more contact than that cut, and the planner's
//! replay checks the paths it returns. The levels are planned on all cores.
//!
//! A region with tool positions beside the stock is entered there, in open air; a closed one by
//! a 3° helix from the level above, or from higher up where the levels above left material over
//! the helix. Passes after the first start with a plunge into cleared stock, as in the planar
//! adaptive pocket; the report counts any that would pass material left on a level above.

use crate::adaptive::{self, Cleared, Cutter, Planned, Pocket};
use crate::meshcam::{self, Moves};
use crate::Result;
use serde_json::{json, Value};
use std::f64::consts::PI;

type P = [f64; 2];

/// Nodes of one level's planning grid.
const MAX_NODES: usize = 2_000_000;
/// Tool-centre regions on one level.
const MAX_REGIONS: usize = 1024;
/// Memory the levels planned at the same time may hold, at about 48 bytes a node.
const MEMORY: usize = 1_200_000_000;

fn number(v: &Value, what: &str) -> Result<f64> {
    v.as_f64().filter(|n| n.is_finite()).ok_or_else(|| format!("missing {what}"))
}

fn dist(a: P, b: P) -> f64 {
    (a[0] - b[0]).hypot(a[1] - b[1])
}

/// The walls of one level: the box around the stock first, then the cell edges between cells
/// whose target stands above the level and the others, merged along each grid line.
fn walls(g: &[Vec<f64>], c: f64, floor: f64, z: f64, lo: P, hi: P) -> Vec<(P, P)> {
    let (ny, nx) = (g.len(), g[0].len());
    let blocked = |i: usize, j: usize, di: bool, dj: bool| -> bool {
        // The cell at (i, j), or the one before it along X (di) or Y (dj); none past the grid.
        let (i, j) = (i as i64 - di as i64, j as i64 - dj as i64);
        i >= 0 && j >= 0 && (i as usize) < nx && (j as usize) < ny && g[j as usize][i as usize] + floor > z + 1e-9
    };
    let mut segs = vec![
        ([lo[0], lo[1]], [hi[0], lo[1]]),
        ([hi[0], lo[1]], [hi[0], hi[1]]),
        ([hi[0], hi[1]], [lo[0], hi[1]]),
        ([lo[0], hi[1]], [lo[0], lo[1]]),
    ];
    for j in 0..=ny {
        let mut start = None;
        for i in 0..=nx {
            let edge = i < nx && blocked(i, j, false, true) != blocked(i, j, false, false);
            match (edge, start) {
                (true, None) => start = Some(i),
                (false, Some(i0)) => {
                    segs.push(([i0 as f64 * c, j as f64 * c], [i as f64 * c, j as f64 * c]));
                    start = None;
                }
                _ => {}
            }
        }
    }
    for i in 0..=nx {
        let mut start = None;
        for j in 0..=ny {
            let edge = j < ny && blocked(i, j, true, false) != blocked(i, j, false, false);
            match (edge, start) {
                (true, None) => start = Some(j),
                (false, Some(j0)) => {
                    segs.push(([i as f64 * c, j0 as f64 * c], [i as f64 * c, j as f64 * c]));
                    start = None;
                }
                _ => {}
            }
        }
    }
    segs
}

/// Points of `turns` turns about `c` (recipe `circle`): radius, heights from z0 to z1, the turn
/// direction and the chord tolerance.
fn circle(c: P, radius: f64, z0: f64, z1: f64, turns: f64, sign: f64, tol: f64) -> Vec<[f64; 3]> {
    let angle = 2.0 * PI * turns;
    let n = ((angle / (PI / 8.0).min(2.0 * (1.0 - tol / radius).max(0.0).acos())).ceil() as usize).max(4);
    (0..=n)
        .map(|i| {
            let t = i as f64 / n as f64;
            [c[0] + radius * (sign * angle * t).cos(), c[1] + radius * (sign * angle * t).sin(), z0 + (z1 - z0) * t]
        })
        .collect()
}

/// Cutter locations and the replay report of adaptive roughing on a target heightfield with
/// cells of `cell` mm, its origin at the stock's lower-left corner and the stock top at Z0.
pub(crate) fn clear(p: &Value, g: &[Vec<f64>]) -> Result<(Vec<Value>, Value)> {
    let (ny, nx) = (g.len(), g.first().map_or(0, Vec::len));
    let c = number(&p["cell"], "cell")?;
    let dia = number(&p["dia"], "dia")?;
    let r = dia / 2.0;
    let step = number(&p["step"], "step")?;
    let down = number(&p["down"], "down")?;
    let side = number(&p["side"], "side")?;
    let floor = number(&p["floor"], "floor")?;
    let safe = number(&p["safe"], "safe")?;
    if !(step < dia) {
        return Err("adaptive roughing needs a stepover below the cutter diameter".into());
    }
    if !(nx > 0 && nx as f64 * c > dia && ny as f64 * c > dia) {
        return Err("incompatible grid or cutter size".into());
    }
    let depths = meshcam::levels(g, c, r, down, floor)?;
    let tol = 0.05f64.min(dia / 8.0);
    let (w, l) = (nx as f64 * c, ny as f64 * c);
    // Room for tool positions beside the stock that reach no material.
    let grow = 2.0 * r + side + 4.0 * tol + 0.002;
    let (lo, hi) = ([-grow, -grow], [w + grow, l + grow]);
    let cutter = Cutter { dia, step, tol, side, max_nodes: MAX_NODES, max_regions: MAX_REGIONS };
    let h0 = tol.min(step / 8.0);
    let nodes = (((w + 2.0 * grow) / h0 + 3.0) * ((l + 2.0 * grow) / h0 + 3.0)).min(MAX_NODES as f64);
    let threads = (MEMORY as f64 / (48.0 * nodes)).floor().max(1.0) as usize;
    let plans: Vec<Planned> = meshcam::par_map_threads(Some("mesh"), depths.len(), meshcam::worker_threads().min(threads), |k| {
        let z = -depths[k];
        let pocket = Pocket { segs: walls(g, c, floor, z, lo, hi), lo, hi, stock: Some(([0.0, 0.0], [w, l])), outer: 4 };
        adaptive::plan(&pocket, &cutter, None).map_err(|e| {
            let e = e.replace("raise tolerance_mm or radial_step_mm", "raise the stepover").replace("raise radial_step_mm or tolerance_mm", "raise the stepover");
            format!("level Z{z:.4}: {}", e.replace("radial_step_mm", "the stepover").replace("pocket", "stock"))
        })
    })?;

    let zs: Vec<f64> = depths.iter().map(|d| -d).collect();
    let cleared: Vec<&Cleared> = plans.iter().map(|p| p.cleared.as_ref().expect("open stock keeps the cleared grid")).collect();
    // The highest level whose slice still has material within `radius` of p, as the top of that
    // slice; the level above k when the levels above cleared it all.
    let top_at = |k: usize, p: P, radius: f64| -> f64 {
        for j in 0..k {
            if !cleared[j].disk_clear(p, radius) {
                return if j == 0 { 0.0 } else { zs[j - 1] };
            }
        }
        if k == 0 { 0.0 } else { zs[k - 1] }
    };
    let mut moves = Moves::new();
    let mut through = 0usize;
    for (k, plan) in plans.iter().enumerate() {
        let z = zs[k];
        let above = if k == 0 { 0.0 } else { zs[k - 1] };
        for reg in &plan.regions {
            let rh = dist(reg.start, reg.center);
            if rh > 0.0 {
                let top = top_at(k, reg.center, rh + r);
                let turns = ((top - z) / (2.0 * PI * rh * 3f64.to_radians().tan())).ceil().max(1.0);
                let pts = circle(reg.center, rh, top, z, turns, -1.0, 0.005);
                moves.put("rapid", [pts[0][0], pts[0][1], safe])?;
                for q in &pts {
                    moves.put("entry", *q)?;
                }
                for q in circle(reg.center, rh, z, z, 1.0, -1.0, 0.005) {
                    moves.put("cut", q)?;
                }
                moves.put("cut", [reg.start[0], reg.start[1], z])?;
            } else {
                // Open air beside the stock at this level.
                if top_at(k, reg.start, r) > above + 1e-9 {
                    through += 1;
                }
                moves.put("rapid", [reg.start[0], reg.start[1], safe])?;
                moves.put("entry", [reg.start[0], reg.start[1], z])?;
            }
            for (j, run) in reg.runs.iter().enumerate() {
                if j > 0 {
                    if top_at(k, run[0], r) > above + 1e-9 {
                        through += 1;
                    }
                    moves.put("rapid", [run[0][0], run[0][1], safe])?;
                    moves.put("entry", [run[0][0], run[0][1], z])?;
                }
                for q in run {
                    moves.put("cut", [q[0], q[1], z])?;
                }
                let last = run[run.len() - 1];
                moves.put("retract", [last[0], last[1], safe])?;
            }
        }
    }
    Ok((moves.list, report(&plans, &zs, step, r, through, cleared.first().map_or(0.0, |c| c.step()))))
}

/// The levels' replay reports in one: totals, the worst engagement, plunge, wall stock and
/// uncleared area of any level, and a line per level that has material.
fn report(plans: &[Planned], zs: &[f64], step: f64, r: f64, through: usize, grid: f64) -> Value {
    let f = |v: &Value, k: &str| v[k].as_f64().unwrap_or(0.0);
    let (mut regions, mut runs, mut points, mut length, mut skipped) = (0u64, 0u64, 0u64, 0.0, 0usize);
    let (mut angle, mut plunge, mut uncleared, mut unreachable) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
    let mut wall = f64::INFINITY;
    let mut warnings: Vec<Value> = Vec::new();
    let mut lines = Vec::new();
    for (plan, &z) in plans.iter().zip(zs) {
        let rep = &plan.report;
        let skip = rep["skipped_regions"].as_array().map_or(0, Vec::len);
        skipped += skip;
        for w in rep["warnings"].as_array().into_iter().flatten() {
            if !warnings.contains(w) {
                warnings.push(w.clone());
            }
        }
        if plan.regions.is_empty() {
            continue;
        }
        regions += rep["regions"].as_u64().unwrap_or(0);
        runs += rep["runs"].as_u64().unwrap_or(0);
        points += rep["points"].as_u64().unwrap_or(0);
        length += f(rep, "path_length_mm");
        angle = angle.max(f(rep, "max_engagement_deg"));
        plunge = plunge.max(f(rep, "max_plunge_area_mm2"));
        uncleared = uncleared.max(f(rep, "uncleared_area_mm2"));
        unreachable = unreachable.max(f(rep, "unreachable_area_mm2"));
        wall = wall.min(f(rep, "min_wall_stock_mm"));
        lines.push(json!({
            "z_mm": (z * 1e6).round() / 1e6,
            "regions": rep["regions"],
            "max_engagement_deg": rep["max_engagement_deg"],
            "removable_area_mm2": rep["removable_area_mm2"],
            "uncleared_area_mm2": rep["uncleared_area_mm2"],
            "unreachable_area_mm2": rep["unreachable_area_mm2"],
            "skipped_regions": skip,
        }));
    }
    let nominal = (1.0 - step / r).clamp(-1.0, 1.0).acos().to_degrees();
    json!({
        "levels": plans.len(),
        "planned_levels": lines.len(),
        "regions": regions,
        "runs": runs,
        "points": points,
        "path_length_mm": (length * 1000.0).round() / 1000.0,
        "grid_mm": grid,
        "radial_step_mm": step,
        "max_engagement_deg": angle,
        "straight_cut_engagement_deg": (nominal * 100.0).round() / 100.0,
        "max_plunge_area_mm2": plunge,
        "min_wall_stock_mm": if wall.is_finite() { json!(wall) } else { Value::Null },
        "max_uncleared_area_mm2": uncleared,
        "max_unreachable_area_mm2": unreachable,
        "skipped_regions": skipped,
        "entries_through_uncut_stock": through,
        "warnings": warnings,
        "level_reports": lines,
    })
}

/// Plans `mesh_adaptive` on inline facets: the first `cad_drive_count` drive the roughing when
/// given, the rest only bound it, as in mesh roughing.
pub fn plan_inline(job: &Value, spec: &Value) -> Result<Value> {
    let p = &job["parameters"];
    let mut s = crate::steep_shallow::inline_surface(&p["mesh"])?;
    if let Some(n) = p.get("cad_drive_count").and_then(Value::as_u64) {
        if n as usize > s.tris.len() {
            return Err("STEP drive facets exceed mesh".into());
        }
        s.drive = n as usize;
    }
    let grid = meshcam::heightfield(p, &s)?;
    drop(s);
    let (moves, report) = clear(p, &grid)?;
    Ok(json!({
        "method": job["method"], "machine": spec["machine"], "coordinates": spec["axes"],
        "verification": "virtual_feature_geometry", "target_grid": grid, "adaptive": report,
        "cut_direction": "climb", "moves": moves,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walls_follow_the_blocked_cells_and_merge_along_grid_lines() {
        // A 4 x 3 grid with a 2 x 1 block standing above Z-1.
        let g = vec![vec![-2.0; 4], vec![-2.0, -0.5, -0.5, -2.0], vec![-2.0; 4]];
        let segs = walls(&g, 1.0, 0.0, -1.0, [-3.0, -3.0], [7.0, 6.0]);
        assert_eq!(segs.len(), 8, "{segs:?}");
        assert!(segs.contains(&([1.0, 1.0], [3.0, 1.0])) && segs.contains(&([1.0, 2.0], [3.0, 2.0])));
        assert!(segs.contains(&([1.0, 1.0], [1.0, 2.0])) && segs.contains(&([3.0, 1.0], [3.0, 2.0])));
        // The floor allowance raises the block over a deeper level too.
        assert_eq!(walls(&g, 1.0, 0.0, -0.4, [-3.0, -3.0], [7.0, 6.0]).len(), 4);
        assert_eq!(walls(&g, 1.0, 0.2, -0.4, [-3.0, -3.0], [7.0, 6.0]).len(), 8);
    }

    #[test]
    fn the_helix_matches_the_recipe_circle() {
        let pts = circle([1.0, 2.0], 0.5, 0.0, -1.0, 2.0, -1.0, 0.005);
        assert_eq!(pts[0], [1.5, 2.0, 0.0]);
        let last = pts[pts.len() - 1];
        assert!((last[0] - 1.5).abs() < 1e-12 && (last[1] - 2.0).abs() < 1e-12 && last[2] == -1.0);
        // Clockwise seen from above: the first step goes to negative Y.
        assert!(pts[1][1] < 2.0);
    }
}
