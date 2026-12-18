#!/usr/bin/env node
// Verify the local editor through its real Go server and silent headless Chrome.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const chromePath = [
 process.env.CHROME_PATH,
 'C:/Program Files/Google/Chrome/Application/chrome.exe',
 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
 '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(file => file && fs.existsSync(file));
assert.ok(chromePath, 'Chrome or Chromium is required (set CHROME_PATH)');

const baseTemp = fs.realpathSync(os.tmpdir());
const temp = fs.mkdtempSync(path.join(baseTemp, 'rebweb-editor-'));
const children = [];
let socket;
let cleaned = false;

function launch(command, args, options = {}) {
 const child = spawn(command, args, {windowsHide: true, ...options});
 children.push(child);
 child.on('error', error => console.error(error.message));
 return child;
}

function cleanup() {
 if (cleaned)
  return;
 cleaned = true;
 socket?.close();
 for (const child of children.reverse()) {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
   if (process.platform === 'win32')
    spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
     {windowsHide: true, stdio: 'ignore', timeout: 5000});
   child.kill();
  }
 }
 const resolved = fs.realpathSync(temp);
 assert.equal(path.dirname(resolved), baseTemp);
 assert.match(path.basename(resolved), /^rebweb-editor-/);
 fs.rmSync(resolved, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
}

const deadline = setTimeout(() => {
 console.error('Editor smoke check timed out');
 cleanup();
 process.exit(1);
}, 120000);
for (const signal of ['SIGINT', 'SIGTERM'])
 process.once(signal, () => { cleanup(); process.exit(1); });

async function poll(read, label, attempts = 100) {
 for (let i = 0; i < attempts; i++) {
  const value = await read();
  if (value)
   return value;
  await delay(100);
 }
 throw new Error('Timed out waiting for ' + label);
}

try {
 const binary = path.join(temp, process.platform === 'win32' ? 'editor.exe' : 'editor');
 const buildOptions = {cwd: path.join(root, 'rebweb-editor'), windowsHide: true, timeout: 60000, encoding: 'utf8'};
 const buildArgs = ['build', '-o', binary, './cmd/rebweb-editor'];
 let build = spawnSync('go', buildArgs, buildOptions);
 if (build.error?.code !== 'ETIMEDOUT' && build.status !== 0 && /access is denied|permission denied/i.test(build.stderr))
  build = spawnSync('go', buildArgs, {...buildOptions, env: {...process.env, GOCACHE: path.join(temp, 'go-cache')}});
 assert.equal(build.status, 0, build.stderr || build.error?.message);

 const mapsDir = path.join(temp, 'maps');
 const missionsDir = path.join(temp, 'missions');
 const retail = ['d1', 'd2'].flatMap(game => {
  const dir = process.env['EDITOR_' + game.toUpperCase() + '_RETAIL_DIR'];
  return dir ? ['-' + game + '-retail-dir', dir] : [];
 });
 const editor = launch(binary, ['-listen', '127.0.0.1:0', '-maps-dir', mapsDir, '-missions-dir', missionsDir, ...retail],
  {cwd: root, stdio: ['ignore', 'ignore', 'pipe']});
 let editorLog = '';
 editor.stderr.on('data', chunk => { editorLog += chunk; });
 const address = await poll(() => editorLog.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0], 'Go editor to listen');

 const profile = path.join(temp, 'chrome');
 // The Windows harness already runs in a restricted process environment.
 // Chromium's nested sandbox fails there before the DevTools page starts.
 const sandboxFlags = process.platform === 'win32' || process.getuid?.() === 0 ? ['--no-sandbox'] : [];
 const chrome = launch(chromePath, [
  '--headless=new', '--mute-audio', '-no-grab', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  ...sandboxFlags,
  '--disable-background-networking', '--no-proxy-server', '--no-first-run', '--disable-sync', '--disable-extensions',
  '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  'about:blank',
 ], {stdio: ['ignore', 'ignore', 'pipe']});
 let chromeLog = '';
 chrome.stderr.on('data', chunk => { chromeLog = (chromeLog + chunk).slice(-3000); });

 const port = await poll(() => {
  try {
   return Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
  } catch {
   return null;
  }
 }, 'Chrome DevTools');
 const response = await fetch('http://127.0.0.1:' + port + '/json/list', {signal: AbortSignal.timeout(2500)});
 const target = (await response.json()).find(entry => entry.type === 'page');
 const browser = await fetch('http://127.0.0.1:' + port + '/json/version', {signal: AbortSignal.timeout(2500)});
 socket = new WebSocket((await browser.json()).webSocketDebuggerUrl);
 await Promise.race([once(socket, 'open'), delay(3000).then(() => { throw new Error('DevTools connection timed out'); })]);

 let nextID = 0;
 const pending = new Map();
 const errors = [];
 let editorSession;
 let playtestTarget;
 socket.addEventListener('message', event => {
  const result = JSON.parse(event.data);
  if (result.method === 'Runtime.exceptionThrown')
   errors.push(result.params.exceptionDetails.exception?.description || result.params.exceptionDetails.text);
  if (result.method === 'Target.attachedToTarget') {
   const {sessionId, targetInfo} = result.params;
   if (targetInfo.targetId !== target.id && targetInfo.type === 'page') {
    assert.ok(result.params.waitingForDebugger, 'playtest tab must pause before navigation');
    const ready = preparePopup(sessionId);
    ready.catch(() => {});
    playtestTarget = {id: targetInfo.targetId, sessionId, ready};
   }
  }
  pending.get(result.id)?.(result);
 });

 function send(method, params = {}, sessionId = editorSession) {
  const id = ++nextID;
  return new Promise((resolve, reject) => {
   const timer = setTimeout(() => {
    pending.delete(id);
    reject(new Error('DevTools command timed out: ' + method + '\n' + chromeLog));
   }, 10000);
   pending.set(id, result => {
    clearTimeout(timer);
    pending.delete(id);
    if (result.error)
     reject(new Error(method + ': ' + result.error.message));
    else
     resolve(result.result);
   });
   socket.send(JSON.stringify({id, method, params, sessionId: sessionId ?? undefined}));
  });
 }

 async function evaluate(expression, sessionId = editorSession) {
  const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true}, sessionId);
  assert.ok(!result.exceptionDetails, result.exceptionDetails?.exception?.description);
  return result.result.value;
 }

 const safeWindow = `
  window.safeHeadlessInput = true;
  Element.prototype.requestPointerLock = () => { window.pointerLockRequests = (window.pointerLockRequests || 0) + 1; };
  Document.prototype.exitPointerLock = () => {};
  Element.prototype.requestFullscreen = async () => {};
  Document.prototype.exitFullscreen = async () => {};
  if (navigator.keyboard) navigator.keyboard.lock = async () => {};
 `;

 async function preparePopup(sessionId) {
  await send('Page.enable', {}, sessionId);
  await send('Page.addScriptToEvaluateOnNewDocument', {source: safeWindow, runImmediately: true}, sessionId);
  // The first textured mine face after each depth clear is static geometry
  // transformed into ship-relative coordinates by the engine. Sample only
  // its vertex positions so lighting and HUD animation cannot mimic flight.
  await send('Page.addScriptToEvaluateOnNewDocument', {source: `
   for (const {prototype} of [WebGLRenderingContext, WebGL2RenderingContext]) {
    const {clear, disable, bufferData, vertexAttribPointer, drawArrays} = prototype;
    let renderingMine, face, upload, stride, draws, frame = 0;
    prototype.clear = function (mask) {
     if (mask & this.DEPTH_BUFFER_BIT) {
      renderingMine = true;
      face = null;
      draws = 0;
     }
     return clear.call(this, mask);
    };
    prototype.disable = function (cap) {
     if (renderingMine && cap === this.DEPTH_TEST) {
      if (face)
       window.mineFace = {frame: ++frame, vertices: face, draws};
      renderingMine = false;
     }
     return disable.call(this, cap);
    };
    prototype.bufferData = function (target, data, usage, offset = 0, length = 0) {
     if (renderingMine && !face && target === this.ARRAY_BUFFER) {
      upload = null;
      if (ArrayBuffer.isView(data)) {
       const start = data.byteOffset + offset * data.BYTES_PER_ELEMENT;
       const bytes = (length || data.length - offset) * data.BYTES_PER_ELEMENT;
       if (start % 4 === 0 && bytes % 4 === 0)
        upload = new Float32Array(data.buffer, start, bytes / 4);
      }
     }
     return bufferData.apply(this, arguments);
    };
    prototype.vertexAttribPointer = function (index, size, type, normalized, byteStride, offset) {
     if (index === 0)
      stride = size === 3 && offset === 0 ? byteStride / 4 : 0;
     return vertexAttribPointer.apply(this, arguments);
    };
    prototype.drawArrays = function (mode, first, count) {
     if (renderingMine)
      draws++;
     if (renderingMine && !face && mode === this.TRIANGLE_FAN && first === 0 &&
         stride === 9 && (count === 3 || count === 4) && upload?.length === count * stride) {
      face = Array.from(upload).filter((_, i) => i % stride < 3);
     }
     return drawArrays.apply(this, arguments);
    };
   }
  `}, sessionId);
  await send('Runtime.enable', {}, sessionId);
  await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
 }

 ({sessionId: editorSession} = await send('Target.attachToTarget', {targetId: target.id, flatten: true}));
 await send('Page.enable');
 await send('Runtime.enable');
 await send('Page.addScriptToEvaluateOnNewDocument', {source: safeWindow});
 // Record live draw and update inputs so a matching stored JSON alone can't pass.
 await send('Page.addScriptToEvaluateOnNewDocument', {source: `
  Object.defineProperty(window, 'RebwebRenderer', {configurable: true, set(Renderer) {
   Object.defineProperty(window, 'RebwebRenderer', {value: Renderer, configurable: true});
   const {draw, update} = Renderer.prototype;
   Renderer.prototype.draw = function (camera, ...args) {
    window.restoredCamera = camera.sessionState();
    return draw.call(this, camera, ...args);
   };
   Renderer.prototype.update = function (mine, selection, wireframe, mode, ...args) {
    window.restoredMine = {mine: mine.sessionState(), selection, wireframe, mode};
    return update.call(this, mine, selection, wireframe, mode, ...args);
   };
  }});
 `});
 await send('Emulation.setDeviceMetricsOverride', {width: 1360, height: 850, deviceScaleFactor: 1, mobile: false});
 await send('Page.navigate', {url: address});
 await poll(() => evaluate("document.querySelector('#stats')?.textContent.includes('Cubes: 1')"), 'editor initialization');
 assert.equal(await evaluate(`document.fonts.load('14px DescentSmall')
  .then(faces => faces.some(face => face.status === 'loaded'))`), true);
 await evaluate('document.fonts.ready.then(() => true)');

 async function checkButtons() {
  const issues = await evaluate(`[...document.querySelectorAll('button, button kbd')].flatMap(control => {
   const style = getComputedStyle(control);
   const label = control.id || control.textContent.trim();
   const problems = [];
   if (control.matches('button') && !/^["']?DescentSmall["']?,/.test(style.fontFamily))
    problems.push(label + ': ' + style.fontFamily);
   if (style.borderRadius !== '0px')
    problems.push(label + ': ' + style.borderRadius);
   if (control.getClientRects().length &&
       (control.scrollWidth > control.clientWidth || control.scrollHeight > control.clientHeight))
    problems.push(label + ': contents overflow the button');
   return problems;
  })`);
  assert.deepEqual(issues, []);
 }

 await checkButtons();
 assert.equal(await evaluate("document.getElementById('angleSnap')"), null);

 const layout = await evaluate(`(() => {
  const canvas = document.querySelector('#viewport');
  const gl = canvas.getContext('webgl2');
  const rect = canvas.getBoundingClientRect();
  const gizmo = document.querySelector('#gizmo').getBoundingClientRect();
  const footer = document.querySelector('#stats').getBoundingClientRect();
  return {width: rect.width, height: rect.height, axisButtons: document.querySelectorAll('#gizmo button').length,
   gizmoInside: gizmo.top >= rect.top && gizmo.right <= rect.right,
   footerVisible: footer.bottom <= innerHeight, scroll: document.documentElement.scrollWidth > innerWidth,
   gl: gl?.getError(), viewportError: !document.querySelector('#viewport-error').hidden};
 })()`);
 assert.ok(layout.width > 850 && layout.height > 650, JSON.stringify(layout));
 assert.equal(layout.axisButtons, 6);
 assert.ok(layout.gizmoInside && layout.footerVisible && !layout.scroll && !layout.viewportError, JSON.stringify(layout));
 assert.equal(layout.gl, 0);
 const click = id => evaluate(`document.getElementById(${JSON.stringify(id)}).click()`);
 const text = id => evaluate(`document.getElementById(${JSON.stringify(id)}).textContent`);
 const toast = () => evaluate(`(() => {
  const node = document.getElementById('toast');
  return node.hidden ? null : {kind: node.dataset.kind, text: node.textContent};
 })()`);
 const focus = id => evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
 async function pressKey(code, key, windowsVirtualKeyCode, text = '', sessionId = editorSession) {
  const params = {code, key, windowsVirtualKeyCode};
  await send('Input.dispatchKeyEvent', {type: 'keyDown', text, ...params}, sessionId);
  await send('Input.dispatchKeyEvent', {type: 'keyUp', ...params}, sessionId);
 }
 async function saveShortcut(modifier) {
  assert.equal(await evaluate(`(() => {
   const canvas = document.getElementById('viewport');
   canvas.focus();
   const event = new KeyboardEvent('keydown', {code: 'KeyS', bubbles: true, cancelable: true, ${modifier}: true});
   return !canvas.dispatchEvent(event);
  })()`), true, modifier + '+S should prevent the browser save action');
 }
 await evaluate("document.querySelector('#gizmo button[title=\"View from +Y\"]').click()");
 assert.equal(await text('view-label'), '+Y axis');
 await click('camera');
 assert.match(await text('stats'), /Camera: Ship/);
 assert.deepEqual(await evaluate(`(() => {
  const canvas = document.getElementById('viewport');
  canvas.setPointerCapture = () => {};
  const cursor = () => getComputedStyle(canvas).cursor;
  const pointer = type => canvas.dispatchEvent(new PointerEvent(type, {pointerId: 1, button: 0, bubbles: true}));
  const cursors = [cursor()];
  for (const end of [() => pointer('pointerup'), () => pointer('pointercancel'),
                    () => window.dispatchEvent(new Event('blur')),
                    () => document.getElementById('camera').click()]) {
   pointer('pointerdown');
   cursors.push(cursor());
   end();
   cursors.push(cursor());
  }
  document.getElementById('camera').click();
  return cursors;
 })()`), ['crosshair', 'none', 'crosshair', 'none', 'crosshair', 'none', 'crosshair', 'none', 'crosshair']);
 await evaluate("document.querySelector('#viewport').dispatchEvent(new KeyboardEvent('keydown', {code:'Tab', bubbles:true}))");
 assert.match(await text('stats'), /Camera: Orbit/);

 // Exercise selection and editing via DOM events. Pointer capture here is
 // stubbed for synthetic events so no desktop input is needed.
 await evaluate(`(() => {
  const canvas = document.getElementById('viewport');
  canvas.setPointerCapture = () => {};
  const rect = canvas.getBoundingClientRect();
  const event = {pointerId: 1, button: 0, bubbles: true,
   clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
  document.querySelector('[data-mode=side]').click();
  canvas.dispatchEvent(new PointerEvent('pointerdown', event));
  canvas.dispatchEvent(new PointerEvent('pointerup', event));
 })()`);
 assert.match(await text('selection-info'), /Cube 1.*Side/);
 await click('extrude');
 assert.match(await text('stats'), /Cubes: 2/);
 await click('delete');
 assert.match(await text('stats'), /Cubes: 1/);
 await click('undo');
 assert.match(await text('stats'), /Cubes: 2/);
 await click('redo');
 assert.match(await text('stats'), /Cubes: 1/);
 await evaluate(`(() => {
  document.querySelector('#gizmo button[title="View from +Z"]').click();
  const shading = document.getElementById('display');
  shading.value = 'wireframe';
  shading.dispatchEvent(new Event('change'));
  document.querySelector('[data-mode=object]').click();
  const canvas = document.getElementById('viewport');
  const rect = canvas.getBoundingClientRect();
  const event = {pointerId: 1, button: 0, bubbles: true,
   clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2};
  canvas.dispatchEvent(new PointerEvent('pointerdown', event));
  canvas.dispatchEvent(new PointerEvent('pointerup', event));
 })()`);
 assert.match(await text('selection-info'), /control center/);

 await evaluate('window.confirm = () => true');
 await click('new-d2');
 assert.match(await text('checklist'), /0 Inverted Cubes/);
 assert.equal(await evaluate(`(() => {
  const renderer = RebwebRenderer.prototype;
  const update = renderer.update;
  renderer.update = function (mine, ...args) {
   update.call(this, mine, ...args);
   window.sculptingState = {x: mine.vertices[0].x, edgeX: mine.vertices[4].x,
    warnings: this.batches.find(batch => batch.name === 'warning').count};
  };
  document.querySelector('[data-transform=move]').click();
  const canvas = document.getElementById('viewport');
  const rect = canvas.getBoundingClientRect();
  const camera = new RebwebCamera.Camera();
  camera.frame(RebwebMapModel.createStarterMine('d2').vertices);
  const grid = document.getElementById('grid');
  grid.value = '5';
  const depth = camera.distance;
  const size = 150 * depth * camera.tanHalfFov / rect.height;
  function pointer(type, x) {
   const offset = RebwebCamera.sub(RebwebCamera.vec(x), camera.eye);
   const project = axis => RebwebCamera.dot(offset, axis) * rect.height /
    (2 * camera.tanHalfFov * RebwebCamera.dot(offset, camera.forward));
   canvas.dispatchEvent(new PointerEvent(type, {pointerId: 1, button: 0, bubbles: true,
    clientX: rect.left + rect.width / 2 + project(camera.right),
    clientY: rect.top + rect.height / 2 - project(camera.up)}));
  }
  pointer('pointerdown', size);
  pointer('pointermove', size + 7);
  if (window.sculptingState.x !== 15)
   throw new Error('Snapped X drag did not preview the geometry');
  pointer('pointercancel', size + 7);
  if (window.sculptingState.x !== 10 || !document.getElementById('undo').disabled)
   throw new Error('Canceled drag changed geometry or history');
  pointer('pointerdown', size);
  pointer('pointermove', size + 7);
  pointer('pointerup', size + 7);
  return window.sculptingState.x;
 })()`), 15);
 await click('undo');
 assert.equal(await evaluate('sculptingState.x'), 10);
 await click('redo');
 assert.equal(await evaluate('sculptingState.x'), 15);

 await click('new-d2');
 const angleDrag = await evaluate(`(() => {
  const canvas = document.getElementById('viewport');
  canvas.setPointerCapture = () => {};
  const rect = canvas.getBoundingClientRect();
  const {Camera, vec, sub, dot} = RebwebCamera;
  const mine = RebwebMapModel.createStarterMine('d2');
  const camera = new Camera();
  camera.frame(mine.vertices);
  camera.snapAxis('+Z');
  document.querySelector('#gizmo button[title="View from +Z"]').click();
  function pointer(type, x, shiftKey = false) {
   const offset = sub(vec(x, 0, 10), camera.eye);
   const factor = rect.height / (2 * camera.tanHalfFov * dot(offset, camera.forward));
   const clientX = rect.left + rect.width / 2 + factor * dot(offset, camera.right);
   const clientY = rect.top + rect.height / 2 - factor * dot(offset, camera.up);
   canvas.dispatchEvent(new PointerEvent(type, {pointerId: 1, button: 0, bubbles: true, shiftKey, clientX, clientY}));
   return {clientX, clientY};
  }
  const key = code => canvas.dispatchEvent(new KeyboardEvent('keydown', {code, bubbles: true}));
  key('Digit3');
  pointer('pointerdown', 9.8);
  pointer('pointerup', 9.8);
  key('KeyM');
  const grid = document.getElementById('grid');
  grid.value = '5';
  const selection = {mode: 'edge', segment: 0, side: 4, edge: [4, 5]};
  const tipX = RebwebPick.transformGizmo(mine, selection, 'move', camera, rect.height).handles[0].points[1].x;
  const badge = document.getElementById('snap-badge');
  const readout = () => badge.hidden ? null : badge.textContent;
  const state = () => ({label: readout(), x: sculptingState.edgeX});
  const shift = (type, shiftKey) => canvas.dispatchEvent(new KeyboardEvent(type,
   {code: 'ShiftLeft', bubbles: true, shiftKey}));
  pointer('pointerdown', tipX, true);
  const initial = readout();
  const cursor = pointer('pointermove', tipX + 11, true);
  const bounds = badge.getBoundingClientRect();
  const near = Math.abs(bounds.left - cursor.clientX - 12) < 1 && Math.abs(bounds.top - cursor.clientY - 12) < 1;
  const preview = state();
  shift('keyup', false);
  const released = state();
  shift('keydown', true);
  const pressed = state();
  pointer('pointermove', 500, true);
  const clamped = badge.getBoundingClientRect().left >= rect.left;
  pointer('pointercancel', tipX + 11, true);
  const canceled = state();
  grid.value = '0';
  pointer('pointerdown', tipX);
  pointer('pointermove', tipX + 11);
  const smooth = state();
  pointer('pointerup', tipX + 11, true);
  const committed = state();
  const pan = Camera.prototype.pan;
  let pans = 0;
  Camera.prototype.pan = function (...args) { pans++; return pan.apply(this, args); };
  try {
   pointer('pointerdown', 33, true);
   pointer('pointermove', 38, true);
   pointer('pointerup', 38, true);
  } finally {
   Camera.prototype.pan = pan;
  }
  return {initial, near, clamped, preview, released, pressed, canceled, smooth, committed, pans};
 })()`);
 assert.equal(angleDrag.initial, '0°');
 assert.equal(angleDrag.near, true);
 assert.equal(angleDrag.clamped, true);
 assert.equal(angleDrag.preview.label, '30°');
 assert.ok(Math.abs(angleDrag.preview.x - (10 + 20 / Math.sqrt(3))) < 1e-10);
 assert.deepEqual(angleDrag.released, {label: null, x: 20});
 assert.deepEqual(angleDrag.pressed, angleDrag.preview);
 assert.deepEqual(angleDrag.canceled, {label: null, x: 10});
 assert.deepEqual(angleDrag.smooth, {label: null, x: 21});
 assert.deepEqual(angleDrag.committed, {label: null, x: angleDrag.preview.x});
 assert.equal(angleDrag.pans, 1);
 assert.match(await text('controls'), /Hold Shift to snap/);

 await click('new-d2');
 const flight = await evaluate(`(async () => {
  const byId = id => document.getElementById(id);
  const canvas = byId('viewport');
  const button = byId('match-camera');
  const rotateTool = document.querySelector('[data-transform=rotate]');
  const {dot, sub, cross, length} = RebwebCamera;
  const renderer = RebwebRenderer.prototype;
  const {draw, update, upload} = renderer;
  let camera, object, arrows;
  renderer.draw = function (active, ...args) {
   camera = active;
   draw.call(this, active, ...args);
  };
  renderer.update = function (mine, ...args) {
   object = mine.objects.at(-1);
   update.call(this, mine, ...args);
  };
  renderer.upload = function (name, values) {
   if (name === 'orientation')
    arrows = values;
   upload.call(this, name, values);
  };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const key = (type, code, modifiers = {}) => !canvas.dispatchEvent(new KeyboardEvent(type,
   {code, bubbles: true, cancelable: true, ...modifiers}));
  const pointer = type => canvas.dispatchEvent(new PointerEvent(type, {pointerId: 1, button: 0, bubbles: true}));
  try {
   byId('camera').click();
   const otherSelection = button.hidden && button.disabled && rotateTool.disabled;
   byId('camera').click();
   document.querySelector('#gizmo button[title="View from +Z"]').click();
   byId('object-type').value = '7:28';
   byId('add-object').click();
   const before = object.orient;
   rotateTool.click();
   const orbit = button.hidden && button.disabled;
   document.querySelector('[data-transform=select]').click();
   byId('camera').click();
   const select = button.hidden && button.disabled && !rotateTool.disabled;
   rotateTool.click();
   const rotate = !button.hidden && !button.disabled && getComputedStyle(button).display !== 'none';
   await frame();
   const roll = () => {
    const ref = {x: 0, y: 1, z: 0};
    return Math.atan2(dot(camera.forward, cross(ref, camera.up)), dot(ref, camera.up)) * 180 / Math.PI;
   };
   key('keydown', 'KeyQ', {shiftKey: true});
   await frame();
   await frame();
   key('keydown', 'KeyQ', {shiftKey: true, repeat: true});
   const qRoll = roll();
   key('keyup', 'KeyQ', {shiftKey: true});
   key('keydown', 'KeyE', {shiftKey: true});
   key('keyup', 'KeyE', {shiftKey: true});
   const eRoll = roll();
   key('keydown', 'KeyE', {shiftKey: true});
   key('keyup', 'KeyE');

   async function vertical(code) {
    const start = camera.eye;
    const prevented = key('keydown', code);
    await frame();
    await frame();
    await frame();
    const releasePrevented = key('keyup', code);
    return {distance: dot(sub(camera.eye, start), camera.up), prevented, releasePrevented};
   }
   const ctrl = await vertical('ControlRight');
   pointer('pointerdown');
   const looking = getComputedStyle(canvas).cursor === 'none';
   const alt = await vertical('AltLeft');
   pointer('pointerup');
   button.click();
   const {rvec, uvec, fvec} = object.orient;
   const cameraMatch = [length(sub(fvec, camera.forward)), length(sub(uvec, camera.up)),
    dot(rvec, camera.right), dot(rvec, cross(uvec, fvec))];
   const pos = object.pos;
   const components = values => ({x: values[0], y: values[1], z: values[2]});
   const triad = [fvec, uvec, rvec].map((axis, index) => {
    const data = arrows.slice(index * 60, (index + 1) * 60);
    const tip = components(data.slice(6, 9));
    const along = sub(tip, pos);
    const head = components(data.slice(18, 21));
    return {fromObject: length(sub(components(data), pos)) < 1e-8,
     alongAxis: length(cross(along, axis)) < 1e-8 && dot(along, axis) > 0,
     head: dot(sub(head, tip), axis) < 0 && length(cross(sub(head, tip), axis)) > 0,
     color: data.slice(3, 6)};
   });
   const size = arrows.length;
   byId('undo').click();
   return {otherSelection, orbit, select, rotate, qRoll, eRoll, ctrl, looking, alt, cameraMatch, triad, size,
    undone: JSON.stringify(object.orient) === JSON.stringify(before) && arrows.length === 0};
  } finally {
   Object.assign(renderer, {draw, update, upload});
  }
 })()`);
 assert.ok(flight.otherSelection && flight.orbit && flight.select && flight.rotate);
 assert.ok(Math.abs(flight.qRoll + 15) < 1e-6 && Math.abs(flight.eRoll) < 1e-6);
 assert.ok(flight.ctrl.distance > 0 && flight.ctrl.prevented);
 assert.ok(flight.looking && flight.alt.distance < 0 && flight.alt.prevented && flight.alt.releasePrevented);
 for (const [value, expected] of flight.cameraMatch.map((value, i) => [value, [0, 0, -1, 1][i]]))
  assert.ok(Math.abs(value - expected) < 1e-8, JSON.stringify(flight.cameraMatch));
 assert.equal(flight.size, 180);
 assert.ok(flight.triad.every(arrow => arrow.fromObject && arrow.alongAxis && arrow.head));
 assert.ok(flight.triad[0].color[2] > .9 && flight.triad[1].color[1] > .9 && flight.triad[2].color[0] > .9);
 assert.equal(flight.undone, true);

 await click('new-d2');
 await evaluate(`(() => {
  document.querySelector('[data-transform=scale]').click();
  document.getElementById('nudge-x').value = -200;
  document.getElementById('nudge-form').requestSubmit();
 })()`);
 assert.match(await text('checklist'), /1 Inverted Cubes/);
 assert.equal(await evaluate('sculptingState.warnings'), 36);
 await click('playtest');
 assert.match(await text('message'), /fix 1 inverted cube/);
 assert.equal(await evaluate("document.querySelector('#playtest-overlay, iframe') === null"), true);
 await click('undo');
 assert.match(await text('checklist'), /0 Inverted Cubes/);
 assert.equal(await evaluate('sculptingState.warnings'), 0);
 await click('new-d2');
 await click('inspect-split-cube');
 assert.match(await text('stats'), /Cubes: 2/);
 assert.match(await text('selection-info'), /Portal/);
 await click('inspect-disconnect-side');
 assert.match(await text('selection-info'), /Texture/);
 await evaluate(`(() => {
  const canvas = document.getElementById('viewport');
  const rect = canvas.getBoundingClientRect();
  const cameraView = axis => document.querySelector('#gizmo button[title="View from ' + axis + '"]').click();
  const event = {pointerId: 1, button: 0, bubbles: true, clientX: rect.left + rect.width / 2,
   clientY: rect.top + rect.height / 2};
  const select = () => {
   canvas.dispatchEvent(new PointerEvent('pointerdown', event));
   canvas.dispatchEvent(new PointerEvent('pointerup', event));
  };
  cameraView('+X');
  canvas.dispatchEvent(new WheelEvent('wheel', {deltaY: -2500, cancelable: true}));
  canvas.dispatchEvent(new KeyboardEvent('keydown', {code: 'KeyJ', bubbles: true}));
  select();
  cameraView('-X');
  select();
 })()`);
 assert.match(await text('message'), /Joined sides/);
 assert.match(await text('selection-info'), /Portal/);
 await click('undo');
 await click('undo');
 await click('undo');
 assert.match(await text('stats'), /Cubes: 1/);
 await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {code:'KeyJ'}))");
 assert.match(await text('message'), /first open side/);
 assert.equal(await evaluate("document.getElementById('inspect-join-sides').getAttribute('aria-pressed')"), 'true');
 await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', {code:'Escape'}))");
 assert.equal(await evaluate("document.getElementById('inspect-join-sides').getAttribute('aria-pressed')"), 'false');

 for (const game of ['d1', 'd2']) {
  await evaluate('window.confirm = () => true');
  await click('new-' + game);
  await evaluate(`(() => {
   const type = document.getElementById('object-type');
   const add = document.getElementById('add-object');
   for (let i = 1; i < 8; i++)
    add.click();
   type.value = '7:' + ('${game}' === 'd1' ? 13 : 28);
   add.click();
  })()`);
  assert.ok((await text('checklist')).includes('Player Starts 8/8'));
  const slug = 'ed02-' + game;
  const ship = game === 'd2';
  if (ship)
   await click('camera');
  assert.match(await text('stats'), ship ? /Camera: Ship/ : /Camera: Orbit/);
  await saveShortcut('ctrlKey');
  assert.equal(await evaluate(`document.getElementById('map-form').closest('dialog').open &&
   document.activeElement.id === 'slug'`), true);
  await checkButtons();
  await poll(() => evaluate('!document.getElementById("save-map").disabled'), 'maps list');
  if (game === 'd1') {
   await evaluate("document.getElementById('slug').value = 'INVALID'");
   await click('save-map');
   assert.equal((await toast()).kind, 'error');
   assert.match(await text('map-error'), /^Save failed: .*slug/);
  }
  await evaluate(`document.getElementById('slug').value = '${slug}'`);
  if (game === 'd1') {
   await evaluate(`(() => {
    const fetchOriginal = window.fetch;
    window.fetch = (url, options) => {
     if (options?.method !== 'PUT')
      return fetchOriginal(url, options);
     window.fetch = fetchOriginal;
     return Promise.resolve(new Response('Test map storage unavailable', {status: 503}));
    };
   })()`);
   await click('save-map');
   await poll(async () => (await toast())?.text.includes('Test map storage unavailable'), 'HTTP error toast');
   assert.deepEqual(await toast(), {kind: 'error', text: 'Save failed: Test map storage unavailable'});
   assert.equal(await text('map-error'), 'Save failed: Test map storage unavailable');
   assert.equal(await evaluate("document.getElementById('toast').closest('dialog')?.open"), true);
  }
  await pressKey('Enter', 'Enter', 13, '\r');
  await poll(async () => (await text('message')).includes('Saved ' + slug), 'map save');
  assert.deepEqual(await toast(), {kind: 'ok', text: 'Saved ' + slug + '.'});
  if (game === 'd1') {
   await poll(async () => !(await toast()), 'success toast dismissal', 45);
   await click('save');
   await poll(async () => (await toast())?.kind === 'ok', 'Save button success toast');
   await poll(() => evaluate('!document.getElementById("save").disabled'), 'Save button completion');
   await evaluate(`(() => {
    const title = document.getElementById('title');
    title.value = '';
    title.dispatchEvent(new Event('change'));
   })()`);
   await click('save');
   assert.match((await toast()).text, /^Save failed: .*mission name/);
   await poll(async () => !(await toast()), 'error toast dismissal', 55);
  }
  for (const [modifier, name] of [['ctrlKey', 'Control Save'], ['metaKey', 'Command Save']]) {
   await evaluate(`(() => {
    const title = document.getElementById('title');
    title.value = '${name}';
    title.dispatchEvent(new Event('change'));
   })()`);
   await saveShortcut(modifier);
   assert.equal(await evaluate("document.getElementById('map-form').closest('dialog').open"), false);
   await poll(() => evaluate(`fetch('/api/maps').then(response => response.json())
    .then(maps => maps.some(map => map.slug === '${slug}' && map.title === '${name}'))`), modifier + ' direct save');
   await poll(() => evaluate('!document.getElementById("save").disabled'), 'save completed');
   assert.deepEqual(await toast(), {kind: 'ok', text: 'Saved ' + slug + '.'});
  }
  if (ship)
   await click('camera');
  await click('publish');
  await poll(async () => (await text('message')).includes('Published ' + slug), 'map publication');

  const descriptor = slug + (game === 'd1' ? '.msn' : '.mn2');
  for (const name of [descriptor, slug + '.hog'])
   assert.deepEqual(fs.readFileSync(path.join(mapsDir, name)), fs.readFileSync(path.join(missionsDir, name)));

  await evaluate(`(async () => {
   const hog = await (await fetch('/api/maps/${slug}?hog')).blob();
   const input = document.getElementById('import-file');
   const data = new DataTransfer();
   data.items.add(new File([hog], '${slug}.hog'));
   input.files = data.files;
   input.dispatchEvent(new Event('change'));
  })()`);
  await poll(async () => (await text('message')).includes('Imported ' + slug), 'local HOG import');
  assert.match(await text('document-name'), new RegExp(game.toUpperCase() + ' / Command Save'));
  await click('maps');
  const row = `[...document.querySelectorAll('#map-list li')].find(row => row.textContent.includes('${slug}'))`;
  await poll(() => evaluate(`!!(${row})`), 'saved map row');
  await evaluate(`(${row}).querySelector('button').click()`);
  await poll(async () => (await text('message')).includes('Opened ' + slug), 'server map open');
  {
   const getSession = () => evaluate("JSON.parse(localStorage.getItem('rebweb-editor.session.v1'))");
   const opened = await getSession();
   assert.equal(opened.slug, slug);
   assert.equal(opened.mine.dirty, false);
   await evaluate(`(() => {
    const title = document.getElementById('title');
    title.value = 'Unsaved restored mine';
    title.dispatchEvent(new Event('change'));
    document.getElementById('inspect-split-cube').click();
    document.querySelector('[data-transform=rotate]').click();
    for (const [id, value] of [['display', 'wireframe'], ['grid', '10']]) {
     const control = document.getElementById(id);
     control.value = value;
     control.dispatchEvent(new Event('change'));
    }
    const viewport = document.getElementById('viewport');
    viewport.dispatchEvent(new WheelEvent('wheel', {deltaY: -400, cancelable: true}));
    document.querySelector('#gizmo button[title="View from +X"]').click();
   })()`);
   const orbit = await poll(async () => {
    const session = await getSession();
    return session?.mine.segments.length === 2 && session.grid === '10' && session;
   }, 'debounced editor session');
   assert.notDeepEqual(orbit.camera.eye, opened.camera.eye);
   assert.notDeepEqual(orbit.camera.forward, opened.camera.forward);
   let expected = orbit;
   if (game === 'd2') {
    await click('camera');
    await evaluate(`for (const code of ['KeyW', 'KeyQ', 'ArrowRight'])
     window.dispatchEvent(new KeyboardEvent('keydown', {code}))`);
    await delay(200);
    await evaluate(`for (const code of ['KeyW', 'KeyQ', 'ArrowRight'])
     window.dispatchEvent(new KeyboardEvent('keyup', {code}))`);
    expected = await poll(async () => {
     const session = await getSession();
     return session.camera.mode === 'ship' && session;
    }, 'ship camera session');
    assert.notDeepEqual(expected.camera.eye, orbit.camera.eye);
    assert.notDeepEqual(expected.camera.up, orbit.camera.up);
   }

   const priorDocument = await evaluate('performance.timeOrigin');
   await send('Page.reload');
   await poll(() => evaluate(`performance.timeOrigin !== ${priorDocument} && !!window.restoredCamera`),
    'restored viewport');
   assert.deepEqual(await evaluate('restoredCamera'), expected.camera);
   assert.deepEqual(await evaluate('restoredMine'), {
    mine: expected.mine, selection: expected.selection, wireframe: true, mode: expected.mode,
   });
   assert.equal(await evaluate("document.querySelector('#grid').value"), expected.grid);
   assert.equal('angleSnap' in expected, false);
   assert.equal(await evaluate("document.querySelector('[data-transform][aria-pressed=true]').dataset.transform"), expected.transform);
   assert.match(await text('document-name'), /Unsaved restored mine \*/);
   await evaluate('window.confirm = () => true');
  }
  await click('maps');
  assert.equal(await evaluate(`(() => {
   const input = document.getElementById('slug');
   return document.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length;
  })()`), true);
  await poll(() => evaluate(`!!(${row})`), 'reopened map drawer');
  await evaluate(`(${row}).querySelectorAll('button')[1].click()`);
  await poll(async () => (await text('message')).includes('Deleted ' + slug), 'server map delete');
  await poll(() => evaluate('!document.getElementById("save-map").disabled'), 'map drawer refresh');
  await click('close-maps');
 }

 await evaluate(`(() => {
  const mine = RebwebMapModel.createStarterMine('d1');
  mine.deleteObject(0);
  const file = new File([RebwebMapWriter.writeLevel(mine)], 'nospawn.rdl');
  const input = document.getElementById('import-file');
  const data = new DataTransfer();
  data.items.add(file);
  input.files = data.files;
  input.dispatchEvent(new Event('change'));
 })()`);
 await poll(async () => (await text('message')).includes('Imported nospawn.rdl'), 'map without starts');
 await click('playtest');
 assert.match(await text('message'), /add at least one player start/);
 assert.equal(await evaluate("document.querySelector('#playtest-overlay, iframe') === null"), true);

 await send('Target.setAutoAttach', {
  autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{type: 'page'}],
 }, null);
 // Auto-attach also reports existing pages. Only new playtest pages are paused.
 let openedTarget;
 let previousStage;
 for (const game of ['d1', 'd2']) {
  await click('new-' + game);
  const engine = game + 'x-rebirth';
  const script = await fetch(address + '/game/' + engine + '/' + engine + '.js',
   {signal: AbortSignal.timeout(2500)});
  assert.equal(script.status, 200, game + ' WASM engine script' + (script.ok ? '' : ': ' + await script.text()));
  await script.body.cancel();
  assert.match(script.headers.get('content-type') || '', /^(text|application)\/javascript\b/, game);
  if (process.env['EDITOR_' + game.toUpperCase() + '_RETAIL_DIR']) {
   const assetPaths = await evaluate(`fetch('/api/playtest/${game}').then(response => response.json())
    .then(manifest => Object.values(manifest.data))`);
   assert.ok(assetPaths.length && assetPaths.every(asset => asset.startsWith('/retail/' + game + '/')));
  }
  assert.equal(await evaluate(`(() => {
   const special = document.querySelector('#segment-special');
   const goal = [...special.options].some(option => option.value === '5');
   special.value = goal ? '5' : '1';
   special.dispatchEvent(new Event('change'));
   document.querySelector('[data-mode=object]').click();
   return goal;
  })()`), game === 'd2');
  await click('add-object');
  assert.match(await text('selection-info'), /Player 1/);
  assert.ok((await text('checklist')).includes('Player Starts 2/8'));
  await evaluate(`(() => {
   document.getElementById('yaw').value = 90;
   document.getElementById('orientation-form').requestSubmit();
   const title = document.getElementById('title');
   title.value = 'Unsaved ${game}';
   title.dispatchEvent(new Event('change'));
  })()`);
  await click('face-open');
  const editorState = () => evaluate(`['document-name', 'selection-info', 'checklist', 'view-label', 'stats']
   .map(id => document.getElementById(id).textContent)`);
  const original = await editorState();
  await send('Page.bringToFront');
  // Hold the staged response until the popup's browser input stubs are registered.
  await evaluate(`(() => {
   const fetchOriginal = window.fetch;
   const ready = new Promise(resolve => { window.allowPlaytestNavigation = resolve; });
   window.fetch = async (...args) => {
    if (args[0] !== '/api/playtest/stage')
     return fetchOriginal(...args);
    window.fetch = fetchOriginal;
    const response = await fetchOriginal(...args);
    await ready;
    return response;
   };
  })()`);
  const launchResult = await send('Runtime.evaluate', {
   expression: "document.getElementById('playtest').click()", userGesture: true,
  });
  assert.ok(!launchResult.exceptionDetails, launchResult.exceptionDetails?.exception?.description);
  const popup = await poll(() => playtestTarget, 'playtest tab').catch(async error => {
   throw new Error(error.message + ': ' + await text('message') + '\n' +
    JSON.stringify(await send('Target.getTargets', {}, null)));
  });
  await popup.ready;
  await evaluate('window.allowPlaytestNavigation()');
  if (openedTarget)
   assert.equal(popup.id, openedTarget, 'Playtest should reuse the named tab');
  openedTarget = popup.id;
  const gamePage = expression => evaluate(expression, popup.sessionId);
  const stagedID = await poll(() => gamePage(`location.pathname === '/playtest.html' &&
   window === window.top && new URLSearchParams(location.search).get('id') !== ${JSON.stringify(previousStage ?? '')} &&
   new URLSearchParams(location.search).get('id')`), 'staged playtest URL');
  assert.match(stagedID, /^[a-f0-9]{32}$/);
  assert.ok(await gamePage('window.safeHeadlessInput'), 'install input stubs before testing ' + game);
  previousStage = stagedID;
  const bundle = await evaluate(`fetch('/api/playtest/staged/${stagedID}').then(response => response.json())`);
  assert.equal(bundle.game, game);
  assert.match(bundle.descriptor, new RegExp('Unsaved ' + game));
  assert.ok(bundle.hog.length > 0);
  assert.equal(await evaluate("document.querySelector('#playtest-overlay, iframe') === null"), true);

  await poll(async () => {
   const status = await gamePage("document.querySelector('#playtest-status')?.textContent");
   assert.doesNotMatch(status || '', /could not start|stopped/);
   return gamePage(`!!(window.Module?.dxxGameplayActive && Module.canvas.width > 0 &&
    Module.FS.stat('/missions/editorpt.hog').size > 0)`);
  }, game + ' WASM gameplay', 300);
  await send('Page.bringToFront', {}, popup.sessionId);
  assert.deepEqual(await gamePage(`(() => {
   const {cockpit, musicVolume, musicType, mouseEnabled, kb30} = Module.dxxSettings;
   return {cockpit, musicVolume, musicType, mouseEnabled, forwardBinding: kb30,
    noMusic: Module.arguments.includes('-nomusic')};
  })()`), {cockpit: 2, musicVolume: 0, musicType: 0, mouseEnabled: 1, forwardBinding: 0x11, noMusic: true}, game);
  assert.equal(await gamePage('document.activeElement.id'), 'canvas');
  assert.equal(await gamePage(`(() => {
   const canvas = document.getElementById('canvas');
   canvas.addEventListener('keydown', event => { window.lastGameKey = event.code; });
   return document.hasFocus() && Module.keyboardListeningElement === canvas;
  })()`), true);
  const idleFace = await poll(() => gamePage('window.mineFace'), game + ' mine geometry');
  const nextFace = await poll(async () => {
   const face = await gamePage('window.mineFace');
   return face.frame > idleFace.frame + 2 && face;
  }, game + ' idle frames');
  const depths = face => face.vertices.filter((_, index) => index % 3 === 2);
  assert.deepEqual(depths(nextFace), depths(idleFace), game + ' idle ship holds its forward position');
  const forward = {code: 'KeyW', key: 'w', windowsVirtualKeyCode: 87};
  const initialDepths = depths(nextFace);
  await send('Input.dispatchKeyEvent', {type: 'keyDown', ...forward}, popup.sessionId);
  try {
   await poll(async () => {
    const face = await gamePage('window.mineFace');
    return face.vertices.length === nextFace.vertices.length &&
     depths(face).every((depth, index) => depth - initialDepths[index] > 0.25);
   }, game + ' ship moving under KeyW');
  } catch (error) {
   const state = await gamePage(`({
    keyHeld: Module._dxx_web_key_held(0x11),
    forwardBinding: Module.dxxWebSettings?.kb30,
    face: window.mineFace,
   })`);
   throw new Error(error.message + ': ' + JSON.stringify({initialDepths, ...state}));
  } finally {
   await send('Input.dispatchKeyEvent', {type: 'keyUp', ...forward}, popup.sessionId);
  }
  assert.equal(await gamePage('window.lastGameKey'), 'KeyW');
  const capture = await gamePage(`(() => {
   const canvas = document.getElementById('canvas');
   canvas.blur();
   const requests = window.pointerLockRequests || 0;
   canvas.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
   canvas.click();
   return {focus: document.activeElement.id, requested: window.pointerLockRequests > requests,
    wanted: Module.dxxPointerLockWanted, touch: !!Module.dxxTouchMode, locked: !!document.pointerLockElement};
  })()`);
  assert.deepEqual(capture, {focus: 'canvas', requested: true, wanted: true, touch: false, locked: false}, game);
  assert.equal(await gamePage(`(() => {
   const hint = document.getElementById('capture-hint');
   if (hint.hidden || !hint.textContent.includes('Click to capture mouse'))
    return false;
   Module.dxxOnPointerLockChange(true);
   const lockedHintHidden = hint.hidden;
   Module.dxxOnPointerLockChange(false);
   return lockedHintHidden && !hint.hidden;
  })()`), true);
  await gamePage(`(() => {
   const canvas = Module.canvas;
   Object.defineProperty(document, 'pointerLockElement', {configurable: true, value: canvas});
   document.dispatchEvent(new Event('pointerlockchange'));
  })()`);
  const unfired = await gamePage('window.mineFace.draws');
  const mouseButton = type => gamePage(`Module.canvas.dispatchEvent(new MouseEvent('${type}', {
   bubbles: true, button: 0, buttons: ${type === 'mousedown' ? 1 : 0},
  }))`);
  await mouseButton('mousedown');
  try {
   await poll(async () => (await gamePage('window.mineFace.draws')) > unfired,
    game + ' primary fire rendering projectiles');
  } finally {
   await mouseButton('mouseup');
  }
  const faceEdges = ({vertices}) => vertices.slice(3).map((value, index) => value - vertices[index % 3]);
  const beforeTurn = faceEdges(await gamePage('window.mineFace'));
  await poll(async () => {
   await gamePage(`Module.canvas.dispatchEvent(new MouseEvent('mousemove', {bubbles: true, movementX: 48}))`);
   const edges = faceEdges(await gamePage('window.mineFace'));
   return edges.length === beforeTurn.length &&
    edges.some((value, index) => Math.abs(value - beforeTurn[index]) > 0.1);
  }, game + ' ship turning under mouse movement', 30);
  // Clear the mock without synthesizing an unexpected unlock that would pause gameplay.
  await gamePage('delete document.pointerLockElement');
  if (game === 'd2') {
   await pressKey('Escape', 'Escape', 27, '', popup.sessionId);
   await poll(() => gamePage('!Module.dxxPointerLockWanted'), 'game menu');
   await pressKey('ArrowUp', 'ArrowUp', 38, '', popup.sessionId); // Wrap from Resume to Abort Game.
   await pressKey('Enter', 'Enter', 13, '\r', popup.sessionId);
   await poll(() => gamePage('!Module.dxxGameplayActive'), 'gameplay to end');
   await poll(() => gamePage("document.getElementById('playtest-status').textContent.includes('Playtest ended')"),
    'engine quit');
   await send('Target.closeTarget', {targetId: popup.id}, null);
  }
  await send('Page.bringToFront');
  assert.deepEqual(await editorState(), original);
  await click('delete');
  assert.ok((await text('checklist')).includes('Player Starts 1/8'));
 }

 await send('Emulation.setDeviceMetricsOverride', {width: 840, height: 560, deviceScaleFactor: 1, mobile: false});
 assert.ok(await evaluate(`document.documentElement.scrollWidth === innerWidth &&
  document.querySelector('#stats').getBoundingClientRect().bottom <= innerHeight`));
 await checkButtons();
 await send('Emulation.setDeviceMetricsOverride', {width: 640, height: 560, deviceScaleFactor: 1, mobile: false});
 await checkButtons();
 assert.deepEqual(errors, []);
 console.log('Editor layout, Ship Fly cursor, keyboard saves, geometry, D1/D2 map publication, session restore and WASM playtest flight passed.');
} finally {
 clearTimeout(deadline);
 cleanup();
}
