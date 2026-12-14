import argparse
import json
import os
from pathlib import Path
import sys
from . import asset_store, exact_stock,stock_history, core, nc, table, turn, volume, surface, surface_stock, orient, ac_nc, methods, feature_stock, parts


def report_progress(stage, done, total):
    print(json.dumps({"progress": {"stage": stage, "done": done, "total": total}}), file=sys.stderr, flush=True)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(prog="open-jcam", description="Open-JCAM machining workbench")
    parser.add_argument(
        "command",
        choices=[
            "materials","cutting-data","import-step","import-iges","import-stl","import-hypermill","compare-cad","exact-stock","estimate-time","stock-history","prepare-native-face",
            "plan",
            "simulate",
            "post",
            "verify",
            "replay-nc",
            "project-revision",
            "asset-put",
            "asset-get",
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
    nc_source = parser.add_mutually_exclusive_group()
    nc_source.add_argument("--nc", type=Path, help="NC text file for readback")
    nc_source.add_argument("--nc-asset", help="local NC asset SHA-256 for readback")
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
        if args.command == "asset-put":
            if not args.project:
                parser.error("asset-put requires a local file")
            print(json.dumps(asset_store.store_file(args.project)))
            return
        if args.command=="import-stl":
            from .native_engine import import_stl
            if not args.project:parser.error("import-stl requires an STL file")
            print(json.dumps(import_stl(args.project,args.project.name,args.stl_unit),ensure_ascii=False,allow_nan=False));return
        if args.command=="import-hypermill":
            from .hypermill import import_bytes as read_dwg
            if not args.project:parser.error("import-hypermill requires a DWG file")
            print(json.dumps(read_dwg(args.project.read_bytes(),args.project.name),ensure_ascii=False,allow_nan=False));return
        if args.command in ("import-step","import-iges"):
            from .native_engine import import_cad
            from .step_import import MAX_BYTES
            if not args.project:parser.error("import-step requires a STEP file")
            with args.project.open("rb") as stream:data=stream.read(MAX_BYTES+1)
            print(json.dumps(import_cad(data,args.project.name,deflection_mm=args.deflection_mm),ensure_ascii=False));return
        project = json.loads(
            args.project.read_text(encoding="utf-8")
            if args.project
            else sys.stdin.read(),
            parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)),
        )
        if not isinstance(project, dict):
            raise ValueError("expected a project object")
        progress = report_progress if args.progress or os.environ.get("AXISCAM_PROGRESS") == "1" else None
        from . import native_engine
        if native_engine.uses_mesh_cache(project) and args.command in (
                "plan", "simulate", "post", "estimate-time", "cutting-data", "stock-history",
                "verify", "simulate-nc", "replay-nc"):
            # Large STL and STEP/IGES parts read with the native engine live in its mesh cache.
            text = None
            if args.command in ("verify", "simulate-nc", "replay-nc"):
                if args.command != "replay-nc" and not args.nc and not args.nc_asset:
                    parser.error(f"{args.command} requires --nc FILE or --nc-asset SHA256")
                if args.nc:
                    text = args.nc.read_text(encoding="utf-8")
                elif args.nc_asset:
                    text = asset_store.nc_text(None, args.nc_asset)
            print(json.dumps(native_engine.delegate(args.command, project, progress is not None, nc=text),
                             separators=(",", ":"), allow_nan=False))
            return
        if args.command == "asset-get":
            result = asset_store.get_asset(project.get("sha256"), project.get("offset", 0),
                                           project.get("max_bytes", asset_store.CHUNK_BYTES))
        elif args.command == "project-revision":
            from .project_store import revision

            result = revision(project)
        elif args.command == "prepare-native-face":
            from .native_engine import prepare_native_face

            result = prepare_native_face(project)
        elif args.command == "compare-cad":
            from .native_engine import compare_cad

            result = compare_cad(project)
        elif args.command == "replay-nc":
            text = args.nc.read_text(encoding="utf-8") if args.nc else None
            if args.nc_asset:
                text = asset_store.nc_text(None, args.nc_asset)
            result = parts.replay_nc(project, text, progress)
        elif args.command in ("verify", "simulate-nc"):
            if not args.nc and not args.nc_asset:
                parser.error(f"{args.command} requires --nc FILE or --nc-asset SHA256")
            reader = parts.verify if project.get("kind")=="part" and args.command=="verify" else nc.verify if args.command == "verify" else ac_nc.simulate
            text = args.nc.read_text(encoding="utf-8") if args.nc else asset_store.nc_text(None, args.nc_asset)
            result = reader(project, text)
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
