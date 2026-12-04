//! Owned Open CASCADE shapes (occt/shapes.cpp): FreeCAD Part's modelling calls as Rust values.
//! Each value holds one registry handle and releases it when dropped.
use std::ffi::{c_char, CStr, CString};
use std::rc::Rc;

pub type V = [f64; 3];

extern "C" {
    fn ojc_last_error() -> *const c_char;
    fn ojc_release(id: u64);
    fn ojc_box(origin: *const f64, size: *const f64) -> u64;
    fn ojc_cylinder(r: f64, h: f64, p: *const f64, d: *const f64, angle: f64) -> u64;
    fn ojc_cone(r1: f64, r2: f64, h: f64, p: *const f64, d: *const f64, angle: f64) -> u64;
    fn ojc_sphere(r: f64, p: *const f64) -> u64;
    fn ojc_arc3(a: *const f64, b: *const f64, c: *const f64) -> u64;
    fn ojc_line(a: *const f64, b: *const f64) -> u64;
    fn ojc_circle(r: f64, c: *const f64, n: *const f64) -> u64;
    fn ojc_wire(edges: *const u64, n: i32) -> u64;
    fn ojc_polygon(points: *const f64, n: i32) -> u64;
    fn ojc_face(wire: u64) -> u64;
    fn ojc_extrude(id: u64, v: *const f64) -> u64;
    fn ojc_solid_from_faces(faces: *const u64, n: i32) -> u64;
    fn ojc_solid_from_shell(shell: u64) -> u64;
    fn ojc_reversed(id: u64) -> u64;
    fn ojc_translated(id: u64, v: *const f64) -> u64;
    fn ojc_rotated(id: u64, c: *const f64, axis: *const f64, deg: f64) -> u64;
    fn ojc_transformed(id: u64, m: *const f64) -> u64;
    fn ojc_cut(stock: u64, tools: *const u64, n: i32) -> u64;
    fn ojc_fuse(parts: *const u64, n: i32) -> u64;
    fn ojc_common(a: u64, b: u64) -> u64;
    fn ojc_volume(id: u64) -> f64;
    fn ojc_signed_volume(id: u64) -> f64;
    fn ojc_area(id: u64) -> f64;
    fn ojc_is_valid(id: u64) -> i32;
    fn ojc_is_closed(id: u64) -> i32;
    fn ojc_count(id: u64, kind: i32) -> i32;
    fn ojc_sub(id: u64, kind: i32, i: i32) -> u64;
    fn ojc_is_same(a: u64, b: u64) -> i32;
    fn ojc_hash(id: u64) -> i64;
    fn ojc_bounds(id: u64, out: *mut f64) -> i32;
    fn ojc_surface_type(id: u64) -> *const c_char;
    fn ojc_tessellate(id: u64, tolerance: f64, count: *mut i32) -> *mut f64;
    fn ojc_free_doubles(p: *mut f64);
    fn ojc_read(path: *const c_char, iges: i32) -> u64;
    fn ojc_sewn(id: u64) -> u64;
    fn ojc_length(id: u64) -> f64;
    fn ojc_is_degenerated(id: u64) -> i32;
    fn ojc_curve_type(id: u64) -> *const c_char;
    fn ojc_edge_points(id: u64, n: i32, out: *mut f64) -> i32;
    fn ojc_uv_bounds(id: u64, out: *mut f64) -> i32;
    fn ojc_face_point(id: u64, u: f64, v: f64, point: *mut f64, normal: *mut f64) -> i32;
    fn ojc_surface_parameter(id: u64, p: *const f64, uv: *mut f64) -> i32;
}

/// Subshape kinds, as occt/shapes.cpp numbers them.
#[derive(Clone, Copy)]
pub enum Kind {
    Solid = 0,
    Shell = 1,
    Face = 2,
    Edge = 4,
}

pub type Result<T> = std::result::Result<T, String>;

fn error() -> String {
    let text = unsafe { CStr::from_ptr(ojc_last_error()) }.to_string_lossy().into_owned();
    if text.is_empty() { "Open CASCADE failed".into() } else { text }
}

pub struct Shape(u64);

impl Drop for Shape {
    fn drop(&mut self) {
        unsafe { ojc_release(self.0) }
    }
}

fn wrap(id: u64) -> Result<Shape> {
    if id == 0 { Err(error()) } else { Ok(Shape(id)) }
}

fn ids(shapes: &[&Shape]) -> Vec<u64> {
    shapes.iter().map(|s| s.0).collect()
}

/// A bounding box as FreeCAD's BoundBox: [xmin, ymin, zmin, xmax, ymax, zmax].
pub type Bounds = [f64; 6];

/// FreeCAD's BoundBox.intersect: the closed boxes overlap.
pub fn intersect(a: &Bounds, b: &Bounds) -> bool {
    (0..3).all(|i| !(b[i + 3] < a[i] || b[i] > a[i + 3]))
}

const FULL: f64 = 360.0;

impl Shape {
    pub fn make_box(origin: V, size: V) -> Result<Shape> {
        wrap(unsafe { ojc_box(origin.as_ptr(), size.as_ptr()) })
    }
    pub fn cylinder(r: f64, h: f64, p: V, d: V) -> Result<Shape> {
        Shape::cylinder_sector(r, h, p, d, FULL)
    }
    pub fn cylinder_sector(r: f64, h: f64, p: V, d: V, angle_deg: f64) -> Result<Shape> {
        wrap(unsafe { ojc_cylinder(r, h, p.as_ptr(), d.as_ptr(), angle_deg) })
    }
    pub fn cone(r1: f64, r2: f64, h: f64, p: V, d: V, angle_deg: f64) -> Result<Shape> {
        wrap(unsafe { ojc_cone(r1, r2, h, p.as_ptr(), d.as_ptr(), angle_deg) })
    }
    pub fn sphere(r: f64, p: V) -> Result<Shape> {
        wrap(unsafe { ojc_sphere(r, p.as_ptr()) })
    }
    /// Part.Arc(a, b, c).toShape().
    pub fn arc3(a: V, b: V, c: V) -> Result<Shape> {
        wrap(unsafe { ojc_arc3(a.as_ptr(), b.as_ptr(), c.as_ptr()) })
    }
    pub fn line(a: V, b: V) -> Result<Shape> {
        wrap(unsafe { ojc_line(a.as_ptr(), b.as_ptr()) })
    }
    pub fn circle(r: f64, c: V, n: V) -> Result<Shape> {
        wrap(unsafe { ojc_circle(r, c.as_ptr(), n.as_ptr()) })
    }
    pub fn wire(edges: &[&Shape]) -> Result<Shape> {
        let v = ids(edges);
        wrap(unsafe { ojc_wire(v.as_ptr(), v.len() as i32) })
    }
    pub fn polygon(points: &[V]) -> Result<Shape> {
        let flat: Vec<f64> = points.iter().flatten().copied().collect();
        wrap(unsafe { ojc_polygon(flat.as_ptr(), points.len() as i32) })
    }
    /// Part.Face(wire).
    pub fn face(wire: &Shape) -> Result<Shape> {
        wrap(unsafe { ojc_face(wire.0) })
    }
    /// Part.makeSolid(Part.makeShell(faces)), oriented outward.
    pub fn solid_from_faces(faces: &[&Shape]) -> Result<Shape> {
        let v = ids(faces);
        wrap(unsafe { ojc_solid_from_faces(v.as_ptr(), v.len() as i32) })
    }
    pub fn solid_from_shell(shell: &Shape) -> Result<Shape> {
        wrap(unsafe { ojc_solid_from_shell(shell.0) })
    }
    /// Part.read for a STEP or IGES file.
    pub fn read(path: &std::path::Path, iges: bool) -> Result<Shape> {
        let c = CString::new(path.to_str().ok_or("temporary path is not UTF-8")?).map_err(|e| e.to_string())?;
        wrap(unsafe { ojc_read(c.as_ptr(), iges as i32) })
    }
    /// FreeCAD's union of several shapes (multiFuse).
    pub fn fuse(parts: &[&Shape]) -> Result<Shape> {
        let v = ids(parts);
        wrap(unsafe { ojc_fuse(v.as_ptr(), v.len() as i32) })
    }

    pub fn extrude(&self, v: V) -> Result<Shape> {
        wrap(unsafe { ojc_extrude(self.0, v.as_ptr()) })
    }
    pub fn reversed(&self) -> Result<Shape> {
        wrap(unsafe { ojc_reversed(self.0) })
    }
    pub fn translated(&self, v: V) -> Result<Shape> {
        wrap(unsafe { ojc_translated(self.0, v.as_ptr()) })
    }
    pub fn rotated(&self, c: V, axis: V, deg: f64) -> Result<Shape> {
        wrap(unsafe { ojc_rotated(self.0, c.as_ptr(), axis.as_ptr(), deg) })
    }
    /// A copy moved by a row-major rigid 3 x 4 matrix, as transformShape(matrix, True).
    pub fn transformed(&self, m: &[f64; 12]) -> Result<Shape> {
        wrap(unsafe { ojc_transformed(self.0, m.as_ptr()) })
    }
    pub fn cut(&self, tools: &[&Shape]) -> Result<Shape> {
        let v = ids(tools);
        wrap(unsafe { ojc_cut(self.0, v.as_ptr(), v.len() as i32) })
    }
    pub fn common(&self, other: &Shape) -> Result<Shape> {
        wrap(unsafe { ojc_common(self.0, other.0) })
    }
    pub fn sewn(&self) -> Result<Shape> {
        wrap(unsafe { ojc_sewn(self.0) })
    }

    /// The sum of the solids' absolute volumes.
    pub fn volume(&self) -> Result<f64> {
        let v = unsafe { ojc_volume(self.0) };
        if v < 0.0 { Err(error()) } else { Ok(v) }
    }
    /// FreeCAD's Shape.Volume, negative for an inside-out solid.
    pub fn signed_volume(&self) -> Result<f64> {
        let v = unsafe { ojc_signed_volume(self.0) };
        if v.is_nan() { Err(error()) } else { Ok(v) }
    }
    pub fn area(&self) -> Result<f64> {
        let v = unsafe { ojc_area(self.0) };
        if v < 0.0 { Err(error()) } else { Ok(v) }
    }
    pub fn is_valid(&self) -> bool {
        unsafe { ojc_is_valid(self.0) == 1 }
    }
    pub fn is_closed(&self) -> bool {
        unsafe { ojc_is_closed(self.0) == 1 }
    }
    pub fn count(&self, kind: Kind) -> usize {
        unsafe { ojc_count(self.0, kind as i32) }.max(0) as usize
    }
    pub fn subshapes(&self, kind: Kind) -> Result<Vec<Shape>> {
        (1..=self.count(kind)).map(|i| wrap(unsafe { ojc_sub(self.0, kind as i32, i as i32) })).collect()
    }
    pub fn faces(&self) -> Result<Vec<Shape>> {
        self.subshapes(Kind::Face)
    }
    pub fn is_same(&self, other: &Shape) -> bool {
        unsafe { ojc_is_same(self.0, other.0) == 1 }
    }
    pub fn hash(&self) -> i64 {
        unsafe { ojc_hash(self.0) }
    }
    pub fn bounds(&self) -> Option<Bounds> {
        let mut b = [0.0; 6];
        (unsafe { ojc_bounds(self.0, b.as_mut_ptr()) } == 1).then_some(b)
    }
    pub fn edges(&self) -> Result<Vec<Shape>> {
        self.subshapes(Kind::Edge)
    }
    /// An edge's length.
    pub fn length(&self) -> Result<f64> {
        let v = unsafe { ojc_length(self.0) };
        if v < 0.0 { Err(error()) } else { Ok(v) }
    }
    pub fn is_degenerated(&self) -> bool {
        unsafe { ojc_is_degenerated(self.0) == 1 }
    }
    /// The FreeCAD TypeId of an edge's curve.
    pub fn curve_type(&self) -> String {
        unsafe { CStr::from_ptr(ojc_curve_type(self.0)) }.to_string_lossy().into_owned()
    }
    /// n points evenly spaced by arc length, as Edge.discretize(Number=n).
    pub fn edge_points(&self, n: usize) -> Result<Vec<V>> {
        let mut out = vec![0.0; 3 * n];
        let m = unsafe { ojc_edge_points(self.0, n as i32, out.as_mut_ptr()) };
        if m < 0 {
            return Err(error());
        }
        Ok(out.chunks_exact(3).take(m as usize).map(|p| [p[0], p[1], p[2]]).collect())
    }
    /// A face's parameter range [u0, u1, v0, v1].
    pub fn uv_bounds(&self) -> Result<[f64; 4]> {
        let mut b = [0.0; 4];
        if unsafe { ojc_uv_bounds(self.0, b.as_mut_ptr()) } != 1 {
            return Err(error());
        }
        Ok(b)
    }
    /// The point and orientation-aware normal of a face at (u, v), as valueAt and normalAt; an
    /// error where the normal is undefined.
    pub fn face_point(&self, u: f64, v: f64) -> Result<(V, V)> {
        let (mut p, mut n) = ([0.0; 3], [0.0; 3]);
        if unsafe { ojc_face_point(self.0, u, v, p.as_mut_ptr(), n.as_mut_ptr()) } != 1 {
            return Err(error());
        }
        Ok((p, n))
    }
    /// The parameters of the nearest point of a face's untrimmed surface, as Surface.parameter.
    pub fn surface_parameter(&self, p: V) -> Result<(f64, f64)> {
        let mut uv = [0.0; 2];
        if unsafe { ojc_surface_parameter(self.0, p.as_ptr(), uv.as_mut_ptr()) } != 1 {
            return Err(error());
        }
        Ok((uv[0], uv[1]))
    }
    /// The FreeCAD TypeId of a face's surface.
    pub fn surface_type(&self) -> String {
        unsafe { CStr::from_ptr(ojc_surface_type(self.0)) }.to_string_lossy().into_owned()
    }
    /// A face's triangles as Face.tessellate(tolerance).
    pub fn tessellate(&self, tolerance: f64) -> Result<Vec<[V; 3]>> {
        let mut n = 0i32;
        let p = unsafe { ojc_tessellate(self.0, tolerance, &mut n) };
        if p.is_null() {
            return Err(error());
        }
        let values = unsafe { std::slice::from_raw_parts(p, 9 * n.max(0) as usize) };
        let out = values
            .chunks_exact(9)
            .map(|t| [[t[0], t[1], t[2]], [t[3], t[4], t[5]], [t[6], t[7], t[8]]])
            .collect();
        unsafe { ojc_free_doubles(p) };
        Ok(out)
    }
}

/// Shared ownership for shapes that several lists refer to.
pub type Shared = Rc<Shape>;
