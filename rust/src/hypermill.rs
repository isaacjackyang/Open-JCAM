// Read hyperMILL for AutoCAD job data (OPEN_DATA records) from a DWG file.
// Same steps as axiscam/hypermill.py: locate the object stream, read the XRECORD items
// after each OPEN_DATA marker at all eight bit offsets, and build tools, jobs, frames
// and an Open-JCAM tool library with suggested methods.
use serde_json::{json, Map, Value};

const MAX_TEXT: usize = 300;
const CODEPAGES: &[u8] = include_bytes!("../../axiscam/codepages.bin");
const CANDIDATES: [&str; 10] = [
    "dia",
    "previous_dia",
    "rest_mode",
    "allow",
    "side",
    "floor",
    "surface_step",
    "step",
    "down",
    "safe",
];
type Record = Vec<(String, String)>;

fn damaged() -> String {
    "damaged DWG file".into()
}

struct Tables {
    big5: Vec<u16>,
    gbk: Vec<u16>,
    latin: Vec<u16>,
}

fn tables() -> Result<Tables, String> {
    if CODEPAGES.get(..4) != Some(b"OJCP") {
        return Err("invalid code page table".into());
    }
    let mut at = 4;
    let mut out = Vec::new();
    for _ in 0..3 {
        let n = u32::from_le_bytes(CODEPAGES[at..at + 4].try_into().unwrap()) as usize;
        out.push(
            (0..n)
                .map(|k| u16::from_le_bytes([CODEPAGES[at + 4 + 2 * k], CODEPAGES[at + 5 + 2 * k]]))
                .collect(),
        );
        at += 4 + 2 * n;
    }
    let latin = out.pop().unwrap();
    let gbk = out.pop().unwrap();
    let big5 = out.pop().unwrap();
    Ok(Tables { big5, gbk, latin })
}

fn trail_index(page: u8, t: u8) -> Option<usize> {
    if page == 41 {
        return match t {
            0x40..=0x7e => Some((t - 0x40) as usize),
            0xa1..=0xfe => Some((t - 0xa1) as usize + 63),
            _ => None,
        };
    }
    (0x40..=0xfe)
        .contains(&t)
        .then_some(())
        .filter(|_| t != 0x7f)
        .map(|_| (t - 0x40) as usize - usize::from(t > 0x7f))
}

// DWG code page 41 (Big5/CP950), 39 (GBK), 30 (CP1252); others as Latin-1.
fn decode(raw: &[u8], page: u8, t: &Tables) -> String {
    if !matches!(page, 30 | 39 | 41) {
        return raw.iter().map(|&b| b as char).collect();
    }
    let mut out = String::new();
    let mut i = 0;
    while i < raw.len() {
        let b = raw[i];
        if b < 0x80 {
            out.push(b as char);
            i += 1;
            continue;
        }
        if page == 30 {
            out.push(
                char::from_u32(t.latin[(b - 0x80) as usize] as u32)
                    .filter(|&c| c != '\0')
                    .unwrap_or('\u{fffd}'),
            );
            i += 1;
            continue;
        }
        let (table, width) = if page == 41 {
            (&t.big5, 157)
        } else {
            (&t.gbk, 190)
        };
        if (0x81..=0xfe).contains(&b) && i + 1 < raw.len() {
            if let Some(k) = trail_index(page, raw[i + 1]) {
                let v = table[(b - 0x81) as usize * width + k];
                if let Some(c) = char::from_u32(v as u32).filter(|_| v != 0) {
                    out.push(c);
                    i += 2;
                    continue;
                }
            }
        }
        out.push('\u{fffd}');
        i += 1;
    }
    out
}

// DWG 2004 LZ77 variant used by section and page-map pages.
fn decompress(src: &[u8], size: usize) -> Result<Vec<u8>, String> {
    let mut i = 0usize;
    let mut dst: Vec<u8> = Vec::new();
    let rd = |i: &mut usize| -> Result<usize, String> {
        let v = *src.get(*i).ok_or_else(damaged)? as usize;
        *i += 1;
        Ok(v)
    };
    let literal_length = |i: &mut usize| -> Result<(usize, usize), String> {
        let mut b = rd(i)?;
        if (0x01..=0x0f).contains(&b) {
            return Ok((b + 3, 0));
        }
        if b == 0 {
            let mut total = 0x0f;
            loop {
                b = rd(i)?;
                if b != 0 {
                    break;
                }
                total += 0xff;
            }
            return Ok((total + b + 3, 0));
        }
        Ok((0, b))
    };
    let long_offset = |i: &mut usize| -> Result<usize, String> {
        let mut b = rd(i)?;
        let mut total = 0;
        if b == 0 {
            total = 0xff;
            loop {
                b = rd(i)?;
                if b != 0 {
                    break;
                }
                total += 0xff;
            }
        }
        Ok(total + b)
    };
    let two_bytes = |i: &mut usize| -> Result<(usize, usize), String> {
        let a = rd(i)?;
        let c = rd(i)?;
        Ok(((a >> 2) | (c << 6), a & 3))
    };
    let copy = |dst: &mut Vec<u8>, i: &mut usize, n: usize| {
        let end = (*i + n).min(src.len());
        dst.extend_from_slice(&src[(*i).min(end)..end]);
        *i += n;
    };
    let (n, mut op) = literal_length(&mut i)?;
    copy(&mut dst, &mut i, n);
    while i < src.len() {
        if op == 0 {
            op = rd(&mut i)?;
        }
        let (count, offset, n);
        if op >= 0x40 {
            count = ((op & 0xf0) >> 4) - 1;
            offset = (rd(&mut i)? << 2) | ((op & 0x0c) >> 2);
            if op & 3 != 0 {
                n = op & 3;
                op = 0;
            } else {
                (n, op) = literal_length(&mut i)?;
            }
        } else if (0x21..=0x3f).contains(&op)
            || op == 0x20
            || (0x12..=0x1f).contains(&op)
            || op == 0x10
        {
            let (c, extra) = match op {
                0x20 => (long_offset(&mut i)? + 0x21, 0),
                0x10 => (long_offset(&mut i)? + 9, 0x3fff),
                0x12..=0x1f => ((op & 0x0f) + 2, 0x3fff),
                _ => (op - 0x1e, 0),
            };
            let (o, m) = two_bytes(&mut i)?;
            count = c;
            offset = o + extra;
            if m != 0 {
                n = m;
                op = 0;
            } else {
                (n, op) = literal_length(&mut i)?;
            }
        } else if op == 0x11 {
            break;
        } else {
            return Err(damaged());
        }
        if offset + 1 > dst.len() || dst.len() + count > size + 0x100000 {
            return Err(damaged());
        }
        let start = dst.len() - offset - 1;
        for k in 0..count {
            let v = dst[start + k];
            dst.push(v);
        }
        copy(&mut dst, &mut i, n);
    }
    Ok(dst)
}

fn u32_at(b: &[u8], at: usize) -> Result<u32, String> {
    Ok(u32::from_le_bytes(
        b.get(at..at + 4).ok_or_else(damaged)?.try_into().unwrap(),
    ))
}
fn u64_at(b: &[u8], at: usize) -> Result<u64, String> {
    Ok(u64::from_le_bytes(
        b.get(at..at + 8).ok_or_else(damaged)?.try_into().unwrap(),
    ))
}
// Page payloads are cut at the end of the file, as Python slicing does.
fn payload(b: &[u8], at: u64, n: u64) -> &[u8] {
    let start = (at.min(b.len() as u64)) as usize;
    let end = (at.saturating_add(n).min(b.len() as u64)) as usize;
    &b[start..end]
}
fn slice(b: &[u8], at: u64, n: u64) -> Result<&[u8], String> {
    let (at, n) = (
        usize::try_from(at).map_err(|_| damaged())?,
        usize::try_from(n).map_err(|_| damaged())?,
    );
    b.get(at..at.checked_add(n).ok_or_else(damaged)?)
        .ok_or_else(damaged)
}

// The decompressed AcDb:AcDbObjects section of an R2004-style DWG.
fn objects_section(data: &[u8]) -> Result<Vec<u8>, String> {
    let mut seed: u32 = 1;
    let head: Vec<u8> = data
        .get(0x80..0x80 + 0x6c)
        .ok_or_else(damaged)?
        .iter()
        .map(|&c| {
            seed = seed.wrapping_mul(0x343fd).wrapping_add(0x269ec3);
            c ^ ((seed >> 16) & 0xff) as u8
        })
        .collect();
    if &head[..11] != b"AcFssFcAJMB" {
        return Err(damaged());
    }
    let map_addr = u64_at(&head, 84)?;
    let section_map = u32_at(&head, 92)?;
    let at = map_addr.checked_add(0x100).ok_or_else(damaged)?;
    let page = slice(data, at, 20)?;
    let (dsize, csize) = (u32_at(page, 4)?, u32_at(page, 8)?);
    let page_map = decompress(payload(data, at + 20, csize as u64), dsize as usize)?;
    let mut pages = std::collections::HashMap::new();
    let mut addr: u64 = 0x100;
    let mut k = 0;
    while k + 8 <= page_map.len() {
        let num = u32_at(&page_map, k)? as i32;
        let size = u32_at(&page_map, k + 4)?;
        k += 8;
        if num >= 0 {
            pages.insert(num as u32, addr);
        } else {
            k += 16;
        }
        addr += size as u64;
    }
    let at = *pages.get(&section_map).ok_or_else(damaged)?;
    let page = slice(data, at, 20)?;
    let (dsize, csize) = (u32_at(page, 4)?, u32_at(page, 8)?);
    let smap = decompress(payload(data, at + 20, csize as u64), dsize as usize)?;
    let count = u32_at(&smap, 0)? as i32;
    let mut k = 20;
    for _ in 0..count.max(0) {
        let size = u64_at(&smap, k)?;
        let npages = u32_at(&smap, k + 8)?;
        let comp = u32_at(&smap, k + 20)?;
        k += 32;
        let raw_name = smap.get(k..k + 64).ok_or_else(damaged)?;
        let name: String = raw_name
            .iter()
            .take_while(|&&b| b != 0)
            .map(|&b| b as char)
            .collect();
        k += 64;
        if name == "AcDb:AcDbObjects" && size > 1 << 30 {
            return Err(damaged());
        }
        let mut chunks = Vec::new();
        for _ in 0..npages {
            let pnum = u32_at(&smap, k)?;
            let start = u64_at(&smap, k + 8)?;
            k += 16;
            if name != "AcDb:AcDbObjects" {
                continue;
            }
            let pa = *pages.get(&pnum).ok_or_else(damaged)?;
            let mask = 0x4164536b ^ (pa & 0xffffffff) as u32;
            let hdr = slice(data, pa, 32)?;
            let pcsize = u32_at(hdr, 8)? ^ mask;
            let psize = u32_at(hdr, 12)? ^ mask;
            let raw = payload(data, pa + 32, pcsize as u64);
            chunks.push((
                start,
                if comp == 2 {
                    decompress(raw, psize as usize)?
                } else {
                    raw.to_vec()
                },
            ));
        }
        if name == "AcDb:AcDbObjects" {
            let mut out = vec![0u8; size as usize];
            for (start, chunk) in chunks {
                if start >= size {
                    continue;
                }
                let start = start as usize;
                let n = chunk.len().min((size as usize).saturating_sub(start));
                out[start..start + n].copy_from_slice(&chunk[..n]);
            }
            return Ok(out);
        }
    }
    Err("DWG has no object section".into())
}

// The byte stream read s bits later than the byte boundary.
fn shifted(blob: &[u8], s: u32) -> Vec<u8> {
    if s == 0 {
        return blob.to_vec();
    }
    (0..blob.len())
        .map(|k| (blob[k] << s) | blob.get(k + 1).map_or(0, |&n| n >> (8 - s)))
        .collect()
}

fn text_code(c: usize) -> bool {
    matches!(c, 0..=9 | 100..=109 | 300..=309 | 410..=419 | 430..=439 | 470..=479 | 999..=1003)
}
fn value_size(c: usize) -> usize {
    match c {
        10..=39 | 1010..=1013 => 24,
        40..=59 | 140..=149 | 460..=469 | 1040..=1042 => 8,
        60..=79 | 170..=179 | 270..=279 | 370..=389 | 400..=409 | 1060..=1070 => 2,
        90..=99 | 420..=429 | 440..=459 | 1071 => 4,
        160..=169 => 8,
        280..=299 => 1,
        _ => 0,
    }
}
fn real(v: f64) -> String {
    if !v.is_finite() {
        return String::new();
    }
    let s = format!("{v:.6}");
    s.trim_end_matches('0').trim_end_matches('.').to_string()
}

// One XRECORD item at `at` as (text, next position).
fn item(blob: &[u8], at: usize, wide: bool, t: &Tables) -> Option<(String, usize)> {
    if at + 2 > blob.len() {
        return None;
    }
    let c = blob[at] as usize | (blob[at + 1] as usize) << 8;
    if text_code(c) {
        if at + if wide { 4 } else { 5 } > blob.len() {
            return None;
        }
        let n = blob[at + 2] as usize | (blob[at + 3] as usize) << 8;
        if n > MAX_TEXT {
            return None;
        }
        if wide {
            let raw = blob.get(at + 4..at + 4 + 2 * n)?;
            let units: Vec<u16> = raw
                .chunks(2)
                .map(|p| u16::from_le_bytes([p[0], p[1]]))
                .collect();
            return Some((String::from_utf16_lossy(&units), at + 4 + 2 * n));
        }
        let page = blob[at + 4];
        let raw = blob.get(at + 5..at + 5 + n)?;
        if page > 0x2d {
            return None;
        }
        return Some((decode(raw, page, t), at + 5 + n));
    }
    let size = value_size(c);
    if size == 0 || at + 2 + size > blob.len() {
        return None;
    }
    let raw = &blob[at + 2..at + 2 + size];
    let f = |k: usize| f64::from_le_bytes(raw[k..k + 8].try_into().unwrap());
    let text = if size == 24 {
        [f(0), f(8), f(16)].map(real).join(" ")
    } else if size == 8 && !(160..=169).contains(&c) {
        real(f(0))
    } else {
        let mut v: i64 = 0;
        for (k, &b) in raw.iter().enumerate() {
            v |= (b as i64) << (8 * k);
        }
        let bits = 8 * size as u32;
        if bits < 64 && v >> (bits - 1) & 1 == 1 {
            v -= 1 << bits;
        }
        v.to_string()
    };
    Some((text, at + 2 + size))
}

// Key/value records that follow each OPEN_DATA item of an XRECORD.
fn records(blob: &[u8], wide: bool, t: &Tables) -> Vec<Record> {
    let needle: Vec<u8> = if wide {
        "OPEN_DATA"
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect()
    } else {
        b"OPEN_DATA".to_vec()
    };
    let head = if wide { 4 } else { 5 };
    let mut out = Vec::new();
    let mut k = 0;
    while k + needle.len() <= blob.len() {
        if blob[k] != b'O' || blob[k..k + needle.len()] != needle[..] {
            k += 1;
            continue;
        }
        let found = k;
        k += 1;
        if found < head {
            continue;
        }
        let p = found - head;
        if !text_code(blob[p] as usize | (blob[p + 1] as usize) << 8)
            || blob[p + 2] != 9
            || blob[p + 3] != 0
            || (!wide && blob[p + 4] > 0x2d)
        {
            continue;
        }
        let mut at = found + needle.len();
        let mut rec: Record = Vec::new();
        let mut key: Option<String> = None;
        while let Some((text, next)) = item(blob, at, wide, t) {
            at = next;
            if text == "OPEN_DATA" {
                break;
            }
            match key.take() {
                None if text.starts_with('*') => key = Some(text[1..].to_string()),
                None => {}
                Some(name) => {
                    if !rec.iter().any(|(k, _)| *k == name) {
                        rec.push((name, text));
                    }
                }
            }
        }
        out.push(rec);
    }
    out
}

fn get<'a>(rec: &'a Record, key: &str) -> Option<&'a str> {
    rec.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
}

fn number(text: Option<&str>) -> Option<f64> {
    let s = text?.as_bytes();
    let mut i = usize::from(matches!(s.first(), Some(b'+' | b'-')));
    let digits = |i: &mut usize| {
        let start = *i;
        while *i < s.len() && s[*i].is_ascii_digit() {
            *i += 1;
        }
        *i - start
    };
    let whole = digits(&mut i);
    let mut frac = 0;
    if i < s.len() && s[i] == b'.' {
        i += 1;
        frac = digits(&mut i);
        if whole == 0 && frac == 0 {
            return None;
        }
    } else if whole == 0 {
        return None;
    }
    if i < s.len() && (s[i] == b'e' || s[i] == b'E') {
        i += 1;
        if i < s.len() && (s[i] == b'+' || s[i] == b'-') {
            i += 1;
        }
        if digits(&mut i) == 0 {
            return None;
        }
    }
    let _ = frac;
    if i != s.len() {
        return None;
    }
    let v: f64 = std::str::from_utf8(s).ok()?.parse().ok()?;
    v.is_finite().then_some(v)
}
fn positive(text: Option<&str>) -> Option<f64> {
    number(text).filter(|&v| v > 0.)
}
fn integer(text: Option<&str>) -> Option<i64> {
    number(text)
        .filter(|&v| v == v.trunc() && v.abs() < 1e9)
        .map(|v| v as i64)
}
fn vector(text: Option<&str>) -> Value {
    let vals: Vec<Option<f64>> = text
        .unwrap_or("")
        .split(' ')
        .map(|p| number(Some(p)))
        .collect();
    if vals.len() == 3 && vals.iter().all(|v| v.is_some()) {
        json!(vals.into_iter().flatten().collect::<Vec<_>>())
    } else {
        Value::Null
    }
}
fn label(v: f64) -> String {
    if v == v.trunc() {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

// Tool number and strategy text from a job name such as "16: T23 3D …".
fn job_tool(name: &str) -> (Option<i64>, String) {
    let chars: Vec<char> = name.chars().collect();
    for k in 0..chars.len() {
        if chars[k] != 'T' || (k > 0 && chars[k - 1] != ' ' && chars[k - 1] != ':') {
            continue;
        }
        let mut end = k + 1;
        while end < chars.len() && chars[end].is_ascii_digit() {
            end += 1;
        }
        if end > k + 1 && (end == chars.len() || chars[end] == ' ') {
            let slot: String = chars[k + 1..end].iter().collect();
            let rest: String = chars[end..].iter().collect();
            return (slot.parse().ok(), rest.trim().to_string());
        }
    }
    let rest = name.split_once(':').map_or(name, |(_, r)| r);
    (None, rest.trim().to_string())
}

fn suggest(strategy: &str) -> (Option<&'static str>, Option<&'static str>) {
    let low = strategy.to_ascii_lowercase();
    if (strategy.contains("殘料") && strategy.contains("清角"))
        || low.contains("pencil")
        || low.contains("rest machining")
    {
        let multi = strategy.contains("多刀") || low.contains("multi");
        return (
            Some("mesh_rest_corner"),
            Some(if multi { "multi" } else { "pencil" }),
        );
    }
    for (zh, en, method) in [
        ("沿面等距", "equidistant", "surface_equidistant"),
        ("放射", "radial", "mesh_radial"),
        ("螺旋", "spiral", "mesh_spiral"),
        ("淺陡", "steep", "mesh_steep_shallow"),
        ("粗", "rough", "mesh_rough"),
        ("槽穴", "pocket", "poly_pocket"),
        ("鑽", "drill", "drill"),
    ] {
        if strategy.contains(zh) || low.contains(en) {
            return (Some(method), None);
        }
    }
    (None, None)
}

fn library_tool(rec: &Record) -> Option<Value> {
    let slot = integer(get(rec, "WKZNUMMER")).filter(|s| (1..=999).contains(s))?;
    let radius = positive(get(rec, "FRRADIUS"))?;
    let (role, name) = match get(rec, "FRTYP")? {
        "1" => ("ball", "球刀"),
        "2" => ("flat", "平刀"),
        "3" => ("bull", "圓鼻刀"),
        "5" => ("drill", "鑽頭"),
        _ => return None,
    };
    let d = 2. * radius;
    let flute = positive(get(rec, "CUTTING_LENGTH")).unwrap_or(d.max(1.0));
    let stick = positive(get(rec, "TOTAL_TOOL_LENGTH"))
        .unwrap_or(0.)
        .max(flute);
    if d > 1000. || flute > 2000. || stick > 2000. {
        return None;
    }
    let mut tool = json!({
        "id": format!("T{slot} {name} Ø{}", label(d)),
        "slot": slot, "role": role, "diameter_mm": d, "flute_mm": flute, "stickout_mm": stick,
        "holder_diameter_mm": (d.min(60.) * 1.6).ceil().max(16.), "holder_length_mm": 40.0, "offset": slot
    });
    if role == "bull" {
        let corner = positive(get(rec, "CORNER_RADIUS"))
            .or_else(|| positive(get(rec, "ECKENRADIUS")))?;
        if corner < 0.001 || corner >= radius || corner > flute {
            return None;
        }
        tool["corner_radius_mm"] = json!(corner);
    }
    if role == "drill" {
        let angle = number(get(rec, "TIP_ANGLE"))
            .filter(|a| (5.0..=180.).contains(a))
            .unwrap_or(118.);
        tool["point_angle_deg"] = json!(angle);
    }
    Some(tool)
}

fn parameters(method: &str, mode: Option<&str>, rec: &Record, tool: Option<&Value>) -> Value {
    let cat: Value = serde_json::from_str(crate::methods::CATALOG).unwrap();
    let spec = &cat["methods"][method];
    let d = tool.and_then(|t| t["diameter_mm"].as_f64());
    let across = positive(get(rec, "HORIZUSTEL"));
    let factor = positive(get(rec, "STEP_FACTOR"));
    let reference = positive(get(rec, "REF_DIAMETER"))
        .or_else(|| positive(get(rec, "REF_RADIUS")).map(|r| 2. * r));
    let allow = number(get(rec, "AUFMASS"));
    let floor = number(get(rec, "ZAUFMASS")).or(allow);
    let step = across.or(match (d, factor) {
        (Some(d), Some(f)) => Some(d * f),
        _ => None,
    });
    let down = positive(get(rec, "VERTZUSTEL")).or_else(|| positive(get(rec, "STEP_DOWN")));
    let mut out = Map::new();
    for key in CANDIDATES {
        let value = match key {
            "dia" => d.map(|v| json!(v)),
            "previous_dia" => reference.map(|v| json!(v)),
            "rest_mode" => mode.map(|v| json!(v)),
            "allow" | "side" => allow.map(|v| json!(v)),
            "floor" => floor.map(|v| json!(v)),
            "surface_step" => across.map(|v| json!(v)),
            "step" => step.map(|v| json!(v)),
            "down" => down.map(|v| json!(v)),
            _ => positive(get(rec, "SICHDIST")).map(|v| json!(v)),
        };
        let Some(value) = value else { continue };
        if !spec["fields"]
            .as_array()
            .is_some_and(|f| f.iter().any(|k| k == key))
        {
            continue;
        }
        let field = &cat["fields"][key];
        if let Some(choices) = field["enum"].as_array() {
            if !choices.contains(&value) {
                continue;
            }
        } else {
            let v = value.as_f64().unwrap();
            if field["minimum"].as_f64().is_some_and(|m| v < m)
                || field["maximum"].as_f64().is_some_and(|m| v > m)
            {
                continue;
            }
        }
        out.insert(key.to_string(), value);
    }
    Value::Object(out)
}

fn raw(rec: &Record) -> Value {
    Value::Object(rec.iter().map(|(k, v)| (k.clone(), json!(v))).collect())
}

pub fn import_bytes(data: &[u8], source: &str) -> Result<Value, String> {
    let version: String = data.iter().take(6).map(|&b| b as char).collect();
    let (blob, wide) = match version.as_str() {
        "AC1014" | "AC1015" => (data.to_vec(), false),
        "AC1018" => (objects_section(data)?, false),
        "AC1024" | "AC1027" | "AC1032" => (objects_section(data)?, true),
        "AC1021" => {
            return Err("DWG 2007 is not supported; save the drawing as DWG 2004 or 2013".into())
        }
        _ => return Err("not a supported DWG file".into()),
    };
    let t = tables()?;
    let mut found: Vec<Record> = Vec::new();
    let sorted = |r: &Record| {
        let mut c = r.clone();
        c.sort();
        c
    };
    for s in 0..8 {
        for rec in records(&shifted(&blob, s), wide, &t) {
            if !rec.is_empty() && !found.iter().any(|f| sorted(f) == sorted(&rec)) {
                found.push(rec);
            }
        }
    }
    let mut tools_raw: std::collections::BTreeMap<i64, Record> = Default::default();
    let mut jobs: Vec<Record> = Vec::new();
    let mut frames = Vec::new();
    let mut joblist = String::new();
    let mut warnings: Vec<String> = Vec::new();
    for rec in found {
        if get(&rec, "JOBNAME").is_some() {
            jobs.push(rec);
        } else if let Some(text) = get(&rec, "WKZNUMMER") {
            let Some(slot) = integer(Some(text)) else {
                continue;
            };
            if let Some(old) = tools_raw.get(&slot) {
                if sorted(old) != sorted(&rec) {
                    warnings.push(format!("duplicate tool T{slot}"));
                }
                continue;
            }
            tools_raw.insert(slot, rec);
        } else if let Some(name) = get(&rec, "CSNAME") {
            frames.push(json!({
                "id": integer(get(&rec, "CSID")), "name": name,
                "origin_mm": vector(get(&rec, "CS_O")), "x_axis": vector(get(&rec, "CS_X")),
                "y_axis": vector(get(&rec, "CS_Y")), "z_axis": vector(get(&rec, "CS_Z"))
            }));
        } else if let Some(name) = get(&rec, "JOBLISTNAME") {
            if joblist.is_empty() {
                joblist = name.to_string();
            }
        }
    }
    if tools_raw.is_empty() && jobs.is_empty() {
        return Err("no hyperMILL job data found in this DWG".into());
    }
    let mut tools = Vec::new();
    let mut library: Vec<Value> = Vec::new();
    for (slot, rec) in &tools_raw {
        let entry = library_tool(rec);
        if entry.is_none() {
            warnings.push(format!("tool T{slot} has an unsupported type or size"));
        }
        tools.push(json!({
            "slot": slot, "name": get(rec, "WKZKOMMENTAR").unwrap_or(""),
            "type_code": get(rec, "FRTYP").unwrap_or(""),
            "diameter_mm": positive(get(rec, "FRRADIUS")).map(|r| 2. * r),
            "total_length_mm": positive(get(rec, "TOTAL_TOOL_LENGTH")),
            "cutting_length_mm": positive(get(rec, "CUTTING_LENGTH")),
            "spindle_rpm": positive(get(rec, "DREHZAHL")),
            "feed_mm_min": positive(get(rec, "XVORSCHUB")),
            "entry_feed_mm_min": positive(get(rec, "ZVORSCHUB")),
            "library_id": entry.as_ref().map(|e| e["id"].clone()),
        }));
        if let Some(e) = entry {
            library.push(e);
        }
    }
    jobs.sort_by_key(|r| {
        let id = integer(get(r, "JOBID"));
        (id.is_none(), id.unwrap_or(0))
    });
    let mut out_jobs = Vec::new();
    for rec in &jobs {
        let name = get(rec, "JOBNAME").unwrap();
        let (slot, strategy) = job_tool(name);
        let tool = library
            .iter()
            .find(|t| slot.is_some_and(|s| t["slot"] == json!(s)));
        let (method, mode) = suggest(&strategy);
        out_jobs.push(json!({
            "id": integer(get(rec, "JOBID")), "name": name, "strategy": strategy,
            "tool_slot": slot, "tool_id": tool.map(|t| t["id"].clone()), "method": method,
            "parameters": method.map_or(json!({}), |m| parameters(m, mode, rec, tool)),
            "spindle_rpm": positive(get(rec, "DREHZAHL")),
            "feed_mm_min": positive(get(rec, "XVORSCHUB")),
            "entry_feed_mm_min": positive(get(rec, "ZVORSCHUB")),
            "safe_plane_mm": number(get(rec, "SICHEBENE")),
            "clearance_mm": positive(get(rec, "SICHDIST")),
            "tolerance_mm": positive(get(rec, "PRECISION")),
            "allowance_mm": number(get(rec, "AUFMASS")),
            "top_z_mm": number(get(rec, "OBERFL")),
            "bottom_z_mm": number(get(rec, "TIEF")),
            "raw": raw(rec),
        }));
    }
    let stem = source.rsplit_once('.').map_or(source, |(a, _)| a);
    let base = if !joblist.is_empty() {
        joblist.as_str()
    } else if !stem.is_empty() {
        stem
    } else {
        "hyperMILL"
    };
    let name: String = base.chars().take(80).collect();
    Ok(json!({
        "kind": "hypermill_joblist", "version": 1, "source": source, "dwg_version": version,
        "joblist": joblist, "frames": frames, "tools": tools, "jobs": out_jobs,
        "tool_library": {"kind": "tool_library", "version": 1, "name": format!("{name} hyperMILL 刀庫"), "tools": library},
        "warnings": warnings
    }))
}

/// `{"dwg_base64", "source"}` as used by the browser workbench.
pub fn import(request: &Value) -> Result<Value, String> {
    let text = request["dwg_base64"]
        .as_str()
        .ok_or("dwg_base64 must hold the DWG bytes")?;
    let raw = crate::stl::base64_decode(text)
        .map_err(|_| "dwg_base64 must hold the DWG bytes".to_string())?;
    import_bytes(&raw, request["source"].as_str().unwrap_or("drawing.dwg"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_follow_the_strict_grammar() {
        assert_eq!(number(Some("12.5")), Some(12.5));
        assert_eq!(number(Some(".5")), Some(0.5));
        assert_eq!(number(Some("1e3")), Some(1000.));
        for bad in ["", ".", "1.2.3", " 5", "inf", "1e", "0x10"] {
            assert_eq!(number(Some(bad)), None, "{bad}");
        }
    }
    #[test]
    fn job_names_carry_the_tool_number() {
        assert_eq!(
            job_tool("16: T23 3D 沿面等距精加工"),
            (Some(23), "3D 沿面等距精加工".into())
        );
        assert_eq!(job_tool("3: Pocket"), (None, "Pocket".into()));
        assert_eq!(
            suggest("3D 自動殘料多刀清角"),
            (Some("mesh_rest_corner"), Some("multi"))
        );
        assert_eq!(suggest("3D 循曲線輪廓加工"), (None, None));
    }
    #[test]
    fn big5_text_decodes() {
        let t = tables().unwrap();
        assert_eq!(
            decode(&[0xb2, 0x79, 0xa4, 0x4d, b' ', b'1'], 41, &t),
            "球刀 1"
        );
    }
}
