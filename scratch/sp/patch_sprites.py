import os
os.chdir(r'C:\progs\dxx-rebirth-dedicated\rebweb-editor\web')

def sub(path, old, new):
    s = open(path, encoding='utf-8', newline='').read()
    assert s.count(old) == 1, (path, old[:70])
    open(path, 'w', encoding='utf-8', newline='').write(s.replace(old, new))

p = 'editor_gl.js'
sub(p, """   this.textureArray = null;
   this.textureKey = '';
   gl.enable(gl.DEPTH_TEST);""", """   this.textureArray = null;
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
   gl.enable(gl.DEPTH_TEST);""")
sub(p, " class Renderer {", """ // Powerup sprites: camera-facing quads, one layer of a texture array per powerup id.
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

 class Renderer {""")
sub(p, """  upload(name, values) {""", """  // sprites: {count, size, rgba, present} from RebwebPig.powerupSprites.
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

  upload(name, values) {""")
sub(p, "shading = '', interior = false) {", "shading = '', interior = false, spritesOn = false) {")
sub(p, """   mine.objects.forEach((object, index) => {
    const radius = objectRadius(object);""", """   const sprites = [];
   const useSprites = spritesOn && !!this.spriteArray;
   mine.objects.forEach((object, index) => {
    const radius = objectRadius(object);
    if (useSprites && object.type === 7 && this.spriteLayers.has(object.id)) {
     const half = Math.max(1.15, radius * 1.4);
     for (const [x, y] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]])
      sprites.push(object.pos.x, object.pos.y, object.pos.z, x, y, object.id, half);
     if (!(selection?.mode === 'object' && selection.object === index))
      return;
    }""")
sub(p, """   this.textured.count = textured.length / 11;
  }""", """   this.textured.count = textured.length / 11;
   gl.bindBuffer(gl.ARRAY_BUFFER, this.spriteBatch.buffer);
   gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(sprites), gl.DYNAMIC_DRAW);
   this.spriteBatch.count = sprites.length / 7;
  }""")
sub(p, """   for (const batch of this.batches) {
    const {name} = batch;""", """   if (this.spriteBatch.count && this.spriteArray) {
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
    const {name} = batch;""")

sub('index.html', '''   <label class="check" title="Show only the inside''', '''   <label class="check" title="Draw powerups as their in-game sprites instead of wireframes (needs game data)"><input id="sprites" type="checkbox"> Sprites</label>
   <label class="check" title="Show only the inside''')
sub('editor.js', "    insideOnly: $('inside-only').checked,", "    insideOnly: $('inside-only').checked, sprites: $('sprites').checked,")
sub('editor.js', "   $('inside-only').checked = saved.insideOnly === true;", "   $('inside-only').checked = saved.insideOnly === true;\n   $('sprites').checked = saved.sprites === true;")
sub('editor.js', "syncTextures() ? $('display').value : '', $('inside-only').checked);", "syncTextures() ? $('display').value : '', $('inside-only').checked, syncSprites());")
sub('editor.js', "$('inside-only').onchange = refresh;", "$('inside-only').onchange = $('sprites').onchange = refresh;")
sub('editor.js', """ function refresh() {""", """ // Powerup sprites come from the same game data; the PIG group does not matter for them.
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

 function refresh() {""")
print('patched')
