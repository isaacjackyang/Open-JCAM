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
    fn ojc_round_bottom(id: u64, z: f64, radius: f64) -> u64;
    fn ojc_sphere(r: f64, p: *const f64) -> u64;
    fn ojc_revolve(id: u64, c: *const f64, axis: *const f64, deg: f64) -> u64;
    fn ojc_torus_face(
        center: *const f64, axis: *const f64, xdir: *const f64, major: f64, minor: f64, uv: *const f64, counts: *const i32,
        pieces: i32,
    ) -> u64;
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
    fn ojc_nurbs(id: u64) -> u64;
    fn ojc_translated(id: u64, v: *const f64) -> u64;
    fn ojc_rotated(id: u64, c: *const f64, axis: *const f64, deg: f64) -> u64;
    fn ojc_transformed(id: u64, m: *const f64) -> u64;
    fn ojc_cut(stock: u64, tools: *const u64, n: i32) -> u64;
    fn ojc_cut_fuzzy(stock: u64, tools: *const u64, n: i32, fuzzy: f64) -> u64;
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
    fn ojc_edge_tolerance(id: u64) -> f64;
    fn ojc_is_degenerated(id: u64) -> i32;
    fn ojc_curve_type(id: u64) -> *const c_char;
    fn ojc_edge_points(id: u64, n: i32, out: *mut f64) -> i32;
    fn ojc_uv_bounds(id: u64, out: *mut f64) -> i32;
    fn ojc_face_point(id: u64, u: f64, v: f64, point: *mut f64, normal: *mut f64) -> i32;
    fn ojc_surface_parameter(id: u64, p: *const f64, uv: *mut f64) -> i32;
    fn ojc_vertex(p: *const f64) -> u64;
    fn ojc_plane(length: f64, width: f64, p: *const f64, d: *const f64, xd: *const f64) -> u64;
    fn ojc_compound(ids: *const u64, n: i32) -> u64;
    #[cfg(test)]
    fn ojc_write_step(id: u64, path: *const c_char) -> i32;
    fn ojc_section(a: u64, b: u64) -> u64;
    fn ojc_shape_type(id: u64) -> i32;
    fn ojc_child_count(id: u64) -> i32;
    fn ojc_child(id: u64, i: i32) -> u64;
    fn ojc_is_inside(id: u64, p: *const f64, tolerance: f64, check_face: i32) -> i32;
    fn ojc_is_inside_many(id: u64, p: *const f64, n: i32, tolerance: f64, check_face: i32, out: *mut i32) -> i32;
    fn ojc_classifier(id: u64) -> *mut std::ffi::c_void;
    fn ojc_classify(classifier: *mut std::ffi::c_void, p: *const f64, tolerance: f64, check_face: i32) -> i32;
    fn ojc_classifier_free(classifier: *mut std::ffi::c_void);
    fn ojc_distance_to(to: u64) -> *mut std::ffi::c_void;
    fn ojc_distance_from(query: *mut std::ffi::c_void, from: u64) -> f64;
    fn ojc_distance_free(query: *mut std::ffi::c_void);
    fn ojc_distance(a: u64, b: u64) -> f64;
    fn ojc_face_contains(id: u64, u: f64, v: f64, tolerance: f64) -> i32;
    fn ojc_edge_range(id: u64, out: *mut f64) -> i32;
    fn ojc_edge_value(id: u64, t: f64, out: *mut f64) -> i32;
    fn ojc_pcurve(face: u64, edge: u64, out: *mut f64) -> i32;
    fn ojc_surface_frame(id: u64, out: *mut f64) -> i32;
    fn ojc_revolution(id: u64, out: *mut f64) -> i32;
    fn ojc_surface_dn(id: u64, u: f64, v: f64, nu: i32, nv: i32, out: *mut f64) -> i32;
    fn ojc_surface_periodic(id: u64) -> i32;
}

fn status(code: i32) -> Result<i32> {
    if code < 0 { Err(error()) } else { Ok(code) }
}

/// Subshape kinds, as occt/shapes.cpp numbers them.
#[derive(Clone, Copy)]
pub enum Kind {
    Solid = 0,
    Shell = 1,
    Face = 2,
    Wire = 3,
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

/// A solid classifier that keeps its explored faces between queries (not shared across threads).
pub struct Classifier(*mut std::ffi::c_void);

impl Drop for Classifier {
    fn drop(&mut self) {
        unsafe { ojc_classifier_free(self.0) }
    }
}

impl Classifier {
    /// The same answer as Shape::is_inside on the solid it was built from.
    pub fn is_inside(&self, p: V, tolerance: f64, check_face: bool) -> Result<bool> {
        Ok(status(unsafe { ojc_classify(self.0, p.as_ptr(), tolerance, check_face as i32) })? == 1)
    }
}

/// Distances to one fixed shape (not shared across threads).
pub struct DistanceTo(*mut std::ffi::c_void);

impl Drop for DistanceTo {
    fn drop(&mut self) {
        unsafe { ojc_distance_free(self.0) }
    }
}

impl DistanceTo {
    /// The same value as from.distance(fixed shape).
    pub fn from(&self, from: &Shape) -> Result<f64> {
        let d = unsafe { ojc_distance_from(self.0, from.0) };
        if d < 0.0 { Err(error()) } else { Ok(d) }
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
    pub fn round_bottom(&self, z: f64, radius: f64) -> Result<Shape> {
        wrap(unsafe { ojc_round_bottom(self.0, z, radius) })
    }
    pub fn sphere(r: f64, p: V) -> Result<Shape> {
        wrap(unsafe { ojc_sphere(r, p.as_ptr()) })
    }
    /// The face on the torus about `axis` through `center` (u measured from `xdir`) over the
    /// parameter rectangle u0..u1, v0..v1.
    pub fn torus_patch(center: V, axis: V, xdir: V, major: f64, minor: f64, range: [f64; 4]) -> Result<Shape> {
        wrap(unsafe {
            ojc_torus_face(center.as_ptr(), axis.as_ptr(), xdir.as_ptr(), major, minor, range.as_ptr(), std::ptr::null(), 0)
        })
    }
    /// The face on that torus bounded by a counterclockwise loop in (u, v): each piece runs from
    /// its first point to the first point of the next, straight for two points and interpolated
    /// through more.
    pub fn torus_face(center: V, axis: V, xdir: V, major: f64, minor: f64, pieces: &[Vec<[f64; 2]>]) -> Result<Shape> {
        let counts: Vec<i32> = pieces.iter().map(|p| p.len() as i32 + 1).collect();
        let mut uv = Vec::new();
        for p in pieces {
            for q in p {
                uv.extend_from_slice(q);
            }
            // The closing point is read from the next piece.
            uv.extend_from_slice(&[0.0, 0.0]);
        }
        // The C++ side takes each piece's own points plus a placeholder for its end.
        wrap(unsafe {
            ojc_torus_face(
                center.as_ptr(), axis.as_ptr(), xdir.as_ptr(), major, minor, uv.as_ptr(), counts.as_ptr(), counts.len() as i32,
            )
        })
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
    /// Part.read for a STEP or IGES file. The file is first read in a child process (see
    /// occt::isolated), since Open CASCADE's readers can fault on malformed data.
    pub fn read(path: &std::path::Path, iges: bool) -> Result<Shape> {
        if iges {
            crate::occt::check_iges(&std::fs::read(path).map_err(|e| e.to_string())?)?;
        }
        let text = path.to_str().ok_or("temporary path is not UTF-8")?;
        crate::occt::isolated(&["read", text, if iges { "1" } else { "0" }], if iges { "IGES" } else { "STEP" })?;
        Self::read_unchecked(path, iges)
    }
    /// Part.read in this process, for a file the reader child has read.
    pub fn read_unchecked(path: &std::path::Path, iges: bool) -> Result<Shape> {
        let c = CString::new(path.to_str().ok_or("temporary path is not UTF-8")?).map_err(|e| e.to_string())?;
        wrap(unsafe { ojc_read(c.as_ptr(), iges as i32) })
    }
    /// FreeCAD's union of several shapes (multiFuse).
    pub fn fuse(parts: &[&Shape]) -> Result<Shape> {
        let v = ids(parts);
        wrap(unsafe { ojc_fuse(v.as_ptr(), v.len() as i32) })
    }

    /// Revolved about the axis through `c` by `deg`: an edge into a face, a face into a solid.
    pub fn revolve(&self, c: V, axis: V, deg: f64) -> Result<Shape> {
        wrap(unsafe { ojc_revolve(self.0, c.as_ptr(), axis.as_ptr(), deg) })
    }
    pub fn extrude(&self, v: V) -> Result<Shape> {
        wrap(unsafe { ojc_extrude(self.0, v.as_ptr()) })
    }
    /// Its curves and surfaces converted to NURBS.
    pub fn nurbs(&self) -> Result<Shape> {
        wrap(unsafe { ojc_nurbs(self.0) })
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
    /// The cut with geometry within `fuzzy` counted as touching.
    pub fn cut_fuzzy(&self, tools: &[&Shape], fuzzy: f64) -> Result<Shape> {
        let v = ids(tools);
        wrap(unsafe { ojc_cut_fuzzy(self.0, v.as_ptr(), v.len() as i32, fuzzy) })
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
    /// The tolerance recorded on an edge (the approximation error of a section curve).
    pub fn edge_tolerance(&self) -> Result<f64> {
        let v = unsafe { ojc_edge_tolerance(self.0) };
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
    pub fn vertex(p: V) -> Result<Shape> {
        wrap(unsafe { ojc_vertex(p.as_ptr()) })
    }
    /// A length x width planar face, as FreeCAD's makePlane(length, width, p, d, xd).
    pub fn plane(length: f64, width: f64, p: V, d: V, xd: V) -> Result<Shape> {
        wrap(unsafe { ojc_plane(length, width, p.as_ptr(), d.as_ptr(), xd.as_ptr()) })
    }
    pub fn compound(parts: &[&Shape]) -> Result<Shape> {
        let ids: Vec<u64> = parts.iter().map(|s| s.0).collect();
        wrap(unsafe { ojc_compound(ids.as_ptr(), ids.len() as i32) })
    }
    /// The shape as a STEP file (regenerates examples in ignored tests).
    #[cfg(test)]
    pub fn write_step(&self, path: &std::path::Path) -> Result<()> {
        let c = CString::new(path.to_str().ok_or("path is not UTF-8")?).map_err(|e| e.to_string())?;
        status(unsafe { ojc_write_step(self.0, c.as_ptr()) }).map(|_| ())
    }
    pub fn section(&self, other: &Shape) -> Result<Shape> {
        wrap(unsafe { ojc_section(self.0, other.0) })
    }
    pub fn is_compound(&self) -> bool {
        unsafe { ojc_shape_type(self.0) == 0 }
    }
    /// The direct children, as FreeCAD's childShapes().
    pub fn children(&self) -> Result<Vec<Shape>> {
        let n = status(unsafe { ojc_child_count(self.0) })?;
        (1..=n).map(|i| wrap(unsafe { ojc_child(self.0, i) })).collect()
    }
    /// FreeCAD's isInside(p, tolerance, check_face).
    pub fn is_inside(&self, p: V, tolerance: f64, check_face: bool) -> Result<bool> {
        Ok(status(unsafe { ojc_is_inside(self.0, p.as_ptr(), tolerance, check_face as i32) })? == 1)
    }
    /// A classifier loaded once, for is_inside queries spread over a computation.
    pub fn classifier(&self) -> Result<Classifier> {
        let c = unsafe { ojc_classifier(self.0) };
        if c.is_null() { Err(error()) } else { Ok(Classifier(c)) }
    }
    /// is_inside for each point, with one classifier for the whole batch.
    pub fn inside_many(&self, points: &[V], tolerance: f64, check_face: bool) -> Result<Vec<bool>> {
        if points.is_empty() {
            return Ok(Vec::new());
        }
        let flat: Vec<f64> = points.iter().flatten().copied().collect();
        let mut out = vec![0i32; points.len()];
        status(unsafe {
            ojc_is_inside_many(self.0, flat.as_ptr(), points.len() as i32, tolerance, check_face as i32, out.as_mut_ptr())
        })?;
        Ok(out.into_iter().map(|v| v == 1).collect())
    }
    /// Whether the surface parameter (u, v) of a face lies inside or on its trimming boundary.
    pub fn face_contains(&self, u: f64, v: f64, tolerance: f64) -> Result<bool> {
        Ok(status(unsafe { ojc_face_contains(self.0, u, v, tolerance) })? == 1)
    }
    /// Distances from many shapes to this one, keeping this shape's prepared data between them.
    pub fn distance_to(&self) -> Result<DistanceTo> {
        let d = unsafe { ojc_distance_to(self.0) };
        if d.is_null() { Err(error()) } else { Ok(DistanceTo(d)) }
    }
    /// FreeCAD's distToShape(other)[0].
    pub fn distance(&self, other: &Shape) -> Result<f64> {
        let d = unsafe { ojc_distance(self.0, other.0) };
        if d < 0.0 { Err(error()) } else { Ok(d) }
    }
    pub fn edge_range(&self) -> Result<(f64, f64)> {
        let mut r = [0.0; 2];
        status(unsafe { ojc_edge_range(self.0, r.as_mut_ptr()) })?;
        Ok((r[0], r[1]))
    }
    pub fn edge_value(&self, t: f64) -> Result<V> {
        let mut p = [0.0; 3];
        status(unsafe { ojc_edge_value(self.0, t, p.as_mut_ptr()) })?;
        Ok(p)
    }
    /// An edge's curve on this face: whether it is a plain 2D line, and its UV end points.
    pub fn pcurve(&self, edge: &Shape) -> Result<(bool, [f64; 4])> {
        let mut out = [0.0; 4];
        let kind = status(unsafe { ojc_pcurve(self.0, edge.0, out.as_mut_ptr()) })?;
        Ok((kind == 1, out))
    }
    /// An elementary surface's center, axis, radius (major radius) and minor radius.
    pub fn surface_frame(&self) -> Result<(V, V, f64, f64)> {
        let mut o = [0.0; 8];
        status(unsafe { ojc_surface_frame(self.0, o.as_mut_ptr()) })?;
        Ok(([o[0], o[1], o[2]], [o[3], o[4], o[5]], o[6], o[7]))
    }
    /// A surface of revolution: [location, direction, basis kind (1 line, 2 circle, 0 other),
    /// circle center, circle axis, circle radius].
    pub fn revolution(&self) -> Result<[f64; 14]> {
        let mut o = [0.0; 14];
        status(unsafe { ojc_revolution(self.0, o.as_mut_ptr()) })?;
        Ok(o)
    }
    /// The face surface's value (nu = nv = 0) or derivative at (u, v).
    pub fn surface_dn(&self, u: f64, v: f64, nu: i32, nv: i32) -> Result<V> {
        let mut p = [0.0; 3];
        status(unsafe { ojc_surface_dn(self.0, u, v, nu, nv, p.as_mut_ptr()) })?;
        Ok(p)
    }
    /// Whether the face surface is periodic in U and in V.
    pub fn surface_periodic(&self) -> Result<(bool, bool)> {
        let bits = status(unsafe { ojc_surface_periodic(self.0) })?;
        Ok((bits & 1 != 0, bits & 2 != 0))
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
