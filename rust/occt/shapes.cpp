// Shape handles for the native engine: the subset of B-rep modelling the exact stock and the
// CAD comparisons need, as FreeCAD's Part module offers it. Shapes live in a registry and are
// passed as nonzero handles; 0 reports an error, read with ojc_last_error.
#include <BRepAdaptor_Surface.hxx>
#include <BRepAdaptor_Curve.hxx>
#include <BRepGProp_Face.hxx>
#include <BRepLProp_SLProps.hxx>
#include <Precision.hxx>
#include <BRepTools.hxx>
#include <GCPnts_UniformAbscissa.hxx>
#include <GeomAPI_ProjectPointOnSurf.hxx>
#include <BRepAlgoAPI_Common.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <BRepAlgoAPI_Cut.hxx>
#include <BRepAlgoAPI_Fuse.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_MakeEdge.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeSolid.hxx>
#include <BRepBuilderAPI_MakeWire.hxx>
#include <BRepBuilderAPI_Sewing.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepGProp.hxx>
#include <BRepLib.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRepPrimAPI_MakeBox.hxx>
#include <BRepPrimAPI_MakeCone.hxx>
#include <BRepPrimAPI_MakeCylinder.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeSphere.hxx>
#include <BRep_Builder.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <Geom_Surface.hxx>
#include <BRepAlgoAPI_Section.hxx>
#include <BRepBuilderAPI_MakeVertex.hxx>
#include <BRepClass3d_SolidClassifier.hxx>
#include <BRepClass_FaceClassifier.hxx>
#include <gp_Pnt2d.hxx>
#include <BRepExtrema_DistShapeShape.hxx>
#include <Geom2d_Line.hxx>
#include <Geom2d_Curve.hxx>
#include <Geom_Circle.hxx>
#include <Geom_Line.hxx>
#include <Geom_RectangularTrimmedSurface.hxx>
#include <Geom_SurfaceOfRevolution.hxx>
#include <Geom_TrimmedCurve.hxx>
#include <TopoDS_Compound.hxx>
#include <TopoDS_Iterator.hxx>
#include <gp_Ax3.hxx>
#include <gp_Pln.hxx>
#include <GC_MakeArcOfCircle.hxx>
#include <GC_MakeCircle.hxx>
#include <GProp_GProps.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <IGESControl_Reader.hxx>
#include <Message.hxx>
#include <Message_Messenger.hxx>
#include <Poly_Triangulation.hxx>
#include <STEPControl_Reader.hxx>
#include <Standard_Failure.hxx>
#include <TopExp.hxx>
#include <TopExp_Explorer.hxx>
#include <TopLoc_Location.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopTools_ListOfShape.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Shape.hxx>
#include <TopoDS_Shell.hxx>
#include <TopoDS_Solid.hxx>
#include <gp_Ax2.hxx>
#include <gp_Circ.hxx>
#include <gp_Trsf.hxx>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <stdexcept>
#include <unordered_map>
#include <vector>

namespace {

constexpr double kPi = 3.14159265358979323846;
std::mutex lock;
std::unordered_map<std::uint64_t, TopoDS_Shape> shapes;
std::uint64_t next_id = 1;
thread_local std::string last_error;

std::uint64_t keep(const TopoDS_Shape& s) {
    std::lock_guard<std::mutex> g(lock);
    std::uint64_t id = next_id++;
    shapes.emplace(id, s);
    return id;
}

TopoDS_Shape get(std::uint64_t id) {
    std::lock_guard<std::mutex> g(lock);
    auto it = shapes.find(id);
    if (it == shapes.end()) throw std::runtime_error("unknown shape handle");
    return it->second;
}

gp_Pnt pnt(const double* p) { return gp_Pnt(p[0], p[1], p[2]); }
gp_Dir dir(const double* d) { return gp_Dir(d[0], d[1], d[2]); }

template <class F>
std::uint64_t guarded(F f) {
    try {
        TopoDS_Shape s = f();
        if (s.IsNull()) {
            last_error = "Open CASCADE returned a null shape";
            return 0;
        }
        return keep(s);
    } catch (const Standard_Failure& e) {
        last_error = std::string("Open CASCADE: ") + (e.GetMessageString() ? e.GetMessageString() : "failure");
    } catch (const std::exception& e) {
        last_error = e.what();
    } catch (...) {
        last_error = "Open CASCADE failed";
    }
    return 0;
}

template <class F>
double guarded_value(F f, double fail) {
    try {
        return f();
    } catch (const Standard_Failure& e) {
        last_error = std::string("Open CASCADE: ") + (e.GetMessageString() ? e.GetMessageString() : "failure");
    } catch (const std::exception& e) {
        last_error = e.what();
    } catch (...) {
        last_error = "Open CASCADE failed";
    }
    return fail;
}

TopAbs_ShapeEnum kind(int k) {
    switch (k) {
        case 0: return TopAbs_SOLID;
        case 1: return TopAbs_SHELL;
        case 2: return TopAbs_FACE;
        case 3: return TopAbs_WIRE;
        case 4: return TopAbs_EDGE;
        default: return TopAbs_VERTEX;
    }
}

double signed_volume(const TopoDS_Shape& s) {
    GProp_GProps g;
    BRepGProp::VolumeProperties(s, g);
    return g.Mass();
}

std::vector<TopoDS_Shape> list(const std::uint64_t* ids, int n) {
    std::vector<TopoDS_Shape> out;
    for (int i = 0; i < n; ++i) out.push_back(get(ids[i]));
    return out;
}

// As FreeCAD's Boolean operations: parallel, and leaving the operands unmodified.
void configure(BRepAlgoAPI_BooleanOperation& op) {
    op.SetRunParallel(Standard_True);
    op.SetNonDestructive(Standard_True);
}

TopTools_ListOfShape occ_list(const std::vector<TopoDS_Shape>& v) {
    TopTools_ListOfShape l;
    for (const auto& s : v) l.Append(s);
    return l;
}

}  // namespace

extern "C" {

const char* ojc_last_error() { return last_error.c_str(); }

void ojc_release(std::uint64_t id) {
    std::lock_guard<std::mutex> g(lock);
    shapes.erase(id);
}

std::uint64_t ojc_box(const double* origin, const double* size) {
    return guarded([&] { return BRepPrimAPI_MakeBox(pnt(origin), size[0], size[1], size[2]).Shape(); });
}

std::uint64_t ojc_cylinder(double r, double h, const double* p, const double* d, double angle_deg) {
    return guarded([&] {
        gp_Ax2 ax(pnt(p), dir(d));
        return BRepPrimAPI_MakeCylinder(ax, r, h, angle_deg * kPi / 180.0).Shape();
    });
}

std::uint64_t ojc_cone(double r1, double r2, double h, const double* p, const double* d, double angle_deg) {
    return guarded([&] {
        gp_Ax2 ax(pnt(p), dir(d));
        return BRepPrimAPI_MakeCone(ax, r1, r2, h, angle_deg * kPi / 180.0).Shape();
    });
}

// Round the bottom of a cylindrical or stadium-shaped horizontal tool sweep.
std::uint64_t ojc_round_bottom(std::uint64_t id, double z, double radius) {
    return guarded([&]() -> TopoDS_Shape {
        const auto& body = get(id);
        TopTools_IndexedMapOfShape edges;
        TopExp::MapShapes(body, TopAbs_EDGE, edges);
        BRepFilletAPI_MakeFillet fillet(body);
        for (int i = 1; i <= edges.Extent(); ++i) {
            const auto& edge = TopoDS::Edge(edges(i));
            BRepAdaptor_Curve c(edge);
            if (std::abs(c.Value(c.FirstParameter()).Z() - z) > 1e-7 ||
                std::abs(c.Value(c.LastParameter()).Z() - z) > 1e-7) continue;
            fillet.Add(radius, edge);
        }
        if (!fillet.NbContours()) throw std::runtime_error("bull nose sweep has no bottom edge");
        fillet.Build();
        if (!fillet.IsDone()) throw std::runtime_error("bull nose fillet failed");
        return fillet.Shape();
    });
}

std::uint64_t ojc_sphere(double r, const double* p) {
    return guarded([&] { return BRepPrimAPI_MakeSphere(pnt(p), r).Shape(); });
}

// The arc through three points, as Part.Arc(p1, p2, p3).toShape().
std::uint64_t ojc_arc3(const double* a, const double* b, const double* c) {
    return guarded([&] {
        GC_MakeArcOfCircle arc(pnt(a), pnt(b), pnt(c));
        if (!arc.IsDone()) throw std::runtime_error("cannot build an arc through three points");
        return TopoDS_Shape(BRepBuilderAPI_MakeEdge(arc.Value()).Edge());
    });
}

std::uint64_t ojc_line(const double* a, const double* b) {
    return guarded([&] { return TopoDS_Shape(BRepBuilderAPI_MakeEdge(pnt(a), pnt(b)).Edge()); });
}

// A full circle edge, as Part.makeCircle(radius, center, normal).
std::uint64_t ojc_circle(double r, const double* c, const double* n) {
    return guarded([&] {
        gp_Circ circ(gp_Ax2(pnt(c), dir(n)), r);
        return TopoDS_Shape(BRepBuilderAPI_MakeEdge(circ).Edge());
    });
}

std::uint64_t ojc_wire(const std::uint64_t* edges, int n) {
    return guarded([&] {
        BRepBuilderAPI_MakeWire w;
        for (const auto& e : list(edges, n)) {
            if (e.ShapeType() == TopAbs_WIRE) w.Add(TopoDS::Wire(e));
            else w.Add(TopoDS::Edge(e));
        }
        if (!w.IsDone()) throw std::runtime_error("edges do not form a wire");
        return TopoDS_Shape(w.Wire());
    });
}

// A polyline wire through the points, as Part.makePolygon (the last point closes it when it
// repeats the first).
std::uint64_t ojc_polygon(const double* points, int n) {
    return guarded([&] {
        BRepBuilderAPI_MakePolygon p;
        for (int i = 0; i < n; ++i) p.Add(pnt(points + 3 * i));
        if (!p.IsDone()) throw std::runtime_error("cannot build a polygon");
        return TopoDS_Shape(p.Wire());
    });
}

std::uint64_t ojc_face(std::uint64_t wire) {
    return guarded([&] {
        BRepBuilderAPI_MakeFace f(TopoDS::Wire(get(wire)));
        if (!f.IsDone()) throw std::runtime_error("cannot build a planar face");
        return TopoDS_Shape(f.Face());
    });
}

std::uint64_t ojc_extrude(std::uint64_t id, const double* v) {
    return guarded([&] {
        return BRepPrimAPI_MakePrism(get(id), gp_Vec(v[0], v[1], v[2])).Shape();
    });
}

// A closed solid from faces: sewn into a shell, then oriented outward.
std::uint64_t ojc_solid_from_faces(const std::uint64_t* faces, int n) {
    return guarded([&] {
        BRepBuilderAPI_Sewing sew(1e-6);
        for (const auto& f : list(faces, n)) sew.Add(f);
        sew.Perform();
        TopoDS_Shape sewn = sew.SewedShape();
        TopTools_IndexedMapOfShape shells;
        TopExp::MapShapes(sewn, TopAbs_SHELL, shells);
        if (shells.Extent() != 1) throw std::runtime_error("faces do not sew into one shell");
        BRepBuilderAPI_MakeSolid make(TopoDS::Shell(shells(1)));
        TopoDS_Solid solid = make.Solid();
        BRepLib::OrientClosedSolid(solid);
        return TopoDS_Shape(solid);
    });
}

// A closed shell as a solid, as Part.makeSolid.
std::uint64_t ojc_solid_from_shell(std::uint64_t shell) {
    return guarded([&] {
        BRepBuilderAPI_MakeSolid make(TopoDS::Shell(get(shell)));
        TopoDS_Solid solid = make.Solid();
        BRepLib::OrientClosedSolid(solid);
        return TopoDS_Shape(solid);
    });
}

std::uint64_t ojc_reversed(std::uint64_t id) {
    return guarded([&] { return get(id).Reversed(); });
}

std::uint64_t ojc_translated(std::uint64_t id, const double* v) {
    return guarded([&] {
        gp_Trsf t;
        t.SetTranslation(gp_Vec(v[0], v[1], v[2]));
        return BRepBuilderAPI_Transform(get(id), t, Standard_True).Shape();
    });
}

std::uint64_t ojc_rotated(std::uint64_t id, const double* c, const double* axis, double deg) {
    return guarded([&] {
        gp_Trsf t;
        t.SetRotation(gp_Ax1(pnt(c), dir(axis)), deg * kPi / 180.0);
        return get(id).Moved(TopLoc_Location(t));
    });
}

// A rigid transform by a row-major 3 x 4 matrix, applied to a copy of the geometry.
std::uint64_t ojc_transformed(std::uint64_t id, const double* m) {
    return guarded([&] {
        gp_Trsf t;
        t.SetValues(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10], m[11]);
        return BRepBuilderAPI_Transform(get(id), t, Standard_True).Shape();
    });
}

std::uint64_t ojc_cut(std::uint64_t stock, const std::uint64_t* tools, int n) {
    return guarded([&] {
        BRepAlgoAPI_Cut cut;
        configure(cut);
        cut.SetArguments(occ_list({get(stock)}));
        cut.SetTools(occ_list(list(tools, n)));
        cut.Build();
        if (!cut.IsDone()) throw std::runtime_error("Boolean cut failed");
        return cut.Shape();
    });
}

std::uint64_t ojc_fuse(const std::uint64_t* parts, int n) {
    return guarded([&] {
        std::vector<TopoDS_Shape> v = list(parts, n);
        if (v.size() == 1) return v[0];
        BRepAlgoAPI_Fuse fuse;
        configure(fuse);
        fuse.SetArguments(occ_list({v[0]}));
        fuse.SetTools(occ_list(std::vector<TopoDS_Shape>(v.begin() + 1, v.end())));
        fuse.Build();
        if (!fuse.IsDone()) throw std::runtime_error("Boolean fuse failed");
        return fuse.Shape();
    });
}

std::uint64_t ojc_common(std::uint64_t a, std::uint64_t b) {
    return guarded([&] {
        BRepAlgoAPI_Common common;
        configure(common);
        common.SetArguments(occ_list({get(a)}));
        common.SetTools(occ_list({get(b)}));
        common.Build();
        if (!common.IsDone()) throw std::runtime_error("Boolean common failed");
        return common.Shape();
    });
}

// The sum of the solids' absolute volumes, 0 for a null shape.
double ojc_volume(std::uint64_t id) {
    return guarded_value([&] {
        TopoDS_Shape s = get(id);
        if (s.IsNull()) return 0.0;
        TopTools_IndexedMapOfShape solids;
        TopExp::MapShapes(s, TopAbs_SOLID, solids);
        double v = 0;
        for (int i = 1; i <= solids.Extent(); ++i) v += std::fabs(signed_volume(solids(i)));
        return v;
    }, -1.0);
}

double ojc_signed_volume(std::uint64_t id) {
    return guarded_value([&] { return signed_volume(get(id)); }, NAN);
}

double ojc_area(std::uint64_t id) {
    return guarded_value([&] {
        GProp_GProps g;
        BRepGProp::SurfaceProperties(get(id), g);
        return g.Mass();
    }, -1.0);
}

// 1 valid, 0 invalid, -1 error.
int ojc_is_valid(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] {
        TopoDS_Shape s = get(id);
        return (!s.IsNull() && BRepCheck_Analyzer(s).IsValid()) ? 1.0 : 0.0;
    }, -1.0));
}

// As FreeCAD's isClosed: a shell, wire or edge without free ends, or a solid whose every shell
// is closed (BRep_Tool::IsClosed alone reads a solid's flag, which builders may leave unset).
int ojc_is_closed(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] {
        TopoDS_Shape s = get(id);
        if (s.IsNull()) return 0.0;
        switch (s.ShapeType()) {
            case TopAbs_SOLID:
            case TopAbs_COMPSOLID: {
                for (TopExp_Explorer xp(s, TopAbs_SHELL); xp.More(); xp.Next())
                    if (!BRep_Tool::IsClosed(xp.Current())) return 0.0;
                return 1.0;
            }
            default:
                return BRep_Tool::IsClosed(s) ? 1.0 : 0.0;
        }
    }, -1.0));
}

// The number of subshapes of a kind (0 solid, 1 shell, 2 face, 3 wire, 4 edge, 5 vertex), in
// TopExp::MapShapes order, as FreeCAD lists them.
int ojc_count(std::uint64_t id, int k) {
    return static_cast<int>(guarded_value([&] {
        TopTools_IndexedMapOfShape m;
        TopExp::MapShapes(get(id), kind(k), m);
        return static_cast<double>(m.Extent());
    }, -1.0));
}

// Subshape i (1-based) of a kind.
std::uint64_t ojc_sub(std::uint64_t id, int k, int i) {
    return guarded([&] {
        TopTools_IndexedMapOfShape m;
        TopExp::MapShapes(get(id), kind(k), m);
        if (i < 1 || i > m.Extent()) throw std::runtime_error("subshape index out of range");
        return m(i);
    });
}

int ojc_is_same(std::uint64_t a, std::uint64_t b) {
    return static_cast<int>(guarded_value([&] { return get(a).IsSame(get(b)) ? 1.0 : 0.0; }, -1.0));
}

long long ojc_hash(std::uint64_t id) {
    return static_cast<long long>(guarded_value([&] {
        return static_cast<double>(std::hash<TopoDS_Shape>{}(get(id)) & 0xffffffffffffull);
    }, -1.0));
}

// FreeCAD's BoundBox: the triangulation where there is one, without the tolerance gap.
int ojc_bounds(std::uint64_t id, double* out) {
    return static_cast<int>(guarded_value([&] {
        Bnd_Box b;
        BRepBndLib::Add(get(id), b);
        b.SetGap(0.0);
        if (b.IsVoid()) return 0.0;
        b.Get(out[0], out[1], out[2], out[3], out[4], out[5]);
        return 1.0;
    }, -1.0));
}

// The FreeCAD type name of a face's surface; the returned string is static.
const char* ojc_surface_type(std::uint64_t id) {
    try {
        switch (BRepAdaptor_Surface(TopoDS::Face(get(id))).GetType()) {
            case GeomAbs_Plane: return "Part::GeomPlane";
            case GeomAbs_Cylinder: return "Part::GeomCylinder";
            case GeomAbs_Cone: return "Part::GeomCone";
            case GeomAbs_Sphere: return "Part::GeomSphere";
            case GeomAbs_Torus: return "Part::GeomToroid";
            case GeomAbs_BezierSurface: return "Part::GeomBezierSurface";
            case GeomAbs_BSplineSurface: return "Part::GeomBSplineSurface";
            case GeomAbs_SurfaceOfRevolution: return "Part::GeomSurfaceOfRevolution";
            case GeomAbs_SurfaceOfExtrusion: return "Part::GeomSurfaceOfExtrusion";
            case GeomAbs_OffsetSurface: return "Part::GeomOffsetSurface";
            default: return "Part::GeomSurface";
        }
    } catch (...) {
        return "";
    }
}

// Tessellate a face as FreeCAD's Face.tessellate: returns a malloc'ed array of 9 doubles per
// triangle (free with ojc_free_doubles) and its triangle count in *count, or null on error.
double* ojc_tessellate(std::uint64_t id, double tolerance, int* count) {
    try {
        TopoDS_Face f = TopoDS::Face(get(id));
        BRepMesh_IncrementalMesh mesh(f, tolerance, Standard_False, 0.1, Standard_False);
        TopLoc_Location loc;
        Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(f, loc);
        int nt = tri.IsNull() ? 0 : tri->NbTriangles();
        double* out = static_cast<double*>(std::malloc(sizeof(double) * 9 * (nt ? nt : 1)));
        const gp_Trsf& tr = loc.Transformation();
        bool reversed = f.Orientation() == TopAbs_REVERSED;
        for (int k = 1; k <= nt; ++k) {
            int c[3];
            tri->Triangle(k).Get(c[0], c[1], c[2]);
            if (reversed) std::swap(c[0], c[1]);
            for (int j = 0; j < 3; ++j) {
                gp_Pnt p = tri->Node(c[j]).Transformed(tr);
                out[9 * (k - 1) + 3 * j] = p.X();
                out[9 * (k - 1) + 3 * j + 1] = p.Y();
                out[9 * (k - 1) + 3 * j + 2] = p.Z();
            }
        }
        *count = nt;
        return out;
    } catch (const Standard_Failure& e) {
        last_error = std::string("Open CASCADE: ") + (e.GetMessageString() ? e.GetMessageString() : "failure");
    } catch (const std::exception& e) {
        last_error = e.what();
    } catch (...) {
        last_error = "Open CASCADE failed";
    }
    return nullptr;
}

// An edge's length, as FreeCAD's Edge.Length.
double ojc_length(std::uint64_t id) {
    return guarded_value([&] {
        GProp_GProps g;
        BRepGProp::LinearProperties(get(id), g);
        return g.Mass();
    }, -1.0);
}

int ojc_is_degenerated(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] { return BRep_Tool::Degenerated(TopoDS::Edge(get(id))) ? 1.0 : 0.0; }, -1.0));
}

// The FreeCAD TypeId of an edge's curve; the returned string is static.
const char* ojc_curve_type(std::uint64_t id) {
    try {
        switch (BRepAdaptor_Curve(TopoDS::Edge(get(id))).GetType()) {
            case GeomAbs_Line: return "Part::GeomLine";
            case GeomAbs_Circle: return "Part::GeomCircle";
            case GeomAbs_Ellipse: return "Part::GeomEllipse";
            case GeomAbs_Hyperbola: return "Part::GeomHyperbola";
            case GeomAbs_Parabola: return "Part::GeomParabola";
            case GeomAbs_BezierCurve: return "Part::GeomBezierCurve";
            case GeomAbs_BSplineCurve: return "Part::GeomBSplineCurve";
            case GeomAbs_OffsetCurve: return "Part::GeomOffsetCurve";
            default: return "Part::GeomCurve";
        }
    } catch (...) {
        return "";
    }
}

// n points evenly spaced by arc length along the edge's curve, in its parameter direction, as
// FreeCAD's Edge.discretize(Number=n). Returns the point count written (at most n), -1 on error.
int ojc_edge_points(std::uint64_t id, int n, double* out) {
    return static_cast<int>(guarded_value([&] {
        BRepAdaptor_Curve c(TopoDS::Edge(get(id)));
        GCPnts_UniformAbscissa d(c, n);
        if (!d.IsDone()) throw std::runtime_error("cannot discretize the edge");
        int m = std::min(n, d.NbPoints());
        for (int i = 1; i <= m; ++i) {
            gp_Pnt p = c.Value(d.Parameter(i));
            out[3 * (i - 1)] = p.X();
            out[3 * (i - 1) + 1] = p.Y();
            out[3 * (i - 1) + 2] = p.Z();
        }
        return static_cast<double>(m);
    }, -1.0));
}

// A face's parameter range [u0, u1, v0, v1], as FreeCAD's Face.ParameterRange.
int ojc_uv_bounds(std::uint64_t id, double* out) {
    return static_cast<int>(guarded_value([&] {
        BRepTools::UVBounds(TopoDS::Face(get(id)), out[0], out[1], out[2], out[3]);
        return 1.0;
    }, -1.0));
}

// The point and unit outward normal (by the face's orientation) at (u, v), as
// FreeCAD's Face.valueAt and Face.normalAt.
int ojc_face_point(std::uint64_t id, double u, double v, double* point, double* normal) {
    return static_cast<int>(guarded_value([&] {
        TopoDS_Face f = TopoDS::Face(get(id));
        BRepAdaptor_Surface adapt(f);
        // FreeCAD's normalAt raises where the normal is undefined (a pole or a cusp).
        if (!BRepLProp_SLProps(adapt, u, v, 2, Precision::Confusion()).IsNormalDefined())
            throw std::runtime_error("normal not defined");
        BRepGProp_Face prop(f);
        gp_Pnt p;
        gp_Vec n;
        prop.Normal(u, v, p, n);
        n.Normalize();
        point[0] = p.X(), point[1] = p.Y(), point[2] = p.Z();
        normal[0] = n.X(), normal[1] = n.Y(), normal[2] = n.Z();
        return 1.0;
    }, -1.0));
}

// The parameters of the point of the face's untrimmed surface nearest to p, as FreeCAD's
// Face.Surface.parameter(p).
int ojc_surface_parameter(std::uint64_t id, const double* p, double* uv) {
    return static_cast<int>(guarded_value([&] {
        TopLoc_Location loc;
        TopoDS_Face f = TopoDS::Face(get(id));
        Handle(Geom_Surface) surface = BRep_Tool::Surface(f, loc);
        gp_Pnt q(p[0], p[1], p[2]);
        if (!loc.IsIdentity()) q.Transform(loc.Transformation().Inverted());
        GeomAPI_ProjectPointOnSurf project(q, surface);
        if (project.NbPoints() == 0) throw std::runtime_error("cannot project the point onto the surface");
        project.LowerDistanceParameters(uv[0], uv[1]);
        return 1.0;
    }, -1.0));
}

void ojc_free_doubles(double* p) { std::free(p); }

std::uint64_t ojc_read(const char* path, int iges) {
    return guarded([&] {
        Message::DefaultMessenger()->RemovePrinters(STANDARD_TYPE(Message_Printer));
        if (iges) {
            IGESControl_Reader r;
            if (r.ReadFile(path) != IFSelect_RetDone) throw std::runtime_error("Open CASCADE could not read this IGES file");
            r.TransferRoots();
            return r.OneShape();
        }
        STEPControl_Reader r;
        if (r.ReadFile(path) != IFSelect_RetDone) throw std::runtime_error("Open CASCADE could not read this STEP file");
        r.TransferRoots();
        return r.OneShape();
    });
}

// Sew a shape's faces, as FreeCAD's sewShape.
std::uint64_t ojc_sewn(std::uint64_t id) {
    return guarded([&] {
        BRepBuilderAPI_Sewing sew;
        sew.Load(get(id));
        sew.Perform();
        return sew.SewedShape();
    });
}

std::uint64_t ojc_vertex(const double* p) {
    return guarded([&] { return BRepBuilderAPI_MakeVertex(pnt(p)).Shape(); });
}

// A rectangular planar face as FreeCAD's makePlane(length, width, p, d, xd).
std::uint64_t ojc_plane(double length, double width, const double* p, const double* d, const double* xd) {
    return guarded([&] {
        gp_Pln plane(gp_Ax3(pnt(p), dir(d), dir(xd)));
        return BRepBuilderAPI_MakeFace(plane, 0, length, 0, width).Shape();
    });
}

std::uint64_t ojc_compound(const std::uint64_t* ids, int n) {
    return guarded([&] {
        BRep_Builder b;
        TopoDS_Compound c;
        b.MakeCompound(c);
        for (const auto& s : list(ids, n)) b.Add(c, s);
        return TopoDS_Shape(c);
    });
}

// The section edges of two shapes, as FreeCAD's Shape.section.
std::uint64_t ojc_section(std::uint64_t a, std::uint64_t b) {
    return guarded([&] {
        BRepAlgoAPI_Section op(get(a), get(b), Standard_False);
        op.SetRunParallel(Standard_True);
        op.Build();
        if (!op.IsDone()) throw std::runtime_error("Open CASCADE section failed");
        return op.Shape();
    });
}

// TopAbs_ShapeEnum of a shape (0 compound, 1 compsolid, 2 solid, ...).
int ojc_shape_type(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] { return static_cast<double>(get(id).ShapeType()); }, -1.0));
}

// Direct children, as FreeCAD's childShapes(): placement and orientation accumulated.
int ojc_child_count(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] {
        int n = 0;
        for (TopoDS_Iterator it(get(id)); it.More(); it.Next()) ++n;
        return static_cast<double>(n);
    }, -1.0));
}

std::uint64_t ojc_child(std::uint64_t id, int i) {
    return guarded([&] {
        int n = 0;
        for (TopoDS_Iterator it(get(id)); it.More(); it.Next())
            if (++n == i) return it.Value();
        throw std::runtime_error("child index out of range");
        return TopoDS_Shape();
    });
}

// FreeCAD's Shape.isInside(p, tolerance, checkFace).
int ojc_is_inside(std::uint64_t id, const double* p, double tolerance, int check_face) {
    return static_cast<int>(guarded_value([&] {
        BRepClass3d_SolidClassifier c(get(id));
        c.Perform(pnt(p), tolerance);
        return (c.State() == TopAbs_IN || (check_face && c.IsOnAFace())) ? 1.0 : 0.0;
    }, -1.0));
}

// Whether the surface parameter (u, v) lies inside or on the trimming boundary of a face.
int ojc_face_contains(std::uint64_t id, double u, double v, double tolerance) {
    return static_cast<int>(guarded_value([&] {
        BRepClass_FaceClassifier c(TopoDS::Face(get(id)), gp_Pnt2d(u, v), tolerance);
        return (c.State() == TopAbs_IN || c.State() == TopAbs_ON) ? 1.0 : 0.0;
    }, -1.0));
}

// The minimum distance between two shapes, as FreeCAD's distToShape()[0]; -1 on error.
double ojc_distance(std::uint64_t a, std::uint64_t b) {
    return guarded_value([&] {
        BRepExtrema_DistShapeShape d(get(a), get(b));
        if (!d.IsDone()) throw std::runtime_error("BRepExtrema_DistShapeShape failed");
        return d.Value();
    }, -1.0);
}

// An edge's parameter range, as Edge.FirstParameter and LastParameter.
int ojc_edge_range(std::uint64_t id, double* out) {
    return static_cast<int>(guarded_value([&] {
        BRepAdaptor_Curve c(TopoDS::Edge(get(id)));
        out[0] = c.FirstParameter();
        out[1] = c.LastParameter();
        return 1.0;
    }, -1.0));
}

int ojc_edge_value(std::uint64_t id, double t, double* out) {
    return static_cast<int>(guarded_value([&] {
        gp_Pnt p = BRepAdaptor_Curve(TopoDS::Edge(get(id))).Value(t);
        out[0] = p.X(), out[1] = p.Y(), out[2] = p.Z();
        return 1.0;
    }, -1.0));
}

// An edge's curve on a face, as Face.curveOnSurface: 1 where it is a Geom2d_Line (FreeCAD's
// Line2d; a trimmed line is a Line2dSegment), 2 otherwise; out holds its end points in UV.
int ojc_pcurve(std::uint64_t face, std::uint64_t edge, double* out) {
    return static_cast<int>(guarded_value([&] {
        Standard_Real first, last;
        Handle(Geom2d_Curve) c = BRep_Tool::CurveOnSurface(TopoDS::Edge(get(edge)), TopoDS::Face(get(face)), first, last);
        if (c.IsNull()) throw std::runtime_error("edge has no curve on the face");
        gp_Pnt2d a = c->Value(first), b = c->Value(last);
        out[0] = a.X(), out[1] = a.Y(), out[2] = b.X(), out[3] = b.Y();
        return c->DynamicType() == STANDARD_TYPE(Geom2d_Line) ? 1.0 : 2.0;
    }, -1.0));
}

// The frame of an elementary face surface, as Surface.Center, Axis, Radius (MajorRadius) and
// MinorRadius: [center, axis, radius, minor].
int ojc_surface_frame(std::uint64_t id, double* out) {
    return static_cast<int>(guarded_value([&] {
        BRepAdaptor_Surface a(TopoDS::Face(get(id)));
        gp_Ax3 pos;
        double radius = 0, minor = 0;
        switch (a.GetType()) {
            case GeomAbs_Plane: pos = a.Plane().Position(); break;
            case GeomAbs_Cylinder: pos = a.Cylinder().Position(); radius = a.Cylinder().Radius(); break;
            case GeomAbs_Cone: pos = a.Cone().Position(); radius = a.Cone().RefRadius(); break;
            case GeomAbs_Sphere: pos = a.Sphere().Position(); radius = a.Sphere().Radius(); break;
            case GeomAbs_Torus:
                pos = a.Torus().Position();
                radius = a.Torus().MajorRadius();
                minor = a.Torus().MinorRadius();
                break;
            default: throw std::runtime_error("not an elementary surface");
        }
        gp_Pnt c = pos.Location();
        gp_Dir d = pos.Direction();
        double v[8] = {c.X(), c.Y(), c.Z(), d.X(), d.Y(), d.Z(), radius, minor};
        std::copy(v, v + 8, out);
        return 1.0;
    }, -1.0));
}

namespace {
Handle(Geom_Surface) face_surface(std::uint64_t id) {
    Handle(Geom_Surface) s = BRep_Tool::Surface(TopoDS::Face(get(id)));
    if (s.IsNull()) throw std::runtime_error("face has no surface");
    return s;
}
}  // namespace

// A surface of revolution, as FreeCAD's SurfaceOfRevolution: [location, direction, basis kind
// (1 line, 2 circle, 0 other), circle center, circle axis, circle radius].
int ojc_revolution(std::uint64_t id, double* out) {
    return static_cast<int>(guarded_value([&] {
        Handle(Geom_Surface) s = face_surface(id);
        if (auto t = Handle(Geom_RectangularTrimmedSurface)::DownCast(s)) s = t->BasisSurface();
        auto r = Handle(Geom_SurfaceOfRevolution)::DownCast(s);
        if (r.IsNull()) throw std::runtime_error("not a surface of revolution");
        Handle(Geom_Curve) c = r->BasisCurve();
        if (auto t = Handle(Geom_TrimmedCurve)::DownCast(c)) c = t->BasisCurve();
        gp_Pnt l = r->Location();
        gp_Dir d = r->Direction();
        std::fill(out, out + 14, 0.0);
        out[0] = l.X(), out[1] = l.Y(), out[2] = l.Z(), out[3] = d.X(), out[4] = d.Y(), out[5] = d.Z();
        if (c->IsKind(STANDARD_TYPE(Geom_Line))) {
            out[6] = 1;
        } else if (auto circle = Handle(Geom_Circle)::DownCast(c)) {
            gp_Pnt o = circle->Location();
            gp_Dir a = circle->Axis().Direction();
            out[6] = 2;
            out[7] = o.X(), out[8] = o.Y(), out[9] = o.Z(), out[10] = a.X(), out[11] = a.Y(), out[12] = a.Z();
            out[13] = circle->Radius();
        }
        return 1.0;
    }, -1.0));
}

// Surface.value(u, v) and Surface.getDN(u, v, nu, nv) of a face's surface.
int ojc_surface_dn(std::uint64_t id, double u, double v, int nu, int nv, double* out) {
    return static_cast<int>(guarded_value([&] {
        Handle(Geom_Surface) s = face_surface(id);
        gp_XYZ p = nu == 0 && nv == 0 ? s->Value(u, v).XYZ() : s->DN(u, v, nu, nv).XYZ();
        out[0] = p.X(), out[1] = p.Y(), out[2] = p.Z();
        return 1.0;
    }, -1.0));
}

// Whether the face's surface is periodic in U (bit 0) and V (bit 1).
int ojc_surface_periodic(std::uint64_t id) {
    return static_cast<int>(guarded_value([&] {
        BRepAdaptor_Surface a(TopoDS::Face(get(id)));
        return static_cast<double>((a.IsUPeriodic() ? 1 : 0) | (a.IsVPeriodic() ? 2 : 0));
    }, -1.0));
}

}  // extern "C"
