use crate::{methods, Result};
use serde_json::{json, Value};
pub fn simulate(job: &Value) -> Result<Value> {
    simulate_plan(job, &methods::plan(job)?)
}
pub fn simulate_plan(job: &Value, plan: &Value) -> Result<Value> {
    if !matches!(
        job["method"].as_str(),
        Some("mesh_rough" | "mesh_adaptive" | "zrough" | "rest_rough" | "semi" | "rest_flat")
    ) {
        return Err("height-grid stock simulation requires a height-grid operation".into());
    }
    let p = &job["parameters"];
    let cell = p["cell"].as_f64().unwrap();
    let origin: [f64; 3] = std::array::from_fn(|i| p["grid_origin_mm"][i].as_f64().unwrap_or(0.));
    let top = plan.get("target_grid").unwrap_or(&p["top"]);
    let ny = top.as_array().unwrap().len();
    let nx = top[0].as_array().unwrap().len();
    let prev: Vec<Vec<f64>> = if let Some(g) = p.get("stock_grid") {
        serde_json::from_value(g.clone()).unwrap()
    } else {
        vec![vec![0.; nx]; ny]
    };
    let r = p["dia"].as_f64().unwrap() / 2.;
    let corner = p["corner_radius_mm"].as_f64().unwrap_or(0.);
    let relief = |distance: f64| {
        let q = (distance - (r - corner)).max(0.);
        corner - (corner * corner - q * q).max(0.).sqrt()
    };
    let div = ((2. * cell / r).ceil() as usize).clamp(4, 10);
    let dx = cell / div as f64;
    let (nw, nh) = (nx * div, ny * div);
    let mut stock: Vec<_> = (0..nh * nw)
        .map(|idx| prev[idx / nw / div][idx % nw / div])
        .collect();
    let mut bound = stock.clone();
    let inner = r - 0.5_f64.sqrt() * dx;
    let mut visits = 0;
    for pair in plan["moves"].as_array().unwrap().windows(2) {
        if !matches!(pair[1]["kind"].as_str(), Some("cut" | "entry")) {
            continue;
        }
        let [x, y, z] = std::array::from_fn(|i| pair[0]["xyz"][i].as_f64().unwrap() - origin[i]);
        let [u, v, w] = std::array::from_fn(|i| pair[1]["xyz"][i].as_f64().unwrap() - origin[i]);
        let (du, dv) = (u - x, v - y);
        let length2 = du * du + dv * dv;
        let l = ((x.min(u) - r) / dx).floor() as usize;
        let h = (((x.max(u) + r) / dx).ceil() as usize).min(nw);
        let b = ((y.min(v) - r) / dx).floor() as usize;
        let t = (((y.max(v) + r) / dx).ceil() as usize).min(nh);
        visits += h.saturating_sub(l) * t.saturating_sub(b);
        if visits > 6000000 {
            return Err("stock simulation workload exceeds budget".into());
        }
        for j in b..t {
            for i in l..h {
                let (cx, cy) = ((i as f64 + 0.5) * dx - x, (j as f64 + 0.5) * dx - y);
                let f = if length2 == 0. {
                    1.
                } else {
                    ((cx * du + cy * dv) / length2).clamp(0., 1.)
                };
                let d = (cx - f * du).hypot(cy - f * dv);
                let cut = z + (w - z) * f;
                let idx = j * nw + i;
                if d <= r {
                    stock[idx] = stock[idx].min(cut + relief(d));
                }
                if d <= inner {
                    bound[idx] = bound[idx].min(cut + relief(d + (r - inner)));
                }
            }
        }
    }
    let mut certified = vec![vec![f64::NEG_INFINITY; nx]; ny];
    for j in 0..nh {
        for i in 0..nw {
            let x = &mut certified[j / div][i / div];
            *x = x.max(bound[j * nw + i]);
        }
    }
    let before = prev.iter().flatten().sum::<f64>() * cell * cell;
    Ok(
        json!({"stock_grid":certified,"removed_mm3":(before-stock.iter().sum::<f64>()*dx*dx).max(0.),"dimensions":[nw,nh],"cell_mm":dx,"stock_z_mm":stock,"verification":"sampled_volume_conservative_cell_tops"}),
    )
}
