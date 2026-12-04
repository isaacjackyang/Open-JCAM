// Small CAD and scene models shared by the browser tests.
'use strict';

function circleEdge(id, x, y, r, z = 0) {
  const points = Array.from({ length: 17 }, (_, i) => [x + r * Math.cos(i * Math.PI / 8), y + r * Math.sin(i * Math.PI / 8), z]);
  return { id, curve: 'Part::GeomCircle', points_mm: points, circle: { center_mm: [x, y, z], axis: [0, 0, 1], radius_mm: r } };
}

const lineEdge = (id, a, b) => ({ id, curve: 'Part::GeomLine', points_mm: [a, b] });

function rectFace(id, x0, y0, x1, y1, z) {
  const [a, b, c, d] = [[x0, y0, z], [x1, y0, z], [x1, y1, z], [x0, y1, z]];
  return { id, surface: 'Part::GeomPlane', edges: [], triangles_mm: [[a, b, c], [a, c, d]] };
}

// An L-shaped outline at the stock top, holes of two sizes and a step face 2 mm down.
const L_SHAPE = [[0, 0, 0], [40, 0, 0], [40, 15, 0], [15, 15, 0], [15, 30, 0], [0, 30, 0]];
const BINDINGS_CAD = {
  kind: 'step_topology', source: 'bindings.step', sha256: 'bindings', deflection_mm: 0.05,
  faces: [rectFace('Step', 10, 5, 50, 35, -2), rectFace('Top', 0, 0, 60, 40, 0),
    { id: 'Slope', surface: 'Part::GeomPlane', edges: [], triangles_mm: [[[0, 0, -1], [10, 0, -2], [10, 10, -2]]] }],
  edges: [circleEdge('H1', 10, 10, 3), circleEdge('H2', 30, 10, 3), circleEdge('H3', 50, 10, 4), circleEdge('Deep', 20, 20, 3, -5),
    ...L_SHAPE.map((p, i) => lineEdge(`L${i + 1}`, p, L_SHAPE[(i + 1) % 6]))],
};

/** The twelve triangles of a unit cube. */
function unitCube() {
  const v = Array.from({ length: 8 }, (_, i) => [i & 1, (i >> 1) & 1, (i >> 2) & 1]);
  return [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4], [2, 6, 3], [3, 6, 7], [0, 4, 2], [4, 6, 2], [1, 3, 5], [3, 7, 5]]
    .map((t) => t.map((n) => v[n]));
}

// Synthetic STEP topology for hole and pocket recognition: a 60 x 40 x 10 mm plate, top at Z0,
// with a closed pocket 5 mm deep around a square boss rising to Z-2, an open step 3 mm deep
// along +X, two 6 mm through holes, a blind 4 mm hole 6 mm deep, a 6/10 mm counterbore 4 mm
// deep and through, and a 4 mm pin on the step. Flat faces are tessellated on a 0.5 mm grid
// so circular openings keep material right at their radius.
const CELL = 0.5;

function gridFace(id, x0, y0, x1, y1, z, keep) {
  const tris = [];
  const nx = Math.round((x1 - x0) / CELL);
  const ny = Math.round((y1 - y0) / CELL);
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      const a = x0 + i * CELL;
      const b = y0 + j * CELL;
      if (keep(a + CELL / 2, b + CELL / 2)) {
        const [p, q, r, s] = [[a, b, z], [a + CELL, b, z], [a + CELL, b + CELL, z], [a, b + CELL, z]];
        tris.push([p, q, r], [p, r, s]);
      }
    }
  }
  return { id, surface: 'Part::GeomPlane', edges: [], triangles_mm: tris };
}

function circle(id, x, y, r, z) {
  const points = Array.from({ length: 33 }, (_, k) => [x + r * Math.cos(k * Math.PI / 16), y + r * Math.sin(k * Math.PI / 16), z]);
  return { id, curve: 'Part::GeomCircle', points_mm: points, circle: { center_mm: [x, y, z], axis: [0, 0, 1], radius_mm: r } };
}

const outside = (x, y, holes) => holes.every(([cx, cy, r]) => Math.hypot(x - cx, y - cy) > r);

function featureModel() {
  const THROUGH = [[5, 5, 3], [5, 35, 3]];
  const [bx, by, br, bd] = [38, 20, 2, 6];
  const [cx, cy, cr, cR, cd] = [38, 34, 3, 5, 4];
  const topHoles = [...THROUGH, [bx, by, br], [cx, cy, cR]];
  const through = [...THROUGH, [cx, cy, cr]];
  const blindBottom = [];
  for (let k = 0; k < 32; k++) {
    blindBottom.push([[bx, by, -bd], ...[k, k + 1].map((m) => [bx + br * Math.cos(m * Math.PI / 16), by + br * Math.sin(m * Math.PI / 16), -bd])]);
  }
  const faces = [
    gridFace('Top', 0, 0, 45, 40, 0, (x, y) => !(10 < x && x < 30 && 10 < y && y < 30) && outside(x, y, topHoles)),
    gridFace('Bottom', 0, 0, 60, 40, -10, (x, y) => outside(x, y, through)),
    gridFace('PocketFloor', 10, 10, 30, 30, -5, (x, y) => !(18 < x && x < 22 && 18 < y && y < 22)),
    rectFace('BossTop', 18, 18, 22, 22, -2),
    gridFace('StepFloor', 45, 0, 60, 40, -3, (x, y) => Math.hypot(x - 54, y - 22) > 2),
    { id: 'BlindBottom', surface: 'Part::GeomPlane', edges: ['B2'], triangles_mm: blindBottom },
    gridFace('CounterboreStep', cx - cR, cy - cR, cx + cR, cy + cR, -cd, (x, y) => { const d = Math.hypot(x - cx, y - cy); return cr < d && d <= cR; }),
    // A vertical wall: it covers no XY area and must not hide anything.
    { id: 'Wall', surface: 'Part::GeomPlane', edges: [],
      triangles_mm: [[[10, 10, 0], [30, 10, 0], [30, 10, -5]], [[10, 10, 0], [30, 10, -5], [10, 10, -5]]] },
  ];
  const edges = [];
  THROUGH.forEach(([x, y, r], i) => edges.push(circle(`H${i + 1}`, x, y, r, 0), circle(`H${i + 1}b`, x, y, r, -10)));
  edges.push(circle('B1', bx, by, br, 0), circle('B2', bx, by, br, -bd));
  edges.push(circle('C1', cx, cy, cR, 0), circle('C2', cx, cy, cR, -cd), circle('C3', cx, cy, cr, -cd), circle('C4', cx, cy, cr, -10));
  // A round pin standing on the step: its circles are not a hole, and it is an island of the step.
  faces.push(gridFace('PinTop', 52, 20, 56, 24, -1, (x, y) => Math.hypot(x - 54, y - 22) <= 2));
  edges.push(circle('Pin1', 54, 22, 2, -1), circle('Pin2', 54, 22, 2, -3));
  return { kind: 'step_topology', source: 'features.step', sha256: 'features', deflection_mm: 0.05, faces, edges };
}

module.exports = { circleEdge, lineEdge, rectFace, BINDINGS_CAD, unitCube, gridFace, circle, featureModel };
