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

    def test_axis_velocity_and_acceleration_limits(self):
        # G61.1 stops every block, so each axis must fit a rest-to-rest
        # trapezoid (or triangle) inside the programmed block time.
        p = self.project | {
            "ac_post": {
                "axis_velocity": {"X": 2000, "C": 3600},
                "axis_acceleration": {"X": 400, "Y": 500, "Z": 300, "A": 900, "C": 1800},
            }
        }
        vel = [2000, 3000, 3000, 900, 3600]
        acc = [400, 500, 300, 900, 1800]
        python, native = nc.post(p), rust("post", p)
        self.assertEqual(python["nc"], native["nc"])
        report = python["readback"]["motion_limits"]
        self.assertEqual(report["model"], "rest_to_rest_exact_stop")
        for key, value in report.items():
            if isinstance(value, list):
                for u, v in zip(value, native["readback"]["motion_limits"][key]):
                    self.assertAlmostEqual(u, v, places=9)
            elif isinstance(value, float):
                self.assertAlmostEqual(value, native["readback"]["motion_limits"][key], places=12)
            else:
                self.assertEqual(value, native["readback"]["motion_limits"][key])
        for peak, limit in zip(report["max_axis_peak_velocity"], vel):
            self.assertLessEqual(peak, limit * (1 + 1e-9))
        code = python["nc"].splitlines()
        start = axes(code[2])
        for line in code[5:-3]:
            end = axes(line)
            seconds = 60 / float(line.split(" F")[1])
            for d, v, a in zip(map(abs, (e - s for s, e in zip(start, end))), vel, acc):
                v /= 60
                need = 2 * math.sqrt(d / a) if d * a <= v * v else d / v + v / a
                self.assertGreaterEqual(seconds * (1 + 1e-8) + 1e-9, need)
            start = end
        self.assertGreater(
            python["readback"]["programmed_seconds"],
            self.python["readback"]["programmed_seconds"],
        )
        self.assertEqual(self.python["readback"]["motion_limits"]["model"], "average_velocity")

    def test_uniform_axis_velocity_matches_legacy_limits(self):
        p = self.project | {
            "ac_post": {
                "axis_velocity": dict(X=3000, Y=3000, Z=3000, A=900, C=900)
            }
        }
        for generate in (nc.post, lambda p: rust("post", p)):
            self.assertEqual(generate(p)["nc"], self.python["nc"])

    def test_singularity_report_and_reject(self):
        # A 1 degree side tilt keeps the tool near the C axis, so C turns
        # while A is inside the default 2 degree singular cone.
        p = fixture("cavity.orientation.json") | {"side_deg": 1}
        for generate in (nc.post, lambda p: rust("post", p)):
            report = generate(p)["readback"]["motion_limits"]
            self.assertGreater(report["singular_cut_blocks"], 0)
            self.assertGreater(report["max_singular_c_step_deg"], 0)
            self.assertLessEqual(report["max_axis_peak_velocity"][4], 900 * (1 + 1e-9))
            strict = p | {"ac_post": {"singularity_policy": "reject"}}
            with self.assertRaisesRegex(ValueError, "C-axis singularity"):
                generate(strict)
        clean = self.python["readback"]["motion_limits"]
        self.assertEqual(clean["singular_blocks"], 0)
        self.assertEqual(clean["singularity_cone_deg"], 2)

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
