// Run with the phone's Chrome DevTools forwarded to 127.0.0.1:9222 (adb forward tcp:9222 localabstract:chrome_devtools_remote[_<pid>]) and a DXX level running.
// Live A/B: redirect each ARRAY_BUFFER bufferSubData into its own small pooled buffer (bufferData), remapping the
// following vertexAttribPointer offsets, so no write ever touches a buffer the GPU may still be reading.
const kill = setTimeout(() => { console.error('TIMEOUT'); process.exit(3); }, 110000);
const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const tab = list.find((t) => t.type === 'page' && /dxx\.revirtualis\.com/.test(t.url));
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pend = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
const ev = (expr) => new Promise((res, rej) => { const n = ++id; pend.set(n, (m) => m.error || m.result.exceptionDetails ? rej(new Error(JSON.stringify(m.error || m.result.exceptionDetails).slice(0, 300))) : res(m.result.result.value)); ws.send(JSON.stringify({ id: n, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } })); });
const FPS = (ms) => `new Promise((res) => { let n = 0, last = performance.now(); const t0 = last; function f() { const now = performance.now(); n++; if (now - t0 < ${ms}) requestAnimationFrame(f); else res(+(n * 1000 / (now - t0)).toFixed(1)); } requestAnimationFrame(f); })`;
const PATCH = `(() => { const P = WebGLRenderingContext.prototype; if (P.__pool) return 'already';
	const o = { bsd: P.bufferSubData, bind: P.bindBuffer, vap: P.vertexAttribPointer };
	const st = { pool: [], i: 0, bound: null, base: 0, active: null, hits: 0 };
	P.__pool = { o, st };
	P.bindBuffer = function (t, b) { if (t === this.ARRAY_BUFFER) { st.bound = b; st.active = null; } return o.bind.call(this, t, b); };
	P.bufferSubData = function (t, off, d, ...r) {
		if (t !== this.ARRAY_BUFFER || r.length || !d || d.byteLength === undefined) return o.bsd.call(this, t, off, d, ...r);
		if (st.pool.length < 1024) st.pool.push(this.createBuffer());
		const b = st.pool[st.i]; st.i = (st.i + 1) % 1024;
		o.bind.call(this, t, b); this.bufferData(t, d, this.STREAM_DRAW); st.active = b; st.base = off; st.hits++;
	};
	P.vertexAttribPointer = function (idx, size, type, norm, stride, off) {
		if (st.active) off -= st.base;
		return o.vap.call(this, idx, size, type, norm, stride, off);
	};
	return 'patched'; })()`;
const UNPATCH = `(() => { const P = WebGLRenderingContext.prototype; const p = P.__pool; if (!p) return 'none';
	P.bufferSubData = p.o.bsd; P.bindBuffer = p.o.bind; P.vertexAttribPointer = p.o.vap; const h = p.st.hits; delete P.__pool; return 'restored after ' + h + ' redirected uploads'; })()`;
console.log('in game:', await ev('!!Module.dxxGameplayActive'));
for (let i = 0; i < 3; i++) {
	const a = await ev(FPS(4000));
	console.log(await ev(PATCH)); await new Promise((r) => setTimeout(r, 500));
	const b = await ev(FPS(4000));
	console.log(await ev(UNPATCH));
	console.log(`round ${i + 1}: stock ${a} fps, pooled ${b} fps`);
}
clearTimeout(kill); ws.close(); process.exit(0);
