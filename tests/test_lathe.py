"""Offline contracts for lathe axes, virtual NC words, and stock replay."""

import unittest
from axiscam import parts
from test_engine import fixture, rust
from test_methods import near_tree
from test_parts import single


class LatheWorkflow(unittest.TestCase):
    def test_turning_models_and_posts(self):
        for model in ("xz", "xzc", "xyzc"):
            project = fixture("sleeve.part.json" if model == "xyzc" else model + "-sleeve.part.json")
            project["machine"]["turn_blank"].update(axial_bins=16, radial_bins=12, grip_mm=8)
            original = parts.plan(project)["trace"]
            for dialect in ("linuxcnc", "siemens", "fanuc", "mitsubishi"):
                with self.subTest(model=model, dialect=dialect):
                    for op in project["operations"]:
                        op["job"]["post"] = dialect
                    posted = parts.post(project)
                    self.assertEqual(posted, rust("post", project))
                    code = posted["nc"]
                    moves = [line for line in code.splitlines() if line.startswith("G1 ")]
                    self.assertTrue(moves)
                    if model != "xyzc":
                        self.assertFalse(any(" Y" in line for line in moves))
                    self.assertEqual(any(" C" in line for line in moves), model != "xz")
                    if dialect in ("mitsubishi", "fanuc"):
                        self.assertIn("T101\n", code)
                        self.assertIn("X76.", moves[0])
                    else:
                        self.assertIn("X38.", moves[0])
                        self.assertIn("DIAMOF" if dialect == "siemens" else "G8\n", code)
                    if model != "xz" and dialect != "linuxcnc":
                        self.assertIn("JCAM_WAIT P0 L1 Q5.", code)
                        self.assertNotIn("M66 ", code)
                        with self.assertRaises(ValueError):
                            parts.verify(project, code.replace("WAIT P0", "WAIT P1", 1))
                    replay = parts.replay_nc(project, code)
                    near_tree(self, replay, rust("replay-nc", {"project": project, "nc": code}))
                    near_tree(self, [m["q"] for m in original], [m["q"] for m in replay["plan"]["trace"]])
                    self.assertTrue(replay["chuck_replay"]["events"])
                    bad = code.replace(moves[0], moves[0].replace("X", "X1"), 1)
                    with self.assertRaises(ValueError):
                        parts.verify(project, bad)
                    with self.assertRaises(ValueError):
                        rust("verify", {"project": project, "nc": bad})

    def test_reject_missing_axes_and_grip(self):
        xzc = fixture("xzc-sleeve.part.json")
        xz = fixture("xz-sleeve.part.json")
        live = single(xzc, "live_axial", "T2")
        live["machine"]["model"] = live["machine_profile_architecture"] = "xz"
        y = single(fixture("xzc-sleeve.part.json"), "live_face_pocket", "T2")
        parts.plan(y | {"machine_profile_architecture": "xyzc", "machine": y["machine"] | {"model": "xyzc"}})
        xz["machine"]["turn_blank"]["grip_mm"] = 21
        for project, reason in ((live, "incompatible"), (y, "absent axis"), (xz, "grip")):
            for run in [parts.plan, lambda p: rust("plan", p)]:
                with self.assertRaisesRegex(ValueError, reason):
                    run(project)
        grbl = fixture("xz-sleeve.part.json")
        grbl["operations"][0]["job"]["post"] = "grbl"
        with self.assertRaisesRegex(ValueError, "GRBL"):
            parts.post(grbl)

    def test_tool_change_count(self):
        project = fixture("xz-sleeve.part.json")
        for dialect, slot in (("siemens", 101), ("fanuc", 1), ("mitsubishi", 1), ("linuxcnc", 101)):
            project["tools"][0]["slot"] = slot
            project["operations"][0]["job"]["post"] = dialect
            timing = parts.estimate_time(project)
            near_tree(self, timing, rust("estimate-time", project))
            events = timing["operations"][0]["events"]
            self.assertEqual(sum(e["id"] == "tool_change_s" for e in events), 1)

    def test_synchronized_feed(self):
        p = single(fixture("xz-sleeve.part.json"), "turn_thread", "T1")
        job = p["operations"][0]["job"]
        job["spindle_rpm"] = 250
        job["parameters"].update(hand="left", starts=2, pitch=1.25)
        for dialect, block, lead in (("linuxcnc", "G33 Z", "K"), ("siemens", "G33 Z", "K"),
                                     ("fanuc", "G32 Z", "F"), ("mitsubishi", "G33 Z", "F")):
            job["post"] = dialect
            nc = parts.post(p)["nc"]
            self.assertIn(lead+"2.5000000", next(line for line in nc.splitlines() if line.startswith(block)))
            replay = parts.replay_nc(p, nc)
            sync = next(m["spindle_sync"] for m in replay["plan"]["trace"] if "spindle_sync" in m)
            self.assertEqual((sync["lead_mm"], sync["direction"]), (2.5, -1))
            near_tree(self, replay, rust("replay-nc", {"project": p, "nc": nc}))

