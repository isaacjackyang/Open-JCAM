"""hyperMILL job data from DWG: synthetic R2000 and R2004 drawings, both cores."""

import json
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

from axiscam import hypermill
from test_engine import NATIVE as RUST


def text(code, value):
    raw = value.encode("cp950")
    return struct.pack("<HHB", code, len(raw), 41) + raw


def record(pairs):
    out = text(2, "OPEN_DATA") + text(3, "*VERSION") + struct.pack("<Hi", 90, 1)
    for key, value in pairs:
        out += text(3, "*" + key) + text(3, value)
    return out


STREAM = (
    record(
        [
            ("FRTYP", "1"),
            ("WKZNUMMER", "7"),
            ("WKZKOMMENTAR", "球刀 7"),
            ("FRRADIUS", "3"),
            ("TOTAL_TOOL_LENGTH", "60"),
            ("CUTTING_LENGTH", "12"),
            ("DREHZAHL", "8000"),
            ("XVORSCHUB", "1500"),
            ("ZVORSCHUB", "300"),
        ]
    )
    + record(
        [
            ("FRTYP", "5"),
            ("WKZNUMMER", "2"),
            ("FRRADIUS", "2.6"),
            ("TIP_ANGLE", "140"),
            ("CUTTING_LENGTH", "20"),
        ]
    )
    + record(
        [
            ("JOBID", "2"),
            ("JOBNAME", "2: T7 3D 自動殘料多刀清角"),
            ("REF_RADIUS", "5"),
            ("AUFMASS", "0.05"),
            ("HORIZUSTEL", "0.4"),
            ("SICHEBENE", "50"),
            ("SICHDIST", "5"),
            ("OBERFL", "0"),
            ("TIEF", "-20"),
            ("DREHZAHL", "9000"),
        ]
    )
    + record([("JOBID", "1"), ("JOBNAME", "1: T9 3D 循曲線輪廓加工")])
    + record([("CSID", "0"), ("CSNAME", "NCS Test"), ("CS_O", "1 2 3"), ("CS_X", "1 0 0")])
    + record([("JOBLISTID", "1"), ("JOBLISTNAME", "測試工單")])
)


def unaligned(blob, bits):
    """The stream stored `bits` bits after a byte boundary, as inside a DWG object."""
    n = int.from_bytes(blob + b"\0", "big") >> bits
    return n.to_bytes(len(blob) + 1, "big")


def literal(data):
    """A DWG 2004 compressed page holding only literal bytes."""
    n = len(data)
    if 4 <= n <= 18:
        head = bytes([n - 3])
    else:
        rest = n - 3 - 0x0F
        head = b"\0" + b"\0" * ((rest - 1) // 0xFF) + bytes([(rest - 1) % 0xFF + 1])
    return head + data + b"\x11"


def r2000(stream):
    return b"AC1015" + b"\0" * 200 + unaligned(stream, 3) + b"\0" * 64


def r2004(stream):
    objects = unaligned(stream, 5)
    data_page = literal(objects)
    pages = []
    # Page 1: objects data, with the masked 32-byte page header.
    addr = 0x100
    mask = 0x4164536B ^ addr
    hdr = [0x4163043B, 1, len(data_page), len(objects), 0, 0, 0, 0]
    pages.append(struct.pack("<8I", *(v ^ mask for v in hdr)) + data_page)
    # Page 2: section map.
    smap = struct.pack("<i", 1).ljust(20, b"\0")
    smap += struct.pack("<QIIIIII", len(objects), 1, 0x7400, 1, 2, 1, 0)
    smap += b"AcDb:AcDbObjects".ljust(64, b"\0")
    smap += struct.pack("<IIQ", 1, len(objects), 0)
    packed = literal(smap)
    pages.append(struct.pack("<5I", 0x4163003B, len(smap), len(packed), 2, 0) + packed)
    # Page 3: page map listing all three pages.
    sizes = [len(pages[0]), len(pages[1])]
    entries = struct.pack("<iI", 1, sizes[0]) + struct.pack("<iI", 2, sizes[1])
    entries += struct.pack("<iI", 3, 20 + len(literal(entries + b"\0" * 8)))
    packed = literal(entries)
    pages.append(struct.pack("<5I", 0x41630E3B, len(entries), len(packed), 2, 0) + packed)
    map_addr = 0x100 + sizes[0] + sizes[1]
    head = bytearray(b"AcFssFcAJMB\0".ljust(0x6C, b"\0"))
    struct.pack_into("<IQ", head, 80, 3, map_addr - 0x100)
    struct.pack_into("<I", head, 92, 2)
    seed = 1
    for k in range(len(head)):
        seed = (seed * 0x343FD + 0x269EC3) & 0xFFFFFFFF
        head[k] ^= (seed >> 16) & 0xFF
    out = bytearray(b"AC1018".ljust(0x80, b"\0")) + head
    out = out.ljust(0x100, b"\0")
    for page in pages:
        out += page
    return bytes(out)


class HyperMill(unittest.TestCase):
    def check(self, result):
        self.assertEqual(result["joblist"], "測試工單")
        self.assertEqual([t["slot"] for t in result["tools"]], [2, 7])
        lib = {t["slot"]: t for t in result["tool_library"]["tools"]}
        self.assertEqual(lib[7]["id"], "T7 球刀 Ø6")
        self.assertEqual(lib[7]["role"], "ball")
        self.assertEqual(lib[7]["stickout_mm"], 60)
        self.assertEqual(lib[2]["role"], "drill")
        self.assertAlmostEqual(lib[2]["diameter_mm"], 5.2)
        self.assertEqual(lib[2]["point_angle_deg"], 140)
        self.assertEqual(result["tools"][1]["name"], "球刀 7")
        self.assertEqual(result["tools"][1]["spindle_rpm"], 8000)
        jobs = result["jobs"]
        self.assertEqual([j["id"] for j in jobs], [1, 2])
        self.assertIsNone(jobs[0]["method"])
        self.assertIsNone(jobs[0]["tool_id"])
        rest = jobs[1]
        self.assertEqual(rest["method"], "mesh_rest_corner")
        self.assertEqual(rest["tool_id"], "T7 球刀 Ø6")
        self.assertEqual(
            rest["parameters"],
            {"dia": 6, "previous_dia": 10, "rest_mode": "multi", "allow": 0.05, "surface_step": 0.4, "safe": 5},
        )
        self.assertEqual((rest["safe_plane_mm"], rest["top_z_mm"], rest["bottom_z_mm"]), (50, 0, -20))
        self.assertEqual(result["frames"][0]["origin_mm"], [1, 2, 3])
        self.assertIsNone(result["frames"][0]["y_axis"])
        self.assertEqual(result["warnings"], [])

    def test_r2000_bit_stream(self):
        self.check(hypermill.import_bytes(r2000(STREAM), "t.dwg"))

    def test_r2004_sections(self):
        self.check(hypermill.import_bytes(r2004(STREAM), "t.dwg"))

    def test_rejections(self):
        for data, message in [
            (b"AC1021" + b"\0" * 300, "DWG 2007"),
            (b"%PDF-1.4", "not a supported DWG"),
            (r2000(b"nothing here"), "no hyperMILL job data"),
            (b"AC1018" + b"\0" * 400, "damaged DWG"),
        ]:
            with self.assertRaisesRegex(ValueError, message):
                hypermill.import_bytes(data, "x.dwg")

    def test_strict_numbers_and_names(self):
        self.assertEqual(hypermill.number("1e3"), 1000)
        for bad in ["", ".", " 5", "inf", "nan", "1,5"]:
            self.assertIsNone(hypermill.number(bad))
        self.assertEqual(hypermill.job_tool("16: T23 3D 沿面等距精加工"), (23, "3D 沿面等距精加工"))
        self.assertEqual(hypermill.suggest("3D 等高殘料粗加工"), ("mesh_rough", None))
        self.assertEqual(hypermill.suggest("3D Pencil"), ("mesh_rest_corner", "pencil"))

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_bull_nose_is_never_imported_as_flat(self):
        for radius in [[], [("CORNER_RADIUS","0.4")]]:
            data = r2000(record([("FRTYP","3"),("WKZNUMMER","8"),("FRRADIUS","2"),*radius]))
            result = hypermill.import_bytes(data, "test.dwg")
            tools = result["tool_library"]["tools"]
            if radius:
                self.assertEqual((tools[0]["role"],tools[0]["corner_radius_mm"]),("bull",.4))
            else:
                self.assertEqual(tools,[])
                self.assertTrue(result["warnings"])
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp)/"test.dwg"
                path.write_bytes(data)
                output = subprocess.check_output([str(RUST),"import-hypermill",str(path)])
                self.assertEqual(result,json.loads(output))

    @unittest.skipUnless(RUST.exists(), "Rust CLI not built")
    def test_rust_parity(self):
        for build in (r2000, r2004):
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "t.dwg"
                path.write_bytes(build(STREAM))
                out = subprocess.run(
                    [str(RUST), "import-hypermill", str(path)], capture_output=True, text=True, check=True
                )
                self.assertEqual(json.loads(out.stdout), hypermill.import_bytes(path.read_bytes(), "t.dwg"))


if __name__ == "__main__":
    unittest.main()
