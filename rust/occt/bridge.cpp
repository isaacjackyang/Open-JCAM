// C ABI bridge between the native engine and Open CASCADE.
//
// Every entry point returns a malloc'ed UTF-8 JSON document, freed with ojc_free: the result,
// or {"error": "..."}. Face and edge numbers follow TopExp::MapShapes, as FreeCAD's
// Shape.Faces and Shape.Edges do, so projects keep their FaceN and EdgeN references.
#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepBndLib.hxx>
#include <BRepMesh_IncrementalMesh.hxx>
#include <BRep_Tool.hxx>
#include <Bnd_Box.hxx>
#include <GCPnts_AbscissaPoint.hxx>
#include <GCPnts_QuasiUniformDeflection.hxx>
#include <IFSelect_ReturnStatus.hxx>
#include <IGESControl_Reader.hxx>
#include <Interface_Static.hxx>
#include <Message.hxx>
#include <Message_Messenger.hxx>
#include <Message_ProgressIndicator.hxx>
#include <Message_ProgressScope.hxx>
#include <IMeshTools_Parameters.hxx>
#include <Poly_Triangulation.hxx>
#include <STEPControl_Reader.hxx>
#include <STEPControl_Writer.hxx>
#include <Standard_Failure.hxx>
#include <Standard_Version.hxx>
#include <TopExp.hxx>
#include <TopLoc_Location.hxx>
#include <TopTools_IndexedMapOfShape.hxx>
#include <TopoDS.hxx>
#include <TopoDS_Edge.hxx>
#include <TopoDS_Face.hxx>
#include <TopoDS_Shape.hxx>
#include <TopoDS_Vertex.hxx>
#include <gp_Circ.hxx>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

// Progress of an import, reported to the engine as the share of the whole import done: reading
// the file, transferring it to shapes, discretizing edges, meshing faces and writing facets.
void (*progress_sink)(const char*, double, double) = nullptr;
struct Phase {
    const char* stage;
    double lo, hi;
};
const Phase READ{"cad-read", 0.0, 0.25}, TRANSFER{"cad-transfer", 0.25, 0.45}, EDGES{"edges", 0.45, 0.55},
    MESH{"cad-mesh", 0.55, 0.85}, FACES{"cad-faces", 0.85, 1.0};
void report(const Phase& p, double f) {
    if (progress_sink) progress_sink(p.stage, p.lo + (p.hi - p.lo) * std::min(1.0, std::max(0.0, f)), 1.0);
}
// Forwards an Open CASCADE progress scope as one phase, once per percent, and every 5 s while it
// advances more slowly: the engine gives up an import that reports nothing for a long time.
class PhaseIndicator : public Message_ProgressIndicator {
public:
    explicit PhaseIndicator(const Phase& p) : phase(p) {}
protected:
    void Show(const Message_ProgressScope&, const Standard_Boolean force) override {
        double at = GetPosition();
        auto now = std::chrono::steady_clock::now();
        if (force || at - shown >= 0.01 || (at > shown && now - last >= std::chrono::seconds(5))) {
            shown = at;
            last = now;
            report(phase, at);
        }
    }
private:
    const Phase& phase;
    double shown = -1.0;
    std::chrono::steady_clock::time_point last = std::chrono::steady_clock::now();
};

// Facets a project carries inline; a larger tessellation goes to the native mesh cache only.
const std::size_t INLINE_FACETS = 60000;
const std::size_t INLINE_FACE_FACETS = 20000;
const std::size_t MESH_FACETS = 100000000;

char* give(const std::string& s) {
    char* out = static_cast<char*>(std::malloc(s.size() + 1));
    std::memcpy(out, s.c_str(), s.size() + 1);
    return out;
}

std::string quote(const std::string& s) {
    std::string out = "\"";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') {
            out += '\\';
            out += static_cast<char>(c);
        } else if (c < 0x20) {
            char buf[8];
            std::snprintf(buf, sizeof buf, "\\u%04x", c);
            out += buf;
        } else {
            out += static_cast<char>(c);
        }
    }
    return out + "\"";
}

void number(std::string& out, double v) {
    if (!std::isfinite(v)) throw std::runtime_error("non-finite CAD coordinate");
    char buf[32];
    std::snprintf(buf, sizeof buf, "%.17g", v);
    out += buf;
}

void point(std::string& out, const gp_Pnt& p) {
    out += '[';
    number(out, p.X());
    out += ',';
    number(out, p.Y());
    out += ',';
    number(out, p.Z());
    out += ']';
}

void box(std::string& out, const TopoDS_Shape& s) {
    // FreeCAD's BoundBox: the triangulation where there is one, without the tolerance gap.
    Bnd_Box b;
    BRepBndLib::Add(s, b);
    b.SetGap(0.0);
    if (b.IsVoid()) throw std::runtime_error("CAD shape has no extent");
    double x0, y0, z0, x1, y1, z1;
    b.Get(x0, y0, z0, x1, y1, z1);
    out += '[';
    point(out, gp_Pnt(x0, y0, z0));
    out += ',';
    point(out, gp_Pnt(x1, y1, z1));
    out += ']';
}

const char* surface_type(const TopoDS_Face& f) {
    switch (BRepAdaptor_Surface(f).GetType()) {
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
}

const char* curve_type(GeomAbs_CurveType t) {
    switch (t) {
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
}

void put_u32(std::FILE* f, std::uint32_t v) {
    unsigned char b[4] = {static_cast<unsigned char>(v), static_cast<unsigned char>(v >> 8),
                          static_cast<unsigned char>(v >> 16), static_cast<unsigned char>(v >> 24)};
    if (std::fwrite(b, 1, 4, f) != 4) throw std::runtime_error("cannot write the CAD facet file");
}

void put_f32(std::FILE* f, double v) {
    float x = static_cast<float>(v);
    std::uint32_t u;
    std::memcpy(&u, &x, 4);
    put_u32(f, u);
}

struct Sink {
    std::FILE* f = nullptr;
    ~Sink() {
        if (f) std::fclose(f);
    }
};

TopoDS_Shape read_shape(const char* path, bool iges) {
    Message::DefaultMessenger()->RemovePrinters(STANDARD_TYPE(Message_Printer));
    report(READ, 0.0);
    Handle(PhaseIndicator) transfer = new PhaseIndicator(TRANSFER);
    if (iges) {
        IGESControl_Reader r;
        if (r.ReadFile(path) != IFSelect_RetDone) throw std::runtime_error("Open CASCADE could not read this IGES file");
        report(READ, 1.0);
        r.TransferRoots(transfer->Start());
        return r.OneShape();
    }
    STEPControl_Reader r;
    if (r.ReadFile(path) != IFSelect_RetDone) throw std::runtime_error("Open CASCADE could not read this STEP file");
    report(READ, 1.0);
    r.TransferRoots(transfer->Start());
    return r.OneShape();
}

std::string import_shape(const TopoDS_Shape& shape, double deflection, const char* facets_out) {
    if (shape.IsNull()) throw std::runtime_error("STEP has no faces");
    TopTools_IndexedMapOfShape faces, edges, solids;
    TopExp::MapShapes(shape, TopAbs_FACE, faces);
    TopExp::MapShapes(shape, TopAbs_EDGE, edges);
    TopExp::MapShapes(shape, TopAbs_SOLID, solids);
    if (faces.Extent() == 0) throw std::runtime_error("STEP has no faces");
    if (faces.Extent() > 20000 || edges.Extent() > 100000)
        throw std::runtime_error("STEP topology exceeds the supported model size");

    std::string out = "{\"edges\":[";
    std::vector<bool> kept(edges.Extent() + 1, false);
    bool first = true;
    for (int i = 1; i <= edges.Extent(); ++i) {
        if (i % 64 == 1) report(EDGES, double(i - 1) / edges.Extent());
        const TopoDS_Edge& e = TopoDS::Edge(edges(i));
        if (BRep_Tool::Degenerated(e)) continue;
        kept[i] = true;
        BRepAdaptor_Curve c(e);
        if (!first) out += ',';
        first = false;
        out += "{\"id\":\"Edge" + std::to_string(i) + "\",\"curve\":" + quote(curve_type(c.GetType())) + ",\"points_mm\":[";
        GCPnts_QuasiUniformDeflection d(c, deflection, c.FirstParameter(), c.LastParameter());
        if (!d.IsDone()) throw std::runtime_error("cannot discretize a CAD edge");
        for (int k = 1; k <= d.NbPoints(); ++k) {
            if (k > 1) out += ',';
            point(out, d.Value(k));
        }
        out += ']';
        if (c.GetType() == GeomAbs_Circle) {
            TopoDS_Vertex v1, v2;
            TopExp::Vertices(e, v1, v2);
            gp_Circ circle = c.Circle();
            double length = GCPnts_AbscissaPoint::Length(c, c.FirstParameter(), c.LastParameter());
            double full = 2 * 3.14159265358979323846 * circle.Radius();
            if (!v1.IsNull() && !v2.IsNull() && v1.IsSame(v2) && std::fabs(length - full) <= 1e-7 * std::max(length, full)) {
                out += ",\"circle\":{\"center_mm\":";
                point(out, circle.Location());
                out += ",\"axis\":";
                point(out, gp_Pnt(circle.Axis().Direction().XYZ()));
                out += ",\"radius_mm\":";
                number(out, circle.Radius());
                out += '}';
            }
        }
        out += '}';
    }
    out += "],\"faces\":[";

    // As FreeCAD's Face.tessellate: an incremental mesh with a 0.1 rad angular deflection.
    IMeshTools_Parameters parameters;
    parameters.Deflection = deflection;
    parameters.Angle = 0.1;
    parameters.Relative = Standard_False;
    parameters.InParallel = Standard_False;
    Handle(PhaseIndicator) meshing = new PhaseIndicator(MESH);
    BRepMesh_IncrementalMesh mesh(shape, parameters, meshing->Start());
    Sink sink;
    if (facets_out) {
        sink.f = std::fopen(facets_out, "wb");
        if (!sink.f || std::fwrite("OJFACET1", 1, 8, sink.f) != 8) throw std::runtime_error("cannot write the CAD facet file");
    }
    std::size_t total = 0;
    bool large = false;
    std::vector<std::string> records;
    for (int i = 1; i <= faces.Extent(); ++i) {
        if (i % 16 == 1) report(FACES, double(i - 1) / faces.Extent());
        const TopoDS_Face& f = TopoDS::Face(faces(i));
        TopLoc_Location loc;
        Handle(Poly_Triangulation) tri = BRep_Tool::Triangulation(f, loc);
        int nt = tri.IsNull() ? 0 : tri->NbTriangles();
        if (nt == 0 || total + nt > MESH_FACETS)
            throw std::runtime_error("face tessellation exceeds the machining mesh limits");
        const gp_Trsf& tr = loc.Transformation();
        bool reversed = f.Orientation() == TopAbs_REVERSED;
        std::vector<gp_Pnt> nodes(tri->NbNodes());
        for (int k = 1; k <= tri->NbNodes(); ++k) nodes[k - 1] = tri->Node(k).Transformed(tr);
        // At a spherical pole OCCT can assign different indices to the same
        // point. Drop only collapsed edges, keeping valid steep facets intact.
        auto coincident = [&](int i, int j) {
            const gp_Pnt& a = nodes[i - 1];
            const gp_Pnt& b = nodes[j - 1];
            return a.X() == b.X() && a.Y() == b.Y() && a.Z() == b.Z();
        };
        std::vector<int> corners;
        corners.reserve(3 * nt);
        for (int k = 1; k <= nt; ++k) {
            int a, b, c;
            tri->Triangle(k).Get(a, b, c);
            if (coincident(a, b) || coincident(b, c) || coincident(c, a)) continue;
            if (reversed) std::swap(a, b);  // as FreeCAD flips a reversed face
            corners.push_back(a - 1);
            corners.push_back(b - 1);
            corners.push_back(c - 1);
        }
        nt = static_cast<int>(corners.size() / 3);
        if (!nt) throw std::runtime_error("face tessellation has no usable triangles");
        total += nt;
        // Beyond the inline limits every face keeps its record; their triangles are dropped below.
        if (static_cast<std::size_t>(nt) > INLINE_FACE_FACETS || total > INLINE_FACETS) large = true;
        if (large && !sink.f) throw std::runtime_error("face tessellation exceeds the machining mesh limits");
        if (sink.f) {
            if (nt != tri->NbTriangles()) {
                // Keep unused vertices out of the cache and its bounding box.
                std::vector<int> index(nodes.size(), -1);
                for (int k : corners) index[k] = 0;
                int kept = 0;
                for (std::size_t k = 0; k < nodes.size(); ++k) {
                    if (index[k] < 0) continue;
                    index[k] = kept;
                    nodes[kept++] = nodes[k];
                }
                nodes.resize(kept);
                for (int& k : corners) k = index[k];
            }
            put_u32(sink.f, i);
            put_u32(sink.f, nodes.size());
            put_u32(sink.f, nt);
            for (const gp_Pnt& p : nodes) {
                put_f32(sink.f, p.X());
                put_f32(sink.f, p.Y());
                put_f32(sink.f, p.Z());
            }
            for (int k : corners) put_u32(sink.f, k);
        }
        TopTools_IndexedMapOfShape own;
        TopExp::MapShapes(f, TopAbs_EDGE, own);
        std::set<int> ids;
        for (int k = 1; k <= own.Extent(); ++k) {
            int n = edges.FindIndex(own(k));
            if (n > 0 && kept[n]) ids.insert(n);
        }
        std::string r = "{\"id\":\"Face" + std::to_string(i) + "\",\"surface\":" + quote(surface_type(f)) + ",\"edges\":[";
        bool sep = false;
        for (int n : ids) {
            if (sep) r += ',';
            sep = true;
            r += "\"Edge" + std::to_string(n) + "\"";
        }
        r += "],\"triangles_mm\":[";
        if (!large) {
            for (int k = 0; k < nt; ++k) {
                if (k) r += ',';
                r += '[';
                for (int j = 0; j < 3; ++j) {
                    if (j) r += ',';
                    point(r, nodes[corners[3 * k + j]]);
                }
                r += ']';
            }
        }
        r += "]}";
        records.push_back(std::move(r));
    }
    if (sink.f) put_u32(sink.f, 0);
    if (large) {
        // Faces tessellated before the limits were exceeded drop their inline triangles too.
        for (std::string& r : records) {
            std::size_t at = r.find("\"triangles_mm\":[");
            r = r.substr(0, at) + "\"triangles_mm\":[]}";
        }
    }
    for (std::size_t k = 0; k < records.size(); ++k) {
        if (k) out += ',';
        out += records[k];
    }
    out += "],\"components\":[";
    first = true;
    for (int i = 1; i <= solids.Extent(); ++i) {
        TopTools_IndexedMapOfShape own;
        TopExp::MapShapes(solids(i), TopAbs_FACE, own);
        if (own.Extent() == 0) continue;
        if (!first) out += ',';
        first = false;
        out += "{\"id\":\"Solid" + std::to_string(i) + "\",\"faces\":[";
        for (int k = 1; k <= own.Extent(); ++k) {
            if (k > 1) out += ',';
            out += "\"Face" + std::to_string(faces.FindIndex(own(k))) + "\"";
        }
        out += "],\"bounds_mm\":";
        box(out, solids(i));
        out += '}';
    }
    out += "],\"bounds_mm\":";
    box(out, shape);
    if (facets_out) out += ",\"mesh_facets\":" + std::to_string(total);
    return out + "}";
}

std::string error(const std::string& message) { return "{\"error\":" + quote(message) + "}"; }

}  // namespace

extern "C" char* ojc_occt_version() { return give(OCC_VERSION_COMPLETE); }

#include "manufacturing.hxx"

extern "C" void ojc_free(char* p) { std::free(p); }

// Sets (or clears, with null) the import progress callback: stage, share done, 1.
extern "C" void ojc_set_progress(void (*sink)(const char*, double, double)) { progress_sink = sink; }

// Read a STEP or IGES file and return its topology: faces with surface types, edge ids and
// (within the inline limits) triangles, discretized edges with hole circles, solids and
// bounds. With `facets_out`, every face's tessellation is also written there in the OJFACET1
// format and the result carries `mesh_facets`. With `solid` > 0, that solid is first written
// as a STEP file to `solid_out` and read back, as an assembly component is imported.
extern "C" char* ojc_import(const char* path, int iges, double deflection, int solid, const char* solid_out,
                            const char* facets_out) {
    try {
        if (!(std::isfinite(deflection) && deflection > 0)) return give(error("positive chord tolerance required"));
        TopoDS_Shape shape = read_shape(path, iges != 0);
        if (solid > 0) {
            TopTools_IndexedMapOfShape solids;
            TopExp::MapShapes(shape, TopAbs_SOLID, solids);
            if (solid > solids.Extent()) return give(error("unknown solid"));
            STEPControl_Writer w;
            if (w.Transfer(solids(solid), STEPControl_AsIs) != IFSelect_RetDone || w.Write(solid_out) != IFSelect_RetDone)
                return give(error("cannot export the selected solid"));
            shape = read_shape(solid_out, false);
        }
        return give(import_shape(shape, deflection, facets_out));
    } catch (const Standard_Failure& e) {
        return give(error(std::string("Open CASCADE: ") + (e.GetMessageString() ? e.GetMessageString() : "failure")));
    } catch (const std::exception& e) {
        return give(error(e.what()));
    } catch (...) {
        return give(error("Open CASCADE failed"));
    }
}
