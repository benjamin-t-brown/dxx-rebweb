'use strict';

const assert = require('node:assert/strict');
const {Camera, vec, add, sub, dot, scale, length, unit, rotate} = require('./editor_camera.js');
const {face, pick, selectionIndices, transformGizmo, pickGizmo, gizmoDelta, gizmoEdit} = require('./editor_pick.js');
const {createStarterMine} = require('./map_model.js');

const close = (a, b) => assert.ok(length(sub(a, b)) < 1e-7, JSON.stringify({a, b}));
const camera = new Camera();
const axes = {'+X': vec(1), '-X': vec(-1), '+Y': vec(0, 1), '-Y': vec(0, -1),
 '+Z': vec(0, 0, 1), '-Z': vec(0, 0, -1)};
for (const [label, direction] of Object.entries(axes)) {
 camera.snapAxis(label);
 close(camera.forward, scale(direction, -1));
 close(camera.eye, add(camera.pivot, scale(direction, camera.distance)));
 close(camera.ray(400, 225, 800, 450).direction, camera.forward);
 assert.equal(camera.gizmo().at(-1).label, label);
 assert.equal(dot(camera.right, camera.up), 0);
}

const mine = createStarterMine('d2');
const selection = {mode: 'cube', segment: 0, side: 2};
const sculptCamera = new Camera();
const aimedAt = point => ({origin: sculptCamera.eye, direction: unit(sub(point, sculptCamera.eye))});
for (const mode of ['move', 'scale']) {
 const gizmo = transformGizmo(mine, selection, mode, sculptCamera, 450);
 close(gizmo.center, vec());
 for (const {key, axis, points} of gizmo.handles) {
  const tip = points.at(-1);
  const start = aimedAt(tip);
  const handle = pickGizmo(start, gizmo);
  assert.equal(handle?.key, key);
  const end = aimedAt(add(tip, scale(axis, gizmo.size * .5)));
  const delta = gizmoDelta(gizmo, handle, start, end);
  assert.deepEqual(Object.keys(delta), [key]);
  assert.ok(Math.abs(delta[key] - (mode === 'move' ? gizmo.size * .5 : 1.5)) < 1e-8);
 }
 assert.equal(pickGizmo(aimedAt(vec(60, 60, 0)), gizmo), null);
}
sculptCamera.snapAxis('+Z');
const ring = transformGizmo(mine, selection, 'rotate', sculptCamera, 450);
const startRing = aimedAt(scale(vec(Math.SQRT1_2, Math.SQRT1_2), ring.size));
const endRing = aimedAt(scale(vec(-Math.SQRT1_2, Math.SQRT1_2), ring.size));
const ringHandle = pickGizmo(startRing, ring);
assert.equal(ringHandle.key, 'z');
assert.ok(Math.abs(gizmoDelta(ring, ringHandle, startRing, endRing).z - 90) < 1e-8);
const vertex = transformGizmo(mine, {mode: 'vertex', segment: 0, vertex: 7}, 'move', sculptCamera, 450);
close(vertex.center, mine.vertices[7]);

const edgeSelection = {mode: 'edge', segment: 0, side: 4, edge: [4, 5]};
const edgeGizmo = transformGizmo(mine, edgeSelection, 'move', sculptCamera, 450);
const edgeTip = edgeGizmo.handles[0].points.at(-1);
const edgeStart = aimedAt(edgeTip);
const edgeDrag = {gizmo: edgeGizmo, handle: pickGizmo(edgeStart, edgeGizmo), startRay: edgeStart, snap: 10};
assert.equal(edgeDrag.handle.key, 'x');
const edgeEnd = aimedAt(add(edgeTip, vec(11)));
for (const [travel, angle] of [[11, 30], [-11, -30], [0, 0]]) {
 const {delta, snap, exactMove, readout} = gizmoEdit(mine, edgeSelection, edgeDrag,
  aimedAt(add(edgeTip, vec(travel))), true);
 assert.equal(readout, angle + '°');
 assert.equal(snap, 0);
 const preview = mine.transformedVertices('move', 'edge', edgeSelection, delta, snap, exactMove);
 const point = preview.get(4) ?? mine.vertices[4];
 assert.ok(Math.abs(Math.atan2(point.x - mine.vertices[0].x, 20) * 180 / Math.PI - angle) < 1e-10);
}
const unsnapped = gizmoEdit(mine, edgeSelection, edgeDrag, edgeEnd);
assert.equal(unsnapped.readout, undefined);
assert.equal(mine.transformedVertices('move', 'edge', edgeSelection, unsnapped.delta, unsnapped.snap).get(4).x, 20);

for (const target of [selection, {...selection, mode: 'side'}, edgeSelection,
 {mode: 'vertex', segment: 0, vertex: 7}, {mode: 'object', segment: 0, object: 0}]) {
 for (const mode of ['move', 'rotate', 'scale']) {
  if ((target.mode === 'object' && mode === 'scale') || (target.mode === 'edge' && mode === 'move'))
   continue;
  const gizmo = transformGizmo(mine, target, mode, sculptCamera, 450);
  const handle = gizmo.handles.find(({key}) => key === (mode === 'rotate' ? 'z' : 'x'));
  const tip = mode === 'rotate' ? handle.points[8] : handle.points[1];
  const startRay = aimedAt(tip);
  const drag = {gizmo, handle: {...handle, point: tip}, startRay, snap: 0};
  const cases = mode === 'move' ? [[11, 20, '+20'], [-33, -40, '-40'], [-3, 0, '0']]
   : mode === 'rotate' ? [[39, 45, '45°'], [-16, -15, '-15°'], [0, 0, '0°']]
    : [[1.19, 1.25, '1.25×'], [.57, .5, '0.50×'], [.97, 1, '1.00×'], [-.2, .25, '0.25×']];
  for (const [raw, snapped, readout] of cases) {
   const point = mode === 'rotate' ? add(gizmo.center,
    rotate(sub(tip, gizmo.center), handle.axis, raw * Math.PI / 180))
    : add(tip, scale(handle.axis, mode === 'move' ? raw : (raw - 1) * gizmo.size));
   const endRay = aimedAt(point);
   const smooth = gizmoEdit(mine, target, drag, endRay);
   assert.ok(Math.abs(smooth.delta[handle.key] - raw) < 1e-8);
   assert.equal(smooth.readout, undefined);
   assert.deepEqual(gizmoEdit(mine, target, {...drag, snap: 5}, endRay, true),
    {delta: {[handle.key]: snapped}, snap: 0, readout});
  }
 }
}

const start = camera.eye;
camera.toggle();
camera.fly(new Set(['KeyW']), .25);
close(camera.eye, add(start, scale(camera.forward, 22)));
const moved = camera.eye;
const right = camera.right;
camera.fly(new Set(['KeyD', 'Space']), .25);
close(camera.eye, add(moved, scale(add(right, camera.up), 22 / Math.SQRT2)));
for (const [key, sign] of [['Space', 1], ['ControlLeft', 1], ['ControlRight', 1], ['AltLeft', -1], ['AltRight', -1]]) {
 const eye = camera.eye;
 camera.fly(new Set([key]), .25);
 close(camera.eye, add(eye, scale(camera.up, 22 * sign)));
}
const orbit = new Camera();
orbit.snapAxis('-Z');
const orbitStart = {eye: orbit.eye, pivot: orbit.pivot, forward: orbit.forward, distance: orbit.distance};
const orbitSpeed = 64;
assert.equal(orbit.moveOrbit(new Set(), .25), false);
assert.equal(orbit.moveOrbit(new Set(['KeyW']), 0), false);
assert.equal(orbit.moveOrbit(new Set(['KeyW']), .5), true);
close(orbit.pivot, add(orbitStart.pivot, vec(0, 0, orbitSpeed * .5)));
close(orbit.eye, add(orbitStart.eye, vec(0, 0, orbitSpeed * .5)));
close(orbit.forward, orbitStart.forward);
assert.equal(orbit.pivot.y, 0);
orbit.snapAxis('-Z');
const diagonalStart = orbit.pivot;
orbit.moveOrbit(new Set(['KeyD', 'KeyW']), .25);
assert.ok(Math.abs(length(sub(orbit.pivot, diagonalStart)) - orbitSpeed * .25) < 1e-7);
close(orbit.pivot, vec(diagonalStart.x + orbitSpeed * .25 / Math.SQRT2, 0,
 diagonalStart.z + orbitSpeed * .25 / Math.SQRT2));
assert.equal(orbit.pivot.y, 0);
orbit.snapAxis('-Z');
const reverseStart = orbit.pivot;
orbit.moveOrbit(new Set(['KeyS', 'KeyA']), .5);
close(orbit.pivot, vec(reverseStart.x - orbitSpeed * .5 / Math.SQRT2, 0,
 reverseStart.z - orbitSpeed * .5 / Math.SQRT2));
const straightDown = new Camera();
straightDown.setBasis(vec(0, -1, 0), vec(0, 0, 1));
straightDown.moveOrbit(new Set(['KeyW']), .25);
assert.ok(Math.abs(straightDown.pivot.z - orbitSpeed * .25) < 1e-7);
const zoomed = new Camera();
zoomed.snapAxis('-Z');
zoomed.zoom(-2000);
const zoomedStart = zoomed.pivot;
zoomed.moveOrbit(new Set(['KeyW']), .5);
close(zoomed.pivot, add(zoomedStart, vec(0, 0, orbitSpeed * .5)));
const boosted = new Camera();
boosted.snapAxis('-Z');
const boostedStart = boosted.pivot;
boosted.moveOrbit(new Set(['KeyW']), .5, true);
close(boosted.pivot, add(boostedStart, vec(0, 0, orbitSpeed * 1.5)));
orbit.snapAxis('-Z');
const verticalStart = orbit.pivot;
assert.equal(orbit.moveOrbit(new Set(['KeyZ']), .25), true);
close(orbit.pivot, add(verticalStart, vec(0, orbitSpeed * .25, 0)));
orbit.moveOrbit(new Set(['KeyX']), .5, true);
close(orbit.pivot, add(verticalStart, vec(0, orbitSpeed * .25 - orbitSpeed * 1.5, 0)));
orbit.moveOrbit(new Set(['KeyZ', 'KeyX']), .25);
close(orbit.pivot, add(verticalStart, vec(0, orbitSpeed * .25 - orbitSpeed * 1.5, 0)));

const forward = camera.forward;
camera.fly(new Set(['KeyQ']), .25);
close(camera.forward, forward);
assert.ok(length(sub(camera.right, right)) > .2);
camera.fly(new Set(['ArrowRight', 'ArrowUp']), .25);
assert.ok(length(sub(camera.forward, forward)) > .2);
const {eye, forward: direction} = camera;
camera.toggle();
close(camera.eye, eye);
close(camera.pivot, add(eye, scale(direction, camera.distance)));
camera.pan(15, 20, 450);
assert.ok(length(sub(camera.eye, eye)) > 1);
const distance = camera.distance;
camera.zoom(-100);
assert.ok(camera.distance < distance);
camera.frame([vec(-10), vec(10)]);
close(camera.pivot, vec());
camera.look(40, -50);
assert.ok(Math.abs(dot(camera.forward, camera.right)) < 1e-7);

for (const [direction, reference] of [[vec(0, 0, 1), vec(0, 1)], [vec(0, 1), vec(0, 0, 1)],
 [vec(0, -1), vec(0, 0, 1)]]) {
 const ship = new Camera();
 ship.toggle();
 const rolledUp = degrees => rotate(reference, direction, degrees * Math.PI / 180);
 for (const [initial, sign, expected] of [[4, 1, 15], [4, -1, 0], [-4, -1, -15],
  [14.9999, 1, 30], [15.0001, -1, 0], [179, 1, 180], [-180, -1, -195]]) {
  ship.setBasis(direction, rolledUp(initial));
  ship.snapRoll(sign, 15);
  ship.fly(new Set(['KeyQ']), .25, true);
  close(ship.forward, direction);
  close(ship.up, rolledUp(expected));
 }
}

// The ray corresponding to a pixel must project back into that same pixel.
const ray = camera.ray(120, 400, 800, 450);
const pos = add(ray.origin, scale(ray.direction, 20));
const matrix = camera.matrix(800 / 450);
const clip = index => matrix[index] * pos.x + matrix[4 + index] * pos.y + matrix[8 + index] * pos.z + matrix[12 + index];
assert.ok(Math.abs((clip(0) / clip(3) + 1) * 400 - 120) < .01);
assert.ok(Math.abs((1 - clip(1) / clip(3)) * 225 - 400) < .01);
assert.ok(Math.abs(clip(2) / clip(3)) < 1);

for (const game of ['d1', 'd2']) {
 const mine = createStarterMine(game);
 const ray = {origin: vec(0, 0, -50), direction: vec(0, 0, 1)};
 assert.deepEqual(pick(mine, ray, 'cube'), {mode: 'cube', segment: 0, side: 5});
 assert.deepEqual(pick(mine, ray, 'side'), {mode: 'side', segment: 0, side: 5});
 const corner = {...ray, origin: vec(9, 9, -50)};
 assert.equal(pick(mine, corner, 'vertex').vertex, 0);
 const edge = pick(mine, {...ray, origin: vec(9, 0, -50)}, 'edge');
 assert.deepEqual(new Set(selectionIndices(mine, edge)), new Set([0, 1]));
 assert.equal(pick(mine, {...ray, origin: vec(24, 0, -50)}, 'cube'), null);
 assert.equal(pick(mine, ray, 'object'), null);
 assert.equal(pick(mine, ray, 'object', true).object, 0);
 const selectedObject = pick(mine, ray, 'object', true);
 for (const transform of ['move', 'rotate'])
  close(transformGizmo(mine, selectedObject, transform, sculptCamera, 450).center, mine.objects[0].pos);
 assert.equal(transformGizmo(mine, selectedObject, 'scale', sculptCamera, 450), null);
 assert.equal(pick(mine, {...ray, origin: vec(0, 0, -8)}, 'object').object, 0);
 close(face(mine, 0, 5).normal, vec(0, 0, -1));

 const other = mine.extrudeSide(0, 4, 20);
 assert.equal(face(mine, 0, 4).solid, false);
 const inside = {...ray, origin: vec()};
 assert.equal(pick(mine, inside, 'side').segment, other);
 assert.equal(pick(mine, inside, 'side', true).segment, 0);
 mine.disconnectSide(0, 4);
 assert.equal(pick(mine, inside, 'side').segment, 0);
 assert.equal(pick(mine, {origin: vec(0, 0, 20), direction: vec(0, 0, -1)}, 'side').segment, other);
}
// Descent space is left-handed: looking down +Z with Y up, screen-right is +X (a right-handed basis mirrors the mine).
{
 const view = new Camera();
 view.setBasis(vec(0, 0, 1), vec(0, 1));
 close(view.right, vec(1));
 close(view.up, vec(0, 1));
 const ray = view.ray(900, 300, 1000, 600);
 assert.ok(ray.direction.x > 0 && ray.direction.z > 0);
 // A camera saved with the old right-handed basis is rebuilt rather than rejected, and shows the same view direction.
 const saved = view.sessionState();
 const restored = Camera.fromSession({...saved, right: vec(-1)});
 close(restored.right, vec(1));
 close(restored.forward, view.forward);
}
console.log('Editor camera and picking checks passed (D1 and D2).');
