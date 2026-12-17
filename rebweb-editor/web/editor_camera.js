/* Camera coordinates use the mine's Y-up space.  Descent's space is left-handed (X right, Y up, Z forward), so the
 * screen-right axis is up x forward; a right-handed basis would show the mine mirrored. */
(function (root) {
 'use strict';

 const vec = (x = 0, y = 0, z = 0) => ({x, y, z});
 const add = (a, b) => vec(a.x + b.x, a.y + b.y, a.z + b.z);
 const scale = (a, s) => vec(a.x * s, a.y * s, a.z * s);
 const sub = (a, b) => add(a, scale(b, -1));
 const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
 const cross = (a, b) => vec(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
 const length = a => Math.hypot(a.x, a.y, a.z);
 const unit = a => scale(a, 1 / (length(a) || 1));
 const mean = points => scale(points.reduce(add, vec()), 1 / points.length);
 const WORLD_UP = vec(0, 1, 0);
 const AXES = {
  '+X': vec(1, 0, 0), '-X': vec(-1, 0, 0),
  '+Y': vec(0, 1, 0), '-Y': vec(0, -1, 0),
  '+Z': vec(0, 0, 1), '-Z': vec(0, 0, -1),
 };

 function rotate(value, axis, angle) {
  const sine = Math.sin(angle);
  const cosine = Math.cos(angle);
  return add(add(scale(value, cosine), scale(cross(axis, value), sine)),
   scale(axis, dot(axis, value) * (1 - cosine)));
 }

 class Camera {
  constructor() {
   this.mode = 'orbit';
   this.pivot = vec();
   this.distance = 54;
   this.tanHalfFov = Math.tan(Math.PI / 6);
   this.setBasis(unit(vec(-1, -.8, -1.3)), WORLD_UP);
   this.placeOrbit();
  }

  sessionState() {
   const {mode, pivot, distance, eye, forward, up, right} = this;
   return {mode, pivot, distance, eye, forward, up, right};
  }

  static fromSession({mode, pivot, distance, eye, forward, up, right}) {
   const validPoint = point => point && [point.x, point.y, point.z].every(Number.isFinite);
   if (!['orbit', 'ship'].includes(mode) || !Number.isFinite(distance) || distance <= 0 ||
       ![pivot, eye, forward, up, right].every(validPoint) ||
       ![forward, up, right].every(axis => Math.abs(length(axis) - 1) < 1e-6) ||
       (length(sub(cross(forward, right), up)) > 1e-6 && length(sub(cross(right, forward), up)) > 1e-6))
    throw new Error('Invalid saved camera.');
   const camera = Object.assign(new Camera(), {mode, pivot, distance, eye, forward, up, right});
   // Sessions saved before the left-handed fix stored a mirrored basis; rebuild it from forward and up.
   if (length(sub(cross(forward, right), up)) > 1e-6)
    camera.setBasis(forward, up);
   return camera;
  }

  setBasis(forward, up) {
   this.forward = unit(forward);
   this.right = unit(cross(up, this.forward));
   this.up = cross(this.forward, this.right);
  }

  placeOrbit() {
   this.eye = sub(this.pivot, scale(this.forward, this.distance));
  }

  toggle() {
   if (this.mode === 'orbit') {
    this.mode = 'ship';
   } else {
    this.mode = 'orbit';
    this.pivot = add(this.eye, scale(this.forward, this.distance));
   }
  }

  frame(points) {
   if (!points.length)
    return;
   this.pivot = mean(points);
   const radius = points.reduce((r, point) => Math.max(r, length(sub(point, this.pivot))), 0);
   this.distance = Math.max(3, radius * 3.2);
   this.placeOrbit();
  }

  snapAxis(label) {
   if (!(label in AXES) || this.mode !== 'orbit')
    return;
   const axis = AXES[label];
   this.setBasis(scale(axis, -1), axis.y ? vec(0, 0, -axis.y) : WORLD_UP);
   this.placeOrbit();
  }

  look(dx, dy) {
   const yawAxis = this.mode === 'orbit' ? WORLD_UP : this.up;
   const forward = rotate(this.forward, yawAxis, dx * .006);
   const up = rotate(this.up, yawAxis, dx * .006);
   const right = unit(cross(up, forward));
   this.setBasis(rotate(forward, right, dy * .006), rotate(up, right, dy * .006));
   if (this.mode === 'orbit')
    this.placeOrbit();
  }

  pan(dx, dy, height) {
   const perPixel = 2 * this.distance * this.tanHalfFov / height;
   this.pivot = add(this.pivot, scale(add(scale(this.right, -dx), scale(this.up, dy)), perPixel));
   this.placeOrbit();
  }

  // Orbit-mode navigation slides the whole orbit rig along world X/Z with W/A/S/D and elevates it with
  // Z (up) / X (down), without changing its orientation or distance.
  moveOrbit(keys, seconds, fast = false) {
   const axis = (positive, negative) => Number(keys.has(positive)) - Number(keys.has(negative));
   const forwardInput = axis('KeyW', 'KeyS');
   const rightInput = axis('KeyD', 'KeyA');
   const verticalInput = axis('KeyZ', 'KeyX');
   if ((!forwardInput && !rightInput && !verticalInput) || !(seconds > 0))
    return false;
   const speed = fast ? 192 : 64;
   let moveX = 0;
   let moveY = verticalInput * speed * seconds;
   let moveZ = 0;
   if (forwardInput || rightInput) {
    let forwardX = this.forward.x;
    let forwardZ = this.forward.z;
    let horizontal = Math.hypot(forwardX, forwardZ);
    if (horizontal < 1e-6) {
     forwardX = this.up.x;
     forwardZ = this.up.z;
     horizontal = Math.hypot(forwardX, forwardZ);
     if (horizontal < 1e-6) {
      forwardX = 0;
      forwardZ = -1;
      horizontal = 1;
     }
    }
    forwardX /= horizontal;
    forwardZ /= horizontal;
    const rightX = forwardZ;
    const rightZ = -forwardX;
    const dx = forwardX * forwardInput + rightX * rightInput;
    const dz = forwardZ * forwardInput + rightZ * rightInput;
    const directionLength = Math.hypot(dx, dz);
    if (directionLength < 1e-9)
     return false;
    const step = speed * seconds / directionLength;
    moveX = dx * step;
    moveZ = dz * step;
   }
   this.pivot = add(this.pivot, vec(moveX, moveY, moveZ));
   this.placeOrbit();
   return true;
  }

  zoom(delta) {
   this.distance = Math.max(.25, Math.min(180000, this.distance * Math.exp(delta * .001)));
   this.placeOrbit();
  }

  snapRoll(direction, step) {
   const {forward, up} = this;
   const project = axis => sub(axis, scale(forward, dot(axis, forward)));
   let reference = project(WORLD_UP);
   if (length(reference) < 1e-3) {
    reference = project(AXES['+Z']);
    if (length(reference) < 1e-3)
     reference = project(AXES['+X']);
   }
   reference = unit(reference);
   const angle = Math.atan2(dot(forward, cross(reference, up)), dot(reference, up)) * 180 / Math.PI;
   const nearest = Math.round(angle / step);
   const target = Math.abs(angle - nearest * step) <= 1e-3 ? nearest + direction
    : direction > 0 ? Math.ceil(angle / step) : Math.floor(angle / step);
   this.setBasis(forward, rotate(reference, forward, target * step * Math.PI / 180));
  }

  fly(keys, seconds, shift = false) {
   const axis = (positive, negative) => Number(keys.has(positive)) - Number(keys.has(negative));
   const roll = axis('KeyQ', 'KeyE');
   if (roll && !shift)
    this.setBasis(this.forward, rotate(this.up, this.forward, roll * seconds * 1.6));
   this.look(axis('ArrowRight', 'ArrowLeft') * seconds * 190, axis('ArrowDown', 'ArrowUp') * seconds * 190);
   const vertical = Number(keys.has('Space') || keys.has('ControlLeft') || keys.has('ControlRight')) -
    Number(keys.has('AltLeft') || keys.has('AltRight'));
   const movement = add(add(scale(this.forward, axis('KeyW', 'KeyS')),
    scale(this.right, axis('KeyD', 'KeyA'))), scale(this.up, vertical));
   this.eye = add(this.eye, scale(unit(movement), 88 * seconds));
  }

  ray(x, y, width, height) {
   const horizontal = (2 * x - width) / height * this.tanHalfFov;
   const vertical = (1 - 2 * y / height) * this.tanHalfFov;
   return {origin: this.eye, direction: unit(add(this.forward,
    add(scale(this.right, horizontal), scale(this.up, vertical))))};
  }

  matrix(aspect) {
   const f = 1 / this.tanHalfFov;
   const right = scale(this.right, f / aspect);
   const up = scale(this.up, f);
   const {forward, eye} = this;
   const near = .08;
   const far = 300000;
   const depth = scale(forward, (far + near) / (far - near));
   return new Float32Array([
    right.x, up.x, depth.x, forward.x,
    right.y, up.y, depth.y, forward.y,
    right.z, up.z, depth.z, forward.z,
    -dot(right, eye), -dot(up, eye), -dot(depth, eye) - 2 * far * near / (far - near), -dot(forward, eye),
   ]);
  }

  gizmo() {
   return Object.entries(AXES).map(([label, axis]) => ({
    label, x: dot(axis, this.right), y: -dot(axis, this.up), depth: -dot(axis, this.forward),
   })).sort((a, b) => a.depth - b.depth);
  }
 }

 const api = {Camera, vec, add, sub, scale, dot, cross, length, unit, mean, rotate};
 if (typeof module !== 'undefined' && module.exports)
  module.exports = api;
 else
  root.RebwebCamera = api;
}(typeof window !== 'undefined' ? window : globalThis));
