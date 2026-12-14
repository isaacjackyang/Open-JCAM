"""STL surfaces as selectable CAD topology for the Python core.

Smooth regions (neighbouring facets within 30 degrees) become faces; open borders and
sharp creases between regions become edges chained into polylines. The Rust core has an
independent implementation with the same rules, so both produce identical documents.
"""

import base64
import hashlib
import math
import re
import struct

MAX_BYTES = 20_000_000
MAX_FACETS = 20000
SMOOTH_COS = math.cos(math.radians(30))


def read_stl(raw, unit):
    scale = {"mm": 1.0, "inch": 25.4}.get(unit)
    if scale is None:
        raise ValueError("STL unit must be mm or inch")
    if not 0 < len(raw) <= MAX_BYTES:
        raise ValueError("STL must be a non-empty file within 20 MB")
    facets = []

    def add(tri):
        if len(facets) >= MAX_FACETS:
            raise ValueError("STL exceeds 20000 facets")
        tri = [[v * scale for v in p] for p in tri]
        if any(not math.isfinite(v) or abs(v) > 10000 for p in tri for v in p):
            raise ValueError("STL coordinate out of range")
        facets.append(tri)

    if len(raw) >= 84 and 84 + 50 * struct.unpack_from("<I", raw, 80)[0] == len(raw):
        for o in range(84, len(raw), 50):
            add([list(struct.unpack_from("<3f", raw, o + 12 + 12 * i)) for i in range(3)])
    else:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise ValueError("STL is neither binary nor UTF-8 ASCII") from exc
        lines = [s.strip() for s in re.split(r"\r\n|\r|\n", text) if s.strip()]
        i = 0

        def take(pattern):
            nonlocal i
            line = lines[i] if i < len(lines) else ""
            i += 1
            match = re.fullmatch(pattern, line, re.I)
            if not match:
                raise ValueError(f"ASCII STL line {i} is malformed")
            return match

        while i < len(lines):
            take(r"solid(?:\s.*)?")
            while i < len(lines) and re.match(r"facet\s", lines[i], re.I):
                take(r"facet\s+normal\s+\S+\s+\S+\s+\S+")
                take(r"outer\s+loop")
                tri = []
                for _ in range(3):
                    try:
                        tri.append([float(v) for v in take(r"vertex\s+(\S+)\s+(\S+)\s+(\S+)").groups()])
                    except ValueError as exc:
                        raise ValueError(f"ASCII STL line {i} has an invalid number") from exc
                take("endloop")
                take("endfacet")
                add(tri)
            take(r"endsolid(?:\s.*)?")
    if not facets:
        raise ValueError("STL has no facets")
    return facets


def _key(p):
    return ",".join(f"{v:.5f}" for v in p)


def _normal(tri):
    a, b, c = tri
    u = [b[i] - a[i] for i in range(3)]
    w = [c[i] - a[i] for i in range(3)]
    n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]]
    length = math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]) or 1.0
    return [v / length for v in n]


def topology(tris, source, sha256):
    normals = [_normal(t) for t in tris]
    edges_by_key = {}  # insertion order: facet, then corner
    for i, t in enumerate(tris):
        for j in range(3):
            p, q = t[j], t[(j + 1) % 3]
            a, b = _key(p), _key(q)
            k = a + "|" + b if a < b else b + "|" + a
            entry = edges_by_key.setdefault(k, {"pts": [p, q], "tris": []})
            entry["tris"].append(i)
    parent = list(range(len(tris)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for e in edges_by_key.values():
        if len(e["tris"]) == 2:
            a, b = e["tris"]
            if sum(x * y for x, y in zip(normals[a], normals[b])) >= SMOOTH_COS:
                parent[find(a)] = find(b)
    groups = {}
    for i in range(len(tris)):
        groups.setdefault(find(i), []).append(i)
    faces, face_of = [], {}
    for members in groups.values():
        face = {"id": f"Face{len(faces) + 1}", "surface": "STL", "edges": [], "triangles_mm": [tris[i] for i in members]}
        for i in members:
            face_of[i] = face
        faces.append(face)
    runs = {}
    for e in edges_by_key.values():
        owners = []
        for i in e["tris"]:
            if face_of[i] not in owners:
                owners.append(face_of[i])
        if len(e["tris"]) == 2 and len(owners) == 1:
            continue
        k = "|".join(sorted(f["id"] for f in owners))
        runs.setdefault(k, {"owners": owners, "segments": []})["segments"].append(e["pts"])
    edges = []
    for run in runs.values():
        segments = run["segments"]
        unused = list(range(len(segments)))
        free = set(unused)
        at = {}
        for i, s in enumerate(segments):
            for p in s:
                at.setdefault(_key(p), []).append(i)
        for first in unused:
            if first not in free:
                continue
            free.discard(first)
            line = list(segments[first])
            for forward in (True, False):
                while True:
                    end = line[-1] if forward else line[0]
                    nxt = next((i for i in at.get(_key(end), []) if i in free), None)
                    if nxt is None:
                        break
                    free.discard(nxt)
                    s = segments[nxt]
                    p = s[1] if _key(s[0]) == _key(end) else s[0]
                    if forward:
                        line.append(p)
                    else:
                        line.insert(0, p)
            edge = {"id": f"Edge{len(edges) + 1}", "curve": "STL", "points_mm": line}
            edges.append(edge)
            for f in run["owners"]:
                f["edges"].append(edge["id"])
    if not edges:
        edges.append({"id": "Edge1", "curve": "STL", "points_mm": [*tris[0], tris[0][0]]})
        faces[0]["edges"].append("Edge1")
    # STL joins the project through the same topology contract as a STEP model.
    return {"kind": "step_topology", "source": source, "sha256": sha256, "deflection_mm": 0.01, "faces": faces, "edges": edges}


def import_bytes(raw, source, unit="mm"):
    if not isinstance(source, str) or not source or len(source) > 255:
        raise ValueError("invalid STL display name")
    return topology(read_stl(raw, unit), source, hashlib.sha256(raw).hexdigest())


def import_request(request):
    """`{"stl_base64", "source", "unit"}` as used by the workbench and the Rust core."""
    try:
        raw = base64.b64decode(request["stl_base64"], validate=True)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("stl_base64 must hold the STL bytes") from exc
    return import_bytes(raw, request.get("source", "model.stl"), request.get("unit", "mm"))
