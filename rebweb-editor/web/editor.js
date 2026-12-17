(() => {
 'use strict';

 const $ = id => document.getElementById(id);
 const {Mine, createStarterMine, createPrefab, fromParsedLevel, isStart, SPECIALS, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE,
  WALL_OPTIONS, TRIGGER_KINDS, PREFAB_OPTIONS, SIDE_VERTS, emptyTextureIndex, triggerKindOf, triggerLabel, sideCenterPoint} = window.RebwebMapModel;
 const RebwebLight = window.RebwebLight;
 const {Camera, vec, sub, dot, cross, unit, rotate} = window.RebwebCamera;
 const {pick, selectionIndices, transformGizmo, pickGizmo, gizmoEdit} = window.RebwebPick;
 const parser = window.DxxMapParser;
 const canvas = $('viewport');
 const dialog = $('map-dialog');
 const prefabDialog = $('prefab-dialog');
 const textureDialog = $('texture-dialog');
 const cubeModal = $('cube-modal');
 const textureViewport = $('texture-viewport');
 const badge = $('snap-badge');
 const toast = $('toast');
 const keys = new Set();
 const modeButtons = [...document.querySelectorAll('[data-mode]')];
 const transformButtons = [...document.querySelectorAll('[data-transform]')];
 const shipKeys = new Set(['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyQ', 'KeyE', 'Space',
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
 const slugPattern = /^[a-z0-9_-]{1,32}$/;
 const limits = {cubes: 900, starts: 8};
 const geometryButtons = ['join-sides', 'join-points', 'split-cube', 'disconnect-side'];
 const axes = ['x', 'y', 'z'];
 let mine = createStarterMine('d2');
 let camera = new Camera();
 let renderer;
 let slug = '';
 let mode = 'cube';
 let transform = 'select';
 let selection = {mode, segment: 0, side: 2};
 let busy = false;
 let drag;
 let joining;
 let preview;
 let drawPending = false;
 let previousFrame = 0;
 const sessionKey = 'rebweb-editor.session.v1';
 let sessionTimer;
 let toastTimer;
 let shipShift = false;
 let orbitShift = false;
 let inspectorGame;
 let textureTool = 'select';
 let paintSlot = 'primary';
 let paintTextures = {primary: 1, secondary: null};
 let textureBrowserLayer = 'primary';
 let textureBrowserLimit = 120;
 let textureRenderer = null;
 let textureCamera = null;
 let cubeModalCube = -1;
 let cubeModalTab = 'textures';
 let cubeModalRestore = null;
 const CUBE_TABS = Object.freeze(['textures', 'lighting', 'triggers', 'walls']);
 let textureDrag = null;
 let textureDrawPending = false;
 let lastZoomStatus = null;
 let activeTrigger = -1;
 let linkingTrigger = false;
 let triggerGame = null;
 let multiSelection = new Set();
 let clipboardTemplate = null;
 let boxSelecting = false;
 let boxDrag = null;
 let uvFormApplied = {shiftU: 0, shiftV: 0, scaleU: 1, scaleV: 1};
 let uvFormSide = '';
 const UV_DEFAULTS = Object.freeze({shiftU: 0, shiftV: 0, scaleU: 1, scaleV: 1});
 const textureData = {key: '', textures: null, pending: false, attempted: false, noticeShown: false};

 function saveSession() {
  clearTimeout(sessionTimer);
  try {
   localStorage.setItem(sessionKey, JSON.stringify({
    slug, mine: mine.sessionState(), camera: camera.sessionState(), mode, transform, selection,
    display: $('display').value, grid: $('grid').value, hideConnected: $('hide-connected').checked,
    insideOnly: $('inside-only').checked, sprites: $('sprites').checked,
    viewLabel: $('view-label').textContent,
    cubeModal: {
     open: !cubeModal.hidden, tab: cubeModalTab, cube: cubeModalCube,
     camera: !cubeModal.hidden && textureCamera ? textureCamera.sessionState() : null,
     paintSlot, paintTextures: {...paintTextures}, activeTrigger,
    },
   }));
   return true;
  } catch {
   // Avoid reopening a stale snapshot after a write fails.
   try { localStorage.removeItem(sessionKey); } catch {}
   return false;
  }
 }

 function queueSessionSave() {
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(saveSession, 250);
 }

 function restoreSelection(saved, restored, activeMode) {
  if (!saved || (saved.mode !== activeMode && !(activeMode === 'object' && saved.mode === 'cube')))
   return null;
  if (saved.mode === 'object') {
   const object = Number.isInteger(saved.object) && restored.objects[saved.object];
   return object ? {mode: saved.mode, object: saved.object, segment: object.segnum} : null;
  }
  if (!restored.segments.length || !Number.isInteger(saved.segment) || !Number.isInteger(saved.side))
   return null;
  const segment = Math.max(0, Math.min(restored.segments.length - 1, saved.segment));
  const side = Math.max(0, Math.min(5, saved.side));
  const selected = {mode: saved.mode, segment, side};
  if (saved.mode === 'edge') {
   if (!Array.isArray(saved.edge) || saved.edge.length !== 2)
    return null;
   selected.edge = saved.edge;
  }
  if (saved.mode === 'vertex')
   selected.vertex = saved.vertex;
  const required = {edge: 2, vertex: 1}[saved.mode];
  return required && selectionIndices(restored, selected).length !== required ? null : selected;
 }

 function restoreSession() {
  camera.frame(mine.vertices);
  try {
   const saved = JSON.parse(localStorage.getItem(sessionKey));
   if (!saved)
    return;
   const restoredMine = Mine.fromSession(saved.mine);
   const restoredCamera = Camera.fromSession(saved.camera);
   const restoredMode = modeButtons.some(button => button.dataset.mode === saved.mode) ? saved.mode : mode;
   selection = restoreSelection(saved.selection, restoredMine, restoredMode);
   multiSelection = new Set(selection && selection.mode !== 'object' && selection.segment !== undefined
    ? [selection.segment] : []);
   mine = restoredMine;
   camera = restoredCamera;
   mode = restoredMode;
   slug = typeof saved.slug === 'string' && slugPattern.test(saved.slug) ? saved.slug : '';
   if (transformButtons.some(button => button.dataset.transform === saved.transform))
    transform = saved.transform;
   $('hide-connected').checked = saved.hideConnected === true;
   $('inside-only').checked = saved.insideOnly === true;
   $('sprites').checked = saved.sprites === true;
   for (const id of ['display', 'grid']) {
    const control = $(id);
    if ([...control.options].some(option => option.value === saved[id]))
     control.value = saved[id];
   }
   $('view-label').textContent = camera.mode === 'ship' ? 'Ship Fly'
    : /^[+-][XYZ] axis$/.test(saved.viewLabel) ? saved.viewLabel : 'Perspective';
   const modal = saved.cubeModal;
   if (modal && typeof modal === 'object') {
    if (CUBE_TABS.includes(modal.tab))
     cubeModalTab = modal.tab;
    if (modal.paintSlot === 'primary' || modal.paintSlot === 'secondary')
     paintSlot = modal.paintSlot;
    if (modal.paintTextures && typeof modal.paintTextures === 'object') {
     if (Number.isInteger(modal.paintTextures.primary) && modal.paintTextures.primary >= 0 &&
         modal.paintTextures.primary <= 0x3fff)
      paintTextures.primary = modal.paintTextures.primary;
     const secondary = modal.paintTextures.secondary;
     if (secondary === null || (Number.isInteger(secondary) && secondary >= 0 && secondary <= 0x3fff))
      paintTextures.secondary = secondary;
    }
    if (Number.isInteger(modal.activeTrigger) && modal.activeTrigger >= 0 &&
        modal.activeTrigger < restoredMine.triggers.length)
     activeTrigger = modal.activeTrigger;
    if (modal.open) {
     const segment = Number.isInteger(modal.cube) && restoredMine.segments[modal.cube] ? modal.cube :
      selection && Number.isInteger(selection.segment) && restoredMine.segments[selection.segment] ?
       selection.segment : -1;
     if (segment >= 0)
      cubeModalRestore = {cube: segment, camera: modal.camera && typeof modal.camera === 'object' ?
       modal.camera : null};
    }
   }
  } catch {
   // Keep the starter mine when storage is unavailable or invalid.
  }
 }

 function message(text, error = false) {
  $('message').textContent = text;
  $('message').toggleAttribute('data-error', error);
  $('map-error').textContent = dialog.open && error ? text : '';
 }

 function saveNotice(text, error = false) {
  message(text, error);
  clearTimeout(toastTimer);
  toast.dataset.kind = error ? 'error' : 'ok';
  toast.textContent = text;
  (dialog.open ? dialog : document.body).append(toast);
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, error ? 4000 : 3000);
 }

 function attempt(action) {
  try {
   action();
  } catch (error) {
   message(error.message, true);
  }
 }

 function wireframe() {
  return $('display').value === 'wireframe';
 }

 const gizmo = $('gizmo');
 const axisWidgets = new Map();
 const axisColors = {X: '#e78189', Y: '#87ce88', Z: '#7baef3'};
 for (const {label} of camera.gizmo()) {
  const spoke = document.createElement('span');
  spoke.className = 'gizmo-spoke';
  spoke.style.background = axisColors[label[1]];
  const button = document.createElement('button');
  button.textContent = label;
  button.title = 'View from ' + label;
  button.style.background = axisColors[label[1]];
  button.onclick = () => {
   camera.snapAxis(label);
   $('view-label').textContent = label + ' axis';
   queueSessionSave();
   canvas.focus({preventScroll: true});
   scheduleDraw();
  };
  gizmo.append(spoke, button);
  axisWidgets.set(label, {spoke, button});
 }

 function updateGizmo() {
  gizmo.hidden = camera.mode === 'ship';
  if (gizmo.hidden)
   return;
  const axes = camera.gizmo();
  // Spread nearly coincident endpoints so the rear axis stays clickable.
  const positions = axes.map(({x, y, depth}) => ({
   x: x * 38 + (Math.hypot(x, y) < .32 ? Math.sign(depth) * 13 : 0), y: y * 38,
  }));
  for (let pass = 0; pass < 4; pass++) {
   for (let i = 0; i < positions.length; i++) {
    for (let j = 0; j < i; j++) {
     const a = positions[i];
     const b = positions[j];
     const dx = a.x - b.x;
     const dy = a.y - b.y;
     const distance = Math.hypot(dx, dy);
     if (distance >= 24)
      continue;
     const shift = (24 - distance) / 2;
     const x = distance ? dx / distance * shift : shift;
     const y = distance ? dy / distance * shift : 0;
     a.x += x;
     a.y += y;
     b.x -= x;
     b.y -= y;
    }
   }
  }
  axes.forEach(({label, depth}, index) => {
   const {x, y} = positions[index];
   const {spoke, button} = axisWidgets.get(label);
   spoke.style.cssText = 'left:53px;top:53px;background:' + axisColors[label[1]] +
    ';width:' + Math.hypot(x, y) + 'px;transform:rotate(' + Math.atan2(y, x) + 'rad)';
   button.style.left = 53 + x + 'px';
   button.style.top = 53 + y + 'px';
   button.style.zIndex = index + 1;
   button.style.opacity = depth < -.1 ? .67 : 1;
  });
 }

 function scheduleDraw() {
  if (drawPending)
   return;
  drawPending = true;
  requestAnimationFrame(time => {
   drawPending = false;
   const dt = previousFrame ? Math.min(.05, (time - previousFrame) / 1000) : 0;
   const flying = camera.mode === 'ship' && keys.size > 0;
   const orbitMoving = camera.mode === 'orbit' &&
    (keys.has('KeyW') || keys.has('KeyS') || keys.has('KeyA') || keys.has('KeyD') ||
     keys.has('KeyZ') || keys.has('KeyX'));
   if (flying)
    camera.fly(keys, dt, shipShift);
   else if (orbitMoving)
    camera.moveOrbit(keys, dt, orbitShift);
   const animating = flying || orbitMoving;
   if (animating)
    queueSessionSave();
   previousFrame = animating ? time : 0;
   renderer?.draw(camera, currentGizmo(preview || mine), drag?.handle?.key);
   drawStartLabels(preview || mine);
   updateGizmo();
   updateZoomStatus();
   if (animating)
    scheduleDraw();
  });
 }

 function drawStartLabels(displayed) {
  const labels = $('object-labels');
  const {clientWidth: width, clientHeight: height} = canvas;
  const visible = [];
  if (mode === 'object' && width && height) {
   for (const object of displayed.objects.filter(isStart)) {
    const offset = sub(object.pos, camera.eye);
    const depth = dot(offset, camera.forward);
    if (depth <= .08)
     continue;
    const factor = height / (2 * depth * camera.tanHalfFov);
    const label = document.createElement('span');
    label.textContent = object.id;
    label.style.left = width / 2 + dot(offset, camera.right) * factor + 'px';
    label.style.top = height / 2 - dot(offset, camera.up) * factor + 'px';
    visible.push(label);
   }
  }
  labels.replaceChildren(...visible);
 }

 function syncPlacementOptions() {
  if (inspectorGame === mine.game)
   return;
  inspectorGame = mine.game;
  const special = $('segment-special');
  special.replaceChildren(...SPECIALS.filter(([id]) => mine.game === 'd2' || id < 5)
   .map(([id, name]) => new Option(name, id)));
  const placement = $('object-type');
  placement.replaceChildren(new Option('Player Start', '4'), new Option('Reactor / Control Center', '9'));
  for (const {label, powerups} of powerupGroups()) {
   const group = Object.assign(document.createElement('optgroup'), {label});
   group.append(...powerups.map(({id, label: name}) => new Option(name, '7:' + id)));
   placement.append(group);
  }
  $('wall-kind').replaceChildren(...WALL_OPTIONS
   .filter(option => !option.games || option.games.includes(mine.game))
   .map(option => new Option(option.label, option.id)));
  $('trigger-kind').replaceChildren(...TRIGGER_KINDS
   .filter(kind => kind[mine.game])
   .map(kind => new Option(kind.label, kind.id)));
  for (const button of document.querySelectorAll('#prefab-actions [data-prefab]')) {
   const available = mine.game === 'd2' || !button.dataset.prefab.startsWith('ctf');
   button.hidden = !available;
   button.disabled = !available;
  }
 }

 function powerupGroups() {
  const groups = new Map([
   ['primary', 'Primary weapons'], ['secondary', 'Secondary weapons'], ['defensive', 'Shields / Energy / Ammo'],
   ['special', 'Cloak / Invulnerability / Specials'], ['flag', 'Flags'], ['key', 'Keys'],
  ].map(([key, label]) => [key, {label, powerups: []}]));
  for (let id = 0; id <= 47; id++) {
   const {key, label} = parser.powerupInfo(mine.game, id);
   groups.get(id >= 46 && key === 'key' ? 'flag' : key)?.powerups.push({id, label});
  }
  return [...groups.values()].filter(group => group.powerups.length);
 }

 function canExtrude() {
  if (!selection || selection.mode === 'object' || mine.segments.length >= limits.cubes)
   return false;
  const cube = mine.segments[selection.segment];
  return cube.children[selection.side] === SEGMENT_NONE && cube.sides[selection.side].wall === WALL_NONE;
 }

 function objectLabel(object) {
  return isStart(object) ? 'Player ' + object.id : object.type === 7
   ? parser.powerupInfo(mine.game, object.id).label : parser.OBJECT_TYPE_NAMES[object.type] || 'Object';
 }

 // Powerups use sprites decoded from the local retail data; starts and reactors have no sprite, so they get a glyph.
 const objectGlyphs = {
  start: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M12 2 21 21 12 17 3 21Z" fill="#7fd1ff" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>'),
  reactor: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="#a33" stroke="#fff" stroke-width="1.5"/><circle cx="12" cy="12" r="4" fill="#ffd166"/></svg>'),
 };
 const powerupSprites = {};

 function sprites(game) {
  if (!powerupSprites[game]) {
   powerupSprites[game] = {};
   RebwebSprites.loadPowerupIcons(game).then(urls => {
    powerupSprites[game] = urls;
    if (mine.game === game)
     syncCubeObjects();
   });
  }
  return powerupSprites[game];
 }

 function objectIcon(object) {
  return iconElement(isStart(object) ? objectGlyphs.start : object.type === 9 ? objectGlyphs.reactor
   : object.type === 7 ? sprites(mine.game)[object.id] : null);
 }

 function iconElement(src) {
  return Object.assign(document.createElement(src ? 'img' : 'span'), {className: 'icon', alt: '', ...(src && {src})});
 }

 // A native <select> cannot show images, so powerups use a small popup list with their sprites.
 let closePicker = null;
 let restoreFocus = -1;

 function powerupPicker(object, index, disabled) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'picker';
  button.disabled = disabled;
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-label', 'Powerup type');
  button.append(iconElement(sprites(mine.game)[object.id]),
   Object.assign(document.createElement('span'), {className: 'label', textContent: objectLabel(object)}),
   Object.assign(document.createElement('span'), {className: 'caret', textContent: '▾'}));
  button.onclick = () => {
   const reopen = !closePicker;
   closePicker?.();
   if (!reopen)
    return;
   const list = document.createElement('div');
   list.className = 'picker-list';
   list.setAttribute('role', 'listbox');
   for (const {label, powerups} of powerupGroups()) {
    list.append(Object.assign(document.createElement('div'), {className: 'group', textContent: label}));
    for (const {id, label: name} of powerups) {
     const option = document.createElement('button');
     option.type = 'button';
     option.setAttribute('role', 'option');
     option.setAttribute('aria-selected', String(id === object.id));
     option.append(iconElement(sprites(mine.game)[id]), name);
     option.onclick = () => {
      closePicker();
      attempt(() => {
       mine.setObjectId(index, id);
       restoreFocus = index;
       message('Changed to ' + name + '.');
       refresh();
      });
     };
     list.append(option);
    }
   }
   const close = () => {
    closePicker = null;
    list.remove();
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('scroll', scrolled, true);
    window.removeEventListener('resize', close);
   };
   const scrolled = event => { if (!list.contains(event.target)) close(); };
   const outside = event => { if (!list.contains(event.target) && !button.contains(event.target)) close(); };
   list.onkeydown = event => {
    const options = [...list.querySelectorAll('[role=option]')];
    const step = {ArrowDown: 1, ArrowUp: -1}[event.key];
    if (step) {
     options[(options.indexOf(document.activeElement) + step + options.length) % options.length].focus();
    } else if (event.key === 'Escape') {
     close();
     button.focus();
    } else {
     return;
    }
    event.preventDefault();
    event.stopPropagation();
   };
   closePicker = close;
   document.body.append(list);
   const rect = button.getBoundingClientRect();
   const below = innerHeight - rect.bottom - 8, above = rect.top - 8;
   const up = below < 220 && above > below;
   Object.assign(list.style, {
    left: Math.max(4, Math.min(rect.left, innerWidth - Math.max(rect.width, 220) - 4)) + 'px', width: Math.max(rect.width, 220) + 'px', maxHeight: Math.min(340, up ? above : below) + 'px',
    ...(up ? {bottom: innerHeight - rect.top + 2 + 'px'} : {top: rect.bottom + 2 + 'px'}),
   });
   list.querySelector('[aria-selected=true]')?.focus({preventScroll: true});
   document.addEventListener('pointerdown', outside, true);
   window.addEventListener('scroll', scrolled, true);
   window.addEventListener('resize', close);
  };
  return button;
 }

 function syncCubeObjects() {
  const segment = selection?.segment;
  const section = $('cube-objects');
  section.hidden = !mine.segments[segment];
  if (section.hidden)
   return;
  const entries = mine.objects.map((object, index) => ({object, index})).filter(({object}) => object.segnum === segment);
  $('cube-objects-title').textContent = 'Objects in Cube ' + (segment + 1) + ' (' + entries.length + ')';
  const rows = entries.map(({object, index}) => {
   const locked = busy || camera.mode === 'ship';
   const selectObject = () => {
    cancelInteraction();
    mode = 'object';
    multiSelection = new Set();
    selection = {mode, object: index, segment};
    refresh();
   };
   let control;
   if (object.type === 7) {
    control = powerupPicker(object, index, locked);
   } else {
    control = document.createElement('button');
    control.type = 'button';
    control.textContent = objectLabel(object);
    control.onclick = selectObject;
   }
   control.disabled = locked;
   control.setAttribute('aria-current', String(selection.mode === 'object' && selection.object === index));
   const remove = document.createElement('button');
   remove.type = 'button';
   remove.className = 'remove';
   remove.textContent = '×';
   remove.title = remove.ariaLabel = 'Remove ' + objectLabel(object);
   remove.disabled = locked;
   remove.onclick = () => attempt(() => {
    cancelInteraction();
    mine.deleteObject(index);
    if (selection.mode === 'object')
     selection = selection.object === index ? {mode: 'cube', segment, side: 2}
      : selection.object > index ? {...selection, object: selection.object - 1} : selection;
    if (selection.mode !== 'object')
     multiSelection = new Set([selection.segment]);
    message('Removed object.');
    refresh();
   });
   const item = document.createElement('li');
   item.dataset.index = index;
   item.append(...(object.type === 7 ? [] : [objectIcon(object)]), control, remove);
   return item;
  });
  if (!rows.length)
   rows.push(Object.assign(document.createElement('li'), {textContent: 'No objects in this cube.'}));
  closePicker?.();
  $('cube-object-list').replaceChildren(...rows);
  if (restoreFocus >= 0)
   $('cube-object-list').querySelector('[data-index="' + restoreFocus + '"] .picker')?.focus({preventScroll: true});
  restoreFocus = -1;
 }

 function syncWallInspector(disabled) {
  const section = $('wall-inspector');
  const active = selection?.mode === 'side' && mine.segments[selection.segment];
  section.hidden = !active;
  $('wall-side-empty').hidden = !!active;
  if (!active)
   return;
  const side = mine.segments[selection.segment].sides[selection.side];
  const info = mine.wallInfo(selection.segment, selection.side);
  const kind = $('wall-kind');
  kind.querySelector('[data-imported]')?.remove();
  if (![...kind.options].some(option => option.value === info.kind)) {
   const option = new Option('Imported wall (type ' + info.wall.type + ')', info.kind);
   option.dataset.imported = '';
   option.disabled = true;
   kind.append(option);
  }
  kind.value = info.kind;
  kind.disabled = disabled;
  const door = info.kind === 'door';
  $('wall-door-options').hidden = !door;
  if (door) {
   $('wall-key').value = info.key;
   $('wall-auto').checked = info.auto;
   $('wall-locked').checked = info.locked;
  }
  for (const id of ['wall-key', 'wall-auto', 'wall-locked'])
   $(id).disabled = disabled || !door;
  $('remove-wall').disabled = disabled || info.kind === 'none';
  const wallIndex = side.wall !== WALL_NONE && mine.walls[side.wall] ? side.wall : -1;
  $('wall-info').textContent = info.wall
   ? 'Wall ' + (wallIndex + 1) + ' · ' + info.label + (info.wall.trigger !== undefined && info.wall.trigger !== 0xff
    ? ' · Trigger ' + (info.wall.trigger + 1) : '')
   : 'No wall on this side. Select a wall type to block this connected face.';
 }

 const TEXTURE_MAX = 0x3fff;

 function textureIndexLabel(index) {
  if (index === null || index === undefined || index === 0xffff)
   return 'None';
  const textures = textureData.textures;
  if (!textures || index < 0 || index >= textures.count)
   return 'Texture ' + index;
  const name = textures.names?.[index];
  const frame = textures.frames?.[index];
  return (name ? name + (frame ? ' #' + frame : '') : 'Texture') + ' (#' + index + ')';
 }

 function textureName(index) {
  const label = textureIndexLabel(index);
  return label.replace(/ \(#\d+\)$/, '');
 }

 function drawTexturePreview(target, index) {
  const ctx = target.getContext('2d');
  ctx.clearRect(0, 0, target.width, target.height);
  const textures = textureData.textures;
  if (!textures || index === null || index === undefined || index === 0xffff || index < 0 || index >= textures.count)
   return;
  const {size} = textures;
  if (target.width !== size || target.height !== size) {
   target.width = size;
   target.height = size;
  }
  const offset = index * size * size * 4;
  const pixels = new Uint8ClampedArray(textures.rgba.subarray(offset, offset + size * size * 4));
  ctx.putImageData(new ImageData(pixels, size, size), 0, 0);
 }

 function textureMatchesCategory(textures, index, category) {
  if (category === 'all')
   return true;
  const name = (textures.names?.[index] || '').toLowerCase();
  const frame = textures.frames?.[index] || 0;
  const flags = textures.flags?.[index] || 0;
  const transparent = !!textures.transparent?.[index];
  const animated = !!textures.animated?.[index];
  const sign = /^(exit|arw|secretdr|bluegoal|redgoal|mntr|ctrl)/.test(name);
  if (category === 'doors')
   return name.startsWith('door');
  if (category === 'lights')
   return name.startsWith('ceil') || name.startsWith('glow') || name === 'empty';
  if (category === 'grates')
   return transparent && !name.startsWith('door');
  if (category === 'signs')
   return sign || (flags & 0x18) !== 0;
  if (category === 'animated')
   return animated || frame > 0;
  if (category === 'walls')
   return !name.startsWith('door') && !name.startsWith('ceil') && !name.startsWith('glow') &&
    name !== 'empty' && !sign && !(flags & 0x18);
  return true;
 }

 function textureMatchesQuery(textures, index, query) {
  if (!query)
   return true;
  const haystack = ((textures.names?.[index] || '') + ' ' + (textures.frames?.[index] || 0) + ' #' + index).toLowerCase();
  return query.split(/\s+/).filter(Boolean).every(token => haystack.includes(token));
 }

 function textureTile(index) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'texture-tile';
  button.dataset.index = index === null ? 'none' : String(index);
  const preview = document.createElement('canvas');
  preview.width = preview.height = 64;
  if (index !== null)
   drawTexturePreview(preview, index);
  const label = document.createElement('span');
  label.textContent = index === null ? 'None' : textureName(index);
  button.title = index === null ? 'No secondary overlay' : textureIndexLabel(index);
  button.setAttribute('aria-selected', String(paintTextures[textureBrowserLayer] === index));
  button.append(preview, label);
  button.onclick = () => chooseTexture(index);
  return button;
 }

 function updateTextureBrowser() {
  const status = $('texture-browser-status');
  const grid = $('texture-grid');
  const more = $('texture-more');
  grid.replaceChildren();
  const textures = ensureTextures();
  if (!textures) {
   status.textContent = textureData.pending ? 'Loading textures…'
    : 'Textures need Descent game data: start the editor with -d1-retail-dir / -d2-retail-dir.';
   more.hidden = true;
   return;
  }
  const category = $('texture-category').value;
  const query = $('texture-search').value.trim().toLowerCase();
  const matches = [];
  for (let index = 0; index < textures.count; index++)
   if (textureMatchesCategory(textures, index, category) && textureMatchesQuery(textures, index, query))
    matches.push(index);
  const shown = matches.slice(0, textureBrowserLimit);
  const fragment = document.createDocumentFragment();
  if (textureBrowserLayer === 'secondary' && !query)
   fragment.append(textureTile(null));
  for (const index of shown)
   fragment.append(textureTile(index));
  grid.append(fragment);
  if (!matches.length) {
   status.textContent = 'No textures match this filter.';
  } else {
   status.textContent = 'Showing ' + shown.length + ' of ' + matches.length + ' textures' +
    (query ? ' matching "' + query + '"' : '') + '.';
  }
  more.hidden = shown.length >= matches.length;
 }

 function openTextureBrowser(layer, fromSwatch = false) {
  if (busy || camera.mode === 'ship')
   return;
  if (layer === 'primary' || layer === 'secondary')
   paintSlot = layer;
  $('paint-slot').value = paintSlot;
  if (fromSwatch && selection?.mode === 'side' && mine.segments[selection.segment]) {
   const side = mine.segments[selection.segment].sides[selection.side];
   if (paintSlot === 'primary')
    paintTextures.primary = side.tmap;
   else
    paintTextures.secondary = side.tmap2 !== undefined && side.tmap2 !== 0xffff ? side.tmap2 & 0x3fff : null;
  }
  textureBrowserLayer = paintSlot;
  $('texture-dialog-title').textContent = 'Texture Browser — ' + (paintSlot === 'primary' ? 'Primary' : 'Secondary');
  textureBrowserLimit = 120;
  updateTextureBrowser();
  if (!textureDialog.open)
   textureDialog.showModal();
  $('texture-search').focus({preventScroll: true});
 }

 function chooseTexture(index) {
  if (busy)
   return;
  const layer = textureBrowserLayer;
  paintSlot = layer;
  paintTextures[layer] = index;
  message('Selected ' + (index === null ? 'None' : textureIndexLabel(index)) + ' for ' + layer + ' painting.');
  textureDialog.close();
  refresh();
 }

 function setTextureTool(tool) {
  if (busy || camera.mode === 'ship')
   return;
  cancelInteraction();
  textureTool = textureTool === tool ? 'select' : tool;
  message(textureTool === 'eyedropper' ? 'Click a face to sample its texture.' : 'Texture tool canceled.');
  refresh();
 }

 function paintCurrentSide() {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side' || !mine.segments[selection.segment])
   return;
  const layer = paintSlot;
  const index = paintTextures[layer];
  attempt(() => {
   if (mine.paintTexture(selection.segment, selection.side, layer, index))
    message('Painted ' + (layer === 'primary' ? 'primary ' : 'secondary ') +
     (index === null ? 'None' : textureIndexLabel(index)) + '.');
  });
  refresh();
 }

 function paintAllSides() {
  if (busy || camera.mode === 'ship' || !mine.segments[cubeModalCube])
   return;
  const layer = paintSlot;
  const index = paintTextures[layer];
  attempt(() => {
   const count = mine.paintTextureAll(cubeModalCube, layer, index);
   if (count)
    message('Painted ' + (layer === 'primary' ? 'primary ' : 'secondary ') +
     (index === null ? 'None' : textureIndexLabel(index)) + ' on ' + count +
     ' side' + (count === 1 ? '' : 's') + '.');
   else
    message('All paintable sides already use that ' + layer + ' texture.');
  });
  refresh();
 }

 function applyUVAction(action, success) {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side')
   return;
  attempt(() => {
   const result = action(selection.segment, selection.side);
   if (result)
    message(typeof success === 'function' ? success(result) : success);
  });
  refresh();
 }

 function sideIsOpen(segment, sideIdx) {
  const child = segment.children[sideIdx];
  return child !== SEGMENT_NONE && child !== SEGMENT_EXIT && segment.sides[sideIdx].wall === WALL_NONE;
 }

 function sideHasTexture(segment, sideIdx) {
  const side = segment.sides[sideIdx];
  return !sideIsOpen(segment, sideIdx) && side.tmap !== undefined && side.tmap !== 0xffff;
 }

 function uvFormValues() {
  const read = (id, fallback) => {
   const raw = $(id).value.trim();
   if (raw === '')
    return fallback;
   const value = Number(raw);
   if (!Number.isFinite(value))
    throw new RangeError('UV shift and scale values must be numbers.');
   return value;
  };
  return {
   shiftU: read('uv-shift-u', 0), shiftV: read('uv-shift-v', 0),
   scaleU: read('uv-scale-u', 1), scaleV: read('uv-scale-v', 1),
  };
 }

 function resetUVForm() {
  $('uv-form').reset();
  uvFormApplied = {...UV_DEFAULTS};
 }

 function applyUVForm() {
  const values = uvFormValues();
  const previous = uvFormApplied;
  const changed = mine.adjustUV(selection.segment, selection.side, {
   shiftU: values.shiftU - previous.shiftU,
   shiftV: values.shiftV - previous.shiftV,
   scaleU: values.scaleU / previous.scaleU,
   scaleV: values.scaleV / previous.scaleV,
  });
  uvFormApplied = {...values};
  return changed;
 }

 function cubeModalTargetSegment() {
  if (selection && Number.isInteger(selection.segment) && mine.segments[selection.segment])
   return selection.segment;
  if (!cubeModal.hidden && mine.segments[cubeModalCube])
   return cubeModalCube;
  return -1;
 }

 function cubeModalMine() {
  const source = mine.segments[cubeModalCube];
  if (!source)
   return null;
  const displayed = Object.create(mine);
  displayed.objects = [];
  displayed.segments = [{
   ...source, index: 0,
   verts: source.verts.slice(), children: Array(6).fill(SEGMENT_NONE),
   sides: source.sides.map((side, index) => {
    const copy = {...side};
    copy.previewOpen = sideIsOpen(source, index);
    if (!sideHasTexture(source, index)) {
     copy.tmap = 0xffff;
     copy.tmap2 = 0xffff;
    }
    return copy;
   }),
  }];
  return displayed;
 }

 function ensureTextureRenderer() {
  if (textureRenderer)
   return true;
  try {
   textureRenderer = new window.RebwebRenderer(textureViewport);
   if (textureData.textures)
    textureRenderer.setTextures(textureData.key, textureData.textures);
   return true;
  } catch (error) {
   textureRenderer = null;
   message(error.message, true);
   return false;
  }
 }

 function resetCubeModalCamera() {
  const segment = mine.segments[cubeModalCube];
  if (!segment) {
   textureCamera = null;
   return;
  }
  const modalCamera = new Camera();
  modalCamera.setBasis(camera.forward, camera.up);
  modalCamera.frame(segment.verts.map(index => mine.vertices[index]));
  textureCamera = modalCamera;
 }

 function scheduleTextureDraw() {
  if (cubeModal.hidden || textureDrawPending)
   return;
  textureDrawPending = true;
  requestAnimationFrame(() => {
   textureDrawPending = false;
   drawCubeModal();
  });
 }

 function drawCubeModal() {
  if (cubeModal.hidden || !textureRenderer || !textureCamera)
   return;
  const displayed = cubeModalMine();
  if (!displayed)
   return;
  const modalSelection = selection?.mode === 'side' && selection.segment === cubeModalCube &&
   mine.segments[selection.segment] ? {mode: 'side', segment: 0, side: selection.side} : null;
  textureRenderer.update(displayed, modalSelection, false, 'side', new Set(), true, 'textured', true, false);
  textureRenderer.draw(textureCamera, null, undefined);
 }

 function openCubeModal(options = {}) {
  if (busy)
   return;
  const target = Number.isInteger(options.cube) && mine.segments[options.cube] ?
   options.cube : cubeModalTargetSegment();
  if (target < 0) {
   message('Select a cube or side first.', true);
   return;
  }
  cubeModalCube = target;
  textureTool = 'select';
  textureDrag = null;
  cubeModal.hidden = false;
  if (!ensureTextureRenderer()) {
   cubeModal.hidden = true;
   return;
  }
  textureCamera = null;
  if (options.camera) {
   try {
    textureCamera = Camera.fromSession(options.camera);
   } catch {
    textureCamera = null;
   }
  }
  if (!textureCamera)
   resetCubeModalCamera();
  $('edit-cube').setAttribute('aria-expanded', 'true');
  refresh();
  scheduleTextureDraw();
 }

 function closeCubeModal() {
  if (cubeModal.hidden)
   return;
  cubeModal.hidden = true;
  textureDrag = null;
  $('edit-cube').setAttribute('aria-expanded', 'false');
  refresh();
 }

 function faceDirectionLabel(segIdx, sideIdx) {
  const segment = mine.segments[segIdx];
  if (!segment || !Array.isArray(SIDE_VERTS[sideIdx]))
   return '';
  const [a, b, c, d] = SIDE_VERTS[sideIdx].map(slot => mine.vertices[segment.verts[slot]]);
  const normal = unit(cross(sub(c, a), sub(b, d)));
  const axis = ['x', 'y', 'z'].reduce((best, key) =>
   Math.abs(normal[key]) > Math.abs(normal[best]) ? key : best, 'x');
  const sign = normal[axis] >= 0 ? '+' : '-';
  const label = sign + axis.toUpperCase();
  return axis === 'y' ? label + (sign === '+' ? ' (Top)' : ' (Bottom)') : label;
 }

 function syncCubeModalSelection() {
  const info = $('cube-modal-selection');
  const segment = mine.segments[cubeModalCube];
  if (!segment) {
   info.textContent = '';
   info.removeAttribute('title');
   return;
  }
  if (selection?.mode === 'side' && selection.segment === cubeModalCube && mine.segments[selection.segment]) {
   const sideIdx = selection.side;
   const vertices = SIDE_VERTS[sideIdx].map(slot => segment.verts[slot] + 1);
   const wall = mine.wallInfo(cubeModalCube, sideIdx);
   const child = segment.children[sideIdx];
   const state = wall.kind !== 'none' ? 'Wall: ' + wall.label
    : child === SEGMENT_EXIT ? 'Exit'
    : child >= 0 && child < mine.segments.length ? 'Open portal'
    : 'Outer face';
   info.textContent = 'Cube ' + (cubeModalCube + 1) + ' · Side ' + (sideIdx + 1) +
    ' (' + faceDirectionLabel(cubeModalCube, sideIdx) + ') · Vertices ' + vertices.join(', ') +
    ' · ' + state;
   info.title = 'Face corners in side order: ' + vertices.join(', ');
  } else {
   info.textContent = 'Cube ' + (cubeModalCube + 1) + ' · No side selected — click a face in the preview or switch to Side mode.';
   info.removeAttribute('title');
  }
 }

 function syncCubeModal(disabled) {
  for (const button of document.querySelectorAll('[data-cube-tab]')) {
   const selected = button.dataset.cubeTab === cubeModalTab;
   button.setAttribute('aria-selected', String(selected));
   button.tabIndex = selected ? 0 : -1;
  }
  for (const panel of document.querySelectorAll('[data-cube-panel]'))
   panel.hidden = panel.dataset.cubePanel !== cubeModalTab;
  const target = cubeModalTargetSegment();
  const launch = $('edit-cube');
  launch.disabled = disabled || target < 0;
  launch.setAttribute('aria-expanded', String(!cubeModal.hidden));
  const tabLabel = {textures: 'Textures', lighting: 'Lighting', triggers: 'Triggers', walls: 'Wall / Side'}[cubeModalTab];
  $('cube-modal-hint').textContent = target < 0
   ? 'Select a cube or side to edit textures, lighting, triggers and walls.'
   : cubeModal.hidden ? 'Cube ' + (target + 1) + ' ready to edit.'
   : 'Cube ' + (cubeModalCube + 1) + ' open — ' + tabLabel + '.';
  if (cubeModal.hidden)
   return;
  if (target < 0 || !mine.segments[target]) {
   closeCubeModal();
   return;
  }
  if (target !== cubeModalCube) {
   cubeModalCube = target;
   resetCubeModalCamera();
  }
  syncCubeModalSelection();
  $('cube-modal-title').textContent = 'Edit Cube — Cube ' + (cubeModalCube + 1);
  if (!ensureTextureRenderer())
   return;
  scheduleTextureDraw();
 }

 function setCubeTab(tab) {
  if (!CUBE_TABS.includes(tab) || cubeModalTab === tab)
   return;
  cubeModalTab = tab;
  refresh();
 }

 function sampleTextureAt(segment, side) {
  const surface = mine.segments[segment].sides[side];
  const sampled = paintSlot === 'primary' ? surface.tmap
   : surface.tmap2 !== undefined && surface.tmap2 !== 0xffff ? surface.tmap2 & TEXTURE_MAX : null;
  if (paintSlot === 'secondary' && sampled === null) {
   message('This side has no secondary texture to sample.', true);
   return false;
  }
  if (sampled === null)
   return false;
  paintTextures[paintSlot] = sampled;
  textureTool = 'select';
  message('Sampled ' + textureIndexLabel(sampled) + ' for ' + paintSlot + ' painting.');
  return true;
 }

 function selectCubeModalSide(event) {
  if (!textureCamera)
   return;
  const displayed = cubeModalMine();
  if (!displayed)
   return;
  const rect = textureViewport.getBoundingClientRect();
  const ray = textureCamera.ray(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height);
  const hit = pick(displayed, ray, 'side', false, true);
  if (!hit)
   return;
  selection = {mode: 'side', segment: cubeModalCube, side: hit.side};
  multiSelection = new Set([cubeModalCube]);
  mode = 'side';
  const editable = sideHasTexture(mine.segments[cubeModalCube], hit.side);
  if (!editable) {
   textureTool = 'select';
  } else if (textureTool === 'eyedropper') {
   sampleTextureAt(cubeModalCube, hit.side);
  }
  refresh();
 }

 function syncTexturePanel(disabled) {
  ensureTextures();
  const sideActive = selection?.mode === 'side' && mine.segments[selection.segment];
  const uvSide = sideActive ? selection.segment + ':' + selection.side : '';
  if (uvSide !== uvFormSide) {
   uvFormSide = uvSide;
   resetUVForm();
  }
  const selectedSegment = sideActive ? mine.segments[selection.segment] : null;
  const unavailable = !!sideActive && !sideHasTexture(selectedSegment, selection.side);
  $('texture-unavailable-note').hidden = !unavailable;
  $('cube-texture-controls').hidden = unavailable;
  $('texture-side-hint').hidden = !!sideActive;
  $('texture-side-swatches').hidden = !sideActive;
  const emptyTexture = emptyTextureIndex(mine.game);
  let primary = null;
  let secondary = null;
  if (sideActive) {
   const side = mine.segments[selection.segment].sides[selection.side];
   primary = side.tmap === emptyTexture ? null : side.tmap;
   secondary = side.tmap2 !== undefined && side.tmap2 !== 0xffff ? side.tmap2 & TEXTURE_MAX : null;
   drawTexturePreview($('texture-primary-swatch').querySelector('canvas'), primary);
   drawTexturePreview($('texture-secondary-swatch').querySelector('canvas'), secondary);
   $('texture-primary-name').textContent = primary === null ? 'None' : textureIndexLabel(primary);
   $('texture-secondary-name').textContent = secondary === null ? 'None' : textureIndexLabel(secondary);
  }
  for (const id of ['texture-primary-swatch', 'texture-secondary-swatch'])
   $(id).disabled = disabled || !sideActive;
  $('clear-primary-texture').disabled = disabled || !sideActive || unavailable || primary === null;
  $('clear-secondary-texture').disabled = disabled || !sideActive || unavailable || secondary === null;
  $('paint-slot').value = paintSlot;
  $('paint-slot').disabled = disabled;
  const paint = paintTextures[paintSlot];
  drawTexturePreview($('paint-swatch'), paint);
  $('paint-texture-name').textContent = paint === null ? 'None (clear overlay)'
   : paint === emptyTexture && paintSlot === 'primary' ? 'None' : textureIndexLabel(paint);
  $('browse-textures').disabled = disabled;
  $('paint-apply').disabled = disabled || !sideActive || unavailable;
  $('paint-apply-all').disabled = disabled || !mine.segments[cubeModalCube] || (paintSlot === 'primary' && paint === null);
  $('eyedropper').disabled = disabled;
  $('eyedropper').setAttribute('aria-pressed', String(textureTool === 'eyedropper'));
  const uvDisabled = disabled || !sideActive;
  for (const id of ['uv-rotate', 'uv-flip-u', 'uv-flip-v', 'uv-auto-align', 'apply-uv',
   'uv-shift-u', 'uv-shift-v', 'uv-scale-u', 'uv-scale-v'])
   $(id).disabled = uvDisabled;
  for (const button of document.querySelectorAll('.uv-step'))
   button.disabled = uvDisabled;
  let info = '';
  if (sideActive) {
   const side = mine.segments[selection.segment].sides[selection.side];
   const wall = mine.wallInfo(selection.segment, selection.side);
   if (wall.kind === 'door' || wall.kind === 'blastable')
    info = 'Animation clip controls this wall face\'s texture.';
   else if (side.tmap2 === 0xffff)
    info = 'Secondary overlay: none.';
   else
    info = 'Secondary texture rotation: ' + ((side.tmap2 >> 14) & 3) + ' (quarter turns).';
  }
  $('texture-info').textContent = info;
 }

 function selectedRoomIndices() {
  const indices = selection?.mode === 'object' ? [] : [...multiSelection].filter(index => mine.segments[index]);
  if (indices.length)
   return indices.sort((a, b) => a - b);
  return selection?.mode !== 'object' && selection?.segment !== undefined && mine.segments[selection.segment]
   ? [selection.segment] : [];
 }

 function transformTarget(displayed = mine) {
  if (selection?.mode === 'cube' && multiSelection.size > 1) {
   const segments = [...multiSelection]
    .filter(index => Number.isInteger(index) && displayed.segments[index])
    .sort((a, b) => a - b);
   if (segments.length > 1)
    return {mode: 'cubes', segments};
  }
  return selection;
 }

 function syncLightingInspector(disabled) {
  const sideActive = selection?.mode === 'side' && mine.segments[selection.segment];
  const editable = !!sideActive && sideHasTexture(mine.segments[selection.segment], selection.side);
  $('bake-lighting').disabled = disabled;
  $('light-ambient').disabled = disabled;
  $('corner-light-controls').hidden = !editable;
  for (let corner = 0; corner < 4; corner++) {
   const input = $('corner-light-' + corner);
   input.disabled = disabled || !editable;
   if (editable) {
    const side = mine.segments[selection.segment].sides[selection.side];
    const value = side.uvls.length === 4 ? side.uvls[corner].l : .75;
    input.value = String(Math.round(value * 100) / 100);
   }
  }
  const flickerButton = $('flicker-side');
  flickerButton.hidden = mine.game !== 'd2';
  flickerButton.disabled = disabled || !editable;
  if (mine.game === 'd2' && sideActive) {
   const flickering = mine.flickeringLights.some(record =>
    record.segnum === selection.segment && record.sidenum === selection.side);
   flickerButton.textContent = flickering ? 'Remove Flicker (D2)' : 'Toggle Flicker (D2)';
  } else {
   flickerButton.textContent = 'Toggle Flicker (D2)';
  }
  const delta = mine.game === 'd2' ? ' · Delta lights: ' + mine.deltaLights.length : '';
  const flicker = mine.game === 'd2' && mine.flickeringLights.length ? ' · Flicker links: ' + mine.flickeringLights.length : '';
  $('lighting-info').textContent = (mine.game === 'd2'
   ? 'Bake corner lights and destructible light deltas.' : 'Bake corner lights.') + delta + flicker;
 }

 function syncTriggerInspector(disabled) {
  if (activeTrigger >= mine.triggers.length)
   activeTrigger = -1;
  if (activeTrigger < 0)
   linkingTrigger = false;
  const select = $('trigger-index');
  const options = [new Option('— none —', '-1'), ...mine.triggers.map((trigger, index) =>
   new Option('Trigger ' + (index + 1) + ': ' + triggerLabel(mine.game, trigger) +
    ' (' + (trigger.links?.length || 0) + ')', String(index)))];
  select.replaceChildren(...options);
  select.value = String(activeTrigger);
  select.disabled = disabled;
  $('add-trigger').disabled = disabled || mine.triggers.length >= 100;
  const active = activeTrigger >= 0 ? mine.triggers[activeTrigger] : null;
  const sideActive = selection?.mode === 'side' && mine.segments[selection.segment];
  const segment = sideActive ? mine.segments[selection.segment] : null;
  const side = sideActive ? segment.sides[selection.side] : null;
  const wall = side && side.wall !== WALL_NONE && mine.walls[side.wall] ? mine.walls[side.wall] : null;
  const oneShot = active && (mine.game === 'd2' ? !!(active.flags & 2) : !!(active.flags & 32));
  $('trigger-one-shot').checked = !!oneShot;
  $('trigger-one-shot').disabled = disabled || !active;
  $('link-trigger').disabled = disabled || !active;
  $('link-trigger').setAttribute('aria-pressed', String(linkingTrigger));
  $('link-trigger').textContent = linkingTrigger ? 'Linking… Click Targets' : 'Link Target Side';
  $('bind-wall-trigger').disabled = disabled || !active || !wall;
  const bound = wall && active && wall.trigger === activeTrigger;
  $('bind-wall-trigger').textContent = bound ? 'Unbind Wall Switch' : 'Bind Selected Wall as Switch';
  const links = active?.links || [];
  const linkRows = links.map((link, index) => {
   const item = document.createElement('li');
   const target = document.createElement('button');
   target.type = 'button';
   target.textContent = 'Cube ' + (link.segnum + 1) + ' · Side ' + (link.sidenum + 1);
   target.title = 'Select this trigger target';
   target.disabled = disabled;
   target.onclick = () => {
    selection = {mode: 'side', segment: link.segnum, side: link.sidenum};
    multiSelection = new Set([link.segnum]);
    mode = 'side';
    refresh();
   };
   const remove = document.createElement('button');
   remove.type = 'button';
   remove.textContent = '×';
   remove.title = 'Remove trigger link';
   remove.ariaLabel = 'Remove trigger link';
   remove.disabled = disabled;
   remove.onclick = () => {
    attempt(() => {
     mine.removeTriggerLink(activeTrigger, index);
     message('Removed trigger link.');
    });
    refresh();
   };
   item.append(target, remove);
   return item;
  });
  if (!linkRows.length && active) {
   const empty = document.createElement('li');
   empty.textContent = 'No target links yet.';
   linkRows.push(empty);
  }
  $('trigger-links').replaceChildren(...linkRows);
  $('remove-trigger').disabled = disabled || !active;
  const isExit = side && segment.children[selection.side] === SEGMENT_EXIT;
  $('toggle-exit').textContent = isExit ? 'Clear Exit Side' : 'Make Exit Side';
  $('toggle-exit').disabled = disabled || !side || (!!wall && !isExit);
  const reactorButton = $('toggle-reactor-link');
  reactorButton.hidden = mine.game !== 'd2';
  if (mine.game === 'd2') {
   const linked = side && mine.reactorLinks.some(link => link.segnum === selection.segment && link.sidenum === selection.side);
   reactorButton.textContent = linked ? 'Remove from Reactor Links' : 'Link Selected Side to Reactor';
   reactorButton.disabled = disabled || !side;
  }
  $('trigger-info').textContent = active
   ? 'Trigger ' + (activeTrigger + 1) + ': ' + triggerLabel(mine.game, active) +
     ' · ' + links.length + ' link(s)' +
     (wall && wall.trigger === activeTrigger ? ' · selected wall is switch' : '')
   : 'Add a trigger, then bind a wall switch or link target sides.';
 }

 function syncRoomInspector(disabled) {
  const selected = selectedRoomIndices();
  const hasSegment = selection?.segment !== undefined && !!mine.segments[selection.segment];
  $('box-select').disabled = disabled;
  $('box-select').setAttribute('aria-pressed', String(boxSelecting));
  $('flood-select').disabled = disabled || !hasSegment;
  $('copy-room').disabled = disabled || !selected.length;
  $('paste-room').disabled = disabled || !clipboardTemplate;
  for (const id of ['rotate-room', 'mirror-room-x', 'mirror-room-z'])
   $(id).disabled = disabled || !selected.length;
  $('prefabs').disabled = disabled;
  for (const button of document.querySelectorAll('#prefab-actions [data-prefab]'))
   if (!button.hidden)
    button.disabled = disabled;
  $('selection-info').title = selected.length > 1 ? selected.length + ' cubes selected' : '';
 }

 function triggerLinkArrows() {
  if (activeTrigger < 0 || !mine.triggers[activeTrigger])
   return [];
  const trigger = mine.triggers[activeTrigger];
  const links = trigger.links || [];
  if (!links.length)
   return [];
  const sources = [];
  for (const wall of mine.walls) {
   if (wall.segnum < 0 || wall.sidenum < 0 || wall.segnum >= mine.segments.length)
    continue;
   if (wall.trigger === activeTrigger && !sources.some(source =>
    source.segnum === wall.segnum && source.sidenum === wall.sidenum))
    sources.push({segnum: wall.segnum, sidenum: wall.sidenum});
  }
  if (!sources.length && selection?.mode === 'side' && mine.segments[selection.segment])
   sources.push({segnum: selection.segment, sidenum: selection.side});
  const arrows = [];
  for (const source of sources) {
   const from = sideCenterPoint(mine, source.segnum, source.sidenum);
   if (!from)
    continue;
   for (const link of links) {
    const to = sideCenterPoint(mine, link.segnum, link.sidenum);
    if (to)
     arrows.push({from, to, color: linkingTrigger ? [.45, 1, .75] : [1, .82, .25]});
   }
  }
  return arrows;
 }

 function updateZoomStatus() {
  const text = camera.mode === 'orbit'
   ? ' · Zoom: ' + camera.distance.toFixed(camera.distance < 10 ? 2 : 1)
   : '';
  if (text === lastZoomStatus)
   return;
  lastZoomStatus = text;
  $('stats-zoom').textContent = text;
 }

 function syncUI(invalid = mine.validateGeometry()) {
  queueSessionSave();
  for (const index of [...multiSelection])
   if (!mine.segments[index])
    multiSelection.delete(index);
  const ship = camera.mode === 'ship';
  const checklist = mine.checklist(invalid);
  const {starts, reactors} = checklist;
  const cubes = mine.segments.length;
  $('stats-summary').textContent = `Cubes: ${cubes}/900 · Verts: ${mine.vertices.length} · Starts: ${starts}/8 · Camera: ${ship ? 'Ship' : 'Orbit'}`;
  updateZoomStatus();
  $('document-name').textContent = mine.game.toUpperCase() + ' / ' + mine.name + (mine.dirty ? ' *' : '');
  $('camera').textContent = ship ? 'Ship Fly' : 'Orbit';
  $('controls').textContent = ship
   ? 'WASD slide / thrust · Ctrl / Space up · Alt down · Q / E roll (Shift 15°) · Drag / arrows look · F / Tab orbit'
   : textureTool === 'eyedropper' ? 'Click a face to sample its ' + paintSlot + ' texture · Drag orbit · Q select'
   : transform === 'select' ? 'Drag orbit · WASD move / Z up · X down (Shift 3×) · Shift / middle-drag pan · Wheel zoom · Home frame'
    : 'Drag an axis handle to ' + transform + ' · WASD move / Z up · X down (Shift 3×) · Hold Shift to snap · Click to select · Q select';
  $('title').value = mine.name;
  $('anarchy').checked = mine.anarchyOnly;
  $('delete').disabled = busy || ship || !selection;
  $('extrude').disabled = busy || ship || !canExtrude();
  $('undo').disabled = busy || !mine._undo.length;
  $('redo').disabled = busy || !mine._redo.length;
  syncCubeObjects();
  const selectedCube = selection && selection.mode !== 'object' ? mine.segments[selection.segment] : null;
  const inspectedCube = mine.segments[selection?.segment];
  const disabled = busy || ship;
  $('playtest').disabled = busy;
  syncPlacementOptions();
  syncWallInspector(disabled);
  syncTexturePanel(disabled);
  syncCubeModal(disabled);
  syncLightingInspector(disabled);
  syncTriggerInspector(disabled);
  syncRoomInspector(disabled);
  $('cube-inspector').hidden = !inspectedCube;
  $('object-inspector').hidden = selection?.mode !== 'object';
  $('segment-special').disabled = $('add-object').disabled = $('object-type').disabled = disabled;
  if (inspectedCube) {
   const special = $('segment-special');
   special.querySelector('[data-imported]')?.remove();
   if (![...special.options].some(option => Number(option.value) === inspectedCube.special)) {
    const option = new Option('Imported type ' + inspectedCube.special, inspectedCube.special);
    option.dataset.imported = '';
    option.disabled = true;
    special.append(option);
   }
   special.value = inspectedCube.special;
  }
  for (const control of $('orientation-form').elements)
   control.disabled = disabled;
  $('match-camera').hidden = $('match-camera').disabled =
   busy || !ship || transform !== 'rotate' || selection?.mode !== 'object';
  for (const id of geometryButtons) {
   const unavailable = id === 'disconnect-side' ? !(selectedCube?.children[selection.side] < SEGMENT_EXIT)
    : id === 'split-cube' ? !selectedCube || cubes >= limits.cubes : false;
   for (const button of [$(id), $('inspect-' + id)]) {
    button.disabled = disabled || unavailable;
    if (id.startsWith('join'))
     button.setAttribute('aria-pressed', String(joining?.tool === id));
   }
  }
  const canJoinParallel = selection?.mode === 'side' && Number.isInteger(selection.segment) &&
   !!mine.segments[selection.segment];
  for (const id of ['join-parallel-sides', 'inspect-join-parallel-sides'])
   $(id).disabled = disabled || !canJoinParallel;
  const nudge = !!selectedCube && transform !== 'select' && !ship;
  $('transform-inspector').hidden = !nudge;
  $('nudge-label').textContent = {move: 'Move (units)', rotate: 'Rotate (degrees)', scale: 'Scale (% change)'}[transform] || '';
  for (const id of ['apply-nudge', ...axes.map(axis => 'nudge-' + axis)])
   $(id).disabled = disabled || !nudge;
  for (const id of ['new-d1', 'new-d2', 'title', 'anarchy', 'import', 'save', 'publish', 'save-map'])
   $(id).disabled = busy;
  for (const button of modeButtons) {
   button.disabled = ship;
   button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  for (const button of transformButtons) {
   button.disabled = ship && (busy || selection?.mode !== 'object' || button.dataset.transform !== 'rotate');
   button.setAttribute('aria-pressed', String(button.dataset.transform === transform));
  }

  let description = 'Click an element in the viewport.';
  if (selection?.mode === 'object') {
   const object = mine.objects[selection.object];
   description = objectLabel(object) + ' · Cube ' + (selection.segment + 1);
  } else if (selection) {
   const {segment, side, vertex, edge} = selection;
   const surface = mine.segments[segment].sides[side];
   const wall = mine.wallInfo(segment, side);
   description = 'Cube ' + (segment + 1) + ' · Side ' + (side + 1);
   if (wall.kind !== 'none')
    description += ' · ' + wall.label + (surface.portal ? ' · Portal' : '');
   else
    description += surface.portal ? ' · Portal' : ' · Texture ' + surface.tmap;
   if (vertex !== undefined)
    description += ' · Vertex ' + (vertex + 1);
   if (edge)
    description += ' · Edge ' + edge.map(index => index + 1).join('–');
  }
  if (multiSelection.size > 1)
   description += ' · ' + multiSelection.size + ' cubes selected';
  $('selection-info').textContent = description;

  const valid = [
   [cubes > 0 && cubes <= limits.cubes, '1–900 cubes'],
   [starts > 0 && starts <= limits.starts, 'Player Starts ' + starts + '/8'],
   [reactors === 1, 'Reactors ' + reactors + '/1'],
   [invalid.length === 0, invalid.length + ' Inverted Cubes'],
  ];
  $('checklist').replaceChildren(...valid.map(([ready, label]) => {
   const item = document.createElement('li');
   item.textContent = label;
   item.toggleAttribute('data-warning', !ready);
   return item;
  }));
 }

 // Wall textures come from the same local game data as the powerup icons, loaded the first time they are shown.
 const textureLoads = new Map();

 function textureKey() {
  return mine.game + ':' + (mine.game === 'd2' ? String(mine.palette).replace(/\.256$/i, '').toLowerCase() : '');
 }

 function ensureTextures() {
  const key = textureKey();
  if (textureData.key !== key) {
   textureData.key = key;
   textureData.textures = null;
   textureData.pending = false;
   textureData.attempted = false;
   textureData.noticeShown = false;
  }
  if (textureData.textures || textureData.pending || textureData.attempted)
   return textureData.textures;
  textureData.pending = true;
  textureData.attempted = true;
  const [game, group] = key.split(':');
  if (!textureLoads.has(key)) {
   textureLoads.set(key, RebwebPig.loadGameFiles(game, group || 'groupa').then(files =>
    files && RebwebPig.wallTextures(game, files, group ? group + '.256' : '') || null));
  }
  textureLoads.get(key).then(textures => {
   if (textureData.key !== key)
    return;
   textureData.pending = false;
   textureData.textures = textures;
   if (textures && renderer && renderer.textureKey !== key)
    renderer.setTextures(key, textures);
   if (textures && textureRenderer && textureRenderer.textureKey !== key)
    textureRenderer.setTextures(key, textures);
   if (textureDialog.open)
    updateTextureBrowser();
   if (!cubeModal.hidden)
    scheduleTextureDraw();
   refresh();
  }, () => {
   if (textureData.key !== key)
    return;
   textureData.pending = false;
   textureData.textures = null;
   refresh();
  });
  return null;
 }

function syncTextures() {
  ensureTextures();
  if (!renderer || !['textured', 'lit'].includes($('display').value))
   return false;
  const key = textureKey();
  if (renderer.textureKey === key)
   return true;
  if (textureData.textures && renderer.textureKey !== key)
   renderer.setTextures(key, textureData.textures);
  if (renderer.textureKey === key)
   return true;
  if (!textureData.textures && !textureData.pending && !textureData.noticeShown) {
   textureData.noticeShown = true;
   message('Textures need Descent game data: start the editor with -d1-retail-dir / -d2-retail-dir.', true);
  }
  return false;
 }

 // Powerup sprites come from the same game data; the PIG group does not matter for them.
 function syncSprites() {
  if (!renderer || !$('sprites').checked)
   return false;
  const key = mine.game;
  if (renderer.spriteKey === key)
   return true;
  if (!textureLoads.has('sprites:' + key)) {
   textureLoads.set('sprites:' + key, RebwebPig.loadGameFiles(key, 'groupa').then(files => {
    const sprites = files && RebwebPig.powerupSprites(key, files);
    if (!sprites || !sprites.present.length)
     message('Sprites need Descent game data: start the editor with -d1-retail-dir / -d2-retail-dir.', true);
    return sprites && sprites.present.length ? sprites : null;
   }));
  }
  textureLoads.get('sprites:' + key).then(sprites => {
   if (sprites && renderer.spriteKey !== key && mine.game === key) {
    renderer.setSprites(key, sprites);
    refresh();
   }
  });
  return false;
 }

 function refresh() {
  const displayed = preview || mine;
  const invalid = displayed.validateGeometry();
  syncUI(invalid);
  renderer?.update(displayed, selection, wireframe(), mode, new Set(invalid), $('hide-connected').checked,
   syncTextures() ? $('display').value : '', $('inside-only').checked, syncSprites(),
   multiSelection, triggerLinkArrows());
  scheduleDraw();
 }

 function confirmDiscard() {
  return !mine.dirty || window.confirm('Discard unsaved changes to ' + mine.name + '?');
 }

 function setMine(nextMine, nextSlug = '') {
  cancelInteraction();
  mine = nextMine;
  slug = nextSlug;
  camera = new Camera();
  mode = 'cube';
  transform = 'select';
  textureTool = 'select';
  paintSlot = 'primary';
  paintTextures = {primary: 1, secondary: null};
  orbitShift = false;
  activeTrigger = -1;
  linkingTrigger = false;
  multiSelection = new Set();
  boxSelecting = false;
  boxDrag = null;
  $('selection-box').hidden = true;
  cubeModalCube = -1;
  textureCamera = null;
  textureDrag = null;
  $('nudge-form').reset();
  selection = mine.segments.length ? {mode, segment: 0, side: 2} : null;
  multiSelection = new Set(selection ? [selection.segment] : []);
  keys.clear();
  $('view-label').textContent = 'Perspective';
  camera.frame(mine.vertices);
  refresh();
  saveSession();
 }

 function setMode(value) {
  cancelInteraction();
  textureTool = 'select';
  boxSelecting = false;
  boxDrag = null;
  $('selection-box').hidden = true;
  mode = value;
  if (selection?.mode !== mode && !(mode === 'object' && selection?.mode === 'cube')) {
   selection = null;
   if (mode !== 'cube' && mode !== 'side')
    multiSelection = new Set();
  }
  refresh();
 }

 function setTransform(value) {
  cancelInteraction();
  textureTool = 'select';
  transform = value;
  $('nudge-form').reset();
  refresh();
 }

 function toggleCamera() {
  cancelInteraction();
  textureTool = 'select';
  camera.toggle();
  keys.clear();
  shipShift = false;
  orbitShift = false;
  $('view-label').textContent = camera.mode === 'ship' ? 'Ship Fly' : 'Perspective';
  refresh();
 }

 function frameSelection() {
  if (camera.mode !== 'orbit')
   return;
  const points = selection?.mode === 'object' ? [mine.objects[selection.object].pos]
   : selectionIndices(mine, selection).map(index => mine.vertices[index]);
  camera.frame(points.length ? points : mine.vertices);
  queueSessionSave();
  scheduleDraw();
 }

 function extrude() {
  if (busy || camera.mode === 'ship' || !canExtrude())
   return;
  attempt(() => {
   cancelInteraction();
   const step = Number($('grid').value);
   const length = step ? Math.max(step, Math.round(20 / step) * step) : 20;
   const {segment, side} = selection;
   const next = mine.extrudeSide(segment, side, length);
   selection = {mode: 'side', segment: next, side};
   multiSelection = new Set([next]);
   mode = 'side';
   message('Extruded cube ' + (next + 1) + '.');
   refresh();
  });
 }

 function deleteSelection() {
  if (busy || camera.mode === 'ship' || !selection)
   return;
  cancelInteraction();
  if (selection.mode === 'object') {
   mine.deleteObject(selection.object);
  } else {
   if (mine.segments.length <= 1) {
    message('Keep at least one cube in the map.', true);
    return;
   }
   mine.deleteSegment(selection.segment);
  }
  selection = null;
  multiSelection = new Set();
  message('Deleted selection.');
  refresh();
 }

 function history(direction) {
  if (!busy && mine[direction]()) {
   cancelInteraction();
   textureTool = 'select';
   activeTrigger = -1;
   linkingTrigger = false;
   multiSelection = new Set();
   boxSelecting = false;
   boxDrag = null;
   $('selection-box').hidden = true;
   selection = null;
   refresh();
  }
 }

 function turnObject(displayed, turns, commit = true) {
  const {object} = selection;
  let orient = displayed.objects[object].orient || {rvec: vec(1), uvec: vec(0, 1), fvec: vec(0, 0, 1)};
  for (const [axis, angle] of turns) {
   const direction = typeof axis === 'string' ? orient[axis] : axis;
   orient = Object.fromEntries(Object.entries(orient).map(([key, point]) => [key, rotate(point, direction, angle)]));
  }
  displayed.orientObject(object, orient, commit);
 }

 function transformObject(displayed, handle, delta, snap, commit) {
  const {object} = selection;
  if (transform === 'rotate') {
   turnObject(displayed, [[handle.axis, delta[handle.key] * Math.PI / 180]], commit);
  } else {
   const {pos} = displayed.objects[object];
   const next = {...pos, [handle.key]: pos[handle.key] + delta[handle.key]};
   if (snap)
    next[handle.key] = Math.round(next[handle.key] / snap) * snap;
   const moved = displayed.moveObject(object, next, commit);
   if (commit)
    selection.segment = moved.segnum;
  }
 }

 function clearDrag() {
  drag = preview = null;
  badge.hidden = true;
  canvas.classList.remove('ship-looking');
 }

 function cancelInteraction() {
  clearDrag();
  joining = null;
 }

 function currentGizmo(displayed = mine) {
  return joining || textureTool !== 'select' ? null
   : transformGizmo(displayed, transformTarget(displayed), transform, camera, canvas.clientHeight);
 }

 function toggleJoin(tool) {
  if (busy || camera.mode === 'ship')
   return;
  const active = joining?.tool === tool;
  cancelInteraction();
  if (active) {
   message('Join canceled.');
  } else {
   const sides = tool === 'join-sides';
   joining = {tool, first: null};
   mode = sides ? 'side' : 'vertex';
   transform = 'select';
   selection = null;
   multiSelection = new Set();
   message(sides ? 'Click the first open side.' : 'Click the vertex to keep.');
  }
  refresh();
 }

 function joinParallelSides() {
  if (busy || camera.mode === 'ship')
   return;
  if (selection?.mode !== 'side' || !Number.isInteger(selection.segment) || !mine.segments[selection.segment]) {
   message('Select a side first.', true);
   return;
  }
  const segments = selectedRoomIndices();
  if (!segments.length) {
   message('Select a side first.', true);
   return;
  }
  attempt(() => {
   cancelInteraction();
   const result = mine.joinParallelSides(segments, selection.segment, selection.side);
   if (!result.joined) {
    const reason = result.skipped[0]?.reason ? ': ' + result.skipped[0].reason : '';
    message('No matching parallel faces joined' + reason + '.', true);
    return;
   }
   message('Joined ' + result.joined + ' parallel face pair' + (result.joined === 1 ? '' : 's') +
    (result.skipped.length ? ' · ' + result.skipped.length + ' skipped' : '') + '.');
  });
  refresh();
 }

 function geometryAction(tool) {
  if (tool.startsWith('join')) {
   toggleJoin(tool);
   return;
  }
  if (busy || camera.mode === 'ship' || !selection || selection.mode === 'object')
   return;
  attempt(() => {
   const {segment, side} = selection;
   cancelInteraction();
   if (tool === 'split-cube') {
    const next = mine.splitSegment(segment, $('split-axis').value);
    mode = 'cube';
    selection = {mode, segment: next, side: mine.segments[next].children.indexOf(segment)};
    multiSelection = new Set([next]);
    message('Split cube ' + (segment + 1) + '.');
   } else {
    mine.disconnectSide(segment, side);
    message('Disconnected both sides of the portal.');
   }
   refresh();
  });
 }

 function joinAt(hit) {
  const sides = joining.tool === 'join-sides';
  const segment = mine.segments[hit.segment];
  if (sides && (segment.children[hit.side] !== SEGMENT_NONE || segment.sides[hit.side].wall !== WALL_NONE))
   throw new Error('Choose a side without a portal or wall.');
  const first = joining.first;
  if (!first) {
   joining.first = selection = hit;
   multiSelection = new Set([hit.segment]);
   message(sides ? 'Click the second open side.' : 'Click the vertex to merge into the first.');
  } else {
   if (sides)
    mine.joinSides(first.segment, first.side, hit.segment, hit.side);
   else {
    if (first.vertex === hit.vertex)
     throw new Error('Choose a different vertex.');
    first.vertex = mine.joinPoints(first.vertex, hit.vertex);
   }
   selection = first;
   multiSelection = new Set([first.segment]);
   joining = null;
   message(sides ? 'Joined sides.' : 'Joined points.');
  }
 }

 function pointerRay(event) {
  const rect = canvas.getBoundingClientRect();
  return camera.ray(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height);
 }

 function selectAt(event) {
  const ray = pointerRay(event);
  const inside = $('inside-only').checked && !wireframe();
  if (linkingTrigger && activeTrigger >= 0 && mine.triggers[activeTrigger]) {
   const hit = pick(mine, ray, 'side', true, inside);
   if (hit) {
    attempt(() => {
     if (mine.addTriggerLink(activeTrigger, hit.segment, hit.side))
      message('Linked trigger ' + (activeTrigger + 1) + ' to Cube ' + (hit.segment + 1) +
       ' · Side ' + (hit.side + 1) + '.');
    });
    selection = hit;
    mode = 'side';
   }
   refresh();
   return;
  }
  if (textureTool !== 'select') {
   const hit = pick(mine, ray, 'side', wireframe(), inside);
   if (!hit) {
    refresh();
    return;
   }
   selection = hit;
   mode = 'side';
   sampleTextureAt(hit.segment, hit.side);
   refresh();
   return;
  }
  const hit = pick(mine, ray, mode, wireframe() || mode === 'object', inside) ||
   (mode === 'object' ? pick(mine, ray, 'cube', wireframe(), inside) : null);
  if (joining) {
   if (hit)
    attempt(() => joinAt(hit));
  } else if (hit && event.shiftKey && hit.mode !== 'object') {
   if (multiSelection.has(hit.segment))
    multiSelection.delete(hit.segment);
   else
    multiSelection.add(hit.segment);
   selection = hit;
   mode = hit.mode;
   message(multiSelection.size + ' cube' + (multiSelection.size === 1 ? '' : 's') + ' selected.');
  } else {
   selection = hit;
   if (hit && hit.mode !== 'object') {
    if (!(hit.mode === 'side' && multiSelection.size > 1 && multiSelection.has(hit.segment)))
     multiSelection = new Set([hit.segment]);
   } else
    multiSelection.clear();
  }
  refresh();
 }

 function projectPointToClient(point) {
  const offset = sub(point, camera.eye);
  const depth = dot(offset, camera.forward);
  if (depth <= .08)
   return null;
  const rect = canvas.getBoundingClientRect();
  const factor = rect.height / (2 * depth * camera.tanHalfFov);
  return {
   x: rect.left + rect.width / 2 + dot(offset, camera.right) * factor,
   y: rect.top + rect.height / 2 - dot(offset, camera.up) * factor,
  };
 }

 function updateSelectionBox(event) {
  if (!boxDrag)
   return;
  const box = $('selection-box');
  const canvasRect = canvas.getBoundingClientRect();
  const wrapRect = box.parentElement.getBoundingClientRect();
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const x1 = clamp(Math.min(boxDrag.startX, event.clientX), canvasRect.left, canvasRect.right);
  const x2 = clamp(Math.max(boxDrag.startX, event.clientX), canvasRect.left, canvasRect.right);
  const y1 = clamp(Math.min(boxDrag.startY, event.clientY), canvasRect.top, canvasRect.bottom);
  const y2 = clamp(Math.max(boxDrag.startY, event.clientY), canvasRect.top, canvasRect.bottom);
  boxDrag.rect = {left: x1, top: y1, right: x2, bottom: y2};
  Object.assign(box.style, {
   left: x1 - wrapRect.left + 'px', top: y1 - wrapRect.top + 'px',
   width: x2 - x1 + 'px', height: y2 - y1 + 'px',
  });
  box.hidden = false;
 }

 function finishSelectionBox(event) {
  if (!boxDrag || boxDrag.id !== event.pointerId)
   return;
  updateSelectionBox(event);
  const drag = boxDrag;
  boxDrag = null;
  $('selection-box').hidden = true;
  if (!drag.rect || drag.rect.right - drag.rect.left < 3 || drag.rect.bottom - drag.rect.top < 3) {
   refresh();
   return;
  }
  const found = new Set();
  mine.segments.forEach((segment, segIdx) => {
   const points = segment.verts.map(vertex => mine.vertices[vertex]);
   const center = vec(
    points.reduce((sum, point) => sum + point.x, 0) / points.length,
    points.reduce((sum, point) => sum + point.y, 0) / points.length,
    points.reduce((sum, point) => sum + point.z, 0) / points.length);
   const screen = projectPointToClient(center);
   if (screen && screen.x >= drag.rect.left && screen.x <= drag.rect.right &&
       screen.y >= drag.rect.top && screen.y <= drag.rect.bottom)
    found.add(segIdx);
  });
  multiSelection = found;
  mode = 'cube';
  selection = found.size ? {mode: 'cube', segment: [...found][0], side: 2} : null;
  message(found.size ? 'Box-selected ' + found.size + ' cube' + (found.size === 1 ? '' : 's') + '.'
   : 'Box select found no cubes.');
  refresh();
 }

 function cancelSelectionBox(event) {
  if (!boxDrag || (event && boxDrag.id !== event.pointerId))
   return;
  boxDrag = null;
  $('selection-box').hidden = true;
  refresh();
 }

 canvas.addEventListener('pointerdown', event => {
  if (drag || boxDrag || ![0, 1, 2].includes(event.button))
   return;
  if (boxSelecting && event.button === 0 && camera.mode === 'orbit') {
   canvas.focus({preventScroll: true});
   canvas.setPointerCapture(event.pointerId);
   boxDrag = {id: event.pointerId, startX: event.clientX, startY: event.clientY, rect: null};
   updateSelectionBox(event);
   event.preventDefault();
   return;
  }
  canvas.focus({preventScroll: true});
  canvas.setPointerCapture(event.pointerId);
  const editing = !busy && camera.mode === 'orbit' && event.button === 0 &&
   transform !== 'select' && textureTool === 'select';
  const startRay = pointerRay(event);
  const gizmo = editing ? currentGizmo() : null;
  const handle = pickGizmo(startRay, gizmo);
  const pan = camera.mode === 'orbit' && !handle && (event.shiftKey || event.button === 1);
  drag = {id: event.pointerId, startX: event.clientX, startY: event.clientY,
   x: event.clientX, y: event.clientY, moved: false, pan, handle, gizmo, startRay, endRay: startRay,
   snap: Number($('grid').value)};
  if (handle && event.shiftKey)
   updateDragPreview(true);
  canvas.classList.toggle('ship-looking', camera.mode === 'ship');
  scheduleDraw();
  event.preventDefault();
 });

 function updateSnapBadge(readout) {
  badge.hidden = readout === undefined;
  if (badge.hidden)
   return;
  badge.textContent = readout;
  const wrap = badge.parentElement;
  const rect = wrap.getBoundingClientRect();
  badge.style.left = Math.max(0, Math.min(drag.x - rect.left + 12, wrap.clientWidth - badge.offsetWidth)) + 'px';
  badge.style.top = Math.max(0, Math.min(drag.y - rect.top + 12, wrap.clientHeight - badge.offsetHeight)) + 'px';
 }

 function updateDragPreview(shift) {
  const target = transformTarget(mine);
  const {delta, snap, exactMove, readout} = gizmoEdit(mine, target, drag, drag.endRay, shift);
  updateSnapBadge(readout);
  if (!drag.moved)
   return;
  preview = null;
  attempt(() => {
   if (selection.mode === 'object') {
    const objects = mine.objects.slice();
    objects[selection.object] = {...objects[selection.object]};
    const candidate = Object.assign(Object.create(mine), {objects});
    transformObject(candidate, drag.handle, delta, snap, false);
    preview = candidate;
   } else {
    const changed = mine.transformedVertices(transform, target.mode, target, delta, snap, exactMove);
    preview = Object.assign(Object.create(mine), {vertices: mine.vertices.slice()});
    for (const [index, point] of changed)
     preview.vertices[index] = point;
   }
  });
  refresh();
 }

 canvas.addEventListener('pointermove', event => {
  if (boxDrag && boxDrag.id === event.pointerId) {
   updateSelectionBox(event);
   return;
  }
  if (!drag || drag.id !== event.pointerId)
   return;
  const moved = drag.moved || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= 4;
  if (drag.handle) {
   drag.moved = moved;
   drag.x = event.clientX;
   drag.y = event.clientY;
   drag.endRay = pointerRay(event);
   updateDragPreview(event.shiftKey);
   return;
  }
  if (!moved)
   return;
  drag.moved = true;
  const dx = event.clientX - drag.x;
  const dy = event.clientY - drag.y;
  drag.x = event.clientX;
  drag.y = event.clientY;
  if (drag.pan)
   camera.pan(dx, dy, canvas.clientHeight);
  else
   camera.look(dx, dy);
  $('view-label').textContent = camera.mode === 'ship' ? 'Ship Fly' : 'Perspective';
  queueSessionSave();
  scheduleDraw();
 });

 canvas.addEventListener('pointerup', event => {
  if (boxDrag && boxDrag.id === event.pointerId) {
   finishSelectionBox(event);
   return;
  }
  if (!drag || drag.id !== event.pointerId)
   return;
  const completed = drag;
  const {handle, moved, pan} = completed;
  clearDrag();
  if (handle) {
   if (!busy && (moved || Math.hypot(event.clientX - completed.startX, event.clientY - completed.startY) >= 4))
    attempt(() => {
     const target = transformTarget(mine);
     const {delta, snap, exactMove} = gizmoEdit(mine, target, completed, pointerRay(event), event.shiftKey);
     if (selection.mode === 'object')
      transformObject(mine, handle, delta, snap, true);
     else
      mine.transformSelection(transform, target.mode, target, delta, snap, exactMove);
    });
   refresh();
  } else if (!moved && camera.mode === 'orbit' && event.button === 0)
   selectAt(event);
 });

 function cancelDrag() {
  if (drag) {
   clearDrag();
   refresh();
  }
 }
 function cancelPointerDrag(event) {
  if (drag?.id === event.pointerId)
   cancelDrag();
  cancelSelectionBox(event);
 }
 canvas.addEventListener('pointercancel', cancelPointerDrag);
 canvas.addEventListener('lostpointercapture', cancelPointerDrag);
 canvas.addEventListener('contextmenu', event => event.preventDefault());
 canvas.addEventListener('dblclick', frameSelection);
 canvas.addEventListener('wheel', event => {
  event.preventDefault();
  if (camera.mode === 'orbit' && !drag?.handle) {
   camera.zoom(event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.clientHeight : 1));
   queueSessionSave();
   scheduleDraw();
  }
 }, {passive: false});

 window.addEventListener('keydown', event => {
  const {code, ctrlKey, metaKey, shiftKey, target} = event;
  if (drag?.handle && (code === 'ShiftLeft' || code === 'ShiftRight') && !event.repeat)
   updateDragPreview(true);
  if ((ctrlKey || metaKey) && code === 'KeyS') {
   event.preventDefault();
   if (!busy && !event.repeat) {
    if (dialog.open) {
     $('map-form').requestSubmit();
    } else if (!textureDialog.open && !prefabDialog.open) {
     if (target === $('title'))
      target.blur();
     $('save').click();
    }
   }
   return;
  }
  if (dialog.open || textureDialog.open || prefabDialog.open)
   return;
  if (!cubeModal.hidden && cubeModal.contains(target)) {
   if (code === 'Escape') {
    event.preventDefault();
    closeCubeModal();
   }
   return;
  }
  if (target instanceof HTMLElement && target.matches('input, select, textarea, [contenteditable]'))
   return;
  if ((ctrlKey || metaKey) && ['KeyZ', 'KeyY'].includes(code)) {
   event.preventDefault();
   history(shiftKey || code === 'KeyY' ? 'redo' : 'undo');
   return;
  }
  if (code === 'KeyF' || (code === 'Tab' && target === canvas && !shiftKey)) {
   event.preventDefault();
   if (!event.repeat) {
    toggleCamera();
    canvas.focus({preventScroll: true});
   }
   return;
  }
  if (camera.mode === 'ship') {
   shipShift = shiftKey;
   if (shipKeys.has(code)) {
    event.preventDefault();
    if (shiftKey && !event.repeat && (code === 'KeyQ' || code === 'KeyE')) {
     camera.snapRoll(code === 'KeyQ' ? 1 : -1, 15);
     queueSessionSave();
    }
    keys.add(code);
    scheduleDraw();
   }
   return;
  }
  if (ctrlKey || metaKey || event.altKey)
   return;
  if (['KeyW', 'KeyS', 'KeyA', 'KeyD', 'KeyZ', 'KeyX'].includes(code)) {
   event.preventDefault();
   if (!event.repeat) {
    orbitShift = shiftKey;
    keys.add(code);
    scheduleDraw();
   }
   return;
  }
  if (camera.mode === 'orbit' && (code === 'ShiftLeft' || code === 'ShiftRight')) {
   orbitShift = true;
   if (keys.has('KeyW') || keys.has('KeyS') || keys.has('KeyA') || keys.has('KeyD') ||
       keys.has('KeyZ') || keys.has('KeyX'))
    scheduleDraw();
  }
  if (code === 'Escape' && (joining || drag || textureTool !== 'select' || linkingTrigger || boxSelecting)) {
   cancelInteraction();
   textureTool = 'select';
   linkingTrigger = false;
   boxSelecting = false;
   boxDrag = null;
   $('selection-box').hidden = true;
   message('Edit canceled.');
   refresh();
   return;
  }
  if (/^Digit[1-5]$/.test(code))
   setMode(modeButtons[Number(code[5]) - 1].dataset.mode);
  const transforms = {KeyQ: 'select', KeyM: 'move', KeyE: 'rotate', KeyR: 'scale'};
  if (code in transforms)
   setTransform(transforms[code]);
  const actions = {Home: frameSelection, Insert: extrude, Delete: deleteSelection, KeyJ: () => toggleJoin('join-sides')};
  if (code in actions) {
   event.preventDefault();
   if (!event.repeat)
    actions[code]();
  }
 });

 window.addEventListener('keyup', event => {
  keys.delete(event.code);
  if (drag?.handle && (event.code === 'ShiftLeft' || event.code === 'ShiftRight'))
   updateDragPreview(event.shiftKey);
  if (camera.mode === 'orbit' && (event.code === 'ShiftLeft' || event.code === 'ShiftRight'))
   orbitShift = event.shiftKey;
  if (camera.mode === 'ship') {
   shipShift = event.shiftKey;
   if (!dialog.open && (event.code === 'AltLeft' || event.code === 'AltRight'))
    event.preventDefault();
  }
 });
 window.addEventListener('blur', () => {
  keys.clear();
  shipShift = false;
  orbitShift = false;
  cancelDrag();
 });
 window.addEventListener('pagehide', saveSession);
 window.addEventListener('beforeunload', event => {
  saveSession();
  event.preventDefault();
  event.returnValue = true;
 });

 function makeMine(bytes, filename, descriptor = '', game) {
  let name = filename;
  let level = bytes;
  const metadata = parser.parseDescriptor(descriptor);
  if (/\.hog$/i.test(filename)) {
   const archive = parser.parseHog(bytes);
   const names = parser.hogNames(archive);
   if (!descriptor) {
    const embedded = names.find(file => /\.(msn|mn2)$/i.test(file));
    if (embedded) {
     const text = parser.decodeText(parser.hogEntry(archive, embedded));
     if (text)
      return makeMine(bytes, filename, text);
    }
   }
   name = metadata.levels[0] || names.find(file => /\.(rdl|rl2)$/i.test(file));
   level = parser.hogEntry(archive, name);
   if (!level)
    throw new Error('The HOG has no supported Descent level.');
  }
  game ||= /\.rdl$/i.test(name) ? 'd1' : 'd2';
  const parsed = parser.parseLevel(level, {game, name});
  if (descriptor) {
   parsed.title = metadata.title;
   parsed.anarchyOnly = metadata.anarchyOnly;
  }
  return fromParsedLevel(parsed);
 }

 async function api(path = '', options) {
  const response = await fetch('/api/maps' + path, options);
  if (!response.ok)
   throw new Error((await response.text()).trim() || 'Map request failed (HTTP ' + response.status + ').');
  return response.status === 204 ? null : response.json();
 }

 function mapPath(value) {
  if (!slugPattern.test(value))
   throw new Error('Use 1–32 lowercase letters, numbers, underscores or hyphens for the slug.');
  return '/' + value;
 }

 async function saving(value) {
  const path = mapPath(value);
  if (!mine.name.trim() || mine.name.length > $('title').maxLength || /[^\x20-\x7e\xa0-\xff]|;/.test(mine.name))
   throw new Error('Use 1–25 Descent-compatible characters for the mission name, without semicolons.');
  const project = window.RebwebMapWriter.writeMission(mine, 'level');
  await api(path, {
   method: 'PUT',
   headers: {'Content-Type': 'application/json'},
   body: JSON.stringify({game: mine.game, descriptor: project.descriptor, hog: project.hog.toBase64()}),
  });
  slug = value;
  mine.dirty = false;
  saveSession();
  saveNotice('Saved ' + slug + '.');
 }

 async function publishing(value) {
  await api(mapPath(value) + '/publish', {method: 'POST'});
  message('Published ' + value + ' to the gateway missions directory. Restart a running gateway to refresh its catalog.');
 }

 async function showMaps() {
  keys.clear();
  if (!dialog.open) {
   const input = $('slug');
   input.value = slug;
   $('map-list').replaceChildren();
   dialog.showModal();
   dialog.append(toast);
   input.focus({preventScroll: true});
   input.select();
  }
  const maps = await api();
  $('map-list').replaceChildren();
  if (!maps.length) {
   const empty = document.createElement('li');
   empty.textContent = 'No maps saved yet.';
   $('map-list').append(empty);
   return;
  }
  for (const map of maps) {
   const row = document.createElement('li');
   const details = document.createElement('span');
   details.className = 'map-details';
   details.textContent = map.title;
   const label = document.createElement('small');
   label.textContent = map.slug + ' · ' + map.game.toUpperCase() + ' · ' +
    new Date(map.modified).toLocaleString() + (map.published ? ' · Published' : '');
   details.append(label);
   row.append(details);

   const actions = {
    Open: async () => {
     if (!confirmDiscard())
      return;
     const item = await api(mapPath(map.slug) + '?bundle');
     setMine(makeMine(Uint8Array.fromBase64(item.hog), map.slug + '.hog', item.descriptor, item.game), map.slug);
     dialog.close();
     message('Opened ' + map.slug + '.');
    },
    Delete: async () => {
     if (!window.confirm('Delete the local copy of ' + map.slug + '?'))
      return;
     await api(mapPath(map.slug), {method: 'DELETE'});
     if (slug === map.slug) {
      slug = '';
      mine.dirty = true;
      $('slug').value = '';
      saveSession();
     }
     message('Deleted ' + map.slug + ' from local storage.');
     await showMaps();
    },
    Publish: async () => {
     await publishing(map.slug);
     await showMaps();
    },
   };
   for (const [name, action] of Object.entries(actions)) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => run(action);
    row.append(button);
   }
   $('map-list').append(row);
  }
 }

 async function run(action, isSave = false) {
  if (busy)
   return;
  busy = true;
  syncUI();
  try {
   await action();
  } catch (error) {
   if (isSave)
    saveNotice('Save failed: ' + error.message, true);
   else
    message(error.message, true);
  } finally {
   busy = false;
   syncUI();
  }
 }

 async function startPlaytest() {
  const {starts, inverted} = mine.checklist();
  if (!starts || inverted.length) {
   const issues = [];
   if (!starts)
    issues.push('add at least one player start');
   if (inverted.length)
    issues.push('fix ' + inverted.length + ' inverted ' + (inverted.length === 1 ? 'cube' : 'cubes'));
   throw new Error('Before playtest, ' + issues.join(' and ') + '.');
  }
  const game = mine.game;
  const bundle = window.RebwebMapWriter.writeMission(mine, 'editorpt');
  const tab = window.open('about:blank', 'rebweb-playtest');
  if (!tab)
   throw new Error('Allow pop-ups for the editor to open a playtest tab.');
  tab.focus();
  busy = true;
  syncUI();
  try {
   const response = await fetch('/api/playtest/stage', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
     game, hogName: bundle.hogName, descriptorName: bundle.descriptorName,
     descriptor: bundle.descriptor, hog: bundle.hog.toBase64(),
    }),
   });
   if (!response.ok)
    throw new Error((await response.text()).trim() || 'Could not stage the playtest.');
   const {id} = await response.json();
   tab.location.href = '/playtest.html?id=' + encodeURIComponent(id);
  } catch (error) {
   tab.close();
   throw error;
  } finally {
   busy = false;
   syncUI();
  }
 }

 for (const game of ['d1', 'd2'])
  $('new-' + game).onclick = () => {
   if (confirmDiscard()) {
    setMine(createStarterMine(game));
    message('Created a ' + game.toUpperCase() + ' mine.');
   }
  };
 for (const button of modeButtons)
  button.onclick = () => setMode(button.dataset.mode);
 for (const button of transformButtons)
  button.onclick = () => setTransform(button.dataset.transform);

 $('title').onchange = event => {
  const name = event.target.value.trim();
  if (name !== mine.name) {
   mine.pushSnapshot();
   mine.name = name;
  }
  syncUI();
 };
 $('anarchy').onchange = event => {
  mine.pushSnapshot();
  mine.anarchyOnly = event.target.checked;
  syncUI();
 };
 $('segment-special').onchange = event => attempt(() => {
  mine.setSegmentSpecial(selection.segment, Number(event.target.value));
  refresh();
 });
 function changeWall(kind) {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side')
   return;
  const {segment, side} = selection;
  const options = kind === 'door' ? {
   key: $('wall-key').value, auto: $('wall-auto').checked, locked: $('wall-locked').checked,
  } : {};
  attempt(() => {
   const changed = mine.setWall(segment, side, kind, options);
   if (changed)
    message(kind === 'none' ? 'Removed wall.'
     : 'Applied ' + mine.wallInfo(segment, side).label + '.');
  });
  refresh();
 }
 $('wall-kind').onchange = event => changeWall(event.target.value);
 $('remove-wall').onclick = () => changeWall('none');
 for (const id of ['wall-key', 'wall-auto', 'wall-locked'])
  $(id).onchange = () => {
   if ($('wall-kind').value === 'door')
    changeWall('door');
  };
 $('texture-primary-swatch').onclick = () => openTextureBrowser('primary', true);
 $('texture-secondary-swatch').onclick = () => openTextureBrowser('secondary', true);
 $('clear-primary-texture').onclick = () => {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side' || !mine.segments[selection.segment])
   return;
  attempt(() => {
   if (mine.clearTexture(selection.segment, selection.side, 'primary'))
    message('Removed primary texture.');
  });
  refresh();
 };
 $('clear-secondary-texture').onclick = () => {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side' || !mine.segments[selection.segment])
   return;
  attempt(() => {
   if (mine.clearTexture(selection.segment, selection.side, 'secondary'))
    message('Removed secondary texture.');
  });
  refresh();
 };
 $('paint-slot').onchange = event => {
  paintSlot = event.target.value;
  refresh();
 };
 $('browse-textures').onclick = () => openTextureBrowser(paintSlot);
 $('paint-apply').onclick = paintCurrentSide;
 $('paint-apply-all').onclick = paintAllSides;
 $('eyedropper').onclick = () => setTextureTool('eyedropper');
 $('uv-rotate').onclick = () => applyUVAction((seg, side) => mine.rotateUV(seg, side, 1), 'Rotated UVs 90°.');
 $('uv-flip-u').onclick = () => applyUVAction((seg, side) => mine.flipUV(seg, side, 'u'), 'Flipped UVs along U.');
 $('uv-flip-v').onclick = () => applyUVAction((seg, side) => mine.flipUV(seg, side, 'v'), 'Flipped UVs along V.');
 $('uv-auto-align').onclick = () => applyUVAction((seg, side) => mine.autoAlignUV(seg, side),
  count => 'Aligned UVs on ' + count + ' connected face' + (count === 1 ? '' : 's') + '.');
 $('uv-form').onsubmit = event => {
  event.preventDefault();
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side')
   return;
  attempt(() => {
   if (applyUVForm())
    message('Adjusted UVs.');
   resetUVForm();
  });
  refresh();
 };
 for (const button of document.querySelectorAll('.uv-step')) {
  button.onclick = () => {
   if (busy || camera.mode === 'ship' || selection?.mode !== 'side')
    return;
   attempt(() => {
    const input = $(button.dataset.uvField);
    const scaleField = input.id.startsWith('uv-scale-');
    const fallback = scaleField ? 1 : 0;
    const raw = input.value.trim();
    const current = raw === '' ? fallback : Number(raw);
    if (!Number.isFinite(current))
     throw new RangeError('UV shift and scale values must be numbers.');
    let next = Math.round((current + Number(button.dataset.uvStep)) * 1000000) / 1000000;
    if (Math.abs(next) < 1e-9)
     next = 0;
    if (scaleField && next < 0.05)
     next = 0.05;
    input.value = String(next);
    if (applyUVForm())
     message('Adjusted UVs.');
   });
   refresh();
  };
 }
 $('close-textures').onclick = () => textureDialog.close();
 textureDialog.addEventListener('close', () => {
  (cubeModal.hidden ? canvas : textureViewport).focus({preventScroll: true});
 });
 $('texture-search').oninput = () => {
  textureBrowserLimit = 120;
  updateTextureBrowser();
 };
 $('texture-category').onchange = () => {
  textureBrowserLimit = 120;
  updateTextureBrowser();
 };
 $('texture-more').onclick = () => {
  textureBrowserLimit += 120;
  updateTextureBrowser();
 };
 $('bake-lighting').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  attempt(() => {
   const ambient = Number($('light-ambient').value);
   const result = RebwebLight.bakeLighting(mine, {
    textures: textureData.textures,
    ambient: Number.isFinite(ambient) ? Math.max(0, ambient) : .15,
   });
   message(result.changed
    ? 'Baked lighting on ' + result.faces + ' face' + (result.faces === 1 ? '' : 's') +
      (mine.game === 'd2' ? ' · ' + result.deltaLights + ' delta light' + (result.deltaLights === 1 ? '' : 's') : '') + '.'
    : 'Lighting is already up to date.');
  });
  refresh();
 };
 for (let corner = 0; corner < 4; corner++)
  $('corner-light-' + corner).onchange = event => {
   if (busy || camera.mode === 'ship' || selection?.mode !== 'side' || !mine.segments[selection.segment])
    return;
   attempt(() => {
    if (mine.setCornerLight(selection.segment, selection.side, corner, Number(event.target.value)))
     message('Set corner ' + corner + ' light to ' + event.target.value + '.');
   });
   refresh();
  };
 $('flicker-side').onclick = () => {
  if (busy || camera.mode === 'ship' || mine.game !== 'd2' || selection?.mode !== 'side' ||
      !mine.segments[selection.segment])
   return;
  attempt(() => {
   const active = mine.flickeringLights.some(record =>
    record.segnum === selection.segment && record.sidenum === selection.side);
   mine.setFlickeringLight(selection.segment, selection.side, active ? false : undefined);
   message(active ? 'Removed flicker link.' : 'Added flicker link.');
  });
  refresh();
 };
 $('trigger-index').onchange = event => {
  activeTrigger = Number(event.target.value);
  if (activeTrigger < 0)
   linkingTrigger = false;
  refresh();
 };
 $('trigger-one-shot').onchange = event => {
  if (activeTrigger < 0)
   return;
  attempt(() => mine.setTriggerOption(activeTrigger, {oneShot: event.target.checked}));
  refresh();
 };
 $('add-trigger').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  attempt(() => {
   activeTrigger = mine.addTrigger($('trigger-kind').value, {oneShot: $('trigger-one-shot').checked});
   linkingTrigger = false;
   message('Added trigger ' + (activeTrigger + 1) + ': ' + triggerLabel(mine.game, mine.triggers[activeTrigger]) + '.');
  });
  refresh();
 };
 $('link-trigger').onclick = () => {
  if (busy || camera.mode === 'ship' || activeTrigger < 0)
   return;
  linkingTrigger = !linkingTrigger;
  if (linkingTrigger) {
   textureTool = 'select';
   boxSelecting = false;
   boxDrag = null;
   $('selection-box').hidden = true;
  }
  message(linkingTrigger ? 'Click target sides in the viewport to link trigger ' + (activeTrigger + 1) + '.'
   : 'Stopped linking trigger targets.');
  refresh();
 };
 $('bind-wall-trigger').onclick = () => {
  if (busy || camera.mode === 'ship' || activeTrigger < 0 || selection?.mode !== 'side' ||
      !mine.segments[selection.segment])
   return;
  attempt(() => {
   const side = mine.segments[selection.segment].sides[selection.side];
   const wall = side.wall !== WALL_NONE && mine.walls[side.wall];
   if (!wall)
    throw new Error('Select a wall side to bind a switch.');
   const bound = wall.trigger === activeTrigger;
   mine.bindWallTrigger(selection.segment, selection.side, bound ? null : activeTrigger);
   message(bound ? 'Unbound wall switch.' : 'Bound selected wall to trigger ' + (activeTrigger + 1) + '.');
  });
  refresh();
 };
 $('remove-trigger').onclick = () => {
  if (busy || camera.mode === 'ship' || activeTrigger < 0)
   return;
  attempt(() => {
   const removed = activeTrigger;
   mine.removeTrigger(removed);
   activeTrigger = mine.triggers.length ? Math.min(removed, mine.triggers.length - 1) : -1;
   linkingTrigger = false;
   message('Removed trigger ' + (removed + 1) + '.');
  });
  refresh();
 };
 $('toggle-exit').onclick = () => {
  if (busy || camera.mode === 'ship' || selection?.mode !== 'side' || !mine.segments[selection.segment])
   return;
  attempt(() => {
   const isExit = mine.segments[selection.segment].children[selection.side] === SEGMENT_EXIT;
   mine.setExitSide(selection.segment, selection.side, !isExit);
   message(isExit ? 'Cleared exit side.' : 'Made selected side an exit tunnel.');
  });
  refresh();
 };
 $('toggle-reactor-link').onclick = () => {
  if (busy || camera.mode === 'ship' || mine.game !== 'd2' || selection?.mode !== 'side' ||
      !mine.segments[selection.segment])
   return;
  attempt(() => {
   const linked = mine.reactorLinks.some(link =>
    link.segnum === selection.segment && link.sidenum === selection.side);
   if (linked)
    mine.removeReactorLink(selection.segment, selection.side);
   else
    mine.addReactorLink(selection.segment, selection.side);
   message(linked ? 'Removed reactor link.' : 'Added selected side to reactor links.');
  });
  refresh();
 };
 $('box-select').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  boxSelecting = !boxSelecting;
  if (boxSelecting) {
   textureTool = 'select';
   linkingTrigger = false;
   cancelInteraction();
  } else {
   boxDrag = null;
   $('selection-box').hidden = true;
  }
  message(boxSelecting ? 'Box select: drag a rectangle over the viewport.' : 'Box select off.');
  refresh();
 };
 $('flood-select').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  const start = selection?.segment;
  if (!mine.segments[start]) {
   message('Select a cube first.', true);
   return;
  }
  const visited = new Set([start]);
  const queue = [start];
  for (let at = 0; at < queue.length; at++) {
   const segment = mine.segments[queue[at]];
   for (let side = 0; side < 6; side++) {
    const child = segment.children[side];
    if (child >= 0 && child < mine.segments.length && segment.sides[side].wall === WALL_NONE && !visited.has(child)) {
     visited.add(child);
     queue.push(child);
    }
   }
  }
  multiSelection = visited;
  mode = 'cube';
  selection = {mode: 'cube', segment: start, side: 2};
  message('Flood-selected ' + visited.size + ' cube' + (visited.size === 1 ? '' : 's') + '.');
  refresh();
 };
 $('copy-room').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  const indices = selectedRoomIndices();
  if (!indices.length) {
   message('Select one or more cubes to copy.', true);
   return;
  }
  attempt(() => {
   clipboardTemplate = mine.extractSegments(indices);
   message('Copied ' + indices.length + ' cube' + (indices.length === 1 ? '' : 's') + '.');
  });
  refresh();
 };
 $('paste-room').onclick = () => {
  if (busy || camera.mode === 'ship' || !clipboardTemplate)
   return;
  attempt(() => {
   const xs = mine.vertices.map(vertex => vertex.x);
   const maxX = xs.length ? Math.max(...xs) : 0;
   const minX = Math.min(...clipboardTemplate.vertices.map(vertex => vertex.x));
   const inserted = mine.pasteTemplate(clipboardTemplate, {x: maxX - minX + 30, y: 0, z: 0});
   multiSelection = new Set(inserted);
   mode = 'cube';
   selection = {mode: 'cube', segment: inserted[0], side: 2};
   message('Pasted ' + inserted.length + ' cube' + (inserted.length === 1 ? '' : 's') + '.');
  });
  refresh();
 };
 const mirrorRoom = axis => {
  if (busy || camera.mode === 'ship')
   return;
  const indices = selectedRoomIndices();
  if (!indices.length)
   return;
  attempt(() => {
   mine.mirrorSegments(indices, axis);
   message('Mirrored ' + indices.length + ' cube' + (indices.length === 1 ? '' : 's') + ' across ' +
    axis.toUpperCase() + '.');
  });
  refresh();
 };
 $('rotate-room').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  const indices = selectedRoomIndices();
  if (!indices.length)
   return;
  attempt(() => {
   mine.rotateSegments(indices, 1);
   message('Rotated ' + indices.length + ' cube' + (indices.length === 1 ? '' : 's') + ' 90°.');
  });
  refresh();
 };
 $('mirror-room-x').onclick = () => mirrorRoom('x');
 $('mirror-room-z').onclick = () => mirrorRoom('z');
 for (const button of document.querySelectorAll('#prefab-actions [data-prefab]')) {
  button.onclick = () => {
   if (busy || camera.mode === 'ship' || button.hidden)
    return;
   let inserted = false;
   attempt(() => {
    const template = createPrefab(button.dataset.prefab, mine.game);
    const xs = mine.vertices.map(vertex => vertex.x);
    const maxX = xs.length ? Math.max(...xs) : 0;
    const minX = Math.min(...template.vertices.map(vertex => vertex.x));
    const insertedSegments = mine.pasteTemplate(template, {x: maxX - minX + 30, y: 0, z: 0});
    multiSelection = new Set(insertedSegments);
    mode = 'cube';
    selection = {mode: 'cube', segment: insertedSegments[0], side: 2};
    message('Inserted ' + (button.querySelector('strong')?.textContent.trim() || button.dataset.prefab) + '.');
    inserted = true;
   });
   if (inserted)
    prefabDialog.close();
   refresh();
  };
 }
 $('prefabs').onclick = () => {
  if (busy || camera.mode === 'ship')
   return;
  if (!prefabDialog.open)
   prefabDialog.showModal();
 };
 $('close-prefabs').onclick = () => prefabDialog.close();
 prefabDialog.addEventListener('close', () => $('prefabs').focus({preventScroll: true}));
 const cubeTabButtons = [...document.querySelectorAll('[data-cube-tab]')];
 const focusCubeTab = index => {
  const button = cubeTabButtons[(index + cubeTabButtons.length) % cubeTabButtons.length];
  setCubeTab(button.dataset.cubeTab);
  button.focus();
 };
 cubeTabButtons.forEach((button, index) => {
  button.onclick = () => setCubeTab(button.dataset.cubeTab);
  button.onkeydown = event => {
   if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    event.preventDefault();
    event.stopPropagation();
    focusCubeTab(index + 1);
   } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    event.preventDefault();
    event.stopPropagation();
    focusCubeTab(index - 1);
   } else if (event.key === 'Home') {
    event.preventDefault();
    event.stopPropagation();
    focusCubeTab(0);
   } else if (event.key === 'End') {
    event.preventDefault();
    event.stopPropagation();
    focusCubeTab(cubeTabButtons.length - 1);
   }
  };
 });
 $('edit-cube').onclick = () => {
  if (cubeModal.hidden)
   openCubeModal();
  else
   closeCubeModal();
 };
 $('close-cube-modal').onclick = closeCubeModal;
 textureViewport.addEventListener('pointerdown', event => {
  if (![0, 1, 2].includes(event.button) || cubeModal.hidden || !textureCamera)
   return;
  textureViewport.focus({preventScroll: true});
  textureViewport.setPointerCapture(event.pointerId);
  textureDrag = {id: event.pointerId, button: event.button, startX: event.clientX, startY: event.clientY,
   x: event.clientX, y: event.clientY, moved: false, pan: event.shiftKey || event.button === 1};
  event.preventDefault();
 });
 textureViewport.addEventListener('pointermove', event => {
  if (!textureDrag || textureDrag.id !== event.pointerId || !textureCamera)
   return;
  if (!textureDrag.moved && Math.hypot(event.clientX - textureDrag.startX, event.clientY - textureDrag.startY) < 3)
   return;
  const dx = event.clientX - textureDrag.x;
  const dy = event.clientY - textureDrag.y;
  textureDrag.moved = true;
  textureDrag.x = event.clientX;
  textureDrag.y = event.clientY;
  if (textureDrag.pan || event.shiftKey)
   textureCamera.pan(dx, dy, textureViewport.clientHeight);
  else
   textureCamera.look(dx, dy);
  queueSessionSave();
  scheduleTextureDraw();
 });
 function cancelTextureDrag(event) {
  if (textureDrag && (!event || textureDrag.id === event.pointerId))
   textureDrag = null;
 }
 textureViewport.addEventListener('pointerup', event => {
  if (!textureDrag || textureDrag.id !== event.pointerId)
   return;
  const drag = textureDrag;
  textureDrag = null;
  if (!drag.moved && drag.button === 0)
   selectCubeModalSide(event);
 });
 textureViewport.addEventListener('pointercancel', cancelTextureDrag);
 textureViewport.addEventListener('lostpointercapture', cancelTextureDrag);
 textureViewport.addEventListener('contextmenu', event => event.preventDefault());
 textureViewport.addEventListener('wheel', event => {
  if (cubeModal.hidden || !textureCamera)
   return;
  event.preventDefault();
  textureCamera.zoom(event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? textureViewport.clientHeight : 1));
  queueSessionSave();
  scheduleTextureDraw();
 }, {passive: false});
 $('add-object').onclick = () => attempt(() => {
  const [type, id] = $('object-type').value.split(':').map(Number);
  const {segment} = selection;
  const object = mine.addObject(segment, type, id);
  cancelInteraction();
  mode = 'object';
  multiSelection = new Set();
  selection = {mode, object, segment};
  refresh();
 });
 $('orientation-form').onsubmit = event => {
  event.preventDefault();
  attempt(() => {
   const turns = [['uvec', 'yaw'], ['rvec', 'pitch'], ['fvec', 'roll']]
    .map(([axis, field]) => [axis, (Number($(field).value) % 360) * Math.PI / 180])
    .filter(([, angle]) => angle);
   if (turns.length)
    turnObject(mine, turns);
   event.target.reset();
   refresh();
  });
 };
 $('face-open').onclick = () => attempt(() => {
  mine.faceOpenSpace(selection.object);
  refresh();
 });
 $('match-camera').onclick = () => attempt(() => {
  if ($('match-camera').disabled)
   return;
  const fvec = unit(camera.forward);
  // The camera basis is Descent's left-handed one, so the camera's right is the object's right.
  const rvec = unit(cross(camera.up, fvec));
  const uvec = cross(fvec, rvec);
  mine.orientObject(selection.object, {rvec, uvec, fvec}, true);
  refresh();
 });
 $('playtest').onclick = () => {
  if (!busy)
   startPlaytest().catch(error => message(error.message, true));
 };
 $('camera').onclick = () => {
  toggleCamera();
  canvas.focus({preventScroll: true});
 };
 $('display').onchange = $('hide-connected').onchange = $('inside-only').onchange = $('sprites').onchange = refresh;
 $('grid').onchange = queueSessionSave;
 $('extrude').onclick = extrude;
 for (const tool of geometryButtons)
  $(tool).onclick = $('inspect-' + tool).onclick = () => geometryAction(tool);
 $('join-parallel-sides').onclick = $('inspect-join-parallel-sides').onclick = joinParallelSides;
 $('nudge-form').onsubmit = event => {
  event.preventDefault();
  if ($('apply-nudge').disabled)
   return;
  attempt(() => {
   cancelInteraction();
   const delta = Object.fromEntries(axes.map(axis => {
    const value = Number($('nudge-' + axis).value);
    return [axis, transform === 'scale' ? 1 + value / 100 : value];
   }));
   const target = transformTarget(mine);
   mine.transformSelection(transform, target.mode, target, delta, Number($('grid').value));
   $('nudge-form').reset();
   refresh();
  });
 };
 $('delete').onclick = deleteSelection;
 $('undo').onclick = () => history('undo');
 $('redo').onclick = () => history('redo');
 $('maps').onclick = () => run(showMaps);
 $('close-maps').onclick = () => dialog.close();
 dialog.addEventListener('close', () => {
  if (!dialog.open)
   document.body.append(toast);
 });
 $('map-form').onsubmit = event => {
  event.preventDefault();
  run(async () => {
   const value = $('slug').value.trim();
   mapPath(value);
   if (value !== slug && (await api()).some(map => map.slug === value) &&
       !window.confirm('Replace the saved map ' + value + '?'))
    return;
   await saving(value);
   dialog.close();
  }, true);
 };
 $('save').onclick = () => run(() => slug ? saving(slug) : showMaps(), true);
 $('publish').onclick = () => run(async () => {
  if (!slug) {
   await showMaps();
   message('Save the current map with a slug before publishing.');
   return;
  }
  if (mine.dirty)
   await saving(slug);
  await publishing(slug);
 });

 $('import').onclick = () => $('import-file').click();
 $('import-file').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !confirmDiscard())
   return;
  run(async () => {
   if (!/\.(hog|rdl|rl2)$/i.test(file.name) || file.size > parser.LIMITS.fileBytes)
    throw new Error('Choose a Descent .hog, .rdl or .rl2 within the file size limit.');
   const imported = makeMine(new Uint8Array(await file.arrayBuffer()), file.name);
   imported.dirty = true;
   setMine(imported);
   message('Imported ' + file.name + '.');
  });
 };

 restoreSession();
 try {
  renderer = new window.RebwebRenderer(canvas);
 } catch (error) {
  $('viewport-error').textContent = error.message;
  $('viewport-error').hidden = false;
 }
 new ResizeObserver(scheduleDraw).observe(canvas);
 new ResizeObserver(scheduleTextureDraw).observe(textureViewport);
 if (cubeModalRestore) {
  const restore = cubeModalRestore;
  cubeModalRestore = null;
  openCubeModal({cube: restore.cube, camera: restore.camera});
 }
 refresh();
})();
