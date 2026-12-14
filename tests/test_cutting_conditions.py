"""Material presets, entry/exit geometry and time-indexed stock through both engines."""

from copy import deepcopy
import math
import unittest
from axiscam import methods, parts, stock_history
from test_engine import fixture, rust
from test_methods import near_tree


def simple(method="face"):
    p = fixture("arc.part.json")
    p["operations"][0]["job"] = methods.example(method)
    p["tools"][0]["role"] = methods.CATALOG["methods"][method]["tool_role"]
    return p


class CuttingConditions(unittest.TestCase):
    def test_auto_stock_grid_resolves_round_slot_ends(self):
        project = simple("slot")
        project["operations"][0]["job"]["parameters"].update(length=8, depth=1, down=1, channel=4)
        project["inspection_stock"] = dict(min_mm=[-4, -4, -2], max_mm=[14, 6, 0])
        for report in (stock_history.history(project), rust("stock-history", project)):
            self.assertEqual(report["nx"], 384)
            heights = [0] * len(report["target_z_mm"])
            for _, _, delta in report["frames"]:
                for i, z in zip(delta[::2], delta[1::2]):
                    heights[i] = z
            volume = -sum(heights) * math.prod(report["cell_mm"])
            self.assertAlmostEqual(volume, 32 + 4 * math.pi, delta=0.25)

    def test_material_library_and_nc(self):
        p = simple()
        self.assertEqual(
            set(parts.SCHEMA["properties"]["material_id"]["enum"]),
            set(parts.MATERIALS["grades"]),
        )
        for key in parts.MATERIALS["grades"]:
            p["material_id"] = key
            row = parts.cutting_report(p)["operations"][0]
            self.assertGreater(row["rates"]["feed_mm_min"], 0)
        p["machine"]["max_spindle_rpm"] = 12000
        for key, speed in [
            ("7075-T6", 12000),
            ("JIS S45C 退火", 8355),
            ("JIS S45C 調質 25–30 HRC", 5848),
        ]:
            p["material_id"] = key
            r = parts.plan(p)["operations"][0]
            self.assertEqual(r["job"]["spindle_rpm"], speed)
            self.assertEqual(r["job"]["parameters"]["depth"], 4)
            near_tree(self, r["cutting_data"], rust("cutting-data", p)["operations"][0])
            nc = parts.post(p)["nc"]
            self.assertIn(f"S{speed} M3", nc)
            self.assertEqual(nc, rust("post", p)["nc"])
        p["operations"][0]["manual_cutting"] = True
        self.assertEqual(parts.plan(p)["operations"][0]["job"]["spindle_rpm"], 3000)

    def test_diameter_teeth_substrate_and_synchronization(self):
        p = simple()
        p["material_id"] = "JIS S45C 退火"
        p["machine"]["max_spindle_rpm"] = 12000
        tool = p["tools"][0]

        def rec():
            return parts.cutting_report(p)["operations"][0]

        first = rec()
        tool["diameter_mm"] = 8
        larger = rec()
        self.assertAlmostEqual(
            first["rates"]["spindle_rpm"] / 2, larger["rates"]["spindle_rpm"], delta=1
        )
        self.assertEqual(2 * first["parameters"]["step"], larger["parameters"]["step"])
        tool["flutes"] = 4
        self.assertEqual(
            2 * larger["rates"]["feed_mm_min"], rec()["rates"]["feed_mm_min"]
        )
        tool["substrate"] = "hss"
        self.assertLess(rec()["target_vc_m_min"], first["target_vc_m_min"])
        p = simple("tap")
        p["material_id"] = "7075-T6"
        p["machine"]["linear_rate"] = 900
        p["operations"][0]["job"]["parameters"]["pitch"] = 1.5
        r = rec()
        self.assertEqual(
            (r["rates"]["spindle_rpm"], r["rates"]["feed_mm_min"]), (600, 900)
        )
        near_tree(self, r, rust("cutting-data", p)["operations"][0])
        p = fixture("sleeve.part.json")
        p["material_id"] = "JIS S45C 退火"
        self.assertEqual(
            rec()["cutting_diameter_mm"], 2 * p["machine"]["turn_blank"]["radius_mm"]
        )

    def test_machine_presets_and_composite_laminates(self):
        p = simple()
        presets = parts.MATERIALS["machine_presets"]
        self.assertEqual(set(presets), {"compact", "standard", "high_speed"})
        p["material_id"] = "G10 玻纖／環氧層壓板"
        self.assertEqual(
            parts.cutting_report(p)["operations"][0]["rates"]["spindle_rpm"], 6000
        )
        grades = [
            key
            for key, g in parts.MATERIALS["grades"].items()
            if g["family"] in ("cfrp", "gfrp")
        ]
        self.assertEqual(len(grades), 5)
        for preset in presets.values():
            for field in ("max_spindle_rpm", "max_cutting_feed_mm_min"):
                p["machine"][field] = preset[field]
            for grade in grades:
                p["material_id"] = grade
                row = parts.cutting_report(p)["operations"][0]
                near_tree(self, row, rust("cutting-data", p)["operations"][0])
                rpm = row["rates"]["spindle_rpm"]
                self.assertLessEqual(rpm, preset["max_spindle_rpm"])
                self.assertLessEqual(
                    row["rates"]["feed_mm_min"], preset["max_cutting_feed_mm_min"]
                )
                self.assertAlmostEqual(
                    row["rates"]["feed_mm_min"], rpm * 2 * row["feed_per_tooth_mm"]
                )
            nc = parts.post(p)["nc"]
            self.assertIn(f"S{rpm} M3", nc)
            self.assertEqual(nc, rust("post", p)["nc"])

    def test_compact_cut_feed_and_synchronized_pitch(self):
        p = simple("tap")
        p["material_id"] = "7075-T6"
        p["machine"].update(max_spindle_rpm=3000, max_cutting_feed_mm_min=800)
        p["operations"][0]["job"]["parameters"]["pitch"] = 1.5
        rates = parts.cutting_report(p)["operations"][0]["rates"]
        self.assertEqual(rates["spindle_rpm"], 533)
        self.assertEqual(rates["feed_mm_min"], 799.5)
        self.assertIn("S533 M3", parts.post(p)["nc"])
        p = simple()
        p["machine"].update(max_spindle_rpm=3000, max_cutting_feed_mm_min=800)
        p["operations"][0]["job"].update(feed_mm_min=1400, entry_feed_mm_min=1100)
        p["operations"][0]["links"] = {"plunge": {"feed_mm_min": 1320}}
        result = parts.post(p)
        for rate in [800, 2400]:
            self.assertIn(f"F{rate:.7f}", result["nc"])
        for rate in [1100, 1320, 1400]:
            self.assertNotIn(f"F{rate:.7f}", result["nc"])
        self.assertEqual(result["nc"], rust("post", p)["nc"])
        near_tree(self, parts.estimate_time(p), rust("estimate-time", p))

    def test_speed_levels_share_machine_limits_and_keep_thread_lead(self):
        p = simple()
        p["material_id"] = "JIS S45C 調質 25–30 HRC"
        p["machine"].update(max_spindle_rpm=6000, max_cutting_feed_mm_min=2400)
        baseline = parts.cutting_report(p)
        rates = {}
        for level in ("low", "normal", "high"):
            p["speed_level"] = level
            r = parts.cutting_report(p)
            near_tree(self, r, rust("cutting-data", p))
            if level == "normal":
                self.assertEqual(r, baseline)
            row = r["operations"][0]
            rates[level] = row
            code = parts.post(p)["nc"]
            self.assertIn(f"S{row['rates']['spindle_rpm']} M3", code)
            self.assertEqual(code, rust("post", p)["nc"])
        for k in ("spindle_rpm", "feed_mm_min"):
            self.assertLess(rates["low"]["rates"][k], rates["normal"]["rates"][k])
            self.assertGreater(rates["high"]["rates"][k], rates["normal"]["rates"][k])
        self.assertEqual(rates["high"]["rates"]["spindle_rpm"], 6000)
        self.assertLess(
            rates["low"]["parameters"]["down"], rates["normal"]["parameters"]["down"]
        )
        self.assertLess(
            rates["low"]["parameters"]["step"], rates["normal"]["parameters"]["step"]
        )
        p = simple("tap")
        p["material_id"] = "7075-T6"
        p["machine"].update(max_spindle_rpm=3000, max_cutting_feed_mm_min=800)
        p["operations"][0]["job"]["parameters"]["pitch"] = 1.5
        for level, expected in [("low", 400), ("normal", 533), ("high", 533)]:
            p["speed_level"] = level
            row = parts.cutting_report(p)["operations"][0]
            self.assertEqual(row["rates"]["spindle_rpm"], expected)
            self.assertEqual(row["rates"]["feed_mm_min"], expected * 1.5)
            near_tree(self, row, rust("cutting-data", p)["operations"][0])
        p["operations"][0]["manual_cutting"] = True
        self.assertEqual(parts.cutting_report(p)["operations"][0]["rates"], {})

    def test_setup_speed_is_used_by_centerline_nc_and_playback(self):
        from axiscam import core, nc

        p = fixture("slot.project.json")
        p["setup"]["options"].update(max_spindle_rpm=3000, max_cutting_feed_mm_min=800)
        for level in ["normal", "low", "high"]:
            p["setup"]["options"]["speed_level"] = level
            speeds = core.effective_rates(p)
            self.assertLessEqual(speeds["spindle_rpm"], 3000)
            self.assertLessEqual(speeds["feed_mm_min"], 800)
            if level == "low":
                self.assertEqual(speeds["spindle_rpm"], 2250)
            report = core.simulate(p)
            near_tree(
                self, report["effective_rates"], rust("simulate", p)["effective_rates"]
            )
            code = nc.post(p)["nc"]
            self.assertIn(f"M3 S{speeds['spindle_rpm']}", code)
            nc.verify(p, code)
            self.assertEqual(code, rust("post", p)["nc"])

    def test_leads_ramp_helix_and_feed(self):
        p = simple()
        op = p["operations"][0]
        op["job"]["parameters"].update(width=8, length=10, depth=1, down=1)
        op["links"] = {
            "lead_in": {
                "mode": "arc",
                "rotation": "cw",
                "radius_mm": 2,
                "sweep_deg": 90,
                "feed_mm_min": 68,
            },
            "lead_out": {
                "mode": "line",
                "direction": "angle",
                "angle_deg": 90,
                "distance_mm": 1,
                "feed_mm_min": 73,
            },
            "plunge": {"mode": "ramp", "ramp_angle_deg": 45, "feed_mm_min": 52},
        }
        plan = parts.plan(p)
        near_tree(self, plan, rust("plan", p))
        moves = [m for m in plan["operations"][0]["plan"]["moves"] if m["path"] == 0]
        plung = next(
            i for i, m in enumerate(moves) if m.get("segment_role") == "plunge"
        )
        a, b = [moves[i]["xyz"] for i in [plung - 1, plung]]
        self.assertAlmostEqual(math.dist(a[:2], b[:2]), a[2] - b[2])
        arc = [b] + [m["xyz"] for m in moves if m.get("segment_role") == "lead_in"]
        center = [arc[-1][0], arc[-1][1] - 2]
        self.assertTrue(all(abs(math.dist(q[:2], center) - 2) < 1e-8 for q in arc))
        self.assertTrue(
            all(
                2 - math.sqrt(4 - (math.dist(a, b) / 2) ** 2) <= 0.01
                for a, b in zip(arc, arc[1:])
            )
        )
        lead = moves[-2]["xyz"]
        last = moves[-3]["xyz"]
        self.assertAlmostEqual(lead[0], last[0])
        self.assertAlmostEqual(lead[1] - last[1], 1)
        code = parts.post(p)["nc"]
        for f in (52, 68, 73):
            self.assertIn(f"F{f:.7f}", code)
        near_tree(self, parts.estimate_time(p), rust("estimate-time", p))
        op["links"]["plunge"] = {
            "mode": "helix",
            "pitch_mm": 1,
            "radius_mm": 1,
            "rotation": "ccw",
        }
        moves = parts.plan(p)["operations"][0]["plan"]["moves"]
        helix = [
            m["xyz"]
            for m in moves
            if m["path"] == 0 and m.get("segment_role") == "plunge"
        ]
        self.assertGreater(len(helix), 20)
        self.assertTrue(all(a[2] > b[2] for a, b in zip(helix, helix[1:])))
        op["machining_region"] = dict(
            source="sketch", side="left", points_mm=[[5, 10], [5, 0]]
        )
        with self.assertRaisesRegex(ValueError, "exceeds machining region"):
            parts.post(p)

    def test_corner_residual_and_pass_ownership(self):
        p = simple("pocket")
        op = p["operations"][0]
        op["job"]["parameters"].update(
            width=10, length=10, depth=1, down=1, step=1, islands=[]
        )
        p["inspection_stock"] = dict(
            min_mm=[0, 0, -2], max_mm=[10, 10, 0], pitch_mm=0.25
        )
        cad = deepcopy(fixture("sloped-plate.part.json")["cad"])
        p["cad"] = cad
        a, b, c, d = [[x, y, -1] for x, y in [(0, 0), (10, 0), (10, 10), (0, 10)]]
        cad["faces"] = cad["faces"][:1]
        cad["faces"][0]["triangles_mm"] = [[a, b, c], [c, d, a]]
        p["operations"].append(dict(op, id="repeat"))
        history = stock_history.history(p)
        near_tree(self, history, rust("stock-history", p))
        height = [0] * len(history["target_z_mm"])
        owners = set()
        for step, owner, delta in history["frames"]:
            owners.add(owner)
            self.assertNotEqual(history["passes"][owner]["operation"], "repeat")
            for cell, z in zip(delta[::2], delta[1::2]):
                self.assertLess(z, height[cell])
                height[cell] = z
        self.assertEqual(history["target_source"], "step")
        self.assertEqual(height[0] - history["target_z_mm"][0], 1)
        mid = len(height) // 2 + history["nx"] // 2
        self.assertEqual(height[mid] - history["target_z_mm"][mid], 0)
        self.assertGreater(len(owners), 1)

    def test_axial_drill_and_ball_envelopes(self):
        for shape in ["drill", "ball"]:
            p = simple("drill" if shape == "drill" else "face")
            p["inspection_stock"] = dict(
                min_mm=[-3, -3, -5], max_mm=[3, 3, 0], pitch_mm=0.5
            )
            if shape == "ball":
                p = simple("flow")
                p["inspection_stock"] = dict(
                    min_mm=[0, 0, -5], max_mm=[12, 12, 4], pitch_mm=0.5
                )
            else:
                p["operations"][0]["job"]["parameters"]["holes"] = [[0.25, 0.25]]
            h = stock_history.history(p)
            near_tree(self, h, rust("stock-history", p))
            self.assertTrue(h["frames"])
            if shape == "drill":
                z = [0] * 144
                for _, _, delta in h["frames"]:
                    for cell, depth in zip(delta[::2], delta[1::2]):
                        z[cell] = depth
                self.assertAlmostEqual(z[6 * 12 + 6], -4)
                self.assertAlmostEqual(
                    z[6 * 12 + 8] + 4, 1 / math.tan(math.radians(59))
                )
