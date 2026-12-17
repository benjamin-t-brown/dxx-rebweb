/* Shared surface geometry and pure ray picking. */
(function (root) {
 'use strict';

 const node = typeof module !== 'undefined' && module.exports;
 const {add, sub, scale, dot, cross, length, unit, mean, vec} = node ? require('./editor_camera.js') : root.RebwebCamera;
 const {SIDE_VERTS, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE, selectionIndices} =
  node ? require('./map_model.js') : root.RebwebMapModel;
 const AXES = {x: vec(1), y: vec(0, 1), z: vec(0, 0, 1)};

 function face(mine, segment, side) {
  const cube = mine.segments[segment];
  const indices = SIDE_VERTS[side].map(slot => cube.verts[slot]);
  const points = indices.map(index => mine.vertices[index]);
  const [a, b, c, d] = points;
  return {segment, side, indices, points, center: mean(points), normal: unit(cross(sub(c, a), sub(b, d))),
   solid: cube.children[side] === SEGMENT_NONE || cube.children[side] === SEGMENT_EXIT ||
    cube.sides[side].wall !== WALL_NONE};
 }

 function* faces(mine) {
  for (let segment = 0; segment < mine.segments.length; segment++)
   for (let side = 0; side < 6; side++)
    yield face(mine, segment, side);
 }

 function triangle(ray, a, b, c) {
  const ab = sub(b, a);
  const ac = sub(c, a);
  const perpendicular = cross(ray.direction, ac);
  const determinant = dot(ab, perpendicular);
  if (Math.abs(determinant) < 1e-9)
   return Infinity;
  const delta = sub(ray.origin, a);
  const u = dot(delta, perpendicular) / determinant;
  const q = cross(delta, ab);
  const v = dot(ray.direction, q) / determinant;
  const distance = dot(ac, q) / determinant;
  return u >= 0 && v >= 0 && u + v <= 1 && distance >= .08 ? distance : Infinity;
 }

 function edgeDistance(point, a, b) {
  const span = sub(b, a);
  const t = Math.min(1, Math.max(0, dot(sub(point, a), span) / (dot(span, span) || 1)));
  return length(sub(point, add(a, scale(span, t))));
 }

 function nearest(points, measure) {
  return points.reduce((best, _, i) => measure(i) < measure(best) ? i : best, 0);
 }

 function pick(mine, ray, mode, wireframe = false, interior = false) {
  let closest = Infinity;
  let hit;
  for (const side of faces(mine)) {
   if (!side.solid && (!wireframe || mode === 'object'))
    continue;
   // With only the inside shown, a face seen from outside its cube is not there to be picked.
   if (interior && side.solid && dot(ray.direction, side.normal) < 0)
    continue;
   const [a, b, c, d] = side.points;
   const distance = Math.min(triangle(ray, a, b, c), triangle(ray, a, c, d));
   // Coincident faces can belong to disconnected cubes. Favor the face
   // of the cube the ray exits so each face can be picked from its own side.
   const exits = hit && Math.abs(distance - closest) < 1e-8 &&
    dot(ray.direction, side.normal) > 0 && dot(ray.direction, hit.normal) <= 0;
   if (distance < closest || exits) {
    closest = distance;
    hit = side;
   }
  }
  if (mode === 'object') {
   if (wireframe)
    closest = Infinity;
   let object = -1;
   mine.objects.forEach((entry, index) => {
    const offset = sub(entry.pos, ray.origin);
    const depth = dot(offset, ray.direction);
    const radius = objectRadius(entry);
    const chordSquared = radius * radius - dot(offset, offset) + depth * depth;
    if (chordSquared < 0)
     return;
    const halfChord = Math.sqrt(chordSquared);
    const near = depth - halfChord;
    const distance = near >= .08 ? near : depth + halfChord;
    if (distance >= .08 && distance < closest) {
     closest = distance;
     object = index;
    }
   });
   return object === -1 ? null : {mode, object, segment: mine.objects[object].segnum};
  }
  if (!hit)
   return null;
  const point = add(ray.origin, scale(ray.direction, closest));
  const {points, indices, segment, side} = hit;
  const selection = {mode, segment, side};
  if (mode === 'vertex')
   selection.vertex = indices[nearest(points, i => length(sub(point, points[i])))];
  if (mode === 'edge') {
   const index = nearest(points, i => edgeDistance(point, points[i], points[(i + 1) % 4]));
   selection.edge = [indices[index], indices[(index + 1) % 4]];
  }
  return selection;
 }

 function objectRadius(object) {
  return Math.max(1.15, Math.min(4, (object.size || 0) * .5));
 }

 function transformGizmo(mine, selection, mode, camera, height) {
  const indices = selectionIndices(mine, selection);
  const object = selection?.mode === 'object' ? mine.objects[selection.object] : null;
  if ((!indices.length && !object) || (object && mode === 'scale') ||
   mode === 'select' || camera.mode !== 'orbit' || height <= 0)
   return null;
  const center = object?.pos || mean(indices.map(index => mine.vertices[index]));
  const depth = dot(sub(center, camera.eye), camera.forward);
  if (depth <= .08)
   return null;
  const size = 150 * depth * camera.tanHalfFov / height;
  const axes = Object.entries(AXES);
  const handles = axes.map(([key, axis], i) => {
   const u = axes[(i + 1) % 3][1];
   const v = axes[(i + 2) % 3][1];
   const points = mode === 'rotate' ? Array.from({length: 65}, (_, index) => {
    const angle = index * Math.PI / 32;
    return add(center, scale(add(scale(u, Math.cos(angle)), scale(v, Math.sin(angle))), size));
   }) : [center, add(center, scale(axis, size))];
   return {key, axis, points};
  });
  return {mode, center, size, handles};
 }

 // Parameter along an infinite axis nearest the mouse ray. Both
 // directions are unit vectors.
 function axisParameter(ray, center, axis) {
  const alignment = dot(ray.direction, axis);
  const denominator = 1 - alignment * alignment;
  const offset = sub(ray.origin, center);
  return denominator > 1e-6 ?
   (dot(offset, axis) - dot(offset, ray.direction) * alignment) / denominator : null;
 }

 function pickGizmo(ray, gizmo) {
  if (!gizmo)
   return null;
  let best = null;
  for (const handle of gizmo.handles) {
   for (let i = 1; i < handle.points.length; i++) {
    const tip = handle.points[i];
    const start = gizmo.mode === 'rotate' ? handle.points[i - 1] :
     add(gizmo.center, scale(handle.axis, gizmo.size * .23));
    const span = sub(tip, start);
    const along = axisParameter(ray, start, unit(span));
    if (along === null)
     continue;
    const point = add(start, scale(unit(span), Math.min(length(span), Math.max(0, along))));
    const offset = sub(point, ray.origin);
    const depth = dot(offset, ray.direction);
    const distance = length(sub(offset, scale(ray.direction, depth)));
    if (depth > .08 && distance <= gizmo.size * .11 &&
       (!best || distance < best.distance || (distance === best.distance && depth < best.depth)))
     best = {...handle, point, distance, depth};
   }
  }
  return best;
 }

 function rotationDirection(ray, center, axis) {
  const alignment = dot(ray.direction, axis);
  if (Math.abs(alignment) < .05)
   return null;
  const depth = dot(sub(center, ray.origin), axis) / alignment;
  return depth > .08 ? unit(sub(add(ray.origin, scale(ray.direction, depth)), center)) : null;
 }

 function gizmoDelta(gizmo, handle, startRay, endRay) {
  const {axis, key, point} = handle;
  const {center, size, mode} = gizmo;
  const travel = (origin, direction) => {
   const a = axisParameter(startRay, origin, direction);
   const b = axisParameter(endRay, origin, direction);
   return a === null || b === null ? 0 : b - a;
  };
  if (mode === 'rotate') {
   const start = rotationDirection(startRay, center, axis);
   const end = rotationDirection(endRay, center, axis);
   const tangent = unit(cross(axis, sub(point, center)));
   const angle = start && end ? Math.atan2(dot(axis, cross(start, end)), dot(start, end)) :
    travel(point, tangent) / size;
   return {[key]: angle * 180 / Math.PI};
  }
  const distance = travel(center, axis);
  return {[key]: mode === 'move' ? distance : 1 + distance / size};
 }

 function gizmoEdit(mine, selection, drag, endRay, shift = false) {
  const {gizmo, handle, startRay, snap} = drag;
  const delta = gizmoDelta(gizmo, handle, startRay, endRay);
  const {mode} = gizmo;
  const {key} = handle;
  if (!shift)
   return {delta, snap};

  const raw = delta[key];
  // Round ties symmetrically and avoid a negative zero in the readout.
  const quantize = step => Math.sign(raw) * Math.round(Math.abs(raw) / step) * step || 0;
  if (mode === 'move' && selection.mode === 'edge') {
   // Sliding parallel to the edge does not change the attached face angle.
   const snapped = mine.snapEdgeMove(selection, key, raw, 15);
   return {delta: {[key]: snapped?.distance ?? raw}, snap: 0, exactMove: true,
    readout: (snapped?.angle ?? 0) + '°'};
  }
  const value = mode === 'move' ? quantize(20) : mode === 'rotate' ? quantize(15) : Math.max(.25, quantize(.25));
  const readout = mode === 'move' ? (value > 0 ? '+' : '') + value
   : mode === 'rotate' ? value + '°' : value.toFixed(2) + '×';
  return {delta: {[key]: value}, snap: 0, readout};
 }

 const api = {face, faces, pick, objectRadius, selectionIndices, transformGizmo, pickGizmo, gizmoDelta, gizmoEdit};
 if (node)
  module.exports = api;
 else
  root.RebwebPick = api;
}(typeof window !== 'undefined' ? window : globalThis));
