"""Bull-nose (corner-radius) end mills in tool validation and both material replays."""

from copy import deepcopy
import math
import random
import unittest

from axiscam import methods, milling_stock, parts, stock_history
from axiscam.stock_history import bull_drop, bull_tip
from test_engine import fixture, rust
from test_methods import near_tree


def slot_project(corner):
    """A single 10 mm slot pass 2 mm deep with a 6 mm cutter along +X at Y=0."""
    p = fixture("arc.part.json")
    p.pop("cad", None)
    op = p["operations"][0]
    op["job"] = methods.example("slot")
    op["job"]["parameters"].update(dia=6, channel=6, length=10, depth=2, down=2)
    tool = next(t for t in p["tools"] if t["id"] == op["tool"])
    tool.update(role="flat", diameter_mm=6)
    if corner:
        tool["corner_radius_mm"] = corner
    return p


def voxel_stock(p):
    setup = p["setups"][0]
    p["milling_stock"] = dict(
        kind="milling_voxel_stock", version=1, model_axes=setup["model_axes"],
        model_origin_mm=setup["model_origin_mm"], bounds_mm=[[-4, -4, -3], [14, 4, 0]],
        shape=[72, 32, 12], occupied=[0, 72 * 32 * 12])
    return p


def cells(packed):
    return {i for a, b in zip(packed[::2], packed[1::2]) for i in range(a, b)}


class BullNose(unittest.TestCase):
    def test_tool_validation(self):
        for change, message in [({"role": "ball", "corner_radius_mm": 1}, "flat end mill"),
                                ({"corner_radius_mm": 3.5}, "exceeds the cutter radius")]:
            p = slot_project(0)
            next(t for t in p["tools"] if t["id"] == "T1").update(change)
            if change.get("role") == "ball":
                p["operations"][0]["job"] = methods.example("flow")
            for plan in (parts.plan, lambda j: rust("plan", j)):
                with self.assertRaisesRegex(ValueError, message):
                    plan(p)
        # A full corner radius (r = R) is accepted; the path stays the flat-contact one.
        flat, full = slot_project(0), slot_project(3)
        near_tree(self, parts.plan(full), rust("plan", full))
        self.assertEqual(parts.plan(flat)["operations"][0]["plan"]["moves"],
                         parts.plan(full)["operations"][0]["plan"]["moves"])

    def test_height_grid_leaves_the_corner_fillet(self):
        heights = {}
        for corner in (0, 1.5):
            p = slot_project(corner)
            p["inspection_stock"] = dict(min_mm=[-5, -5, -3], max_mm=[15, 5, 0], pitch_mm=0.5)
            h = stock_history.history(p)
            near_tree(self, h, rust("stock-history", p))
            z = [0.0] * (h["nx"] * h["ny"])
            for _, _, delta in h["frames"]:
                for i, v in zip(delta[::2], delta[1::2]):
                    z[i] = v
            heights[corner] = (h, z)
        h, flat = heights[0]
        _, bull = heights[1.5]
        nx = h["nx"]
        for j in range(h["ny"]):
            y = -5 + (j + 0.5) * 0.5
            for i in range(nx):
                x = -5 + (i + 0.5) * 0.5
                self.assertGreaterEqual(bull[j * nx + i], flat[j * nx + i] - 1e-9)
                if 0 <= x <= 10 and abs(y) < 3:
                    # Beside the straight pass the floor follows the torus section exactly.
                    self.assertAlmostEqual(bull[j * nx + i], -2 + bull_drop(abs(y), 3, 1.5), places=9)
                    self.assertEqual(flat[j * nx + i], -2)

    def test_ternary_minimum_matches_dense_sampling(self):
        rng = random.Random(7)
        for _ in range(200):
            r = rng.uniform(1, 6)
            corner = rng.uniform(0.1, r)
            length = rng.uniform(0.5, 20)
            vz = rng.uniform(-5, 5)
            along = rng.uniform(-r, length + r)
            off = rng.uniform(-r, r)
            half = math.sqrt(r * r - off * off)
            start, end = max(0, along - half), min(length, along + half)
            if start > end:
                continue
            dense = min(vz * (start + (end - start) * k / 4000) / length
                        + bull_drop(math.hypot(off, start + (end - start) * k / 4000 - along), r, corner)
                        for k in range(4001))
            got = bull_tip(0, vz, length, along, off, start, end, r, corner)
            self.assertLessEqual(got, dense + 1e-9)
            self.assertGreater(got, dense - 1e-3)

    def test_voxel_replay_removes_the_bull_nose_solid(self):
        removed = {}
        start = cells([0, 72 * 32 * 12])
        for corner in (0, 1.5, 3):
            p = voxel_stock(slot_project(corner))
            replay = parts.replay_nc(p)["milling_replay"]
            self.assertEqual(replay, rust("replay-nc", p)["milling_replay"])
            removed[corner] = start - cells(replay["remaining"]["occupied"])
        self.assertLess(removed[1.5], removed[0])
        self.assertLess(removed[3], removed[1.5])
        # A cell centre in the corner zone survives with the torus but not with the flat end.
        pitch = 0.25
        def index(x, y, z):
            return (math.floor((z + 3) / pitch) * 32 + math.floor((y + 4) / pitch)) * 72 + math.floor((x + 4) / pitch)
        fillet = index(5.1, 2.6, -1.9)
        self.assertIn(fillet, removed[0])
        self.assertNotIn(fillet, removed[1.5])
        self.assertIn(index(5.1, 1.1, -1.9), removed[1.5])
        # Conservative replay never removes more than the exact solid.
        for corner in (1.5, 3):
            p = voxel_stock(slot_project(corner))
            plan = parts.plan(p)
            ctx = parts.Context()
            _, trace = parts.read_motion(ctx, p, parts.plan_trace(ctx, p, plan["operations"]), None,
                                         verify_access=False)
            kept = milling_stock.replay(p, plan["operations"], trace, conservative=True)["remaining"]
            gone = start - cells(kept["occupied"])
            self.assertTrue(gone)
            self.assertLessEqual(gone, removed[corner])

    def test_conservative_upstream_replay_for_voxel_rest(self):
        from test_parts import voxel_rest_project
        project = voxel_rest_project("rest_rough")
        first = deepcopy(project["operations"][0])
        first.update(id="pre", tool="T1")
        first["job"] = methods.example("slot")
        first["job"]["parameters"].update(dia=4, channel=4, length=8, depth=1, down=1)
        project["operations"][0]["voxel_rest"] = True
        project["operations"].insert(0, first)
        next(t for t in project["tools"] if t["id"] == "T1")["corner_radius_mm"] = 1
        near_tree(self, parts.plan(project), rust("plan", project))

    def test_exact_stock_rejects_corner_radius(self):
        from axiscam import replay_geometry
        tool = {"id": "T1", "role": "flat", "diameter_mm": 6, "flute_mm": 8, "corner_radius_mm": 1}
        with self.assertRaisesRegex(ValueError, "corner-radius"):
            replay_geometry.replay_tool(parts.Context(), tool, methods.example("slot"), False, True)
        shape = replay_geometry.replay_tool(parts.Context(), tool, methods.example("slot"), False, False)
        self.assertEqual(shape["corner_radius_mm"], 1)


if __name__ == "__main__":
    unittest.main()
