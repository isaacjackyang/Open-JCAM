"""The workpiece plans, stock simulation and NC share fixture-cleared moves."""
import unittest
from copy import deepcopy
from math import cos, radians, sin

from axiscam import ac_nc, methods, milling_stock, parts, stock_history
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


def rotary_project(a=90, c=0):
    part = fixture("fourth-axis.part.json")
    part["operations"] = part["operations"][-1:]
    part["inspection_stock"] = dict(min_mm=[-2,-7,-1], max_mm=[20,1,1], pitch_mm=1)
    part["fixture_avoidance"] = dict(strategy="lift",safe_z_mm=5,clearance_mm=.25)
    if c:
        part["machine"]["model"] = "xyzac"
        job = methods.example("index5")
        job["parameters"].update(a_deg=a, c_deg=c)
        part["operations"][0]["job"] = job
    return part


def chuck_project(operation, center):
    part = fixture("sleeve.part.json")
    part["operations"] = [next(op for op in part["operations"] if op["id"] == operation)]
    part["fixture_avoidance"] = dict(strategy="lift",clearance_mm=.2,safe_z_mm=6)
    part["scene_objects"] = [clamp("jaw",[v-.3 for v in center],[v+.3 for v in center])]
    return part


class FixtureRouting(unittest.TestCase):
    def test_chuck_indexed_routes_around_a_blocked_hole_and_keeps_stock(self):
        part = chuck_project("bolt",[0,-8,-3])
        previous = deepcopy(part)
        previous.pop("scene_objects")
        report = parts.plan(part)
        near_tree(self,report,rust("plan",part))
        stats = report["operations"][0]["plan"]["fixture_routing"]
        self.assertEqual(stats["mode"],"chuck")
        self.assertEqual(stats["radial_lifts"],1)
        self.assertEqual(stats["skipped_ranges"],[dict(first_source=4,last_source=4,feed_spans=1)])
        self.assertEqual([m["q"][4] for m in report["trace"] if m["kind"] == "entry"],[0,180,270])
        before = parts.simulate(previous)["turning"][0]["removed_cells"]
        sim = parts.simulate(part)
        near_tree(self,sim,rust("simulate",part))
        self.assertLess(sim["turning"][0]["removed_cells"],before)
        nc = parts.post(part)["nc"]
        self.assertEqual(nc,rust("post",part)["nc"])
        replay = parts.replay_nc(part,nc)
        native = rust("replay-nc",{"project":part,"nc":nc})
        near_tree(self,replay["plan"]["trace"],native["plan"]["trace"])
        near_tree(self,replay["chuck_replay"],native["chuck_replay"])
        self.assertTrue(any(row.get("link_role") == "fixture_avoidance" and row["nc_line"] for row in replay["plan"]["trace"]))
        for engine in (parts.plan,lambda value:rust("plan",value)):
            no_stock = deepcopy(part)
            no_stock["machine"].pop("turn_blank")
            with self.assertRaisesRegex(ValueError,"requires explicit cylindrical stock"):
                engine(no_stock)

    def test_chuck_rotation_rejoins_in_clearance_and_preserves_live_shutdown(self):
        tangent = radians(33.76)
        indexed = chuck_project("bolt",[5.65,-5.65,6])
        indexed["setups"][0]["escape"] = "Z"
        wrap = chuck_project("wrap",[38*cos(tangent),-38*sin(tangent),7.95])
        for part, axis in ((indexed,"axial_lifts"),(wrap,"radial_lifts")):
            report = parts.plan(part)
            near_tree(self,report,rust("plan",part))
            stats = report["operations"][0]["plan"]["fixture_routing"]
            self.assertEqual(stats[axis],1)
            self.assertEqual(stats["skipped_cut_spans"],0)
            code = parts.post(part)["nc"]
            self.assertEqual(code,rust("post",part)["nc"])
            self.assertLess(code.rindex("M106"),code.rindex("M107"))
            parts.replay_nc(part,code)

    def test_spinning_fixture_keeps_turning_phase_and_checks_far_side(self):
        unsafe = chuck_project("OD",[-13,0,-7])
        far = chuck_project("OD",[-100,0,-6])
        clear_transfer = chuck_project("OD",[-75,0,-1])
        threaded = fixture("reclamp-thread.part.json")
        threaded["operations"] = threaded["operations"][-1:]
        threaded["scene_objects"] = [clamp("thread jaw",[-14,-.25,-37],[-13,.25,-35])]
        for engine in (parts.plan,lambda value:rust("plan",value)):
            for blocked in (unsafe, threaded):
                with self.assertRaisesRegex(ValueError,"spinning chuck fixture obstructs turning or synchronized cut"):
                    engine(blocked)
            clean = engine(far)["operations"][0]["plan"]["fixture_routing"]
            self.assertEqual(clean["lift_spans"],0)
            routed = engine(clear_transfer)["operations"][0]["plan"]["fixture_routing"]
            self.assertEqual(routed["axial_lifts"],1)
            self.assertEqual(routed["skipped_cut_spans"],0)
        code = parts.post(clear_transfer)["nc"]
        self.assertEqual(code,rust("post",clear_transfer)["nc"])
        self.assertNotIn("G93",code)
        parts.replay_nc(clear_transfer,code)

    def test_scene_fixture_component_uses_the_midpoint_sweep(self):
        part = chuck_project("bolt",[20/2**.5,-20/2**.5,6])
        part["machine"]["bodies"].append(dict(id="guard",frame="spindle",min_mm=[11.8,-.35,1.7],max_mm=[12.2,.35,2.3]))
        self.assertEqual(parts.plan(part)["operations"][0]["plan"]["fixture_routing"]["lift_spans"],0)
        part["machine"]["fixture_clearance_bodies"] = ["guard"]
        report = parts.plan(part)
        near_tree(self,report,rust("plan",part))
        self.assertEqual(report["operations"][0]["plan"]["fixture_routing"]["radial_lifts"],1)
        self.assertEqual(report["operations"][0]["plan"]["fixture_routing"]["skipped_cut_spans"],0)
        code = parts.post(part)["nc"]
        self.assertEqual(code,rust("post",part)["nc"])
        parts.replay_nc(part,code)
        fixed = plate_with_clamp()
        fixed["scene_objects"] = [clamp("fixed mount",[-1,30,2],[1,32,5])]
        fixed["machine"]["bodies"].append(dict(id="guard",frame="fixed",min_mm=[-2,30,0],max_mm=[2,35,7]))
        fixed["machine"]["fixture_clearance_bodies"] = ["guard"]
        for engine in (parts.post,lambda value:rust("post",value)):
            with self.assertRaisesRegex(ValueError,"scene fixture intersects configured machine component"):
                engine(fixed)

    def test_rotary_midpoint_sweep_reroutes_with_clear_endpoints(self):
        for a, c in ((90,0), (60,70)):
            with self.subTest(a=a,c=c):
                part = rotary_project(a,c)
                point, _ = ac_nc.forward([0,0,40,a/2,c/2], [0,0,0])
                part["scene_objects"] = [clamp("rotating jaw", [v-.2 for v in point], [v+.2 for v in point])]
                baseline = deepcopy(part)
                baseline.pop("scene_objects")
                original = parts.plan(baseline)["trace"]
                self.assertEqual(original[0]["q"][:3], original[1]["q"][:3])
                self.assertEqual(original[1]["q"][3:], [a,c])
                report = parts.plan(part)
                near_tree(self, report, rust("plan", part))
                routing = report["operations"][0]["plan"]["fixture_routing"]
                self.assertEqual(routing["lift_spans"], 2)
                self.assertEqual(routing["skipped_cut_spans"], 0)
                commanded = [m for m in report["trace"] if m.get("link_role")=="fixture_avoidance"]
                self.assertTrue(any(m["kind"] == "rapid" and m["q"][2] > 40 and m["q"][3:] == [a,c]
                                    for m in commanded))
                # The clamp follows the same rotary table in the C-frame layout.
                c_frame = deepcopy(part)
                c_frame["machine"]["layout"] = "c_frame_table_xy"
                self.assertEqual(parts.plan(c_frame)["operations"][0]["plan"]["fixture_routing"], routing)
                code = parts.post(part)["nc"]
                self.assertEqual(code, rust("post", part)["nc"])
                replay = parts.replay_nc(part,code)
                near_tree(self, replay["plan"]["trace"], rust("replay-nc", {"project":part,"nc":code})["plan"]["trace"])
                self.assertTrue(any(m["kind"] == "rapid" and m.get("link_role") == "fixture_avoidance" and m["nc_line"] for m in replay["plan"]["trace"]))
                if not c:
                    limited = deepcopy(part)
                    limited["machine"]["limits"][2][1] = 42
                    for plan in (parts.plan,lambda q:rust("plan",q)):
                        with self.assertRaisesRegex(ValueError, "lift exceeds machine Z travel"):
                            plan(limited)

    def test_rotary_fixture_skips_blocked_feed_and_requires_safe_rejoin(self):
        part = rotary_project()
        part["scene_objects"] = [clamp("jaw",[-.4,-3,-.4],[.4,-2,.4])]
        p = parts.plan(part)
        near_tree(self, p, rust("plan",part))
        stats = p["operations"][0]["plan"]["fixture_routing"]
        self.assertEqual(stats["skipped_cut_spans"],1)
        self.assertEqual(stats["skipped_ranges"],[dict(first_source=1,last_source=1,feed_spans=1)])
        self.assertEqual([m["q"][0] for m in p["trace"] if m["kind"]=="entry"],[15])
        code = parts.post(part)["nc"]
        self.assertEqual(code,rust("post",part)["nc"])
        replay = parts.replay_nc(part,code)
        near_tree(self,replay["milling_replay"],rust("replay-nc",{"project":part,"nc":code})["milling_replay"])
        self.assertTrue(replay["milling_replay"]["events"])
        imported = deepcopy(part)
        imported["milling_stock"] = milling_stock.initial_snapshot(imported, imported["setups"][0])
        imported.pop("inspection_stock")
        self.assertEqual(parts.post(imported)["nc"],code)
        no_stock = deepcopy(part)
        no_stock.pop("inspection_stock")
        blocked = deepcopy(part)
        blocked["scene_objects"][0]["max_mm"][0] = 16
        too_low = deepcopy(part)
        too_low["inspection_stock"]["max_mm"][1] = 42
        too_low["inspection_stock"]["max_mm"][2] = 42
        for invalid, message in ((no_stock,"requires explicit stock bounds"),
                                 (blocked,"blocks every cutting pass"), (too_low,"no verified safe rejoin")):
            for plan in (parts.plan,lambda q:rust("plan",q)):
                with self.assertRaisesRegex(ValueError,message):
                    plan(invalid)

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

    def test_fixed_and_rotary_park_collisions_fail_closed(self):
        p = plate_with_clamp()
        p["scene_objects"][0].update(min_mm=[-1,-1,0], max_mm=[1,1,50])
        for engine in (parts.post, lambda value: rust("post", value)):
            with self.assertRaisesRegex(ValueError, "park"):
                engine(p)
        rotary = rotary_project()
        rotary["scene_objects"] = [clamp("jaw", [-1,-1,39], [1,1,41])]
        for engine in (parts.post, lambda value: rust("post", value)):
            with self.assertRaisesRegex(ValueError, "rotary park"):
                engine(rotary)
