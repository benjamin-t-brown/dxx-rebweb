(function (root) {
 'use strict';

 const {add, sub, scale, dot, unit, cross, vec} = root.RebwebCamera;
 const {faces, face, objectRadius} = root.RebwebPick;
 const {SPECIALS, isStart, SEGMENT_EXIT, WALL_NONE, wallKind, emptyTextureIndex} = root.RebwebMapModel;
 const specialColors = new Map(SPECIALS.map(([id, , color]) => [id, color]));
 const wallColors = {
  door: [.95, .72, .28], blastable: [.95, .45, .2], illusion: [.5, .85, .75],
  grate: [.38, .72, .88], forcefield: [.25, .85, 1], open: [.35, .85, .45],
  overlay: [.72, .52, .92], cloaked: [.56, .66, 1],
 };
 const light = unit(vec(.3, .8, .5));
 const selectedColor = [.99, .74, .36];
 const wireColor = [.34, .65, .72];
 const shadedWire = [.22, .41, .46];
 const missingRed = [1, .08, .1];
 const axisColors = {x: [1, .26, .31], y: [.32, .94, .39], z: [.31, .65, 1]};

 function program(gl) {
  const compile = (type, source) => {
   const shader = gl.createShader(type);
   gl.shaderSource(shader, source);
   gl.compileShader(shader);
   if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
    throw new Error(gl.getShaderInfoLog(shader));
   return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, `#version 300 es
   layout(location=0) in vec3 position;
   layout(location=1) in vec3 color;
   uniform mat4 camera;
   uniform float pointSize;
   out vec3 tint;
   void main() {
    gl_Position = camera * vec4(position, 1.0);
    gl_PointSize = pointSize;
    tint = color;
   }`);
  const fragment = compile(gl.FRAGMENT_SHADER, `#version 300 es
   precision mediump float;
   uniform float opacity;
   in vec3 tint;
   out vec4 pixel;
   void main() { pixel = vec4(tint, opacity); }`);
  const shader = gl.createProgram();
  gl.attachShader(shader, vertex);
  gl.attachShader(shader, fragment);
  gl.linkProgram(shader);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(shader, gl.LINK_STATUS))
   throw new Error(gl.getProgramInfoLog(shader));
  return shader;
 }

 // Corner order for a side's two triangles, wound so every solid face has the same orientation relative to the
 // cube's outside.  That lets the GL cull one side of every face to show only the inside of the mine.
 function order(side) {
  const [a, b, c] = side.points;
  return dot(cross(sub(b, a), sub(c, a)), side.normal) >= 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2];
 }

 // Wall textures: one layer of a 2D texture array per texture number, a second layer for the overlay, and a
 // brightness that is either the face's flat shading or the level's baked light.
 function texturedProgram(gl) {
  const compile = (type, source) => {
   const shader = gl.createShader(type);
   gl.shaderSource(shader, source);
   gl.compileShader(shader);
   if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
    throw new Error(gl.getShaderInfoLog(shader));
   return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, `#version 300 es
   layout(location=0) in vec3 position;
   layout(location=1) in vec4 uvs;
   layout(location=2) in vec2 layers;
   layout(location=3) in vec2 shading;
   uniform mat4 camera;
   out vec4 uv;
   flat out vec2 layer;
   out vec2 shade;
   void main() {
    gl_Position = camera * vec4(position, 1.0);
    uv = uvs;
    layer = layers;
    shade = shading;
   }`);
  const fragment = compile(gl.FRAGMENT_SHADER, `#version 300 es
   precision mediump float;
   precision mediump sampler2DArray;
   uniform sampler2DArray textures;
   in vec4 uv;
   flat in vec2 layer;
   in vec2 shade;
   out vec4 pixel;
   void main() {
    vec4 color = layer.x >= 0.0 ? texture(textures, vec3(uv.xy, layer.x)) : vec4(.22, .34, .39, 1.0);
    if (layer.y >= 0.0) {
     vec4 over = texture(textures, vec3(uv.zw, layer.y));
     color = vec4(mix(color.rgb, over.rgb, over.a), max(color.a, over.a));
    }
    if (color.a < .5)
     discard;
    vec3 lit = color.rgb * clamp(shade.x, 0.0, 1.0);
    pixel = vec4(mix(lit, vec3(.99, .74, .36), shade.y * .28), 1.0);
   }`);
  const shader = gl.createProgram();
  gl.attachShader(shader, vertex);
  gl.attachShader(shader, fragment);
  gl.linkProgram(shader);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(shader, gl.LINK_STATUS))
   throw new Error(gl.getProgramInfoLog(shader));
  return shader;
 }

 // Powerup sprites: camera-facing quads, one layer of a texture array per powerup id.
 function spriteProgram(gl) {
  const compile = (type, source) => {
   const shader = gl.createShader(type);
   gl.shaderSource(shader, source);
   gl.compileShader(shader);
   if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
    throw new Error(gl.getShaderInfoLog(shader));
   return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, `#version 300 es
   layout(location=0) in vec3 center;
   layout(location=1) in vec2 corner;
   layout(location=2) in vec2 extra;
   uniform mat4 camera;
   uniform vec3 right;
   uniform vec3 up;
   out vec3 uv;
   void main() {
    gl_Position = camera * vec4(center + (right * corner.x + up * corner.y) * extra.y, 1.0);
    uv = vec3(corner.x * .5 + .5, .5 - corner.y * .5, extra.x);
   }`);
  const fragment = compile(gl.FRAGMENT_SHADER, `#version 300 es
   precision mediump float;
   precision mediump sampler2DArray;
   uniform sampler2DArray sprites;
   in vec3 uv;
   out vec4 pixel;
   void main() {
    vec4 color = texture(sprites, uv);
    if (color.a < .5)
     discard;
    pixel = vec4(color.rgb, 1.0);
   }`);
  const shader = gl.createProgram();
  gl.attachShader(shader, vertex);
  gl.attachShader(shader, fragment);
  gl.linkProgram(shader);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(shader, gl.LINK_STATUS))
   throw new Error(gl.getProgramInfoLog(shader));
  return shader;
 }

 class Renderer {
  constructor(canvas) {
   this.canvas = canvas;
   this.gl = canvas.getContext('webgl2', {antialias: true, alpha: false});
   if (!this.gl)
    throw new Error('WebGL2 is required to open the viewport');
   const gl = this.gl;
   const shaders = program(gl);
   gl.useProgram(shaders);
   this.cameraUniform = gl.getUniformLocation(shaders, 'camera');
   this.pointUniform = gl.getUniformLocation(shaders, 'pointSize');
   this.opacityUniform = gl.getUniformLocation(shaders, 'opacity');
   this.batches = ['fill', 'warning', 'marks', 'edges', 'accent', 'points', 'objects', 'orientation', 'links', 'handles', 'tips'].map(name => {
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (let index = 0; index < 2; index++) {
     gl.enableVertexAttribArray(index);
     gl.vertexAttribPointer(index, 3, gl.FLOAT, false, 24, index * 12);
    }
    return {name, vao, buffer, count: 0};
   });
   this.mainProgram = shaders;
   this.texturedProgram = texturedProgram(gl);
   gl.useProgram(this.texturedProgram);
   this.texturedCamera = gl.getUniformLocation(this.texturedProgram, 'camera');
   gl.uniform1i(gl.getUniformLocation(this.texturedProgram, 'textures'), 0);
   gl.useProgram(shaders);
   this.textured = {vao: gl.createVertexArray(), buffer: gl.createBuffer(), count: 0};
   gl.bindVertexArray(this.textured.vao);
   gl.bindBuffer(gl.ARRAY_BUFFER, this.textured.buffer);
   [[3, 0], [4, 12], [2, 28], [2, 36]].forEach(([size, offset], index) => {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 44, offset);
   });
   this.textureArray = null;
   this.textureKey = '';
   this.spriteProgram = spriteProgram(gl);
   gl.useProgram(this.spriteProgram);
   this.spriteUniforms = ['camera', 'right', 'up'].map(name => gl.getUniformLocation(this.spriteProgram, name));
   gl.uniform1i(gl.getUniformLocation(this.spriteProgram, 'sprites'), 1);
   gl.useProgram(shaders);
   this.spriteBatch = {vao: gl.createVertexArray(), buffer: gl.createBuffer(), count: 0};
   gl.bindVertexArray(this.spriteBatch.vao);
   gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBatch.buffer);
   [[3, 0], [2, 12], [2, 20]].forEach(([size, offset], index) => {
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 28, offset);
   });
   this.spriteArray = null;
   this.spriteKey = '';
   this.spriteLayers = new Set();
   gl.enable(gl.DEPTH_TEST);
   gl.depthFunc(gl.LEQUAL);
   gl.polygonOffset(1, 1);
   gl.cullFace(gl.BACK);
   gl.clearColor(.047, .065, .083, 1);
  }

  // textures: {count, size, rgba} from RebwebPig.wallTextures; `key` names the game data they came from.
  setTextures(key, textures) {
   const gl = this.gl;
   if (this.textureArray)
    gl.deleteTexture(this.textureArray);
   this.textureArray = null;
   this.textureKey = '';
   if (!textures)
    return;
   const layers = Math.min(textures.count, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS));
   const {size} = textures;
   this.textureArray = gl.createTexture();
   gl.activeTexture(gl.TEXTURE0);
   gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textureArray);
   gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.log2(size) + 1, gl.RGBA8, size, size, layers);
   gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, size, size, layers, gl.RGBA, gl.UNSIGNED_BYTE,
    new Uint8Array(textures.rgba.buffer, 0, layers * size * size * 4));
   gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
   this.textureKey = key;
   this.textureCount = layers;
  }

  // sprites: {count, size, rgba, present} from RebwebPig.powerupSprites.
  setSprites(key, sprites) {
   const gl = this.gl;
   if (this.spriteArray)
    gl.deleteTexture(this.spriteArray);
   this.spriteArray = null;
   this.spriteKey = '';
   this.spriteLayers = new Set();
   if (!sprites)
    return;
   const {size, count} = sprites;
   this.spriteArray = gl.createTexture();
   gl.activeTexture(gl.TEXTURE1);
   gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.spriteArray);
   gl.texStorage3D(gl.TEXTURE_2D_ARRAY, Math.log2(size) + 1, gl.RGBA8, size, size, count);
   gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, size, size, count, gl.RGBA, gl.UNSIGNED_BYTE,
    new Uint8Array(sprites.rgba.buffer, 0, count * size * size * 4));
   gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
   gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
   gl.activeTexture(gl.TEXTURE0);
   this.spriteKey = key;
   this.spriteLayers = new Set(sprites.present);
  }

  upload(name, values) {
   const batch = this.batches.find(entry => entry.name === name);
   const gl = this.gl;
   gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
   gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(values), gl.DYNAMIC_DRAW);
   batch.count = values.length / 6;
  }

  update(mine, selection, wireframe, mode, invalid, hideConnected = false, shading = '', interior = false, spritesOn = false,
   multiSelection = null, linkArrows = []) {
   this.interiorOnly = interior && !wireframe;
   this.showObjectsThroughWalls = mode === 'object';
   const geometry = {fill: [], warning: [], marks: [], edges: [], accent: [], points: [], objects: [], orientation: [], links: []};
   function vertices(batch, color, ...points) {
    for (const {x, y, z} of points)
     geometry[batch].push(x, y, z, ...color);
   }
   const addMissingTextureCross = (side) => {
    const [a, b, c, d] = side.points;
    const length = (from, to) => Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
    const size = Math.min(length(a, b), length(b, c), length(c, d), length(d, a));
    if (size <= 1e-6)
     return;
    const width = size * .09;
    for (const [startPoint, endPoint] of [[a, c], [b, d]]) {
     const span = sub(endPoint, startPoint);
     const spanLength = Math.hypot(span.x, span.y, span.z);
     if (spanLength <= 1e-6)
      continue;
     const axis = scale(span, 1 / spanLength);
     const across = unit(cross(axis, side.normal));
     const inset = spanLength * .05;
     const start = add(startPoint, scale(axis, inset));
     const end = add(endPoint, scale(axis, -inset));
     const half = width * .5;
     const p1 = add(start, scale(across, half));
     const p2 = add(start, scale(across, -half));
     const q1 = add(end, scale(across, half));
     const q2 = add(end, scale(across, -half));
     // Both windings keep the X visible from either side of the face.
     vertices('marks', missingRed, p1, q1, q2, p1, q2, p2, p2, q2, q1, p2, q1, p1);
    }
   };
   const emptyTexture = emptyTextureIndex(mine.game);
   const missingTexture = side => {
    const tmap = side.tmap;
    return !Number.isInteger(tmap) || tmap === 0xffff || tmap === emptyTexture;
   };

   const textured = [];
   const textureMode = !wireframe && (shading === 'textured' || shading === 'lit');
   const showTextures = !wireframe && !!this.textureArray && textureMode;
   const edges = new Map();
   for (const side of faces(mine)) {
    const active = (selection?.segment === side.segment &&
     (selection.mode === 'cube' || (selection.mode === 'side' && selection.side === side.side))) ||
     (mode === 'cube' && multiSelection?.has(side.segment));
    const [a, b, c, d] = side.points;
    const special = specialColors.get(mine.segments[side.segment].special);
    const sideRecord = mine.segments[side.segment].sides[side.side];
    const wall = sideRecord.wall !== WALL_NONE ? mine.walls[sideRecord.wall] : null;
    const wallColor = wall ? wallColors[wallKind(mine, wall, sideRecord)] || [.78, .72, .82] : null;
    const textureMissing = side.solid && !sideRecord.previewOpen && missingTexture(sideRecord);
    if (showTextures && side.solid && !textureMissing) {
     const cube = mine.segments[side.segment].sides[side.side];
     const flat = .6 + .4 * Math.abs(dot(side.normal, light));
     const base = cube.tmap < this.textureCount ? cube.tmap : -1;
     const over = cube.tmap2 !== 0xffff && (cube.tmap2 & 0x3fff) && (cube.tmap2 & 0x3fff) < this.textureCount ?
      cube.tmap2 & 0x3fff : -1;
     const turn = (cube.tmap2 >> 14) & 3;
     const rotate = ({u, v}) => [[u, v], [1 - v, u], [1 - u, 1 - v], [v, 1 - u]][turn];
     const corner = i => {
      const {u, v, l} = cube.uvls[i] || {u: 0, v: 0, l: .75};
      return [side.points[i].x, side.points[i].y, side.points[i].z, u, v, ...rotate({u, v}), base, over,
       shading === 'lit' ? Math.max(.12, Math.min(1, l)) : flat, active ? 1 : 0];
     };
     const corners = [0, 1, 2, 3].map(corner);
     for (const i of order(side))
      textured.push(...corners[i]);
    } else if (!wireframe && side.solid && !(textureMode && textureMissing)) {
     const intensity = .52 + .45 * Math.abs(dot(side.normal, light));
     const color = active ? [.52, .36, .19] : wallColor || special || [.22, .34, .39];
     vertices('fill', color.map(value => value * intensity), ...order(side).map(i => side.points[i]));
    }
    if (textureMode && textureMissing)
     addMissingTextureCross(side);
    if (invalid.has(side.segment))
     vertices('warning', [1, .09, .13], ...order(side).map(i => side.points[i]));
    for (let i = 0; i < 4; i++) {
     const first = side.indices[i];
     const second = side.indices[(i + 1) % 4];
     const key = first < second ? first + ':' + second : second + ':' + first;
     const previous = edges.get(key);
     const open = mine.segments[side.segment].children[side.side] < SEGMENT_EXIT &&
      mine.segments[side.segment].sides[side.side].wall === WALL_NONE;
     edges.set(key, {active: active || previous?.active, color: wallColor || special || previous?.color,
      missing: textureMissing || previous?.missing, open: open || previous?.open,
      normals: open ? previous?.normals || [] : [...previous?.normals || [], side.normal]});
    }
   }
   for (const [key, {active, color, missing, open, normals}] of edges) {
    // Where cubes open into each other, hide the edges that are only seams: ones inside open space, or between
    // coplanar walls.  Creases and the outlines of openings stay.
    if (hideConnected && open && !active &&
     normals.every(normal => dot(normal, normals[0]) > .999) && normals.length !== 1)
     continue;
    const points = key.split(':').map(index => mine.vertices[index]);
    const highlightMissing = wireframe && missing;
    vertices(active && !highlightMissing ? 'accent' : 'edges',
     highlightMissing ? missingRed : active ? selectedColor : color || (wireframe ? wireColor : shadedWire), ...points);
   }
   if (mode === 'vertex')
    for (const point of mine.vertices)
     vertices('points', wireColor, point);

   if (selection && selection.mode !== 'object') {
    if (selection.vertex !== undefined)
     vertices('points', selectedColor, mine.vertices[selection.vertex]);
    if (selection.edge)
     vertices('accent', selectedColor, ...selection.edge.map(index => mine.vertices[index]));
    const {center, normal, points} = face(mine, selection.segment, selection.side);
    const tip = add(center, scale(normal, 4));
    const shoulder = add(center, scale(normal, 2.4));
    const across = unit(cross(normal, sub(points[1], points[0])));
    vertices('accent', selectedColor, center, tip, tip, add(shoulder, across), tip, add(shoulder, scale(across, -1)));
   }

   const sprites = [];
   const useSprites = spritesOn && !!this.spriteArray;
   mine.objects.forEach((object, index) => {
    const radius = objectRadius(object);
    if (useSprites && object.type === 7 && this.spriteLayers.has(object.id)) {
     const half = Math.max(1.5, radius * 1.8);
     for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]])
      sprites.push(object.pos.x, object.pos.y, object.pos.z, x, y, object.id, half);
     if (!(selection?.mode === 'object' && selection.object === index))
      return;
    }
    const points = [vec(1), vec(-1), vec(0, 1), vec(0, -1), vec(0, 0, 1), vec(0, 0, -1)]
     .map(axis => add(object.pos, scale(axis, radius)));
    const start = isStart(object);
    const selected = selection?.mode === 'object' && selection.object === index;
    const color = object.type === 9 ? [1, .26, .24] : start
     ? (selected ? [.45, 1, .68] : [.23, .95, 1])
     : (selected ? selectedColor : [.91, .64, 1]);
    if (selected && object.orient) {
     const {rvec, uvec, fvec} = object.orient;
     const arrows = [
      [fvec, rvec, uvec, [.23, .95, 1], 2.8],
      [uvec, fvec, rvec, axisColors.y, 2.1],
      [rvec, uvec, fvec, axisColors.x, 2.1],
     ];
     for (const [axis, across, other, tint, size] of arrows) {
      const tip = add(object.pos, scale(axis, radius * size));
      const shoulder = sub(tip, scale(axis, radius * .5));
      vertices('orientation', tint, object.pos, tip);
      for (const direction of [across, other])
       for (const sign of [-1, 1])
        vertices('orientation', tint, tip, add(shoulder, scale(direction, sign * radius * .3)));
     }
    }
    if (start && object.orient) {
     const {rvec, uvec, fvec} = object.orient;
     const nose = add(object.pos, scale(fvec, radius));
     const tail = add(object.pos, scale(fvec, -radius));
     const left = add(tail, scale(rvec, -radius));
     const right = add(tail, scale(rvec, radius));
     vertices('objects', color, nose, left, left, right, right, nose,
      tail, add(tail, scale(uvec, radius * .5)));
     if (!selected) {
      const tip = add(nose, scale(fvec, radius * 1.5));
      const shoulder = add(nose, scale(fvec, radius));
      vertices('objects', color, nose, tip, tip, add(shoulder, scale(rvec, .4)),
       tip, add(shoulder, scale(rvec, -.4)));
     }
     return;
    }
    for (let i = 0; i < points.length; i++)
     for (let j = i + 1; j < points.length; j++)
      if (Math.floor(i / 2) !== Math.floor(j / 2))
       vertices('objects', color, points[i], points[j]);
   });

   for (const arrow of linkArrows || []) {
    const {from, to, color = [1, .82, .25]} = arrow;
    const span = sub(to, from);
    const distance = Math.hypot(span.x, span.y, span.z);
    if (distance < .08)
     continue;
    const axis = scale(span, 1 / distance);
    const back = add(to, scale(axis, -Math.min(5, distance * .3)));
    const side = unit(cross(axis, Math.abs(axis.y) > .9 ? vec(1, 0, 0) : vec(0, 1, 0)));
    const side2 = cross(axis, side);
    const barb = Math.min(1.8, distance * .18);
    vertices('links', color, from, to, to, add(back, scale(side, barb)), to, add(back, scale(side, -barb)),
     to, add(back, scale(side2, barb)), to, add(back, scale(side2, -barb)));
   }
   for (const [name, values] of Object.entries(geometry))
    this.upload(name, values);
   const {gl} = this;
   gl.bindBuffer(gl.ARRAY_BUFFER, this.textured.buffer);
   gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(textured), gl.DYNAMIC_DRAW);
   this.textured.count = textured.length / 11;
   gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBatch.buffer);
   gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(sprites), gl.DYNAMIC_DRAW);
   this.spriteBatch.count = sprites.length / 7;
  }

  draw(camera, gizmo, activeAxis) {
   const {canvas, gl} = this;
   const handles = [];
   const tips = [];
   for (const {key, axis, points} of gizmo?.handles || []) {
    const color = activeAxis === key ? [1, .96, .75] : axisColors[key];
    const put = (batch, point) => batch.push(point.x, point.y, point.z, ...color);
    for (let i = 1; i < points.length; i++) {
     put(handles, points[i - 1]);
     put(handles, points[i]);
    }
    const tip = points.at(-1);
    if (gizmo.mode === 'scale')
     put(tips, tip);
    if (gizmo.mode === 'move') {
     const base = sub(tip, scale(axis, gizmo.size * .18));
     for (const direction of [vec(1), vec(0, 1), vec(0, 0, 1)].filter(value => !dot(axis, value))) {
      for (const sign of [-1, 1]) {
       put(handles, tip);
       put(handles, add(base, scale(direction, sign * gizmo.size * .075)));
      }
     }
    }
   }
   this.upload('handles', handles);
   this.upload('tips', tips);
   const ratio = Math.min(root.devicePixelRatio || 1, 2);
   const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
   const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
   if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
   }
   gl.viewport(0, 0, width, height);
   gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
   gl.uniformMatrix4fv(this.cameraUniform, false, camera.matrix(width / height));
   gl.uniform1f(this.pointUniform, 6 * ratio);
   if (this.textured.count && this.textureArray) {
    gl.useProgram(this.texturedProgram);
    gl.uniformMatrix4fv(this.texturedCamera, false, camera.matrix(width / height));
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.textureArray);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    if (this.interiorOnly)
     gl.enable(gl.CULL_FACE);
    gl.bindVertexArray(this.textured.vao);
    gl.drawArrays(gl.TRIANGLES, 0, this.textured.count);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.useProgram(this.mainProgram);
   }
   if (this.spriteBatch.count && this.spriteArray) {
    gl.useProgram(this.spriteProgram);
    const [cameraUniform, rightUniform, upUniform] = this.spriteUniforms;
    gl.uniformMatrix4fv(cameraUniform, false, camera.matrix(width / height));
    gl.uniform3f(rightUniform, camera.right.x, camera.right.y, camera.right.z);
    gl.uniform3f(upUniform, camera.up.x, camera.up.y, camera.up.z);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.spriteArray);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(this.spriteBatch.vao);
    gl.drawArrays(gl.TRIANGLES, 0, this.spriteBatch.count);
    gl.useProgram(this.mainProgram);
   }
   for (const batch of this.batches) {
    const {name} = batch;
    const surface = name === 'fill' || name === 'warning' || name === 'marks';
    const points = name === 'points' || name === 'tips';
    const overlay = name === 'handles' || name === 'tips' || name === 'orientation' ||
     name === 'links' || (name === 'objects' && this.showObjectsThroughWalls);
    if (surface)
     gl.enable(gl.POLYGON_OFFSET_FILL);
    if (surface && this.interiorOnly)
     gl.enable(gl.CULL_FACE);
    if (overlay)
     gl.disable(gl.DEPTH_TEST);
    if (name === 'warning') {
     gl.enable(gl.BLEND);
     gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
     gl.depthMask(false);
    }
    gl.uniform1f(this.opacityUniform, name === 'warning' ? .29 : 1);
    gl.uniform1f(this.pointUniform, (name === 'tips' ? 9 : 6) * ratio);
    gl.bindVertexArray(batch.vao);
    gl.drawArrays(surface ? gl.TRIANGLES : points ? gl.POINTS : gl.LINES, 0, batch.count);
    if (name === 'warning') {
     gl.disable(gl.BLEND);
     gl.depthMask(true);
    }
    if (overlay)
     gl.enable(gl.DEPTH_TEST);
    if (surface) {
     gl.disable(gl.CULL_FACE);
     gl.disable(gl.POLYGON_OFFSET_FILL);
    }
   }
  }
 }

 root.RebwebRenderer = Renderer;
}(window));
