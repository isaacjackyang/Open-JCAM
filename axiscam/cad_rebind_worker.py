"""Compare placements, trimmed B-rep coverage and orientation in Open CASCADE."""

import base64
from bisect import bisect_left, bisect_right
import hashlib
import json
import math
from pathlib import Path
import re
import sys

sys.path.insert(0, sys.argv[2])
import FreeCAD as FC
import Part

DISTANCE_MM = 1e-6
MAX_BYTES = 32 * 1024 * 1024


def positioned(shape, placement):
    if placement is None:
        return shape
    if not isinstance(placement, dict):
        raise ValueError("invalid CAD placement")
    rotation = placement.get("rotation")
    shift = placement.get("offset_mm")
    if (not isinstance(rotation, list) or len(rotation) != 3
            or any(not isinstance(row, list) or len(row) != 3 for row in rotation)
            or not isinstance(shift, list) or len(shift) != 3
            or any(not isinstance(v, (int, float)) or not math.isfinite(v)
                   for row in rotation + [shift] for v in row)):
        raise ValueError("invalid CAD placement")
    matrix = FC.Matrix()
    for i, row in enumerate(rotation):
        if any(abs(sum(a*b for a,b in zip(row, other)) - (j == i)) > 1e-8
               for j, other in enumerate(rotation)):
            raise ValueError("CAD placement requires orthonormal axes")
        for j, value in enumerate([*row, shift[i]]):
            setattr(matrix, f"A{i+1}{j+1}", value)
    if matrix.determinant() < 0:
        raise ValueError("CAD placement must preserve orientation")
    return shape.transformShape(matrix, True) or shape


def read(revision, path):
    if not isinstance(revision, dict):
        raise ValueError("provide both CAD revisions")
    suffix = {"step_topology":".step","iges_topology":".igs"}.get(revision.get("kind"))
    encoded = revision.get("exchange_base64")
    if not suffix or not isinstance(encoded, str) or len(encoded) > 4*((MAX_BYTES+2)//3):
        raise ValueError("CAD comparison requires both original STEP or IGES files")
    data = base64.b64decode(encoded, validate=True)
    if not 0 < len(data) <= MAX_BYTES or hashlib.sha256(data).hexdigest() != revision.get("sha256"):
        raise ValueError("CAD comparison revision hash mismatch")
    path = path.with_suffix(suffix)
    path.write_bytes(data)
    shape = Part.read(str(path))
    if shape.isNull():
        raise ValueError("cannot read original CAD for comparison")
    return positioned(shape, revision.get("exchange_placement"))


def bounds(shape):
    b = shape.BoundBox
    return (b.XMin,b.YMin,b.ZMin,b.XMax,b.YMax,b.ZMax)


def same_edge_direction(a, b):
    # The machining edge reader uses the curve direction when discretising.
    points_a = a.discretize(Number=7)
    points_b = b.discretize(Number=7)
    return len(points_a) == len(points_b) and all((p-q).Length <= DISTANCE_MM for p,q in zip(points_a,points_b))


def same_face_normal(a, b):
    u0,u1,v0,v1 = a.ParameterRange
    for t in (.5,.25,.75):
        u,v = u0+(u1-u0)*t, v0+(v1-v0)*t
        point = a.valueAt(u,v)
        p,q = b.Surface.parameter(point)
        if (point-b.valueAt(p,q)).Length > DISTANCE_MM:
            return False
        left,right = a.normalAt(u,v), b.normalAt(p,q)
        if left.Length > 1e-8 and right.Length > 1e-8:
            return left.dot(right) / (left.Length*right.Length) >= 1-1e-8
    return False


def attributes(shape, face):
    if not face and shape.Degenerated:
        return None
    return ((shape.Surface if face else shape.Curve).TypeId, bounds(shape), shape.Area if face else shape.Length)


def covers(a,b,measure,face):
    tolerance = max(1e-10,measure*1e-9)
    try:
        orientation = same_face_normal(a,b) if face else same_edge_direction(a,b)
        if not orientation:
            return False
        common = a.common(b)
        covered = common.Area if face else common.Length
        return abs(covered-measure) <= tolerance
    except (ValueError, RuntimeError, Part.OCCError):
        return False


def matches(source, target, ids, face):
    prefix = "Face" if face else "Edge"
    if (not isinstance(ids,list) or len(ids)>100000
            or any(not isinstance(value,str) or not re.fullmatch(prefix+r"[1-9][0-9]{0,5}",value) for value in ids)):
        raise ValueError("invalid CAD entity IDs")
    if not ids:
        return {}
    groups = {}
    for i,shape in enumerate(target,1):
        attr = attributes(shape,face)
        if attr:
            kind, box, measure = attr
            if measure > 0:
                groups.setdefault(kind,[]).append((box[0],i,box,measure,shape))
    for group in groups.values():
        group.sort(key=lambda row:row[0])
    starts = {kind: [row[0] for row in group] for kind,group in groups.items()}
    report = {}
    used = {}
    for name in dict.fromkeys(ids):
        index = int(name[len(prefix):])-1
        if index >= len(source) or not (attr := attributes(source[index], face)) or attr[2] <= 0:
            report[name] = {"status":"changed"}
            continue
        kind, box, measure = attr
        group = groups.get(kind,[])
        keys = starts.get(kind,[])
        lo = bisect_left(keys,box[0]-DISTANCE_MM)
        hi = bisect_right(keys,box[0]+DISTANCE_MM)
        found = []
        for _,candidate,box_b,measure_b,shape in group[lo:hi]:
            if (abs(measure-measure_b) <= max(1e-10, measure*1e-9)
                    and all(abs(x-y) <= DISTANCE_MM for x,y in zip(box,box_b))
                    and covers(source[index],shape,measure,face)):
                found.append(prefix+str(candidate))
                if len(found)>1:
                    break
        if len(found)==1:
            report[name] = {"status":"matched","id":found[0]}
            used.setdefault(found[0],[]).append(name)
        else:
            report[name] = {"status":"ambiguous" if found else "changed"}
    for names in used.values():
        if len(names)>1:
            for name in names:
                report[name] = {"status":"ambiguous"}
    return report


def compare(request, tmp):
    previous = read(request.get("previous"),tmp/"previous")
    current = read(request.get("current"),tmp/"current")
    return {
        "faces":matches(previous.Faces,current.Faces,request.get("faces",[]),True),
        "edges":matches(previous.Edges,current.Edges,request.get("edges",[]),False),
    }


if __name__ == "__main__":
    tmp = Path(sys.argv[1])
    (tmp/"result.json").write_text(json.dumps(compare(json.load(sys.stdin),tmp),allow_nan=False))
