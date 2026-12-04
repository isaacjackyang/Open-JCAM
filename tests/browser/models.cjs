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

module.exports = { circleEdge, lineEdge, rectFace, BINDINGS_CAD, unitCube };
