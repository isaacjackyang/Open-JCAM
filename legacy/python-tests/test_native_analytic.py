"""Native ball finishing on plane, cone and torus faces: dispatch and concavity without a CAD kernel.

The section scan itself runs inside FreeCAD and is covered by the FreeCAD
suites; these cases check the analytic curvature classification and that
sample_face routes the new surface types through it.
"""

import math
import types
import unittest

from axiscam import step_reader


class Surface:
    def __init__(self, type_id, **attrs):
        self.TypeId = type_id
        self.__dict__.update(attrs)


def fake_part():
    names = ["Plane", "Cone", "Toroid", "Cylinder", "Sphere", "BSplineSurface", "BezierSurface",
             "SurfaceOfRevolution"]
    return types.SimpleNamespace(**{n: type(n, (Surface,), {}) for n in names})


class Box:
    XMin = YMin = ZMin = -20.0
    XMax = YMax = 20.0
    ZMax = 0.0


def options(**extra):
    return {"face": "Face1", "model_origin_mm": [0, 0, 0], "model_axes": [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
            "exchange_placement": {"rotation": [[1, 0, 0], [0, 1, 0], [0, 0, 1]], "offset_mm": [0, 0, 0]},
            "dia": 4, "allow": 0.1, "chord": 0.01, "nc_margin": 0.01, "safe": 2,
            "axis_search": False, "rest_axial": False} | extra


def torus_rows(major, minor, inward, sweep=(0.3, 1.2)):
    """Contacts on the upper outer quarter of a torus about Z, one row per u."""
    rows = []
    for u in (0.0, 0.2, 0.4):
        row = []
        for k in range(5):
            v = sweep[0] + (sweep[1] - sweep[0]) * k / 4
            c, s = math.cos(v), math.sin(v)
            point = [(major + minor * c) * math.cos(u), (major + minor * c) * math.sin(u), minor * s]
            normal = [c * math.cos(u), c * math.sin(u), s]
            row.append([point, [-x for x in normal] if inward else normal])
        rows.append(row)
    return rows


class NativeAnalytic(unittest.TestCase):
    def test_principal_concave_radius(self):
        r = step_reader.concave_radius
        z = [0, 0, 1]
        self.assertIsNone(r("plane", [1, 2, 3], z, [0, 0, 0], z))
        # Torus R = 10, r = 2: outer equator convex, a cove (normal toward the tube) is concave by r,
        # and the inner equator is a saddle concave along its parallel.
        self.assertIsNone(r("torus", [12, 0, 0], [1, 0, 0], [0, 0, 0], z, 10, 2))
        self.assertAlmostEqual(r("torus", [12, 0, 0], [-1, 0, 0], [0, 0, 0], z, 10, 2), 2)
        self.assertAlmostEqual(r("torus", [8, 0, 0], [-1, 0, 0], [0, 0, 0], z, 10, 2), 8)
        # Top of the tube: the parallel is perpendicular to the normal, so only the tube matters.
        self.assertIsNone(r("torus", [10, 0, 2], [0, 0, 1], [0, 0, 0], z, 10, 2))
        self.assertAlmostEqual(r("torus", [10, 0, 2], [0, 0, -1], [0, 0, 0], z, 10, 2), 2)
        # Cone with a 30° half angle: an inner (countersink-like) surface has the
        # Meusnier radius rho / cos(30°) along its parallel; the outer surface is convex.
        half = math.radians(30)
        n_out = [math.cos(half), 0, -math.sin(half)]
        self.assertIsNone(r("cone", [5, 0, 3], n_out, [0, 0, 0], z))
        self.assertAlmostEqual(r("cone", [5, 0, 3], [-x for x in n_out], [0, 0, 0], z), 5 / math.cos(half))
        # The axis direction and centre placement along it do not matter.
        self.assertAlmostEqual(r("cone", [5, 0, 3], [-x for x in n_out], [0, 0, -7], [0, 0, -2]), 5 / math.cos(half))

    def run_face(self, surface, rows, opts):
        part = fake_part()
        geometry = getattr(part, surface[0])(surface[0], **surface[1])
        face = types.SimpleNamespace(Surface=geometry)
        shape = types.SimpleNamespace(Faces=[face], BoundBox=Box)
        calls = []
        saved = step_reader.trimmed_spline_rows, step_reader.in_setup, step_reader.check_cavity_access

        def scan(part_, shape_, index, transform, options_, clearance, periodic=False):
            calls.append(periodic)
            return rows

        def cavity(part_, model, contacts, options_, clearance):
            calls.append("cavity")
            return contacts, None, [], []

        step_reader.trimmed_spline_rows = scan
        step_reader.in_setup = lambda shape_, transform: shape_
        step_reader.check_cavity_access = cavity
        try:
            return step_reader.sample_face(part, shape, opts), calls
        finally:
            step_reader.trimmed_spline_rows, step_reader.in_setup, step_reader.check_cavity_access = saved

    def test_plane_cone_and_torus_use_the_section_scan(self):
        flat = [[[[0, 0, 0], [0, 0, 1]], [[10, 0, 0], [0, 0, 1]]]]
        report, calls = self.run_face(("Plane", {}), flat, options())
        self.assertEqual(calls, [True])
        self.assertEqual(report["native_contact_rows"], flat)
        self.assertEqual(report["surface_type"], "Plane")
        torus = {"Center": [0, 0, 0], "Axis": [0, 0, 1], "MajorRadius": 10, "MinorRadius": 3}
        report, calls = self.run_face(("Toroid", torus), torus_rows(10, 3, False), options())
        self.assertEqual(calls, [True])
        self.assertNotIn("cavity_tool", report)
        cone = {"Center": [0, 0, 0], "Axis": [0, 0, 1]}
        half = math.radians(30)
        outer = [[[[5 * math.cos(u), 5 * math.sin(u), 3], [math.cos(half) * math.cos(u), math.cos(half) * math.sin(u),
                                                         math.sin(half)]] for u in (0, 0.3)]]
        report, calls = self.run_face(("Cone", cone), outer, options())
        self.assertEqual(calls, [True])

    def test_concave_torus_requires_the_tool_assembly_and_a_fitting_ball(self):
        torus = {"Center": [0, 0, 0], "Axis": [0, 0, 1], "MajorRadius": 10, "MinorRadius": 3}
        cove = torus_rows(10, 3, True, sweep=(-1.4, -0.3))
        for row in cove:
            for contact in row:
                contact[0][2] += 3
        with self.assertRaisesRegex(ValueError, "selected tool assembly"):
            self.run_face(("Toroid", torus), cove, options())
        assembly = {"holder_diameter_mm": 16, "stickout_mm": 20, "holder_length_mm": 30}
        report, calls = self.run_face(("Toroid", torus), cove, options(tool_assembly=assembly))
        self.assertEqual(calls, [True, "cavity"])
        self.assertEqual(report["cavity_tool"], assembly)
        # A 6 mm ball plus allowances does not fit a 3 mm cove.
        with self.assertRaisesRegex(ValueError, "exceed the concave face radius"):
            self.run_face(("Toroid", torus), cove, options(dia=6, tool_assembly=assembly))

    def test_other_surfaces_keep_the_existing_message(self):
        part = fake_part()
        with self.assertRaisesRegex(ValueError, "plane, cylinder, cone, sphere, torus or spline"):
            step_reader.radial_surface(part, object(), 0, 0, 1)


if __name__ == "__main__":
    unittest.main()
