#!/usr/bin/env node
/**
 * L-25: no stray marker object in a live D2 anarchy match.
 *
 * Starts a real d2x-dedicated (retail data, one mission from data/missions/default, loopback only) behind a
 * dxx-gateway, then drives REAL headless WASM D2 clients (Chrome --headless=new --mute-audio --no-grab, pointer lock,
 * fullscreen and keyboard lock stubbed so the desktop is never touched) through:
 *   1. client A joins and plays for --hold-ms (default 22 s);
 *   2. client B joins mid-match and plays for --hold-ms;
 *   3. A deliberately places a marker (F4, "hi", Enter): it must appear once on A and once on B, at the same place;
 *   4. the server restarts the level through its admin RPC (clients are resynced into the new match).
 * The engine prints "OBJECT_CENSUS <when>: ..." lines once per level, 15 s of level time in: every live object that is
 * not a player ship, powerup, weapon, fireball, debris or absent-player placeholder, and any object that uses the
 * marker polygon model, then a summary line "... N unusual object(s) ...".  It also prints "OBJECT_CENSUS marker dropped:
 * ..." whenever a marker object is created.  The dedicated server's console (gamelog.txt beside the exe, written with
 * -safelog; stdout on Linux) and each client's dxxLog are read.  The run FAILS if, outside step 3, either side reports a
 * marker-type / marker-model object or creates a marker, if step 3 does not produce exactly one marker per client, or
 * if a phase produced no census at all.  The dumps are printed per phase.
 *
 * Usage: node scratch/verify_stray_marker.mjs [--mission athena2[,adak,...]] [--hold-ms 22000]
 * Needs: build-dedicated/d2x-rebirth/d2x-dedicated.exe, build-wasm/d2x-rebirth/d2x-rebirth.js, retail D2 data in
 * DXX_D2_RETAIL (default C:\Games\d2x-rebirth).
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
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt; };
const MISSIONS = opt('mission', 'athena2').split(',').filter(Boolean);
const HOLD_MS = Number(opt('hold-ms', '22000'));
const D2 = process.env.DXX_D2_RETAIL || 'C:\\Games\\d2x-rebirth';
const HARD_TIMEOUT_MS = 900_000;

const CHROME_BIN = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean).find(p => fs.existsSync(p));
if (!CHROME_BIN) { console.error('No Chrome found (set CHROME_PATH)'); process.exit(2); }

function childEnv() {
	const env = { ...process.env, SDL_VIDEODRIVER: 'dummy', SDL_AUDIODRIVER: 'dummy' };
	if (IS_WIN) for (const bin of ['C:\\progs\\msys2\\ucrt64\\bin', 'C:\\msys64\\ucrt64\\bin']) if (fs.existsSync(bin)) {
		env.PATH = bin + path.delimiter + env.PATH;
		const goroot = path.join(path.dirname(bin), 'lib', 'go');
		if (fs.existsSync(goroot) && !(env.GOROOT && fs.existsSync(env.GOROOT))) env.GOROOT = goroot;
		break;
	}
	return env;
}
const env = childEnv();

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
async function httpJson(url) {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return r.json();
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

// Loopback JSON-RPC to the dedicated server's admin socket (one request, one reply line).
function rpc(port, method, params = {}) {
	return new Promise((resolve, reject) => {
		const sock = net.connect({ host: '127.0.0.1', port });
		let buf = '';
		const timer = setTimeout(() => { sock.destroy(); reject(new Error(`rpc ${method} timed out`)); }, 5000);
		sock.on('connect', () => sock.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) + '\n'));
		sock.on('data', d => { buf += d; if (buf.includes('\n')) { clearTimeout(timer); sock.end(); try { resolve(JSON.parse(buf.split('\n')[0])); } catch (e) { reject(e); } } });
		sock.on('error', e => { clearTimeout(timer); reject(e); });
	});
}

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

function packRetail(folder, outDir) {
	const code = 'import pathlib, sys; sys.path.insert(0, "scratch"); import run_smoke_stack as r; ' +
		'r.package_retail("d2", pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), False)';
	const res = spawnSync('python', ['-I', '-c', code, folder, outDir], { cwd: ROOT, encoding: 'utf8' });
	if (res.status !== 0) throw new Error(`packaging D2 retail data failed: ${res.stdout}${res.stderr}`);
}

/** The census lines (the per-level census and the "marker dropped" creation log) in a log, from line `from` on. */
const censusLines = (text, from = 0) => text.split(/\r?\n/).slice(from).filter(l => l.includes('OBJECT_CENSUS'));
/** A line that names a marker: OBJ_MARKER is type 15, the object uses the marker polygon model, or a marker was created. */
const isMarkerLine = l => /MARKER MODEL|\btype 15\b|marker dropped/.test(l);
const summaryLines = lines => lines.filter(l => /unusual object\(s\)/.test(l));
const droppedLines = lines => lines.filter(l => /marker dropped/.test(l));

const c_focus = c => c.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

async function main() {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-l25-'));
	const procs = [];
	let chrome = null, browser = null;
	const logs = { ded: '', gateway: '' };
	let failed = false;
	const watchdog = setTimeout(() => { console.error('Hard timeout'); cleanup().finally(() => process.exit(124)); }, HARD_TIMEOUT_MS);
	watchdog.unref();
	async function cleanup() {
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		for (const p of procs.reverse()) { try { p.kill(); } catch {} }
		await wait(500);
		try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
	}
	try {
		if (!fs.existsSync(path.join(D2, 'descent2.hog'))) throw new Error('no D2 retail data in ' + D2);
		const dedExe = path.join(ROOT, process.env.DXX_DEDICATED_DIR || 'build-dedicated', 'd2x-rebirth', 'd2x-dedicated' + EXE);
		if (!fs.existsSync(dedExe)) throw new Error('missing ' + dedExe);
		if (!fs.existsSync(path.join(ROOT, 'build-wasm', 'd2x-rebirth', 'd2x-rebirth.js'))) throw new Error('missing WASM build');
		const zipDir = path.join(tmp, 'retail'); fs.mkdirSync(zipDir);
		packRetail(D2, zipDir);
		const gwExe = path.join(tmp, 'dxx-gateway' + EXE);
		const build = spawnSync('go', ['build', '-o', gwExe, './cmd/dxx-gateway'], { cwd: path.join(ROOT, 'gateway'), env, encoding: 'utf8' });
		if (build.status !== 0) throw new Error('go build failed: ' + build.stdout + build.stderr);
		const userDataDir = path.join(tmp, 'chrome');
		chrome = spawn(CHROME_BIN, ['--headless=new', '--no-grab', '--mute-audio', '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`,
			'--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--window-size=900,720',
			'--use-angle=swiftshader', '--enable-unsafe-swiftshader', 'about:blank'], { windowsHide: true, stdio: 'ignore' });
		const cdpPort = await waitUntil(() => { try { const f = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8').split(/\r?\n/)[0].trim(); return /^\d+$/.test(f) ? f : null; } catch { return null; } }, 20_000, 100, 'Chrome');
		browser = await connectCdp((await httpJson(`http://127.0.0.1:${cdpPort}/json/version`)).webSocketDebuggerUrl);

		const spawnLogged = (key, cmd, a, extraEnv = {}) => {
			const p = spawn(cmd, a, { env: { ...env, ...extraEnv }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
			const sink = d => { logs[key] += d.toString(); };
			p.stdout.on('data', sink); p.stderr.on('data', sink);
			procs.push(p);
			return p;
		};

		// Two retail-equipped browser contexts, reused for every mission.
		const newClient = async (origin, name) => {
			const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
			const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
			const targets = await httpJson(`http://127.0.0.1:${cdpPort}/json/list`);
			const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl);
			const ev = async expr => {
				const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
				if (res.exceptionDetails) throw new Error(`[${name}] eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
				return res.result.value;
			};
			await cdp.send('Page.enable');
			await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
			return { name, cdp, ev, browserContextId, targetId };
		};
		const installRetail = async (c, origin) => {
			await c.cdp.send('Page.navigate', { url: `${origin}/?game=d2` });
			await waitUntil(() => c.ev('!!window.DxxShell'), 30_000, 100, 'Web Shell');
			await c.ev(`document.getElementById('data-open').click(); document.getElementById('data-url').value = ${JSON.stringify(`${origin}/local-retail/d2-retail.zip`)}; document.getElementById('data-url-load').click(); true`);
			await waitUntil(() => c.ev(`document.getElementById('data-intro').classList.contains('data-installed')`), 240_000, 500, 'retail zip installed');
			await c.ev(`DxxShell.closeModals(); localStorage.setItem('dxx.callsign', ${JSON.stringify(c.name)}); document.getElementById('s-callsign').value = ${JSON.stringify(c.name)}; true`);
		};

		const summary = [];
		for (const mission of MISSIONS) {
			console.log(`\n=== ${mission} ===`);
			logs.ded = ''; logs.gateway = '';
			const missionsDir = path.join(tmp, 'missions-' + mission); fs.mkdirSync(missionsDir, { recursive: true });
			for (const ext of ['.hog', '.mn2']) {
				const src = path.join(ROOT, 'data', 'missions', 'default', mission + ext);
				if (!fs.existsSync(src)) throw new Error('missing mission file ' + src);
				fs.copyFileSync(src, path.join(missionsDir, mission + ext));
			}
			const httpPort = await freePort(), udp = await freePort(), rpcPort = await freePort(), ipc = await freePort();
			const stateDir = path.join(tmp, 'state-' + mission); fs.mkdirSync(stateDir, { recursive: true });
			const cfgPath = path.join(tmp, `server-${mission}.json`);
			fs.writeFileSync(cfgPath, JSON.stringify({
				game_name: 'D2 L25', mode: 'anarchy', data_mode: 'retail', max_players: 8, pps: 20, mission_pool: [mission],
				playtime_seconds: 3000, kill_goal: 0, intermission_seconds: 20, intermission_vote_sec: 15,
				udp_port: udp, udp_bind_address: '127.0.0.1', admin_rpc_port: rpcPort, gateway_ipc_port: ipc,
				admin_password: 'verify-stray-marker', state_dir: stateDir,
			}, null, 2));
			// On Windows the engine console goes to gamelog.txt beside the exe, not stdout; -safelog writes it unbuffered.
			const gameLog = path.join(path.dirname(dedExe), 'gamelog.txt');
			const dedLog = () => logs.ded + (fs.existsSync(gameLog) ? '\n' + fs.readFileSync(gameLog, 'utf8') : '');
			const ded = spawnLogged('ded', dedExe, ['-safelog', '-hogdir', D2, '-add-missions-dir', missionsDir, '-server-config', cfgPath]);
			let dedExit = null; ded.on('exit', (code, signal) => { dedExit = { code, signal }; });
			const hash = spawnSync(gwExe, ['-hash-password'], { input: 'verify-stray-marker\n', env, encoding: 'utf8' });
			const gwCfgPath = path.join(tmp, `gateway-${mission}.json`);
			fs.writeFileSync(gwCfgPath, JSON.stringify({
				listen: `127.0.0.1:${httpPort}`, missions_dir: missionsDir, public_ws_base: `ws://127.0.0.1:${httpPort}`,
				allowed_origins: [`127.0.0.1:${httpPort}`, `localhost:${httpPort}`],
				admin: { enabled: true, password_hash_env: 'DXX_ADMIN_PASSWORD_HASH', audit_log: path.join(tmp, 'audit.jsonl'), secure_cookies: false },
				web: { enabled: true, wasm_dir: path.join(ROOT, 'build-wasm'), local_retail_dir: zipDir },
				servers: [{ id: 'd2-l25', game: 'd2x', name: 'D2 L25', shareware: false, rpc: `tcp:127.0.0.1:${rpcPort}`, ipc: `tcp:127.0.0.1:${ipc}` }],
			}, null, 2));
			const gw = spawnLogged('gateway', gwExe, ['-config', gwCfgPath], { DXX_ADMIN_PASSWORD_HASH: hash.stdout.trim() });
			const origin = `http://127.0.0.1:${httpPort}`;
			await waitUntil(async () => { try { const { servers } = await httpJson(`${origin}/api/servers`); return servers.length === 1 && servers[0].online; } catch { return false; } }, 30_000, 300, 'gateway + dedicated online');

			const clients = [await newClient(origin, 'PilotA'), await newClient(origin, 'PilotB')];
			const phases = [];
			const clientLog = async c => (await c.ev(`(window.dxxLog || []).join('\\n')`)) || '';
			const join = async c => {
				await installRetail(c, origin);
				const joinBtn = `[...document.querySelectorAll('#server-body tr.server')].find(r => r.dataset.serverId === 'd2-l25' || r.querySelector('[data-server-id="d2-l25"]'))?.querySelector('button.join')`;
				await waitUntil(() => c.ev(`(() => { const b = ${joinBtn}; return !!b && !b.disabled; })()`), 30_000, 200, 'Join button');
				await c.ev(`${joinBtn}.click(); true`);
				await waitUntil(async () => {
					const fatal = await c.ev('window.dxxFatal || null');
					if (fatal) throw new Error(`${c.name} fatal: ${fatal}`);
					return c.ev('!!(window.Module && Module.dxxGameplayActive)');
				}, 120_000, 250, `${c.name} gameplay`);
			};
			const snapshot = async (label, since) => {
				const dedNew = censusLines(dedLog(), since.ded);
				const per = {};
				const tails = {};
				for (const c of clients) { try { const log = await clientLog(c); per[c.name] = censusLines(log, since[c.name] || 0); tails[c.name] = log.split(/\r?\n/).slice(-8); } catch { per[c.name] = null; } }
				const ph = { label, ded: dedNew, clients: per, tails };
				phases.push(ph);
				console.log(`-- ${label}`);
				const dump = (who, lines) => {
					if (lines === null) { console.log(`   ${who}: (page not reachable)`); return; }
					console.log(`   ${who}: ${lines.length} census line(s)`);
					for (const l of lines) console.log('     ' + l.replace(/^.*OBJECT_CENSUS/, 'OBJECT_CENSUS'));
				};
				dump('dedicated', dedNew);
				for (const c of clients) dump(c.name, per[c.name]);
				return ph;
			};
			const mark = async () => {
				const m = { ded: dedLog().split(/\r?\n/).length };
				for (const c of clients) try { m[c.name] = (await clientLog(c)).split(/\r?\n/).length; } catch { m[c.name] = 0; }
				return m;
			};
			// Real key events through CDP (no OS input): F4, a short message, Enter.
			const tapKey = async (c, key, code, vk) => {
				await c.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
				await wait(60);
				await c.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
				await wait(200);
			};
			// "Evidence" lines each phase must produce, so a phase in which the census did not run cannot pass.
			const need = [];
			try {
				// Phase 1: A joins and plays.
				await join(clients[0]);
				console.log('PilotA in gameplay');
				await wait(HOLD_MS);
				const p1 = await snapshot(`PilotA after ~${Math.round(HOLD_MS / 1000)} s of play`, { ded: 0 });
				need.push([p1, 'dedicated', p1.ded, summaryLines], [p1, 'PilotA', p1.clients.PilotA, summaryLines]);

				// Phase 2: B joins mid-match.
				const m2 = await mark();
				await join(clients[1]);
				console.log('PilotB (mid-match joiner) in gameplay');
				await wait(HOLD_MS);
				const p2 = await snapshot('mid-match joiner (PilotB) after join', { ...m2, PilotB: 0 });
				need.push([p2, 'PilotB', p2.clients.PilotB, summaryLines]);

				// Phase 3: PilotA deliberately places a marker with F4 (stock D2 behavior): it must exist on A and B, once.
				const m3 = await mark();
				await c_focus(clients[0]);
				await tapKey(clients[0], 'F4', 'F4', 115);
				await tapKey(clients[0], 'h', 'KeyH', 72);
				await tapKey(clients[0], 'i', 'KeyI', 73);
				await tapKey(clients[0], 'Enter', 'Enter', 13);
				await wait(4000);
				const p3 = await snapshot('PilotA places a marker with F4', m3);
				p3.deliberate = true;
				need.push([p3, 'PilotA marker dropped', p3.clients.PilotA, droppedLines], [p3, 'PilotB marker dropped', p3.clients.PilotB, droppedLines]);

				// Phase 4: restart the level.
				const m4 = await mark();
				const r = await rpc(rpcPort, 'restart_level');
				console.log('restart_level ->', JSON.stringify(r.result ?? r.error ?? r));
				await wait(HOLD_MS + 20_000);
				for (const c of clients) {
					const live = await c.ev('!!(window.Module && Module.dxxGameplayActive)').catch(() => false);
					console.log(`   ${c.name} gameplay active after restart: ${live}`);
				}
				const p4 = await snapshot('after restart_level', m4);
				need.push([p4, 'dedicated', p4.ded, summaryLines], [p4, 'PilotA', p4.clients.PilotA, summaryLines], [p4, 'PilotB', p4.clients.PilotB, summaryLines]);
				if (dedExit) throw new Error('dedicated exited: ' + JSON.stringify(dedExit));
			} finally {
				for (const c of clients) {
					c.cdp.close();
					try { await browser.send('Target.closeTarget', { targetId: c.targetId }); } catch {}
					try { await browser.send('Target.disposeBrowserContext', { browserContextId: c.browserContextId }); } catch {}
				}
				for (const p of [gw, ded]) { try { p.kill(); } catch {} procs.splice(procs.indexOf(p), 1); }
				await wait(1000);
			}
			for (const [ph, who, lines, pick] of need)
				if (!pick(lines || []).length && ph.tails[who]) console.log(`   ${ph.label} [${who}] log tail:\n      ` + ph.tails[who].join('\n      '));
			// The dedicated server creates its own copy of the deliberate marker when A's packet reaches it; its log can lag the clients'.
			const deliberatePos = () => { const p3 = phases.find(ph => ph.deliberate); const l = p3 && droppedLines(p3.clients.PilotA || [])[0]; return l ? l.match(/pos (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/).slice(1).map(Number) : null; };
			const lateDeliberate = l => { const d = deliberatePos(); const m = /marker dropped/.test(l) && l.match(/pos (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/); return !!(d && m && Math.hypot(...m.slice(1).map(Number).map((v, i) => v - d[i])) < 2); };
			// Verdict.  Outside the deliberate F4 phase no marker-type / marker-model object, and no marker drop, may exist.
			const bad = [];
			for (const ph of phases) {
				if (ph.deliberate) continue;
				for (const l of ph.ded.filter(isMarkerLine)) if (!lateDeliberate(l)) bad.push(`${ph.label} [dedicated]: ${l}`);
				for (const [who, lines] of Object.entries(ph.clients)) for (const l of (lines || []).filter(isMarkerLine)) bad.push(`${ph.label} [${who}]: ${l}`);
			}
			for (const [ph, who, lines, pick] of need)
				if (!pick(lines || []).length) bad.push(`${ph.label} [${who}]: no ${pick === droppedLines ? 'marker dropped' : 'census summary'} line: ${pick === droppedLines ? 'the deliberate F4 marker did not appear' : 'the census did not run'}`);
			// The deliberate marker: exactly one creation per client (no extra markers), at the same place on both.
			const p3 = phases.find(ph => ph.deliberate);
			if (p3) {
				const a = droppedLines(p3.clients.PilotA || []), b = droppedLines(p3.clients.PilotB || []);
				if (a.length !== 1 || b.length !== 1) bad.push(`F4 phase: expected exactly one marker on each client, got PilotA ${a.length}, PilotB ${b.length}`);
				else {
					const pos = l => l.match(/pos (-?[\d.]+) (-?[\d.]+) (-?[\d.]+)/).slice(1).map(Number);
					const d = Math.hypot(...pos(a[0]).map((v, i) => v - pos(b[0])[i]));
					if (!(d < 2)) bad.push(`F4 phase: PilotA's marker and PilotB's copy are ${d.toFixed(1)} units apart`);
					console.log(`F4 marker: PilotA ${a[0].replace(/^.*OBJECT_CENSUS /, '')}\n           PilotB ${b[0].replace(/^.*OBJECT_CENSUS /, '')}`);
				}
			}
			summary.push({ mission, ok: bad.length === 0, bad: [...new Set(bad)].slice(0, 8) });
			console.log(bad.length ? `FAIL ${mission}:\n  ` + [...new Set(bad)].slice(0, 8).join('\n  ') : `ok ${mission}: no stray marker on the server or either client after ${HOLD_MS / 1000} s of play, for the mid-match joiner or after a restart; the deliberate F4 marker appeared once on both clients`);
		}
		console.log('\nSUMMARY');
		for (const s of summary) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.mission}`);
		failed = summary.some(s => !s.ok);
		console.log(failed ? 'FAIL: a marker object exists in a live match' : 'PASS: no stray marker object in any live match');
	} catch (e) {
		console.error('ERROR: ' + (e.stack || e));
		console.error('--- dedicated log tail ---\n' + logs.ded.slice(-2000));
		console.error('--- gateway log tail ---\n' + logs.gateway.slice(-1000));
		failed = true;
	} finally {
		clearTimeout(watchdog);
		await cleanup();
	}
	process.exit(failed ? 1 : 0);
}
main();
