"""Analytic cutter sections and NC replay checks for the three profiled end mills."""
import math
import unittest

from axiscam import exact_stock, feature_stock, methods, parts, stock_history
from axiscam.freecad_runtime import resolve_runtime
from test_engine import rust
from test_exact_stock import slot_part
from test_methods import near_tree


def groove(role, radius=0):
    p = slot_part()
    p["inspection_stock"] = dict(min_mm=[0,-4,-6], max_mm=[8,4,0], pitch_mm=.25)
    tool = p["tools"][0]
    if role == "bull":
        tool.update(role=role, corner_radius_mm=radius)
    elif role == "v":
        tool.update(role=role, v_angle_deg=90, tip_radius_mm=radius)
        job = methods.example("engrave")
        job["parameters"].update(width_path=[[-2,0,2],[10,0,2]])
        p["operations"][0]["job"] = job
    elif role == "t_slot":
        tool.update(diameter_mm=3)
        p["operations"][0]["job"]["parameters"].update(channel=3, depth=4, down=4)
        p["tools"][1].update(role=role, diameter_mm=4, neck_diameter_mm=2, head_thickness_mm=2)
        job = methods.example("t_slot")
        job["parameters"].update(length=8, neck=1, head_h=1)
        p["operations"].append(dict(id="finish",tool="T2",setup="top",job=job))
    return p


class ProfileCutters(unittest.TestCase):
    def test_v_depth_and_tangent(self):
        for angle in [30,60,90,120]:
            alpha = math.radians(angle/2)
            for r in [0,.2]:
                job = methods.example("engrave")
                job["parameters"].update(angle=angle, tip_radius_mm=r, v_diameter_mm=4,
                                         width_path=[[0,0,.1],[8,0,2]])
                ref = methods.plan(job)
                near_tree(self, ref, rust("plan", job))
                expected = (r-math.sqrt(r*r-.05**2) if r else .05/math.tan(alpha))
                self.assertAlmostEqual(-ref["moves"][1]["xyz"][2], expected)
                self.assertAlmostEqual(-ref["moves"][2]["xyz"][2], 1/math.tan(alpha)-r*(1/math.sin(alpha)-1))

    def test_v_edge_and_countersink(self):
        for method in ["chamfer", "deburr", "countersink"]:
            p=groove("v",.2)
            job=methods.example(method)
            p["operations"][0]["job"]=job
            if method=="countersink":
                job["parameters"].update(hole_dia=2, pilot=1)
            else:
                job["parameters"]["bevel"]=1
            ref=parts.plan(p)
            near_tree(self, ref, rust("plan",p))
            lowest=min(m["xyz"][2] for m in ref["operations"][0]["plan"]["moves"])
            self.assertAlmostEqual(lowest,-1+.2*(math.sqrt(2)-1))

    def test_invalid_tool_and_slot_dimensions(self):
        for role, values in [("bull",{"corner_radius_mm":2}),("v",{"tip_radius_mm":-1}),
                             ("v",{"v_angle_deg":180}),("t_slot",{"neck_diameter_mm":3}),
                             ("t_slot",{"head_thickness_mm":30})]:
            p = groove(role, .2)
            p["tools"][int(role=="t_slot")].update(values)
            for plan in [parts.plan, lambda j:rust("plan",j)]:
                with self.subTest(role=role,values=values), self.assertRaises(ValueError):
                    plan(p)

    def test_profiled_stock_and_nc(self):
        for role, r in [("v",0),("v",.2),("bull",.5),("t_slot",0)]:
            with self.subTest(role=role, radius=r):
                p=groove(role,r)
                plan=parts.plan(p)
                near_tree(self, plan, rust("plan",p))
                if role=="t_slot":
                    params=plan["operations"][-1]["job"]["parameters"]
                    self.assertEqual((params["neck"],params["head_h"]),(2,2))
                else:
                    near_tree(self,stock_history.history(p),rust("stock-history",p))
                voxels=parts.replay_nc(p)["milling_replay"]
                self.assertTrue(voxels["events"])
                self.assertEqual(voxels,rust("replay-nc",p)["milling_replay"])

    def test_bull_grid_relief(self):
        job=methods.example("zrough")
        job["parameters"].update(top=[[-.8]*4+[-1]*6 for _ in range(6)],cell=1,
                                 dia=2,step=.5,down=1,side=0,floor=0)
        flat=methods.plan(job)
        job["parameters"]["corner_radius_mm"]=.5
        path=methods.plan(job)
        self.assertNotEqual(path["moves"],flat["moves"])
        near_tree(self,path,rust("plan",job))
        near_tree(self,feature_stock.simulate(job),rust("simulate",job))

    def test_exact_groove_volumes_and_pre_slot(self):
        try:
            resolve_runtime()
        except ValueError as error:
            self.skipTest(str(error))
        # Across a straight channel the area lost at each bull corner is
        # a square minus a quadrant. A 90-degree V loses two smaller corners.
        for role,r,area in [("bull",.5,4-2*.5**2*(1-math.pi/4)),
                            ("v",0,1),("v",.2,1-.2**2*(1-math.pi/4)),("t_slot",0,14)]:
            with self.subTest(role=role, radius=r):
                p=groove(role,r)
                for simulate in [exact_stock.simulate,lambda data:rust("exact-stock",data)]:
                    result=simulate({"project":p})
                    self.assertAlmostEqual(result["removed_mm3"],area*8,places=5)
        p=groove("t_slot")
        p["operations"].pop(0)
        with self.assertRaisesRegex(ValueError,"neck intersects"):
            rust("exact-stock",p)
