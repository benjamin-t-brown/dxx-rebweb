#!/usr/bin/env node
/*
 * Silent headless check for the browser shell's game data (run from the repository root:
 * node scratch/verify_retail_flush.mjs).  A running D2X tab holds the real retail descent2.hog (installed from the
 * local retail zip) in memory.  Another tab then stores a different retail-sized descent2.hog in IndexedDB, and the
 * first tab flushes.  The flush must not write its load-time /data copy back over it, and /home/web must still
 * persist.  Chrome runs --headless=new --mute-audio with pointer lock and fullscreen stubbed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const wait = ms => new Promise(r => setTimeout(r, ms));
const CHROME_BIN = [
	process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/chromium',
].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) {
	console.error('ERROR: No Chrome/Chromium binary found (set CHROME_PATH).');
	process.exit(2);
}
const MIB = 1048576;

const STUB_SCRIPT = `(() => {
	let lockEl = null, fsEl = null;
	Object.defineProperty(document, 'pointerLockElement', { configurable: true, get() { return lockEl; } });
	Object.defineProperty(document, 'fullscreenElement', { configurable: true, get() { return fsEl; } });
	Element.prototype.requestPointerLock = function () { lockEl = this; return Promise.resolve(); };
	Document.prototype.exitPointerLock = function () { lockEl = null; };
	Element.prototype.requestFullscreen = function () { fsEl = this; return Promise.resolve(); };
	Document.prototype.exitFullscreen = function () { fsEl = null; return Promise.resolve(); };
	if (!navigator.keyboard) Object.defineProperty(navigator, 'keyboard', { configurable: true, value: {} });
	navigator.keyboard.lock = function () { return Promise.resolve(); };
	navigator.keyboard.unlock = function () {};
})();`;

function freePort() {
	return new Promise((resolve, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
	});
}

async function waitUntil(fn, timeoutMs, stepMs = 200, what = 'condition') {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let v = null;
		try { v = await fn(); } catch (e) { v = null; }
		if (v) return v;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await wait(stepMs);
	}
}

function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		let seq = 0;
		ws.onopen = () => resolve({
			send(method, params = {}) {
				return new Promise((res, rej) => {
					const id = ++seq;
					pending.set(id, { res, rej });
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			close() { try { ws.close(); } catch {} },
		});
		ws.onerror = reject;
		ws.onmessage = ({ data }) => {
			const msg = JSON.parse(String(data));
			if (msg.id && pending.has(msg.id)) {
				const { res, rej } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result);
			}
		};
	});
}

async function httpJson(url) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return r.json();
}

// The Go toolchain lives in the MSYS2 UCRT64 bin directory on this machine; put it first on PATH.
const env = { ...process.env };
for (const bin of ['C:\\progs\\msys2\\ucrt64\\bin', 'C:\\msys64\\ucrt64\\bin']) {
	if (fs.existsSync(bin)) {
		env.PATH = bin + path.delimiter + env.PATH;
		break;
	}
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-retail-flush-'));
const procs = [];
let chrome = null, browser = null;
const log = (...a) => console.log(...a);

async function main() {
	const gwExe = path.join(tmp, 'dxx-gateway' + (process.platform === 'win32' ? '.exe' : ''));
	const build = spawnSync('go', ['build', '-o', gwExe, './cmd/dxx-gateway'], { cwd: path.join(ROOT, 'gateway'), env, encoding: 'utf8' });
	if (build.status !== 0) throw new Error('go build failed: ' + build.stdout + build.stderr);
	const port = await freePort();
	// The real D2 retail zip, packed by run_smoke_stack.py's packager, is what tab A installs and boots.
	const retailDir = ['C:\\Games\\d2x-rebirth', process.env.DXX_D2_RETAIL].filter(Boolean).find(d => fs.existsSync(path.join(d, 'descent2.hog')));
	if (!retailDir) throw new Error('No local retail D2 data (set DXX_D2_RETAIL).');
	const zipDir = path.join(tmp, 'retail');
	fs.mkdirSync(zipDir);
	const pack = spawnSync('python', ['-I', '-c', 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; r.package_retail("d2", pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), False)', retailDir, zipDir], { cwd: ROOT, encoding: 'utf8' });
	if (pack.status !== 0) throw new Error('packaging the D2 retail zip failed: ' + pack.stdout + pack.stderr);
	const gwCfg = {
		listen: `127.0.0.1:${port}`,
		missions_dir: path.join(tmp, 'missions'),
		public_ws_base: `ws://127.0.0.1:${port}`,
		allowed_origins: [`127.0.0.1:${port}`],
		web: { enabled: true, wasm_dir: path.join(ROOT, 'build-wasm'), local_retail_dir: zipDir },
		servers: [],
	};
	fs.mkdirSync(gwCfg.missions_dir, { recursive: true });
	const cfgPath = path.join(tmp, 'gateway.json');
	fs.writeFileSync(cfgPath, JSON.stringify(gwCfg, null, 2));
	const gw = spawn(gwExe, ['-config', cfgPath], { env, windowsHide: true, stdio: 'ignore' });
	procs.push(gw);
	const origin = `http://127.0.0.1:${port}`;
	await waitUntil(() => httpJson(`${origin}/api/web-config`), 30_000, 300, 'gateway');

	const userDataDir = path.join(tmp, 'chrome');
	chrome = spawn(CHROME_BIN, [
		'--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
		'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
		'--window-size=900,720', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank',
	], { windowsHide: true, stdio: 'ignore' });
	const cdpPort = await waitUntil(() => {
		const first = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim();
		return /^\d+$/.test(first) ? first : null;
	}, 15_000, 100, 'Chrome DevTools port');
	const ver = await httpJson(`http://127.0.0.1:${cdpPort}/json/version`);
	browser = await connectCdp(ver.webSocketDebuggerUrl);
	const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });

	const openTab = async (url) => {
		const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
		const targets = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`);
		const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl);
		await cdp.send('Page.enable');
		await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
		const ev = async expr => {
			const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
			if (res.exceptionDetails) throw new Error('eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
			return res.result.value;
		};
		await cdp.send('Page.navigate', { url });
		await waitUntil(() => ev('!!window.DxxShell && !!window.DxxShareware'), 20_000, 150, 'Web Shell');
		return { cdp, ev };
	};

	const idbSizes = (ev) => ev(`DxxShareware.cachedFiles(indexedDB, 'd2').then(m => JSON.stringify([...m].map(([k, v]) => [k, v])))`).then(JSON.parse);
	const sizeOf = (sizes, name) => { const e = sizes.find(([k]) => k === name); return e && e[1] ? e[1].size : undefined; };

	// Tab A: install the real D2 retail zip from the Game Data modal's URL field, then boot the engine in windowed
	// singleplayer.  Its load-time copy of /data is what the flush below must not write back.
	const retailHog = fs.readdirSync(retailDir).find(n => n.toLowerCase() === 'descent2.hog');
	const retailHogBytes = fs.statSync(path.join(retailDir, retailHog)).size;
	const a = await openTab(`${origin}/?game=d2`);
	await a.ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(`${origin}/local-retail/d2-retail.zip`)}; document.getElementById('data-url-load').click(); true`);
	await waitUntil(() => a.ev(`document.getElementById('game-badge').textContent === 'D2X Retail'`), 180_000, 500, 'retail zip installed in tab A');
	await a.ev(`DxxShell.closeModals(); DxxShell.start(false, ''); true`);
	await waitUntil(() => a.ev(`!!(window.Module && Module.FS && Module.dxxIDBFSLoaded && Module.FS.analyzePath('/data/descent2.hog').exists)`), 120_000, 300, 'engine loaded data in tab A');
	const inMemory = await a.ev(`Module.FS.stat('/data/descent2.hog').size`);
	log('tab A: engine /data/descent2.hog in memory =', inMemory, 'bytes');
	if (inMemory !== retailHogBytes) throw new Error('expected the installed retail descent2.hog in tab A memory');

	// Tab B: write a different retail-sized descent2.hog into IndexedDB (the same write installFromZipBytes makes).
	const b = await openTab(`${origin}/?game=d2`);
	await b.ev(`DxxShareware.storeFiles(indexedDB, [{path: '/data/descent2.hog', bytes: (() => { const h = new Uint8Array(5 * 1048576); h.set([0x44, 0x48, 0x46]); new DataView(h.buffer).setUint32(16, h.length - 20, true); return h; })()}], null).then(() => true)`);
	let sizes = await idbSizes(b.ev);
	if (sizeOf(sizes, 'descent2.hog') !== 5 * MIB) throw new Error('retail hog not stored: ' + JSON.stringify(sizes));
	log('tab B: retail-sized descent2.hog stored');

	// Tab A flushes its IDBFS (a save), and /home/web writes must still persist.
	await a.ev(`Module.FS.writeFile('/home/web/flushcheck.txt', 'kept'); new Promise(res => Module.dxxFlushFS(res)).then(() => true)`);
	sizes = await idbSizes(b.ev);
	const hogAfter = sizeOf(sizes, 'descent2.hog');
	log('after tab A flush: descent2.hog =', hogAfter);
	if (hogAfter !== 5 * MIB) throw new Error('tab A flush overwrote retail data');
	const homeKept = await b.ev(`new Promise((res, rej) => { const r = indexedDB.open('/home/web'); r.onerror = () => rej(r.error); r.onsuccess = () => { const db = r.result; const t = db.transaction('FILE_DATA'); const g = t.objectStore('FILE_DATA').get('/home/web/flushcheck.txt'); g.onsuccess = () => { db.close(); res(!!g.result); }; }; })`);
	if (!homeKept) throw new Error('/home/web write did not persist');
	log('tab A flush: /home/web still persists');

	// The shareware demo cannot be installed from the shell: the Game Data modal has no demo control.
	const demoControl = await a.ev(`!!document.getElementById('data-shareware-btn') || !!document.getElementById('data-shareware')`);
	if (demoControl) throw new Error('the Game Data modal still offers the shareware demo');
	sizes = await idbSizes(b.ev);
	if (sizeOf(sizes, 'descent2.hog') !== 5 * MIB) throw new Error('retail descent2.hog changed');

	// Tab B reloads: the badge reflects the cached retail edition.
	await b.ev(`location.reload(); true`);
	await waitUntil(() => b.ev(`!!window.DxxShell && document.getElementById('game-badge').textContent === 'D2X Retail'`), 30_000, 300, 'D2X Retail badge');
	log('tab B reload: badge D2X Retail');
	log('ALL FLUSH CHECKS PASSED');
}

main().catch(e => { console.error('FAILED:', e); process.exitCode = 1; })
	.finally(async () => {
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		for (const p of procs) { try { p.kill(); } catch {} }
		await wait(500);
		try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
	});
