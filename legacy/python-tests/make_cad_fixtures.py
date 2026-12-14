"""Build the CAD fixtures of acceptance/inputs/cad with FreeCAD, once.

The models were made with FreeCAD 1.1.3 (conda-forge) by the scripts below, taken from the
former Python regression tests, and are committed so the acceptance cases need no FreeCAD:

    python tests/make_cad_fixtures.py acceptance/inputs/cad
"""

import subprocess
import sys
from pathlib import Path

PRELUDE = (
    "import os, sys\nfrom pathlib import Path\n"
    "sys.path.insert(0, os.environ.get('FREECAD_LIB', str(Path(sys.prefix) / 'lib')))\n"
)

SCRIPTS = {
    'spline': """
import sys
from pathlib import Path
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
""",
    'cavity': """
import math
from pathlib import Path
import sys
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
""",
    'axis_search': """
import math
from pathlib import Path
import sys
from FreeCAD import Vector as V
import Part

def extrude_arc(start, mid, end, right, left):
    edges = [Part.Arc(start,mid,end).toShape(), Part.makeLine(end,right),
             Part.makeLine(right,left), Part.makeLine(left,start)]
    return Part.Face(Part.Wire(edges)).extrude(V(0,6,0))

folder = Path(sys.argv[1])
x, z = 10*math.sin(math.radians(20)), -10*math.cos(math.radians(20))
groove = extrude_arc(V(-x,0,z), V(0,0,-10), V(x,0,z), V(x,0,-12), V(-x,0,-12))
roof = Part.makeBox(8,12,.8,V(-4,-3,-4.5))
Part.Compound([groove,roof]).exportStep(str(folder / 'search-roof.step'))
canopy = Part.makeBox(16,17,.8,V(-8,-5,-4.5))
Part.Compound([groove,canopy]).exportStep(str(folder / 'search-side-exit.step'))
short_groove = groove.common(Part.makeBox(20,1,20,V(-10,0,-14)))
roof = Part.makeBox(26,31,.8,V(-13,-16,-4.5))
walls = [Part.makeBox(1,31,8.3,V(x,-16,-12)) for x in (-13,12)]
walls.append(Part.makeBox(24,1,8.3,V(-12,14,-12)))
walls.extend([Part.makeBox(18,1,8.3,V(-12,-3,-12)),Part.makeBox(18,1,8.3,V(-6,-9,-12))])
Part.Compound([short_groove,roof,*walls]).exportStep(str(folder / 'search-baffled-exit.step'))
ceiling = Part.makeBox(150,150,.8,V(-75,-75,-4.5))
Part.Compound([groove,ceiling]).exportStep(str(folder / 'search-closed.step'))
start, mid, end = [V(10*math.cos(math.radians(d)),0,10*math.sin(math.radians(d))) for d in (-40,-25,-10)]
under = extrude_arc(start, mid, end, V(0,0,end.z), V(0,0,start.z))
under.exportStep(str(folder / 'search-undercut.step'))
under.exportIges(str(folder / 'search-undercut.igs'))
start, mid, end = [V(10*math.cos(math.radians(d)),0,10*math.sin(math.radians(d))) for d in (-3,-1.25,.5)]
side = extrude_arc(start, mid, end, V(0,0,end.z), V(0,0,start.z))
side = side.common(Part.makeBox(25,1,20,V(-1,0,-14)))
slot = [Part.makeBox(40.5,40,.8,V(-30,-20,10)),Part.makeBox(17.7,40,.8,V(12.3,-20,10))]
wall = Part.makeBox(39.9,40,13,V(-30,-20,-13))
Part.Compound([side,*slot,wall]).exportStep(str(folder / 'search-swivel.step'))
x = 50*math.sin(math.radians(21))
z = 40-50*math.cos(math.radians(21))
start, mid, end = V(-x,0,z), V(0,0,-10), V(x,0,z)
# Each outside end is sheltered; the center stays open while the holder tilts.
bottom = extrude_arc(start, mid, end, V(x,0,-13), V(-x,0,-13)).common(Part.makeBox(45,1,24,V(-22,0,-14)))
covers = [Part.makeBox(10.3,42,.7,V(x,-20,-3.6)) for x in (-18.3,8)]
Part.Compound([bottom,*covers]).exportStep(str(folder / 'search-continuous.step'))
""",
    'rebind': """
import FreeCAD as FC
import Part
root=Path(sys.argv[1])
base=Part.makeBox(12,8,4,FC.Vector(0,0,-4))
added=Part.makeBox(3,2,4,FC.Vector(20,0,-4))
bored=base.cut(Part.makeCylinder(.8,4,FC.Vector(6,4,-4)))
base.exportStep(str(root/'base.step'))
Part.Compound([added,base]).exportStep(str(root/'renumbered.step'))
Part.Compound([added,bored]).exportStep(str(root/'bored.step'))
Part.Compound([base,base.copy()]).exportStep(str(root/'duplicate.step'))
""",
    'caps': """
import FreeCAD, Part
sphere = Part.Sphere()
sphere.Radius = 12
face = sphere.toShape(.4, 1.2, .55, 1)
face.exportStep(sys.argv[1] + '/cap.step')
face.exportIges(sys.argv[1] + '/cap.igs')
sphere.toShape(0, 2 * 3.141592653589793, .55, 1).exportStep(sys.argv[1] + '/seam.step')
face.reverse()
face.exportStep(sys.argv[1] + '/inside.step')
""",
    'clamp': """
import FreeCAD
import Part
FreeCAD.newDocument("FixtureAssembly")
v=FreeCAD.Vector
plate=Part.makeBox(36,10,4,v(0,-5,-4))
clamp=Part.makeBox(2,2,12,v(17,-1,0))
Part.Compound([plate,clamp]).exportStep(sys.argv[1] + '/plate-and-clamp.step')
""",
}


def main():
    folder = Path(sys.argv[1]).resolve()
    folder.mkdir(parents=True, exist_ok=True)
    for name, body in SCRIPTS.items():
        print(name, flush=True)
        subprocess.run([sys.executable, "-c", PRELUDE + body, str(folder)], check=True)


if __name__ == "__main__":
    main()
