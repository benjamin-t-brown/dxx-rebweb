#!/usr/bin/env node
/**
 * README screenshots, captured headless (muted, pointer lock / fullscreen stubbed, 127.0.0.1 only).
 *
 * A local proxy on 127.0.0.1 forwards everything to the live site (shell, engine, mission catalog, map data) except
 * /api/servers, which returns four made-up games in different states, so nothing is created on the real server.
 * Retail game data comes from a local zip you supply.
 *
 * Usage: node scratch/readme_screenshots.mjs <d2-retail.zip> <outdir> [origin=https://dxx.revirtualis.com]
 *        SHOTS=phone node ... captures only mobile-portrait.png
 * Writes: server-browser.png, create-game.png, in-game-d2.png, mobile-portrait.png
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';

const [zipPath, outDir, ORIGIN = 'https://dxx.revirtualis.com'] = process.argv.slice(2);
if (!zipPath || !outDir) { console.error('usage: readme_screenshots.mjs <d2-retail.zip> <outdir> [origin]'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean).find((p) => fs.existsSync(p));

const player = (name, kills, deaths, team) => ({ name, kills, deaths, ...(team ? { team } : {}) });
const SERVERS = [
	{ id: 'r1', name: 'Friday Night Anarchy', game: 'd2', mode: 'Anarchy', mission: 'athena2', mission_title: 'Athena', level: 1, players: 5, max_players: 8, online: true, state: 'playing',
		player_list: [player('Hawk', 12, 4), player('Vortex', 9, 7), player('Mira', 7, 6), player('Kestrel', 5, 9), player('Dex', 2, 9)] },
	{ id: 'r2', name: 'Team Night - Join Up!', game: 'd2', mode: 'Team Anarchy', mission_title: 'Built-in Campaign', level: 2, players: 3, max_players: 8, online: true, state: 'lobby',
		player_list: [player('Sable', 0, 0, 'Blue'), player('Rook', 0, 0, 'Red'), player('Juno', 0, 0, 'Blue')] },
	{ id: 'r3', name: 'Capture the Flag Finals', game: 'd2', mode: 'Capture the Flag', mission_title: 'Built-in Campaign', level: 5, players: 6, max_players: 8, online: true, state: 'postgame',
		player_list: [player('Orbit', 14, 3, 'Red'), player('Lux', 10, 5, 'Blue'), player('Pike', 8, 8, 'Red'), player('Wren', 6, 9, 'Blue'), player('Nova', 4, 7, 'Red'), player('Fen', 3, 11, 'Blue')] },
	{ id: 'r4', name: 'Hoard Practice (private)', game: 'd2', mode: 'Hoard', mission_title: 'Built-in Campaign', level: 3, players: 1, max_players: 4, online: true, state: 'playing', password_required: true,
		player_list: [player('Quill', 3, 1)] },
];

const server = http.createServer(async (req, res) => {
	const url = new URL(req.url, 'http://x');
	if (url.pathname === '/api/servers') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ servers: SERVERS })); return; }
	const m = url.pathname.match(/^\/api\/servers\/([^/]+)$/);
	if (m) { const s = SERVERS.find((x) => x.id === m[1]); res.writeHead(s ? 200 : 404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(s || {})); return; }
	if (url.pathname.startsWith('/api/') && req.method !== 'GET') { res.writeHead(403); res.end(); return; }
	try {
		const up = await fetch(ORIGIN + url.pathname + url.search, { headers: { 'Accept-Encoding': 'gzip, br' } });
		const headers = {};
		for (const k of ['content-type', 'cache-control']) if (up.headers.get(k)) headers[k] = up.headers.get(k);
		res.writeHead(up.status, headers);
		res.end(Buffer.from(await up.arrayBuffer()));
	} catch (e) { res.writeHead(502); res.end(String(e)); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-readme-shots-'));
const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '-no-grab', '--no-first-run', '--disable-background-networking', '--no-proxy-server',
	'--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
	'--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore', windowsHide: true });
async function finish(code) {
	try { if (process.platform === 'win32' && chrome.pid) spawnSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }); chrome.kill(); } catch {}
	server.close(); server.closeAllConnections?.();
	await wait(500);
	try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 }); } catch {}
	process.exit(code);
}
setTimeout(() => { console.error('TIMEOUT'); finish(3); }, 600000).unref();
process.on('unhandledRejection', (e) => { console.error(e); finish(1); });

let port = 0;
for (let i = 0; i < 100 && !port; i++) { await wait(200); try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {} }
const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pending = new Map();
ws.addEventListener('message', (e) => { const m = JSON.parse(e.data);
	// The site asks before leaving a running game; accept so navigation between shots never stalls.
	if (m.method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
	if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result))); ws.send(JSON.stringify({ id: n, method, params })); });
const ev = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };
const until = async (expr, ms, what) => { const t = Date.now() + ms; while (Date.now() < t) { if (await ev(expr)) return; await wait(250); } throw new Error('timed out waiting for ' + what); };
const shot = async (name) => { const { data } = await send('Page.captureScreenshot', { format: 'png', fromSurface: true }); fs.writeFileSync(path.join(outDir, name), Buffer.from(data, 'base64')); console.log('wrote', name); };
const key = async (code, k, vk, holdMs = 60) => {
	await send('Input.dispatchKeyEvent', { type: 'keyDown', code, key: k, windowsVirtualKeyCode: vk, text: k.length === 1 ? k : undefined });
	await wait(holdMs);
	await send('Input.dispatchKeyEvent', { type: 'keyUp', code, key: k, windowsVirtualKeyCode: vk });
	await wait(160);
};
const enterLevel = async () => {
	await wait(800);
	await key('Home', 'Home', 36);
	for (let i = 0; i < 30; ++i) {
		if (await ev('!!(window.Module && Module.dxxGameplayActive)')) break;
		await key('Enter', 'Enter', 13);
		await wait(200);
	}
	await until('!!(window.Module && Module.dxxGameplayActive)', 20000, 'gameplay');
};

await send('Page.enable');
await send('DOM.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: [
	'Element.prototype.requestPointerLock = function () { return Promise.resolve(); };',
	'Document.prototype.exitPointerLock = function () {};',
	'Element.prototype.requestFullscreen = function () { return Promise.resolve(); };',
	'try { navigator.keyboard.lock = function () { return Promise.resolve(); }; } catch (e) {}',
	'try { localStorage.setItem("dxx.callsign", "Hawk"); localStorage.setItem("dxx.joinFullscreen", "0"); } catch (e) {}',
].join('\n') });

// Desktop: server browser, create game, in-game.
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1140, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: base + '/?game=d2' });
await until('!!window.DxxShell && !!document.querySelector("#server-body tr.server")', 30000, 'shell and server list');
const { root } = await send('DOM.getDocument', { depth: -1, pierce: true });
const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#data-file' });
await send('DOM.setFileInputFiles', { nodeId, files: [path.resolve(zipPath)] });
await until('!document.getElementById("btn-create").disabled && !document.getElementById("btn-create").hidden && !(document.getElementById("data-status").textContent || "").trim()', 90000, 'game data');
await ev('DxxShell.closeModals()');
const phoneOnly = process.env.SHOTS === 'phone';
if (!phoneOnly) {
await wait(500);
await ev('document.querySelector("#server-body tr.server[data-server-id=r1]").click()');
await wait(6000);
await shot('server-browser.png');

await ev('document.querySelector("#server-body tr.server[data-server-id=r1]").click()');
await ev('document.getElementById("btn-create").click()');
await until('!document.getElementById("create-modal").hidden', 10000, 'create modal');
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await ev('document.activeElement && document.activeElement.blur(); getSelection().removeAllRanges()');
await wait(7000);
await shot('create-game.png');
await ev('DxxShell.closeModals()');

await ev('document.querySelector("[data-mode=singleplayer]").click()');
await wait(800);
await ev('document.getElementById("launch-windowed").click()');
await until('!!(window.dxxRunning || window.dxxFatal)', 60000, 'engine boot');
await enterLevel();
await key('KeyA', 'a', 65, 900);
await ev('(() => { const h = document.getElementById("capture-hint"); if (h) h.style.display = "none"; document.body.classList.remove("capture-wanted"); })()');
await wait(1500);
await shot('in-game-d2.png');
}

await ev('window.dxxAllowUnload = true');

// Phone portrait (touch mode), same profile so the game data and callsign carry over.
await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844, screenOrientation: { type: 'portraitPrimary', angle: 0 } });
await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
await send('Page.navigate', { url: base + '/singleplayer?game=d2' });
await until('!!window.DxxShell', 30000, 'shell (phone)');
await wait(1500);
console.log('phone page', JSON.stringify(await ev('({ phone: document.body.className, data: (document.getElementById("data-status").textContent || "").trim(), btn: !!document.getElementById("launch-windowed") })')));
await ev('document.getElementById("launch-windowed").click()');
await until('!!(window.dxxRunning || window.dxxFatal)', 60000, 'engine boot (phone)');
console.log('phone engine', JSON.stringify(await ev('({ fatal: window.dxxFatal || null, ctx: window.Module && Module.dxxTouchContext })')));
for (let i = 0; i < 40 && !(await ev('!!(window.Module && Module.dxxGameplayActive)')); ++i) { await key('Enter', 'Enter', 13); await wait(300); if (i % 8 === 7) console.log('phone step', i, JSON.stringify(await ev('({ ctx: Module.dxxTouchContext, fatal: window.dxxFatal || null })'))); }
await until('!!(window.Module && Module.dxxGameplayActive)', 20000, 'gameplay (phone)');
await wait(2500);
await shot('mobile-portrait.png');
await finish(0);
