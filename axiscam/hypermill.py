"""Read hyperMILL for AutoCAD job data (OPEN_DATA records) from a DWG file.

hyperMILL stores its tool list, job list and frames as XRECORD text inside the
drawing. The surfaces themselves are not part of this data. The reader:

1. finds the object stream: the whole file for R14/R2000 (AC1014/AC1015), or the
   decompressed ``AcDb:AcDbObjects`` section for R2004 and later (AC1018, AC1024,
   AC1027, AC1032). DWG 2007 (AC1021) uses another container and is refused.
2. scans the stream at all eight bit offsets, because object data in a DWG is a
   bit stream and need not be byte aligned, and reads the XRECORD items that
   follow each ``OPEN_DATA`` marker: ``*KEY`` texts each followed by a value.
3. turns the records into
   tools, jobs, frames and an Open-JCAM tool library with suggested methods.

The Rust core (rust/src/hypermill.rs) implements the same steps.
"""

import base64
import json
import math
import re
import struct
from importlib.resources import files

MAX_TEXT = 300
TABLES = None
ROLES = {"1": ("ball", "球刀"), "2": ("flat", "平刀"), "3": ("bull", "圓鼻刀"), "5": ("drill", "鑽頭")}
NUMBER = re.compile(r"[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?")
CANDIDATES = (
    "dia",
    "previous_dia",
    "rest_mode",
    "allow",
    "side",
    "floor",
    "surface_step",
    "step",
    "down",
    "safe",
)


def damaged():
    return ValueError("damaged DWG file")


def tables():
    global TABLES
    if TABLES is None:
        blob = files("axiscam").joinpath("codepages.bin").read_bytes()
        if blob[:4] != b"OJCP":
            raise ValueError("invalid code page table")
        at = 4
        out = []
        for _ in range(3):
            (n,) = struct.unpack_from("<I", blob, at)
            out.append(struct.unpack_from(f"<{n}H", blob, at + 4))
            at += 4 + 2 * n
        TABLES = out
    return TABLES


def trail_index(page, t):
    if page == 41:
        if 0x40 <= t <= 0x7E:
            return t - 0x40
        if 0xA1 <= t <= 0xFE:
            return t - 0xA1 + 63
        return -1
    if 0x40 <= t <= 0xFE and t != 0x7F:
        return t - 0x40 - (1 if t > 0x7F else 0)
    return -1


def decode(raw, page):
    """DWG code page 41 (Big5/CP950), 39 (GBK), 30 (CP1252); others as Latin-1."""
    if page not in (30, 39, 41):
        return raw.decode("latin-1")
    big5, gbk, latin = tables()
    out = []
    i = 0
    while i < len(raw):
        b = raw[i]
        if b < 0x80:
            out.append(chr(b))
            i += 1
            continue
        if page == 30:
            v = latin[b - 0x80]
            out.append(chr(v) if v else "�")
            i += 1
            continue
        table = big5 if page == 41 else gbk
        width = 157 if page == 41 else 190
        if 0x81 <= b <= 0xFE and i + 1 < len(raw):
            k = trail_index(page, raw[i + 1])
            if k >= 0:
                v = table[(b - 0x81) * width + k]
                if v:
                    out.append(chr(v))
                    i += 2
                    continue
        out.append("�")
        i += 1
    return "".join(out)


def decompress(src, size):
    """DWG 2004 LZ77 variant used by section and page-map pages."""
    i = 0
    dst = bytearray()

    def rd():
        nonlocal i
        if i >= len(src):
            raise damaged()
        v = src[i]
        i += 1
        return v

    def literal_length():
        b = rd()
        if 0x01 <= b <= 0x0F:
            return b + 3, 0
        if b == 0:
            total = 0x0F
            while True:
                b = rd()
                if b:
                    break
                total += 0xFF
            return total + b + 3, 0
        return 0, b

    def long_offset():
        b = rd()
        total = 0
        if b == 0:
            total = 0xFF
            while True:
                b = rd()
                if b:
                    break
                total += 0xFF
        return total + b

    def two_bytes():
        a = rd()
        c = rd()
        return (a >> 2) | (c << 6), a & 3

    n, op = literal_length()
    dst += src[i : i + n]
    i += n
    while i < len(src):
        if op == 0:
            op = rd()
        if op >= 0x40:
            count = ((op & 0xF0) >> 4) - 1
            offset = (rd() << 2) | ((op & 0x0C) >> 2)
            if op & 3:
                n = op & 3
                op = 0
            else:
                n, op = literal_length()
        elif 0x21 <= op <= 0x3F:
            count = op - 0x1E
            offset, n = two_bytes()
            if n:
                op = 0
            else:
                n, op = literal_length()
        elif op == 0x20:
            count = long_offset() + 0x21
            offset, n = two_bytes()
            if n:
                op = 0
            else:
                n, op = literal_length()
        elif 0x12 <= op <= 0x1F:
            count = (op & 0x0F) + 2
            offset, n = two_bytes()
            offset += 0x3FFF
            if n:
                op = 0
            else:
                n, op = literal_length()
        elif op == 0x10:
            count = long_offset() + 9
            offset, n = two_bytes()
            offset += 0x3FFF
            if n:
                op = 0
            else:
                n, op = literal_length()
        elif op == 0x11:
            break
        else:
            raise damaged()
        start = len(dst) - offset - 1
        if start < 0 or len(dst) + count > size + 0x100000:
            raise damaged()
        for k in range(count):
            dst.append(dst[start + k])
        dst += src[i : i + n]
        i += n
    return bytes(dst)


def objects_section(data):
    """The decompressed AcDb:AcDbObjects section of an R2004-style DWG."""
    try:
        seed = 1
        head = bytearray()
        for c in data[0x80 : 0x80 + 0x6C]:
            seed = (seed * 0x343FD + 0x269EC3) & 0xFFFFFFFF
            head.append(c ^ ((seed >> 16) & 0xFF))
        if len(head) < 0x6C or bytes(head[:11]) != b"AcFssFcAJMB":
            raise damaged()
        map_id, map_addr = struct.unpack_from("<IQ", head, 80)
        (section_map,) = struct.unpack_from("<I", head, 92)
        at = map_addr + 0x100
        _, dsize, csize, _, _ = struct.unpack_from("<5I", data, at)
        page_map = decompress(data[at + 20 : at + 20 + csize], dsize)
        pages = {}
        addr = 0x100
        k = 0
        while k + 8 <= len(page_map):
            num, size = struct.unpack_from("<iI", page_map, k)
            k += 8
            if num >= 0:
                pages[num] = addr
            else:
                k += 16
            addr += size
        if section_map not in pages:
            raise damaged()
        at = pages[section_map]
        _, dsize, csize, _, _ = struct.unpack_from("<5I", data, at)
        smap = decompress(data[at + 20 : at + 20 + csize], dsize)
        (count,) = struct.unpack_from("<i", smap, 0)
        k = 20
        for _ in range(max(0, count)):
            size, npages, _, _, comp, _, _ = struct.unpack_from("<QIIIIII", smap, k)
            k += 32
            name = smap[k : k + 64].split(b"\0")[0].decode("latin-1")
            k += 64
            if name == "AcDb:AcDbObjects" and size > 1 << 30:
                raise damaged()
            chunks = []
            for _ in range(npages):
                pnum, _, start = struct.unpack_from("<IIQ", smap, k)
                k += 16
                if name != "AcDb:AcDbObjects":
                    continue
                if pnum not in pages:
                    raise damaged()
                pa = pages[pnum]
                mask = 0x4164536B ^ (pa & 0xFFFFFFFF)
                hdr = [v ^ mask for v in struct.unpack_from("<8I", data, pa)]
                psize, pcsize = hdr[3], hdr[2]
                raw = data[pa + 32 : pa + 32 + pcsize]
                chunks.append((start, decompress(raw, psize) if comp == 2 else raw))
            if name == "AcDb:AcDbObjects":
                out = bytearray(size)
                for start, chunk in chunks:
                    if start >= size:
                        continue
                    piece = chunk[: max(0, min(len(chunk), size - start))]
                    out[start : start + len(piece)] = piece
                return bytes(out)
    except (struct.error, IndexError, OverflowError, MemoryError) as exc:
        raise damaged() from exc
    raise ValueError("DWG has no object section")


def shifted(blob, s):
    """The byte stream read s bits later than the byte boundary."""
    if s == 0:
        return blob
    n = int.from_bytes(blob, "big")
    return ((n << s) & ((1 << (8 * len(blob))) - 1)).to_bytes(len(blob), "big")


def text_code(c):
    return (
        0 <= c <= 9
        or 100 <= c <= 109
        or 300 <= c <= 309
        or 410 <= c <= 419
        or 430 <= c <= 439
        or 470 <= c <= 479
        or 999 <= c <= 1003
    )


def value_size(c):
    if 10 <= c <= 39 or 1010 <= c <= 1013:
        return 24
    if 40 <= c <= 59 or 140 <= c <= 149 or 460 <= c <= 469 or 1040 <= c <= 1042:
        return 8
    if 60 <= c <= 79 or 170 <= c <= 179 or 270 <= c <= 279 or 370 <= c <= 389:
        return 2
    if 400 <= c <= 409 or 1060 <= c <= 1070:
        return 2
    if 90 <= c <= 99 or 420 <= c <= 429 or 440 <= c <= 459 or c == 1071:
        return 4
    if 160 <= c <= 169:
        return 8
    if 280 <= c <= 299:
        return 1
    return 0


def real(v):
    if not math.isfinite(v):
        return ""
    return ("%.6f" % v).rstrip("0").rstrip(".")


def item(blob, at, wide):
    """One XRECORD item at ``at`` as (text, next position), or None."""
    if at + 2 > len(blob):
        return None
    c = blob[at] | blob[at + 1] << 8
    if text_code(c):
        if at + (4 if wide else 5) > len(blob):
            return None
        n = blob[at + 2] | blob[at + 3] << 8
        if n > MAX_TEXT:
            return None
        if wide:
            raw = blob[at + 4 : at + 4 + 2 * n]
            if len(raw) < 2 * n:
                return None
            return raw.decode("utf-16-le", errors="replace"), at + 4 + 2 * n
        page = blob[at + 4]
        raw = blob[at + 5 : at + 5 + n]
        if page > 0x2D or len(raw) < n:
            return None
        return decode(raw, page), at + 5 + n
    size = value_size(c)
    if not size or at + 2 + size > len(blob):
        return None
    raw = blob[at + 2 : at + 2 + size]
    if size == 24:
        text = " ".join(real(v) for v in struct.unpack("<3d", raw))
    elif size == 8 and not 160 <= c <= 169:
        text = real(struct.unpack("<d", raw)[0])
    else:
        text = str(int.from_bytes(raw, "little", signed=True))
    return text, at + 2 + size


def records(blob, wide):
    """Key/value records that follow each ``OPEN_DATA`` item of an XRECORD."""
    out = []
    needle = "OPEN_DATA".encode("utf-16-le") if wide else b"OPEN_DATA"
    head = 4 if wide else 5
    start = 0
    while True:
        k = blob.find(needle, start)
        if k < 0:
            return out
        start = k + 1
        p = k - head
        if p < 0 or not text_code(blob[p] | blob[p + 1] << 8):
            continue
        if blob[p + 2] != 9 or blob[p + 3] != 0 or (not wide and blob[p + 4] > 0x2D):
            continue
        at = k + len(needle)
        rec = {}
        key = None
        while True:
            got = item(blob, at, wide)
            if got is None:
                break
            text, at = got
            if text == "OPEN_DATA":
                break
            if key is None and text.startswith("*"):
                key = text[1:]
            elif key is not None:
                rec.setdefault(key, text)
                key = None
        out.append(rec)


def number(text):
    if not isinstance(text, str) or not NUMBER.fullmatch(text):
        return None
    v = float(text)
    return v if math.isfinite(v) else None


def positive(text):
    v = number(text)
    return v if v is not None and v > 0 else None


def integer(text):
    v = number(text)
    return int(v) if v is not None and v == int(v) and abs(v) < 1e9 else None


def vector(text):
    parts = (text or "").split(" ")
    vals = [number(p) for p in parts]
    return vals if len(vals) == 3 and all(v is not None for v in vals) else None


def label(v):
    return str(int(v)) if v == int(v) else repr(v)


def ascii_lower(text):
    return "".join(chr(ord(c) + 32) if "A" <= c <= "Z" else c for c in text)


def job_tool(name):
    """Tool number and strategy text from a job name such as "16: T23 3D …"."""
    chars = list(name)
    for k, c in enumerate(chars):
        if c != "T" or (k > 0 and chars[k - 1] not in (" ", ":")):
            continue
        end = k + 1
        while end < len(chars) and "0" <= chars[end] <= "9":
            end += 1
        if end > k + 1 and (end == len(chars) or chars[end] == " "):
            return int(name[k + 1 : end]), name[end:].strip()
    head = name.split(":", 1)
    return None, (head[1] if len(head) == 2 else name).strip()


def suggest(strategy):
    low = ascii_lower(strategy)
    if ("殘料" in strategy and "清角" in strategy) or "pencil" in low or "rest machining" in low:
        multi = "多刀" in strategy or "multi" in low
        return "mesh_rest_corner", "multi" if multi else "pencil"
    for keys, method in (
        (("沿面等距", "equidistant"), "surface_equidistant"),
        (("放射", "radial"), "mesh_radial"),
        (("螺旋", "spiral"), "mesh_spiral"),
        (("淺陡", "steep"), "mesh_steep_shallow"),
        (("粗", "rough"), "mesh_rough"),
        (("槽穴", "pocket"), "poly_pocket"),
        (("鑽", "drill"), "drill"),
    ):
        if keys[0] in strategy or keys[1] in low:
            return method, None
    return None, None


def library_tool(rec):
    slot = integer(rec.get("WKZNUMMER"))
    radius = positive(rec.get("FRRADIUS"))
    kind = ROLES.get(rec.get("FRTYP"))
    if slot is None or not 1 <= slot <= 999 or radius is None or kind is None:
        return None
    d = 2 * radius
    flute = positive(rec.get("CUTTING_LENGTH")) or max(d, 1.0)
    stick = max(positive(rec.get("TOTAL_TOOL_LENGTH")) or 0.0, flute)
    if d > 1000 or flute > 2000 or stick > 2000:
        return None
    tool = {
        "id": f"T{slot} {kind[1]} Ø{label(d)}",
        "slot": slot,
        "role": kind[0],
        "diameter_mm": d,
        "flute_mm": flute,
        "stickout_mm": stick,
        "holder_diameter_mm": float(max(16, math.ceil(min(d, 60.0) * 1.6))),
        "holder_length_mm": 40.0,
        "offset": slot,
    }
    if kind[0] == "bull":
        corner = positive(rec.get("CORNER_RADIUS")) or positive(rec.get("ECKENRADIUS"))
        if not corner or not .001 <= corner < radius or corner > flute:
            return None
        tool["corner_radius_mm"] = corner
    if kind[0] == "drill":
        angle = number(rec.get("TIP_ANGLE"))
        tool["point_angle_deg"] = angle if angle is not None and 5 <= angle <= 180 else 118.0
    return tool


def parameters(method, mode, rec, tool):
    from .methods import CATALOG

    spec = CATALOG["methods"][method]
    d = tool["diameter_mm"] if tool else None
    across = positive(rec.get("HORIZUSTEL"))
    factor = positive(rec.get("STEP_FACTOR"))
    ref = positive(rec.get("REF_DIAMETER"))
    if ref is None and positive(rec.get("REF_RADIUS")) is not None:
        ref = 2 * positive(rec.get("REF_RADIUS"))
    allow = number(rec.get("AUFMASS"))
    floor = number(rec.get("ZAUFMASS"))
    values = {
        "dia": d,
        "previous_dia": ref,
        "rest_mode": mode,
        "allow": allow,
        "side": allow,
        "floor": floor if floor is not None else allow,
        "surface_step": across,
        "step": across if across is not None else (d * factor if d and factor else None),
        "down": positive(rec.get("VERTZUSTEL")) or positive(rec.get("STEP_DOWN")),
        "safe": positive(rec.get("SICHDIST")),
    }
    out = {}
    for key in CANDIDATES:
        v = values[key]
        if v is None or key not in spec["fields"]:
            continue
        field = CATALOG["fields"][key]
        if "enum" in field:
            if v not in field["enum"]:
                continue
        elif not field.get("minimum", -math.inf) <= v <= field.get("maximum", math.inf):
            continue
        out[key] = v
    return out


def import_bytes(data, source="drawing.dwg"):
    version = data[:6].decode("latin-1")
    if version in ("AC1014", "AC1015"):
        blob, wide = data, False
    elif version == "AC1018":
        blob, wide = objects_section(data), False
    elif version in ("AC1024", "AC1027", "AC1032"):
        blob, wide = objects_section(data), True
    elif version == "AC1021":
        raise ValueError("DWG 2007 is not supported; save the drawing as DWG 2004 or 2013")
    else:
        raise ValueError("not a supported DWG file")
    found = []
    for s in range(8):
        for rec in records(shifted(blob, s), wide):
            if rec and rec not in found:
                found.append(rec)
    tools_raw = {}
    jobs = []
    frames = []
    joblist = ""
    warnings = []
    for rec in found:
        if "JOBNAME" in rec:
            jobs.append(rec)
        elif "WKZNUMMER" in rec:
            slot = integer(rec["WKZNUMMER"])
            if slot is None:
                continue
            if slot in tools_raw:
                if tools_raw[slot] != rec:
                    warnings.append(f"duplicate tool T{slot}")
                continue
            tools_raw[slot] = rec
        elif "CSNAME" in rec:
            frames.append(
                {
                    "id": integer(rec.get("CSID")),
                    "name": rec["CSNAME"],
                    "origin_mm": vector(rec.get("CS_O")),
                    "x_axis": vector(rec.get("CS_X")),
                    "y_axis": vector(rec.get("CS_Y")),
                    "z_axis": vector(rec.get("CS_Z")),
                }
            )
        elif "JOBLISTNAME" in rec and not joblist:
            joblist = rec["JOBLISTNAME"]
    if not tools_raw and not jobs:
        raise ValueError("no hyperMILL job data found in this DWG")
    tools = []
    library = []
    for slot in sorted(tools_raw):
        rec = tools_raw[slot]
        entry = library_tool(rec)
        if entry is None:
            warnings.append(f"tool T{slot} has an unsupported type or size")
        else:
            library.append(entry)
        tools.append(
            {
                "slot": slot,
                "name": rec.get("WKZKOMMENTAR", ""),
                "type_code": rec.get("FRTYP", ""),
                "diameter_mm": 2 * positive(rec.get("FRRADIUS")) if positive(rec.get("FRRADIUS")) else None,
                "total_length_mm": positive(rec.get("TOTAL_TOOL_LENGTH")),
                "cutting_length_mm": positive(rec.get("CUTTING_LENGTH")),
                "spindle_rpm": positive(rec.get("DREHZAHL")),
                "feed_mm_min": positive(rec.get("XVORSCHUB")),
                "entry_feed_mm_min": positive(rec.get("ZVORSCHUB")),
                "library_id": entry["id"] if entry else None,
            }
        )
    by_slot = {t["slot"]: t for t in library}
    out_jobs = []
    jobs.sort(key=lambda r: (integer(r.get("JOBID")) is None, integer(r.get("JOBID")) or 0))
    for rec in jobs:
        slot, strategy = job_tool(rec["JOBNAME"])
        tool = by_slot.get(slot)
        method, mode = suggest(strategy)
        top = number(rec.get("OBERFL"))
        bottom = number(rec.get("TIEF"))
        out_jobs.append(
            {
                "id": integer(rec.get("JOBID")),
                "name": rec["JOBNAME"],
                "strategy": strategy,
                "tool_slot": slot,
                "tool_id": tool["id"] if tool else None,
                "method": method,
                "parameters": parameters(method, mode, rec, tool) if method else {},
                "spindle_rpm": positive(rec.get("DREHZAHL")),
                "feed_mm_min": positive(rec.get("XVORSCHUB")),
                "entry_feed_mm_min": positive(rec.get("ZVORSCHUB")),
                "safe_plane_mm": number(rec.get("SICHEBENE")),
                "clearance_mm": positive(rec.get("SICHDIST")),
                "tolerance_mm": positive(rec.get("PRECISION")),
                "allowance_mm": number(rec.get("AUFMASS")),
                "top_z_mm": top,
                "bottom_z_mm": bottom,
                "raw": rec,
            }
        )
    name = (joblist or source.rsplit(".", 1)[0] or "hyperMILL")[:80]
    return {
        "kind": "hypermill_joblist",
        "version": 1,
        "source": source,
        "dwg_version": version,
        "joblist": joblist,
        "frames": frames,
        "tools": tools,
        "jobs": out_jobs,
        "tool_library": {"kind": "tool_library", "version": 1, "name": name + " hyperMILL 刀庫", "tools": library},
        "warnings": warnings,
    }


def import_request(request):
    """`{"dwg_base64", "source"}` as used by the workbench and the Rust core."""
    try:
        raw = base64.b64decode(request["dwg_base64"], validate=True)
    except (KeyError, TypeError, ValueError) as exc:
        raise ValueError("dwg_base64 must hold the DWG bytes") from exc
    return import_bytes(raw, request.get("source", "drawing.dwg"))


if __name__ == "__main__":
    import sys

    print(json.dumps(import_bytes(open(sys.argv[1], "rb").read(), sys.argv[1]), ensure_ascii=False))
