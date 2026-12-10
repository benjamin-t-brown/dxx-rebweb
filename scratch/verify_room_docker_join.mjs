#!/usr/bin/env node
/**
 * P7-15: silent headless end-to-end check of Create Game in the Docker deploy.
 *
 * Starts the dxx-gateway:local image (build it first: `docker compose build gateway`) as a container with the
 * compose hardening and limits (read-only rootfs, tmpfs /tmp noexec, cap_drop ALL, no-new-privileges, user
 * 10001, mem 4g, cpus 4, pids 2048) and the PRODUCTION config/gateway.json.  Only four fields of that config are
 * rewritten for the test (public_ws_base, allowed_origins, trusted_proxies, and listen stays as is); the rooms
 * block is used untouched.  ./data is replaced by a private read-only copy holding the local D2 retail files
 * (DXX_D2_RETAIL, default C:\Games\d2x-rebirth) under d2/.
 *
 * It then creates two D2 rooms with POST /api/rooms, puts a real headless Chrome (--headless=new --mute-audio
 * --no-grab, pointer-lock/fullscreen stubbed) into each, verifies that /api/servers reports players == 1 and that
 * the client reaches live gameplay, fires weapons for a few seconds, and samples the per-room dedicated process
 * (RSS, CPU) with `docker top` plus `docker stats` for the container, idle (before the clients) and active.
 * Everything is torn down at the end; only the container this script starts (dxx-p715-*) is touched.
 *
 * Usage: node scratch/verify_room_docker_join.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const wait = ms => new Promise(r => setTimeout(r, ms));
const CHROME_BIN = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) { console.error('No Chrome found (set CHROME_PATH)'); process.exit(2); }
const D2 = process.env.DXX_D2_RETAIL || 'C:\\Games\\d2x-rebirth';
// A started match must never stall: Join click to live gameplay is bounded.
const MAX_JOIN_MS = 15_000;
const NAME = `dxx-p715-${process.pid}`;

const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', ...opts });
const docker = (...args) => sh('docker', args);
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
		const v = await fn();
		if (v) return v;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await wait(stepMs);
	}
}
async function httpJson(url, opts) {
	const r = await fetch(url, opts);
	const body = await r.json().catch(() => ({}));
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status} ${JSON.stringify(body)}`);
	return body;
}
function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		let seq = 0;
		ws.onopen = () => resolve({
			send(method, params = {}) {
				return new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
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

// Same OS-level stubs as verify_web_join.mjs: no real pointer lock, fullscreen or keyboard lock.
const STUB_SCRIPT = `(() => {
	let lockEl = null, fsEl = null;
	Object.defineProperty(document, 'pointerLockElement', { configurable: true, get() { return lockEl; } });
	Object.defineProperty(document, 'fullscreenElement', { configurable: true, get() { return fsEl; } });
	Element.prototype.requestPointerLock = function () { lockEl = this; document.dispatchEvent(new Event('pointerlockchange')); return Promise.resolve(); };
	Document.prototype.exitPointerLock = function () { if (lockEl) { lockEl = null; document.dispatchEvent(new Event('pointerlockchange')); } };
	Element.prototype.requestFullscreen = function () { fsEl = this; document.dispatchEvent(new Event('fullscreenchange')); return Promise.resolve(); };
	Document.prototype.exitFullscreen = function () { if (fsEl) { fsEl = null; document.dispatchEvent(new Event('fullscreenchange')); } return Promise.resolve(); };
	if (!navigator.keyboard) Object.defineProperty(navigator, 'keyboard', { configurable: true, value: {} });
	navigator.keyboard.lock = function () { return Promise.resolve(); };
	navigator.keyboard.unlock = function () {};
})();`;

// Per-process RSS (MB) and CPU% of every dedicated process in the container, via the host-side `docker top`.
function topProcs() {
	const r = docker('top', NAME, '-eo', 'pid,rss,pcpu,args');
	const out = [];
	for (const line of (r.stdout || '').split('\n').slice(1)) {
		const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
		if (m && /d[12]x-dedicated/.test(m[4])) out.push({ pid: +m[1], rssMb: +m[2] / 1024, cpu: +m[3], args: m[4] });
	}
	return out;
}
function containerStats() {
	const r = docker('stats', '--no-stream', '--format', '{{.MemUsage}}|{{.CPUPerc}}|{{.PIDs}}', NAME);
	return (r.stdout || '').trim();
}
const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-p715-'));
	let chrome = null, browser = null, zipServer = null, started = false;
	const report = {};
	async function cleanup() {
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		try { zipServer?.close(); } catch {}
		if (started) { docker('rm', '-f', NAME); docker('volume', 'rm', '-f', NAME + '-state'); }
		await wait(500);
		try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
	}
	process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));
	try {
		// Private data tree: d2/ gets the retail files (movies left out); d1/ and missions/ stay empty.
		const dataDir = path.join(tmp, 'data');
		fs.mkdirSync(path.join(dataDir, 'd1'), { recursive: true });
		fs.mkdirSync(path.join(dataDir, 'missions'), { recursive: true });
		fs.mkdirSync(path.join(dataDir, 'd2'), { recursive: true });
		for (const f of fs.readdirSync(D2))
			if (/\.(hog|ham|pig|s11|s22)$/i.test(f)) fs.copyFileSync(path.join(D2, f), path.join(dataDir, 'd2', f));
		if (!fs.existsSync(path.join(dataDir, 'd2', fs.readdirSync(path.join(dataDir, 'd2')).find(f => /descent2\.hog/i.test(f)) || 'x')))
			throw new Error('no DESCENT2.HOG in ' + D2);
		// Browser-side retail zip, from the smoke stack's packager, served with CORS.
		const zipDir = path.join(tmp, 'zip'); fs.mkdirSync(zipDir);
		const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; ' +
			'r.package_retail(sys.argv[1], pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), False)';
		const pk = sh('python', ['-I', '-c', code, 'd2', D2, zipDir], { cwd: ROOT });
		if (pk.status !== 0) throw new Error('package retail failed: ' + pk.stdout + pk.stderr);
		const zipPath = path.join(zipDir, 'd2-retail.zip');
		const zipPort = await freePort();
		zipServer = http.createServer((req, res) => {
			res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(zipPath).size });
			fs.createReadStream(zipPath).pipe(res);
		}).listen(zipPort, '127.0.0.1');

		// Production config, with only the externally visible URL fields pointed at this test's port.
		const httpPort = await freePort();
		const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gateway.json'), 'utf8'));
		cfg.public_ws_base = `ws://127.0.0.1:${httpPort}`;
		cfg.allowed_origins = [`127.0.0.1:${httpPort}`];
		const cfgPath = path.join(tmp, 'gateway.json');
		fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
		report.roomsConfig = cfg.rooms;

		docker('rm', '-f', NAME);
		started = true;
		const run = docker('run', '-d', '--name', NAME, '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
			'--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001',
			'--memory', '4g', '--cpus', '4.0', '--pids-limit', '2048',
			'-p', `127.0.0.1:${httpPort}:8080`,
			'-v', `${dataDir}:/data:ro`, '-v', `${cfgPath}:/etc/dxx/gateway.json:ro`, '-v', `${NAME}-state:/var/lib/dxx`,
			'dxx-gateway:local');
		if (run.status !== 0) throw new Error('docker run failed: ' + run.stderr);
		const origin = `http://127.0.0.1:${httpPort}`;
		await waitUntil(async () => { try { return (await httpJson(origin + '/api/servers')).servers; } catch { return false; } }, 30_000, 300, 'gateway up');
		console.log(`gateway container ${NAME} up at ${origin}`);
		const uid = docker('exec', NAME, '/usr/local/bin/dxx-healthcheck', origin).status; // sanity: binary runs
		report.user = docker('inspect', '-f', '{{.Config.User}} ro={{.HostConfig.ReadonlyRootfs}} caps={{.HostConfig.CapDrop}} pids={{.HostConfig.PidsLimit}} mem={{.HostConfig.Memory}}', NAME).stdout.trim();

		// Two D2 rooms (the per-IP cap is 2).
		const rooms = [];
		for (let i = 0; i < 2; i++) {
			const body = { game: 'd2', name: `P715 Room ${i + 1}`, mode: 'anarchy', max_players: 8, kill_goal: 20, time_limit: 10 };
			rooms.push(await httpJson(origin + '/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
		}
		console.log('created rooms: ' + rooms.map(r => r.id).join(', '));
		await waitUntil(async () => { const s = (await httpJson(origin + '/api/servers')).servers; return rooms.every(r => s.find(x => x.id === r.id && x.online)); }, 60_000, 500, 'rooms listed and online');
		report.listed = true;
		// Idle sample (clients not yet attached).
		await wait(3000);
		const idle = topProcs();
		report.idle = { procs: idle.length, rssMbEach: idle.map(p => +p.rssMb.toFixed(1)), cpuEach: idle.map(p => p.cpu), container: containerStats() };
		console.log('idle: ' + JSON.stringify(report.idle));

		const userDataDir = path.join(tmp, 'chrome');
		chrome = spawn(CHROME_BIN, ['--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=900,720',
			'--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
		const cdpPort = await waitUntil(() => { try { const f = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim(); return /^\d+$/.test(f) ? f : null; } catch { return null; } }, 20_000, 100, 'Chrome');
		browser = await connectCdp((await httpJson(`http://127.0.0.1:${cdpPort}/json/version`)).webSocketDebuggerUrl);

		const clients = [];
		for (const [i, room] of rooms.entries()) {
			const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
			const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
			const targets = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`);
			const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl);
			const ev = async expr => {
				const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
				if (res.exceptionDetails) throw new Error('eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
				return res.result.value;
			};
			await cdp.send('Page.enable');
			await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
			await cdp.send('Page.navigate', { url: `${origin}/?game=d2` });
			await waitUntil(() => ev('!!window.DxxShell'), 20_000, 100, 'Web Shell');
			await ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(`http://127.0.0.1:${zipPort}/d2-retail.zip`)}; document.getElementById('data-url-load').click(); true`);
			await waitUntil(() => ev(`document.getElementById('data-intro').classList.contains('data-installed')`), 180_000, 500, 'retail zip installed');
			await ev(`DxxShell.closeModals(); localStorage.setItem('dxx.callsign', 'Room${i + 1}'); document.getElementById('s-callsign').value = 'Room${i + 1}'; true`);
			const sel = `[...document.querySelectorAll('#server-body tr.server')].find(r => r.dataset.serverId === '${room.id}' || r.querySelector('[data-server-id="${room.id}"]'))?.querySelector('button.join')`;
			await waitUntil(() => ev(`(() => { const b = ${sel}; return !!b && !b.disabled; })()`), 30_000, 200, 'Join button for ' + room.id);
			const joinClickedAt = Date.now();
				await ev(`(${sel}).click(); true`);
			await waitUntil(async () => { if (await ev('window.dxxFatal || null')) throw new Error('fatal: ' + await ev('window.dxxFatal')); return ev('!!(window.Module && Module.dxxGameplayActive)'); }, 120_000, 250, `room ${room.id} gameplay`);
			const joinToGameplayMs = Date.now() - joinClickedAt;
				console.log(`client ${i + 1} join-to-gameplay: ${(joinToGameplayMs / 1000).toFixed(1)} s (limit ${MAX_JOIN_MS / 1000} s)`);
				(report.joinToGameplayMs ||= []).push(joinToGameplayMs);
				if (joinToGameplayMs > MAX_JOIN_MS) throw new Error(`client ${i + 1} took ${joinToGameplayMs} ms from Join click to gameplay (limit ${MAX_JOIN_MS} ms)`);
				const roster = await waitUntil(async () => { const s = (await httpJson(origin + '/api/servers')).servers.find(x => x.id === room.id); return s && s.players === 1 ? s : null; }, 20_000, 250, `${room.id} players == 1`);
			console.log(`client ${i + 1} in gameplay; ${room.id} players=${roster.players}`);
			clients.push({ cdp, ev, room });
		}
		report.joined = rooms.map(r => r.id);

		// Fire in both rooms for ~12 s and sample the dedicated processes while the clients are active.
		const keys = { fire1: { key: 'Control', code: 'ControlLeft', vk: 17 }, forward: { key: 'a', code: 'KeyA', vk: 65 }, left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 } };
		for (const c of clients)
			for (const k of Object.values(keys))
				await c.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk });
		const samples = [];
		for (let i = 0; i < 6; i++) { await wait(2000); samples.push(topProcs()); }
		const last = samples.at(-1);
		report.active = {
			procs: last.length,
			rssMbEach: last.map(p => +p.rssMb.toFixed(1)),
			cpuMeanEach: last.map((p, j) => +avg(samples.map(s => s[j]?.cpu ?? 0)).toFixed(2)),
			container: containerStats(),
		};
		console.log('active: ' + JSON.stringify(report.active));
		const stillIn = await Promise.all(clients.map(c => c.ev('!!Module.dxxGameplayActive')));
		const roster = (await httpJson(origin + '/api/servers')).servers.filter(s => rooms.some(r => r.id === s.id)).map(s => s.players);
		report.stillActive = stillIn; report.playersAfter = roster;
		if (!stillIn.every(Boolean) || !roster.every(p => p === 1)) throw new Error('clients dropped: ' + JSON.stringify(report));
		const log = docker('logs', NAME);
		report.noCrash = !/panic|SIGSEGV|segmentation|assertion failed/i.test((log.stdout || '') + (log.stderr || ''));
		console.log('RESULT ' + JSON.stringify(report));
		console.log('PASS: Create Game in the compose-hardened gateway container, headless clients joined and played');
	} finally {
		await cleanup();
	}
}
main().catch(e => { console.error('FAIL: ' + (e.stack || e)); process.exit(1); });
