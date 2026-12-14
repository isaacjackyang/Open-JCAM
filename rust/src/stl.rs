// STL surfaces as selectable CAD topology for the Rust core (CLI and browser WebAssembly).
// Smooth regions (neighbouring facets within 30 degrees) become faces; open borders and
// sharp creases between regions become edges chained into polylines. The Python core has
// an independent implementation with the same rules, so both produce identical documents.
use std::collections::{HashMap, HashSet};

pub const MAX_BYTES: usize = 20_000_000;
const MAX_FACETS: usize = 20_000;

pub type Point = [f64; 3];
pub type Triangle = [Point; 3];

pub struct Face {
    pub id: String,
    pub edges: Vec<String>,
    pub triangles: Vec<Triangle>,
}
pub struct Edge {
    pub id: String,
    pub points: Vec<Point>,
}
pub struct Topology {
    pub faces: Vec<Face>,
    pub edges: Vec<Edge>,
}

// `word\s` at the start of a line, case-insensitive.
fn starts_word(line: &str, word: &str) -> bool {
    line.len() > word.len()
        && line.is_char_boundary(word.len())
        && line[..word.len()].eq_ignore_ascii_case(word)
        && line[word.len()..].chars().next().is_some_and(char::is_whitespace)
}
// `word(?:\s.*)?`, case-insensitive.
fn keyword(line: &str, word: &str) -> bool {
    line.eq_ignore_ascii_case(word) || starts_word(line, word)
}
fn take<'a>(lines: &[&'a str], i: &mut usize, ok: impl Fn(&str) -> bool) -> Result<&'a str, String> {
    let line = lines.get(*i).copied().unwrap_or("");
    *i += 1;
    if ok(line) {
        Ok(line)
    } else {
        Err(format!("ASCII STL line {i} is malformed"))
    }
}

pub fn read_stl(raw: &[u8], unit: &str) -> Result<Vec<Triangle>, String> {
    read_facets(raw, unit, MAX_BYTES, MAX_FACETS)
}

/// The facets of an STL file of at most `max_bytes` and `max_facets`, scaled to mm.
pub fn read_facets(raw: &[u8], unit: &str, max_bytes: usize, max_facets: usize) -> Result<Vec<Triangle>, String> {
    let scale = match unit {
        "mm" => 1.0,
        "inch" => 25.4,
        _ => return Err("STL unit must be mm or inch".into()),
    };
    if raw.is_empty() || raw.len() > max_bytes {
        return Err(format!("STL must be a non-empty file within {} MB", max_bytes / 1_000_000));
    }
    let mut facets: Vec<Triangle> = Vec::new();
    let mut add = |tri: [[f64; 3]; 3]| -> Result<(), String> {
        if facets.len() >= max_facets {
            return Err(format!("STL exceeds {max_facets} facets"));
        }
        let mut out = [[0.0; 3]; 3];
        for (i, p) in tri.iter().enumerate() {
            for (k, v) in p.iter().enumerate() {
                let s = v * scale;
                if !s.is_finite() || s.abs() > 10000.0 {
                    return Err("STL coordinate out of range".into());
                }
                out[i][k] = s;
            }
        }
        facets.push(out);
        Ok(())
    };
    let binary = raw.len() >= 84
        && 84 + 50 * u32::from_le_bytes([raw[80], raw[81], raw[82], raw[83]]) as usize == raw.len();
    if binary {
        for o in (84..raw.len()).step_by(50) {
            let mut tri = [[0.0; 3]; 3];
            for (i, p) in tri.iter_mut().enumerate() {
                for (k, v) in p.iter_mut().enumerate() {
                    let at = o + 12 + 12 * i + 4 * k;
                    *v = f32::from_le_bytes([raw[at], raw[at + 1], raw[at + 2], raw[at + 3]]) as f64;
                }
            }
            add(tri)?;
        }
    } else {
        let text = std::str::from_utf8(raw).map_err(|_| "STL is neither binary nor UTF-8 ASCII")?;
        let lines: Vec<&str> = text
            .split("\r\n")
            .flat_map(|s| s.split(['\r', '\n']))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        let mut i = 0;
        while i < lines.len() {
            take(&lines, &mut i, |l| keyword(l, "solid"))?;
            while lines.get(i).is_some_and(|l| starts_word(l, "facet")) {
                take(&lines, &mut i, |l| {
                    let t: Vec<&str> = l.split_whitespace().collect();
                    t.len() == 5 && t[0].eq_ignore_ascii_case("facet") && t[1].eq_ignore_ascii_case("normal")
                })?;
                take(&lines, &mut i, |l| {
                    let t: Vec<&str> = l.split_whitespace().collect();
                    t.len() == 2 && t[0].eq_ignore_ascii_case("outer") && t[1].eq_ignore_ascii_case("loop")
                })?;
                let mut tri = [[0.0; 3]; 3];
                for p in tri.iter_mut() {
                    let line = take(&lines, &mut i, |l| {
                        let t: Vec<&str> = l.split_whitespace().collect();
                        t.len() == 4 && t[0].eq_ignore_ascii_case("vertex")
                    })?;
                    for (k, word) in line.split_whitespace().skip(1).enumerate() {
                        p[k] = word
                            .parse::<f64>()
                            .map_err(|_| format!("ASCII STL line {i} has an invalid number"))?;
                    }
                }
                take(&lines, &mut i, |l| l.eq_ignore_ascii_case("endloop"))?;
                take(&lines, &mut i, |l| l.eq_ignore_ascii_case("endfacet"))?;
                add(tri)?;
            }
            take(&lines, &mut i, |l| keyword(l, "endsolid"))?;
        }
    }
    if facets.is_empty() {
        return Err("STL has no facets".into());
    }
    Ok(facets)
}

fn key(p: &Point) -> String {
    format!("{:.5},{:.5},{:.5}", p[0], p[1], p[2])
}

fn normal(t: &Triangle) -> Point {
    let [a, b, c] = t;
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    let mut length = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    if length == 0.0 {
        length = 1.0;
    }
    [n[0] / length, n[1] / length, n[2] / length]
}

struct SharedEdge {
    pts: [Point; 2],
    tris: Vec<usize>,
}

pub fn topology(tris: &[Triangle]) -> Topology {
    let smooth = (30.0_f64).to_radians().cos();
    let normals: Vec<Point> = tris.iter().map(normal).collect();
    let mut shared: Vec<SharedEdge> = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();
    for (i, t) in tris.iter().enumerate() {
        for j in 0..3 {
            let (p, q) = (t[j], t[(j + 1) % 3]);
            let (a, b) = (key(&p), key(&q));
            let k = if a < b { a + "|" + &b } else { b + "|" + &a };
            let at = *by_key.entry(k).or_insert_with(|| {
                shared.push(SharedEdge { pts: [p, q], tris: Vec::new() });
                shared.len() - 1
            });
            shared[at].tris.push(i);
        }
    }
    let mut parent: Vec<usize> = (0..tris.len()).collect();
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    for e in &shared {
        if e.tris.len() == 2 {
            let (a, b) = (e.tris[0], e.tris[1]);
            let d = normals[a][0] * normals[b][0] + normals[a][1] * normals[b][1] + normals[a][2] * normals[b][2];
            if d >= smooth {
                let (ra, rb) = (find(&mut parent, a), find(&mut parent, b));
                parent[ra] = rb;
            }
        }
    }
    let mut faces: Vec<Face> = Vec::new();
    let mut group_of_root: HashMap<usize, usize> = HashMap::new();
    let mut face_of = vec![0; tris.len()];
    for i in 0..tris.len() {
        let root = find(&mut parent, i);
        let index = *group_of_root.entry(root).or_insert_with(|| {
            faces.push(Face { id: format!("Face{}", faces.len() + 1), edges: Vec::new(), triangles: Vec::new() });
            faces.len() - 1
        });
        faces[index].triangles.push(tris[i]);
        face_of[i] = index;
    }
    struct Run {
        owners: Vec<usize>,
        segments: Vec<[Point; 2]>,
    }
    let mut runs: Vec<Run> = Vec::new();
    let mut run_of: HashMap<String, usize> = HashMap::new();
    for e in &shared {
        let mut owners: Vec<usize> = Vec::new();
        for &t in &e.tris {
            if !owners.contains(&face_of[t]) {
                owners.push(face_of[t]);
            }
        }
        if e.tris.len() == 2 && owners.len() == 1 {
            continue;
        }
        let mut ids: Vec<&str> = owners.iter().map(|&f| faces[f].id.as_str()).collect();
        ids.sort();
        let k = ids.join("|");
        let at = *run_of.entry(k).or_insert_with(|| {
            runs.push(Run { owners: owners.clone(), segments: Vec::new() });
            runs.len() - 1
        });
        runs[at].segments.push(e.pts);
    }
    let mut edges: Vec<Edge> = Vec::new();
    for run in &runs {
        let segments = &run.segments;
        let mut free: HashSet<usize> = (0..segments.len()).collect();
        let mut at: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, s) in segments.iter().enumerate() {
            for p in s {
                at.entry(key(p)).or_default().push(i);
            }
        }
        for first in 0..segments.len() {
            if !free.remove(&first) {
                continue;
            }
            let mut line: Vec<Point> = segments[first].to_vec();
            for forward in [true, false] {
                loop {
                    let end = if forward { *line.last().unwrap() } else { line[0] };
                    let end_key = key(&end);
                    let next = at.get(&end_key).and_then(|list| list.iter().copied().find(|i| free.contains(i)));
                    let Some(next) = next else { break };
                    free.remove(&next);
                    let s = segments[next];
                    let p = if key(&s[0]) == end_key { s[1] } else { s[0] };
                    if forward {
                        line.push(p);
                    } else {
                        line.insert(0, p);
                    }
                }
            }
            let id = format!("Edge{}", edges.len() + 1);
            for &f in &run.owners {
                faces[f].edges.push(id.clone());
            }
            edges.push(Edge { id, points: line });
        }
    }
    if edges.is_empty() {
        let t = tris[0];
        edges.push(Edge { id: "Edge1".into(), points: vec![t[0], t[1], t[2], t[0]] });
        faces[0].edges.push("Edge1".into());
    }
    Topology { faces, edges }
}

const SHA_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
    0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
    0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
    0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Incremental SHA-256, so large files are hashed while they stream instead of being copied.
pub struct Sha256 {
    h: [u32; 8],
    block: [u8; 64],
    used: usize,
    total: u64,
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256 {
    pub fn new() -> Self {
        Sha256 {
            h: [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19],
            block: [0; 64],
            used: 0,
            total: 0,
        }
    }
    fn compress(h: &mut [u32; 8], chunk: &[u8]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let mut v = *h;
        for i in 0..64 {
            let s1 = v[4].rotate_right(6) ^ v[4].rotate_right(11) ^ v[4].rotate_right(25);
            let ch = (v[4] & v[5]) ^ (!v[4] & v[6]);
            let t1 = v[7].wrapping_add(s1).wrapping_add(ch).wrapping_add(SHA_K[i]).wrapping_add(w[i]);
            let s0 = v[0].rotate_right(2) ^ v[0].rotate_right(13) ^ v[0].rotate_right(22);
            let maj = (v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]);
            let t2 = s0.wrapping_add(maj);
            v = [t1.wrapping_add(t2), v[0], v[1], v[2], v[3].wrapping_add(t1), v[4], v[5], v[6]];
        }
        for i in 0..8 {
            h[i] = h[i].wrapping_add(v[i]);
        }
    }
    pub fn update(&mut self, mut data: &[u8]) {
        self.total = self.total.wrapping_add(data.len() as u64);
        if self.used > 0 {
            let n = (64 - self.used).min(data.len());
            self.block[self.used..self.used + n].copy_from_slice(&data[..n]);
            self.used += n;
            data = &data[n..];
            if self.used < 64 {
                return;
            }
            let block = self.block;
            Self::compress(&mut self.h, &block);
            self.used = 0;
        }
        let whole = data.len() / 64 * 64;
        for chunk in data[..whole].chunks_exact(64) {
            Self::compress(&mut self.h, chunk);
        }
        let rest = &data[whole..];
        self.block[..rest.len()].copy_from_slice(rest);
        self.used = rest.len();
    }
    pub fn hex(mut self) -> String {
        let bits = self.total.wrapping_mul(8);
        let mut tail = vec![0x80u8];
        while (self.used + tail.len()) % 64 != 56 {
            tail.push(0);
        }
        tail.extend_from_slice(&bits.to_be_bytes());
        let total = self.total;
        self.update(&tail);
        self.total = total;
        self.h.iter().map(|x| format!("{x:08x}")).collect()
    }
}

pub fn sha256_hex(data: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(data);
    hash.hex()
}

pub fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let bad = || "stl_base64 must hold the STL bytes".to_string();
    let bytes = text.as_bytes();
    if bytes.len() % 4 != 0 {
        return Err(bad());
    }
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for (n, quad) in bytes.chunks(4).enumerate() {
        let last = n + 1 == bytes.len() / 4;
        let pad = quad.iter().rev().take_while(|&&c| c == b'=').count();
        if pad > 2 || (pad > 0 && !last) {
            return Err(bad());
        }
        let mut acc = 0u32;
        for &c in &quad[..4 - pad] {
            acc = (acc << 6) | value(c).ok_or_else(bad)?;
        }
        acc <<= 6 * pad as u32;
        let chunk = [(acc >> 16) as u8, (acc >> 8) as u8, acc as u8];
        out.extend_from_slice(&chunk[..3 - pad]);
    }
    Ok(out)
}

// ---- JSON boundary (serde_json) ----
use serde_json::{json, Value};

pub fn import_bytes(raw: &[u8], source: &str, unit: &str) -> Result<Value, String> {
    if source.is_empty() || source.chars().count() > 255 {
        return Err("invalid STL display name".into());
    }
    let topo = topology(&read_stl(raw, unit)?);
    let faces: Vec<Value> = topo
        .faces
        .iter()
        .map(|f| json!({"id":f.id,"surface":"STL","edges":f.edges,"triangles_mm":f.triangles}))
        .collect();
    let edges: Vec<Value> = topo.edges.iter().map(|e| json!({"id":e.id,"curve":"STL","points_mm":e.points})).collect();
    // STL joins the project through the same topology contract as a STEP model.
    Ok(json!({"kind":"step_topology","source":source,"sha256":sha256_hex(raw),"deflection_mm":0.01,"faces":faces,"edges":edges}))
}

/// `{"stl_base64", "source", "unit"}` as used by the browser workbench.
pub fn import(request: &Value) -> Result<Value, String> {
    let raw = base64_decode(request["stl_base64"].as_str().ok_or("stl_base64 must hold the STL bytes")?)?;
    import_bytes(
        &raw,
        request["source"].as_str().unwrap_or("model.stl"),
        request["unit"].as_str().unwrap_or("mm"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn digest_and_base64() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let data: Vec<u8> = (0..1000u32).map(|i| (i * 7 % 251) as u8).collect();
        let mut split = Sha256::new();
        for part in data.chunks(37) {
            split.update(part);
        }
        assert_eq!(split.hex(), sha256_hex(&data));
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(base64_decode("aGVsbG8gd29ybGQ=").unwrap(), b"hello world");
        assert!(base64_decode("aGVsbG8*").is_err());
    }
    #[test]
    fn box_has_six_faces_and_twelve_creases() {
        let v = [[0., 0., 0.], [10., 0., 0.], [10., 8., 0.], [0., 8., 0.], [0., 0., 5.], [10., 0., 5.], [10., 8., 5.], [0., 8., 5.]];
        let sides = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)];
        let tris: Vec<Triangle> = sides.iter().map(|&(a, b, c)| [v[a], v[b], v[c]]).collect();
        let topo = topology(&tris);
        assert_eq!(topo.faces.len(), 6);
        assert_eq!(topo.edges.len(), 12);
        assert!(topo.faces.iter().all(|f| f.edges.len() == 4));
    }
    #[test]
    fn ascii_errors() {
        assert!(read_stl(b"solid a\nendsolid a\n", "mm").is_err());
        assert!(read_stl(b"solid a\nfacet normal 0 0 0\nouter loop\nvertex 0 0 x\n", "mm").is_err());
        assert!(read_stl(b"solid a\nendsolid a\n", "cm").is_err());
    }
}
