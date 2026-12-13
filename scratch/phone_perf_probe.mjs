// Run with the phone's Chrome DevTools forwarded to 127.0.0.1:9222 (adb forward tcp:9222 localabstract:chrome_devtools_remote[_<pid>]) and a DXX level running.
// Phone perf probe over adb-forwarded DevTools (127.0.0.1:9222). Usage: node phone_probe.mjs [fps|audio|profile|all]
const mode = process.argv[2] || 'all';
const kill = setTimeout(() => { console.error('TIMEOUT'); process.exit(3); }, 120000);
const list = await (await fetch('http://127.0.0.1:9222/json/list')).json();
const tab = list.find((t) => t.type === 'page' && /dxx\.revirtualis\.com/.test(t.url));
if (!tab) { console.error('no dxx tab'); process.exit(2); }
const ws = new WebSocket(tab.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let id = 0; const pend = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pend.set(n, (m) => m.error ? rej(new Error(method + ': ' + m.error.message)) : res(m.result)); ws.send(JSON.stringify({ id: n, method, params })); });
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };

const FPS = (ms) => `new Promise((res) => { let n = 0, worst = 0, last = performance.now(); const t0 = last;
	let lt = 0; let lto; try { lto = new PerformanceObserver((l) => { for (const e of l.getEntries()) lt += e.duration; }); lto.observe({ type: 'longtask' }); } catch (e) {}
	function f(t) { const now = performance.now(); worst = Math.max(worst, now - last); last = now; n++; if (now - t0 < ${ms}) requestAnimationFrame(f); else { try { lto && lto.disconnect(); } catch (e) {} res({ fps: +(n * 1000 / (now - t0)).toFixed(1), worstFrameMs: Math.round(worst), longTaskMsPerSec: Math.round(lt * 1000 / (now - t0)) }); } }
	requestAnimationFrame(f); })`;

const info = await ev(`(() => {
	const c = document.getElementById('canvas');
	let gl = null; try { gl = c && (c.getContext('webgl') || c.getContext('experimental-webgl')); } catch (e) {}
	let renderer = null; try { const x = gl && gl.getExtension('WEBGL_debug_renderer_info'); renderer = x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : (gl && gl.getParameter(gl.RENDERER)); } catch (e) {}
	const ac = (window.Module && Module.SDL2 && Module.SDL2.audioContext) || null;
	const r = c && c.getBoundingClientRect();
	return { url: location.pathname + location.search, dpr: devicePixelRatio, inner: [innerWidth, innerHeight], canvas: c && [c.width, c.height], cssCanvas: r && [Math.round(r.width), Math.round(r.height)],
		renderer, gameplay: !!(window.Module && Module.dxxGameplayActive), touchMode: !!(window.Module && Module.dxxTouchMode), phone: document.body.classList.contains('phone'),
		audio: ac ? { state: ac.state, rate: ac.sampleRate, base: ac.baseLatency } : null, hw: navigator.hardwareConcurrency, ua: navigator.userAgent.slice(0, 80) };
})()`);
console.log('INFO', JSON.stringify(info));

if (mode === 'fps' || mode === 'all' || mode === 'audio') {
	console.log('FPS baseline', JSON.stringify(await ev(FPS(5000))));
}
if (mode === 'audio' || mode === 'all') {
	const had = await ev(`(async () => { const ac = window.Module && Module.SDL2 && Module.SDL2.audioContext; if (!ac) return 'no-ctx'; await ac.suspend(); return ac.state; })()`);
	console.log('audio suspended:', had);
	console.log('FPS audio off', JSON.stringify(await ev(FPS(5000))));
	console.log('audio resumed:', await ev(`(async () => { const ac = window.Module && Module.SDL2 && Module.SDL2.audioContext; if (!ac) return 'no-ctx'; await ac.resume(); return ac.state; })()`));
}
if (mode === 'profile' || mode === 'all') {
	await send('Profiler.enable');
	await send('Profiler.setSamplingInterval', { interval: 500 });
	await send('Profiler.start');
	await new Promise((r) => setTimeout(r, 5000));
	const { profile } = await send('Profiler.stop');
	const self = new Map(); const byId = new Map(profile.nodes.map((n) => [n.id, n]));
	const dt = profile.timeDeltas; let total = 0;
	profile.samples.forEach((sid, i) => { const n = byId.get(sid); const key = (n.callFrame.functionName || '(anon)') + ' ' + (n.callFrame.url || '').split('/').pop().split('?')[0]; const d = dt[i] || 0; total += d; self.set(key, (self.get(key) || 0) + d); });
	const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, v]) => `${(100 * v / total).toFixed(1)}% ${k}`);
	console.log('PROFILE top self time over', (total / 1e6).toFixed(1), 's:\n  ' + top.join('\n  '));
}
clearTimeout(kill); ws.close(); process.exit(0);
