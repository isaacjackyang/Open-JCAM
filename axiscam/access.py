"""Conservative continuous tool-assembly reach check against machining faces."""

from . import geodesic, surface


def check(part, reports, trace):
    issue = []
    for op in reports:
        plan = op["plan"]
        p = op["job"]["parameters"]
        if plan["coordinates"] != "XYZ" and "indexed_ac" not in plan:
            continue
        setup = next(s for s in part["setups"] if s["id"] == op["setup"])

        def placed(v):
            u = [x - o for x, o in zip(v, setup["model_origin_mm"])]
            return [sum(a * b for a, b in zip(u, row)) for row in setup["model_axes"]]

        if "indexed_workpiece" in plan:
            mesh = plan["indexed_workpiece"]
        elif "cad" in part:
            mesh = [
                [placed(v) for v in face]
                for record in part["cad"]["faces"]
                for face in record["triangles_mm"]
            ]
        elif "surface_mesh" in p:
            mesh = p["surface_mesh"]
        elif "mesh" in p:
            mesh = [
                [[x - o for x, o in zip(q, p["mesh_origin"])] for q in f]
                for f in p["mesh"]
            ]
        else:
            continue
        if len(mesh) > 60000:
            raise ValueError("assembly model exceeds facet budget")
        tool = next(t for t in part["tools"] if t["id"] == op["tool"])
        limit = 2000000
        bounds = [
            (
                min(q[0] for q in f),
                max(q[0] for q in f),
                min(q[1] for q in f),
                max(q[1] for q in f),
            )
            for f in mesh
        ]
        index = geodesic.FacetIndex(bounds, list(range(len(mesh))))
        top = [max(q[2] for q in f) for f in mesh]
        envelopes = [("shank", tool["flute_mm"], tool["diameter_mm"] / 2)]
        envelopes.extend(("holder", lo, r) for lo, _, r in surface.fixture.holder_bands(tool))
        if "indexed_ac" in plan or ("cad" in part and tool["role"] == "ball"):
            envelopes.append(("ball", tool["diameter_mm"] / 2, tool["diameter_mm"] / 2))
        recorded = set()
        prev = None
        for n, m in enumerate(trace):
            if m["op"] != op["id"]:
                continue
            q = [x - o for x, o in zip(m["q"][:3], setup["origin_mm"])]
            a = prev if prev is not None else q
            prev = q
            delta = [v - u for u, v in zip(a, q)]
            for name, z, radius in envelopes:
                flat = name == "holder" and ("holder_front_step" in tool or tool.get("holder_chamfer_mm", 0) > 0)
                r = radius + m.get("arc_tolerance_mm", 0)
                if name in recorded:
                    continue
                # Each chamfer band uses its flat bottom and outer radius.
                # Legacy envelopes retain their spherical clearance allowance.
                box = (
                    min(a[0], q[0]) - r,
                    max(a[0], q[0]) + r,
                    min(a[1], q[1]) - r,
                    max(a[1], q[1]) + r,
                )
                for fi in sorted(index.query(box)):
                    if min(a[2], q[2]) + z > top[fi] + r + 0.000001:
                        continue
                    limit -= 1
                    if limit < 0:
                        raise ValueError("assembly sweep exceeds budget")
                    height = max(
                        surface.contact(a[0], a[1], face, r, flat)
                        for face in surface.prism_faces(mesh[fi], delta)
                    )
                    if height >= a[2] + z + (0.000001 if name == "ball" else -0.000001):
                        issue.append(
                            dict(
                                op=op["id"],
                                source=m["source"],
                                sample=n,
                                pair=[name, "workpiece"],
                                facet=fi,
                            )
                        )
                        recorded.add(name)
                        break
    return issue
