"""Safe plane and Z range clip and relink fixed-axis milling in both cores."""

import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from axiscam import parts

RUST = ROOT / "rust/target/release" / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")
PLATE = json.loads((ROOT / "examples/sloped-plate.part.json").read_text(encoding="utf-8"))


def moves(part, i=0):
    return parts.plan(part)["operations"][i]["plan"]["moves"]


def with_op(i, **fields):
    part = copy.deepcopy(PLATE)
    part["operations"][i].update(fields)
    return part


class ZRange(unittest.TestCase):
    def test_trim_keeps_feed_inside_range_without_idle_plunges(self):
        out = moves(with_op(0, z_range={"top_mm": -1, "bottom_mm": -2}, safe_plane_mm=8))
        feeds = [m for m in out if m["kind"] in ("cut", "entry")]
        self.assertTrue(feeds)
        self.assertTrue(all(-2 - 1e-9 <= m["xyz"][2] <= -1 + 1e-9 for m in feeds))
        for a, b in zip(out, out[1:]):
            if b["kind"] == "entry":  # every entry leads into a cut or another entry
                nxt = out[out.index(b) + 1]["kind"] if out.index(b) + 1 < len(out) else None
                self.assertIn(nxt, ("cut", "entry"))

    def test_clamp_raises_moves_to_the_bottom(self):
        base = [m for m in moves(copy.deepcopy(PLATE)) if m["kind"] == "cut"]
        clamp = [m for m in moves(with_op(0, z_range={"bottom_mm": -1.5, "bottom_mode": "clamp"})) if m["kind"] == "cut"]
        self.assertEqual(len(base), len(clamp))
        self.assertAlmostEqual(min(m["xyz"][2] for m in clamp), -1.5)

    def test_links_travel_on_the_safe_plane(self):
        out = moves(with_op(0, safe_plane_mm=12))
        self.assertEqual(max(m["xyz"][2] for m in out), 12)
        for m in out:
            if m["kind"] == "retract":
                self.assertEqual(m["xyz"][2], 12)

    def test_invalid_settings_are_rejected(self):
        for fields, message in [
            ({"safe_plane_mm": -5}, "safe plane is below"),
            ({"z_range": {"top_mm": -2, "bottom_mm": -1}}, "top must be above"),
            ({"z_range": {"bottom_mm": 50}}, "no cutting moves"),
        ]:
            with self.assertRaisesRegex(ValueError, message):
                moves(with_op(0, **fields))
        with self.assertRaisesRegex(ValueError, "fixed-axis milling"):
            moves(with_op(3, z_range={"bottom_mm": -1}), 3)

    @unittest.skipUnless(RUST.exists(), "build rust/target/release/open-jcam for the parity check")
    def test_rust_matches_python(self):
        part = with_op(0, z_range={"top_mm": -1, "bottom_mm": -2, "bottom_mode": "clamp"}, safe_plane_mm=8)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "z.part.json"
            path.write_text(json.dumps(part), encoding="utf-8")
            rust = json.loads(subprocess.run([str(RUST), "plan", str(path)], capture_output=True, text=True, check=True).stdout)
        self.assertEqual(rust["operations"][0]["plan"]["moves"], parts.plan(part)["operations"][0]["plan"]["moves"])


if __name__ == "__main__":
    unittest.main()
