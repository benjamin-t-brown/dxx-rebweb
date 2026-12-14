#!/usr/bin/env node
/**
 * Silent headless check of the mobile server browser layout (L-35).
 *
 * Serves gateway/web/play on 127.0.0.1 (ephemeral port) plus a fake /api/servers listing, opens it in headless
 * Chrome (--headless=new --mute-audio -no-grab; pointer lock / fullscreen / keyboard.lock / WebSocket / EventSource
 * stubbed before any page script runs), so the rows come through the real renderServers path.  At 320x568, 360x640,
 * 390x844, 844x390, 1024x700 and 1280x800 it asserts that:
 *   - #launch does not scroll sideways;
 *   - the first server row is above the fold (portrait: top < 60% of the height; 844x390: fully visible);
 *   - no .col-mode text wraps inside a word;
 *   - phone sizes: every visible Join button is >= 36px tall; tapping a row opens its roster drawer;
 *   - desktop sizes: thead visible and rows are still table rows.
 *
 * L-36 adds a modal phase (MODAL_SIZES x MODALS, after the server browser checks): no sideways overflow in any modal box
 * (box.scrollWidth <= clientWidth, every descendant's right edge <= the box's + 1px, ignoring .set-scroll), the box lies
 * inside the viewport, each modal's primary action is fully on screen, phone close buttons are >= 36x36 with inputs
 * >= 16px font and >= 36px tall, the lobby keeps its roster / chat / two-row action bar, and desktop 1280x800 boxes keep
 * the sizes recorded in DESKTOP_BOXES (within 2px).  RECORD_DESKTOP=1 prints the current desktop sizes instead.
 *
 * M-07 checks the Singleplayer launcher for both games, including button text, tap targets and landscape visibility.
 *
 * Add new checks to CHECKS below; each gets {size, evaluate, send} and returns failure strings.
 *
 * Usage: node scratch/verify_mobile_layout.mjs      (CHROME_PATH overrides the browser)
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

const SERVERS = [
	{ id: 'a1', name: 'Bens Anarchy Night With A Very Long Name', game: 'd2', mode: 'Anarchy', mission_title: 'Vertigo Series - Level 3 Athena', level: 3, players: 3, max_players: 8, online: true, state: 'lobby', player_list: [{ name: 'Ben', kills: 1, deaths: 2 }] },
	{ id: 'a2', name: 'Team practice', game: 'd2', mode: 'team_anarchy', mission_title: 'Built-in Campaign', level: 1, players: 3, max_players: 8, online: true, team_counts: {blue: 2, red: 1}, player_list: [] },
	{ id: 'a3', name: 'A really long server name that keeps going and going', game: 'd2', mode: 'Robo-Anarchy', mission_title: 'Counterstrike! - Level 12', level: 12, players: 8, max_players: 8, online: true, password_required: true, player_list: [] },
];

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.wav': 'audio/wav', '.json': 'application/json' };
const server = http.createServer((req, res) => {
	let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	if (p === '/api/servers') {
		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify({ servers: SERVERS }));
		return;
	}
	if (p === '/' || p === '/singleplayer') p = '/index.html';
	const f = path.join(PLAY, path.normalize(p));
	if (!f.startsWith(PLAY) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
	res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' });
	if (p === '/shell.js') return serveLobbyShell(f, res);
	fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port + '/';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-mobile-layout-'));
const chrome = spawn(CHROME, ['--headless=new', '--mute-audio', '--no-first-run', '--disable-gpu', '-no-grab',
	'--disable-background-networking', '--no-proxy-server', '--remote-debugging-address=127.0.0.1',
	'--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { stdio: 'ignore', windowsHide: true });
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

try {
	let target, lastError;
	for (let i = 0; i < 100 && !target; i++) {
		await wait(200);
		try {
			const port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
			if (!port) continue;
			const response = await fetch('http://127.0.0.1:' + port + '/json', { signal: AbortSignal.timeout(1000) });
			target = (await response.json()).find((t) => t.type === 'page');
		} catch (e) {
			lastError = e;
		}
	}
	if (!target) throw new Error('Could not reach headless Chrome DevTools', { cause: lastError });
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => {
		ws.addEventListener('open', resolve, { once: true });
		ws.addEventListener('error', () => reject(new Error('Could not connect to headless Chrome DevTools')), { once: true });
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
		'window.EventSource = undefined;',
		'try { localStorage.setItem("dxx.callsign", "Tester"); } catch (e) {}',
	].join('\n') });

	await send('Page.navigate', { url: base + '?mode=multiplayer' });
	await wait(1500);
	// Make sure the multiplayer / Descent 2 view is showing.
	await evaluate(`(() => { const t = document.querySelector('.mode-tab[data-mode="multiplayer"]'); if (t) t.click();
		const g = document.querySelector('.game-tab[data-game="d2"]'); if (g) g.click(); })()`);

	// Per-size checks.  Each returns an array of failure strings.
	const CHECKS = [
		{ name: 'rows rendered', run: async ({ evaluate }) => {
			for (let i = 0; i < 30; i++) {
				if (await evaluate(`document.querySelectorAll('#server-body tr.server').length`) >= 3) return [];
				await wait(200);
			}
			return ['server rows never rendered via renderServers'];
		} },
		{ name: 'no horizontal scroll', run: async ({ evaluate }) => {
			const r = await evaluate(`({ s: document.getElementById('launch').scrollWidth, c: document.getElementById('launch').clientWidth, d: document.documentElement.scrollWidth, w: innerWidth })`);
			return r.s > r.c || r.d > r.w ? ['#launch scrollWidth ' + r.s + ' > clientWidth ' + r.c + ' (doc ' + r.d + ')'] : [];
		} },
	{ name: 'team split in players cell', run: async ({evaluate}) => {
		const split = await evaluate(`(() => {
			const cell = document.querySelector('[data-server-id="a2"] .col-players');
			return [cell.textContent.trim(), cell.scrollWidth <= cell.clientWidth,
				getComputedStyle(cell.querySelector('.team-blue')).color, getComputedStyle(cell.querySelector('.team-red')).color];
		})()`);
		return split.join('/') === '3/8 (2B · 1R)/true/rgb(74, 163, 255)/rgb(255, 90, 90)' ? [] : ['incorrect team split: ' + split.join(', ')];
	} },
		{ name: 'first row above the fold', run: async ({ evaluate, size }) => {
			const r = await evaluate(`(() => { const b = document.querySelector('#server-body tr.server').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: innerHeight }; })()`);
			if (size.w === 844 && size.h === 390) return r.bottom <= r.h ? [] : ['first row bottom ' + r.bottom + ' > ' + r.h];
			if (size.w <= 640) return r.top < r.h * 0.6 ? [] : ['first row top ' + r.top + ' >= 60% of ' + r.h];
			return r.top < r.h ? [] : ['first row top ' + r.top + ' outside viewport'];
		} },
		{ name: 'no mid-word wrap in Mode cells', run: async ({ evaluate }) => {
			const bad = await evaluate(`(() => { const out = [];
				for (const td of document.querySelectorAll('#server-body td.col-mode')) {
					const w = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
					for (let n; (n = w.nextNode());) {
						const re = /[^\\s-]+/g; let m;
						while ((m = re.exec(n.data))) {
							const r = document.createRange(); r.setStart(n, m.index); r.setEnd(n, m.index + m[0].length);
							const rects = Array.from(r.getClientRects());
							if (rects.length > 1 && Math.max(...rects.map((x) => x.top)) - Math.min(...rects.map((x) => x.top)) > 3) out.push(m[0]);
						}
					}
				} return out; })()`);
			return bad.map((w) => 'Mode word broken across lines: ' + w);
		} },
		{ name: 'phone: Join buttons >= 36px, drawer opens', run: async ({ evaluate, size }) => {
			if (size.w > 640) return [];
			const fails = [];
			const hs = await evaluate(`Array.from(document.querySelectorAll('#server-body button.join')).filter((b) => b.offsetParent).map((b) => b.getBoundingClientRect().height)`);
			hs.forEach((h) => { if (h < 36) fails.push('Join button only ' + h + 'px tall'); });
			const grid = await evaluate(`getComputedStyle(document.querySelector('#server-body tr.server')).display`);
			if (grid !== 'grid') fails.push('server row display is ' + grid + ', expected grid');
			if (await evaluate(`getComputedStyle(document.querySelector('#server-table thead')).display`) !== 'none') fails.push('thead should be hidden on phones');
			await evaluate(`document.querySelector('#server-body tr.server td.col-name').click()`);
			await wait(300);
			const open = await evaluate(`(() => { const r = document.querySelector('#server-body tr.roster'); if (!r) return null; const b = r.getBoundingClientRect(), t = document.getElementById('server-table').getBoundingClientRect(); return { w: b.width, tw: t.width }; })()`);
			if (!open) fails.push('tapping a row did not open the roster drawer');
			else if (open.w < open.tw - 2) fails.push('roster drawer ' + open.w + 'px narrower than table ' + open.tw);
			await evaluate(`document.querySelector('#server-body tr.server td.col-name').click()`);
			await wait(200);
			return fails;
		} },
		{ name: 'L-41 phone type scale rows and labels', run: async ({ evaluate, size }) => {
			if (![300, 320, 360, 390].includes(size.w) || size.h < size.w) return [];
			const r = await evaluate(`(() => {
				const cr = document.getElementById('btn-create'); if (cr) cr.hidden = false;
				const top = (s) => { const e = document.querySelector(s); return e && e.offsetParent ? e.getBoundingClientRect().top : null; };
				const wraps = Array.from(document.querySelectorAll('#launch button[data-bitmap]')).filter((b) => b.offsetParent && b.closest('#launch') && !b.closest('.modal'))
					.map((b) => { const cs = getComputedStyle(b); const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
						const rg = document.createRange(); rg.selectNodeContents(b); return { id: b.id || b.textContent.trim(), h: rg.getBoundingClientRect().height, lh }; });
				return { w: ['btn-settings','data-open','btn-create'].map((i) => document.getElementById(i).getBoundingClientRect().width), s: top('#btn-settings'), g: top('#data-open'), c: top('#btn-create'), t1: top('.game-tab[data-game="d1"]'), t2: top('.game-tab[data-game="d2"]'), wraps };
			})()`);
			const f = [];
			if (r.s === null || r.g === null || r.c === null) f.push('Settings/Game Data/Create Game button not found (' + JSON.stringify(r) + ')');
			else if (Math.max(r.s, r.g, r.c) - Math.min(r.s, r.g, r.c) > 2) f.push('Settings/Game Data/Create Game not on one row: tops ' + [r.s, r.g, r.c].join(',') + ' widths ' + r.w.map((x) => x.toFixed(0)).join(','));
			if (Math.abs(r.t1 - r.t2) > 2) f.push('game tabs not on one row');
			for (const b of r.wraps) if (b.h > b.lh * 1.5) f.push('button label wraps: ' + b.id + ' (' + b.h.toFixed(0) + 'px)');
			return f;
		} },
		{ name: 'L-41 footer note', run: async ({ evaluate, size }) => {
			if (![300, 360].includes(size.w) || size.h < size.w) return [];
			const r = await evaluate(`(() => { const e = document.getElementById('footer-note'), cs = getComputedStyle(e); const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.2;
				return { fs: parseFloat(cs.fontSize), lines: (e.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)) / lh }; })()`);
			const f = [];
			if (r.lines > 3.2) f.push('footer note ' + r.lines.toFixed(1) + ' lines');
			if (r.fs > 13) f.push('footer note font ' + r.fs + 'px');
			return f;
		} },
		{ name: 'L-41 record font sizes', run: async ({ evaluate, size }) => {
			if (![[300, 640], [430, 932], [1280, 800]].some(([w, h]) => w === size.w && h === size.h)) return [];
			const r = await evaluate(`(() => { const o = {}; for (const [k, s] of [['tab', '.game-tab'], ['settings', '#btn-settings'], ['footer', '#footer-note']]) { const e = document.querySelector(s); o[k] = e ? parseFloat(getComputedStyle(e).fontSize) : null; } return o; })()`);
			FONT_SIZES[size.w] = r;
			return [];
		} },
		{ name: 'L-41 inputs stay 16px', run: async ({ evaluate, size }) => {
			if (size.w > 640 || size.h < size.w) return [];
			const bad = await evaluate(`Array.from(document.querySelectorAll('#launch input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=color]):not([type=hidden]), #launch select')).filter((e) => e.offsetParent && parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => e.id)`);
			return bad.map((i) => 'input #' + i + ' font < 16px');
		} },
		{ name: 'desktop: table unchanged', run: async ({ evaluate, size }) => {
			if (size.w < 1024) return [];
			const r = await evaluate(`({ th: getComputedStyle(document.querySelector('#server-table thead')).display, tr: getComputedStyle(document.querySelector('#server-body tr.server')).display, title: getComputedStyle(document.getElementById('title-bar')).display })`);
			const f = [];
			if (r.th === 'none') f.push('thead hidden on desktop');
			if (r.tr !== 'table-row') f.push('row display is ' + r.tr);
			if (r.title === 'none') f.push('title bar hidden on desktop');
			return f;
		} },
	];

	const SIZES = [[300, 640, true], [320, 568, true], [360, 640, true], [390, 844, true], [430, 932, true], [844, 390, true], [1024, 700, false], [1280, 800, false]];
	let failures = 0;
	const FONT_SIZES = {};
	for (const [w, h, mobile] of SIZES) {
		await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
		await wait(400);
		const size = { w, h };
		for (const check of CHECKS) {
			const fails = await check.run({ size, evaluate, send });
			for (const f of fails) { failures++; console.log(`FAIL ${w}x${h} ${check.name}: ${f}`); }
			if (!fails.length) console.log(`ok   ${w}x${h} ${check.name}`);
		}
	}
	for (const k of ['tab', 'settings', 'footer']) {
		const a = FONT_SIZES[300]?.[k], b = FONT_SIZES[430]?.[k], d = FONT_SIZES[1280]?.[k];
		if (a == null || b == null || d == null) { failures++; console.log(`FAIL L-41 fluid scaling ${k}: missing sizes ${a},${b},${d}`); }
		else if (!(a < b) || b > d || a > d) { failures++; console.log(`FAIL L-41 fluid scaling ${k}: 300=${a} 430=${b} desktop=${d}`); }
		else console.log(`ok   L-41 fluid scaling ${k}: 300=${a} 430=${b} desktop=${d}`);
	}
	// ---- L-36: modals ----
	const MODAL_SIZES = [[300, 640, true], [320, 568, true], [360, 640, true], [390, 844, true], [430, 932, true], [844, 390, true], [1280, 800, false]];
	const LOBBY_FILL = `(() => {
		const $ = (i) => document.getElementById(i);
		for (const i of ['lb-start', 'lb-cancel', 'lb-edit', 'lb-rejoin', 'lb-invite-row', 'lb-edit-sep']) $(i).hidden = false;
		$('lb-name').textContent = 'Layout Test Room';
		$('lb-invite').textContent = 'https://play.example.test/?lobby=layout-test';
		$('lb-game').textContent = 'Descent 2'; $('lb-mode').textContent = 'Anarchy'; $('lb-rules').textContent = '8 players, 20 kills, no time limit';
		$('lb-map').textContent = 'Vertigo Series - Level 3 Athena'; $('lb-wait').textContent = 'Waiting for host to start...';
		$('lb-count').textContent = '(8)';
		$('lb-roster').hidden = false;
		$('lb-teams').hidden = true;
		const roster = $('lb-roster'); roster.textContent = '';
		for (let i = 1; i <= 8; i++) { const li = document.createElement('li'); li.textContent = 'Pilot' + i + (i === 1 ? ' (host)' : ''); roster.appendChild(li); }
		const log = $('lb-chat-log'); log.textContent = '';
		for (let i = 1; i <= 40; i++) {
			const item = document.createElement('div'); item.className = 'lb-chat-line';
			item.textContent = '12:' + String(i).padStart(2, '0') + ' Pilot' + (i % 8 + 1) + ': line number ' + i + ' of the layout test chat';
			log.appendChild(item);
		}
		$('lb-chat-input').value = '';
	})()`;
	const LEVEL_FILL = `(() => {
		const $ = (i) => document.getElementById(i);
		const box = $('lv-powerups-inner'); box.textContent = '';
		const t = document.createElement('h3'); t.className = 'lv-powerups-title'; t.textContent = 'Powerups'; box.appendChild(t);
		const ul = document.createElement('ul'); ul.className = 'lv-powerups-list';
		['Laser Cannon', 'Vulcan Cannon', 'Spreadfire Cannon', 'Quad Lasers', 'Concussion Missile', 'Homing Missile', 'Proximity Bomb', 'Energy Boost', 'Shield Orb', 'Cloaking Device', 'Invulnerability', 'Full Map'].forEach((n, i) => {
			const li = document.createElement('li'); li.className = 'map-preview-legend-item lv-powerup-row'; li.dataset.key = 'primary';
			const a = document.createElement('span'); a.textContent = n; const b = document.createElement('span'); b.textContent = String(i + 2);
			li.append(a, b); ul.appendChild(li);
		});
		box.appendChild(ul);
		const tot = document.createElement('p'); tot.className = 'lv-powerups-total'; tot.textContent = 'Total 90'; box.appendChild(tot);
		$('lv-map-status').textContent = 'Vertigo Series - Level 3 Athena';
		const lg = $('lv-map-legend'); lg.hidden = false; lg.textContent = '';
		['Primary weapons', 'Secondary weapons', 'Defensive', 'Special', 'Keys', 'Players', 'Reactor', 'Energy', 'Exit'].forEach((n) => {
			const li = document.createElement('li'); li.className = 'map-preview-legend-item'; li.textContent = n; lg.appendChild(li);
		});
	})()`;
	const NOTICE_FILL = `(() => { document.getElementById('notice-text').textContent = 'The host cancelled this lobby, so you have been returned to the server browser. You can join another game or create your own.'; })()`;
	const CREATE_FILL = `(() => { document.getElementById('cg-error').textContent = 'Enter a server name of 2 to 32 characters.';
		for (const i of ['cg-lobby-row', 'cg-login-row', 'cg-level-row']) { const e = document.getElementById(i); if (e) e.hidden = false; } })()`;
	const INVITE_FILL = `(() => { document.getElementById('iv-lobby').textContent = 'Lobby: Layout Test Room (Descent 2 Anarchy)';
		document.getElementById('iv-data-status').textContent = 'Game data needed: load your retail Descent 2 files.';
		for (const i of ['iv-callsign-section', 'iv-data-section', 'iv-data-load']) document.getElementById(i).hidden = false; })()`;
	const DATA_FILL = `(() => { document.getElementById('data-missing').hidden = false; document.getElementById('data-intro').textContent = 'No game data stored for Descent 2.'; document.getElementById('data-clear-open').hidden = false; })()`;
	const MODALS = [
		{ id: 'create-modal', fill: CREATE_FILL, actions: ['cg-submit', 'cg-cancel'], pinned: true },
		{ id: 'invite-modal', fill: INVITE_FILL, actions: ['iv-join', 'iv-cancel'], pinned: true },
		{ id: 'password-modal', actions: ['pw-submit'], pinned: true },
		{ id: 'callsign-modal', actions: ['cs-ok'], pinned: true },
		{ id: 'notice-modal', fill: NOTICE_FILL, actions: ['notice-ok'], pinned: true },
		{ id: 'level-modal', fill: LEVEL_FILL, actions: ['lv-ok'], pinned: true },
		{ id: 'data-modal', fill: DATA_FILL, actions: ['data-ok'], pinned: false },
		{ id: 'about-modal', actions: ['about-ok'], pinned: false },
		{ id: 'lobby-modal', fill: LOBBY_FILL, actions: ['lb-chat-input'], pinned: true },
		...['graphics', 'audio', 'controls', 'hud', 'network', 'pilot'].map((t) => ({ id: 'settings-modal', name: 'settings-' + t, actions: [], pinned: true,
			fill: `(() => { document.getElementById('set-rescustom-row').hidden = false; document.querySelector('.set-tab[data-tab="${t}"]').click(); })()` })),
	];
	// Box sizes at 1280x800 recorded before the L-36 CSS (the desktop must look exactly as it did).
	const DESKTOP_BOXES = {
		'create-modal': [1248, 736], 'invite-modal': [560, 645], 'password-modal': [420, 326], 'callsign-modal': [420, 329],
		'notice-modal': [520, 267], 'level-modal': [1100, 741], 'data-modal': [560, 726], 'about-modal': [520, 358],
		'lobby-modal': [1248, 768], 'settings-graphics': [1240, 620], 'settings-audio': [1240, 620], 'settings-controls': [1240, 620],
		'settings-hud': [1240, 620], 'settings-network': [1240, 620], 'settings-pilot': [1240, 620],
	};
	const MEASURE_MODAL = (m) => `(() => {
		const modal = document.getElementById('${m.id}'), box = modal.querySelector('.modal-box');
		const br = box.getBoundingClientRect(), vw = innerWidth, vh = innerHeight;
		const R = (e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
		const out = { box: R(box), vw, vh, boxSW: box.scrollWidth - box.clientWidth, over: [], actions: [], actionsScrolled: [] };
		for (const e of box.querySelectorAll('*')) {
			if (e.closest('.set-scroll')) continue;
			const r = e.getBoundingClientRect();
			if (!r.width && !r.height) continue;
			if (r.right > br.right + 1) out.over.push((e.id || e.className || e.tagName) + ' right ' + r.right.toFixed(1) + ' > ' + br.right.toFixed(1));
		}
		const inView = (r) => r.l >= -0.5 && r.r <= vw + 0.5 && r.t >= -0.5 && r.b <= vh + 0.5 && r.l >= br.left - 0.5 && r.r <= br.right + 0.5 && r.t >= br.top - 0.5 && r.b <= br.bottom + 0.5;
		const ids = ${JSON.stringify(m.actions)}.slice();
		if ('${m.id}' === 'lobby-modal') for (const e of box.querySelectorAll('.lb-actions button')) if (!e.hidden && e.offsetParent) ids.push(e.id);
		for (const i of ids) { const e = document.getElementById(i); const r = R(e); out.actions.push({ id: i, ok: inView(r), h: r.h, w: r.w }); }
		for (const i of ids) { const e = document.getElementById(i); e.scrollIntoView({ block: 'nearest' }); const r = R(e); out.actionsScrolled.push({ id: i, ok: inView(r) }); }
		box.scrollTop = 0;
		const cl = box.querySelector('.modal-close');
		out.close = cl && cl.offsetParent ? R(cl) : null;
		out.fields = [];
		for (const e of box.querySelectorAll('input, select')) {
			if (!e.offsetParent || /^(checkbox|radio|range|file|color|hidden)$/.test(e.type)) continue;
			const r = e.getBoundingClientRect();
			out.fields.push({ id: e.id, h: r.height, font: parseFloat(getComputedStyle(e).fontSize) });
		}
		return out;
	})()`;
	const MEASURE_LOBBY = `(() => {
		const box = document.querySelector('#lobby-modal .modal-box'), br = box.getBoundingClientRect();
		const btns = Array.from(box.querySelectorAll('.lb-actions button')).filter((b) => !b.hidden && b.offsetParent);
		const tops = new Set(btns.map((b) => Math.round(b.getBoundingClientRect().top / 4)));
		const li = document.querySelector('#lb-roster li').getBoundingClientRect(); // 0x0 while the roster is collapsed
		return { rows: tops.size, chatH: document.querySelector('.lb-chat').getBoundingClientRect().height, boxH: br.height,
			rosterH: document.getElementById('lb-roster').clientHeight, liH: li.height + 4, rosterShown: !!document.getElementById('lb-roster').offsetParent, countShown: !!document.getElementById('lb-count').offsetParent && document.getElementById('lb-count').textContent.trim() !== '',
			rects: btns.map((b) => { const r = b.getBoundingClientRect(); return { id: b.id, l: r.left, r: r.right, t: r.top }; }),
			chatFont: parseFloat(getComputedStyle(document.querySelector('.lb-chat-line')).fontSize), inputFont: parseFloat(getComputedStyle(document.getElementById('lb-chat-input')).fontSize) };
	})()`;
	const MEASURE_LEVEL = `(() => {
		const c = document.getElementById('lv-map-canvas').getBoundingClientRect(), box = document.querySelector('#level-modal .modal-box'), br = box.getBoundingClientRect();
		const cs = getComputedStyle(box);
		const p = document.getElementById('lv-powerups').getBoundingClientRect();
		return { cw: c.width, ch: c.height, contentW: br.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth), pTop: p.top, cBottom: c.bottom };
	})()`;
	const recorded = {};
	const record = process.env.RECORD_DESKTOP === '1';
	for (const [w, h, mobile] of MODAL_SIZES) {
		await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
		await wait(400);
		const phone = w <= 640 || h <= 500;
		const portrait = w <= 640 && h > w;
		for (const m of MODALS) {
			const name = m.name || m.id;
			await evaluate(`for (const e of document.querySelectorAll('.modal')) e.hidden = true`);
			if (m.id === 'lobby-modal') await evaluate(LOBBY_FILL);
			await evaluate(`document.getElementById('${m.id}').hidden = false`);
			if (m.fill) await evaluate(m.fill);
			await wait(150);
			const r = await evaluate(MEASURE_MODAL(m));
			const fails = [];
			if (r.box.l < -0.5 || r.box.r > r.vw + 0.5 || r.box.t < -0.5 || r.box.b > r.vh + 0.5) fails.push(`box [${r.box.l.toFixed(0)},${r.box.t.toFixed(0)},${r.box.r.toFixed(0)},${r.box.b.toFixed(0)}] outside ${r.vw}x${r.vh}`);
			if (r.boxSW > 0) fails.push('box scrollWidth exceeds clientWidth by ' + r.boxSW);
			for (const o of r.over.slice(0, 4)) fails.push('overflow: ' + o);
			const sc = new Map(r.actionsScrolled.map((a) => [a.id, a.ok]));
			for (const a of r.actions) {
				if (m.pinned && !a.ok) fails.push('action #' + a.id + ' not fully on screen without scrolling');
				if (!sc.get(a.id)) fails.push('action #' + a.id + ' unreachable even when scrolled');
				if (phone && a.h < 36 && a.id !== 'lb-chat-input') fails.push('action #' + a.id + ' only ' + a.h.toFixed(0) + 'px tall');
			}
			if (phone) {
				if (r.close && (r.close.w < 36 || r.close.h < 36)) fails.push('close button ' + r.close.w.toFixed(0) + 'x' + r.close.h.toFixed(0));
				for (const f of r.fields) {
					if (f.h < 36) fails.push('field #' + f.id + ' only ' + f.h.toFixed(0) + 'px tall');
					if (f.font < 16) fails.push('field #' + f.id + ' font ' + f.font + 'px');
				}
			}
			if (m.id === 'lobby-modal') {
				const lb = await evaluate(MEASURE_LOBBY);
				if (lb.chatFont < 16 || lb.inputFont < 16) fails.push('lobby chat font < 16px');
				if (portrait) {
					// 40% of the box on phones >= 600px tall; the 568px-tall 320x568 (iPhone SE class) only has room for 25%.
					const minChat = h >= 600 ? 0.4 : 0.25;
					if (lb.chatH < lb.boxH * minChat) fails.push('chat ' + lb.chatH.toFixed(0) + 'px < ' + minChat * 100 + '% of box ' + lb.boxH.toFixed(0));
					if (!lb.rosterShown) { if (!lb.countShown) fails.push('collapsed roster hides its count'); }
					else if (lb.rosterH < 3 * 31 - 4) fails.push('roster shows only ' + lb.rosterH + 'px (<3 lines)');
					if (lb.rows > 2) fails.push('lobby actions use ' + lb.rows + ' rows');
					const leave = lb.rects.find((x) => x.id === 'lb-leave'), cancel = lb.rects.find((x) => x.id === 'lb-cancel');
					if (leave && leave.r < Math.max(...lb.rects.map((x) => x.r)) - 1) fails.push('Leave Lobby is not the far-right button');
					if (cancel && leave && !(cancel.t < leave.t - 3 || cancel.r <= leave.l + 1)) fails.push('Cancel not before Leave');
				}
			}
			if (m.id === 'level-modal' && portrait) {
				const lv = await evaluate(MEASURE_LEVEL);
				if (lv.cw < lv.contentW - 4) fails.push('map width ' + lv.cw.toFixed(0) + ' < content width ' + lv.contentW.toFixed(0));
				if (Math.abs(lv.cw / lv.ch - 28 / 15) > 0.03) fails.push('map aspect ' + (lv.cw / lv.ch).toFixed(2));
				if (lv.pTop < lv.cBottom - 1) fails.push('powerups not below the map');
			}
			if (w === 1280) {
				recorded[name] = [Math.round(r.box.w), Math.round(r.box.h)];
				const d = DESKTOP_BOXES[name];
				if (!record) {
					if (!d) fails.push('no recorded desktop size');
					else if (Math.abs(d[0] - r.box.w) > 2 || Math.abs(d[1] - r.box.h) > 2) fails.push(`desktop box ${Math.round(r.box.w)}x${Math.round(r.box.h)} != recorded ${d[0]}x${d[1]}`);
				}
			}
			for (const f of fails) { failures++; console.log(`FAIL ${w}x${h} modal ${name}: ${f}`); }
			if (!fails.length) console.log(`ok   ${w}x${h} modal ${name} (${Math.round(r.box.w)}x${Math.round(r.box.h)})`);
		}
		await evaluate(`for (const e of document.querySelectorAll('.modal')) e.hidden = true`);
		await evaluate(TEAM_LOBBY);
		const team = await evaluate(TEAM_LAYOUT);
		const teamModal = await evaluate(MEASURE_MODAL({id: 'lobby-modal', actions: ['lb-chat-input']}));
		const teamFailures = teamLayoutFailures(team);
		if (teamModal.boxSW || teamModal.over.length || teamModal.actions.some((action) => !action.ok))
			teamFailures.push('team lobby has overflow or a pinned action outside the box');
		if (portrait && team.chatShare < (h >= 600 ? 0.4 : 0.25))
			teamFailures.push(`team lobby chat is ${Math.round(team.chatShare * 100)}% of the box`);
		for (const f of teamFailures) { failures++; console.log(`FAIL ${w}x${h} team lobby: ${f}`); }
		if (!teamFailures.length) console.log(`ok   ${w}x${h} team lobby`);
		if (w === 390 && h === 844) await captureTeamLobby(send, 'phone');
		await evaluate(`document.getElementById('lobby-modal').hidden = true`);
	}
	if (record) console.log('DESKTOP_BOXES ' + JSON.stringify(recorded));

	// M-07: test the direct route and both sets of artwork.
	const START_SIZES = [[1280, 800, false], [300, 640, true], [360, 640, true], [390, 844, true], [640, 800, true], [844, 390, true]];
	const MEASURE_START = `(() => {
		const launch = document.getElementById('launch');
		launch.scrollTop = 0;
		const measure = (e) => {
			const r = e.getBoundingClientRect();
			return { id: e.id, left: r.left, right: r.right, top: r.top, bottom: r.bottom, height: r.height };
		};
		const buttons = [...document.querySelectorAll('#singleplayer button')].map((e) => {
			const range = document.createRange();
			range.selectNodeContents(e);
			const lines = [...range.getClientRects()];
			const box = measure(e);
			return { ...box, font: parseFloat(getComputedStyle(e).fontSize), lines: lines.length,
				textFits: lines.every((r) => r.left >= box.left && r.right <= box.right) };
		});
		const artwork = [...document.querySelectorAll('#singleplayer img')].map((e) => ({
			...measure(e), loaded: e.complete && e.naturalWidth > 0,
		}));
		const note = document.getElementById('launch-note');
		return { buttons, artwork, note: { ...measure(note), font: parseFloat(getComputedStyle(note).fontSize) },
			width: innerWidth, height: launch.clientHeight };
	})()`;
	for (const game of ['d1', 'd2']) {
		const url = base + 'singleplayer?game=' + game;
		await send('Page.navigate', { url });
		for (let i = 0; i < 50; i++) {
			if (await evaluate(`location.href === ${JSON.stringify(url)} && document.body.classList.contains('sp-page') &&
				document.querySelector('.game-tab[data-game="${game}"][aria-selected="true"]') &&
				[...document.querySelectorAll('#singleplayer img')].every((e) => e.complete && e.naturalWidth > 0)`)) break;
			if (i === 49) throw new Error('Singleplayer did not load for ' + game);
			await wait(100);
		}
		await evaluate('document.fonts.ready.then(() => true)');
		let desktopFonts, narrowFonts;
		for (const [w, h, mobile] of START_SIZES) {
			await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
			await send('Emulation.setTouchEmulationEnabled', { enabled: mobile });
			const result = await evaluate(MEASURE_START);
			const { buttons, artwork, note, width, height } = result;
			const label = `${w}x${h} Singleplayer ${game}`;
			const fails = [];
			if (buttons.length !== 2) fails.push('expected both start buttons');
			const [fullscreen, windowed] = buttons;
			const fonts = buttons.map((b) => b.font);
			if (!mobile) {
				desktopFonts = fonts;
				if (fullscreen?.font !== 40 || windowed?.font !== 32) fails.push('desktop font sizes changed');
			} else {
				if (width !== w) fails.push(`layout width ${width}px differs from the viewport`);
				if (fullscreen?.font <= windowed?.font) fails.push('Fullscreen label must be larger than Windowed');
				if (note.font > 14) fails.push('launch note exceeds the small phone type scale');
				if (w === 300) narrowFonts = fonts;
				if (w === 390 && fonts.some((font, i) => font <= narrowFonts[i])) fails.push('start labels did not scale up from 300px to 390px');
				for (const [i, b] of buttons.entries()) {
					if (b.lines !== 1 || !b.textFits) fails.push(b.id + ' label does not fit on one line');
					if (b.height < 44) fails.push(b.id + ' is less than 44px tall');
					if (b.font > desktopFonts[i]) fails.push(b.id + ' is larger than its desktop font');
				}
				for (const box of [...buttons, ...artwork, note]) {
					if (box.height <= 0 || box.left < 0 || box.right > w) fails.push(box.id + ' is outside the viewport width');
				}
				for (const img of artwork) if (!img.loaded) fails.push(img.id + ' did not load');
				if (w > h && buttons.some((b) => b.top < 0 || b.bottom > height))
					fails.push('both start buttons must be visible without scrolling in landscape');
			}
			for (const f of fails) { failures++; console.log(`FAIL ${label}: ${f}`); }
			if (!fails.length) console.log(`ok   ${label} (${fonts.join('/')}px${w > h && mobile ? ', both visible without scrolling' : ''})`);
		}
	}
	console.log(failures ? failures + ' failure(s)' : 'all mobile layout checks passed');
	await finish(failures ? 1 : 0);
} catch (e) {
	console.error(e);
	await finish(1);
}
