#!/usr/bin/env node
/**
 * L-15: real end-to-end proof that the server assigns every pilot a distinct first spawn.
 *
 * Starts the dxx-gateway Docker image (default dxx-gateway:local; build it first with
 * `docker compose build gateway`, or pass --image) with the compose hardening and the PRODUCTION config/gateway.json.
 * Then, per run, with REAL headless Chrome clients (--headless=new --mute-audio --no-grab, pointer-lock, fullscreen
 * and keyboard-lock stubbed so the physical desktop is never touched):
 *   1. client 1 opens Create Game (mission misery2 for D2, athena for D1; anarchy; "Wait in lobby") and becomes the host;
 *   2. the other clients open its invite link (/?lobby=<id>) and sit in the lobby as members;
 *   3. the host presses Start Game, the gateway counts down 3-2-1 and every client boots into the match;
 *   4. as soon as every client reports live gameplay, the pilots' segments and positions are read through the room's
 *      admin RPC `players` method (loopback inside the container's network namespace, reached with a throw-away
 *      sidecar container that shares it; nothing is published on the host).
 * It asserts that every pair of pilots is in a different start segment and farther apart than 2 x ship radius, and
 * prints per-run positions and distances.  Exit status 0 only if every run passes.
 *
 * Runs: 2 clients x --runs2 (default 5 for D2 and 3 for D1), then 4 clients x --runs4 (default 1).
 * D1 athena is selected with --d1 or --only-d1 and requires d1x-rebirth-win.zip or DXX_D1_RETAIL.
 * D1 also checks that each pilot receives a held-start object snapshot with powerups and a matching final sync,
 * then sends gameplay packets. Each run uses a fresh gateway container and WebSocket transport. With --trace,
 * print each client's engine console and binary game frames through 60 seconds after its first final sync.
 *
 * Usage: node scratch/verify_spawn_spread.mjs [--image dxx-gateway:local] [--runs2 5] [--runs4 1] [--d1] [--only-d1] [--trace]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const wait = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt; };
const flag = name => args.includes('--' + name);
const TRACE = flag('trace');
const TRACE_AFTER_RELEASE_MS = 60_000;
const IMAGE = opt('image', 'dxx-gateway:local');
const RUNS4 = Number(opt('runs4', '1'));
const CHROME_BIN = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) { console.error('No Chrome found (set CHROME_PATH)'); process.exit(2); }
const D2 = process.env.DXX_D2_RETAIL || 'C:\\Games\\d2x-rebirth';
const D1_ZIP = process.env.DXX_D1_ZIP || path.join(ROOT, 'd1x-rebirth-win.zip');
const NAME = `dxx-l15-${process.pid}`;
const SIDE = NAME + '-rpc';
const SIDE_IMAGE = process.env.DXX_SIDECAR_IMAGE || 'ubuntu:26.04';
// Spawn must be visible to the admin RPC quickly after the last client reports live gameplay.
const MAX_POSITION_LAG_MS = 5000;

const sh = (cmd, a, opts = {}) => spawnSync(cmd, a, { encoding: 'utf8', ...opts });
const docker = (...a) => sh('docker', a);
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
		const handlers = new Map();
		let seq = 0;
		ws.onopen = () => resolve({
			send(method, params = {}, timeoutMs = 60_000) {
				return new Promise((res, rej) => {
					const id = ++seq;
					const timer = setTimeout(() => { pending.delete(id); rej(new Error(`CDP ${method} timed out`)); }, timeoutMs);
					pending.set(id, { res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			on(method, fn) { handlers.set(method, fn); },
			close() { try { ws.close(); } catch {} },
		});
		ws.onerror = reject;
		ws.onmessage = ({ data }) => {
			const msg = JSON.parse(String(data));
			if (msg.method && handlers.has(msg.method)) handlers.get(msg.method)(msg.params);
			if (msg.id && pending.has(msg.id)) {
				const { res, rej } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) rej(new Error(JSON.stringify(msg.error))); else res(msg.result);
			}
		};
	});
}

// No real pointer lock, fullscreen or keyboard lock: nothing may reach the physical desktop.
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

const GAMES = {
	d2: { key: 'd2', title: 'D2 misery2', slug: 'misery2', missionFiles: ['misery2.hog', 'misery2.mn2'] },
	d1: { key: 'd1', title: 'D1 athena', slug: 'athena', missionFiles: ['athena.hog', 'athena.msn'] },
};

/* ---------------------------------------------------------------- gateway container and RPC sidecar */

let tmpRoot = null;
let httpPort = 0;
let origin = '';
let cfgPath = '';
let dataDir = '';
function removeContainers() { docker('rm', '-f', SIDE); docker('rm', '-f', NAME); docker('volume', 'rm', '-f', NAME + '-state'); }

async function freshGateway() {
	removeContainers();
	const run = docker('run', '-d', '--name', NAME, '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
		'--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '--user', '10001:10001',
		'--memory', '4g', '--cpus', '4.0', '--pids-limit', '2048',
		'-p', `127.0.0.1:${httpPort}:8080`,
		'-v', `${dataDir}:/data:ro`, '-v', `${cfgPath}:/etc/dxx/gateway.json:ro`, '-v', `${NAME}-state:/var/lib/dxx`,
		IMAGE);
	if (run.status !== 0) throw new Error('docker run failed: ' + run.stderr);
	await waitUntil(async () => { try { return (await httpJson(origin + '/api/servers')).servers; } catch { return false; } }, 30_000, 300, 'gateway up');
	// The sidecar shares the gateway container's network namespace, so 127.0.0.1 there is the rooms' loopback.
	const side = docker('run', '-d', '--name', SIDE, '--network', `container:${NAME}`, '--entrypoint', 'sleep', SIDE_IMAGE, '3600');
	if (side.status !== 0) throw new Error('sidecar failed: ' + side.stderr);
}

/** The room's admin RPC port, from its generated server.json inside the container. */
async function roomRpcPort(roomId) {
	const dest = path.join(tmpRoot, `server-${roomId}.json`);
	return waitUntil(() => {
		const r = docker('cp', `${NAME}:/var/lib/dxx/rooms/${roomId}/server.json`, dest);
		if (r.status !== 0) return 0;
		try { return JSON.parse(fs.readFileSync(dest, 'utf8')).admin_rpc_port || 0; } catch { return 0; }
	}, 60_000, 250, 'room server.json');
}

function rpcCall(port, method) {
	const req = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} });
	const script = `exec 3<>/dev/tcp/127.0.0.1/${port}; printf '%s\\n' '${req}' >&3; IFS= read -r -t 3 line <&3; printf '%s' "$line"`;
	const r = docker('exec', SIDE, 'bash', '-c', script);
	if (r.status !== 0 || !r.stdout) return null;
	try { return JSON.parse(r.stdout).result ?? null; } catch { return null; }
}

/* ---------------------------------------------------------------- headless clients */

let browser = null, cdpPort = 0;
// Protocol v17, common/main/net_udp_v17.h and common/main/object.h.
const UPID = { sync: 10, objectData: 11, playerData: 16, startHold: 34 };
const OBJECT_POWERUP = 7;
const OBJECT_HEADER_SIZE = 9;
const OBJECT_WIRE_SIZE = 264;

async function observeGame(cdp) {
	const gameSockets = new Set();
	const events = [];
	let release = 0;
	let join = {};
	if (TRACE) {
		cdp.on('Runtime.consoleAPICalled', ({ type, args }) => {
			events.push({ ms: Date.now(), type, message: args.map(a => a.value ?? a.description).join(' ') });
		});
		await cdp.send('Runtime.enable');
	}
	cdp.on('Network.webSocketCreated', ({ requestId, url }) => {
		if (new URL(url).pathname.startsWith('/ws/game/')) gameSockets.add(requestId);
	});
	for (const direction of ['Sent', 'Received']) {
		cdp.on(`Network.webSocketFrame${direction}`, ({ requestId, response }) => {
			if (!gameSockets.has(requestId) || response.opcode !== 2) return;
			const packet = Buffer.from(response.payloadData, 'base64');
			const ms = Date.now();
			const [upid] = packet;
			if (release && ms > release + TRACE_AFTER_RELEASE_MS) return;
			const event = { ms, direction, upid, length: packet.length };
			if (direction === 'Received') {
				if (upid === UPID.startHold) join.held = true;
				if (upid === UPID.sync) {
					release ||= ms;
					event.slot = packet[7];
					join.synced = join.slot > 0 && event.slot === join.slot && join.checksumSlot === join.slot;
				}
				if (upid === UPID.objectData && packet.length >= 14) {
					event.firstObject = packet.readInt32LE(5);
					if (event.firstObject < 0) event.slot = packet[9];
					if (join.held && event.firstObject === -1) join.slot = event.slot;
					if (event.firstObject === -2) join.checksumSlot = event.slot;
					// Skip the reset marker and each object's network header and signature.
					const start = event.firstObject === -1 ? 14 : 5;
					const entrySize = OBJECT_HEADER_SIZE + OBJECT_WIRE_SIZE;
					for (let offset = start; !join.hasPowerup && offset + entrySize <= packet.length; offset += entrySize)
						join.hasPowerup = packet[offset + OBJECT_HEADER_SIZE + 4] === OBJECT_POWERUP;
				}
			} else if (upid === UPID.playerData && join.synced) {
				join.playing = true;
			}
			if (TRACE) events.push(event);
		});
	}
	await cdp.send('Network.enable');
	return {
		reset() { events.length = 0; gameSockets.clear(); release = 0; join = {}; },
		get release() { return release; },
		get join() { return join; },
		dump(label, start) {
			for (const { ms, ...event } of events)
				if (ms >= start && (!release || ms <= release + TRACE_AFTER_RELEASE_MS))
					console.log('TRACE ' + JSON.stringify({ label, elapsedMs: ms - start, ...event }));
		},
	};
}

async function newClient(index, game, zipUrl) {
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
	// A beforeunload "leave site?" prompt would otherwise block the next navigation forever.
	cdp.on('Page.javascriptDialogOpening', () => { cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {}); });
	await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
	const callsign = `Pilot${index + 1}`;
	const trace = TRACE || game.key === 'd1' ? await observeGame(cdp) : null;
	const c = { index, cdp, ev, callsign, game, trace, async open(query = '') {
		await cdp.send('Page.navigate', { url: `${origin}/?game=${game.key}${query}` });
		await waitUntil(() => ev('!!window.DxxShell'), 30_000, 100, 'Web Shell');
	} };
	// Retail data goes into this context's IndexedDB once; every later run reuses it.
	await c.open();
	await ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(zipUrl)}; document.getElementById('data-url-load').click(); true`);
	await waitUntil(() => ev(`document.getElementById('data-intro').classList.contains('data-installed')`), 300_000, 500, `${game.title} retail zip installed (${callsign})`);
	await ev(`DxxShell.closeModals(); localStorage.setItem('dxx.callsign', ${JSON.stringify(callsign)}); document.getElementById('s-callsign').value = ${JSON.stringify(callsign)}; true`);
	return c;
}

async function createLobby(host, game, maxPlayers) {
	await host.open();
	await waitUntil(() => host.ev(`!document.getElementById('btn-create').hidden`), 30_000, 200, 'Create Game button');
	await host.ev(`document.getElementById('btn-create').click(); true`);
	await waitUntil(() => host.ev(`!document.getElementById('create-modal').hidden`), 30_000, 200, 'create form');
	await host.ev(`(() => {
		const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); };
		set('cg-pack', 'default');
		set('cg-mission', ${JSON.stringify(game.slug)});
		if (document.getElementById('cg-mission').value !== ${JSON.stringify(game.slug)}) throw new Error('mission ${game.slug} is not in the catalog');
		set('cg-mode', 'anarchy');
		set('cg-players', ${JSON.stringify(String(Math.max(8, maxPlayers)))});
		document.getElementById('cg-lobby').checked = true;
		document.getElementById('cg-submit').click();
		return true;
	})()`);
	return waitUntil(() => host.ev(`(() => { const l = DxxShell.lobby(); return l && l.state ? l.id : null; })()`), 60_000, 250, 'host lobby');
}

/* ---------------------------------------------------------------- one run */

const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

async function runOnce(clients, game, label) {
	await freshGateway();
	for (const c of clients) await c.open();
	const n = clients.length;
	const host = clients[0];
	const roomId = await createLobby(host, game, n);
	for (const c of clients.slice(1)) await c.open(`&lobby=${encodeURIComponent(roomId)}`);
	await waitUntil(() => host.ev(`(() => { const l = DxxShell.lobby(); return !!l && !!l.state && l.state.players.length === ${n}; })()`), 90_000, 250, `${n} pilots in the lobby`);
	for (const c of clients.slice(1))
		await waitUntil(() => c.ev(`(() => { const l = DxxShell.lobby(); return !!l && !!l.state && l.state.players.length === ${n}; })()`), 60_000, 250, `${c.callsign} in the lobby`);
	const startedAt = Date.now();
	for (const c of clients) c.trace?.reset();
	await host.ev(`document.getElementById('lb-start').click(); true`);
	const rpcPort = await roomRpcPort(roomId);
	const gameplay = clients.map(() => 0);
	try { await waitUntil(async () => {
		for (const [i, c] of clients.entries()) {
			if (gameplay[i]) continue;
			const fatal = await c.ev('window.dxxFatal || null');
			if (fatal) throw new Error(`${c.callsign} fatal: ${fatal}`);
			if (await c.ev('!!(window.Module && Module.dxxGameplayActive)')) gameplay[i] = Date.now();
		}
		if (TRACE && clients.every(c => c.trace.release && Date.now() >= c.trace.release + TRACE_AFTER_RELEASE_MS) && !gameplay.every(Boolean))
			throw new Error('clients still waiting 60 s after final sync');
		return gameplay.every(Boolean);
	}, 180_000, 250, 'all clients in gameplay');
	} catch (e) {
		for (const c of clients) console.log(`    ${c.callsign} state: ` + await c.ev(`JSON.stringify({ fatal: window.dxxFatal || null, live: !!(window.Module && Module.dxxGameplayActive), text: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 300) })`).catch(x => String(x)));
		throw e;
	}
	const allLiveAt = Date.now();
	// Read the pilots right away, then keep reading until every pilot's first spawn has reached the server.
	let players = null, readAt = 0;
	for (;;) {
		const list = rpcCall(rpcPort, 'players');
		if (list && list.length === n && list.every(p => p.spawned)) { players = list; readAt = Date.now(); break; }
		if (Date.now() - allLiveAt > 30_000) throw new Error('pilots never all spawned: ' + JSON.stringify(list));
		await wait(100);
	}
	const lagMs = readAt - allLiveAt;
	const rows = players.map(p => ({ slot: p.slot, name: p.name, segnum: p.segnum, pos: p.pos, radius: p.radius }));
	const problems = [];
	if (game.key === 'd1') {
		for (const c of clients) {
			const join = c.trace.join;
			const player = rows.find(p => p.name.toLowerCase() === c.callsign.toLowerCase());
			if (!join.hasPowerup || !join.playing || join.slot !== player?.slot)
				problems.push(`${c.callsign} did not complete the held snapshot with powerups: ${JSON.stringify(join)}`);
		}
	}
	const pairs = [];
	for (let i = 0; i < rows.length; i++)
		for (let j = i + 1; j < rows.length; j++) {
			const d = dist3(rows[i].pos, rows[j].pos);
			const need = 2 * Math.max(rows[i].radius, rows[j].radius);
			pairs.push({ a: rows[i].name, b: rows[j].name, d, need, sameSeg: rows[i].segnum === rows[j].segnum });
			if (rows[i].segnum === rows[j].segnum) problems.push(`${rows[i].name} and ${rows[j].name} share start segment ${rows[i].segnum}`);
			if (!(d > need)) problems.push(`${rows[i].name} and ${rows[j].name} are ${d.toFixed(2)} apart, need > ${need.toFixed(2)} (2 x radius)`);
		}
	if (lagMs > MAX_POSITION_LAG_MS) problems.push(`positions took ${lagMs} ms after live gameplay (limit ${MAX_POSITION_LAG_MS})`);
	console.log(`${label}: start ${((allLiveAt - startedAt) / 1000).toFixed(1)} s -> gameplay, positions read ${lagMs} ms after the last client went live`);
	for (const r of rows)
		console.log(`    ${r.name.padEnd(8)} seg ${String(r.segnum).padStart(4)}  pos (${r.pos.x.toFixed(1)}, ${r.pos.y.toFixed(1)}, ${r.pos.z.toFixed(1)})  radius ${r.radius.toFixed(2)}`);
	console.log('    distances: ' + pairs.map(p => `${p.a}-${p.b} ${p.d.toFixed(1)} (need > ${p.need.toFixed(1)})`).join(', '));
	console.log(`    ${problems.length ? 'FAIL: ' + problems.join('; ') : 'ok: distinct start segments, separated by more than 2 x ship radius'}`);
	if (TRACE) await wait(Math.max(0, ...clients.map(c => c.trace.release + TRACE_AFTER_RELEASE_MS - Date.now())));
	for (const c of clients) await c.cdp.send('Page.navigate', { url: 'about:blank' });
	return { problems, rows, pairs };
}

/* ---------------------------------------------------------------- suite */

async function main() {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-l15-'));
	let chrome = null, zipServer = null;
	async function cleanup() {
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		try { zipServer?.close(); } catch {}
		removeContainers();
		await wait(500);
		try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
	}
	process.on('SIGINT', () => cleanup().finally(() => process.exit(130)));
	let failed = false;
	try {
		const have = { d2: fs.existsSync(D2), d1: fs.existsSync(D1_ZIP) || !!process.env.DXX_D1_RETAIL };
		const todo = [];
		if (!flag('only-d1')) { if (!have.d2) throw new Error('no D2 retail folder ' + D2); todo.push(GAMES.d2); }
		if (flag('d1') || flag('only-d1')) {
			if (!have.d1) throw new Error(`no D1 retail data (${D1_ZIP} or DXX_D1_RETAIL)`);
			todo.push(GAMES.d1);
		}

		// Server data tree: retail files per game, plus only the missions this test plays.
		dataDir = path.join(tmpRoot, 'data');
		for (const d of ['d1', 'd2', 'missions/default']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
		const zips = {};
		const zipDir = path.join(tmpRoot, 'zip'); fs.mkdirSync(zipDir);
		const pack = (g, folder) => {
			const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; ' +
				'r.package_retail(sys.argv[1], pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), False)';
			const pk = sh('python', ['-I', '-c', code, g, folder, zipDir], { cwd: ROOT });
			if (pk.status !== 0) throw new Error('package retail failed: ' + pk.stdout + pk.stderr);
			zips[g] = `${g}-retail.zip`;
		};
		if (todo.includes(GAMES.d2)) {
			for (const f of fs.readdirSync(D2))
				if (/\.(hog|ham|pig|s11|s22)$/i.test(f)) fs.copyFileSync(path.join(D2, f), path.join(dataDir, 'd2', f.toLowerCase()));
			pack('d2', D2);
		}
		if (todo.includes(GAMES.d1)) {
			let d1Dir = process.env.DXX_D1_RETAIL;
			if (!d1Dir) {
				d1Dir = path.join(tmpRoot, 'd1src');
				const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; r.extract_d1_retail(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]))';
				const ex = sh('python', ['-I', '-c', code, D1_ZIP, d1Dir], { cwd: ROOT });
				if (ex.status !== 0) throw new Error('D1 extract failed: ' + ex.stderr);
			}
			for (const f of fs.readdirSync(d1Dir))
				if (/\.(hog|pig)$/i.test(f)) fs.copyFileSync(path.join(d1Dir, f), path.join(dataDir, 'd1', f.toLowerCase()));
			pack('d1', d1Dir);
		}
		for (const g of todo) for (const f of g.missionFiles) {
			const src = path.join(ROOT, 'data', 'missions', 'default', f);
			if (!fs.existsSync(src)) throw new Error('missing mission file ' + src);
			fs.copyFileSync(src, path.join(dataDir, 'missions', 'default', f));
		}
		zipServer = http.createServer((req, res) => {
			const f = path.join(zipDir, path.basename(new URL(req.url, 'http://x').pathname));
			if (!fs.existsSync(f)) { res.writeHead(404); res.end(); return; }
			res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/zip', 'Content-Length': fs.statSync(f).size });
			fs.createReadStream(f).pipe(res);
		});
		await new Promise(r => zipServer.listen(0, '127.0.0.1', r));
		const zipPort = zipServer.address().port;

		httpPort = await freePort();
		origin = `http://127.0.0.1:${httpPort}`;
		const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'gateway.json'), 'utf8'));
		cfg.public_ws_base = `ws://127.0.0.1:${httpPort}`;
		cfg.allowed_origins = [`127.0.0.1:${httpPort}`];
		cfg.webrtc_udp_port = 0;
		cfgPath = path.join(tmpRoot, 'gateway.json');
		fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

		const userDataDir = path.join(tmpRoot, 'chrome');
		chrome = spawn(CHROME_BIN, ['--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=900,720',
			'--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
		cdpPort = await waitUntil(() => { try { const f = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim(); return /^\d+$/.test(f) ? f : null; } catch { return null; } }, 20_000, 100, 'Chrome');
		browser = await connectCdp((await httpJson(`http://127.0.0.1:${cdpPort}/json/version`)).webSocketDebuggerUrl);

		console.log(`image ${IMAGE}; Chrome ${path.basename(CHROME_BIN)}; games: ${todo.map(g => g.title).join(', ')}`);
		await freshGateway();   // the clients install their retail data from the shell this container serves
		const summary = [];
		for (const game of todo) {
			const maxClients = RUNS4 > 0 ? 4 : 2;
			const clients = [];
			for (let i = 0; i < maxClients; i++)
				clients.push(await newClient(i, game, `http://127.0.0.1:${zipPort}/${zips[game.key]}`));
			const runs2 = Number(opt('runs2', game.key === 'd1' ? '3' : '5'));
			const plan = [...Array(runs2).fill(2), ...Array(RUNS4).fill(4)];
			for (const [k, n] of plan.entries()) {
				const label = `${game.title} ${n} clients run ${n === 2 ? k + 1 : k - runs2 + 1}`;
				const traceStart = Date.now();
				try {
					const r = await runOnce(clients.slice(0, n), game, label);
					summary.push({ label, ok: !r.problems.length, problems: r.problems });
				} catch (e) {
					console.log(`${label}: ERROR ${e.message}`);
					const log = docker('logs', '--tail', '30', NAME);
					console.log('    gateway log tail:\n' + ((log.stdout || '') + (log.stderr || '')).split('\n').map(l => '      ' + l).join('\n'));
					// Each room's dedicated server.log says where the start hold or the join stalled.
					const rooms = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-rooms-'));
					docker('cp', NAME + ':/var/lib/dxx/rooms', path.join(rooms, 'r'));
					for (const id of fs.existsSync(path.join(rooms, 'r')) ? fs.readdirSync(path.join(rooms, 'r')) : []) {
						const f = path.join(rooms, 'r', id, 'server.log');
						if (fs.existsSync(f))
							console.log(`    ${id} server.log tail:\n` + fs.readFileSync(f, 'utf8').split('\n').slice(-40).map(l => '      ' + l).join('\n'));
					}
					fs.rmSync(rooms, { recursive: true, force: true });
					summary.push({ label, ok: false, problems: [e.message] });
				} finally {
					for (const c of clients.slice(0, n)) c.trace?.dump(`${label} ${c.callsign}`, traceStart);
				}
			}
			for (const c of clients) c.cdp.close();
		}
		console.log('\nSUMMARY');
		for (const s of summary) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.label}${s.ok ? '' : '  -- ' + s.problems.join('; ')}`);
		failed = summary.some(s => !s.ok);
		console.log(failed ? `FAIL: ${summary.filter(s => !s.ok).length} of ${summary.length} runs left pilots stacked or never spawned` : `PASS: ${summary.length} of ${summary.length} runs spawned every pilot on a distinct start`);
	} finally {
		await cleanup();
	}
	process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error('FAIL: ' + (e.stack || e)); removeContainers(); process.exit(1); });
