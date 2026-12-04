"""Local MCP tools taking complete, immutable job inputs."""

from importlib.resources import files
import json
from typing import Literal

from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt
from . import asset_store, core, nc, table, turn, volume, surface, surface_stock, orient, ac_nc, methods, feature_stock, parts
from .jobs import Command, Jobs
from .project_store import MAX_REVISION, revision

server = FastMCP(
    "Open-JCAM",
    instructions="All coordinates and lengths are in mm. Use project_schema to discover inputs.",
)
jobs = Jobs()

class JobRevision(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: str
    revision_number: int = Field(strict=True, ge=1, le=MAX_REVISION)


JobResultMode = Literal["inline", "summary", "assets"]


def _cached(project):
    """Parts on the native mesh cache (large STL, and STEP/IGES read with the native engine) are
    planned and checked by the native engine; the Python core cannot read the cache."""
    from .native_engine import uses_mesh_cache
    return uses_mesh_cache(project)


def _native(command, project, nc=None):
    from .native_engine import delegate
    return delegate(command, project, nc=nc)


def job_report(report, mode):
    if mode == "inline" or "result" not in report:
        return report
    report = dict(report)
    result = report.pop("result")
    if mode == "assets":
        report["result_assets"] = asset_store.store_report(result)
    return report


@server.tool()
def project_revision(
    project_id: str, revision_number: int | None = None,
    expected_revision: int | None = None, project: dict | None = None,
) -> dict:
    """Read the latest or a specified workpiece revision, or save a new revision with an expected base."""
    request = {"project_id": project_id}
    if revision_number is not None:
        request["revision_number"] = revision_number
    if expected_revision is not None:
        request["expected_revision"] = expected_revision
    if project is not None:
        request["project"] = project
    return revision(request)


@server.tool()
def start_job(
    request_id: str, command: Command, project: dict | None = None,
    revision: JobRevision | None = None, retain: StrictBool = False,
    result_mode: JobResultMode = "inline",
) -> dict:
    """Start CAM from an inline project or a saved revision. Retained requests keep their job ID across MCP sessions."""
    report = jobs.start(request_id, command, project, revision.model_dump() if revision else None, retain)
    return job_report(report, result_mode)


@server.tool()
def get_job(job_id: str, result_mode: JobResultMode = "inline") -> dict:
    """Read CAM progress or a final result inline, as a summary, or as ordered JSON assets."""
    return job_report(jobs.lookup(job_id), result_mode)


@server.tool()
def cancel_job(job_id: str) -> dict:
    """Cancel a running local CAM job without publishing a partial result."""
    return jobs.lookup(job_id, cancel=True)


@server.tool()
def machining_materials() -> dict:
    """List workpiece grades, supply conditions and representative cutting profiles."""
    return parts.MATERIALS

@server.tool()
def recommend_cutting_data(project:dict) -> dict:
    """Calculate operation starting values using the selected workpiece grade and assigned tools."""
    if _cached(project):
        return _native("cutting-data", project)
    return parts.cutting_report(project)

@server.tool()
def stock_history(project:dict) -> dict:
    """Return reversible stock-removal events on the part inspection grid."""
    from .stock_history import history
    if _cached(project):
        return _native("stock-history", project)
    return history(project)

@server.tool()
def estimate_machining_time(project:dict)->dict:
    """Estimate programmed motion plus configured tool and machine delays, by operation."""
    if _cached(project):
        return _native("estimate-time", project)
    return parts.estimate_time(project)

@server.tool()
def exact_stock(project:dict,step:int|float|None=None,display_mm:float=.05,sweep_mm:float=.05)->dict:
    """Subtract cutter swept solids from a stock B-rep using native OCCT."""
    from .exact_stock import simulate
    request={"project":project,"display_mm":display_mm,"sweep_mm":sweep_mm}
    if step is not None:request["step"]=step
    return simulate(request)

@server.tool()
def store_asset(data_base64: str) -> dict:
    """Store immutable binary data locally and return its SHA-256 and byte size."""
    return asset_store.store_encoded(data_base64)


@server.tool()
def get_asset(sha256: str, offset: StrictInt = 0, max_bytes: StrictInt = asset_store.CHUNK_BYTES) -> dict:
    """Read a base64-encoded byte range from a previously stored asset."""
    return asset_store.get_asset(sha256, offset, max_bytes)


def exchange_topology(encoded, digest, source_name, deflection_mm):
    import base64

    from .native_engine import import_cad
    from .step_import import MAX_BYTES

    if (encoded is None) == (digest is None):
        raise ValueError("provide exactly one of inline CAD data or asset_sha256")
    if encoded is not None:
        if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_BYTES + 2) // 3):
            raise ValueError("STEP payload exceeds 32 MiB")
        return import_cad(base64.b64decode(encoded, validate=True), source_name, deflection_mm=deflection_mm)
    report = import_cad(asset_store.read_asset(digest), source_name,
                        deflection_mm=deflection_mm, include_original=False)
    report["exchange_asset_sha256"] = digest
    return report


@server.tool()
def import_iges(iges_base64: str | None = None, source_name: str = "model.igs",
                deflection_mm: float = .05, asset_sha256: str | None = None) -> dict:
    """Import native IGES faces and edges from inline bytes or a local asset."""
    return exchange_topology(iges_base64, asset_sha256, source_name, deflection_mm)

@server.tool()
def import_step(step_base64: str | None = None, source_name: str = "model.step",
                deflection_mm: float = .05, asset_sha256: str | None = None) -> dict:
    """Import STEP Part 21 machining faces and edges from inline bytes or a local asset."""
    return exchange_topology(step_base64, asset_sha256, source_name, deflection_mm)


@server.tool()
def prepare_native_face(request: dict) -> dict:
    """Prepare a five-axis ball job for a native STEP or IGES cylinder, sphere, or trimmed spline.

    Supply asset_sha256 and face (for example Face1). Optional settings are source_name,
    model_axes, model_origin_mm, exchange_placement, dia, step, allow, chord and safe.
    Set rest_axial=true with tool_assembly to prepare verified axial links for
    use with voxel_rest on a part operation. Use link_search=true with axis_search,
    machine_travel and optional link_side_mm and link_max_turns for a side exit. Set
    link_axis_search=true to allow one verified change of tool axis per access link.
    Side exits require a part with imported 3D stock or stock from earlier verified operations.
    With axis_search and machine_travel, supply optional fixture_bounds_mm to include
    clearance-expanded scene fixture bounds [minXYZ, maxXYZ] in setup coordinates.
    """
    from .native_engine import prepare_native_face as prepare

    return prepare(request)

@server.tool()
def compare_cad_geometry(request: dict) -> dict:
    """Match selected face and edge IDs between original STEP or IGES revisions."""
    from .native_engine import compare_cad

    return compare_cad(request)

@server.tool()
def list_capabilities() -> dict:
    """List executable machining capabilities and post dialects."""
    return json.loads(files("axiscam").joinpath("capabilities.json").read_text(encoding="utf-8"))


@server.tool()
def project_schema() -> dict:
    """Get the project input schema shared by the CLI and workbench."""
    return core.SCHEMA


@server.tool()
def plan_toolpath(project: dict) -> dict:
    """Compute tool locations, joint angles or synchronized spindle phase for a catalog operation or mesh/centerline project."""
    if _cached(project):
        return _native("plan", project)
    if project.get("kind")=="part":return parts.plan(project)
    if "method" in project:
        return methods.plan(project)
    return (
        surface.plan(project)
        if project.get("strategy") == "ball_parallel"
        else core.plan(project)
    )


@server.tool()
def simulate(project: dict) -> dict:
    """Simulate final stock and return the measured volume and grid dimensions."""
    if project.get("kind")=="part":
        return _native("simulate", project) if _cached(project) else parts.simulate(project)
    if "method" in project:
        report=feature_stock.simulate(project) if not _cached(project) else _native("simulate", project)
        report.pop("stock_z_mm", None)
        return report
    if project.get("strategy") == "ball_parallel":
        result = surface_stock.simulate(project)
        return {
            k: v for k, v in result.items() if k not in ("stock_z_mm", "target_z_mm")
        }
    result = core.simulate(project)
    return {k: v for k, v in result.items() if k not in ("grid", "moves")} | {
        "nx": result["grid"]["nx"],
        "ny": result["grid"]["ny"],
        "move_count": len(result["moves"]),
    }


@server.tool()
def postprocess(project: dict, store_nc: StrictBool = False) -> dict:
    """Generate and read back supported virtual milling, turning, tapping or rotary NC."""
    if _cached(project):
        result = _native("post", project)
    else:
        result = parts.post(project) if project.get("kind") == "part" else nc.post(project)
    if "readback" not in result:
        result["readback"] = _native("verify", project, result["nc"]) if _cached(project) else nc.verify(project, result["nc"])
    if store_nc:
        result["nc_asset"] = asset_store.store_asset(result.pop("nc").encode("utf-8"))
    return result


@server.tool()
def solve_table_motion(motion: dict) -> dict:
    """Solve virtual XYZ, A and A/C table motions in millimetres and degrees."""
    return table.solve(motion)


@server.tool()
def table_motion_schema() -> dict:
    """Get input schema for solve_table_motion."""
    return table.SCHEMA


@server.tool()
def audit_millturn(sequence: dict) -> dict:
    """Check tool, auxiliary acknowledgement and spindle interlocks for an XYZC event sequence."""
    return turn.audit(sequence)


@server.tool()
def millturn_schema() -> dict:
    """Get the XYZC event sequence input schema."""
    return turn.SCHEMA


@server.tool()
def simulate_ball_stock(motion: dict) -> dict:
    """Measure a moving ball-tip sweep on solid stock, including positioning contacts."""
    result = volume.simulate(motion)
    result["removed_cells"] = len(result.pop("removed"))
    return result


@server.tool()
def verify_nc(project: dict, nc: str | None = None, nc_asset_sha256: str | None = None) -> dict:
    """Read back linear NC text and compare motion, feed and spindle with a project."""
    from .nc import verify

    text = asset_store.nc_text(nc, nc_asset_sha256)
    if _cached(project):
        return _native("verify", project, text)
    return parts.verify(project, text) if project.get("kind") == "part" else verify(project, text)


@server.tool()
def replay_rotary_nc(project: dict, nc: str | None = None, nc_asset_sha256: str | None = None) -> dict:
    """Return verified NC motion, source lines, time, and supported milling or XYZC sample stock history."""
    text = asset_store.nc_text(nc, nc_asset_sha256)
    report = _native("replay-nc", project, text) if _cached(project) else parts.replay_nc(project, text)
    report["trace"] = report.pop("plan")["trace"]
    return report


@server.tool()
def surface_schema() -> dict:
    """Get the ball-end mesh finishing project schema for plan_toolpath and postprocess."""
    return surface.SCHEMA


@server.tool()
def surface_motion_schema() -> dict:
    """Get the mesh-to-A/C planning input schema."""
    return orient.SCHEMA


@server.tool()
def plan_surface_motion(project: dict) -> dict:
    """Derive virtual five-axis poses and solve XYZAC samples for an upper mesh."""
    return orient.plan(project)


@server.tool()
def simulate_nc_stock(project: dict, nc: str | None = None, nc_asset_sha256: str | None = None) -> dict:
    """Sweep the ball from verified LinuxCNC XYZAC text and locate positioning contacts by NC line."""
    text = asset_store.nc_text(nc, nc_asset_sha256)
    report = _native("simulate-nc", project, text) if _cached(project) else ac_nc.simulate(project, text)
    report["removed_cells"] = len(report.pop("removed"))
    return report


@server.tool()
def machining_methods(method: str = "") -> dict:
    """List machining families, or get the input schema for one method ID."""
    return methods.contract(method) if method else methods.CATALOG


@server.tool()
def part_schema() -> dict:
    """Get the ordered part, machine, setup, tool, STEP reference and controller schema."""
    return parts.SCHEMA

@server.tool()
def calibrate_pivot(measurements:dict) -> dict:
    """Fit a virtual A/C common pivot from measured points on two rotary sweeps."""
    return parts.calibrate(measurements)

def main():
    server.run(transport="stdio")
