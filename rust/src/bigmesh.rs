//! Native engine for large triangle meshes: the desktop CLI, MCP and workbench server use it,
//! the browser WebAssembly build does not.
//!
//! An STL file of hundreds of megabytes streams from disk once. Its bytes are hashed on a
//! second thread while facets are parsed and their corners are welded on a 1e-5 mm lattice
//! into an indexed mesh. Smooth regions (neighbouring facets within 30 degrees) become faces
//! and open borders and creases become edges, by the same rules as the small-file importer.
//! The full mesh is cached as a compact binary file keyed by the file digest and unit; the
//! topology document carries per-face statistics and a decimated preview for display and
//! picking, so projects stay small while machining reads the cached mesh.
use crate::{methods::{progress_span, report_progress}, project_store, stl::Sha256, Result};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::hash::{BuildHasherDefault, Hasher};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc};

/// Facets accepted from one file (a 5 GB binary STL).
pub const MAX_FACETS: usize = 100_000_000;
/// Faces in one document; smaller regions merge into the neighbour they share most border with.
pub const MAX_FACES: usize = 4000;
/// Preview triangles for the whole model unless the caller asks for another budget.
pub const PREVIEW_TRIANGLES: usize = 150_000;
const FACE_PREVIEW_LIMIT: usize = 20_000;
const EDGE_POINT_LIMIT: usize = 20_000;
const MAX_EDGES: usize = 20_000;
const FACE_EDGE_LIMIT: usize = 10_000;
const LATTICE: f64 = 1e5;
const CHUNK: usize = 8 << 20;
const MAGIC: &[u8; 8] = b"OJMESH01";

/// A multiplicative hasher for integer keys; the default SipHash is several times slower here.
#[derive(Default)]
pub struct FastHasher(u64);
impl Hasher for FastHasher {
    fn finish(&self) -> u64 {
        let h = self.0.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        h ^ (h >> 29)
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0.rotate_left(5) ^ b as u64).wrapping_mul(0x1000_0000_01B3);
        }
    }
    fn write_u32(&mut self, n: u32) {
        self.0 = (self.0.rotate_left(5) ^ n as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
    fn write_i32(&mut self, n: i32) {
        self.write_u32(n as u32);
    }
    fn write_u64(&mut self, n: u64) {
        self.0 = (self.0.rotate_left(5) ^ n).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    }
    fn write_usize(&mut self, n: usize) {
        self.write_u64(n as u64);
    }
}
pub type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FastHasher>>;
pub type FastSet<K> = HashSet<K, BuildHasherDefault<FastHasher>>;

/// An indexed triangle mesh in millimetres with the face index of every triangle.
pub struct Mesh {
    pub vertices: Vec<[f32; 3]>,
    pub triangles: Vec<[u32; 3]>,
    pub face_of: Vec<u32>,
    pub faces: u32,
}

impl Mesh {
    pub fn corner(&self, t: usize, k: usize) -> [f64; 3] {
        self.vertices[self.triangles[t][k] as usize].map(f64::from)
    }
    pub fn bounds(&self) -> [[f64; 3]; 2] {
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for v in &self.vertices {
            for k in 0..3 {
                lo[k] = lo[k].min(v[k] as f64);
                hi[k] = hi[k].max(v[k] as f64);
            }
        }
        [lo, hi]
    }
}

// ---- Welding ----

/// Open-addressing table from lattice keys to vertex indices.
struct Welder {
    keys: Vec<[i32; 3]>,
    vertices: Vec<[f32; 3]>,
    slots: Vec<u32>,
}

fn lattice_hash(k: &[i32; 3]) -> usize {
    let mut h = (k[0] as u32 as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    h = (h ^ (k[1] as u32 as u64)).wrapping_mul(0xC2B2_AE3D_27D4_EB4F).rotate_left(31);
    h = (h ^ (k[2] as u32 as u64)).wrapping_mul(0x1656_67B1_9E37_79F9);
    (h ^ (h >> 32)) as usize
}

impl Welder {
    fn new() -> Self {
        Welder { keys: Vec::new(), vertices: Vec::new(), slots: vec![u32::MAX; 1 << 16] }
    }
    fn grow(&mut self) {
        let mut slots = vec![u32::MAX; self.slots.len() * 2];
        let mask = slots.len() - 1;
        for (id, k) in self.keys.iter().enumerate() {
            let mut i = lattice_hash(k) & mask;
            while slots[i] != u32::MAX {
                i = (i + 1) & mask;
            }
            slots[i] = id as u32;
        }
        self.slots = slots;
    }
    fn id(&mut self, p: [f32; 3]) -> u32 {
        if self.keys.len() * 2 >= self.slots.len() {
            self.grow();
        }
        let k = p.map(|v| (v as f64 * LATTICE).round() as i32);
        let mask = self.slots.len() - 1;
        let mut i = lattice_hash(&k) & mask;
        loop {
            let s = self.slots[i];
            if s == u32::MAX {
                let id = self.keys.len() as u32;
                self.slots[i] = id;
                self.keys.push(k);
                self.vertices.push(p);
                return id;
            }
            if self.keys[s as usize] == k {
                return s;
            }
            i = (i + 1) & mask;
        }
    }
}

// ---- Streaming STL reader ----

struct Builder {
    scale: f64,
    welder: Welder,
    triangles: Vec<[u32; 3]>,
    facets: usize,
    dropped: usize,
}

impl Builder {
    fn add(&mut self, tri: [[f64; 3]; 3]) -> Result<()> {
        self.facets += 1;
        if self.facets > MAX_FACETS {
            return Err(format!("STL exceeds {MAX_FACETS} facets"));
        }
        let mut ids = [0u32; 3];
        for (i, p) in tri.iter().enumerate() {
            let mut q = [0f32; 3];
            for k in 0..3 {
                let s = p[k] * self.scale;
                if !s.is_finite() || s.abs() > 10000.0 {
                    return Err("STL coordinate out of range".into());
                }
                q[k] = s as f32;
            }
            ids[i] = self.welder.id(q);
        }
        if ids[0] == ids[1] || ids[1] == ids[2] || ids[0] == ids[2] {
            self.dropped += 1;
        } else {
            self.triangles.push(ids);
        }
        Ok(())
    }
}

#[derive(PartialEq)]
enum Ascii {
    Solid,
    FacetOrEnd,
    Loop,
    Vertex(usize),
    EndLoop,
    EndFacet,
}

struct Parser {
    file_len: u64,
    binary: Option<bool>,
    seen: u64,
    carry: Vec<u8>,
    line: usize,
    state: Ascii,
    corner: [[f64; 3]; 3],
}

fn starts_word(line: &str, word: &str) -> bool {
    line.len() > word.len()
        && line.is_char_boundary(word.len())
        && line[..word.len()].eq_ignore_ascii_case(word)
        && line[word.len()..].chars().next().is_some_and(char::is_whitespace)
}
fn keyword(line: &str, word: &str) -> bool {
    line.eq_ignore_ascii_case(word) || starts_word(line, word)
}

impl Parser {
    fn feed(&mut self, mut data: &[u8], out: &mut Builder) -> Result<()> {
        if self.binary.is_none() {
            self.carry.extend_from_slice(data);
            if self.carry.len() < 84 && (self.seen + data.len() as u64) < self.file_len {
                self.seen += data.len() as u64;
                return Ok(());
            }
            let head = std::mem::take(&mut self.carry);
            let count = if head.len() >= 84 { u32::from_le_bytes([head[80], head[81], head[82], head[83]]) as u64 } else { u64::MAX };
            let binary = head.len() >= 84 && 84 + 50 * count == self.file_len;
            self.binary = Some(binary);
            self.seen = 0;
            if binary {
                self.seen = 84;
                return self.records(&head[84..], out);
            }
            return self.text(&head, out);
        }
        if self.binary == Some(true) {
            return self.records(data, out);
        }
        if !self.carry.is_empty() {
            // Finish the partial line left by the previous chunk.
            let Some(end) = data.iter().position(|&c| c == b'\n' || c == b'\r') else {
                self.carry.extend_from_slice(data);
                return Ok(());
            };
            let mut line = std::mem::take(&mut self.carry);
            line.extend_from_slice(&data[..end]);
            self.text_line(&line, out)?;
            data = &data[end..];
        }
        self.text(data, out)
    }
    fn records(&mut self, data: &[u8], out: &mut Builder) -> Result<()> {
        let mut data = data;
        if !self.carry.is_empty() {
            let need = 50 - self.carry.len();
            if data.len() < need {
                self.carry.extend_from_slice(data);
                return Ok(());
            }
            let mut rec = std::mem::take(&mut self.carry);
            rec.extend_from_slice(&data[..need]);
            Self::record(&rec, out)?;
            data = &data[need..];
        }
        let whole = data.len() / 50 * 50;
        for rec in data[..whole].chunks_exact(50) {
            Self::record(rec, out)?;
        }
        self.carry.extend_from_slice(&data[whole..]);
        Ok(())
    }
    fn record(rec: &[u8], out: &mut Builder) -> Result<()> {
        let mut tri = [[0.0; 3]; 3];
        for (i, p) in tri.iter_mut().enumerate() {
            for (k, v) in p.iter_mut().enumerate() {
                let at = 12 + 12 * i + 4 * k;
                *v = f32::from_le_bytes([rec[at], rec[at + 1], rec[at + 2], rec[at + 3]]) as f64;
            }
        }
        out.add(tri)
    }
    fn text(&mut self, data: &[u8], out: &mut Builder) -> Result<()> {
        let mut start = 0;
        for (i, &c) in data.iter().enumerate() {
            if c == b'\n' || c == b'\r' {
                if i > start {
                    self.text_line(&data[start..i], out)?;
                }
                start = i + 1;
            }
        }
        self.carry.extend_from_slice(&data[start..]);
        Ok(())
    }
    fn text_line(&mut self, raw: &[u8], out: &mut Builder) -> Result<()> {
        let text = std::str::from_utf8(raw).map_err(|_| "STL is neither binary nor UTF-8 ASCII")?;
        let line = text.trim();
        if line.is_empty() {
            return Ok(());
        }
        self.line += 1;
        let bad = || format!("ASCII STL line {} is malformed", self.line);
        let words: Vec<&str> = line.split_whitespace().collect();
        self.state = match self.state {
            Ascii::Solid if keyword(line, "solid") => Ascii::FacetOrEnd,
            Ascii::FacetOrEnd if starts_word(line, "facet") => {
                if !(words.len() == 5 && words[0].eq_ignore_ascii_case("facet") && words[1].eq_ignore_ascii_case("normal")) {
                    return Err(bad());
                }
                Ascii::Loop
            }
            Ascii::FacetOrEnd if keyword(line, "endsolid") => Ascii::Solid,
            Ascii::Loop if words.len() == 2 && words[0].eq_ignore_ascii_case("outer") && words[1].eq_ignore_ascii_case("loop") => Ascii::Vertex(0),
            Ascii::Vertex(i) if words.len() == 4 && words[0].eq_ignore_ascii_case("vertex") => {
                for k in 0..3 {
                    self.corner[i][k] = words[k + 1]
                        .parse::<f64>()
                        .map_err(|_| format!("ASCII STL line {} has an invalid number", self.line))?;
                }
                if i == 2 { Ascii::EndLoop } else { Ascii::Vertex(i + 1) }
            }
            Ascii::EndLoop if line.eq_ignore_ascii_case("endloop") => Ascii::EndFacet,
            Ascii::EndFacet if line.eq_ignore_ascii_case("endfacet") => {
                out.add(self.corner)?;
                Ascii::FacetOrEnd
            }
            _ => return Err(bad()),
        };
        Ok(())
    }
    fn finish(&mut self, out: &mut Builder) -> Result<()> {
        if self.binary == Some(true) {
            return if self.carry.is_empty() { Ok(()) } else { Err("binary STL ends inside a facet".into()) };
        }
        if !self.carry.is_empty() {
            let line = std::mem::take(&mut self.carry);
            self.text_line(&line, out)?;
        }
        if self.state != Ascii::Solid {
            return Err(format!("ASCII STL line {} is malformed", self.line + 1));
        }
        Ok(())
    }
}

/// What reading a file produced: the welded mesh (no faces yet) and the source digest.
pub struct ReadMesh {
    pub mesh: Mesh,
    pub sha256: String,
    pub bytes: u64,
    pub facets: usize,
    pub dropped: usize,
}

fn read_full(file: &mut File, buf: &mut [u8]) -> Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match file.read(&mut buf[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(n)
}

/// Stream an STL file into an indexed mesh, hashing it on a second thread.
pub fn read(path: &Path, unit: &str) -> Result<ReadMesh> {
    let scale = match unit {
        "mm" => 1.0,
        "inch" => 25.4,
        _ => return Err("STL unit must be mm or inch".into()),
    };
    let mut file = File::open(path).map_err(|e| format!("cannot open STL: {e}"))?;
    let file_len = file.metadata().map_err(|e| e.to_string())?.len();
    if file_len == 0 {
        return Err("STL must be a non-empty file".into());
    }
    let mut builder = Builder { scale, welder: Welder::new(), triangles: Vec::new(), facets: 0, dropped: 0 };
    let mut parser = Parser { file_len, binary: None, seen: 0, carry: Vec::new(), line: 0, state: Ascii::Solid, corner: [[0.0; 3]; 3] };
    let (tx, rx) = mpsc::sync_channel::<Arc<Vec<u8>>>(4);
    let (digest, parsed) = std::thread::scope(|scope| {
        let hasher = scope.spawn(move || {
            let mut hash = Sha256::new();
            for chunk in rx {
                hash.update(&chunk);
            }
            hash.hex()
        });
        let mut done = 0u64;
        let parsed = (|| -> Result<()> {
            loop {
                let mut buf = vec![0u8; CHUNK];
                let n = read_full(&mut file, &mut buf)?;
                if n == 0 {
                    break;
                }
                buf.truncate(n);
                let buf = Arc::new(buf);
                tx.send(buf.clone()).map_err(|_| "STL hashing stopped")?;
                parser.feed(&buf, &mut builder)?;
                done += n as u64;
                report_progress("read", done as f64, file_len as f64);
            }
            parser.finish(&mut builder)
        })();
        drop(tx);
        (hasher.join().unwrap_or_default(), parsed)
    });
    parsed?;
    if builder.triangles.is_empty() {
        return Err("STL has no facets".into());
    }
    let n = builder.triangles.len();
    Ok(ReadMesh {
        mesh: Mesh { vertices: builder.welder.vertices, triangles: builder.triangles, face_of: vec![0; n], faces: 0 },
        sha256: digest,
        bytes: file_len,
        facets: builder.facets,
        dropped: builder.dropped,
    })
}

// ---- Faces and edges ----

fn unit_normal(m: &Mesh, t: usize) -> [f32; 3] {
    let [a, b, c] = [m.corner(t, 0), m.corner(t, 1), m.corner(t, 2)];
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    let l = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    if l == 0.0 {
        [0.0; 3]
    } else {
        [(n[0] / l) as f32, (n[1] / l) as f32, (n[2] / l) as f32]
    }
}

fn area(m: &Mesh, t: usize) -> f64 {
    let [a, b, c] = [m.corner(t, 0), m.corner(t, 1), m.corner(t, 2)];
    let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let w = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    0.5 * (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt()
}

/// Triangles around each vertex, in ascending triangle order.
struct Incidence {
    start: Vec<u32>,
    tris: Vec<u32>,
}

impl Incidence {
    fn new(m: &Mesh) -> Self {
        let mut start = vec![0u32; m.vertices.len() + 1];
        for t in &m.triangles {
            for &v in t {
                start[v as usize + 1] += 1;
            }
        }
        for i in 0..m.vertices.len() {
            start[i + 1] += start[i];
        }
        let mut fill = start.clone();
        let mut tris = vec![0u32; 3 * m.triangles.len()];
        for (i, t) in m.triangles.iter().enumerate() {
            for &v in t {
                tris[fill[v as usize] as usize] = i as u32;
                fill[v as usize] += 1;
            }
        }
        Incidence { start, tris }
    }
    /// The other triangles on edge (a, b) of triangle t, ascending.
    fn others(&self, m: &Mesh, t: u32, a: u32, b: u32, out: &mut Vec<u32>) {
        out.clear();
        for &u in &self.tris[self.start[a as usize] as usize..self.start[a as usize + 1] as usize] {
            if u != t && m.triangles[u as usize].contains(&b) {
                out.push(u);
            }
        }
    }
}

fn find(parent: &mut [u32], mut i: u32) -> u32 {
    while parent[i as usize] != i {
        let p = parent[parent[i as usize] as usize];
        parent[i as usize] = p;
        i = p;
    }
    i
}

/// Summary of segmentation, reported in the topology document.
pub struct Segmented {
    pub merged_regions: usize,
}

/// Group triangles into smooth faces and number them by first triangle, as the small importer does.
fn segment(m: &mut Mesh, inc: &Incidence) -> Segmented {
    let smooth = 30f32.to_radians().cos();
    let n = m.triangles.len();
    let normals: Vec<[f32; 3]> = (0..n).map(|t| unit_normal(m, t)).collect();
    let mut parent: Vec<u32> = (0..n as u32).collect();
    let mut others = Vec::new();
    for t in 0..n {
        let tri = m.triangles[t];
        for j in 0..3 {
            inc.others(m, t as u32, tri[j], tri[(j + 1) % 3], &mut others);
            if others.len() == 1 && others[0] > t as u32 {
                let u = others[0] as usize;
                let (p, q) = (normals[t], normals[u]);
                let d = p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
                // A zero-area sliver has no direction of its own and joins its neighbour.
                if d >= smooth || p == [0.0; 3] || q == [0.0; 3] {
                    let (ra, rb) = (find(&mut parent, t as u32), find(&mut parent, u as u32));
                    if ra != rb {
                        parent[ra as usize] = rb;
                    }
                }
            }
        }
        if t % (1 << 20) == 0 {
            report_progress("faces", t as f64, n as f64);
        }
    }
    drop(normals);
    let mut region: Vec<u32> = (0..n as u32).map(|t| find(&mut parent, t)).collect();
    drop(parent);
    let mut roots: FastMap<u32, u32> = FastMap::default();
    for r in region.iter_mut() {
        let k = roots.len() as u32;
        *r = *roots.entry(*r).or_insert(k);
    }
    let mut count = roots.len();
    drop(roots);
    let mut merged = 0;
    if count > MAX_FACES {
        merged = merge_regions(m, inc, &mut region, count);
        count -= merged;
    }
    // Renumber by first triangle.
    let mut number: FastMap<u32, u32> = FastMap::default();
    for t in 0..n {
        let k = number.len() as u32;
        m.face_of[t] = *number.entry(region[t]).or_insert(k);
    }
    debug_assert_eq!(number.len(), count);
    m.faces = number.len() as u32;
    Segmented { merged_regions: merged }
}

/// Merge the smallest regions into the neighbour they share most border with until at most
/// MAX_FACES remain. Returns how many regions were merged away.
fn merge_regions(m: &Mesh, inc: &Incidence, region: &mut [u32], count: usize) -> usize {
    let mut size = vec![0u64; count];
    for &r in region.iter() {
        size[r as usize] += 1;
    }
    let mut shared: Vec<FastMap<u32, u32>> = (0..count).map(|_| FastMap::default()).collect();
    let mut others = Vec::new();
    for t in 0..m.triangles.len() {
        let tri = m.triangles[t];
        for j in 0..3 {
            inc.others(m, t as u32, tri[j], tri[(j + 1) % 3], &mut others);
            for &u in &others {
                if u > t as u32 {
                    let (a, b) = (region[t], region[u as usize]);
                    if a != b {
                        *shared[a as usize].entry(b).or_insert(0) += 1;
                        *shared[b as usize].entry(a).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    let mut into: Vec<u32> = (0..count as u32).collect();
    let mut heap: std::collections::BinaryHeap<std::cmp::Reverse<(u64, u32)>> =
        (0..count as u32).map(|r| std::cmp::Reverse((size[r as usize], r))).collect();
    let mut alive = count;
    let mut merged = 0;
    while alive > MAX_FACES {
        let Some(std::cmp::Reverse((s, r))) = heap.pop() else { break };
        if into[r as usize] != r || size[r as usize] != s {
            continue;
        }
        let neighbours = std::mem::take(&mut shared[r as usize]);
        let best = neighbours
            .iter()
            .map(|(&q, &c)| (find(&mut into, q), c))
            .filter(|&(q, _)| q != r)
            .max_by_key(|&(q, c)| (c, std::cmp::Reverse(q)));
        let Some((target, _)) = best else {
            continue; // an isolated shell stays a face of its own
        };
        into[r as usize] = target;
        size[target as usize] += size[r as usize];
        for (q, c) in neighbours {
            let q = find(&mut into, q);
            if q != target {
                *shared[target as usize].entry(q).or_insert(0) += c;
                if let Some(back) = shared[q as usize].remove(&r) {
                    *shared[q as usize].entry(target).or_insert(0) += back;
                }
            }
        }
        shared[target as usize].remove(&r);
        heap.push(std::cmp::Reverse((size[target as usize], target)));
        alive -= 1;
        merged += 1;
    }
    for r in region.iter_mut() {
        *r = find(&mut into, *r);
    }
    merged
}

/// Border and crease polylines, as vertex index chains, with the faces they bound.
pub struct EdgeRun {
    pub owners: Vec<u32>,
    pub chains: Vec<Vec<u32>>,
}

fn edge_runs(m: &Mesh, inc: &Incidence) -> Vec<EdgeRun> {
    let mut runs: Vec<(Vec<u32>, Vec<[u32; 2]>)> = Vec::new();
    let mut run_of: FastMap<Vec<u32>, usize> = FastMap::default();
    let mut others = Vec::new();
    let mut owners = Vec::new();
    for t in 0..m.triangles.len() {
        let tri = m.triangles[t];
        for j in 0..3 {
            let (a, b) = (tri[j], tri[(j + 1) % 3]);
            inc.others(m, t as u32, a, b, &mut others);
            if others.iter().any(|&u| u < t as u32) {
                continue; // each edge is handled at its first triangle
            }
            owners.clear();
            owners.push(m.face_of[t]);
            for &u in &others {
                let f = m.face_of[u as usize];
                if !owners.contains(&f) {
                    owners.push(f);
                }
            }
            if others.len() == 1 && owners.len() == 1 {
                continue;
            }
            let mut key = owners.clone();
            key.sort_unstable();
            let at = *run_of.entry(key).or_insert_with(|| {
                runs.push((owners.clone(), Vec::new()));
                runs.len() - 1
            });
            runs[at].1.push([a, b]);
        }
    }
    runs.into_iter()
        .map(|(owners, segments)| {
            let mut at: FastMap<u32, Vec<u32>> = FastMap::default();
            for (i, s) in segments.iter().enumerate() {
                for &p in s {
                    at.entry(p).or_default().push(i as u32);
                }
            }
            let mut free = vec![true; segments.len()];
            let mut chains = Vec::new();
            for first in 0..segments.len() {
                if !free[first] {
                    continue;
                }
                free[first] = false;
                let mut line: VecDeque<u32> = segments[first].iter().copied().collect();
                for forward in [true, false] {
                    loop {
                        let end = if forward { *line.back().unwrap() } else { line[0] };
                        let next = at.get(&end).and_then(|list| list.iter().copied().find(|&i| free[i as usize]));
                        let Some(next) = next else { break };
                        free[next as usize] = false;
                        let s = segments[next as usize];
                        let p = if s[0] == end { s[1] } else { s[0] };
                        if forward {
                            line.push_back(p);
                        } else {
                            line.push_front(p);
                        }
                    }
                }
                chains.push(line.into_iter().collect());
            }
            EdgeRun { owners, chains }
        })
        .collect()
}

/// Douglas-Peucker simplification that keeps both ends (closed loops stay closed).
fn simplify(points: &[[f64; 3]], tol: f64) -> Vec<[f64; 3]> {
    if points.len() <= 2 {
        return points.to_vec();
    }
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[points.len() - 1] = true;
    let mut stack = vec![(0usize, points.len() - 1)];
    while let Some((i, j)) = stack.pop() {
        if j <= i + 1 {
            continue;
        }
        let (a, b) = (points[i], points[j]);
        let d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        let ll = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
        let (mut worst, mut at) = (-1.0, i);
        for (k, p) in points.iter().enumerate().take(j).skip(i + 1) {
            let w = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
            let s = if ll > 0.0 { ((w[0] * d[0] + w[1] * d[1] + w[2] * d[2]) / ll).clamp(0.0, 1.0) } else { 0.0 };
            let e = [w[0] - s * d[0], w[1] - s * d[1], w[2] - s * d[2]];
            let dist = (e[0] * e[0] + e[1] * e[1] + e[2] * e[2]).sqrt();
            if dist > worst {
                worst = dist;
                at = k;
            }
        }
        if worst > tol {
            keep[at] = true;
            stack.push((i, at));
            stack.push((at, j));
        }
    }
    points.iter().zip(keep).filter(|(_, k)| *k).map(|(p, _)| *p).collect()
}

// ---- Preview ----

fn round6(v: f64) -> f64 {
    let r = (v * 1e6).round() / 1e6;
    if r == 0.0 { 0.0 } else { r }
}

/// Decimate one face by vertex clustering on a cubic lattice of cell `s`.
fn cluster(m: &Mesh, tris: &[u32], s: f64, origin: [f64; 3]) -> Vec<[[f64; 3]; 3]> {
    let mut cell_of: FastMap<[i32; 3], u32> = FastMap::default();
    let mut sums: Vec<[f64; 4]> = Vec::new();
    let mut vertex_cell: FastMap<u32, u32> = FastMap::default();
    let mut out_tris: Vec<[u32; 3]> = Vec::new();
    let mut seen: FastSet<[u32; 3]> = FastSet::default();
    for &t in tris {
        let mut c = [0u32; 3];
        for k in 0..3 {
            let v = m.triangles[t as usize][k];
            c[k] = *vertex_cell.entry(v).or_insert_with(|| {
                let p = m.vertices[v as usize].map(f64::from);
                let key = [0, 1, 2].map(|i| ((p[i] - origin[i]) / s).floor() as i32);
                let id = *cell_of.entry(key).or_insert_with(|| {
                    sums.push([0.0; 4]);
                    sums.len() as u32 - 1
                });
                let acc = &mut sums[id as usize];
                acc[0] += p[0];
                acc[1] += p[1];
                acc[2] += p[2];
                acc[3] += 1.0;
                id
            });
        }
        if c[0] == c[1] || c[1] == c[2] || c[0] == c[2] {
            continue;
        }
        let mut key = c;
        key.sort_unstable();
        if seen.insert(key) {
            out_tris.push(c);
        }
    }
    let at = |i: u32| {
        let a = sums[i as usize];
        [round6(a[0] / a[3]), round6(a[1] / a[3]), round6(a[2] / a[3])]
    };
    out_tris.into_iter().map(|c| [at(c[0]), at(c[1]), at(c[2])]).collect()
}

fn face_preview(m: &Mesh, tris: &[u32], face_area: f64, budget: usize, origin: [f64; 3]) -> Vec<[[f64; 3]; 3]> {
    let exact = |t: &u32| [0, 1, 2].map(|k| m.corner(*t as usize, k).map(round6));
    if tris.len() <= budget {
        return tris.iter().map(exact).collect();
    }
    let mut s = (2.0 * face_area / budget as f64).sqrt().max(1e-4);
    for _ in 0..8 {
        let out = cluster(m, tris, s, origin);
        if !out.is_empty() && out.len() <= FACE_PREVIEW_LIMIT && out.len() as f64 <= 1.3 * budget as f64 {
            return out;
        }
        if out.is_empty() {
            break;
        }
        s *= (out.len() as f64 / budget as f64).sqrt().max(1.1) * 1.05;
    }
    // A face too small for the lattice keeps its largest original triangles.
    let mut by_area: Vec<u32> = tris.to_vec();
    by_area.sort_by(|a, b| area(m, *b as usize).total_cmp(&area(m, *a as usize)));
    by_area.truncate(budget.clamp(1, 64));
    by_area.iter().map(exact).collect()
}

// ---- Cache ----

fn cache_dir() -> Result<PathBuf> {
    Ok(project_store::data_directory()?.join("meshes"))
}

/// The cache key of an imported mesh: its source digest and the unit it was read in.
pub fn cache_key(sha256: &str, unit: &str) -> String {
    format!("{sha256}-{unit}")
}

fn cache_path(key: &str) -> Result<PathBuf> {
    let (digest, unit) = key.rsplit_once('-').ok_or("invalid mesh cache key")?;
    if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) || !matches!(unit, "mm" | "inch") {
        return Err("invalid mesh cache key".into());
    }
    Ok(cache_dir()?.join(format!("{key}.ojm")))
}

fn write_cache(m: &Mesh, key: &str) -> Result<()> {
    let path = cache_path(key)?;
    let size = 8 + 4 + 4 + 8 + 8 + 48 + 12 * m.vertices.len() as u64 + 16 * m.triangles.len() as u64;
    if std::fs::metadata(&path).is_ok_and(|meta| meta.len() == size) {
        return Ok(());
    }
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut w = BufWriter::with_capacity(1 << 20, File::create(&tmp)?);
        w.write_all(MAGIC)?;
        w.write_all(&1u32.to_le_bytes())?;
        w.write_all(&m.faces.to_le_bytes())?;
        w.write_all(&(m.vertices.len() as u64).to_le_bytes())?;
        w.write_all(&(m.triangles.len() as u64).to_le_bytes())?;
        for v in m.bounds().iter().flatten() {
            w.write_all(&v.to_le_bytes())?;
        }
        for v in &m.vertices {
            for c in v {
                w.write_all(&c.to_le_bytes())?;
            }
        }
        for t in &m.triangles {
            for c in t {
                w.write_all(&c.to_le_bytes())?;
            }
        }
        for f in &m.face_of {
            w.write_all(&f.to_le_bytes())?;
        }
        w.into_inner().map_err(|e| e.into_error())?.sync_all()
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("cannot write mesh cache: {e}"));
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("cannot publish mesh cache: {e}"))
}

/// Load a cached mesh by the key an import reported.
pub fn load(key: &str) -> Result<Mesh> {
    let path = cache_path(key)?;
    let file = File::open(&path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!("mesh {key} is not in the local cache; import the STL again")
        } else {
            e.to_string()
        }
    })?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut r = BufReader::with_capacity(1 << 20, file);
    let bad = || "corrupt mesh cache".to_string();
    let mut head = [0u8; 80];
    r.read_exact(&mut head).map_err(|_| bad())?;
    if &head[..8] != MAGIC || u32::from_le_bytes(head[8..12].try_into().unwrap()) != 1 {
        return Err(bad());
    }
    let faces = u32::from_le_bytes(head[12..16].try_into().unwrap());
    let nv = u64::from_le_bytes(head[16..24].try_into().unwrap());
    let nt = u64::from_le_bytes(head[24..32].try_into().unwrap());
    if 80 + 12 * nv + 16 * nt != len || nt as usize > MAX_FACETS || nv > 3 * nt {
        return Err(bad());
    }
    let mut buf = vec![0u8; 12 * nv as usize];
    r.read_exact(&mut buf).map_err(|_| bad())?;
    let f = |b: &[u8], i: usize| f32::from_le_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]]);
    let vertices: Vec<[f32; 3]> = (0..nv as usize).map(|i| [f(&buf, 3 * i), f(&buf, 3 * i + 1), f(&buf, 3 * i + 2)]).collect();
    let mut buf = vec![0u8; 12 * nt as usize];
    r.read_exact(&mut buf).map_err(|_| bad())?;
    let u = |b: &[u8], i: usize| u32::from_le_bytes([b[4 * i], b[4 * i + 1], b[4 * i + 2], b[4 * i + 3]]);
    let triangles: Vec<[u32; 3]> = (0..nt as usize).map(|i| [u(&buf, 3 * i), u(&buf, 3 * i + 1), u(&buf, 3 * i + 2)]).collect();
    if triangles.iter().flatten().any(|&v| v as u64 >= nv) {
        return Err(bad());
    }
    let mut buf = vec![0u8; 4 * nt as usize];
    r.read_exact(&mut buf).map_err(|_| bad())?;
    let face_of: Vec<u32> = (0..nt as usize).map(|i| u(&buf, i)).collect();
    if face_of.iter().any(|&x| x >= faces) {
        return Err(bad());
    }
    Ok(Mesh { vertices, triangles, face_of, faces })
}

// ---- Import ----

pub struct Options {
    pub unit: String,
    pub preview_triangles: usize,
    pub cache: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options { unit: "mm".into(), preview_triangles: PREVIEW_TRIANGLES, cache: true }
    }
}

fn bounds_of(points: impl Iterator<Item = [f64; 3]>) -> [[f64; 3]; 2] {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for p in points {
        for k in 0..3 {
            lo[k] = lo[k].min(p[k]);
            hi[k] = hi[k].max(p[k]);
        }
    }
    [lo.map(round6), hi.map(round6)]
}

/// Build the topology document of an already segmented mesh.
pub fn document(m: &Mesh, source: &str, sha256: &str, options: &Options, extra: Value) -> Value {
    let inc = Incidence::new(m);
    // Edge runs take about the first third; the preview reports below then fill the rest.
    let runs = progress_span(0.0, 0.3, || {
        report_progress("edges", 0.0, 1.0);
        edge_runs(m, &inc)
    });
    drop(inc);
    let nf = m.faces as usize;
    let mut face_tris: Vec<Vec<u32>> = vec![Vec::new(); nf];
    for (t, &f) in m.face_of.iter().enumerate() {
        face_tris[f as usize].push(t as u32);
    }
    let names: Vec<String> = (1..=nf).map(|i| format!("Face{i}")).collect();
    let mut face_edges: Vec<Vec<String>> = vec![Vec::new(); nf];
    let mut edges = Vec::new();
    let mut truncated = 0usize;
    for run in &runs {
        for chain in &run.chains {
            if edges.len() >= MAX_EDGES {
                truncated += 1;
                continue;
            }
            let pts: Vec<[f64; 3]> = chain.iter().map(|&v| m.vertices[v as usize].map(f64::from)).collect();
            let mut tol = 0.002;
            let mut line = simplify(&pts, tol);
            while line.len() > EDGE_POINT_LIMIT {
                tol *= 2.0;
                line = simplify(&pts, tol);
            }
            let id = format!("Edge{}", edges.len() + 1);
            for &f in &run.owners {
                if face_edges[f as usize].len() < FACE_EDGE_LIMIT {
                    face_edges[f as usize].push(id.clone());
                }
            }
            edges.push(json!({"id": id, "curve": "STL", "points_mm": line.iter().map(|p| p.map(round6)).collect::<Vec<_>>()}));
        }
    }
    if edges.is_empty() {
        let t: Vec<[f64; 3]> = (0..3).map(|k| m.corner(0, k).map(round6)).collect();
        edges.push(json!({"id": "Edge1", "curve": "STL", "points_mm": [t[0], t[1], t[2], t[0]]}));
        face_edges[m.face_of[0] as usize].push("Edge1".into());
    }
    report_progress("preview", 0.0, nf as f64);
    let areas: Vec<f64> = face_tris.iter().map(|ts| ts.iter().map(|&t| area(m, t as usize)).sum()).collect();
    let total: f64 = areas.iter().sum::<f64>().max(1e-12);
    let bounds = m.bounds();
    let origin = bounds[0];
    let mut preview_count = 0usize;
    let mut faces = Vec::with_capacity(nf);
    for f in 0..nf {
        let budget = ((options.preview_triangles as f64 * areas[f] / total).round() as usize).clamp(64, FACE_PREVIEW_LIMIT);
        let preview = face_preview(m, &face_tris[f], areas[f], budget, origin);
        preview_count += preview.len();
        let box_ = bounds_of(face_tris[f].iter().flat_map(|&t| (0..3).map(move |k| m.corner(t as usize, k))));
        faces.push(json!({
            "id": names[f], "surface": "STL", "edges": face_edges[f], "triangles_mm": preview,
            "triangle_count": face_tris[f].len(), "area_mm2": round6(areas[f]), "bounds_mm": box_,
        }));
        if f % 64 == 0 {
            report_progress("preview", f as f64, nf as f64);
        }
    }
    let mut info = json!({
        "cache": cache_key(sha256, &options.unit), "unit": options.unit,
        "triangles": m.triangles.len(), "vertices": m.vertices.len(), "faces": nf,
        "bounds_mm": [bounds[0].map(round6), bounds[1].map(round6)],
        "preview_triangles": preview_count, "edges_truncated": truncated,
    });
    if let (Some(info), Some(extra)) = (info.as_object_mut(), extra.as_object()) {
        info.extend(extra.clone());
    }
    json!({"kind": "step_topology", "source": source, "sha256": sha256, "deflection_mm": 0.01, "mesh": info, "faces": faces, "edges": edges})
}

/// Import a large STL file: read, segment, cache the mesh and return its topology document.
pub fn import_file(path: &Path, source: &str, options: &Options) -> Result<Value> {
    if source.is_empty() || source.chars().count() > 255 {
        return Err("invalid STL display name".into());
    }
    // Shares of the import: reading and welding, face regions, the cache file, the preview.
    let read = progress_span(0.0, 0.45, || read(path, &options.unit))?;
    let mut mesh = read.mesh;
    report_progress("weld", 1.0, 1.0);
    let seg = progress_span(0.45, 0.7, || {
        let inc = Incidence::new(&mesh);
        segment(&mut mesh, &inc)
    });
    if options.cache {
        progress_span(0.7, 0.8, || {
            report_progress("write", 0.0, 1.0);
            write_cache(&mesh, &cache_key(&read.sha256, &options.unit))
        })?;
    }
    let extra = json!({"bytes": read.bytes, "facets": read.facets, "dropped_degenerate": read.dropped, "merged_regions": seg.merged_regions});
    Ok(progress_span(0.8, 1.0, || document(&mesh, source, &read.sha256, options, extra)))
}

// ---- STEP and IGES tessellations ----

const FACET_MAGIC: &[u8; 8] = b"OJFACET1";

/// Hashes every byte it reads, so the cache key follows the tessellation itself.
struct HashRead<R> {
    inner: R,
    sha: Sha256,
}

impl<R: Read> Read for HashRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.sha.update(&buf[..n]);
        Ok(n)
    }
}

/// Read the facet file the CAD reader writes beside a topology whose tessellation exceeds the
/// inline limits: per face its number, vertex and triangle counts, float32 corners and uint32
/// indices, ended by face number 0. Faces keep the reader's numbering, so `FaceN` is face N-1.
fn read_facets(path: &Path, faces: usize) -> Result<(Mesh, String)> {
    let file = File::open(path).map_err(|e| format!("cannot read CAD facets: {e}"))?;
    let mut r = HashRead { inner: BufReader::with_capacity(1 << 20, file), sha: Sha256::new() };
    let bad = |what: &str| format!("invalid CAD facet file: {what}");
    let mut word = [0u8; 8];
    r.read_exact(&mut word).map_err(|_| bad("header"))?;
    if &word != FACET_MAGIC {
        return Err(bad("header"));
    }
    let mut m = Mesh { vertices: Vec::new(), triangles: Vec::new(), face_of: Vec::new(), faces: faces as u32 };
    let mut seen = vec![false; faces];
    let mut buf = Vec::new();
    loop {
        let mut head = [0u8; 4];
        r.read_exact(&mut head).map_err(|_| bad("truncated"))?;
        let number = u32::from_le_bytes(head) as usize;
        if number == 0 {
            break;
        }
        let mut counts = [0u8; 8];
        r.read_exact(&mut counts).map_err(|_| bad("truncated"))?;
        let nv = u32::from_le_bytes(counts[..4].try_into().unwrap()) as usize;
        let nt = u32::from_le_bytes(counts[4..].try_into().unwrap()) as usize;
        if number > faces || seen[number - 1] {
            return Err(bad("face numbering"));
        }
        seen[number - 1] = true;
        if m.triangles.len() + nt > MAX_FACETS || nv > 3 * nt {
            return Err("CAD tessellation exceeds 100,000,000 facets".into());
        }
        let base = m.vertices.len();
        if base + nv > u32::MAX as usize {
            return Err(bad("vertex count"));
        }
        buf.resize(12 * nv, 0);
        r.read_exact(&mut buf).map_err(|_| bad("truncated"))?;
        for c in buf.chunks_exact(12) {
            let v = [0, 1, 2].map(|k| f32::from_le_bytes(c[4 * k..4 * k + 4].try_into().unwrap()));
            if !v.iter().all(|x| x.is_finite()) {
                return Err(bad("non-finite vertex"));
            }
            m.vertices.push(v);
        }
        buf.resize(12 * nt, 0);
        r.read_exact(&mut buf).map_err(|_| bad("truncated"))?;
        for c in buf.chunks_exact(12) {
            let t = [0, 1, 2].map(|k| u32::from_le_bytes(c[4 * k..4 * k + 4].try_into().unwrap()) as usize);
            if t.iter().any(|&k| k >= nv) {
                return Err(bad("corner index"));
            }
            if t[0] == t[1] || t[1] == t[2] || t[0] == t[2] {
                continue;
            }
            m.triangles.push(t.map(|k| (base + k) as u32));
            m.face_of.push(number as u32 - 1);
        }
        report_progress("facets", number as f64, faces as f64);
    }
    let mut rest = [0u8; 1];
    if r.read(&mut rest).map_err(|e| e.to_string())? != 0 {
        return Err(bad("trailing data"));
    }
    if seen.iter().any(|s| !s) || m.triangles.is_empty() {
        return Err(bad("missing faces"));
    }
    Ok((m, r.sha.hex()))
}

/// Display-only tessellation has a total budget, independent of the per-face
/// limit for editable projects. A single curved face can use the full budget.
/// For larger models retain the bounded preview and report the simplification.
pub fn display_cad_mesh(mut cad: Value, facets: &Path) -> Result<Value> {
    let faces = cad["faces"].as_array_mut().filter(|f| !f.is_empty()).ok_or("CAD topology has no faces")?;
    if faces.iter().all(|f| f["triangles_mm"].as_array().is_some_and(|t| !t.is_empty())) {
        return Ok(cad);
    }
    let nf = faces.len();
    let (mesh, _) = read_facets(facets, nf)?;
    if mesh.triangles.len() <= PREVIEW_TRIANGLES {
        let mut triangles = vec![Vec::new(); nf];
        for (t, &face) in mesh.face_of.iter().enumerate() {
            let tri = [0, 1, 2].map(|k| mesh.corner(t, k).map(round6));
            triangles[face as usize].push(json!(tri));
        }
        for (face, tris) in faces.iter_mut().zip(triangles) {
            face["triangles_mm"] = Value::Array(tris);
        }
        return Ok(cad);
    }
    let planar = faces.iter().map(|f| f["surface"] == "Part::GeomPlane").collect::<Vec<_>>();
    let mut out = cad_preview(cad, &mesh, String::new(), nf, &planar, &vec![false; nf], false, &Options::default())?;
    out["mesh"].as_object_mut().unwrap().remove("cache");
    Ok(out)
}

/// Cache the full tessellation of a STEP or IGES topology and return the topology with a
/// `mesh` handle and per-face statistics, like a large STL import. Faces the reader exported
/// with their triangles keep them (`exact_faces` when all do); the others get a decimated
/// preview, except planar faces, which keep their exact triangles for face milling and pocket
/// recognition. The B-rep edges, holes and surface types stay as the reader exported them.
pub fn attach_cad_mesh(cad: Value, facets: &Path, options: &Options) -> Result<Value> {
    let records = cad["faces"].as_array().filter(|f| !f.is_empty()).ok_or("CAD topology has no faces")?;
    for (i, f) in records.iter().enumerate() {
        if f["id"].as_str() != Some(format!("Face{}", i + 1).as_str()) {
            return Err("CAD faces must be numbered Face1, Face2, ... in order".into());
        }
    }
    let nf = records.len();
    let planar: Vec<bool> = records.iter().map(|f| f["surface"].as_str() == Some("Part::GeomPlane")).collect();
    let inline: Vec<bool> = records.iter().map(|f| f["triangles_mm"].as_array().is_some_and(|t| !t.is_empty())).collect();
    let exact = inline.iter().all(|&k| k);
    let (m, digest) = progress_span(0.0, 0.5, || read_facets(facets, nf))?;
    let key = cache_key(&digest, "mm");
    if options.cache {
        progress_span(0.5, 0.6, || {
            report_progress("write", 0.0, 1.0);
            write_cache(&m, &key)
        })?;
    }
    progress_span(0.6, 1.0, || cad_preview(cad, &m, key, nf, &planar, &inline, exact, options))
}

#[allow(clippy::too_many_arguments)]
fn cad_preview(mut cad: Value, m: &Mesh, key: String, nf: usize, planar: &[bool], inline: &[bool], exact: bool, options: &Options) -> Result<Value> {
    let mut face_tris: Vec<Vec<u32>> = vec![Vec::new(); nf];
    for (t, &f) in m.face_of.iter().enumerate() {
        face_tris[f as usize].push(t as u32);
    }
    report_progress("preview", 0.0, nf as f64);
    let areas: Vec<f64> = face_tris.iter().map(|ts| ts.iter().map(|&t| area(m, t as usize)).sum()).collect();
    let total: f64 = areas.iter().sum::<f64>().max(1e-12);
    let bounds = m.bounds();
    let origin = bounds[0];
    // A model with thousands of small faces gives each of them fewer preview triangles.
    let floor = (options.preview_triangles / nf).clamp(8, 64);
    let mut preview_count = 0usize;
    let faces = cad["faces"].as_array_mut().unwrap();
    for (f, record) in faces.iter_mut().enumerate() {
        let tris = &face_tris[f];
        let budget = ((options.preview_triangles as f64 * areas[f] / total).round() as usize).clamp(floor, FACE_PREVIEW_LIMIT);
        let budget = if planar[f] && tris.len() <= FACE_PREVIEW_LIMIT { tris.len().max(budget) } else { budget };
        let mesh = m;
        let box_ = bounds_of(tris.iter().flat_map(|&t| (0..3).map(move |k| mesh.corner(t as usize, k))));
        let o = record.as_object_mut().ok_or("invalid CAD face")?;
        if inline[f] {
            preview_count += o["triangles_mm"].as_array().map_or(0, |t| t.len());
        } else {
            let preview = face_preview(m, tris, areas[f], budget, origin);
            preview_count += preview.len();
            o.insert("triangles_mm".into(), json!(preview));
        }
        o.insert("triangle_count".into(), json!(tris.len()));
        o.insert("area_mm2".into(), json!(round6(areas[f])));
        o.insert("bounds_mm".into(), json!(box_));
        if f % 64 == 0 {
            report_progress("preview", f as f64, nf as f64);
        }
    }
    let o = cad.as_object_mut().ok_or("invalid CAD topology")?;
    o.remove("mesh_facets");
    o.insert("mesh".into(), json!({
        "cache": key, "unit": "mm", "triangles": m.triangles.len(), "vertices": m.vertices.len(), "faces": nf,
        "bounds_mm": [bounds[0].map(round6), bounds[1].map(round6)], "preview_triangles": preview_count,
        "exact_faces": exact,
    }));
    Ok(cad)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn binary(tris: &[[[f32; 3]; 3]]) -> Vec<u8> {
        let mut data = b"bin".to_vec();
        data.resize(80, 0);
        data.extend_from_slice(&(tris.len() as u32).to_le_bytes());
        for t in tris {
            data.extend_from_slice(&[0u8; 12]);
            for p in t {
                for v in p {
                    data.extend_from_slice(&v.to_le_bytes());
                }
            }
            data.extend_from_slice(&[0, 0]);
        }
        data
    }

    fn cube() -> Vec<[[f32; 3]; 3]> {
        let v = [[0., 0., 0.], [10., 0., 0.], [10., 8., 0.], [0., 8., 0.], [0., 0., 5.], [10., 0., 5.], [10., 8., 5.], [0., 8., 5.]];
        let sides = [(0, 2, 1), (0, 3, 2), (4, 5, 6), (4, 6, 7), (0, 1, 5), (0, 5, 4), (1, 2, 6), (1, 6, 5), (2, 3, 7), (2, 7, 6), (3, 0, 4), (3, 4, 7)];
        sides.iter().map(|&(a, b, c)| [v[a], v[b], v[c]]).collect()
    }

    fn temp(name: &str, data: &[u8]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ojmesh-test-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        File::create(&path).unwrap().write_all(data).unwrap();
        path
    }

    #[test]
    fn box_matches_small_importer_and_round_trips_the_cache() {
        let raw = binary(&cube());
        let path = temp("box.stl", &raw);
        let options = Options { cache: false, ..Options::default() };
        let doc = import_file(&path, "box.stl", &options).unwrap();
        assert_eq!(doc["sha256"], crate::stl::sha256_hex(&raw));
        assert_eq!(doc["faces"].as_array().unwrap().len(), 6);
        assert_eq!(doc["edges"].as_array().unwrap().len(), 12);
        assert!(doc["faces"].as_array().unwrap().iter().all(|f| f["edges"].as_array().unwrap().len() == 4));
        assert_eq!(doc["mesh"]["triangles"], 12);
        assert_eq!(doc["mesh"]["vertices"], 8);
        let small = crate::stl::import_bytes(&raw, "box.stl", "mm").unwrap();
        for (a, b) in doc["faces"].as_array().unwrap().iter().zip(small["faces"].as_array().unwrap()) {
            assert_eq!(a["triangles_mm"], b["triangles_mm"]);
            assert_eq!(a["edges"], b["edges"]);
        }
        // Cache round trip.
        let mut mesh = read(&path, "mm").unwrap().mesh;
        let inc = Incidence::new(&mesh);
        segment(&mut mesh, &inc);
        let dir = std::env::temp_dir().join(format!("ojmesh-cache-{}", std::process::id()));
        std::env::set_var("OPEN_JCAM_DATA_DIR", &dir);
        let key = cache_key(&doc["sha256"].as_str().unwrap(), "mm");
        write_cache(&mesh, &key).unwrap();
        let back = load(&key).unwrap();
        assert_eq!(back.vertices, mesh.vertices);
        assert_eq!(back.triangles, mesh.triangles);
        assert_eq!(back.face_of, mesh.face_of);
        assert_eq!(back.faces, 6);
        assert!(load(&cache_key(&"0".repeat(64), "mm")).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn ascii_streams_like_binary_and_rejects_bad_input() {
        let mut text = String::from("solid cube\n");
        for t in cube() {
            text += "  facet normal 0 0 0\r\n    outer loop\n";
            for p in t {
                text += &format!("      vertex {} {} {}\n", p[0], p[1], p[2]);
            }
            text += "    endloop\n  endfacet\n";
        }
        text += "endsolid cube\n";
        let a = read(&temp("a.stl", text.as_bytes()), "inch").unwrap();
        let b = read(&temp("b.stl", &binary(&cube())), "inch").unwrap();
        assert_eq!(a.mesh.triangles, b.mesh.triangles);
        assert_eq!(a.mesh.vertices, b.mesh.vertices);
        assert_eq!(a.mesh.vertices[1][0], 254.0);
        for bad in ["solid a\nendsolid a\n", "solid a\nfacet normal 0 0 0\nouter loop\nvertex 0 0 x\n", "solid a\nfacet normal 0 0 0\n"] {
            assert!(read(&temp("bad.stl", bad.as_bytes()), "mm").is_err(), "{bad}");
        }
        assert!(read(&temp("c.stl", b"x"), "cm").is_err());
    }

    #[test]
    fn many_regions_merge_to_the_face_limit() {
        // A zig-zag strip whose every facet folds 60 degrees from the next: one region per facet.
        let n = MAX_FACES + 50;
        let mut tris = Vec::new();
        for i in 0..n {
            let x = i as f32;
            let z = |k: usize| if k % 2 == 0 { 0.0 } else { 1.0 };
            tris.push([[x, 0.0, z(i)], [x + 1.0, 0.0, z(i + 1)], [x, 1.0, z(i)]]);
            tris.push([[x + 1.0, 0.0, z(i + 1)], [x + 1.0, 1.0, z(i + 1)], [x, 1.0, z(i)]]);
        }
        let path = temp("zig.stl", &binary(&tris));
        let doc = import_file(&path, "zig.stl", &Options { cache: false, ..Options::default() }).unwrap();
        assert_eq!(doc["faces"].as_array().unwrap().len(), MAX_FACES);
        assert_eq!(doc["mesh"]["merged_regions"], 50);
    }

    #[test]
    fn large_faces_get_a_bounded_preview() {
        // A finely tessellated square: 2 * 300 * 300 facets in one flat face.
        let n = 300;
        let mut tris = Vec::new();
        for i in 0..n {
            for j in 0..n {
                let (x, y) = (i as f32 * 0.1, j as f32 * 0.1);
                tris.push([[x, y, 0.0], [x + 0.1, y, 0.0], [x + 0.1, y + 0.1, 0.0]]);
                tris.push([[x, y, 0.0], [x + 0.1, y + 0.1, 0.0], [x, y + 0.1, 0.0]]);
            }
        }
        let path = temp("square.stl", &binary(&tris));
        let doc = import_file(&path, "square.stl", &Options { cache: false, preview_triangles: 5000, ..Options::default() }).unwrap();
        let face = &doc["faces"][0];
        assert_eq!(face["triangle_count"], 2 * n * n);
        let preview = face["triangles_mm"].as_array().unwrap().len();
        assert!((1000..=6500).contains(&preview), "{preview}");
        assert!((face["area_mm2"].as_f64().unwrap() - 900.0).abs() < 1e-3);
        assert_eq!(doc["edges"].as_array().unwrap().len(), 1);
        // The square border survives simplification as its four corners and the closing point.
        assert_eq!(doc["edges"][0]["points_mm"].as_array().unwrap().len(), 5);
    }

    fn facet_record(number: u32, vs: &[[f32; 3]], fs: &[[u32; 3]]) -> Vec<u8> {
        let mut out = Vec::new();
        for n in [number, vs.len() as u32, fs.len() as u32] {
            out.extend(n.to_le_bytes());
        }
        out.extend(vs.iter().flatten().flat_map(|c| c.to_le_bytes()));
        out.extend(fs.iter().flatten().flat_map(|c| c.to_le_bytes()));
        out
    }

    #[test]
    fn cad_tessellation_attaches_by_face_number() {
        let dir = std::env::temp_dir().join(format!("ojm-facets-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("facets.bin");
        // Face2, a unit square in Z0, is written before Face1, a slanted triangle.
        let mut raw = FACET_MAGIC.to_vec();
        raw.extend(facet_record(2, &[[0., 0., 0.], [1., 0., 0.], [1., 1., 0.], [0., 1., 0.]], &[[0, 1, 2], [0, 2, 3]]));
        raw.extend(facet_record(1, &[[0., 0., 1.], [2., 0., 1.], [0., 2., 3.]], &[[0, 1, 2], [0, 0, 1]]));
        raw.extend(0u32.to_le_bytes());
        std::fs::write(&path, &raw).unwrap();
        let cad = json!({"kind": "step_topology", "faces": [
            {"id": "Face1", "surface": "Part::GeomBSplineSurface", "edges": [], "triangles_mm": []},
            {"id": "Face2", "surface": "Part::GeomPlane", "edges": ["Edge1"], "triangles_mm": []}],
            "edges": [], "mesh_facets": 4});
        let options = Options { cache: false, ..Options::default() };
        let display = display_cad_mesh(cad.clone(), &path).unwrap();
        assert_eq!(display["faces"][0]["triangles_mm"].as_array().unwrap().len(), 1);
        assert_eq!(display["faces"][1]["triangles_mm"].as_array().unwrap().len(), 2);
        assert!(display.get("mesh").is_none());
        assert_eq!(display_cad_mesh(display.clone(), &path).unwrap(), display);
        let out = attach_cad_mesh(cad.clone(), &path, &options).unwrap();
        // The degenerate triangle is dropped; the key follows the facet bytes.
        assert_eq!(out["mesh"]["triangles"], 3);
        assert_eq!(out["mesh"]["cache"], format!("{}-mm", { let mut h = Sha256::new(); h.update(&raw); h.hex() }));
        assert_eq!(out["mesh"]["bounds_mm"], json!([[0.0, 0.0, 0.0], [2.0, 2.0, 3.0]]));
        assert!(out.get("mesh_facets").is_none());
        assert_eq!(out["faces"][0]["triangle_count"], 1);
        assert_eq!(out["faces"][1]["triangles_mm"].as_array().unwrap().len(), 2);
        assert_eq!(out["faces"][1]["area_mm2"], 1.0);
        assert_eq!(out["faces"][1]["edges"], json!(["Edge1"]));
        // Faces out of order in the topology, a face missing from the file or trailing bytes fail.
        let mut swapped = cad.clone();
        swapped["faces"].as_array_mut().unwrap().swap(0, 1);
        assert!(attach_cad_mesh(swapped, &path, &options).is_err());
        let mut three = cad.clone();
        three["faces"].as_array_mut().unwrap().push(json!({"id": "Face3", "surface": "Part::GeomPlane"}));
        assert!(attach_cad_mesh(three, &path, &options).unwrap_err().contains("missing faces"));
        raw.push(0);
        std::fs::write(&path, &raw).unwrap();
        assert!(attach_cad_mesh(cad, &path, &options).unwrap_err().contains("trailing data"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
