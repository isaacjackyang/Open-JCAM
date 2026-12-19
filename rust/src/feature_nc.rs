use crate::{methods, Result};
use serde_json::{json, Value};
fn words(job: &Value) -> Result<Value> {
    let p = methods::plan(job)?;
    if job["post"] != "linuxcnc" {
        return Err("this machine post requires LinuxCNC".into());
    }
    methods::machine_program(job, p)
}
pub(crate) fn verify_row(row: &Value, line: &str, number: usize) -> Result<()> {
    decode_row(row, line, number, None)
}
pub(crate) fn decode_row(
    row: &Value, line: &str, number: usize, mut values: Option<&mut Vec<Value>>,
) -> Result<()> {
    let raw = line
        .split_whitespace()
        .collect::<String>()
        .to_ascii_uppercase();
    let bytes = raw.as_bytes();
    let mut j = 0;
    let fail = || format!("line {}: invalid machine word", number);
    for w in row.as_array().unwrap() {
        let key = w[0].as_str().unwrap();
        if bytes.get(j) != key.as_bytes().first() {
            return Err(fail());
        }
        j += 1;
        let begin = j;
        if bytes.get(j).is_some_and(|v| matches!(v, b'+' | b'-')) {
            j += 1;
        }
        while bytes.get(j).is_some_and(u8::is_ascii_digit) {
            j += 1;
        }
        if bytes.get(j) == Some(&b'.') {
            j += 1;
            while bytes.get(j).is_some_and(u8::is_ascii_digit) {
                j += 1;
            }
        }
        let v = raw[begin..j].parse::<f64>().map_err(|_| fail())?;
        // Physical identifiers and discrete modes cannot be rounded like
        // coordinates. A fractional tool or offset number is never a match.
        // P is a PLC input, live-tool RPM or controller mode in these posts.
        let tol = if matches!(key, "G" | "M" | "S" | "T" | "H" | "D" | "O" | "L" | "P") {
            0.
        } else {
            5.01e-8
        };
        if !v.is_finite() || (v - w[1].as_f64().unwrap()).abs() > tol {
            return Err(fail());
        }
        if let Some(out) = &mut values {
            out.push(json!([key, v]));
        }
    }
    if j != raw.len() {
        return Err(fail());
    }
    Ok(())
}
pub(crate) fn verify_words(rows: &Value, nc: &str) -> Result<Value> {
    let lines: Vec<_> = nc
        .lines()
        .enumerate()
        .filter(|(_, l)| !l.trim().is_empty())
        .collect();
    let blocks = rows.as_array().unwrap();
    if blocks.len() != lines.len() {
        return Err("incorrect machine program length".into());
    }
    for ((i, line), row) in lines.iter().zip(blocks) {
        verify_row(row, line, i + 1)?;
    }
    Ok(json!({"verification":"explicit_machine_word_readback","blocks_checked":blocks.len()}))
}
pub fn post(job: &Value) -> Result<Value> {
    let rows = words(job)?;
    let mut lines = Vec::new();
    for row in rows.as_array().unwrap() {
        let mut tokens = Vec::new();
        for w in row.as_array().unwrap() {
            let key = w[0].as_str().unwrap();
            let v = w[1].as_f64().unwrap();
            tokens.push(if matches!(key, "G" | "M" | "S") {
                format!("{key}{v}")
            } else {
                format!("{key}{v:.7}")
            });
        }
        lines.push(tokens.join(" "));
    }
    let nc = lines.join("\n") + "\n";
    Ok(
        json!({"extension":"ngc","post":"linuxcnc","verification":"virtual_machine_draft","nc":nc,"readback":verify_words(&rows,&nc)?}),
    )
}
pub fn verify(job: &Value, nc: &str) -> Result<Value> {
    verify_words(&words(job)?, nc)
}
