"""Local MCP tools taking complete, immutable job inputs."""

from importlib.resources import files
import json

from mcp.server.fastmcp import FastMCP
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from . import core, nc, table, turn, volume, surface, surface_stock, orient, ac_nc, methods, feature_stock, parts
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
) -> dict:
    """Start CAM with an inline project or an explicit saved revision. Reuse request_id to retry the same input."""
    return jobs.start(request_id, command, project, revision.model_dump() if revision else None, retain)


@server.tool()
def get_job(job_id: str) -> dict:
    """Return a local CAM job's state, available engine progress, and its result once complete."""
    return jobs.lookup(job_id)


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
    return parts.cutting_report(project)

@server.tool()
def stock_history(project:dict) -> dict:
    """Return reversible stock-removal events on the part inspection grid."""
    from .stock_history import history
    return history(project)

@server.tool()
def estimate_machining_time(project:dict)->dict:
    """Estimate programmed motion plus configured tool and machine delays, by operation."""
    return parts.estimate_time(project)

@server.tool()
def exact_stock(project:dict,step:int|None=None,display_mm:float=.05)->dict:
    """Subtract cutter swept solids from a stock B-rep using native OCCT."""
    from .exact_stock import simulate
    request={"project":project,"display_mm":display_mm}
    if step is not None:request["step"]=step
    return simulate(request)

@server.tool()
def import_iges(iges_base64:str,source_name:str="model.igs",deflection_mm:float=.05)->dict:
    """Import native IGES faces and edges with a selectable chord tolerance in mm."""
    from .step_import import import_encoded
    return import_encoded(iges_base64,source_name,deflection_mm=deflection_mm)

@server.tool()
def import_step(step_base64: str,source_name: str="model.step",deflection_mm:float=.05) -> dict:
    """Read STEP Part 21 file bytes (base64) into named machining faces and edges."""
    from .step_import import import_encoded
    return import_encoded(step_base64,source_name,deflection_mm=deflection_mm)

@server.tool()
def list_capabilities() -> dict:
    """List executable machining capabilities and post dialects."""
    return json.loads(files("axiscam").joinpath("capabilities.json").read_text())


@server.tool()
def project_schema() -> dict:
    """Get the project input schema shared by the CLI and workbench."""
    return core.SCHEMA


@server.tool()
def plan_toolpath(project: dict) -> dict:
    """Compute tool locations, joint angles or synchronized spindle phase for a catalog operation or mesh/centerline project."""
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
    if project.get("kind")=="part":return parts.simulate(project)
    if "method" in project:
        report=feature_stock.simulate(project)
        report.pop("stock_z_mm")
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
def postprocess(project: dict) -> dict:
    """Generate and read back supported virtual milling, turning, tapping or rotary NC."""
    if project.get("kind")=="part":return parts.post(project)
    result = nc.post(project)
    if "readback" not in result:
        result["readback"] = nc.verify(project, result["nc"])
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
def verify_nc(project: dict, nc: str) -> dict:
    """Read back linear NC text and compare motion, feed and spindle with a project."""
    from .nc import verify

    return parts.verify(project,nc) if project.get("kind")=="part" else verify(project, nc)


@server.tool()
def replay_rotary_nc(project: dict, nc: str) -> dict:
    """Verify a virtual milling or LinuxCNC XYZC program and return axes, source lines and programmed motion time."""
    report = parts.replay_nc(project, nc)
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
def simulate_nc_stock(project: dict, nc: str) -> dict:
    """Sweep the ball from verified LinuxCNC XYZAC text and locate positioning contacts by NC line."""
    report = ac_nc.simulate(project, nc)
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
