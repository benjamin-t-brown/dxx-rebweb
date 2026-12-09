#!/usr/bin/env node
/**
 * Silent headless end-to-end check of the Web Shell "Spectate" flow for D1X and D2X (P7-13).
 *
 * Run (from the repo root, after building the WASM and dedicated binaries):
 *   node scratch/verify_web_spectate.mjs [d1] [d2]
 * Environment (all optional):
 *   DXX_DEDICATED_DIR  dedicated builddir (default build-dedicated)
 *   DXX_WASM_DIR       WASM builddir served by the gateway (default build-wasm)
 *   DXX_D2_RETAIL      D2 retail folder (default C:\Games\d2x-rebirth); required for d2
 *   DXX_D1_RETAIL      D1 retail folder; without one the git-ignored shareware-data/d1 pack is padded past
 *                      the shell's retail size gate (the browser rejects genuine shareware) and used instead
 *   WATCH_MS           how long the spectator watches the match (default 32000)
 *   DXX_SPECTATE_SHOT_DIR  when set, a PNG of the spectator view is written there
 *   MIN_SIM_SECONDS    minimum advance of the spectator engine's own simulation clock (Module.dxxSimTime, GameTime64) (default 30)
 *   DXX_SPECTATE_KICK_FOLLOWED=1  kick the followed player mid-watch and check the spectator survives (separate run)
 *   DXX_SPECTATE_DEBUGGER=1  attach the CDP debugger once the spectator is live, so a hang can be stack-sampled
 *
 * For each game it starts a dedicated server (max_spectators = 4) behind its own dxx-gateway on ephemeral
 * localhost ports, puts a player into a live match in one browser context and a second context clicks Spectate in
 * the server browser.  It verifies that the spectator tab never crashes or hangs (every CDP call has a timeout),
 * dxxFatal stays unset, rAF frames keep advancing for WATCH_MS, the server reports 1 player + 1 spectator throughout
 * (the spectator takes no player slot), neither client is kicked or desynced, and the spectator can leave back to the
 * server browser.  A failure dumps both clients' console, dxxLog and the server logs.
 *
 * Simulation, not just wall time: the engine publishes its GameTime64 as Module.dxxSimTime.  The watch runs until that
 * clock has advanced MIN_SIM_SECONDS on the spectator, players' pdata must keep arriving the whole time, and the
 * rendered observer view must keep changing (periodic screenshots must differ and not be flat).
 * Traffic: every datagram the spectator sends is classified by its upid byte, for the whole session including the
 * leave sequence.  Only setup and keepalive packets are allowed; any pdata / mdata / endlevel_c (gameplay input, a
 * position / item-drop / quit message sent while leaving) fails the run.  The same capture on the player proves the
 * classification works (the player must be seen sending pdata).
 *
 * DXX_SPECTATE_REACTOR=1  the player tab runs the debug "kill and so forth" key (Shift+Delete+B, a non-RELEASE build):
 *   every robot dies and the reactor is destroyed.  The reactor countdown then kills the followed player, and the
 *   spectator must keep rendering through both.  The watch is extended to 90 s after the keys.  This reproduced the
 *   retail D2 level-24 spectator freeze (P7-13 item A) in most runs; it is a separate run.  Startup of the dedicated
 *   server occasionally stalls after "Dedicated game data loaded"; the harness waits up to 90 s and then reports it.
 * DXX_SPECTATE_KICK_FOLLOWED=1 kicks the followed player mid-watch instead (the spectator must keep rendering with no
 *   target); it changes the player checks, so run it as a separate run.
 *
 * D1 note: with no local retail D1 data the D1 pass uses the git-ignored shareware pack and rewrites the shell's
 * retail size gate in flight (see DXX_D1_RETAIL).  Point DXX_D1_RETAIL at retail data for the unmodified gate.
 *
 * Silent by construction: Chrome runs --headless=new --no-grab --mute-audio and requestPointerLock /
 * requestFullscreen / navigator.keyboard.lock are stubbed before any page script runs.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const wait = ms => new Promise(r => setTimeout(r, ms));
const HARD_TIMEOUT_MS = 420_000;
// Every CDP call is bounded, so a hung tab is reported at the step that stalled instead of at the hard watchdog.
const CDP_DEFAULT_TIMEOUT_MS = 30_000;
const WATCH_MS = Number(process.env.WATCH_MS || 32_000);
const MIN_SIM_SECONDS = Number(process.env.MIN_SIM_SECONDS || 30);
// upid values from common/main/net_udp_v17.h (enum starts at 1).
const UPID = { endlevel_c: 15, pdata: 16, mdata_pnorm: 17, mdata_pneedack: 18, spectate_request: 31, spectate_keepalive: 33 };
const SPECTATOR_FORBIDDEN_UPIDS = [UPID.endlevel_c, UPID.pdata, UPID.mdata_pnorm, UPID.mdata_pneedack];

const CHROME_BIN = [
	process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/chromium',
	'/usr/bin/chromium-browser',
].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) {
	console.error('ERROR: No Chrome/Chromium binary found (set CHROME_PATH).');
	process.exit(2);
}

function childEnv() {
	const env = { ...process.env, SDL_VIDEODRIVER: 'dummy', SDL_AUDIODRIVER: 'dummy' };
	if (IS_WIN) {
		for (const bin of ['C:\\progs\\msys2\\ucrt64\\bin', 'C:\\msys64\\ucrt64\\bin']) {
			if (fs.existsSync(bin)) {
				env.PATH = bin + path.delimiter + env.PATH;
				const goroot = path.join(path.dirname(bin), 'lib', 'go');
				if (fs.existsSync(goroot) && !(env.GOROOT && fs.existsSync(env.GOROOT)))
					env.GOROOT = goroot;
				break;
			}
		}
	}
	return env;
}

function freePort() {
	return new Promise((resolve, reject) => {
		const s = net.createServer();
		s.once('error', reject);
		s.listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
}

async function waitUntil(fn, timeoutMs, stepMs = 150, what = 'condition') {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const v = await fn();
		if (v) return v;
		if (Date.now() > deadline)
			throw new Error(`Timed out waiting for ${what}`);
		await wait(stepMs);
	}
}

function connectCdp(wsUrl, onEvent) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		let seq = 0;
		ws.onopen = () => resolve({
			send(method, params = {}, timeoutMs = CDP_DEFAULT_TIMEOUT_MS) {
				return new Promise((res, rej) => {
					const id = ++seq;
					const timer = timeoutMs ? setTimeout(() => { pending.delete(id); rej(new Error(`CDP ${method} timed out after ${timeoutMs} ms (tab hung?)`)); }, timeoutMs) : null;
					pending.set(id, { res: v => { clearTimeout(timer); res(v); }, rej: e => { clearTimeout(timer); rej(e); } });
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
				if (msg.error) rej(new Error(JSON.stringify(msg.error)));
				else res(msg.result);
			} else if (msg.method && onEvent) {
				onEvent(msg.method, msg.params);
			}
		};
	});
}

// Runs before any page script: no OS-level pointer lock, fullscreen, keyboard
// lock is ever used (audio is the real, --mute-audio'd context).  Counters record what the shell asked for.
const STUB_SCRIPT = `(() => {
	let lockEl = null, fsEl = null;
	const t0 = performance.now();
	const stub = { fullscreen: [], kbdLocks: [], pointerLocks: 0, audioResumes: 0 };
	Object.defineProperty(document, 'pointerLockElement', { configurable: true, get() { return lockEl; } });
	Object.defineProperty(document, 'fullscreenElement', { configurable: true, get() { return fsEl; } });
	Element.prototype.requestPointerLock = function () {
		stub.pointerLocks++;
		lockEl = this;
		document.dispatchEvent(new Event('pointerlockchange'));
		return Promise.resolve();
	};
	Document.prototype.exitPointerLock = function () {
		if (lockEl) { lockEl = null; document.dispatchEvent(new Event('pointerlockchange')); }
	};
	Element.prototype.requestFullscreen = function () {
		stub.fullscreen.push({ id: this.id, at: performance.now() - t0 });
		fsEl = this;
		document.dispatchEvent(new Event('fullscreenchange'));
		return Promise.resolve();
	};
	Document.prototype.exitFullscreen = function () {
		if (fsEl) { fsEl = null; document.dispatchEvent(new Event('fullscreenchange')); }
		return Promise.resolve();
	};
	if (!navigator.keyboard)
		Object.defineProperty(navigator, 'keyboard', { configurable: true, value: {} });
	navigator.keyboard.lock = function (codes) { stub.kbdLocks.push(codes || null); return Promise.resolve(); };
	navigator.keyboard.unlock = function () {};
	// SDL needs a working AudioContext; Chrome runs --mute-audio, so the real one
	// is silent.  Only count resume() calls made on it.
	for (const name of ['AudioContext', 'webkitAudioContext']) {
		const Ctx = window[name];
		if (Ctx && Ctx.prototype && Ctx.prototype.resume) {
			const resume = Ctx.prototype.resume;
			Ctx.prototype.resume = function () { stub.audioResumes++; return resume.apply(this, arguments); };
		}
	}
	stub.frames = 0;
	const nativeRaf = window.requestAnimationFrame.bind(window);
	window.requestAnimationFrame = cb => nativeRaf(t => { stub.frames++; cb(t); });
	window.__dxxStub = stub;
})();`;

// A D1 retail folder is not required.  Without one the harness uses the git-ignored shareware pack in
// shareware-data/d1 on both the server and the client.  The shell refuses shareware data ("retail only"), so for that
// case only, the page's shareware.js is rewritten in flight (CDP Fetch interception) to stop treating the demo's file
// sizes as demo data and to skip the retail-only PIG layout check.  Nothing on disk or in the product changes.
function relaxRetailGate(source) {
	return source
		.replace("'descent.hog': 2339773, 'descent.pig': 5092871,", "'descent.hog': 1, 'descent.pig': 1,")
		.replace("const D1_RETAIL_MIN = {'descent.hog': 4 * MIB, 'descent.pig': 3.5 * MIB};", "const D1_RETAIL_MIN = {'descent.hog': 0, 'descent.pig': 0};")
		.replace(/2339773|5092871/g, '1')
		.replace('D1PIG: function (dv) {', 'D1PIG: function (dv) { return null;');
}

async function httpJson(url) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return r.json();
}

// The dedicated server's admin RPC is a newline-delimited JSON-RPC 2.0 service on
// 127.0.0.1:<admin_rpc_port>.  `end_level` forces the same intermission -> level
// advance the reactor countdown uses, so the harness can exercise the spectator's
// level transition deterministically instead of waiting for a player to destroy
// the reactor by shooting it.
function adminRpc(port, method, params = {}) {
	return new Promise((resolve, reject) => {
		const s = net.connect(port, '127.0.0.1', () => {
			s.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n');
		});
		let buf = '';
		const settle = (fn, arg) => { try { s.destroy(); } catch {} fn(arg); };
		s.setTimeout(10_000);
		s.on('data', d => {
			buf += d.toString();
			// The admin RPC is newline-delimited; the connection stays open for
			// further requests, so respond on the first complete line instead of
			// waiting for the socket to close (which never comes promptly).
			const nl = buf.indexOf('\n');
			if (nl < 0) return;
			const line = buf.slice(0, nl).trim();
			if (!line) return;
			try {
				const msg = JSON.parse(line);
				if (msg.error) return settle(reject, new Error(`admin RPC ${method}: ${msg.error.code} ${msg.error.message || msg.error}`));
				settle(resolve, msg.result);
			} catch (e) { settle(reject, e); }
		});
		s.on('timeout', () => settle(reject, new Error(`admin RPC ${method} timed out`)));
		s.on('error', e => settle(reject, e));
		s.on('close', () => {
			const line = buf.split('\n').map(x => x.trim()).find(Boolean);
			if (line) {
				try {
					const msg = JSON.parse(line);
					if (msg.error) return settle(reject, new Error(`admin RPC ${method}: ${msg.error.code} ${msg.error.message || msg.error}`));
					return settle(resolve, msg.result);
				} catch (e) { return settle(reject, e); }
			}
			settle(reject, new Error(`admin RPC ${method}: empty response`));
		});
	});
}

function packRetail(game, folder, outDir) {
	const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; ' +
		'r.package_retail(sys.argv[1], pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), False)';
	const res = spawnSync('python', ['-I', '-c', code, game, folder, outDir], { cwd: ROOT, encoding: 'utf8' });
	if (res.status !== 0) throw new Error(`packaging ${game} retail data failed: ${res.stdout}${res.stderr}`);
	return path.join(outDir, `${game}-retail.zip`);
}

function findRetailDir(game, candidates) {
	const required = { d1: ['descent.hog', 'descent.pig'], d2: ['descent2.hog', 'descent2.ham', 'groupa.pig'] }[game];
	for (const dir of candidates.filter(Boolean)) {
		if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
		const names = new Set(fs.readdirSync(dir).map(n => n.toLowerCase()));
		if (required.every(n => names.has(n))) return dir;
	}
	return null;
}

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-web-spectate-'));
	const procs = [];
	const logs = { d1: '', d2: '', gateway: '' };
	const dedicatedProcs = {};
	let chrome = null, browser = null;
	const env = childEnv();

	const watchdog = setTimeout(() => {
		console.error(`ERROR: Hard timeout (${HARD_TIMEOUT_MS} ms) exceeded.`);
		cleanup().finally(() => process.exit(124));
	}, HARD_TIMEOUT_MS);
	watchdog.unref();

	async function cleanup() {
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		for (const p of procs.reverse()) { try { p.kill(); } catch {} }
		await wait(500);
		try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
	}

	try {
		const wanted = process.argv.slice(2).filter(g => g === 'd1' || g === 'd2');
		const games = wanted.length ? wanted : ['d1', 'd2'];
		const hogDirs = {}, clientDirs = {}, relaxGate = {};
		for (const g of games) {
			const retail = findRetailDir(g, g === 'd1' ? [process.env.DXX_D1_RETAIL, 'C:\\Games\\descent'] : [process.env.DXX_D2_RETAIL, 'C:\\Games\\d2x-rebirth']);
			if (retail) {
				hogDirs[g] = clientDirs[g] = retail;
			} else if (g === 'd1') {
				hogDirs[g] = clientDirs[g] = path.join(ROOT, 'shareware-data', 'd1');
				relaxGate[g] = true;
				console.log('NOTE [d1]: no local D1 retail data; using shareware-data/d1 with the retail-size gate relaxed in the page (see relaxRetailGate)');
			} else {
				throw new Error('No local retail D2 data: set DXX_D2_RETAIL.');
			}
		}

		const dedDir = path.resolve(ROOT, process.env.DXX_DEDICATED_DIR || 'build-dedicated');
		const wasmDir = path.resolve(ROOT, process.env.DXX_WASM_DIR || 'build-wasm');
		const dedicated = {
			d1: path.join(dedDir, 'd1x-rebirth', 'd1x-dedicated' + EXE),
			d2: path.join(dedDir, 'd2x-rebirth', 'd2x-dedicated' + EXE),
		};
		for (const g of games) {
			if (!fs.existsSync(dedicated[g])) throw new Error(`Missing dedicated binary ${dedicated[g]}`);
			const js = path.join(wasmDir, `${g}x-rebirth`, `${g}x-rebirth.js`);
			if (!fs.existsSync(js)) throw new Error(`Missing WASM build ${js}`);
		}
		const zipDir = path.join(tmp, 'retail');
		fs.mkdirSync(zipDir);
		for (const g of games)
			packRetail(g, clientDirs[g], zipDir);

		const gwExe = path.join(tmp, 'dxx-gateway' + EXE);
		const build = spawnSync('go', ['build', '-o', gwExe, './cmd/dxx-gateway'], { cwd: path.join(ROOT, 'gateway'), env, encoding: 'utf8' });
		if (build.status !== 0) throw new Error('go build failed: ' + build.stdout + build.stderr);
		const hash = spawnSync(gwExe, ['-hash-password'], { input: 'verify-web-spectate\n', env, encoding: 'utf8' });
		if (hash.status !== 0) throw new Error('hash-password failed: ' + hash.stderr);

		const httpPort = await freePort();
		const cfgs = {};
		for (const g of games)
			cfgs[g] = { udp: await freePort(), rpc: await freePort(), ipc: await freePort() };
		const missionsDir = path.join(tmp, 'missions');
		fs.mkdirSync(missionsDir);

		const serverCfg = (g, name) => ({
			game_name: name, mode: 'anarchy', data_mode: relaxGate[g] ? 'shareware' : 'retail', max_players: 8, pps: 20,
			start_level: g === 'd2' ? 24 : 1,
			playtime_seconds: 900, kill_goal: 50, intermission_seconds: 20, intermission_vote_sec: 15,
			max_spectators: 4,
			udp_port: cfgs[g].udp, admin_rpc_port: cfgs[g].rpc, gateway_ipc_port: cfgs[g].ipc,
			admin_password: 'verify-web-spectate', state_dir: path.join(tmp, 'state-' + g),
		});
		const gwCfg = {
			listen: `127.0.0.1:${httpPort}`,
			missions_dir: missionsDir,
			public_ws_base: `ws://127.0.0.1:${httpPort}`,
			allowed_origins: [`127.0.0.1:${httpPort}`, `localhost:${httpPort}`],
			admin: { enabled: true, password_hash_env: 'DXX_ADMIN_PASSWORD_HASH', audit_log: path.join(tmp, 'admin-audit.jsonl'), secure_cookies: false },
			web: { enabled: true, wasm_dir: wasmDir, local_retail_dir: zipDir },
			servers: games.map(g => ({
				id: `${g}-spec`, game: `${g}x`, name: `${g.toUpperCase()} SPEC`, shareware: false,
				rpc: `tcp:127.0.0.1:${cfgs[g].rpc}`, ipc: `tcp:127.0.0.1:${cfgs[g].ipc}`,
			})),
		};

		const spawnLogged = (key, cmd, args, extraEnv = {}) => {
			const p = spawn(cmd, args, { env: { ...env, ...extraEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			const sink = d => { logs[key] += d.toString(); };
			p.stdout.on('data', sink);
			p.stderr.on('data', sink);
			procs.push(p);
			return p;
		};

		for (const g of games) {
			const cfgPath = path.join(tmp, `${g}x-server.json`);
			fs.mkdirSync(path.join(tmp, 'state-' + g), { recursive: true });
			fs.writeFileSync(cfgPath, JSON.stringify(serverCfg(g, `${g.toUpperCase()} SPEC`), null, 2));
			const proc = spawnLogged(g, dedicated[g], ['-hogdir', hogDirs[g], '-server-config', cfgPath]);
			const entry = dedicatedProcs[g] = { proc, exit: null };
			proc.on('exit', (code, signal) => { entry.exit = { code, signal }; });
		}
		await wait(1500);
		const gwCfgPath = path.join(tmp, 'gateway.json');
		fs.writeFileSync(gwCfgPath, JSON.stringify(gwCfg, null, 2));
		spawnLogged('gateway', gwExe, ['-config', gwCfgPath], { DXX_ADMIN_PASSWORD_HASH: hash.stdout.trim() });

		const origin = `http://127.0.0.1:${httpPort}`;
		await waitUntil(async () => {
			try {
				const { servers } = await httpJson(`${origin}/api/servers`);
				return servers.length === games.length && servers.every(s => s.online);
			} catch { return false; }
		}, 90_000, 300, 'gateway and dedicated servers to come online');
		console.log(`stack up: gateway ${origin}, games ${games.join(', ')}`);

		const userDataDir = path.join(tmp, 'chrome');
		chrome = spawn(CHROME_BIN, [
			'--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking',
			'--window-size=900,720', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank',
		], { windowsHide: true, stdio: 'ignore' });
		const cdpPort = await waitUntil(() => {
			try {
				const first = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim();
				return /^\d+$/.test(first) ? first : null;
			} catch { return null; }
		}, 15_000, 100, 'Chrome DevTools port');
		const ver = await httpJson(`http://127.0.0.1:${cdpPort}/json/version`);
		browser = await connectCdp(ver.webSocketDebuggerUrl);

		// One isolated browser context per client.  Every evaluation has a timeout (hang watchdog), and crashes,
		// console output and exceptions are captured.  The retail pack is installed from the Game Data modal.
		async function openClient(g, label, callsign) {
			const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
			const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
			const targets = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`);
			const state = { crashed: false, console: [], exceptions: [], sent: {}, received: {} };
			const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl, (method, params) => {
				if (method === 'Inspector.targetCrashed') state.crashed = true;
				else if (method === 'Fetch.requestPaused') state.fetchHandler(params).catch(e => state.console.push('fetch shim failed: ' + e.message));
				else if (method === 'Debugger.paused')
					state.paused = params.callFrames.slice(0, 25).map(f => `${f.functionName || '?'} ${f.url.split('/').pop()}:${f.location.lineNumber}:${f.location.columnNumber}`);
				else if (method === 'Runtime.consoleAPICalled')
					state.console.push(`${params.type}: ${(params.args || []).map(a => a.value ?? a.description ?? '').join(' ')}`);
				else if (method === 'Runtime.exceptionThrown')
					state.exceptions.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
				else if (method === 'Log.entryAdded')
					state.console.push(`log ${params.entry.level}: ${params.entry.text}`);
				else if (method === 'Network.webSocketFrameSent' || method === 'Network.webSocketFrameReceived') {
					// Each binary WebSocket message is one datagram whose first byte is the upid.
					const bytes = Buffer.from(params.response.payloadData || '', 'base64');
					if (params.response.opcode !== 2 || !bytes.length) return;
					const table = method === 'Network.webSocketFrameSent' ? state.sent : state.received;
					table[bytes[0]] = (table[bytes[0]] || 0) + 1;
				}
			});
			const ev = async (expr, timeoutMs = 10_000) => {
				if (state.crashed) throw new Error(`[${g}/${label}] the tab crashed`);
				const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true }, timeoutMs);
				if (res.exceptionDetails)
					throw new Error(`[${g}/${label}] eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
				return res.result.value;
			};
			await cdp.send('Page.enable');
			await cdp.send('Runtime.enable');
			await cdp.send('Log.enable').catch(() => {});
			await cdp.send('Network.enable');
			await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
			if (relaxGate[g]) {
				state.fetchHandler = async params => {
					const body = relaxRetailGate(await (await fetch(params.request.url)).text());
					state.console.push(`shim: patched ${params.request.url} (${body.length} bytes)`);
					await cdp.send('Fetch.fulfillRequest', {
						requestId: params.requestId, responseCode: 200,
						responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }, { name: 'Cache-Control', value: 'no-store' }],
						body: Buffer.from(body).toString('base64'),
					});
				};
				await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*shareware.js*', requestStage: 'Request' }] });
			}
			await cdp.send('Page.navigate', { url: `${origin}/?game=${g}` });
			await waitUntil(() => ev(`!!window.DxxShell`), 15_000, 100, 'Web Shell');
			const zipUrl = `${origin}/local-retail/${g}-retail.zip`;
			await ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(zipUrl)}; document.getElementById('data-url-load').click(); true`);
			await waitUntil(() => ev(`document.getElementById('data-intro').classList.contains('data-installed')`), 180_000, 500, 'retail zip installed from URL')
				.catch(async e => {
					const status = await ev(`[...document.querySelectorAll('#data-status, #data-detail, .data-detail, #data-intro')].map(e => e.textContent.trim().slice(0, 300)).join(' | ')`).catch(x => '?' + x.message);
					throw new Error(`${e.message}: ${status}
console: ${state.console.slice(-8).join(' / ')}
exceptions: ${state.exceptions.join(' / ')}`);
				});
			await ev(`DxxShell.closeModals(); true`);
			await ev(`localStorage.setItem('dxx.callsign', ${JSON.stringify(callsign)}); document.getElementById('s-callsign').value = ${JSON.stringify(callsign)}; true`);
			await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
			return {
				cdp, ev, state,
				async close() {
					cdp.close();
					try { await browser.send('Target.closeTarget', { targetId }); } catch {}
					try { await browser.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
				},
			};
		}

		const results = [];
		for (const g of games) {
			const id = `${g}-spec`;
			const checks = new Set();
			const check = (name, ok, detail = '') => {
				checks.add(name);
				if (!ok) throw new Error(`[${g}] FAILED ${name}: ${detail}`);
			};
			const rowButton = cls => `[...document.querySelectorAll('#server-body tr.server')].find(r => r.dataset.serverId === '${id}' || r.querySelector('[data-server-id="${id}"]'))?.querySelector('button.${cls}')`;
			const serverRow = async () => (await httpJson(`${origin}/api/servers`)).servers.find(x => x.id === id);
			const clients = [];
			try {
				// --- Player: joins normally and keeps shooting, so the spectator joins a busy match. ---
				const player = await openClient(g, 'player', g === 'd1' ? 'Player One' : 'PlayerOne');
				clients.push(player);
				await waitUntil(() => player.ev(`(() => { const b = ${rowButton('join:not(.spectate)')}; return !!b && !b.disabled; })()`), 20_000, 200, 'Join button');
				await player.ev(`${rowButton('join:not(.spectate)')}.click(); true`);
				await waitUntil(async () => {
					if (await player.ev('window.dxxFatal || null')) throw new Error(`[${g}] player fatal: ${await player.ev('window.dxxFatal')}`);
					return player.ev('!!(window.Module && Module.dxxGameplayActive)');
				}, 90_000, 250, 'player gameplay to become active');
				check('player_gameplay_active', true);
				const keyEvent = (vk, down, key, code, location = 0) => player.cdp.send('Input.dispatchKeyEvent', {
					type: down ? 'rawKeyDown' : 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, location });
				await keyEvent(65, true, 'a', 'KeyA');
				await keyEvent(17, true, 'Control', 'ControlLeft', 1);
				await keyEvent(37, true, 'ArrowLeft', 'ArrowLeft');
				const rosterBefore = await waitUntil(async () => {
					const s = await serverRow();
					return s && s.players === 1 ? s : null;
				}, 15_000, 250, 'one player in the roster');
				check('server_reports_one_player', rosterBefore.players === 1, JSON.stringify(rosterBefore));
				check('server_offers_spectator_slots', rosterBefore.max_spectators >= 1, JSON.stringify(rosterBefore));

				// --- Spectator: Spectate button in the server browser. ---
				const spec = await openClient(g, 'spectator', 'Watcher');
				clients.push(spec);
				await waitUntil(() => spec.ev(`(() => { const b = ${rowButton('spectate')}; return !!b && !b.disabled; })()`), 20_000, 200, 'Spectate button');
				await spec.ev(`${rowButton('spectate')}.click(); true`);
				const t0 = Date.now();
				// Interrupt the busy main thread to record where it is stuck, then fail at the step that stalled.
				// Debugger.enable is itself a main-thread call, so it only works before the hang: run with
				// DXX_SPECTATE_DEBUGGER=1 to attach the debugger once the spectator is live.
				const reportHang = async (what, e) => {
					let stack = '(no stack)';
					try {
						if (!process.env.DXX_SPECTATE_DEBUGGER)
							await spec.cdp.send('Debugger.enable', {}, 10_000);
						spec.cdp.send('Debugger.pause').catch(() => {});
						await waitUntil(() => spec.state.paused, 10_000, 100, 'Debugger.paused');
						stack = spec.state.paused.join('\n  ');
						// Several samples tell a tight loop (same few code offsets every time) from slow progress.
						for (let n = 0; n < 5; n++) {
							spec.state.paused = null;
							await spec.cdp.send('Debugger.resume', {}, 5_000).catch(() => {});
							await wait(250);
							spec.cdp.send('Debugger.pause').catch(() => {});
							await waitUntil(() => spec.state.paused, 5_000, 50, 'Debugger.paused').catch(() => {});
							stack += `\n  sample ${n}: ` + (spec.state.paused || ['(not paused)']).slice(0, 3).join(' <- ');
						}
					} catch (e2) { stack = `(Debugger.pause failed: ${e2.message})`; }
					throw new Error(`[${g}] spectator tab hung or died (${what}): ${e.message}\nmain-thread stack:\n  ${stack}\nconsole: ${spec.state.console.slice(-20).join('\n')}`);
				};
				const specCheck = async what => {
					check('spectator_tab_not_crashed', !spec.state.crashed, what);
					let s;
					try {
						s = await spec.ev(`({ fatal: window.dxxFatal || null, frames: window.__dxxStub.frames, active: !!(window.Module && Module.dxxGameplayActive),
							sim: (window.Module && Module.dxxSimTime) || 0, log: (window.dxxLog || []).slice(-6) })`, 8_000);
					} catch (e) {
						await reportHang(what, e);
					}
					if (s.fatal) throw new Error(`[${g}] spectator dxxFatal (${what}): ${s.fatal}\nlog: ${s.log.join(' | ')}`);
					if (spec.state.exceptions.length) {
						// An uncaught C++ exception reaches JS as a bare pointer; decode it when the build exports the helper
						// (link with -sEXPORT_EXCEPTION_HANDLING_HELPERS).
						const decoded = await Promise.all(spec.state.exceptions.map(x => /^\d+$/.test(String(x))
							? spec.ev(`Module.getExceptionMessage ? JSON.stringify(Module.getExceptionMessage(${x})) : 'C++ exception ${x}'`).catch(() => String(x)) : x));
						check('spectator_no_exceptions', false, decoded.join(' | '));
					}
					check('dedicated_alive', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit) + '\n' + logs[g].slice(-600));
					return s;
				};
				await waitUntil(async () => {
					await specCheck('waiting to join');
					const s = await serverRow();
					return s && s.spectators === 1;
				}, 60_000, 500, 'server to report one spectator');
				check('server_reports_one_spectator', true);
				const live = await waitUntil(async () => {
					const s = await specCheck('waiting for active gameplay');
					return s.active && s.sim > 0 ? s : null;
				}, 60_000, 500, 'spectator gameplay to become active');
				check('spectator_gameplay_active', !!live.active);
				console.log(`[${g}] spectator live after ${Date.now() - t0} ms`);
				if (process.env.DXX_SPECTATE_DEBUGGER)
					await spec.cdp.send('Debugger.enable');

				// --- Watch the match for WATCH_MS: the tab must stay responsive and the players undisturbed. ---
				const watchStart = Date.now();
				let lastFrames = live.frames, stalls = 0;
				const viewHashes = [];
				let nextShot = 0;
				// Engine simulation clock (Module.dxxSimTime = GameTime64 of the spectator's own engine, seconds).  The watch
				// lasts until that clock has advanced MIN_SIM_SECONDS (and at least WATCH_MS of wall time), capped at 3x.
				const simStart = live.sim;
				let simNow = simStart;
				check('engine_sim_clock_published', simStart > 0, `Module.dxxSimTime=${simStart}; rebuild the WASM`);
				let lastPdataAt = Date.now(), lastPdataCount = spec.state.received[UPID.pdata] || 0;
				// DXX_SPECTATE_REACTOR=1: the player tab runs the debug "kill and so forth" (Shift+Delete+B: every robot dies,
				// the reactor is destroyed), which starts the real reactor countdown.  The player dies when it expires, and
				// the spectator, following that player, must keep rendering through the countdown and the death.
				const reactorRun = !!process.env.DXX_SPECTATE_REACTOR;
				const REACTOR_WATCH_MS = 90_000;
				let reactorAt = 0;
				const pressReactorKill = async () => {
					const key = (type, k, code, vk, modifiers, text) => player.cdp.send('Input.dispatchKeyEvent', {
						type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) }, 10_000);
					await key('rawKeyDown', 'Shift', 'ShiftLeft', 16, 8);
					await key('rawKeyDown', 'Delete', 'Delete', 46, 8);
					await key('rawKeyDown', 'B', 'KeyB', 66, 8, 'B');
					await key('keyUp', 'B', 'KeyB', 66, 8);
					await key('keyUp', 'Delete', 'Delete', 46, 8);
					await key('keyUp', 'Shift', 'ShiftLeft', 16, 0);
				};
				while (Date.now() - watchStart < WATCH_MS || (simNow - simStart < MIN_SIM_SECONDS && Date.now() - watchStart < WATCH_MS * 3) ||
					(reactorRun && (!reactorAt || Date.now() - reactorAt < REACTOR_WATCH_MS))) {
					await wait(1000);
					if (reactorRun && !reactorAt && Date.now() - watchStart >= 4000) {
						reactorAt = Date.now();
						await pressReactorKill().catch(e => { throw new Error(`[${g}] reactor kill keys failed: ${e.message}`); });
						console.log(`[${g}] sent the reactor-kill keys to the player; watching the spectator through the countdown and the player's death`);
					}
					if (Date.now() - watchStart >= nextShot) {
						nextShot += 4000;
						const frame = await spec.cdp.send('Page.captureScreenshot', { format: 'png' }, 15_000).catch(e => reportHang('watching, screenshot', e));
						viewHashes.push({ hash: crypto.createHash('sha1').update(frame.data).digest('hex'), size: frame.data.length });
					}
					const s = await specCheck('watching');
					simNow = s.sim;
					check('spectator_still_active', s.active, 'spectator gameplay ended: ' + s.log.join(' | '));
					const pdataCount = spec.state.received[UPID.pdata] || 0;
					if (pdataCount > lastPdataCount) { lastPdataCount = pdataCount; lastPdataAt = Date.now(); }
					check('player_updates_keep_arriving', Date.now() - lastPdataAt < 5_000, `no pdata from the players for ${Date.now() - lastPdataAt} ms`);
					if (s.frames > lastFrames) stalls = 0; else stalls++;
					check('spectator_frames_advance', stalls < 5, `frames stuck at ${s.frames}`);
					lastFrames = s.frames;
					const pst = await player.ev(`({ fatal: window.dxxFatal || null, active: !!Module.dxxGameplayActive })`);
					check('player_no_fatal', !pst.fatal, pst.fatal);
					check('player_still_active', pst.active, 'player gameplay ended');
					const sv = await serverRow();
					check('server_players_stay_1', sv.players === 1, JSON.stringify(sv));
					check('server_spectators_stay_1', sv.spectators === 1, JSON.stringify(sv));
				}
				// Followed-player removal (optional, DXX_SPECTATE_KICK_FOLLOWED=1): the host kicks the only player while the
				// spectator is following it.  The follow target disappears from the match; the spectator must keep
				// rendering and must not hang.  Changes the player checks below, so it is a separate run.
				const kicked = !!process.env.DXX_SPECTATE_KICK_FOLLOWED;
				if (kicked) {
					await adminRpc(cfgs[g].rpc, 'kick', { slot_or_name: 1, reason: 'verify followed player leaves' })
						.catch(e => { throw new Error(`[${g}] admin RPC kick failed: ${e.message}`); });
					console.log(`[${g}] kicked the followed player; watching the spectator for 20 s`);
					const kickStart = Date.now();
					let kickStalls = 0, lastKickFrames = 0;
					while (Date.now() - kickStart < 20_000) {
						await wait(1000);
						const s = await specCheck('after the followed player left');
						if (s.frames > lastKickFrames) kickStalls = 0; else kickStalls++;
						lastKickFrames = s.frames;
						check('spectator_frames_advance_after_followed_left', kickStalls < 5, `frames stuck at ${s.frames}`);
					}
					check('spectator_survives_followed_player_leaving', true);
				}
				const specLog = (await spec.ev('(window.dxxLog || []).join("\\n")')) || '';
				const playerLog = (await player.ev('(window.dxxLog || []).join("\\n")')) || '';
				const bad = /pkttimeout|failed receiving|removed from the game|kicked by host|desync/i;
				check('spectator_no_kick', !bad.test(specLog), specLog.split('\n').filter(l => bad.test(l)).join(' | '));
				check('player_no_kick', !bad.test(playerLog), playerLog.split('\n').filter(l => bad.test(l)).join(' | '));
				check('server_no_pkttimeout', !/pkttimeout/i.test(logs[g]), logs[g].slice(-600));
				check('dedicated_no_crash_log', !/divide|SIGFPE|0xC0000094|segmentation|access violation|assertion failed/i.test(logs[g]), logs[g].slice(-600));
				const shot = await spec.cdp.send('Page.captureScreenshot', { format: 'png' }, 15_000);
				check('spectator_screenshot_taken', shot.data.length > 2000, `png base64 length ${shot.data.length}`);
				// Rendered observer view: not a flat image, and it changes as the followed player turns.
				check('spectator_view_rendered', viewHashes.length >= 4 && viewHashes.every(v => v.size > 20_000),
					`view samples: ${JSON.stringify(viewHashes.map(v => v.size))}`);
				const distinctViews = new Set(viewHashes.map(v => v.hash)).size;
				check('spectator_view_changes', distinctViews >= 3, `${distinctViews} distinct views in ${viewHashes.length} samples`);
				// Simulation time: the spectator's own engine clock must have advanced by MIN_SIM_SECONDS during the watch.
				const simSeconds = simNow - simStart;
				console.log(`[${g}] spectator received ${JSON.stringify(spec.state.received)}; sent so far ${JSON.stringify(spec.state.sent)}; engine clock advanced ${simSeconds.toFixed(1)} s in ${((Date.now() - watchStart) / 1000).toFixed(1)} s wall`);
				check('spectator_sim_time_advances', simSeconds >= MIN_SIM_SECONDS, `engine clock advanced ${simSeconds.toFixed(1)} s (need ${MIN_SIM_SECONDS}); received upids ${JSON.stringify(spec.state.received)}`);
				check('capture_sees_spectate_request', spec.state.sent[UPID.spectate_request] >= 1, JSON.stringify(spec.state.sent));
				check('capture_sees_player_pdata', player.state.sent[UPID.pdata] >= 1, JSON.stringify(player.state.sent));
				if (process.env.DXX_SPECTATE_SHOT_DIR)
					fs.writeFileSync(path.join(process.env.DXX_SPECTATE_SHOT_DIR, `spectate_${g}.png`), Buffer.from(shot.data, 'base64'));

				// --- Level advance: force the dedicated server to end the level, which drives the same
				// intermission -> change_mission -> StartNewLevel transition the reactor countdown uses.
				// This is the path that used to hang the spectator when the followed player's level ended. ---
				const advanceStart = Date.now();
				await adminRpc(cfgs[g].rpc, 'end_level')
					.catch(e => { throw new Error(`[${g}] admin RPC end_level failed: ${e.message}`); });
				check('admin_rpc_end_level', true);
				console.log(`[${g}] forced level advance; watching the spectator through the transition`);
				let lastAdvFrames = 0, advanceStalls = 0;
				while (Date.now() - advanceStart < 40_000) {
					await wait(1000);
					const s = await specCheck('surviving level advance');
					check('spectator_active_through_advance', s.active, 'spectator gameplay ended: ' + s.log.join(' | '));
					if (s.frames > lastAdvFrames) advanceStalls = 0; else advanceStalls++;
					lastAdvFrames = s.frames;
					check('spectator_frames_advance_through_transition', advanceStalls < 5, `frames stuck at ${s.frames}`);
					const sv = await serverRow();
					check('server_players_stay_1_through_advance', kicked || !sv || sv.players === 1, JSON.stringify(sv));
				}
				check('spectator_survives_level_advance', true);
				console.log(`[${g}] spectator survived the level advance after ${Date.now() - advanceStart} ms`);

				// --- Leave: backtick opens the in-game menu; Abort Game quits to the server browser. ---
				await spec.ev(`window.__preReload = true; true`);
				const tap = async (key, code, vk) => {
					await spec.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
					await spec.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
					await wait(300);
				};
				let reloaded = false;
				for (let attempt = 1; attempt <= 3 && !reloaded; attempt++) {
					await tap('`', 'Backquote', 192);
					await wait(500);
					for (let i = 0; i < 3; i++) await tap('ArrowDown', 'ArrowDown', 40);
					await tap('Enter', 'Enter', 13);
					reloaded = await waitUntil(async () => {
						try { return await spec.ev(`!window.__preReload && !!window.DxxShell && !window.Module`); } catch { return false; }
					}, 8_000, 300, 'page reload').then(() => true, () => false);
				}
				check('spectator_left_to_server_browser', reloaded, 'the spectator did not return to the server browser');
				await waitUntil(async () => {
					const s = await serverRow();
					return s && s.spectators === 0 ? s : null;
				}, 20_000, 300, 'spectator count to drop to 0');
				check('server_spectators_0_after_leave', true);
				const after = await serverRow();
				check('server_players_still_1_after_leave', after.players === (kicked ? 0 : 1), JSON.stringify(after));
				// Traffic, through the end of the leave sequence: the spectator sends setup and keepalive packets only.  The
				// capture outlives the page reload, so a position / quit / item-drop packet sent while leaving is caught here.
				const forbidden = SPECTATOR_FORBIDDEN_UPIDS.filter(u => spec.state.sent[u]);
				check('spectator_sends_no_gameplay_packets', forbidden.length === 0, `spectator sent upids ${JSON.stringify(spec.state.sent)}`);
				console.log(`[${g}] spectator sent (whole session, including leave) ${JSON.stringify(spec.state.sent)}`);
				if (!kicked) {
					const pst = await player.ev(`({ fatal: window.dxxFatal || null, active: !!Module.dxxGameplayActive })`);
					check('player_unaffected_after_leave', !pst.fatal && pst.active, JSON.stringify(pst));
				}
				check('dedicated_alive_at_end', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit));
				console.log(`PASS [${g}]:`, [...checks].join(', '));
				results.push({ game: g, checks: [...checks] });
			} catch (e) {
				for (const [i, c] of clients.entries()) {
					const con = c.state.console;
					const interesting = con.filter(l => /fatal|error|exception|assert/i.test(l));
					console.error(`[${g}] client ${i} console (${con.length} lines, ${interesting.length} notable):\n  ` + interesting.slice(-400).join('\n  ') + `\n  exceptions: ${c.state.exceptions.join(' | ')}\n  crashed: ${c.state.crashed}`);
					console.error(`[${g}] client ${i} dxxLog tail: ` + await c.ev('(window.dxxLog || []).slice(-25).join("\\n")', 3000).catch(x => '?' + x.message));
				}
				throw e;
			} finally {
				for (const c of clients) await c.close();
			}
		}
		console.log('ALL WEB SPECTATE CHECKS PASSED:', JSON.stringify(results));
	} catch (err) {
		console.error(err);
		console.error('--- dedicated d1 log tail ---\n' + logs.d1.slice(-1500));
		console.error('--- dedicated d2 log tail ---\n' + logs.d2.slice(-1500));
		console.error('--- gateway log tail ---\n' + logs.gateway.slice(-1500));
		process.exitCode = 1;
	} finally {
		clearTimeout(watchdog);
		await cleanup();
	}
}

main();
