// Usage: node contrib/emscripten/check_wasm_no_debug.mjs <file.wasm>...
// Lists custom sections and fails if any .debug* section is present.
import fs from 'node:fs';
let bad = 0;
for (const file of process.argv.slice(2)) {
  const b = fs.readFileSync(file);
  let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  const customs = [];
  while (p < b.length) {
    const id = b[p++], size = leb(), end = p + size;
    if (id === 0) { const n = leb(); customs.push([b.toString('utf8', p, p + n), size]); }
    p = end;
  }
  const dbg = customs.filter(([n]) => n.startsWith('.debug'));
  console.log(`${file}: ${(b.length / 1e6).toFixed(2)} MB, custom: ${customs.map(([n, s]) => `${n}=${s}`).join(' ') || '(none)'}`);
  if (dbg.length) { console.error(`FAIL ${file}: has ${dbg.map(d => d[0]).join(', ')}`); bad = 1; }
}
process.exit(bad);
