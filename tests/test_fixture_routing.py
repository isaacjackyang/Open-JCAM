"""The workpiece plans, stock simulation and NC share fixture-cleared moves."""
import unittest
from copy import deepcopy

from axiscam import methods, parts, stock_history
from test_engine import fixture, rust
from test_methods import near_tree


def clamp(name, low, high):
    return dict(id=name, name=name, role="fixture", min_mm=low, max_mm=high,
                offset_mm=[0, 0, 0], mesh=[[[0, 0, 0], [1, 1, 1], [1, 0, 1]]])


def plate_with_clamp():
    part = fixture("sloped-plate.part.json")
    part.pop("cad")
    job = methods.example("slot")
    job["parameters"]["channel"] = 4
    part["operations"] = [dict(id="Slot", tool="T1", setup="top", job=job)]
    part["scene_objects"] = [clamp("vise", [17, -1, 0], [19, 1, 12])]
    part["inspection_stock"] = dict(min_mm=[-5, -7, -5], max_mm=[50, 7, 0], pitch_mm=1)
    return part


class FixtureRouting(unittest.TestCase):
    def test_lift_and_detour_reach_nc_and_leave_protected_stock(self):
        for strategy in ("lift", "detour"):
            p = plate_with_clamp()
            p["fixture_avoidance"] = dict(strategy=strategy, safe_z_mm=5, clearance_mm=1)
            plan = parts.plan(p)
            near_tree(self, plan, rust("plan", p))
            routed = plan["operations"][0]["plan"]
            self.assertGreater(routed["fixture_routing"]["skipped_cut_spans"], 0)
            self.assertGreater(routed["fixture_routing"]["detours" if strategy=="detour" else "lift_spans"], 0)
            nc = parts.post(p)["nc"]
            self.assertEqual(nc, rust("post", p)["nc"])
            self.assertIn("Z13.1000000" if strategy=="lift" else "Y-10.0500000", nc)
            parts.verify(p, nc)
            stock = stock_history.history(p)
            nx = stock["nx"]
            cells = {int(cell) for _, _, changes in stock["frames"] for cell in changes[::2]}
            self.assertTrue(cells)
            # Cells under the clamp remain untouched at every trace position.
            self.assertFalse(any(17 <= -5 + (c%nx+.5) <= 19 for c in cells))

    def test_arc_posts_only_the_verified_chords_around_fixture(self):
        p = fixture("arc.part.json")
        p["scene_objects"] = [clamp("jaw", [-1,9,0], [1,12,8])]
        planned = parts.plan(p)["operations"][0]["plan"]
        self.assertTrue(planned["linearized_fixture_arc"])
        self.assertGreater(planned["fixture_routing"]["skipped_cut_spans"], 0)
        nc = parts.post(p)["nc"]
        self.assertEqual(nc, rust("post", p)["nc"])
        self.assertFalse(any(line.startswith(("G2 ", "G3 ")) for line in nc.splitlines()))
        self.assertIn("Z10.1000000", nc)
        parts.verify(p, nc)

    def test_stepped_holder_routes_only_when_the_clamp_reaches_its_diameter(self):
        part=plate_with_clamp()
        part["scene_objects"]=[clamp("vise", [15,6,0], [17,8,18])]
        part["tools"][0]["holder_front_step"]={"diameter_mm":6,"length_mm":10}
        for height,blocked in [(18,False),(36,True)]:
            part["scene_objects"][0]["max_mm"][2]=height
            for plan in (parts.plan,lambda p:rust("plan",p)):
                stats=plan(part)["operations"][0]["plan"]["fixture_routing"]
                self.assertEqual(stats["skipped_cut_spans"]>0,blocked)

    def test_rotated_fixture_routes_at_the_displayed_position(self):
        part=plate_with_clamp()
        jaw=clamp("jaw", [0,20,0], [2,24,12])
        part["scene_objects"]=[jaw]
        for plan in (parts.plan, lambda p: rust("plan",p)):
            self.assertEqual(plan(part)["operations"][0]["plan"]["fixture_routing"]["skipped_cut_spans"],0)
        jaw.update(rotation=[[0,-1,0],[1,0,0],[0,0,1]], offset_mm=[40,0,0])
        equivalent=deepcopy(part)
        equivalent["scene_objects"]=[clamp("jaw",[16,0,0],[20,2,12])]
        self.assertGreater(parts.plan(part)["operations"][0]["plan"]["fixture_routing"]["skipped_cut_spans"],0)
        self.assertEqual(parts.post(equivalent)["nc"],rust("post",part)["nc"])
        self.assertEqual(parts.post(equivalent)["nc"],parts.post(part)["nc"])

    def test_overlap_offsets_reference_and_travel(self):
        p = plate_with_clamp()
        moved = deepcopy(p["scene_objects"][0])
        moved.update(id="second", offset_mm=[3,2,1])
        p["scene_objects"].append(moved)
        for engine in (parts.plan, lambda value: rust("plan", value)):
            self.assertGreater(engine(p)["operations"][0]["plan"]["fixture_routing"]["lift_spans"], 0)
        for obj in p["scene_objects"]:
            obj["role"] = "reference"
        legacy = deepcopy(p)
        legacy.pop("scene_objects")
        self.assertEqual(parts.plan(legacy), parts.plan(p))
        p["scene_objects"][0]["role"] = "fixture"
        p["scene_objects"][0]["max_mm"][2] = 250
        for engine in (parts.post, lambda value: rust("post", value)):
            with self.assertRaisesRegex(ValueError, "travel"):
                engine(p)

    def test_automatically_routes_low_return_to_park(self):
        p=plate_with_clamp()
        p["machine"]["park"]=[-25,0,5,0,0]
        p["scene_objects"]=[clamp("jaw",[-14,-1,0],[-12,1,9])]
        report=parts.plan(p)
        near_tree(self, report, rust("plan",p))
        # Every nominal cutting endpoint is outside the jaw. Both transfers cross it.
        self.assertGreaterEqual(report["operations"][0]["plan"]["fixture_routing"]["lift_spans"],2)
        self.assertEqual(report["trace"][-1]["q"],p["machine"]["park"])
        self.assertEqual(parts.post(p)["nc"],rust("post",p)["nc"])

    def test_park_collision_and_unsupported_rotary_fail_closed(self):
        p = plate_with_clamp()
        p["scene_objects"][0].update(min_mm=[-1,-1,0], max_mm=[1,1,50])
        for engine in (parts.post, lambda value: rust("post", value)):
            with self.assertRaisesRegex(ValueError, "park"):
                engine(p)
        rotary = fixture("fourth-axis.part.json")
        rotary["scene_objects"] = [clamp("jaw", [60,50,0], [62,55,12])]
        for engine in (parts.post, lambda value: rust("post", value)):
            with self.assertRaisesRegex(ValueError, "fixed XYZ"):
                engine(rotary)
