"""Feature-based virtual machining operations and geometric primitives for the recipes."""

from copy import deepcopy
import json
import math
from importlib.resources import files
from jsonschema import Draft202012Validator
from . import recipes, surface, table

CATALOG = json.loads(files("axiscam").joinpath("methods.json").read_text(encoding="utf-8"))
LIMIT = 40000


def example(method):
    spec = CATALOG["methods"][method]
    params = {k: deepcopy(CATALOG["fields"][k]["default"]) for k in spec["fields"]}
    params.update(deepcopy(spec.get("defaults", {})))
    job = {"version": 1, "method": method, "parameters": params, "post": "linuxcnc"}
    for key in ("feed_mm_min", "entry_feed_mm_min", "spindle_rpm"):
        job[key] = CATALOG["common"][key]["default"]
    if spec["axes"] in ("XYZA", "XYZAC", "XYZC", "tool_pose"):
        job.update(deepcopy(CATALOG["rotary_example"]))
    return job


def dedicated_post(project):
    if not isinstance(project, dict) or not isinstance(project.get("method"), str):
        return False
    return CATALOG["methods"].get(project["method"], {}).get("axes") in (
        "XZ_radius",
        "XZ+phase",
        "XYZ+phase",
        "XYZA",
        "XYZAC",
    )


def is_pose(project):
    key = project.get("method")
    return (
        isinstance(key, str)
        and CATALOG["methods"].get(key, {}).get("axes") == "tool_pose"
    )


def contract(method):
    spec = CATALOG["methods"].get(method) if isinstance(method, str) else None
    if spec is None:
        raise ValueError("unknown machining method")
    fields = {k: CATALOG["fields"][k] for k in spec["fields"]}
    for name, value in spec.get("defaults", {}).items():
        fields[name] = fields[name] | {"default": value}
    props = CATALOG["common"] | {
        "method": {"const": method},
        "parameters": {
            "type": "object",
            "required": list(fields),
            "properties": fields,
            "additionalProperties": False,
        },
    }
    if method in CATALOG["bull_methods"]:
        props["parameters"]["properties"]["corner_radius_mm"] = {"type": "number", "minimum": 0.001, "maximum": 500}
    if method in CATALOG["v_methods"]:
        fields["tip_radius_mm"] = {"type": "number", "minimum": 0, "maximum": 500}
        fields["v_diameter_mm"] = {"type": "number", "minimum": 0.01, "maximum": 1000}
    if method == "mesh_rough":
        props["parameters"]["properties"] = fields | {
            "cad_drive_count": {"type": "integer", "minimum": 1, "maximum": 20000},
        }
    if method in ("mesh_rough", "rest_rough", "rest_flat"):
        props["parameters"]["properties"]["grid_origin_mm"] = CATALOG["fields"]["mesh_origin"]
        props["parameters"]["properties"]["layer_only"] = {"type": "boolean"}
    if method == "rest_flat":
        props["parameters"]["properties"]["corner_band_mm"] = {"type": "number", "minimum": 0.01, "maximum": 10000}
        props["parameters"]["properties"]["follow_grid"] = {"type": "boolean"}
    if method == "mesh_rest_corner":
        props["parameters"]["properties"]["previous_allow"] = CATALOG["fields"]["allow"]
    if method == "mesh_steep_shallow":
        props["parameters"]["properties"]["down"] = CATALOG["fields"]["down"]
        props["parameters"]["properties"]["stock_top_mm"] = {"type": "number", "minimum": -100000, "maximum": 100000}
    if method == "surface_equidistant":
        props["parameters"]["properties"]["drive_facets"] = {
            "type": "array", "items": {"type": "integer", "minimum": 0, "maximum": 14999},
            "minItems": 1, "maxItems": 15000,
        }
    if spec["axes"] in ("XYZC", "XYZA", "XYZAC", "tool_pose"):
        props = props | {
            k: table.SCHEMA["properties"][k] for k in ("pivot_mm", "limits")
        }
    required = list(props)
    props["tool_selection"] = CATALOG["tool_selection_schema"]
    props["cutting_setup"] = CATALOG["cutting_setup_schema"]
    props["cut_direction"] = CATALOG["cut_direction"]["schema"]
    props["zigzag_retract"] = CATALOG["cut_direction"]["retract_schema"]
    if spec["axes"] in ("XYZA", "XYZAC"):
        props = props | {
            k: dict(type="number", minimum=1, maximum=100000, default=v)
            for k, v in [("linear_mm_min", 3000), ("rotary_deg_min", 900)]
        }
    return {
        "type": "object",
        "required": required,
        "properties": props,
        "additionalProperties": False,
    }


def merge(intervals, lo, hi):
    merged = []
    for a, b in sorted(intervals):
        a, b = max(a, lo), min(b, hi)
        if a >= b:
            continue
        if merged and merged[-1][1] >= a:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return merged


class Context:
    getv = staticmethod(lambda obj, key, default: obj.get(key, default))

    def __init__(self):
        self.moves = []
        self.remaining = 2_000_000
        self.path = -1

    getv = staticmethod(lambda obj, key, default: obj.get(key, default))

    def ball_chord(self, mesh, a, b, r, allow):
        reach = r + allow + 0.001
        nearby = [
            f
            for f in mesh
            if all(
                min(q[k] for q in f) <= max(a[k], b[k]) + reach
                and max(q[k] for q in f) >= min(a[k], b[k]) - reach
                for k in (0, 1)
            )
        ]
        self.spend(len(mesh) + len(nearby) * 8)
        z0 = max(surface.contact(a[0], a[1], f, reach) for f in nearby)
        z1 = max(surface.contact(b[0], b[1], f, reach) for f in nearby)
        delta = [b[0] - a[0], b[1] - a[1], z1 - z0]
        lift = max(
            0,
            max(
                surface.contact(a[0], a[1], t, reach)
                for f in nearby
                for t in surface.prism_faces(f, delta)
            )
            - z0,
        )
        return [z0 + lift - r, z1 + lift - r]

    def arc_move(self, x, y, z, end, tol):
        self.move("cut", x, y, z)
        self.moves[-1].update(arc_end=end, arc_tolerance_mm=tol)

    def keep_target(self, grid):
        self.target_grid = grid

    def take_moves(self):
        result = self.moves
        self.moves = []
        self.path = -1
        return result

    def spend(self, n):
        self.remaining -= n
        if self.remaining < 0:
            raise ValueError("operation workload exceeds budget")

    # Planning stages report (stage, done, total) to an optional host callback.
    on_progress = None

    def progress(self, stage, done, total):
        if self.on_progress is not None:
            self.on_progress(stage, done, total)

    def steps(self, n):
        if int(n) != n or n < 0 or n > 100000:
            raise ValueError("invalid or excessive loop count")
        self.spend(n)
        return range(int(n))

    def move(self, kind, x, y, z):
        if len(self.moves) >= LIMIT:
            raise ValueError("operation exceeds cutter location budget")
        if any(not math.isfinite(v) or abs(v) > 100000 for v in (x, y, z)):
            raise ValueError("invalid cutter coordinate")
        if kind == "rapid" and (not self.moves or self.moves[-1]["kind"] != "rapid"):
            self.path += 1
        self.moves.append(dict(kind=kind, xyz=[x, y, z], path=max(0, self.path)))

    def joint(self, kind, x, y, z, a, c):
        self.move(kind, x, y, z)
        self.moves[-1]["ac_deg"] = [a, c]

    def sync(self, kind, x, y, z, phase):
        self.move(kind, x, y, z)
        self.moves[-1]["spindle_phase_deg"] = phase

    def pose(self, kind, tip, axis):
        self.move(kind, *tip)
        self.moves[-1]["axis"] = axis

    def grid_profile(self, lo, hi, cells):
        # Between consecutive interval endpoints the cutter covers the same
        # set of cells. Combine equal neighbours to avoid redundant retracts.
        edges = sorted({lo, hi} | {x for cell in cells for x in cell[:2] if lo < x < hi})
        self.spend(len(edges) + len(cells) + len(edges) * len(cells) // 64)
        profile = []
        for a, b in zip(edges, edges[1:]):
            active = [c for c in cells if c[0] < b and c[1] > a]
            if not active:
                continue
            z = max(c[2] for c in active)
            stock = max(c[3] for c in active)
            if stock <= z + 1e-9:
                continue
            if (profile and profile[-1][1] == a and abs(profile[-1][2] - z) < 1e-9
                    and abs(profile[-1][3] - stock) < 1e-9):
                profile[-1][1] = b
                profile[-1][2] = max(profile[-1][2], z)
                profile[-1][3] = max(profile[-1][3], stock)
            else:
                profile.append([a, b, z, stock])
        return profile

    def spans(self, lo, hi, blocked, wanted):
        b = merge(blocked, lo, hi)
        out = []
        for a, z in merge(wanted, lo, hi):
            for l, h in b:
                if l >= z:
                    break
                if h <= a:
                    continue
                if l > a:
                    out.append([a, l])
                a = max(a, h)
            if a < z:
                out.append([a, z])
        return out

    def guides(self, a, b, dia, allow, safe, step, spacing, connect):
        if step > dia:
            raise ValueError("guide stepover exceeds diameter")
        tris = []
        for i in range(len(a) - 1):
            tris.extend([[a[i], a[i + 1], b[i + 1]], [a[i], b[i + 1], b[i]]])
        # Use straight, parallel rulings in XY to keep every projected path inside the patch.
        offset = [b[0][k] - a[0][k] for k in (0, 1)]
        for u, v in zip(a, b):
            if math.dist(offset, [v[k] - u[k] for k in (0, 1)]) > 1e-7:
                raise ValueError("guide XY ruling must be constant")
        signed = [
            (v[0] - u[0]) * offset[1] - (v[1] - u[1]) * offset[0]
            for u, v in zip(a, a[1:])
        ]
        if not (min(signed) > 1e-10 or max(signed) < -1e-10):
            raise ValueError("folded or degenerate projected guide strip")
        rows = max(1, math.ceil(max(math.dist(u, v) for u, v in zip(a, b)) / step))
        radius = dia / 2
        reach = radius + allow + 0.001
        clear = max(p[2] for f in tris for p in f) + allow + safe + 0.001
        strip = []
        for j in self.steps(rows + 1):
            line = [
                [v + (w - v) * j / rows for v, w in zip(u, k)] for u, k in zip(a, b)
            ]
            pts = []
            for left, right in zip(line, line[1:]):
                delta = [v - u for u, v in zip(left, right)]
                if abs(delta[0] * offset[1] - delta[1] * offset[0]) < 1e-10:
                    raise ValueError("degenerate projected guide strip")
                n = max(1, math.ceil(math.hypot(*delta) / spacing))
                if len(pts) + n >= LIMIT:
                    raise ValueError("guide exceeds cutter location budget")
                for k in self.steps(n):
                    pts.append([left[0] + delta[0] * k / n, left[1] + delta[1] * k / n])
            pts.append(line[-1][:2])
            if j % 2:
                pts.reverse()
            if connect:
                # Endpoints lie on the straight boundary rulings. Check the
                # transverse chords in the same swept contact pass as the rows.
                strip.extend(pts)
                if len(strip) > LIMIT:
                    raise ValueError("guide exceeds cutter location budget")
                if j < rows:
                    continue
                pts = strip
            self.spend(10 * len(pts) * len(tris))
            for pt in pts:
                pt.append(max(surface.contact(*pt, f, reach) for f in tris) - radius)
            lift = [0.0] * len(pts)
            for i, (s, t) in enumerate(zip(pts, pts[1:])):
                delta = [v - u for u, v in zip(s, t)]
                extra = (
                    max(
                        surface.contact(*s[:2], face, reach)
                        for f in tris
                        for face in surface.prism_faces(f, delta)
                    )
                    - radius
                    - s[2]
                )
                lift[i] = max(lift[i], extra)
                lift[i + 1] = max(lift[i + 1], extra)
            for pt, h in zip(pts, lift):
                pt[2] += h
            recipes.stroke(self, pts, max(clear, max(pt[2] for pt in pts) + safe))
        # All retracts and positioning use a common plane, also over disconnected strokes.
        plane = max(m["xyz"][2] for m in self.moves)
        for m in self.moves:
            if m["kind"] in ("rapid", "retract"):
                m["xyz"][2] = plane


def plan(project):
    """Plan a job, then apply its cutting direction (climb, conventional or zigzag)."""
    from . import direction

    result = direction.apply(planned(project), project)
    if (
        project.get("cut_direction") == "zigzag"
        and not project.get("zigzag_retract")
        and project["method"] in ("surface_equidistant", "mesh_scallop", "mesh_rest_corner")
    ):
        p = project["parameters"]
        step = result.get("step_used_mm", p.get("surface_step"))
        result["moves"] = recipes.link_surface_rows(Context(), p, result["moves"], step)
    return result


def planned(project):
    method = project.get("method")
    schema = contract(method)
    json.dumps(project, allow_nan=False)
    err = next(Draft202012Validator(schema).iter_errors(project), None)
    if err:
        raise ValueError(f"{err.json_path}: {err.message}")
    spec = CATALOG["methods"][method]
    ctx = Context()
    p = project["parameters"]
    if "corner_radius_mm" in p and 2 * p["corner_radius_mm"] >= p["dia"]:
        raise ValueError("bull nose radius must be smaller than half the tool diameter")
    if method == "mesh_scallop":
        from . import scallop_mesh

        return scallop_mesh.plan(project["parameters"])
    if method == "surface_equidistant":
        from . import geodesic

        report = geodesic.plan(ctx, project["parameters"])
        return dict(
            method=method,
            machine="xyz",
            coordinates="XYZ",
            verification="intrinsic_mesh_ball_sweep",
            moves=ctx.moves,
            **report,
        )
    if method == "mesh_rest_corner":
        from . import rest_corner

        report = rest_corner.plan(ctx, project["parameters"])
        return dict(
            method=method,
            machine="xyz",
            coordinates="XYZ",
            verification="mesh_ball_envelope_rest",
            moves=ctx.moves,
            **report,
        )
    routine = spec["routine"]
    rows = routine in CATALOG["cut_direction"]["row_routines"]
    zigzag = rows and project.get("cut_direction") == "zigzag"
    connect = zigzag and not project.get("zigzag_retract", False)
    args = [zigzag, connect] if rows else []
    reversed_spans = getattr(recipes, routine)(ctx, project["parameters"], method, *args)
    axes = spec["axes"]
    result = {
        "method": method,
        "machine": spec["machine"],
        "coordinates": axes,
        "moves": ctx.moves,
        "verification": "virtual_feature_geometry",
    }
    if zigzag:
        result.update(cut_direction="zigzag", reversed_passes=reversed_spans)
    if method == "mesh_rough":
        result["target_grid"] = ctx.target_grid
    if axes == "tool_pose":
        poses = [
            {
                "kind": "position" if m["kind"] in ("rapid", "approach", "retract") else "cut",
                "tip_mm": m["xyz"],
                "axis": m["axis"],
            }
            for m in ctx.moves
        ]
        motion = {
            "machine": "sim_ac",
            "operation": "sim5",
            "poses": poses,
            "pivot_mm": project["pivot_mm"],
            "limits": project["limits"],
        }
        if method == "native_ball_uv" and project["parameters"]["native_source"].get("ball_center_interpolation"):
            motion["ball_center_offset_mm"] = project["parameters"]["dia"] / 2
        if method == "native_ball_uv" and "initial_ac_deg" in project["parameters"]["native_source"]:
            motion["initial_ac_deg"] = project["parameters"]["native_source"]["initial_ac_deg"]
        result.update(motion=motion, samples=table.solve(motion)["samples"])
    elif "limits" in project:
        if any(lo > hi for lo, hi in project["limits"].values()):
            raise ValueError("reversed axis travel")
        for m in ctx.moves:
            m["xyz"] = [x + o for x, o in zip(m["xyz"], project["pivot_mm"])]
            for k, v in zip("XYZAC", m["xyz"] + m["ac_deg"]):
                lo, hi = project["limits"][k]
                if not lo <= v <= hi:
                    raise ValueError(f"{k} outside axis travel")
    return result
