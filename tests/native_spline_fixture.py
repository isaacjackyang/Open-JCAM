"""Build native trimmed patches for the geometry and workbench regressions."""

import subprocess


def generate_spline_cases(directory):
    subprocess.run(["/usr/bin/python3", "-c", """
import sys
from pathlib import Path
sys.path.insert(0, '/usr/lib/freecad/lib')
import FreeCAD, Part
V = FreeCAD.Vector
folder = Path(sys.argv[1])
surface = Part.BSplineSurface()
surface.interpolate([[V(x, y, .06*x-.04*y+.014*x*x+.035*y*y+.007*x*y)
                      for y in range(-6, 7, 3)] for x in range(-8, 9, 4)])
outline = [(-9,-7), (9,-7), (9,2), (5,7), (-9,7), (-9,-7)]
prism = Part.Face(Part.makePolygon([V(x, y, -6) for x, y in outline])).extrude(V(0,0,20))
patch = surface.toShape().common(prism).cut(Part.makeCylinder(1.25, 20, V(0,0,-6)))
patch.exportStep(str(folder / 'trim.step'))
patch.exportIges(str(folder / 'trim.igs'))
obstacle = Part.makeBox(3, 3, 2, V(3, 1, 2), V(0, 0, 1))
Part.Compound([patch, obstacle]).exportStep(str(folder / 'blocked.step'))
""", str(directory)], check=True, capture_output=True)
