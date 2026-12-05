"""Write a large closed binary STL for native mesh benchmarks.

The solid is a 200 x 150 mm block whose top is a wavy terrain tessellated on an N x N grid,
so the file holds about 2 N^2 facets (N = 3163 gives 20 million facets, about 1 GB).
"""

import argparse
import numpy as np


def terrain(x, y):
    return 20 + 3 * np.sin(x / 9) * np.cos(y / 13) + 1.5 * np.sin((x + y) / 4) + np.where(np.hypot(x - 100, y - 75) < 30, -6, 0)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("out")
    ap.add_argument("--grid", type=int, default=3163)
    a = ap.parse_args()
    n, w, h = a.grid, 200.0, 150.0
    xs, ys = np.linspace(0, w, n + 1), np.linspace(0, h, n + 1)
    record = np.dtype([("normal", "<f4", 3), ("v", "<f4", (3, 3)), ("attr", "<u2")])
    side_count = 4 * 2 * n
    total = 2 * n * n + side_count + 2
    with open(a.out, "wb") as f:
        f.write(b"Open-JCAM benchmark terrain".ljust(80, b"\0"))
        f.write(np.uint32(total).tobytes())
        for j in range(n):
            y0, y1 = ys[j], ys[j + 1]
            z0, z1 = terrain(xs, y0), terrain(xs, y1)
            rec = np.zeros(2 * n, record)
            p00 = np.stack([xs[:-1], np.full(n, y0), z0[:-1]], 1)
            p10 = np.stack([xs[1:], np.full(n, y0), z0[1:]], 1)
            p01 = np.stack([xs[:-1], np.full(n, y1), z1[:-1]], 1)
            p11 = np.stack([xs[1:], np.full(n, y1), z1[1:]], 1)
            rec["v"][0::2] = np.stack([p00, p10, p11], 1)
            rec["v"][1::2] = np.stack([p00, p11, p01], 1)
            f.write(rec.tobytes())
        # Walls: each side is a strip from the terrain edge down to Z0.
        rec = np.zeros(side_count + 2, record)
        k = 0
        for edge in range(4):
            if edge == 0:
                pts = np.stack([xs, np.zeros(n + 1), terrain(xs, 0.0)], 1)
            elif edge == 1:
                pts = np.stack([np.full(n + 1, w), ys, terrain(w, ys)], 1)
            elif edge == 2:
                pts = np.stack([xs[::-1], np.full(n + 1, h), terrain(xs[::-1], h)], 1)
            else:
                pts = np.stack([np.zeros(n + 1), ys[::-1], terrain(0.0, ys[::-1])], 1)
            low = pts.copy()
            low[:, 2] = 0
            for i in range(n):
                rec["v"][k] = [low[i], low[i + 1], pts[i + 1]]
                rec["v"][k + 1] = [low[i], pts[i + 1], pts[i]]
                k += 2
        rec["v"][k] = [[0, 0, 0], [w, h, 0], [w, 0, 0]]
        rec["v"][k + 1] = [[0, 0, 0], [0, h, 0], [w, h, 0]]
        f.write(rec.tobytes())


if __name__ == "__main__":
    main()
