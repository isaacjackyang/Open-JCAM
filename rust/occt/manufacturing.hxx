// Included in bridge.cpp to share the exchange reader, error handling and
// topology numbering. All edits happen on a private copy in an OCCT worker.
#include <BRepAlgoAPI_Common.hxx>
#include <BRepAlgoAPI_Cut.hxx>
#include <BRepAlgoAPI_Defeaturing.hxx>
#include <BRepAlgoAPI_Fuse.hxx>
#include <BRepAlgoAPI_Section.hxx>
#include <BRepBuilderAPI_MakeFace.hxx>
#include <BRepBuilderAPI_MakePolygon.hxx>
#include <BRepBuilderAPI_MakeSolid.hxx>
#include <BRepBuilderAPI_Sewing.hxx>
#include <BRepCheck_Analyzer.hxx>
#include <BRepFeat_SplitShape.hxx>
#include <BRepFilletAPI_MakeChamfer.hxx>
#include <BRepFilletAPI_MakeFillet.hxx>
#include <BRepGProp.hxx>
#include <BRepLib.hxx>
#include <BRepTools.hxx>
#include <BRepOffsetAPI_MakeFilling.hxx>
#include <BRepOffsetAPI_MakeOffsetShape.hxx>
#include <BRepOffsetAPI_MakePipeShell.hxx>
#include <BRepOffsetAPI_MakeThickSolid.hxx>
#include <BRepOffsetAPI_ThruSections.hxx>
#include <BRepPrimAPI_MakeBox.hxx>
#include <BRepPrimAPI_MakeCone.hxx>
#include <BRepPrimAPI_MakeCylinder.hxx>
#include <BRepPrimAPI_MakePrism.hxx>
#include <BRepPrimAPI_MakeRevol.hxx>
#include <BRepPrimAPI_MakeSphere.hxx>
#include <GProp_GProps.hxx>
#include <GeomLib.hxx>
#include <Geom_RectangularTrimmedSurface.hxx>
#include <ShapeFix_Shape.hxx>
#include <ShapeUpgrade_UnifySameDomain.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS_Solid.hxx>
#include <TopoDS_Wire.hxx>
#include <gp_Pln.hxx>
#include <gp_Trsf.hxx>

namespace {
struct Edit {
    const char *op, *mode, *source, *tool, *result;
    const double (*profile)[2];
    const double (*second)[3];
    const std::int32_t *selection;
    std::int32_t n_profile, n_second, n_selection, source_iges, tool_iges;
    double placement[3][4], tool_placement[3][4], axes[3][3], origin[3], size[3], amount;
};
constexpr double model_tol = 1.e-6;
void require_edit(bool valid, const char* message) {
    if (!valid) throw std::runtime_error(message);
}

TopoDS_Shape read_placed(const char* path, bool iges, const double m[3][4]) {
    TopoDS_Shape s = read_shape(path, iges);
    require_edit(!s.IsNull(), "empty exchange shape");
    gp_Trsf t;
    t.SetValues(m[0][0],m[0][1],m[0][2],m[0][3],m[1][0],m[1][1],m[1][2],m[1][3],m[2][0],m[2][1],m[2][2],m[2][3]);
    return s.Moved(TopLoc_Location(t));
}

template<class T>
TopoDS_Shape built(T& op) {
    op.Build();
    require_edit(op.IsDone() && !op.Shape().IsNull(), "cannot construct this feature on the selected geometry");
    return op.Shape();
}

double solid_volume(const TopoDS_Shape& s) {
    GProp_GProps p;
    BRepGProp::VolumeProperties(s, p, true);
    return p.Mass();
}

int shape_count(const TopoDS_Shape& s, TopAbs_ShapeEnum type) {
    TopTools_IndexedMapOfShape parts;
    TopExp::MapShapes(s, type, parts);
    return parts.Extent();
}

TopoDS_Shape combine(const TopoDS_Shape& base, const TopoDS_Shape& body, const std::string& mode) {
    require_edit(!body.IsNull() && BRepCheck_Analyzer(body).IsValid(), "invalid tool body or self-intersecting profile");
    if (mode == "new") return body;
    require_edit(!base.IsNull() && shape_count(base,TopAbs_SOLID)>0 && shape_count(body,TopAbs_SOLID)>0, "Boolean operations require solids");
    TopoDS_Shape result;
    const double before = solid_volume(base);
    if (mode == "add") {
        BRepAlgoAPI_Fuse add(base, body);
        require_edit(add.IsDone(), "cannot fuse these bodies");
        result = add.Shape();
        require_edit(shape_count(result,TopAbs_SOLID) <= shape_count(base,TopAbs_SOLID), "the new feature must touch the solid");
        require_edit(solid_volume(result) > before+1.e-9, "the new feature is entirely inside the solid");
    } else if (mode == "subtract") {
        BRepAlgoAPI_Cut cut(base, body);
        require_edit(cut.IsDone(), "cannot cut these bodies");
        result = cut.Shape();
        require_edit(solid_volume(result) < before-1.e-9, "tool does not remove any material");
    } else if (mode == "intersect") {
        BRepAlgoAPI_Common common(base, body);
        require_edit(common.IsDone(), "cannot intersect these bodies");
        result = common.Shape();
    } else throw std::runtime_error("unknown Boolean operation");
    return result;
}

struct Frame {
    gp_Pnt origin;
    gp_Dir x,y,z;
    static gp_Dir dir(const double a[3]) { return gp_Dir(a[0],a[1],a[2]); }
    explicit Frame(const Edit& e): origin(e.origin[0],e.origin[1],e.origin[2]),
        x(dir(e.axes[0])), y(dir(e.axes[1])), z(dir(e.axes[2])) {}
    gp_Pnt point(double a,double b,double c=0.) const {
        return origin.Translated(gp_Vec(x)*a + gp_Vec(y)*b + gp_Vec(z)*c);
    }
};

template<typename PointAt>
TopoDS_Wire polygon(int count,bool close,PointAt at) {
    if (close && count>1 && at(0).Distance(at(count-1)) < model_tol) --count;
    require_edit(count >= (close ? 3 : 2), "not enough sketch points");
    BRepBuilderAPI_MakePolygon wire;
    for (int i=0; i<count; ++i) {
        if (i>0) require_edit(at(i).Distance(at(i-1)) > model_tol,"coincident sketch points");
        wire.Add(at(i));
    }
    if (close) wire.Close();
    require_edit(wire.IsDone(),"cannot make a wire from this sketch");
    return wire.Wire();
}

TopoDS_Shape make_feature(const Edit& e,const Frame& f,const std::string& op) {
    const gp_Ax2 axis(f.origin,f.z,f.x);
    const double a = e.size[0], b = e.size[1], c = e.size[2];
    if (op == "boolean") return read_placed(e.tool,e.tool_iges!=0,e.tool_placement);
    if (op == "box") {
        require_edit(a>model_tol && b>model_tol && c>model_tol,"positive box dimensions required");
        return BRepPrimAPI_MakeBox(axis,a,b,c).Shape();
    }
    if (op == "cylinder") {
        require_edit(a>model_tol && c>model_tol,"positive cylinder radius and height required");
        return BRepPrimAPI_MakeCylinder(axis,a,c).Shape();
    }
    if (op == "cone") {
        require_edit(a>=0 && b>=0 && std::abs(a-b)>model_tol && c>model_tol,"unequal cone radii and positive height required");
        return BRepPrimAPI_MakeCone(axis,a,b,c).Shape();
    }
    if (op == "sphere") {
        require_edit(a>model_tol,"positive sphere radius required");
        return BRepPrimAPI_MakeSphere(axis,a).Shape();
    }
    auto first = polygon(e.n_profile,true,[&](int i){return f.point(e.profile[i][0],e.profile[i][1]);});
    BRepBuilderAPI_MakeFace face(first,true);
    require_edit(face.IsDone() && BRepCheck_Analyzer(face.Face()).IsValid(), "invalid or self-intersecting closed sketch");
    if (op == "plane") return face.Face();
    if (op == "extrude") {
        require_edit(std::abs(e.amount)>model_tol,"nonzero extrusion height required");
        return BRepPrimAPI_MakePrism(face.Face(), gp_Vec(f.z)*e.amount).Shape();
    }
    if (op == "revolve") {
        require_edit(std::abs(e.amount)>model_tol && std::abs(e.amount)<=360.,"revolution must be between -360 and 360 degrees");
        return BRepPrimAPI_MakeRevol(face.Face(),gp_Ax1(f.origin,f.y), e.amount*std::acos(-1.)/180.).Shape();
    }
    if (op == "loft" || op == "sweep") {
        auto at = [&](int i){return f.point(e.second[i][0],e.second[i][1],e.second[i][2]);};
        auto second = polygon(e.n_second, op=="loft",at);
        if (op == "loft") {
            BRepBuilderAPI_MakeFace last(second,true);
            require_edit(last.IsDone() && BRepCheck_Analyzer(last.Face()).IsValid(),"invalid or nonplanar second sketch");
            BRepOffsetAPI_ThruSections loft(true,true,model_tol);
            loft.AddWire(first);
            loft.AddWire(second);
            return built(loft);
        }
        require_edit(at(0).Distance(f.origin)<model_tol,"sweep path must start at local 0,0,0");
        BRepOffsetAPI_MakePipeShell pipe(second);
        pipe.SetTransitionMode(BRepBuilderAPI_RightCorner);
        pipe.Add(first,false,true);
        pipe.Build();
        require_edit(pipe.IsDone() && pipe.MakeSolid(),"cannot sweep this profile along the path");
        return pipe.Shape();
    }
    throw std::runtime_error("unsupported manufacturing primitive");
}

TopoDS_Shape change_feature(const Edit& e,const Frame& f,const std::string& op,const TopoDS_Shape& base) {
    const bool edgeMode = op=="fillet" || op=="chamfer" || op=="patch";
    TopTools_IndexedMapOfShape parts;
    TopExp::MapShapes(base, edgeMode ? TopAbs_EDGE : TopAbs_FACE, parts);
    TopTools_ListOfShape chosen;
    for (int i=0;i<e.n_selection;i++) {
        require_edit(e.selection[i]>0 && e.selection[i]<=parts.Extent(),"unknown edge or face in source");
        chosen.Append(parts(e.selection[i]));
    }
    if (op=="heal") {
        ShapeFix_Shape fix(base);
        fix.Perform();
        return fix.Shape();
    }
    if (op=="unify") {
        ShapeUpgrade_UnifySameDomain merge(base,true,true,false);
        merge.Build();
        return merge.Shape();
    }
    if (op=="offset") {
        require_edit(std::abs(e.amount)>model_tol,"nonzero offset required");
        BRepOffsetAPI_MakeOffsetShape skin;
        skin.PerformByJoin(base,e.amount,model_tol);
        require_edit(skin.IsDone(),"cannot offset all faces at this distance");
        return skin.Shape();
    }
    if (op=="split") {
        BRepAlgoAPI_Section section(base,gp_Pln(f.origin,f.z),false);
        section.ComputePCurveOn1(true);
        section.Approximation(true);
        section.Build();
        require_edit(section.IsDone(),"section failed");
        BRepFeat_SplitShape split(base);
        int added = 0;
        for (TopExp_Explorer i(section.Shape(),TopAbs_EDGE); i.More(); i.Next()) {
            TopoDS_Shape face;
            if (section.HasAncestorFaceOn1(i.Current(),face) && (chosen.IsEmpty() || chosen.Contains(face))) {
                split.Add(TopoDS::Edge(i.Current()),TopoDS::Face(face));
                ++added;
            }
        }
        require_edit(added>0,"plane misses the selected faces");
        auto result = built(split);
        require_edit(shape_count(result,TopAbs_FACE)>parts.Extent(),"plane does not split any face");
        return result;
    }
    if (op=="sew" || op=="patch") {
        BRepBuilderAPI_Sewing sew(model_tol);
        sew.Add(base);
        if (op=="patch") {
            require_edit(!chosen.IsEmpty(),"select the edges of the opening");
            BRepOffsetAPI_MakeFilling fill;
            for (const auto& part:chosen) fill.Add(TopoDS::Edge(part),GeomAbs_C0);
            sew.Add(built(fill));
        }
        sew.Perform();
        TopoDS_Shape result=sew.SewedShape();
        require_edit(!result.IsNull(),"no sewn shell");
        if (shape_count(result,TopAbs_SHELL)==1 && shape_count(result,TopAbs_SOLID)==0) {
            TopExp_Explorer shell(result,TopAbs_SHELL);
            if (shell.Current().Closed() && shape_count(shell.Current(),TopAbs_FACE)==shape_count(result,TopAbs_FACE)) {
                TopoDS_Solid solid=BRepBuilderAPI_MakeSolid(TopoDS::Shell(shell.Current())).Solid();
                if (BRepLib::OrientClosedSolid(solid)) return solid;
            }
        }
        return result;
    }
    require_edit(!chosen.IsEmpty(),"select at least one face or edge");
    if (op=="extract") {
        BRepBuilderAPI_Sewing sew(model_tol);
        for (const auto& part:chosen) sew.Add(part);
        sew.Perform();
        return sew.SewedShape();
    }
    if (op=="fillet") {
        require_edit(e.amount>model_tol,"positive fillet radius required");
        BRepFilletAPI_MakeFillet make(base);
        for (const auto& part:chosen) make.Add(e.amount,TopoDS::Edge(part));
        return built(make);
    }
    if (op=="chamfer") {
        require_edit(e.amount>model_tol,"positive chamfer distance required");
        BRepFilletAPI_MakeChamfer make(base);
        for (const auto& part:chosen) make.Add(e.amount,TopoDS::Edge(part));
        return built(make);
    }
    if (op=="shell") {
        require_edit(std::abs(e.amount)>model_tol,"nonzero wall thickness required");
        BRepOffsetAPI_MakeThickSolid shell;
        shell.MakeThickSolidByJoin(base,chosen,e.amount,model_tol);
        require_edit(shell.IsDone(),"cannot shell this solid with the requested thickness");
        return shell.Shape();
    }
    if (op=="defeature") {
        BRepAlgoAPI_Defeaturing remove;
        remove.SetShape(base);
        remove.AddFacesToRemove(chosen);
        remove.Build();
        require_edit(remove.IsDone() && !remove.HasWarnings() && !remove.Shape().IsSame(base),
            "cannot heal these faces; select the complete hole, pocket or fillet");
        return remove.Shape();
    }
    require_edit(chosen.Extent()==1,"select exactly one face");
    const auto& selected=TopoDS::Face(chosen.First());
    if (op=="extend") {
        require_edit(e.amount>model_tol,"positive surface extension required");
        double u0,u1,v0,v1;
        BRepTools::UVBounds(selected,u0,u1,v0,v1);
        Handle(Geom_BoundedSurface) surf = new Geom_RectangularTrimmedSurface(
            BRep_Tool::Surface(selected),u0,u1,v0,v1);
        for (bool u : {true,false}) {
            require_edit(u ? !surf->IsUClosed() : !surf->IsVClosed(),"cannot extend a closed surface");
            for (bool after : {true,false}) GeomLib::ExtendSurfByLength(surf,e.amount,1,u,after);
        }
        return BRepBuilderAPI_MakeFace(surf,model_tol).Shape();
    }
    if (op=="thicken") {
        require_edit(std::abs(e.amount)>model_tol,"nonzero wall thickness required");
        BRepOffsetAPI_MakeThickSolid skin;
        skin.MakeThickSolidBySimple(selected,e.amount);
        require_edit(skin.IsDone(),"cannot thicken this surface");
        TopExp_Explorer it(skin.Shape(),TopAbs_SOLID);
        require_edit(it.More(),"thickened surface did not form a solid");
        auto solid=TopoDS::Solid(it.Current());
        require_edit(BRepLib::OrientClosedSolid(solid),"could not orient thickened solid");
        return solid;
    }
    if (op=="move_face") {
        BRepAdaptor_Surface surf(selected);
        require_edit(surf.GetType()==GeomAbs_Plane && std::abs(e.amount)>model_tol,
                     "choose one planar face and enter a signed distance");
        gp_Vec delta(surf.Plane().Axis().Direction());
        if (selected.Orientation()==TopAbs_REVERSED) delta.Reverse();
        auto body = BRepPrimAPI_MakePrism(selected,delta*e.amount,true).Shape();
        return combine(base,body,e.amount>0 ? "add":"subtract");
    }
    throw std::runtime_error("unsupported manufacturing edit");
}

std::string manufacture(const Edit& e) {
    Message::DefaultMessenger()->RemovePrinters(STANDARD_TYPE(Message_Printer));
    Frame frame(e);
    const std::string op=e.op, mode=e.mode;
    TopoDS_Shape base;
    if (*e.source) base=read_placed(e.source,e.source_iges!=0,e.placement);
    TopoDS_Shape result=mode=="edit" ? change_feature(e,frame,op,base) :
        combine(base,make_feature(e,frame,op),mode);
    require_edit(!result.IsNull() && shape_count(result,TopAbs_FACE)>0,"no surface remains after this edit");
    require_edit(BRepCheck_Analyzer(result).IsValid(),"feature would produce invalid geometry");
    const int solids = shape_count(result,TopAbs_SOLID);
    const bool surfaceEdit = op=="patch" || op=="sew" || op=="heal" || op=="unify" || op=="split" || op=="offset";
    const bool makeSurface = op=="plane" || op=="extract" || op=="extend";
    require_edit(solids>0 || makeSurface || (surfaceEdit && shape_count(base,TopAbs_SOLID)==0),"no solid remains after this edit");
    const double volume=solids ? solid_volume(result) : 0.;
    require_edit(!solids || volume>1.e-9,"model does not enclose positive volume");
    STEPControl_Writer writer;
    require_edit(writer.Transfer(result,STEPControl_AsIs)==IFSelect_RetDone && writer.Write(e.result)==IFSelect_RetDone,
                 "cannot export manufacturing STEP");
    // The STEP roundtrip is the authoritative topology used by the workbench.
    const auto check=read_shape(e.result,false);
    require_edit(!check.IsNull() && BRepCheck_Analyzer(check).IsValid() && shape_count(check,TopAbs_SOLID)==solids,
                 "STEP roundtrip changed the validity or solid count");
    const double measured=solids ? solid_volume(check) : 0.;
    require_edit(std::abs(volume-measured)<=1.e-5*std::max(1.,volume),"STEP roundtrip changed the body volume");
    std::string out="{\"solids\":"+std::to_string(solids)+",\"volume_mm3\":";
    number(out,measured);
    return out+"}";
}
} // namespace

extern "C" char* ojc_manufacture(const Edit* edit) {
    try {
        return give(manufacture(*edit));
    } catch (const Standard_Failure& e) {
        return give(error(std::string("Open CASCADE: ")+(e.GetMessageString()?e.GetMessageString():"failure")));
    } catch (const std::exception& e) {
        return give(error(e.what()));
    } catch (...) {
        return give(error("Open CASCADE manufacturing edit failed"));
    }
}
