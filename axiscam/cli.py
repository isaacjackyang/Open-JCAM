import argparse
import json
import os
from pathlib import Path
import sys
from . import exact_stock,stock_history, core, nc, table, turn, volume, surface, surface_stock, orient, ac_nc, methods, feature_stock, parts


def report_progress(stage, done, total):
    print(json.dumps({"progress": {"stage": stage, "done": done, "total": total}}), file=sys.stderr, flush=True)


def main():
    parser = argparse.ArgumentParser(prog="open-jcam", description="Open-JCAM machining workbench")
    parser.add_argument(
        "command",
        choices=[
            "materials","cutting-data","import-step","import-iges","import-stl","exact-stock","estimate-time","stock-history",
            "plan",
            "simulate",
            "post",
            "verify",
            "replay-nc",
            "project-revision",
            "simulate-nc",
            "mcp",
            "solve",
            "audit",
            "volume",
            "surface",
            "orient",
            "methods",
            "method-schema","part-schema","calibrate",
        ],
    )
    parser.add_argument("project", nargs="?", type=Path)
    parser.add_argument("--nc", type=Path, help="NC text file for readback")
    parser.add_argument("--deflection-mm",type=float,default=.05)
    parser.add_argument("--stl-unit",choices=["mm","inch"],default="mm")
    parser.add_argument("--progress",action="store_true",help="write planning progress as JSON lines to stderr")
    args = parser.parse_args()
    if args.command == "mcp":
        from .agent import main as serve

        serve()
        return
    if args.command=="part-schema":
        print(json.dumps(parts.SCHEMA));return
    if args.command=="materials":
        print(json.dumps(parts.MATERIALS,ensure_ascii=False));return
    if args.command=="methods":
        print(json.dumps(methods.CATALOG,ensure_ascii=False))
        return
    try:
        if args.command=="import-stl":
            from .stl_import import import_bytes
            if not args.project:parser.error("import-stl requires an STL file")
            print(json.dumps(import_bytes(args.project.read_bytes(),args.project.name,args.stl_unit),ensure_ascii=False,allow_nan=False));return
        if args.command in ("import-step","import-iges"):
            from .step_import import import_file
            if not args.project:parser.error("import-step requires a STEP file")
            print(json.dumps(import_file(args.project,deflection_mm=args.deflection_mm),ensure_ascii=False));return
        project = json.loads(
            args.project.read_text(encoding="utf-8")
            if args.project
            else sys.stdin.read(),
            parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)),
        )
        if not isinstance(project, dict):
            raise ValueError("expected a project object")
        progress = report_progress if args.progress or os.environ.get("AXISCAM_PROGRESS") == "1" else None
        if args.command == "project-revision":
            from .project_store import revision

            result = revision(project)
        elif args.command == "replay-nc":
            result = parts.replay_nc(
                project, args.nc.read_text(encoding="utf-8") if args.nc else None, progress
            )
        elif args.command in ("verify", "simulate-nc"):
            if not args.nc:
                parser.error(f"{args.command} requires --nc FILE")
            reader = parts.verify if project.get("kind")=="part" and args.command=="verify" else nc.verify if args.command == "verify" else ac_nc.simulate
            result = reader(project, args.nc.read_text(encoding="utf-8"))
        else:
            result = {
                "method-schema": lambda j:methods.contract(j.get("method")),
                "cutting-data":parts.cutting_report,
                "exact-stock":exact_stock.simulate,
                "stock-history":stock_history.history,
                "estimate-time":lambda j: parts.estimate_time(j, progress),
                "calibrate":parts.calibrate,
                "plan": (lambda j:parts.plan(j, progress)) if project.get("kind")=="part" else methods.plan if "method" in project else surface.plan
                if project.get("strategy") == "ball_parallel"
                else core.plan,
                "simulate": (lambda j:parts.simulate(j, progress)) if project.get("kind")=="part" else feature_stock.simulate if "method" in project else surface_stock.simulate
                if project.get("strategy") == "ball_parallel"
                else core.simulate,
                "post": (lambda j:parts.post(j, progress)) if project.get("kind")=="part" else nc.post,
                "solve": table.solve,
                "audit": turn.audit,
                "volume": volume.simulate,
                "surface": surface.plan,
                "orient": orient.plan,
            }[args.command](project)
        print(json.dumps(result, separators=(",", ":"), allow_nan=False))
    except (ValueError, OSError) as error:
        parser.exit(2, f"{error}\n")
