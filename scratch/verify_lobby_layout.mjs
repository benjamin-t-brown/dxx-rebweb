#!/usr/bin/env node
/**
 * Silent headless check of the Game Lobby window layout (L-13).
 *
 * Serves gateway/web/play on 127.0.0.1 (ephemeral port), opens it in headless Chrome
 * (--headless=new --mute-audio, requestPointerLock / requestFullscreen / keyboard.lock stubbed before any page
 * script runs, WebSocket stubbed so nothing connects), fills the lobby with 40 chat lines and 8 roster entries
 * (worst case: host buttons, invite row and map preview all shown) and, at 1280x800, 1280x600, 1024x500,
 * 800x450 and 390x700, asserts that:
 *   - the document does not scroll and the lobby modal has no scroll of its own;
 *   - #lb-chat-input and the bottom button row lie fully inside the viewport;
 *   - #lb-chat-log and #lb-roster scroll internally;
 *   - the computed font-size of .lb-chat-line and #lb-chat-input is >= 16px.
 *
 * Usage: node scratch/verify_lobby_layout.mjs      (CHROME_PATH overrides the browser)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { serveLobbyShell, TEAM_LOBBY, TEAM_LAYOUT, teamLayoutFailures, captureTeamLobby } from './lobby_team_layout.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAY = path.join(ROOT, 'gateway', 'web', 'play');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const CHROME = [process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].filter(Boolean).find((p) => fs.existsSync(p));
if (!CHROME) { console.error('ERROR: no Chrome/Chromium found (set CHROME_PATH)'); process.exit(2); }

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.wav': 'audio/wav', '.json': 'application/json' };
const server = http.createServer((req, res) => {
	let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	if (p === '/') p = '/index.html';
	const f = path.join(PLAY, path.normalize(p));
	if (!f.startsWith(PLAY) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
	res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
	if (p === '/shell.js') return serveLobbyShell(f, res);
	fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-lobby-layout-'));
const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-gpu', '-no-grab',
	'--disable-background-networking', '--no-proxy-server', '--remote-debugging-address=127.0.0.1',
	'--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore', windowsHide: true });
let failures = 0;
let finished = false;
async function finish(code) {
	if (finished) return;
	finished = true;
	if (process.platform === 'win32' && chrome.pid)
		spawnSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
	try { chrome.kill(); } catch {}
	server.close();
	await wait(500);
	try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
	process.exit(code);
}
setTimeout(() => { console.error('TIMEOUT'); finish(3); }, 120000).unref();
process.on('unhandledRejection', (e) => { console.error(e); finish(1); });
process.on('uncaughtException', (e) => { console.error(e); finish(1); });
process.once('SIGINT', () => finish(130));
process.once('SIGTERM', () => finish(143));

let port = 0;
for (let i = 0; i < 100 && !port; i++) {
	await wait(200);
	try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
}
if (!port) { console.error('ERROR: Chrome did not start'); await finish(2); }
const targets = await (await fetch('http://127.0.0.1:' + port + '/json', {signal: AbortSignal.timeout(2000)})).json();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
	ws.addEventListener('open', resolve, {once: true});
	ws.addEventListener('error', () => reject(new Error('Could not connect to headless Chrome DevTools')), {once: true});
});
let id = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
	const m = JSON.parse(e.data);
	if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
	const n = ++id;
	pending.set(n, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
	ws.send(JSON.stringify({ id: n, method, params }));
});
const evaluate = async (expression) => {
	const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
	if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
	return r.result.value;
};

await send('Page.enable');
await send('Page.addScriptToEvaluateOnNewDocument', { source: [
	'Element.prototype.requestPointerLock = function () {};',
	'Document.prototype.exitPointerLock = function () {};',
	'Element.prototype.requestFullscreen = function () { return Promise.resolve(); };',
	'try { navigator.keyboard.lock = function () { return Promise.resolve(); }; } catch (e) {}',
	'window.WebSocket = function () { return { send() {}, close() {}, addEventListener() {} }; };',
].join('\n') });

const FILL = `(() => {
	const $ = (i) => document.getElementById(i);
	for (const m of document.querySelectorAll('.modal')) m.hidden = true;
	$('lb-roster').hidden = false;
	$('lb-teams').hidden = true;
	for (const i of ['lb-start', 'lb-cancel', 'lb-edit', 'lb-rejoin', 'lb-invite-row', 'lb-edit-sep']) $(i).hidden = false;
	$('lb-name').textContent = 'Layout Test Room';
	$('lb-invite').textContent = 'https://play.example.test/?lobby=layout-test';
	$('lb-game').textContent = 'Descent 2'; $('lb-mode').textContent = 'Anarchy'; $('lb-rules').textContent = '8 players, 20 kills, no time limit';
	$('lb-map').textContent = 'Built-in Campaign - Level 1'; $('lb-wait').textContent = 'Waiting for host to start...';
	$('lb-count').textContent = '(8)';
	const roster = $('lb-roster'); roster.textContent = '';
	for (let i = 1; i <= 8; i++) { const li = document.createElement('li'); li.textContent = 'Pilot' + i + (i === 1 ? ' (host)' : ''); roster.appendChild(li); }
	const log = $('lb-chat-log'); log.textContent = '';
	for (let i = 1; i <= 40; i++) {
		const item = document.createElement('div');
		item.className = i % 7 === 0 ? 'lb-chat-line lb-chat-system' : 'lb-chat-line';
		const t = document.createElement('time'); t.className = 'lb-chat-time'; t.textContent = '12:' + String(i).padStart(2, '0');
		const b = document.createElement('span'); b.className = 'lb-chat-badge'; b.textContent = '[Game]';
		const s = document.createElement('span'); s.textContent = 'Pilot' + (i % 8 + 1) + ': line number ' + i + ' of the layout test chat';
		item.append(t, b, s); log.appendChild(item);
	}
	$('lb-chat-input').value = '';
	$('lobby-modal').hidden = false;
	return true;
})()`;

const MEASURE = `(() => {
	const $ = (i) => document.getElementById(i);
	const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right }; };
	const cs = (el) => parseFloat(getComputedStyle(el).fontSize);
	const modal = $('lobby-modal'), box = modal.querySelector('.lb-box'), log = $('lb-chat-log'), roster = $('lb-roster');
	const de = document.documentElement;
	return {
		vw: innerWidth, vh: innerHeight,
		docScrollH: Math.max(de.scrollHeight, document.body.scrollHeight), docScrollW: de.scrollWidth,
		modalScroll: modal.scrollHeight - modal.clientHeight, boxScroll: box.scrollHeight - box.clientHeight,
		input: rect($('lb-chat-input')), actions: rect(box.querySelector('.lb-actions')), box: rect(box),
		logScrolls: log.scrollHeight > log.clientHeight, rosterScrolls: roster.scrollHeight > roster.clientHeight,
		logH: log.clientHeight, rosterH: roster.clientHeight,
		lineFont: cs(log.querySelector('.lb-chat-line')), inputFont: cs($('lb-chat-input')),
		timeFont: cs(log.querySelector('.lb-chat-time')), badgeFont: cs(log.querySelector('.lb-chat-badge')),
	};
})()`;

await send('Page.navigate', { url: base });
await wait(1500);
const VIEWPORTS = [[1280, 800], [1280, 600], [1024, 500], [800, 450], [390, 700]];
for (const [w, h] of VIEWPORTS) {
	await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
	await evaluate(FILL);
	await wait(300);
	const m = await evaluate(MEASURE);
	const checks = [
		['document does not scroll', m.docScrollH <= m.vh && m.docScrollW <= m.vw],
		['modal and box have no scroll of their own', m.modalScroll <= 0 && m.boxScroll <= 0],
		['chat input inside viewport', m.input.top >= 0 && m.input.bottom <= m.vh && m.input.left >= 0 && m.input.right <= m.vw && m.input.bottom > m.input.top],
		['button row inside viewport', m.actions.bottom <= m.vh && m.actions.top >= 0],
		['chat log scrolls internally', m.logScrolls && m.logH > 0],
		['roster scrolls internally', m.rosterScrolls && m.rosterH > 0],
		['chat line/time/badge/input font >= 16px', m.lineFont >= 16 && m.timeFont >= 16 && m.badgeFont >= 16 && m.inputFont >= 16],
	];
	console.log(`${w}x${h}: docScrollH=${m.docScrollH} modalScroll=${m.modalScroll} boxScroll=${m.boxScroll} ` +
		`input.bottom=${m.input.bottom.toFixed(0)} actions.bottom=${m.actions.bottom.toFixed(0)} logH=${m.logH} rosterH=${m.rosterH} ` +
		`font(line=${m.lineFont}, input=${m.inputFont})`);
	for (const [name, ok] of checks) {
		console.log(`  ${ok ? 'PASS' : 'FAIL'} ${name}`);
		if (!ok) failures++;
	}
}
for (const [w, h] of VIEWPORTS) {
	await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
	await evaluate(TEAM_LOBBY);
	const team = await evaluate(TEAM_LAYOUT);
	const tm = await evaluate(MEASURE);
	const teamFailures = teamLayoutFailures(team);
	if (tm.docScrollH > h || tm.docScrollW > w || tm.modalScroll > 0 || tm.boxScroll > 0 ||
		tm.input.bottom > h || tm.actions.bottom > h || !tm.logScrolls)
		teamFailures.push('team lobby does not fit the viewport or chat does not scroll internally');
	for (const failure of teamFailures) console.log(`FAIL ${w}x${h} team lobby: ${failure}`);
	failures += teamFailures.length;
	if (!teamFailures.length) console.log(`PASS ${w}x${h} team lobby`);
	if (w === 1280 && h === 800) await captureTeamLobby(send, 'desktop');
}
console.log(failures ? `FAILED: ${failures} check(s)` : 'OK: lobby layout holds at all viewports');
await finish(failures ? 1 : 0);
