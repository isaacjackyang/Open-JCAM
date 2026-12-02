"""Build native trimmed patches and troughs for geometry and workbench regressions."""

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


def generate_cavity_case(directory):
    subprocess.run(["/usr/bin/python3", "-c", """
import math
from pathlib import Path
import sys
sys.path.insert(0, '/usr/lib/freecad/lib')
from FreeCAD import Vector as V
import Part
x = math.sqrt(100 - 25)
a, b, c, d = V(-x,0,-5), V(x,0,-5), V(x,0,-12), V(-x,0,-12)
groove = Part.Arc(a, V(0,0,-10), b).toShape()
section = Part.Wire([groove, Part.makeLine(b,c), Part.makeLine(c,d), Part.makeLine(d,a)])
trough = Part.Face(section).extrude(V(0,6,0))
folder = Path(sys.argv[1])
trough.exportStep(str(folder / 'trough.step'))
trough.exportIges(str(folder / 'trough.igs'))
sphere = Part.Sphere()
sphere.Radius = 10
patch = sphere.toShape(.4, 1.2, -1.1, -.7)
patch.reverse()
patch.exportStep(str(folder / 'bowl.step'))
""", str(directory)], check=True, capture_output=True)
