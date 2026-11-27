"""Checks for LinuxCNC inverse time, interpolation, stock and external interpretation."""

import math
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from axiscam import ac_nc, nc
from test_engine import fixture, rust


def axes(line):
    return [float(re.search(k + r"([+-]?[0-9.]+)", line)[1]) for k in "XYZAC"]


class AcPost(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.project = fixture("freeform.orientation.json")
        cls.python = nc.post(cls.project)
        cls.native = rust("post", cls.project)

    def test_cross_readback_and_stock(self):
        p = self.project
        for output, verify, simulate in [
            (self.native, nc.verify, ac_nc.simulate),
            (
                self.python,
                lambda p, s: rust("verify", {"project": p, "nc": s}),
                lambda p, s: rust("simulate-nc", {"project": p, "nc": s}),
            ),
        ]:
            code = output["nc"]
            summary = verify(p, code)
            self.assertEqual(summary["feed_blocks"], 1020)
            self.assertLessEqual(summary["max_interpolation_bound_mm"], 0.00045)
            self.assertLess(summary["max_endpoint_tip_mm"], 1e-7)
            self.assertAlmostEqual(
                sum(
                    60 / float(l.split(" F")[1])
                    for l in code.splitlines()
                    if l.startswith("G1 ")
                ),
                summary["programmed_seconds"],
                places=8,
            )
            solid = simulate(p, "\n" + code)
            self.assertEqual(solid["removed_mm3"], 338.75)
            self.assertEqual(
                solid["position_contact_lines"], [112, 113, 237, 238, 239, 530, 531]
            )
        self.assertEqual(
            axes(self.python["nc"].splitlines()[2]),
            self.python["readback"]["initial_xyzac"],
        )

    def test_speed_and_entry(self):
        p = fixture("freeform.orientation.json")
        p.update(
            max_tilt_deg=0,
            pivot_mm=[8, 9, 2],
            ac_post=dict(
                linear_mm_min=95, rotary_deg_min=60, min_block_s=0.03, link_mm_min=70
            ),
        )
        p["surface"].update(entry_feed_mm_min=43, feed_mm_min=80)
        for generate in (nc.post, lambda p: rust("post", p)):
            code = generate(p)["nc"].splitlines()
            start = axes(code[2])
            for i, line in enumerate(code[5:-3]):
                end = axes(line)
                minutes = 1 / float(line.split(" F")[1])
                self.assertGreaterEqual(minutes + 1e-10, 0.03 / 60)
                self.assertLessEqual(
                    max(abs(v - u) for u, v in zip(start[:3], end[:3])) / minutes,
                    95.00001,
                )
                if i == 0:
                    self.assertAlmostEqual(
                        math.dist(start[:3], end[:3]) / minutes, 43, 5
                    )
                start = end

    def test_readback_rejects_tampered_program(self):
        code = self.python["nc"]
        first = code.splitlines()[5]
        for corrupt in [
            code.replace("G93", "G94"),
            code.replace("G61.1", "G64"),
            code.replace("M3 S6000", "M3 S5999"),
            code.replace(first, first + " C0"),
            code.replace(first, first.split(" F")[0] + " F0"),
            code.replace(first, first.replace(" A", " A9")),
            code.replace("M5\n", ""),
            code.replace(first, first.replace("G1", "G0")),
        ]:
            for check in (
                nc.verify,
                lambda p, s: rust("verify", dict(project=p, nc=s)),
            ):
                with self.assertRaises(ValueError):
                    check(self.project, corrupt)
        for generate in (nc.post, lambda p: rust("post", p)):
            for post in ["siemens", "fanuc", "mitsubishi", "grbl"]:
                with self.assertRaisesRegex(ValueError, "LinuxCNC"):
                    generate(
                        self.project
                        | {"surface": self.project["surface"] | {"post": post}}
                    )
            with self.assertRaises(ValueError):
                generate(self.project | {"ac_post": {"interpolation_mm": 1}})

    def test_intermediate_motion_bound(self):
        p = self.project | {"pivot_mm": [8, -7, 10]}
        blocks, extent, tol = ac_nc.prepare(p)
        # Reconstruct the ball centre from linearly interpolated NC joints and
        # compare against a tip chord and a unit spherical interpolation.
        for (a, qa, _), (b, qb, _) in zip(blocks, blocks[1:]):
            for t in (0.25, 0.5, 0.75):
                q = [u + t * (v - u) for u, v in zip(qa, qb)]
                x, y, z = [v - o for v, o in zip(q, p["pivot_mm"])]
                ar, cr = map(math.radians, q[3:])
                # Inverse rotation of machine XYZ plus the machine-frame ball offset.
                z += extent
                y1 = y * math.cos(ar) + z * math.sin(ar)
                actual = [
                    x * math.cos(cr) + y1 * math.sin(cr),
                    -x * math.sin(cr) + y1 * math.cos(cr),
                    -y * math.sin(ar) + z * math.cos(ar),
                ]
                angle = math.acos(
                    max(-1, min(1, sum(u * v for u, v in zip(a["axis"], b["axis"]))))
                )
                if angle < 1e-7:
                    l, r = 1 - t, t
                else:
                    l = math.sin((1 - t) * angle) / math.sin(angle)
                    r = math.sin(t * angle) / math.sin(angle)
                desired = [
                    u + t * (v - u) + extent * (l * m + r * n) - o
                    for u, v, m, n, o in zip(
                        a["tip_mm"], b["tip_mm"], a["axis"], b["axis"], p["pivot_mm"]
                    )
                ]
                self.assertLess(math.dist(actual, desired), tol)

    @unittest.skipUnless(
        os.environ.get("RS274"), "set RS274 to the LinuxCNC standalone interpreter"
    )
    def test_linuxcnc_canonical_motion(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            tbl = path / "tool.tbl"
            tbl.write_text("T1 P1 Z0 D4\n")
            for out in (self.python, self.native):
                code = out["nc"]
                src = path / "part.ngc"
                src.write_text(code)
                res = subprocess.run(
                    [
                        os.environ["RS274"],
                        "-g",
                        "-t",
                        str(tbl),
                        "-v",
                        str(path / "sim.var"),
                        str(src),
                    ],
                    cwd=path,
                    capture_output=True,
                    text=True,
                    timeout=25,
                )
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertIn("PROGRAM_END()", res.stdout)
                self.assertIn("CANON_EXACT_STOP", res.stdout)
                actual = re.findall(r"STRAIGHT_(TRAVERSE|FEED)\(([^)]+)\)", res.stdout)
                expected = [
                    l for l in code.splitlines() if l.startswith(("G0 ", "G1 "))
                ]
                self.assertEqual(len(actual), len(expected))
                for (kind, args), line in zip(actual, expected):
                    x, y, z, a, b, c = map(float, args.split(","))
                    self.assertEqual(b, 0)
                    self.assertEqual(
                        kind, "TRAVERSE" if line.startswith("G0") else "FEED"
                    )
                    self.assertLessEqual(
                        max(abs(u - v) for u, v in zip([x, y, z, a, c], axes(line))),
                        0.00005001,
                    )
