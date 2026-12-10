#!/usr/bin/env node
/**
 * Silent headless end-to-end check of the Web Shell "Join" flow for D1X and D2X.
 *
 * Starts real dedicated servers (max_players = 8) on their local RETAIL data behind a
 * dxx-gateway on ephemeral localhost ports.  The retail folder for D2 (DXX_D2_RETAIL, default
 * C:\Games\d2x-rebirth) is required; the D1 folder (DXX_D1_RETAIL, or C:\Games\descent) is optional, and
 * without it the D1 browser join is skipped.  Each retail folder is packed into a .zip and served from the
 * gateway's /local-retail/ route.  Opens the Web Shell in headless Chrome, installs that .zip from the Game
 * Data modal's URL field (the demo is not offered), clicks Join and verifies, for each game, that:
 *   - Fullscreen (and keyboard lock) is requested inside the click itself;
 *   - the engine is started with -notitles -nomovies -pilot <callsign>;
 *   - the client completes upid::sync and enters live gameplay
 *     (Module.dxxGameplayActive === true) without any splash or pilot menu;
 *   - /api/servers reports players == 1 for that server;
 *   - the client is still connected after the 15 s sync/timeout window
 *     (observed for ~17 s) with no pkttimeout kick and no fatal error.
 *
 * Silent by construction: Chrome runs --headless=new --mute-audio, and
 * requestPointerLock / requestFullscreen / navigator.keyboard.lock /
 * are replaced by pure-JS stubs before any page script runs, so
 * neither the physical cursor, the display, nor the speakers are touched.
 *
 * Usage: node scratch/verify_web_join.mjs [d1] [d2]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';
const wait = ms => new Promise(r => setTimeout(r, ms));
const HARD_TIMEOUT_MS = 240_000;
const STAY_CONNECTED_MS = 17_000;
const FIRE_MS = 10_000;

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
				if (msg.error) rej(new Error(JSON.stringify(msg.error)));
				else res(msg.result);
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
	window.__dxxStub = stub;
})();`;

// The first candidate folder holding the game's retail files (case-insensitive names), or null.
const RETAIL_REQUIRED = { d1: ['descent.hog', 'descent.pig'], d2: ['descent2.hog', 'descent2.ham', 'groupa.pig'] };
function findRetailDir(game, candidates) {
	for (const dir of candidates.filter(Boolean)) {
		if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
		const names = new Set(fs.readdirSync(dir).map(n => n.toLowerCase()));
		if (RETAIL_REQUIRED[game].every(n => names.has(n))) return dir;
	}
	return null;
}

// Packs a game's retail folder into <outDir>/<game>-retail.zip with run_smoke_stack.py's packager, so the zip is the
// same one the smoke stack serves.  Movies are left out, as the packager does by default.
function packRetail(game, folder, outDir) {
	const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; ' +
		'r.package_retail(sys.argv[1], pathlib.Path(sys.argv[2]), pathlib.Path(sys.argv[3]), False)';
	const res = spawnSync('python', ['-I', '-c', code, game, folder, outDir], { cwd: ROOT, encoding: 'utf8' });
	if (res.status !== 0) throw new Error(`packaging ${game} retail data failed: ${res.stdout}${res.stderr}`);
	return path.join(outDir, `${game}-retail.zip`);
}

async function httpJson(url) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return r.json();
}

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-web-join-'));
	const procs = [];
	const logs = { d1: '', d2: '', gateway: '' };
	const dedicatedProcs = {};	// game key -> { proc, exit: null | { code, signal } }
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
		// Local retail folders: D2 is required, D1 is optional.  A game without one is skipped, not faked.
		const retailDirs = {
			d1: findRetailDir('d1', [process.env.DXX_D1_RETAIL, 'C:\\Games\\descent']),
			d2: findRetailDir('d2', [process.env.DXX_D2_RETAIL, 'C:\\Games\\d2x-rebirth']),
		};
		const games = [];
		for (const g of wanted.length ? wanted : ['d1', 'd2']) {
			if (retailDirs[g])
				games.push(g);
			else if (g === 'd2')
				throw new Error('No local retail D2 data: set DXX_D2_RETAIL to a folder with descent2.hog (C:\\Games\\d2x-rebirth is tried by default).');
			else
				console.log(`SKIP [${g}]: no local retail ${g.toUpperCase()} data`);
		}
		if (!games.length)
			throw new Error('nothing to test');

		// DXX_DEDICATED_DIR overrides the dedicated builddir (default build-dedicated).
		const dedDir = path.resolve(ROOT, process.env.DXX_DEDICATED_DIR || 'build-dedicated');
		const dedicated = {
			d1: path.join(dedDir, 'd1x-rebirth', 'd1x-dedicated' + EXE),
			d2: path.join(dedDir, 'd2x-rebirth', 'd2x-dedicated' + EXE),
		};
		for (const g of games)
			if (!fs.existsSync(dedicated[g])) throw new Error(`Missing dedicated binary ${dedicated[g]}`);
		for (const g of games) {
			const js = path.join(ROOT, 'build-wasm', `${g}x-rebirth`, `${g}x-rebirth.js`);
			if (!fs.existsSync(js)) throw new Error(`Missing WASM build ${js}`);
		}
		// The retail .zip each browser installs, packed by run_smoke_stack.py's packager (ZIP_STORED).
		const zipDir = path.join(tmp, 'retail');
		fs.mkdirSync(zipDir);
		for (const g of games)
			packRetail(g, retailDirs[g], zipDir);

		// Build the gateway.
		const gwExe = path.join(tmp, 'dxx-gateway' + EXE);
		const build = spawnSync('go', ['build', '-o', gwExe, './cmd/dxx-gateway'], { cwd: path.join(ROOT, 'gateway'), env, encoding: 'utf8' });
		if (build.status !== 0) throw new Error('go build failed: ' + build.stdout + build.stderr);
		const hash = spawnSync(gwExe, ['-hash-password'], { input: 'verify-web-join\n', env, encoding: 'utf8' });
		if (hash.status !== 0) throw new Error('hash-password failed: ' + hash.stderr);

		// Ephemeral ports.
		const httpPort = await freePort();
		const cfgs = {};
		for (const g of games) {
			cfgs[g] = { udp: await freePort(), rpc: await freePort(), ipc: await freePort() };
		}
		const missionsDir = path.join(tmp, 'missions');
		fs.mkdirSync(missionsDir);
		const replayDir = path.join(tmp, 'replays');
		fs.mkdirSync(replayDir);

		const serverCfg = (g, name) => ({
			game_name: name, mode: 'anarchy', data_mode: 'retail', max_players: 8, pps: 20,
			// Exercise the D2 campaign's final regular level during the browser
			// object-sync join regression (the map has a large object set).
			start_level: g === 'd2' ? 24 : 1,
			playtime_seconds: 600, kill_goal: 20, intermission_seconds: 20, intermission_vote_sec: 15,
			udp_port: cfgs[g].udp, udp_bind_address: '127.0.0.1', admin_rpc_port: cfgs[g].rpc, gateway_ipc_port: cfgs[g].ipc,
			admin_password: 'verify-web-join', state_dir: path.join(tmp, 'state-' + g),
			replays_enabled: true, replay_dir: replayDir, max_replays: 20, max_replay_mb: 256,
		});
		const gwCfg = {
			listen: `127.0.0.1:${httpPort}`,
			missions_dir: missionsDir,
			public_ws_base: `ws://127.0.0.1:${httpPort}`,
			allowed_origins: [`127.0.0.1:${httpPort}`, `localhost:${httpPort}`],
			admin: { enabled: true, password_hash_env: 'DXX_ADMIN_PASSWORD_HASH', audit_log: path.join(tmp, 'admin-audit.jsonl'), secure_cookies: false },
			web: { enabled: true, wasm_dir: path.join(ROOT, 'build-wasm'), local_retail_dir: zipDir },
			replays: { dir: replayDir, max_file_bytes: 134217728, retention_count: 20, retention_mb: 256 },
			servers: games.map(g => ({
				id: `${g}-e2e`, game: `${g}x`, name: `${g.toUpperCase()} E2E`, shareware: false,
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
			fs.writeFileSync(cfgPath, JSON.stringify(serverCfg(g, `${g.toUpperCase()} E2E`), null, 2));
			const proc = spawnLogged(g, dedicated[g], ['-hogdir', retailDirs[g], '-server-config', cfgPath]);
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
		}, 30_000, 300, 'gateway and dedicated servers to come online');
		console.log(`stack up: gateway ${origin}, games ${games.join(', ')}`);

		// Headless, muted Chrome.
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

		const results = [];
		for (const g of games) {
			// Join needs a 2-20 character callsign (blank opens the Enter a Callsign! prompt); mixed case is normalized for the pilot file.
			const callsign = g === 'd1' ? 'D1 Web' : 'WebTest';
			const expectPilot = g === 'd1' ? 'd1_web' : 'webtest';
			const id = `${g}-e2e`;
			const retailInstalled = `document.getElementById('data-intro').classList.contains('data-installed')`;
			const checks = new Set();
			const check = (name, ok, detail = '') => {
				checks.add(name);
				if (!ok) throw new Error(`[${g}] FAILED ${name}: ${detail}`);
			};

			const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
			const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
			const targets = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`);
			const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl);
			const ev = async expr => {
				const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
				if (res.exceptionDetails)
					throw new Error(`[${g}] eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
				return res.result.value;
			};
			try {
				await cdp.send('Page.enable');
				await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
				await cdp.send('Page.navigate', { url: `${origin}/?game=${g}` });
				await waitUntil(() => ev(`!!window.DxxShell`), 15_000, 100, 'Web Shell');
				// A fresh profile has no game data.  Install the retail .zip from the Game Data modal's URL field, as a player
				// would.  The demo is not offered by the shell, so there is no demo control to click.
				const zipUrl = `${origin}/local-retail/${g}-retail.zip`;
				await ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(zipUrl)}; document.getElementById('data-url-load').click(); true`);
				await waitUntil(() => ev(retailInstalled), 180_000, 500, 'retail zip installed from URL');
				check('retail_zip_installed_from_url', true);
				check('no_shareware_download_control', await ev(`!document.getElementById('data-shareware-btn') && !document.getElementById('data-shareware')`), 'the demo control is still in the Game Data modal');
				await ev(`DxxShell.closeModals(); true`);
				await ev(`localStorage.setItem('dxx.callsign', ${JSON.stringify(callsign)}); document.getElementById('s-callsign').value = ${JSON.stringify(callsign)}; true`);

				const joinBtn = `[...document.querySelectorAll('#server-body tr.server')].find(r => r.dataset.serverId === '${id}' || r.querySelector('[data-server-id="${id}"]'))?.querySelector('button.join')`;
				await waitUntil(() => ev(`(() => { const b = ${joinBtn}; return !!b && !b.disabled; })()`), 20_000, 200, 'Join button');
				check('join_fullscreen_default_on', await ev(`document.getElementById('join-fullscreen').checked`), 'Join Fullscreen checkbox is on by default');
				// Change two settings through the Settings modal controls; the engine must apply them on boot.
				await ev(`(() => {
					const set = (id, v) => { const e = document.getElementById(id); e.value = v; e.dispatchEvent(new Event('input')); };
					set('set-sfx', '3');
					set('set-mousex', '11');
					return true;
				})()`);

				// Click Join; fullscreen / keyboard lock must be requested synchronously.
				const afterClick = await ev(`(() => {
					${joinBtn}.click();
					return { fs: window.__dxxStub.fullscreen.slice(), kbd: window.__dxxStub.kbdLocks.length, audio: window.__dxxStub.audioResumes,
						args: window.Module && window.Module.arguments ? window.Module.arguments.slice() : null };
				})()`);
				check('fullscreen_requested_in_click', afterClick.fs.length === 1 && afterClick.fs[0].id === 'viewport', JSON.stringify(afterClick));
				check('keyboard_lock_requested_in_click', afterClick.kbd >= 1, JSON.stringify(afterClick));
				check('audio_resumed_in_click', afterClick.audio >= 1, JSON.stringify(afterClick));
				const a = afterClick.args || [];
				check('args_skip_splash_and_pilot_prompt',
					a.includes('-notitles') && a.includes('-nomovies') && a[a.indexOf('-pilot') + 1] === expectPilot, JSON.stringify(a));

				// Live gameplay.
				try {
					await waitUntil(async () => {
						if (await ev('window.dxxFatal || null'))
							throw new Error(`[${g}] fatal: ${await ev('window.dxxFatal')}`);
						return ev('!!(window.Module && Module.dxxGameplayActive)');
					}, 90_000, 250, `${g} gameplay to become active`);
				} catch (e) {
					const dump = await ev(`JSON.stringify({ frames: window.dxxFrames, fatal: window.dxxFatal || null, log: (window.dxxLog || []).slice(-40) })`).catch(() => '?');
					console.error(`[${g}] client state at failure: ${dump}`);
					throw e;
				}
				const activeAt = Date.now();
				check('gameplay_active', true);
				// Module.dxxWebSettings reached CGameCfg / PlayerCfg and was persisted (descent.cfg + pilot .plx).
				const applied = await ev(`(() => {
					const FS = Module.FS || window.FS;
					const base = '/home/web/.${g}x-rebirth';
					const walk = d => FS.readdir(d).filter(n => n !== '.' && n !== '..').flatMap(n => {
						const p = d + '/' + n;
						return FS.isDir(FS.stat(p).mode) ? walk(p) : [p];
					});
					const files = walk(base);
					const plx = files.find(f => f.endsWith('.plx'));
					return {
						settings: Module.dxxWebSettings,
						cfg: files.includes(base + '/descent.cfg') ? FS.readFile(base + '/descent.cfg', { encoding: 'utf8' }) : null,
						plx: plx ? FS.readFile(plx, { encoding: 'utf8' }) : null,
						files,
					};
				})()`);
				check('web_settings_payload', applied.settings && applied.settings.sfxVolume === 3 && applied.settings.mouseX === 11 && applied.settings.kb30 === 0x11, JSON.stringify(applied.settings));
				check('web_settings_applied_to_cfg', !!applied.cfg && /^DigiVolume=3$/m.test(applied.cfg), String(applied.cfg).slice(0, 300));
				check('web_settings_applied_to_player', !!applied.plx && /\[mouse\]\s*\nflightsim=\d+\s*\nsensitivity0=11\s*\nsensitivity1=8\b/.test(applied.plx), JSON.stringify(applied.files));
				const roster = await waitUntil(async () => {
					const { servers } = await httpJson(`${origin}/api/servers`);
					const s = servers.find(x => x.id === id);
					return s && s.players === 1 ? s : null;
				}, 15_000, 250, `${id} to report players == 1`);
				check('api_servers_players_1', roster.players === 1, JSON.stringify(roster));
				if (Array.isArray(roster.player_list) && roster.player_list.length)
					check('roster_pilot_name', roster.player_list.some(p => String(p.name).toLowerCase() === expectPilot), JSON.stringify(roster.player_list));

				// Fire weapons continuously while rotating and moving.  Shots hit
				// destructible lights / monitors / switches / transparent grates,
				// which used to crash the dedicated server (divide by zero on the
				// pixel-less bitmaps of DXX_DEDICATED).  Input goes through CDP key
				// events only: no OS-level pointer lock, no mouse.
				await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
				const keyDefs = {
					fire1: { key: 'Control', code: 'ControlLeft', vk: 17, location: 1 },
					fire2: { key: ' ', code: 'Space', vk: 32, location: 0 },
					forward: { key: 'a', code: 'KeyA', vk: 65, location: 0 },
					left: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37, location: 0 },
					right: { key: 'ArrowRight', code: 'ArrowRight', vk: 39, location: 0 },
					up: { key: 'ArrowUp', code: 'ArrowUp', vk: 38, location: 0 },
					down: { key: 'ArrowDown', code: 'ArrowDown', vk: 40, location: 0 },
				};
				const keyEvent = (name, down) => {
					const k = keyDefs[name];
					return cdp.send('Input.dispatchKeyEvent', {
						type: down ? 'rawKeyDown' : 'keyUp', key: k.key, code: k.code,
						windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, location: k.location,
					});
				};
				const held = new Set();
				const setKey = async (name, down) => {
					if (down === held.has(name)) return;
					await keyEvent(name, down);
					if (down) held.add(name); else held.delete(name);
				};
				check('dedicated_alive_before_firing', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit));
				const fireStart = Date.now();
				const turns = ['left', 'up', 'right', 'down'];
				let fireStep = 0;
				await setKey('forward', true);
				await setKey('fire1', true);
				try {
					while (Date.now() - fireStart < FIRE_MS) {
						const turn = turns[Math.floor(fireStep / 4) % turns.length];
						for (const t of turns) await setKey(t, t === turn);
						await setKey('fire2', fireStep % 8 === 0);
						await wait(250);
						fireStep++;
						check('dedicated_alive_while_firing', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit) + '\n' + logs[g].slice(-500));
						const st = await ev(`({ fatal: window.dxxFatal || null, active: !!Module.dxxGameplayActive })`);
						check('no_fatal_while_firing', !st.fatal, st.fatal);
						check('still_active_while_firing', st.active, 'gameplay ended while firing');
					}
				} finally {
					for (const name of [...held]) await setKey(name, false).catch(() => {});
				}
				check('fire_input_sent', fireStep >= 20, `fireStep=${fireStep}`);
				await wait(1000);
				check('dedicated_alive_after_firing', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit) + '\n' + logs[g].slice(-500));
				check('dedicated_no_crash_log', !/divide|SIGFPE|0xC0000094|segmentation|access violation|assertion failed/i.test(logs[g]), logs[g].slice(-500));
				const afterFire = await httpJson(`${origin}/api/servers`);
				const firedRoster = afterFire.servers.find(x => x.id === id);
				check('still_listed_after_firing', firedRoster && firedRoster.online && firedRoster.players === 1, JSON.stringify(firedRoster));

				// Stay connected past the 15 s sync / timeout window.
				while (Date.now() - activeAt < STAY_CONNECTED_MS) {
					await wait(1000);
					const state = await ev(`({ fatal: window.dxxFatal || null, active: !!Module.dxxGameplayActive })`);
					check('no_fatal_while_connected', !state.fatal, state.fatal);
					check('still_active_while_connected', state.active, 'gameplay ended early');
				}
				const { servers } = await httpJson(`${origin}/api/servers`);
				const live = servers.find(x => x.id === id);
				check('still_listed_after_timeout_window', live && live.players === 1, JSON.stringify(live));
				const clientLog = (await ev('(window.dxxLog || []).join("\\n")')) || '';
				const bad = /pkttimeout|failed receiving|removed from the game|kicked by host/i;
				check('no_client_kick', !bad.test(clientLog), clientLog.split('\n').filter(l => bad.test(l)).join(' | '));
				check('no_server_kick', !/pkttimeout/i.test(logs[g]), logs[g].slice(-500));
				check('no_pilot_menu_blocking', await ev('!!Module.dxxGameplayActive'), 'gameplay not active at end');
				check('dedicated_alive_at_end', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit));

				// Redundant Game filter/column are gone; the active top-bar tab is the filter.
				check('no_game_filter_or_column', await ev(`!document.getElementById('f-game') && ![...document.querySelectorAll('#server-table th')].some(th => th.textContent === 'Game')`), 'f-game or Game column still present');

				// Quit through the in-game menu: backtick -> Abort Game (index 3 in the multiplayer menu:
				// Resume, Options, Fullscreen, Abort Game).  The engine must
				// exit cleanly (main menu closes) and the page must reload back to the
				// server browser with no beforeunload prompt.
				await ev(`window.__preReload = true; window.__dxxExitCode = null; const o = Module.onExit; Module.onExit = function (c) { window.__dxxExitCode = c; return o.apply(this, arguments); }; true`);
				const tap = async (key, code, vk, type = 'rawKeyDown') => {
					await cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
					await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
					await wait(300);
				};
				// The in-game menu opens only while the ship is alive (Esc and ` do nothing after a death), so the quit is
				// retried after a pause for the respawn until the page reloads.
				let reloaded = false;
				try {
					for (let attempt = 1; attempt <= 4 && !reloaded; attempt++) {
						await wait(2000);
						await tap('`', 'Backquote', 192);
						await wait(500);
						for (let i = 0; i < 3; i++)
							await tap('ArrowDown', 'ArrowDown', 40);
						await tap('Enter', 'Enter', 13);
						reloaded = await waitUntil(async () => {
							try { return await ev(`!window.__preReload && !!window.DxxShell && !window.Module`); } catch { return false; }
						}, 8_000, 300, 'page reload back to the server browser').then(() => true, () => false);
					}
					if (!reloaded)
						throw new Error('the page did not reload');
				} catch (e) {
					const dump = await ev(`JSON.stringify({ exit: window.__dxxExitCode, active: !!(window.Module && Module.dxxGameplayActive), log: (window.dxxLog || []).slice(-15) })`).catch(() => '?');
					try {
						const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
						fs.writeFileSync(path.join(ROOT, 'scratch', `quit_fail_${g}.png`), Buffer.from(shot.data, 'base64'));
					} catch {}
					throw new Error(`[${g}] quit did not return to the server browser: ${dump}`);
				}
				check('quit_reloads_to_server_browser', reloaded);
				check('browser_shown_after_quit', await ev(`!document.body.classList.contains('in-game') && !!document.getElementById('server-body')`), 'server browser not shown');
				const afterQuit = await waitUntil(async () => {
					const { servers } = await httpJson(`${origin}/api/servers`);
					const s = servers.find(x => x.id === id);
					return s && s.players === 0 ? s : null;
				}, 15_000, 250, `${id} to report players == 0 after quit`);
				check('server_players_0_after_quit', afterQuit.players === 0, JSON.stringify(afterQuit));
				check('dedicated_alive_after_quit', dedicatedProcs[g].exit === null, JSON.stringify(dedicatedProcs[g].exit));

				// The dedicated recorder closes the round when its last player
				// leaves.  The gateway must index that replay and serve a valid,
				// size-matched DXRPLY01 download.
				const replayPage = await waitUntil(async () => {
					try {
						const page = await httpJson(`${origin}/api/replays?game=${g}`);
						return page.replays && page.replays.length ? page : null;
					} catch { return null; }
				}, 15_000, 250, `${id} to publish a match replay`);
				const replay = replayPage.replays[0];
				check('replay_recorded', !!replay && replay.game === g && replay.size > 0, JSON.stringify(replay));
				check('replay_metadata', replay.players.length === 1 && replay.level > 0 && !!replay.mission && replay.duration_ms >= 0, JSON.stringify(replay));
				const replayResponse = await fetch(origin + replay.download_url);
				const replayBytes = new Uint8Array(await replayResponse.arrayBuffer());
				const magic = String.fromCharCode(...replayBytes.slice(0, 8));
				check('replay_download', replayResponse.ok && replayBytes.length === replay.size && magic === 'DXRPLY01', `HTTP ${replayResponse.status}, ${replayBytes.length}/${replay.size}, magic ${magic}`);
				check('replay_sha256', /^[0-9a-f]{64}$/.test(replay.sha256 || ''), replay.sha256);
				const parsedReplay = await ev(`fetch(${JSON.stringify(replay.download_url)}).then(r => r.arrayBuffer()).then(b => {
					const r = DxxReplay.parse(b);
					return {snapshots: r.snapshots.length, vertices: r.map.vertices.length, events: r.events.length, players: r.names.size, duration: r.duration};
				})`);
				check('replay_browser_player_parses', parsedReplay.snapshots > 0 && parsedReplay.vertices > 0 && parsedReplay.players >= 1, JSON.stringify(parsedReplay));
				const replayUi = await ev(`(async () => {
					await DxxShell.watchReplayEntry(${JSON.stringify(replay)});
					const p = DxxShell.replayPlayer();
					const out = {
						open: !document.getElementById('replay-player').hidden,
						players: document.getElementById('replay-follow').options.length,
						bookmarks: document.getElementById('replay-bookmarks').children.length,
						duration: p ? p.duration : 0,
					};
					DxxShell.closeReplayPlayer();
					return out;
				})()`);
				check('replay_player_ui', replayUi.open && replayUi.players >= 1 && replayUi.duration > 0, JSON.stringify(replayUi));
				await ev(`document.getElementById('data-open').click(); true`);
				await waitUntil(() => ev(retailInstalled), 10_000, 200, 'retail data still installed after reload');
				check('retail_installed_after_reload', true);
				const prompt = await ev(`(() => {
					let prompt = '';
					window.confirm = message => { prompt = message; return true; };
					document.getElementById('data-clear-open').click();
					return prompt;
				})()`);
				check('clear_game_data_requires_confirmation', prompt.startsWith('Delete the cached Descent '), prompt);
				await waitUntil(() => ev(`document.getElementById('data-status').textContent.startsWith('No Game Data')`), 30_000, 300, 'No Game Data status');
				check('clear_game_data_removes_cached_files', await ev(`DxxShareware.cachedFiles(indexedDB, '${g}').then(m => m.size === 0)`), 'files are still cached in IndexedDB');
				console.log(`PASS [${g}]:`, [...checks].join(', '));
				results.push({ game: g, checks: [...checks] });
			} finally {
				cdp.close();
				try { await browser.send('Target.closeTarget', { targetId }); } catch {}
				try { await browser.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
			}
		}
		console.log('ALL WEB JOIN CHECKS PASSED:', JSON.stringify(results));
	} catch (err) {
		console.error(err);
		console.error('--- dedicated d1 log tail ---\n' + logs.d1.slice(-1200));
		console.error('--- dedicated d2 log tail ---\n' + logs.d2.slice(-1200));
		console.error('--- gateway log tail ---\n' + logs.gateway.slice(-1200));
		process.exitCode = 1;
	} finally {
		clearTimeout(watchdog);
		await cleanup();
	}
}

main();
