"""Time the native engine on a large STL: import, part planning, stock simulation and NC.

Generate a test file with scripts/make_bench_stl.py (about 1 GB by default), then run

    python scripts/bench_large_stl.py bench.stl

The part roughs the two largest faces clear of the model's bottom with a 10 mm flat end mill and finishes them radially
with a 6 mm ball, the other faces kept as check surfaces. Each stage prints its wall time and,
on Linux and macOS, the peak resident memory of the engine process.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam import native_engine  # noqa: E402


def stage(label, args, out):
    start = time.perf_counter()
    with open(out, "wb") as sink:
        proc = subprocess.Popen([str(native_engine.binary()), *map(str, args)], stdout=sink, stderr=subprocess.PIPE)
        _, err = proc.communicate()
        try:
            import resource

            peak = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
            peak = f"{peak / (1024 if sys.platform != 'darwin' else 1024 ** 2):.0f} MB (peak so far)"
        except ImportError:
            peak = "n/a"
    if proc.returncode:
        raise SystemExit(f"{label} failed: {err.decode(errors='replace').strip().splitlines()[-1:]}")
    print(f"{label:<10} {time.perf_counter() - start:8.1f} s   {peak}", flush=True)
    return json.loads(Path(out).read_bytes())


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("stl")
    ap.add_argument("--step", type=float, default=1.0, help="radial finishing stepover in mm")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory(prefix="open-jcam-bench-") as folder:
        work = Path(folder)
        os.environ.setdefault("OPEN_JCAM_DATA_DIR", str(work / "data"))
        cad = stage("import", ["import-stl", a.stl], work / "cad.json")
        mesh = cad["mesh"]
        print(f"           {mesh['triangles']} facets, {mesh['faces']} faces, bounds {mesh['bounds_mm']}")
        (lo, hi) = mesh["bounds_mm"]
        # The two largest faces clear of the model's bottom: the top surfaces, not walls or base.
        upper = [f for f in cad["faces"] if f["bounds_mm"][0][2] > lo[2] + 1e-3] or cad["faces"]
        faces = [f["id"] for f in sorted(upper, key=lambda f: -f["area_mm2"])[:2]]
        tool = dict(flute_mm=30, stickout_mm=40, holder_diameter_mm=32, holder_length_mm=40)
        job = dict(version=1, post="linuxcnc", feed_mm_min=3000, entry_feed_mm_min=600, spindle_rpm=12000)
        placeholder = [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]]
        cell = max(0.5, (hi[0] - lo[0]) / 1000, (hi[1] - lo[1]) / 1000)
        part = {
            "kind": "part", "version": 1, "name": "bench",
            "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [lo[0], lo[1], hi[2]],
                        "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
            "tools": [{"id": "T1", "slot": 1, "role": "flat", "diameter_mm": 10, **tool},
                      {"id": "T2", "slot": 2, "role": "ball", "diameter_mm": 6, **tool}],
            "operations": [
                {"id": "rough", "tool": "T1", "setup": "top", "faces": faces, "limit_to_faces": True, "job": {
                    **job, "method": "mesh_rough", "parameters": {
                        "mesh": placeholder, "mesh_origin": [0, 0, 0], "cell": cell,
                        "nx": min(2000, int((hi[0] - lo[0]) / cell) + 1), "ny": min(2000, int((hi[1] - lo[1]) / cell) + 1),
                        "base": lo[2] - hi[2] - 1, "dia": 10, "step": 4, "down": 3, "side": 0.5, "floor": 0.5, "safe": 5}}},
                {"id": "finish", "tool": "T2", "setup": "top", "faces": faces, "limit_to_faces": True, "job": {
                    **job, "method": "mesh_radial", "parameters": {
                        "surface_mesh": placeholder, "dia": 6, "allow": 0, "safe": 5, "surface_step": a.step,
                        "pattern_center": [(hi[0] - lo[0]) / 2, (hi[1] - lo[1]) / 2]}}},
            ],
            "machine": {"model": "xyz", "park": [0, 0, hi[2] - lo[2] + 40, 0, 0], "pivot_mm": [0, 0, 0],
                        "limits": [[-5000, 5000]] * 3 + [[-720, 720]] * 2, "linear_rate": 5000, "rotary_rate": 600,
                        "bodies": [], "collision_pairs": [], "macros": [], "layout": "c_frame_table_xy"},
            "cad": cad,
        }
        for op in part["operations"]:
            op.update(source_sha256=cad["sha256"], source_deflection_mm=cad["deflection_mm"])
        source = work / "part.json"
        source.write_text(json.dumps(part))
        plan = stage("plan", ["plan", source], work / "plan.json")
        print("           moves " + ", ".join(f"{o['id']} {len(o['plan']['moves'])}" for o in plan["operations"]))
        stock = stage("simulate", ["simulate", source], work / "sim.json")["mesh_stock"]
        print(f"           gouges {stock['gouge_cells']} (max {stock['gouge_max_mm']:.3f} mm), "
              f"leftover mean {stock['mean_remaining_mm']:.3f} mm, grid {stock['grid']} at {stock['pitch_mm']:.3f} mm")
        nc = stage("post", ["post", source], work / "nc.json")
        print(f"           {nc['readback']['lines']} NC lines")


if __name__ == "__main__":
    main()
