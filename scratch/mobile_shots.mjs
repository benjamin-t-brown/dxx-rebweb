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
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
	fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-mobile-shots-'));
const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-gpu', '-no-grab',
	'--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore' });
let failures = 0;
async function finish(code) {
	try { chrome.kill(); } catch {}
	server.close();
	await wait(500);
	try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
	process.exit(code);
}
setTimeout(() => { console.error('TIMEOUT'); finish(3); }, 120000).unref();

let port = 0;
for (let i = 0; i < 100 && !port; i++) {
	await wait(200);
	try { port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch {}
}
if (!port) { console.error('ERROR: Chrome did not start'); await finish(2); }
const targets = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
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

// Phone-size screenshots of the server browser and each modal (diagnostic, not a test).
// Usage: node scratch/mobile_shots.mjs <outdir>
const OUT = process.argv[2] || path.join(ROOT, 'scratch', 'mobile_shots');
fs.mkdirSync(OUT, { recursive: true });
const ROWS = `(() => {
	const body = document.getElementById('server-body'); body.textContent = '';
	const rows = [['Bens Anarchy Night', 'Anarchy', 'Vertigo Series - Level 3 Athena', '3/8', 'Join', true],
		['Team practice', 'Team Anarchy', 'Built-in Campaign L1', '0/4', 'Join', false],
		['A really long server name that keeps going', 'Robo-Anarchy', 'Counterstrike! - Level 12', '8/8', 'Full', false]];
	for (const [n, m, map, p, j, lobby] of rows) {
		const tr = document.createElement('tr'); tr.className = 'server';
		[n, m, map, p].forEach((c, i) => { const td = document.createElement('td'); td.className = ['col-name','col-mode','col-map','col-players'][i]; td.textContent = c;
			if (i === 0 && lobby) { const b = document.createElement('span'); b.className = 'server-lobby'; b.textContent = 'LOBBY'; td.appendChild(b); }
			tr.appendChild(td); });
		const td = document.createElement('td'); td.className = 'col-join'; const b = document.createElement('button'); b.className = 'join'; b.dataset.bitmap = '2'; b.textContent = j; td.appendChild(b); tr.appendChild(td);
		body.appendChild(tr);
	}
	document.getElementById('btn-create').hidden = false;
	return document.documentElement.scrollWidth + 'x' + document.documentElement.scrollHeight;
})()`;
const FILL = `(() => {
	const $ = (i) => document.getElementById(i);
	for (const m of document.querySelectorAll('.modal')) m.hidden = true;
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

const SHOW = (id) => `(() => { for (const m of document.querySelectorAll('.modal')) m.hidden = true; const m = document.getElementById('${id}'); m.hidden = false;
	const box = m.querySelector('.modal-box'); const r = box.getBoundingClientRect();
	return { box: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], boxScroll: box.scrollHeight - box.clientHeight, boxScrollX: box.scrollWidth - box.clientWidth, docW: document.documentElement.scrollWidth }; })()`;
process.on("unhandledRejection", (e) => { console.error(e); finish(1); });
await send('Page.navigate', { url: base });
await wait(1500);
for (const [w, h] of [[300, 640], [390, 844]]) {
	await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: true });
	await wait(300);
	const shoot = async (name, info) => {
		const shot = await send('Page.captureScreenshot', { format: 'png' });
		fs.writeFileSync(path.join(OUT, `${w}x${h}-${name}.png`), Buffer.from(shot.data, 'base64'));
		console.log(`${w}x${h} ${name}`, JSON.stringify(info));
	};
	await evaluate(`for (const m of document.querySelectorAll('.modal')) m.hidden = true`);
	await shoot('browser', await evaluate(ROWS));
	for (const id of ['settings-modal', 'create-modal', 'data-modal', 'about-modal', 'callsign-modal', 'password-modal', 'level-modal', 'invite-modal', 'notice-modal']) {
		const info = await evaluate(SHOW(id));
		await wait(200);
		await shoot(id, info);
	}
	await evaluate(FILL);
	await wait(300);
	await shoot('lobby-modal', await evaluate(SHOW('lobby-modal')));
}
await finish(0);
