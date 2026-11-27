"""Export native STEP faces and edges using the FreeCAD Python runtime."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from axiscam.step_reader import main

if __name__ == "__main__":
    main()
