'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const sketch = vm.runInThisContext('(() => {' +
  fs.readFileSync(require.resolve('../ui/sketch-geometry.js'), 'utf8') +
  '\nreturn sketchGeometry;})()');
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

test('setup geometry preserves exact picks, direction and implicit closure', () => {
  const picks = [[5, 4], [-2, -1]];
  assert.deepEqual(sketch('line', picks), {points: picks, closed: false});
  assert.deepEqual(sketch('rectangle', picks), {
    points: [[5, 4], [-2, 4], [-2, -1], [5, -1]], closed: true,
  });
  const nodes = [...picks, [1, 4], picks[0]];
  const result = sketch('polyline', nodes, true);
  assert.deepEqual(result, {points: nodes.slice(0, 3), closed: true});
  result.points[0][0] = 12;
  assert.deepEqual(nodes, [[5, 4], [-2, -1], [1, 4], [5, 4]]);
});

function checkCircular(result, center, radius, angle) {
  const pts = result.closed ? [...result.points, result.points[0]] : result.points;
  let swept = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    assert.ok(Math.abs(dist(center, b) - radius) < 1e-9);
    const mid = [(a[0]+b[0])/2, (a[1]+b[1])/2];
    assert.ok(radius - dist(mid, center) <= 0.02 + 1e-10);
    const delta = Math.atan2(b[1]-center[1], b[0]-center[0]) - Math.atan2(a[1]-center[1], a[0]-center[0]);
    const step = Math.atan2(Math.sin(delta), Math.cos(delta));
    assert.equal(Math.sign(step), Math.sign(angle));
    swept += step;
  }
  assert.ok(Math.abs(swept - angle) < 1e-9);
}

test('circle starts exactly at the radius pick, full revolution within 0.02 mm', () => {
  const center = [-7, 5], start = [-127, 165], circle = sketch('circle', [center, start]);
  assert.equal(circle.closed, true);
  assert.deepEqual(circle.points[0], start);
  assert.notDeepEqual(circle.points.at(-1), start);
  checkCircular(circle, center, 200, 2 * Math.PI);
});

test('three-point arcs pass through the middle pick in either direction, even on major arcs', () => {
  const center = [23, 18], radius = 40;
  const polar = angle => [center[0] + radius * Math.cos(angle), center[1] + radius * Math.sin(angle)];
  for (const angle of [0.3, -0.3, 4.5, -4.5, 6.25, -6.25]) {
    const nodes = [polar(2.8), polar(2.8 + angle * 0.15), polar(2.8 + angle)];
    const arc = sketch('arc', nodes);
    assert.equal(arc.closed, false);
    assert.deepEqual(arc.points[0], nodes[0]);
    assert.deepEqual(arc.points.at(-1), nodes[2]);
    assert.ok(arc.points.some(p => dist(p, nodes[1]) === 0));
    checkCircular(arc, center, radius, angle);
    assert.deepEqual(sketch('arc', nodes, true), {...arc, closed: true});
  }
});

test('splines interpolate unevenly spaced nodes, including the seam of a closed curve', () => {
  const nodes = [[0, 0], [40, 10], [40, 10.1], [60, -8], [100, 10]];
  for (const closed of [false, true]) {
    const curve = sketch('spline', nodes, closed);
    assert.equal(curve.closed, closed);
    const indices = nodes.map(p => curve.points.findIndex(q => !dist(p, q)));
    assert.equal(indices[0], 0);
    assert.ok(indices.every((i, k) => k === 0 || i > indices[k - 1]));
    assert.ok(curve.points.length > nodes.length);
    assert.notDeepEqual(curve.points.at(-1), nodes[0]);
    if (closed) {
      assert.deepEqual(sketch('spline', [...nodes, nodes[0]], true), curve);
      assert.ok(dist(curve.points.at(-1), nodes[0]) < dist(nodes.at(-1), nodes[0]) / 2);
    } else assert.deepEqual(curve.points.at(-1), nodes.at(-1));
  }
});

test('freehand simplification retains sharp corners, reversals and endpoints', () => {
  const raw = Array.from({length: 1001}, (_, i) => [i * 0.01, i % 2 ? 0.01 : 0]);
  assert.deepEqual(sketch('freehand', [...raw, [10, 0], [5, 0], [5, 1]]).points,
    [[0, 0], [10, 0], [5, 0], [5, 1]]);
  assert.deepEqual(sketch('freehand', [...raw, [10, 10], [0, 0]], true),
    {points: [[0, 0], [10, 0], [10, 10]], closed: true});
});

test('degenerate geometry and invalid XY input fail before planning', () => {
  for (const p of [[1], [2, 3, 4], ['1', 1], [NaN, 1], [1, Infinity], [10001, 0], null])
    assert.throws(() => sketch('line', [[0, 0], p]), /10000/);
  for (const name of ['circle', 'rectangle', 'arc', 'spline', 'line', 'polyline', 'freehand']) {
    assert.throws(() => sketch(name, [[1, 1]]));
    assert.throws(() => sketch(name, [[1, 1], [1, 1]], true));
  }
  assert.throws(() => sketch('rectangle', [[0, 0], [3, 0]]));
  assert.throws(() => sketch('circle', [[9999, 0], [9996, 0]]));
  assert.throws(() => sketch('arc', [[5, 5], [6, 6], [7, 7]]), /直線/);
  assert.throws(() => sketch('polyline', [[1, 0], [5, 0], [8, 0]], true), /直線/);
});

test('the 512-point budget includes closure and never coarsens an overlong curve', () => {
  const jagged = Array.from({length: 512}, (_, i) => [i, i % 2]);
  assert.equal(sketch('polyline', jagged).points.length, 512);
  assert.equal(sketch('polyline', jagged.slice(1), true).points.length, 511);
  assert.throws(() => sketch('polyline', jagged, true), /512/);
  assert.throws(() => sketch('circle', [[0, 0], [2000, 0]]), /512/);
  assert.throws(() => sketch('spline', jagged), /512/);
  assert.throws(() => sketch('freehand', jagged, true), /512/);
});
