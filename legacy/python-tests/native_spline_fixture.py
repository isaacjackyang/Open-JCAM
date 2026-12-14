"""Build native trimmed patches and troughs for geometry and workbench regressions."""

import shutil
import subprocess
from pathlib import Path

from axiscam.freecad_runtime import kernel_command, resolve_runtime

# The models below, built once with FreeCAD 1.1.3 by tests/make_cad_fixtures.py.
COMMITTED = Path(__file__).resolve().parents[1] / "acceptance/inputs/cad"
SETS = {
    "spline": ["trim.step", "trim.igs", "blocked.step"],
    "cavity": ["trough.step", "trough.igs", "bowl.step"],
    "axis_search": ["search-roof.step", "search-side-exit.step", "search-closed.step", "search-continuous.step",
                    "search-swivel.step", "search-baffled-exit.step", "search-undercut.step", "search-undercut.igs"],
    "caps": ["cap.step", "cap.igs", "seam.step", "inside.step"],
}


def committed(name, directory):
    """Copy a committed model set into directory; False when it is not in the checkout."""
    if not all((COMMITTED / f).is_file() for f in SETS[name]):
        return False
    for f in SETS[name]:
        shutil.copy(COMMITTED / f, Path(directory) / f)
    return True


def freecad_runtime():
    try:
        return resolve_runtime()
    except ValueError:
        return None


# Any FreeCAD the engine could use builds the regression models: a system install or conda's.
RUNTIME = freecad_runtime()
FREECAD = RUNTIME is not None


def linked_engine():
    """The built native engine when it links Open CASCADE, else None."""
    import sys
    engine = Path(__file__).resolve().parents[1] / "rust/target/release" / ("open-jcam.exe" if sys.platform == "win32" else "open-jcam")
    if engine.is_file() and subprocess.run([str(engine), "occt-version"], capture_output=True).returncode == 0:
        return engine
    return None


# The committed models need a reader: FreeCAD, or the engine's linked Open CASCADE.
MODELS = FREECAD or (linked_engine() is not None
                     and all((COMMITTED / f).is_file() for names in SETS.values() for f in names))


def run_freecad(source, *args, **options):
    """Run a FreeCAD script with the resolved runtime; its sys.argv[1:] are args."""
    python, lib = RUNTIME
    source = source.replace("sys.path.insert(0, '/usr/lib/freecad/lib')", f"sys.path.insert(0, {lib!r})")
    return subprocess.run(kernel_command(python, lib, source, *map(str, args)), check=True, capture_output=True, **options)


def generate_spline_cases(directory):
    if committed('spline', directory):
        return
    run_freecad("""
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
""", directory)


def generate_cavity_case(directory):
    if committed('cavity', directory):
        return
    run_freecad("""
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
""", directory)


def generate_axis_search_cases(directory):
    if committed('axis_search', directory):
        return
    run_freecad("""
import math
from pathlib import Path
import sys
sys.path.insert(0, '/usr/lib/freecad/lib')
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
""", directory)


def native_cad(import_file, prepare_native):
    """The engine's linked Open CASCADE in place of FreeCAD for reading models and sampling
    faces, when no FreeCAD runtime is installed; otherwise the given reference functions."""
    import json
    import os
    import sys

    engine = linked_engine()
    if FREECAD or engine is None:
        return import_file, prepare_native

    def run(args, payload=None):
        p = subprocess.run([str(engine), *args], input=payload, capture_output=True, text=True, env=os.environ.copy())
        if p.returncode:
            raise ValueError(p.stderr.strip())
        return json.loads(p.stdout)

    def read(path, reader=None, deflection_mm=0.05, mesh_out=None):
        command = "import-iges" if Path(path).suffix.lower() in (".igs", ".iges") else "import-step"
        return run([command, str(path), "--deflection-mm", str(deflection_mm)])

    def prepare(request, *, inline=None, python=None, lib=None):
        if inline is not None:
            request = request | {"exchange_base64": inline}
        return run(["prepare-native-face"], json.dumps(request))

    return read, prepare
