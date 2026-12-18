use crate::{surface::Facet, Result};
use serde_json::{json, Value};
type P = [f64; 3];
fn point(v: &Value) -> P {
    std::array::from_fn(|k| v[k].as_f64().unwrap())
}
/// Swept envelopes of a tool: (slot, name, height of the band's bottom above the tip, radius).
pub(crate) type Envelope = (usize, &'static str, f64, f64);
fn envelopes(tool: &Value) -> Result<Vec<Envelope>> {
    let r = tool["diameter_mm"].as_f64().unwrap() / 2.;
    let shank = tool["shank_diameter_mm"].as_f64().unwrap_or(2. * r) / 2.;
    let mut envelopes = vec![(0, "shank", tool["flute_mm"].as_f64().unwrap(), shank)];
    envelopes.extend(
        crate::fixture::holder_bands(tool)?
            .into_iter()
            .map(|[lo, _, r]| (1, "holder", lo, r)),
    );
    envelopes.push((2, "ball", r, r));
    Ok(envelopes)
}
fn ball_checked(part: &Value, op: &Value, tool: &Value) -> bool {
    op["plan"].get("indexed_ac").is_some() || (part.get("cad").is_some() && tool["role"] == "ball")
}
fn flat_holder(tool: &Value) -> bool {
    !tool["holder_front_step"].is_null() || tool["holder_chamfer_mm"].as_f64().unwrap_or(0.) > 0.
}
pub fn check(part: &Value, reports: &Value, trace: &Value) -> Result<Vec<Value>> {
    let mut hits = Vec::new();
    for op in reports.as_array().unwrap() {
        if op["plan"]["coordinates"] != "XYZ" && op["plan"].get("indexed_ac").is_none() {
            continue;
        }
        let setup = part["setups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == op["setup"])
            .unwrap();
        let tool = part["tools"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == op["tool"])
            .unwrap();
        #[cfg(not(target_arch = "wasm32"))]
        if part["cad"]["mesh"].is_object() && op["plan"]["indexed_workpiece"].is_null() {
            // A large cached STL: sweep against every triangle of the full-resolution mesh
            // through its spatial index, not against the decimated preview the faces carry.
            let ball = ball_checked(part, op, tool);
            let ws = crate::meshcam::workpiece(&part["cad"], setup)?;
            let origin: P = std::array::from_fn(|k| setup["origin_mm"][k].as_f64().unwrap());
            hits.extend(crate::meshcam::assembly_sweep(&ws, op, trace, origin, &envelopes(tool)?, ball, flat_holder(tool))?);
            continue;
        }
        let p = &op["job"]["parameters"];
        let mut tris = Vec::new();
        if let Some(mesh) = op["plan"]["indexed_workpiece"].as_array() {
            for face in mesh {
                tris.push(std::array::from_fn(|j| point(&face[j])))
            }
        } else if let Some(faces) = part["cad"]["faces"].as_array() {
            for f in faces {
                for face in f["triangles_mm"].as_array().unwrap() {
                    let t: [P; 3] = std::array::from_fn(|j| {
                        let v = point(&face[j]);
                        std::array::from_fn(|k| {
                            (0..3)
                                .map(|h| {
                                    (v[h] - setup["model_origin_mm"][h].as_f64().unwrap())
                                        * setup["model_axes"][k][h].as_f64().unwrap()
                                })
                                .sum()
                        })
                    });
                    tris.push(t);
                    if tris.len() > 60000 {
                        return Err("assembly model exceeds facet budget".into());
                    }
                }
            }
        } else if let Some(mesh) = p.get("surface_mesh").or(p.get("mesh")) {
            for face in mesh.as_array().unwrap() {
                tris.push(std::array::from_fn(|j| {
                    let v = point(&face[j]);
                    std::array::from_fn(|k| v[k] - p["mesh_origin"][k].as_f64().unwrap_or(0.))
                }))
            }
        } else {
            continue;
        }
        let mut facets = Vec::new();
        for t in tris {
            let mm = |k: usize| {
                (
                    t[0][k].min(t[1][k]).min(t[2][k]),
                    t[0][k].max(t[1][k]).max(t[2][k]),
                )
            };
            facets.push((Facet::new(t), mm(0), mm(1), mm(2).1));
        }
        let bounds: Vec<_> = facets
            .iter()
            .map(|(_, x, y, _)| [x.0, x.1, y.0, y.1])
            .collect();
        let index = crate::geodesic::FacetIndex::new(&bounds, (0..facets.len()).collect());
        let mut candidates = Vec::new();
        let mut prev = None;
        let envelopes = envelopes(tool)?;
        let check_ball = ball_checked(part, op, tool);
        let mut seen = [false; 3];
        let mut budget = 2000000;
        for (i, m) in trace.as_array().unwrap().iter().enumerate() {
            if m["op"] != op["id"] {
                continue;
            }
            let q: P = std::array::from_fn(|k| {
                m["q"][k].as_f64().unwrap() - setup["origin_mm"][k].as_f64().unwrap()
            });
            let a: P = prev.unwrap_or(q);
            prev = Some(q);
            for &(j, name, z, r) in &envelopes {
                let r = r + m["arc_tolerance_mm"].as_f64().unwrap_or(0.);
                if seen[j] || (name == "ball" && !check_ball) {
                    continue;
                }
                candidates.clear();
                index.query(
                    [
                        a[0].min(q[0]) - r,
                        a[0].max(q[0]) + r,
                        a[1].min(q[1]) - r,
                        a[1].max(q[1]) + r,
                    ],
                    &mut candidates,
                );
                candidates.sort_unstable();
                for &fi in &candidates {
                    let (facet, x, y, top) = &facets[fi];
                    if a[2].min(q[2]) + z > *top + r + 1e-6
                        || x.0 > a[0].max(q[0]) + r
                        || x.1 < a[0].min(q[0]) - r
                        || y.0 > a[1].max(q[1]) + r
                        || y.1 < a[1].min(q[1]) - r
                    {
                        continue;
                    }
                    budget -= 1;
                    if budget < 0 {
                        return Err("assembly sweep exceeds budget".into());
                    }
                    let flat = name == "holder" && flat_holder(tool);
                    if facet.swept_cap_contact(a, q, r, flat)
                        >= a[2] + z + if name == "ball" { 1e-6 } else { -1e-6 }
                    {
                        hits.push(json!({"op":op["id"],"source":m["source"],"sample":i,"pair":[name,"workpiece"],"facet":fi}));
                        seen[j] = true;
                        break;
                    }
                }
            }
        }
    }
    Ok(hits)
}
