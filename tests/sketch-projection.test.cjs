'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const project = vm.runInThisContext('modelToSetup => {' +
  fs.readFileSync(require.resolve('../ui/sketch-projection.js'), 'utf8') +
  '\nreturn sketchProjection;}')((setup, p) => setup(p));
const identity = p => p;
function plate(id, x0, x1, z) {
  const p = (x, y) => [x, y, z(x, y)];
  const a = p(x0, 0), b = p(x1, 0), c = p(x1, 10), d = p(x0, 10);
  // Opposite windings to exercise both orientations.
  return {id, triangles_mm: [[a, b, c], [a, d, c]]};
}
const ends = strokes => strokes.map(s => [s[0], s.at(-1)]);

test('selected facets only, clipped at exact projected boundaries and continuous across edges', () => {
  const faces = [plate('slope', 0, 10, (x, y) => 2*x-y), plate('roof', 0, 10, () => 40)];
  const path = [[-5, 5], [15, 5]];
  assert.deepEqual(project({faces}, ['slope'], identity, path), [[[0, 5, -5], [5, 5, 5], [10, 5, 15]]]);
  assert.deepEqual(ends(project({faces}, ['roof', 'slope'], identity, path)), [[[0, 5, 40], [10, 5, 40]]]);
  assert.deepEqual(project({faces}, [], identity, path), []);
  assert.deepEqual(project({faces}, ['missing'], identity, path), []);
});

test('does not connect across a hole, vertical wall or step in height', () => {
  const faces = [
    plate('left', 0, 2, () => 1), plate('right', 4, 10, () => 1), plate('step', 6, 8, () => 2),
    {id: 'wall', triangles_mm: [[[2, 0, 1], [2, 10, 1], [2, 10, 8]]]},
  ];
  const strokes = project({faces}, faces.map(f => f.id), identity, [[0, 5], [10, 5]]);
  assert.deepEqual(ends(strokes), [
    [[0, 5, 1], [2, 5, 1]], [[4, 5, 1], [6, 5, 1]], [[6, 5, 2], [8, 5, 2]], [[8, 5, 1], [10, 5, 1]],
  ]);
});

test('upper surface changes inside a triangle, even when both ends see different surfaces', () => {
  const faces = [plate('rising', 0, 10, x => x), plate('falling', 0, 10, x => 10-x), plate('flat', 0, 10, () => 6)];
  const path = [[1, 0], [9, 0]];
  for (const order of [faces, [...faces].reverse()]) {
    const strokes = project({faces: order}, ['rising', 'falling', 'flat'], identity, path);
    assert.deepEqual(strokes, [[[1, 0, 9], [4, 0, 6], [6, 0, 6], [9, 0, 9]]]);
  }
});

test('uses the setup frame for projection and preserves the path across segment seams', () => {
  const faces = [plate('part', 0, 10, (x, y) => x+y)];
  const path = [[5, 1], [6, 2], [6, 2], [5, 3], [5, 1]];
  const result = project({faces}, ['part'], ([x, y, z]) => [10-y, x, z-20], path);
  assert.deepEqual(result, [[[5, 1, -14], [6, 2, -14], [5, 3, -12], [5, 1, -14]]]);
});

test('an unprojected excursion returning to the same boundary still starts a new stroke', () => {
  const faces = [plate('stock', 0, 10, () => 0)];
  const path = [[2, 5], [-2, 5], [2, 5]];
  assert.deepEqual(project({faces}, ['stock'], identity, path), [
    [[2, 5, 0], [0, 5, 0]], [[0, 5, 0], [2, 5, 0]],
  ]);
});

test('stops excessive preview work instead of returning a partial projection', () => {
  const faces = [{id: 'huge', triangles_mm: new Array(200000)}];
  assert.throws(() => project({faces}, ['huge'], identity, [[0, 0], [1, 1]]), /投影預覽/);
});
