#!/usr/bin/env node
/**
 * L-18: real end-to-end proof that a finished match freezes, shows "Game Over / Winner / Returning to lobby...",
 * holds for 5 s and then returns every pilot to the post-game lobby.
 *
 * Starts the dxx-gateway Docker image (default dxx-gateway:local; build it first with `docker compose build gateway`,
 * or pass --image) with the compose hardening and config/gateway.json, plus rooms.test_playtime_seconds so the
 * match ends by itself (admin RPC and cheats cannot drive a death, so the playtime end is the trigger).  Then, with
 * REAL headless Chrome clients (--headless=new --mute-audio --no-grab, pointer lock, fullscreen and keyboard lock
 * stubbed so the physical desktop is never touched):
 *   1. client 1 creates a "Wait in lobby" room, client 2 joins it, the host starts, both boot into the match;
 *   2. both clients hold the forward-thrust key so their ships move until the end;
 *   3. at the playtime end each client must receive upid 35 (match_over), the engine must show the popup text
 *      "Game Over / <winner line> / Returning to lobby..." (read through Module.dxxMatchOver) and the popup must
 *      survive Escape, Enter and a click;
 *   4. during the hold the server-side ship positions (admin RPC `players`) must not change and the clients must
 *      send no position packets (upid 16) at all, while before the end they did and the ships moved;
 *   5. the hold must end (upid 14 endlevel_h, or the gateway dropping the game socket as the engine exits, whichever
 *      the client sees first) 5 s or more (less 150 ms of delivery jitter) and less than 7 s after match_over;
 *   6. both browsers must land in the post-game lobby, whose chat holds the "Game on ... complete!" line once.
 * Prints per-run measurements; exit status 0 only if every assertion passes.
 *
 * Usage: node scratch/verify_match_end.mjs [--image dxx-gateway:local] [--playtime 45] [--runs 1] [--d1] [--only-d1]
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
const IMAGE = opt('image', 'dxx-gateway:local');
const PLAYTIME = Number(opt('playtime', '45'));
const RUNS = Number(opt('runs', '1'));
const CHROME_BIN = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) { console.error('No Chrome found (set CHROME_PATH)'); process.exit(2); }
const D2 = process.env.DXX_D2_RETAIL || 'C:\\Games\\d2x-rebirth';
const D1_ZIP = process.env.DXX_D1_ZIP || path.join(ROOT, 'd1x-rebirth-win.zip');
const NAME = `dxx-l18-${process.pid}`;
const SIDE = NAME + '-rpc';
const SIDE_IMAGE = process.env.DXX_SIDECAR_IMAGE || 'ubuntu:26.04';
// Protocol v17, common/main/net_udp_v17.h.
const UPID = { endlevelHost: 14, pdata: 16, matchOver: 35 };
const HOLD_MIN_S = 5, HOLD_MAX_S = 7, JITTER_S = 0.15;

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

/** Records the game socket's binary frames with CDP's monotonic timestamps (seconds). */
async function observeGame(cdp) {
	const gameSockets = new Set();
	const frames = [];
	cdp.on('Network.webSocketCreated', ({ requestId, url }) => {
		if (new URL(url).pathname.startsWith('/ws/game/')) gameSockets.add(requestId);
	});
	// The gateway closes a room's game sockets as its process exits, so the close can overtake the last datagram.
	cdp.on('Network.webSocketClosed', ({ requestId, timestamp }) => {
		if (gameSockets.has(requestId)) frames.push({ t: timestamp, direction: 'Closed', upid: -1 });
	});
	for (const direction of ['Sent', 'Received']) {
		cdp.on(`Network.webSocketFrame${direction}`, ({ requestId, timestamp, response }) => {
			if (!gameSockets.has(requestId) || response.opcode !== 2) return;
			const packet = Buffer.from(response.payloadData, 'base64');
			const frame = { t: timestamp, direction, upid: packet[0] };
			// pdata_v2: upid, player, status, orient 4 x le16, position 3 x le32.
			if (packet[0] === UPID.pdata && packet.length >= 23) frame.pos = [packet.readInt32LE(11), packet.readInt32LE(15), packet.readInt32LE(19)];
			frames.push(frame);
		});
	}
	await cdp.send('Network.enable');
	return { frames, reset() { frames.length = 0; gameSockets.clear(); } };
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
	const trace = await observeGame(cdp);
	const key = (type, k, code, vk) => cdp.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
	const c = { index, cdp, ev, callsign, game, trace,
		async open(query = '') {
			await cdp.send('Page.navigate', { url: `${origin}/?game=${game.key}${query}` });
			await waitUntil(() => ev('!!window.DxxShell'), 30_000, 100, 'Web Shell');
		},
		press: (k, code, vk) => key('rawKeyDown', k, code, vk),
		release: (k, code, vk) => key('keyUp', k, code, vk),
		async click() {
			const p = { x: 300, y: 300, button: 'left', clickCount: 1 };
			await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...p });
			await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...p });
		},
	};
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

const samePos = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
const readPlayers = port => {
	const list = rpcCall(port, 'players');
	return list ? new Map(list.map(p => [p.slot, p.pos])) : null;
};

async function runOnce(clients, game, label) {
	await freshGateway();
	for (const c of clients) { c.trace.reset(); await c.open(); }
	const n = clients.length;
	const host = clients[0];
	const roomId = await createLobby(host, game, n);
	for (const c of clients.slice(1)) await c.open(`&lobby=${encodeURIComponent(roomId)}`);
	for (const c of clients)
		await waitUntil(() => c.ev(`(() => { const l = DxxShell.lobby(); return !!l && !!l.state && l.state.players.length === ${n}; })()`), 90_000, 250, `${c.callsign} sees ${n} pilots`);
	for (const c of clients) c.trace.reset();
	await host.ev(`document.getElementById('lb-start').click(); true`);
	const rpcPort = await roomRpcPort(roomId);
	const live = clients.map(() => false);
	await waitUntil(async () => {
		for (const [i, c] of clients.entries()) {
			if (live[i]) continue;
			const fatal = await c.ev('window.dxxFatal || null');
			if (fatal) throw new Error(`${c.callsign} fatal: ${fatal}`);
			live[i] = await c.ev('!!(window.Module && Module.dxxGameplayActive)');
		}
		return live.every(Boolean);
	}, 180_000, 250, 'all clients in gameplay');
	// Thrust forward until the end, so a ship that was not frozen would visibly move.
	for (const c of clients) await c.press('a', 'KeyA', 65);
	const problems = [];
	const check = (ok, msg) => { if (!ok) problems.push(msg); };

	// Wait for every client to be told the match is over.
	const over = clients.map(() => null);
	await waitUntil(async () => {
		for (const [i, c] of clients.entries())
			if (!over[i]) over[i] = await c.ev('(window.Module && Module.dxxMatchOver) || null');
		return over.every(Boolean);
	}, (PLAYTIME + 120) * 1000, 100, 'match_over on every client');
	const sawOver = Date.now();
	const frozenPositions = readPlayers(rpcPort);
	const overAt = clients.map(c => c.trace.frames.find(f => f.direction === 'Received' && f.upid === UPID.matchOver)?.t);

	// The popup text, and the popup surviving every way a pilot might dismiss it.
	const expectedText = 'Game Over\nNo winner\nReturning to lobby...';
	for (const [i, c] of clients.entries())
		check(over[i].text === expectedText, `${c.callsign} popup text ${JSON.stringify(over[i].text)}, expected ${JSON.stringify(expectedText)}`);
	await wait(800);
	for (const c of clients) {
		await c.press('Escape', 'Escape', 27); await c.release('Escape', 'Escape', 27);
		await c.press('Enter', 'Enter', 13); await c.release('Enter', 'Enter', 13);
		await c.click();
	}
	await wait(1200);
	for (const c of clients)
		check(await c.ev('!!(window.Module && Module.dxxMatchOverPopup)'), `${c.callsign} popup was dismissed by Escape, Enter or a click`);
	const midPositions = readPlayers(rpcPort);
	const lastHold = Date.now();
	check(lastHold - sawOver < HOLD_MIN_S * 1000, 'position samples overran the hold');

	// Back in the lobby.
	const landed = clients.map(() => false);
	await waitUntil(async () => {
		for (const [i, c] of clients.entries())
			if (!landed[i])
				landed[i] = await c.ev(`(() => { const l = window.DxxShell && DxxShell.lobby(); return !!(l && l.state && l.state.post_game); })()`).catch(() => false);
		return landed.every(Boolean);
	}, 60_000, 250, 'every pilot in the post-game lobby');

	// Timing and the freeze, from the clients' own socket frames.
	for (const [i, c] of clients.entries()) {
		const frames = c.trace.frames;
		const t0 = overAt[i];
		const endlevel = frames.find(f => f.direction === 'Received' && f.upid === UPID.endlevelHost && f.t >= t0);
		const closed = frames.find(f => f.direction === 'Closed' && f.t >= t0);
		// The hold is over when the server's endlevel arrives, or the gateway drops the game socket as the engine exits.
		const end = endlevel && closed ? (endlevel.t <= closed.t ? endlevel : closed) : endlevel || closed;
		check(t0 && end, `${c.callsign} saw match_over ${t0} and no end of the hold`);
		if (!(t0 && end)) continue;
		const endAt = end.t;
		const gap = endAt - t0;
		// The client sees match_over a few ms after the server sent it, so allow that much slack under 5 s; the server's own
		// hold is asserted to be >= 5.0 s by tests/e2e_server_test.py.
		check(gap >= HOLD_MIN_S - JITTER_S && gap < HOLD_MAX_S, `${c.callsign} hold ended ${gap.toFixed(2)} s after match_over, expected ${HOLD_MIN_S} to ${HOLD_MAX_S}`);
		const before = frames.filter(f => f.direction === 'Sent' && f.upid === UPID.pdata && f.t < t0);
		const during = frames.filter(f => f.direction === 'Sent' && f.upid === UPID.pdata && f.t > t0 + 0.3 && f.t < endAt);
		check(before.length > 20, `${c.callsign} sent only ${before.length} position packets before the end`);
		const moved = new Set(before.map(f => f.pos?.join(','))).size;
		check(moved > 5, `${c.callsign} never moved before the end (${moved} distinct positions): the freeze check would prove nothing`);
		check(during.length === 0, `${c.callsign} sent ${during.length} position packets during the hold`);
		c.report = { gap, via: end === endlevel ? 'endlevel' : 'socket close', before: before.length, moved, during: during.length, text: over[i].text, popup: true };
	}
	if (frozenPositions && midPositions)
		for (const [slot, pos] of frozenPositions)
			check(midPositions.has(slot) && samePos(pos, midPositions.get(slot)), `slot ${slot} moved during the hold: ${JSON.stringify(pos)} -> ${JSON.stringify(midPositions.get(slot))}`);
	else
		problems.push('could not read the pilots through the admin RPC');

	// The post-game chat names the match once.
	const chats = [];
	for (const c of clients) {
		const text = await c.ev(`document.getElementById('lb-chat-log').innerText`);
		const lines = text.split('\n').filter(l => /Game on .* complete!/.test(l));
		chats.push(lines);
		check(lines.length === 1, `${c.callsign} chat has ${lines.length} 'Game on ... complete!' lines: ${JSON.stringify(lines)}`);
	}

	console.log(`${label}: match ended after ${PLAYTIME} s of play`);
	for (const c of clients) {
		const r = c.report;
		console.log(`    ${c.callsign}: popup ${JSON.stringify(r.text)}; match_over -> end of hold ${r.gap.toFixed(2)} s (${r.via}); position packets before ${r.before} (${r.moved} distinct), during the hold ${r.during}`);
	}
	if (frozenPositions) console.log('    server positions frozen: ' + [...frozenPositions].map(([s, p]) => `slot ${s} (${p.x.toFixed(1)}, ${p.y.toFixed(1)}, ${p.z.toFixed(1)})`).join(', '));
	console.log('    post-game chat: ' + JSON.stringify(chats[0]));
	console.log(`    ${problems.length ? 'FAIL: ' + problems.join('; ') : 'ok: frozen, popup shown and undismissable, 5-7 s hold, post-game lobby, chat line once'}`);
	for (const c of clients) await c.cdp.send('Page.navigate', { url: 'about:blank' });
	return { problems };
}

/* ---------------------------------------------------------------- suite */

async function main() {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-l18-'));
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
		// The lobby's time limit is in whole minutes; the match must end by itself within a minute.
		cfg.rooms.test_playtime_seconds = PLAYTIME;
		cfgPath = path.join(tmpRoot, 'gateway.json');
		fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

		const userDataDir = path.join(tmpRoot, 'chrome');
		chrome = spawn(CHROME_BIN, ['--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=900,720',
			'--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
		cdpPort = await waitUntil(() => { try { const f = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim(); return /^\d+$/.test(f) ? f : null; } catch { return null; } }, 20_000, 100, 'Chrome');
		browser = await connectCdp((await httpJson(`http://127.0.0.1:${cdpPort}/json/version`)).webSocketDebuggerUrl);

		console.log(`image ${IMAGE}; Chrome ${path.basename(CHROME_BIN)}; games: ${todo.map(g => g.title).join(', ')}; playtime ${PLAYTIME} s`);
		await freshGateway();   // the clients install their retail data from the shell this container serves
		const summary = [];
		for (const game of todo) {
			const clients = [];
			for (let i = 0; i < 2; i++)
				clients.push(await newClient(i, game, `http://127.0.0.1:${zipPort}/${zips[game.key]}`));
			for (let k = 1; k <= RUNS; k++) {
				const label = `${game.title} 2 clients run ${k}`;
				try {
					const r = await runOnce(clients, game, label);
					summary.push({ label, ok: !r.problems.length, problems: r.problems });
				} catch (e) {
					console.log(`${label}: ERROR ${e.message}`);
					const log = docker('logs', '--tail', '30', NAME);
					console.log('    gateway log tail:\n' + ((log.stdout || '') + (log.stderr || '')).split('\n').map(l => '      ' + l).join('\n'));
					const rooms = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-rooms-'));
					docker('cp', NAME + ':/var/lib/dxx/rooms', path.join(rooms, 'r'));
					for (const id of fs.existsSync(path.join(rooms, 'r')) ? fs.readdirSync(path.join(rooms, 'r')) : []) {
						const f = path.join(rooms, 'r', id, 'server.log');
						if (fs.existsSync(f))
							console.log(`    ${id} server.log tail:\n` + fs.readFileSync(f, 'utf8').split('\n').slice(-40).map(l => '      ' + l).join('\n'));
					}
					fs.rmSync(rooms, { recursive: true, force: true });
					summary.push({ label, ok: false, problems: [e.message] });
				}
			}
			for (const c of clients) c.cdp.close();
		}
		console.log('\nSUMMARY');
		for (const s of summary) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.label}${s.ok ? '' : '  -- ' + s.problems.join('; ')}`);
		failed = summary.some(s => !s.ok);
		console.log(failed ? `FAIL: ${summary.filter(s => !s.ok).length} of ${summary.length} runs` : `PASS: ${summary.length} of ${summary.length} runs froze, announced, held 5-7 s and returned to the lobby`);
	} finally {
		await cleanup();
	}
	process.exit(failed ? 1 : 0);
}
main().catch(e => { console.error('FAIL: ' + (e.stack || e)); removeContainers(); process.exit(1); });
