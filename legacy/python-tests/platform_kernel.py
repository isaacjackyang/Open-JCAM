"""Exercise installed Python and Rust kernel entry points on a real OS runtime."""

import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from axiscam import methods
from axiscam.freecad_runtime import resolve_runtime
from test_engine import NATIVE, ROOT, fixture


def run(command, cwd, env, request=None):
    payload = json.dumps(request).encode("utf-8") if request is not None else None
    result = subprocess.run(command, input=payload, cwd=cwd, env=env, capture_output=True, timeout=180)
    if result.returncode:
        raise RuntimeError(result.stderr.decode("utf-8", errors="replace").strip())
    return json.loads(result.stdout)


def check_test_part(cad):
    """The default test part: a 50 x 50 x 30 mm block, a spherical cap rising to Z36 from a
    30 mm opening on top, and a rational B-spline dome recess 42 mm across and 8 mm deep below."""
    surfaces = sorted(f["surface"] for f in cad["faces"])
    assert surfaces == ["Part::GeomBSplineSurface"] + ["Part::GeomPlane"] * 6 + ["Part::GeomSphere"], surfaces
    points = [p for f in cad["faces"] for t in f["triangles_mm"] for p in t]
    lo = [min(p[k] for p in points) for k in range(3)]
    hi = [max(p[k] for p in points) for k in range(3)]
    assert all(math.isclose(a, b, abs_tol=1e-3) for a, b in zip(lo + hi, [-25, -25, 0, 25, 25, 36])), (lo, hi)
    dome = next(f for f in cad["faces"] if f["surface"] == "Part::GeomBSplineSurface")
    top = max(p[2] for t in dome["triangles_mm"] for p in t)
    assert math.isclose(top, 8, abs_tol=0.06), top


def cut_segments(moves):
    return [(u["xyz"], v["xyz"]) for u, v in zip(moves, moves[1:]) if v["kind"] == "cut"]


def path_gap(segments, points):
    """The largest distance from a point to the nearest of the segments."""
    def dist(p, a, b):
        d = [b[k] - a[k] for k in range(3)]
        dd = sum(x * x for x in d)
        t = 0 if dd == 0 else max(0, min(1, sum((p[k] - a[k]) * d[k] for k in range(3)) / dd))
        return math.dist(p, [a[k] + t * d[k] for k in range(3)])
    worst = 0
    for p in points:
        near = [s for s in segments if all(min(s[0][k], s[1][k]) - 0.5 <= p[k] <= max(s[0][k], s[1][k]) + 0.5 for k in range(3))]
        worst = max(worst, min((dist(p, a, b) for a, b in near), default=math.inf))
    return worst


def check_cached_facet_planners(folder, env):
    """With the native engine every STEP part is cached; at the default chord TEST.step stays
    within the inline limits, so its faces keep their exact triangles. Equidistant and scallop
    finishing on the spherical cap plan the same from the cache as from those triangles."""
    env = env | {"OPEN_JCAM_DATA_DIR": str(folder / "data"), "OPEN_JCAM_NATIVE": str(NATIVE)}
    cad = run([str(NATIVE), "import-step", str(ROOT / "examples/TEST.step")], folder, env)
    assert cad["mesh"]["exact_faces"], cad["mesh"]
    check_test_part(cad)
    cap = next(f for f in cad["faces"] if f["surface"] == "Part::GeomSphere")
    origin = [-25, -25, 36]
    inline = [[[q[k] - origin[k] for k in range(3)] for q in t] for t in cap["triangles_mm"]]
    handle = {"mesh_cache": cad["mesh"]["cache"], "faces": [cap["id"]], "model_origin_mm": origin,
              "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]]}
    # The cache starts at the first open boundary edge, as the page picks it on inline faces.
    seen = {}
    for i, t in enumerate(inline):
        for j in range(3):
            key = tuple(sorted((tuple(t[j]), tuple(t[(j + 1) % 3]))))
            seen[key] = None if key in seen else [i, j]
    seed = next(v for v in seen.values() if v)
    job = dict(version=1, post="linuxcnc", feed_mm_min=1200, entry_feed_mm_min=300, spindle_rpm=12000)
    common = {"seed_edges": [seed], "subdivisions": 1, "dia": 4, "allow": 0, "safe": 4}
    for method, params in (("surface_equidistant", {**common, "surface_step": 2}),):
        start = perf_counter()
        a, b = (run([str(NATIVE), "plan"], folder, env, {**job, "method": method, "parameters": {**params, "surface_mesh": mesh}})
                for mesh in (inline, handle))
        # The cache keeps vertices in single precision, so a contour passing a vertex can split
        # a few segments differently: the paths must coincide, not their point counts.
        n, m = len(a["moves"]), len(b["moves"])
        assert n > 10 and abs(n - m) <= 0.02 * n, (n, m)
        gap = path_gap(cut_segments(a["moves"]), [v["xyz"] for v in b["moves"] if v["kind"] == "cut"])
        assert gap < 0.01, gap
        print(f"{method} on the cached cap matches inline: {len(b['moves'])} moves in {perf_counter() - start:.1f} s", flush=True)
    # A scallop bound whose passes exceed the inline workload budget is certified on the cache.
    start = perf_counter()
    plan = run([str(NATIVE), "plan"], folder, env,
               {**job, "method": "mesh_scallop", "parameters": {**common, "scallop": 0.3, "surface_mesh": handle}})
    assert plan["scallop_bound_mm"] == 0.3 and len(plan["moves"]) > 10, plan.get("scallop_bound_mm")
    print(f"mesh_scallop 0.3 mm on the cached cap: {len(plan['moves'])} moves in {perf_counter() - start:.1f} s", flush=True)


def check_fine_test_part(folder, env):
    """At the finest chord, 0.001 mm, TEST.step tessellates to several hundred thousand facets, beyond the 60000 a project carries
    inline: both CLIs cache the same full mesh, and the native engine finishes the spherical
    cap from that cache."""
    # An installed Python package finds the native engine through OPEN_JCAM_NATIVE.
    env = env | {"OPEN_JCAM_DATA_DIR": str(folder / "data"), "OPEN_JCAM_NATIVE": str(NATIVE)}
    step = ROOT / "examples/TEST.step"
    meshes = []
    for label, cli in (("Python", [sys.executable, "-m", "open_jcam"]), ("Rust", [str(NATIVE)])):
        start = perf_counter()
        cad = run([*cli, "import-step", str(step), "--deflection-mm", "0.001"], folder, env)
        mesh = cad["mesh"]
        assert mesh["triangles"] > 60000 and mesh["faces"] == 8 == len(cad["faces"]), mesh
        assert all(math.isclose(a, b, abs_tol=1e-3) for a, b in
                   zip(mesh["bounds_mm"][0] + mesh["bounds_mm"][1], [-25, -25, 0, 25, 25, 36])), mesh
        assert (folder / "data" / "meshes" / (mesh["cache"] + ".ojm")).is_file()
        print(f"{label} cached STEP mesh: {mesh['triangles']} facets in {perf_counter() - start:.1f} s", flush=True)
        meshes.append((mesh, cad))
    assert meshes[0][0] == meshes[1][0]
    cad = meshes[1][1]
    cap = next(f["id"] for f in cad["faces"] if f["surface"] == "Part::GeomSphere")
    tool = dict(flute_mm=8, stickout_mm=18, holder_diameter_mm=16, holder_length_mm=25)
    job = dict(version=1, post="linuxcnc", feed_mm_min=1200, entry_feed_mm_min=300, spindle_rpm=12000)
    part = {
        "kind": "part", "version": 1, "name": "TEST",
        "setups": [{"id": "top", "wcs": 54, "origin_mm": [0, 0, 0], "model_origin_mm": [-25, -25, 36],
                    "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "escape": "Z"}],
        "tools": [{"id": "T3", "slot": 3, "role": "ball", "diameter_mm": 4, **tool}],
        "operations": [{
            "id": "finish", "tool": "T3", "setup": "top", "faces": [cap], "limit_to_faces": True,
            "source_sha256": cad["sha256"], "source_deflection_mm": cad["deflection_mm"],
            "job": {**job, "method": "mesh_radial", "parameters": {
                "surface_mesh": [[[0, 0, -1], [1, 0, -1], [0, 1, -1]]], "dia": 4, "allow": 0, "safe": 4,
                "surface_step": 2, "pattern_center": [25, 25]}},
        }],
        "machine": {"model": "xyz", "park": [0, 0, 40, 0, 0], "pivot_mm": [0, 0, 0],
                    "limits": [[-200, 200]] * 3 + [[-720, 720]] * 2, "linear_rate": 2400, "rotary_rate": 600,
                    "bodies": [], "collision_pairs": [], "macros": [], "layout": "c_frame_table_xy"},
        "cad": cad,
    }
    source = folder / "fine.part.json"
    source.write_text(json.dumps(part), encoding="utf-8")
    start = perf_counter()
    plan = run([str(NATIVE), "plan", str(source)], folder, env)["operations"][0]["plan"]
    cuts = [m["xyz"] for m in plan["moves"] if m["kind"] == "cut"]
    assert len(cuts) > 1000 and plan["native_mesh"]["drive"] > 5000, plan["native_mesh"]
    # The crown is Z0. Open CASCADE fans the sphere's pole, so the first cut points along a radial
    # line lie about a millimetre apart, and the swept check lifts that segment a little rather
    # than let the ball dip into the facets.
    top = max(p[2] for p in cuts)
    assert 0.0005 < top < 0.02, top
    print(f"Native finish on the cached STEP cap: {len(cuts)} cuts, top Z{top:.4f}, in {perf_counter() - start:.1f} s",
          flush=True)
    # Exact B-rep removal still reads the original STEP; the native core plans from the cache.
    # Each cutter location is a solid Boolean, so the first 40 (entry and the crown) suffice.
    from axiscam.exact_stock import simulate

    part["inspection_stock"] = {"min_mm": [0, 0, -36], "max_mm": [50, 50, 0], "pitch_mm": 0.5}
    os.environ.update(OPEN_JCAM_DATA_DIR=env["OPEN_JCAM_DATA_DIR"], OPEN_JCAM_NATIVE=env["OPEN_JCAM_NATIVE"])
    start = perf_counter()
    stock = simulate({"project": part, "step": 40}, python=env["AXISCAM_FREECAD_PYTHON"], lib=env["AXISCAM_FREECAD_LIB"])
    assert stock["kernel"] == "Open CASCADE B-rep" and stock["removed_mm3"] > 0, stock
    print(f"Exact stock on the cached STEP part: {stock['removed_mm3']:.3f} mm3 in {perf_counter() - start:.1f} s", flush=True)


def main():
    python, lib = resolve_runtime()
    env = os.environ | {"AXISCAM_FREECAD_PYTHON": python, "AXISCAM_FREECAD_LIB": lib}
    env.pop("PYTHONPATH", None)
    part = fixture("arc.part.json")
    job = methods.example("slot")
    job["parameters"].update(length=8, depth=1, down=1, channel=4)
    part["operations"][0]["job"] = job
    part["inspection_stock"] = {"min_mm": [-4, -4, -2], "max_mm": [14, 6, 0], "pitch_mm": .25}
    with TemporaryDirectory(prefix="Open-JCAM 刀位 ") as workspace:
        folder = Path(workspace)
        for label, cli in (("Python", [sys.executable, "-m", "open_jcam"]), ("Rust", [str(NATIVE)])):
            start = perf_counter()
            for method, name, kind in (("import-step", "sloped-plate.step", "step_topology"),
                                       ("import-iges", "open-cylinder.igs", "iges_topology")):
                source = folder / name
                raw = (ROOT / "examples" / name).read_bytes()
                source.write_bytes(raw)
                cad = run([*cli, method, str(source)], folder, env)
                assert cad["kind"] == kind and cad["sha256"] == hashlib.sha256(raw).hexdigest()
                assert cad["faces"] and cad["edges"]
            check_test_part(run([*cli, "import-step", str(ROOT / "examples/TEST.step")], folder, env))
            stock = run([*cli, "exact-stock"], folder, env, part)
            assert stock["kernel"] == "Open CASCADE B-rep"
            assert math.isclose(stock["removed_mm3"], 32 + 4 * math.pi, abs_tol=1e-6)
            print(f"{label} STEP, IGES and exact stock passed in {perf_counter() - start:.2f} s", flush=True)
        check_cached_facet_planners(folder, env)
        check_fine_test_part(folder, env)


if __name__ == "__main__":
    main()
