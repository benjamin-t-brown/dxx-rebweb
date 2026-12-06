// Loads the real shell.js against a stubbed DOM and checks the multiplayer-first
// layout, the separate Singleplayer launcher, the out-of-game Settings &
// Controls modal (persistence, click-to-rebind, reset), favicon/title per game,
// no floating buttons, join wiring into dxx_web_connect_server and the
// Module.dxxWebSettings payload handed to the engine.  Nothing touches a real
// window, audio device, pointer lock or fullscreen.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, 'play', f), 'utf8');
const html = read('index.html');
const css = read('shell.css');
const js = read('shell.js');

// ---- static layout checks (multiplayer first, singleplayer separate) ----
const at = (needle) => {
	const i = html.indexOf(needle);
	assert.ok(i >= 0, 'index.html contains ' + needle);
	return i;
};
const topbar = html.slice(at('id="topbar"'), at('id="servers"'));
for (const id of ['game-tabs', 'launch-icon', 'game-badge', 'data-panel', 'data-download', 's-callsign', 'btn-settings', 'btn-singleplayer'])
	assert.ok(topbar.includes('id="' + id + '"'), 'top bar has #' + id);
assert.ok(topbar.includes('data-game="d1"') && topbar.includes('data-game="d2"'), 'top bar has the D1/D2 game switcher');
assert.ok(!topbar.includes('launch-fullscreen') && !topbar.includes('launch-windowed'), 'no giant launch buttons in the top bar');
const main = html.slice(at('id="servers"'), at('id="footer-note"'));
assert.ok(!main.includes('launch-fullscreen') && !main.includes('launch-windowed'), 'no singleplayer launchers above the server browser');
for (const id of ['f-text', 'f-mode', 'f-players', 'server-body', 'join-fullscreen'])
	assert.ok(main.includes('id="' + id + '"'), 'server browser has #' + id);
assert.ok(!main.includes('id="f-game"'), 'redundant Game filter removed (top-bar tabs select the game)');
assert.ok(!/<th>Game<\/th>/.test(main), 'redundant Game column removed');
assert.strictEqual((main.match(/<th>/g) || []).length, 6, 'server table has 6 columns');
const footer = html.slice(at('id="footer-note"'), at('id="singleplayer-modal"'));
assert.ok(footer.includes('F11') && footer.includes('backtick') && footer.includes('ESC'), 'footer reminds about F11 and the backtick');
const sp = html.slice(at('id="singleplayer-modal"'), at('id="settings-modal"'));
assert.ok(/id="singleplayer-modal" class="modal" hidden/.test(html), 'singleplayer modal starts hidden');
assert.ok(sp.includes('Start Fullscreen') && sp.includes('Start Windowed'), 'singleplayer modal has the launcher buttons');
assert.ok(sp.includes('backtick') && sp.includes('F11') && sp.includes('Ctrl+W') && sp.includes('Alt+F1-F11') && sp.includes('Esc'), 'singleplayer note');
const setm = html.slice(at('id="settings-modal"'));
assert.ok(/id="settings-modal" class="modal" hidden/.test(html), 'settings modal starts hidden');
for (const tab of ['graphics', 'audio', 'controls', 'network'])
	assert.ok(setm.includes('data-tab="' + tab + '"') && setm.includes('id="tab-' + tab + '"'), 'settings tab ' + tab);
for (const id of ['set-res', 'set-launch', 'set-texfilt', 'set-vsync', 'set-fps', 'set-gamma', 'set-sfx', 'set-music', 'set-adlmidi', 'set-mouse',
	'set-mousex', 'set-mousey', 'set-inverty', 'set-grab', 'key-body', 'keys-reset', 'set-callsign', 's-smooth'])
	assert.ok(setm.includes('id="' + id + '"'), 'settings control #' + id);
assert.ok(setm.includes('Fullscreen (Recommended)') && setm.includes('Windowed') && setm.includes('Reset to Defaults'));
assert.ok(/<script src="\/settings\.js">/.test(html) && html.indexOf('/settings.js') < html.indexOf('/shell.js'), 'settings.js loads before shell.js');
assert.ok(!/position:\s*fixed[^}]*bottom/.test(css.split('#launch')[0] + ''), 'no floating corner buttons');
assert.ok(/d1-mega-missile\.gif/.test(js) && /d2-earthshaker\.gif/.test(js));
assert.ok(/d1-mega-missile\.gif/.test(html) && /d2-earthshaker\.gif/.test(html), 'tabs carry the animated missile icons');

// ---- DOM stub ----
class El {
	constructor(id) {
		this.id = id; this.style = {}; this.dataset = {}; this.children = []; this.listeners = {}; this.value = '';
		this.hidden = false; this.href = ''; this.src = ''; this.checked = false; this.options = []; this.className = ''; this.text = '';
		this.classes = new Set(); this.attrs = {};
		const self = this;
		this.classList = {add: (c) => self.classes.add(c), remove: (c) => self.classes.delete(c),
			toggle: (c, on) => { if (on === undefined ? !self.classes.has(c) : on) self.classes.add(c); else self.classes.delete(c); }, contains: (c) => self.classes.has(c)};
	}
	get textContent() { return this.text; }
	set textContent(v) { this.text = String(v); if (v === '') this.children = []; }
	addEventListener(n, f) { this.listeners[n] = f; }
	setAttribute(k, v) { this.attrs[k] = v; }
	appendChild(c) { this.children.push(c); return c; }
	append(...cs) { cs.forEach((c) => this.children.push(c)); }
	add(o) { this.options.push(o); }
	remove(i) { if (typeof i === 'number') this.options.splice(i, 1); }
	focus() {}
	querySelector() { return el('lbl'); }
	querySelectorAll() { return []; }
}
const elements = {};
function el(id) { return elements[id] || (elements[id] = new El(id)); }
const mkTab = (cls, key, val) => { const t = new El(cls + val); t.dataset[key] = val; return t; };
const lists = {
	'.game-tab': ['d1', 'd2'].map((g) => mkTab('game-tab-', 'game', g)),
	'.set-tab': ['graphics', 'audio', 'controls', 'network'].map((t) => mkTab('set-tab-', 'tab', t)),
	'.modal-close': ['singleplayer-modal', 'settings-modal'].map((m) => mkTab('close-', 'close', m)),
};
const calls = [];
const mk = (g, names) => names.map((n) => ({name: n, url: '/shareware/' + g + '/' + n, sha256: 'a'.repeat(64), size: 1}));
const SW = {shareware: {d1: mk('d1', ['descent.hog', 'descent.pig']), d2: mk('d2', ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])}, game_base: '/game'};
const storeMap = new Map();
const docListeners = {};
const doc = {
	title: '', getElementById: el, createElement: (t) => Object.assign(new El('new-' + Math.random()), {tag: t}),
	querySelectorAll: (sel) => lists[sel] || [], addEventListener: (n, f) => { docListeners[n] = f; },
	body: Object.assign(el('body'), {classList: {add: (c) => calls.push('body+' + c), remove() {}, toggle() {}}}),
};
const sandbox = {
	document: doc, console, setTimeout, clearInterval, setInterval: () => 1, performance: {now: () => 0},
	URLSearchParams, location: {search: '?game=d2', pathname: '/play/', hash: '', protocol: 'https:', host: 'play.test',
		reload: () => calls.push('reload'), assign: (u) => calls.push('assign:' + u)},
	localStorage: {getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v))},
	crypto: require('crypto').webcrypto, indexedDB: undefined,
	fetch: async (u) => ({ok: true, json: async () => (u === '/api/web-config' ? SW : {servers: [
		{id: 's', name: 'X', game: 'd2x', mode: 'Anarchy', online: true, ws_url: '/ws/game/s', players: 1, max_players: 8, player_list: []},
		{id: 't', name: 'Y', game: 'd1x', mode: 'Team', online: true, ws_url: '/ws/game/t', players: 2, max_players: 8, player_list: []}]})}),
	Option: function (a, b) { return {text: a, value: b}; },
};
sandbox.window = sandbox;
sandbox.window.fetch = sandbox.fetch;
sandbox.addEventListener = () => {};
vm.createContext(sandbox);
for (const f of ['missions.js', 'shareware.js', 'vote.js', 'browser.js', 'settings.js', 'font.js', 'shell.js'])
	vm.runInContext(read(f), sandbox, {filename: f});

const keyButton = (action) => {
	const b = el('key-body').children.map((tr) => tr.children[1].children[0]).find((x) => x.dataset.action === action);
	assert.ok(b, 'key button for ' + action);
	return b;
};
const press = (code) => {
	const ev = {code, key: code, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}};
	docListeners.keydown(ev);
	return ev;
};
const saved = () => JSON.parse(storeMap.get('dxx.settings'));

setImmediate(async () => {
	await new Promise((r) => setTimeout(r, 50));
	assert.strictEqual(doc.title, 'D2X-Rebirth');
	assert.strictEqual(el('favicon-png').href, '/assets/d2x-rebirth.png');
	assert.strictEqual(el('favicon-ico').href, '/assets/d2x-rebirth.ico');
	assert.strictEqual(el('launch-icon').src, '/assets/d2-earthshaker.gif');
	assert.strictEqual(el('game-badge').text, 'D2X shareware');
	assert.strictEqual(lists['.game-tab'][1].attrs['aria-selected'], 'true');
	sandbox.DxxShell.setGame('d1');
	assert.strictEqual(doc.title, 'D1X-Rebirth');
	assert.strictEqual(el('favicon-png').href, '/assets/d1x-rebirth.png');
	assert.strictEqual(el('favicon-ico').href, '/assets/d1x-rebirth.ico');
	assert.strictEqual(el('launch-icon').src, '/assets/d1-mega-missile.gif');
	assert.strictEqual(el('game-badge').text, 'D1X shareware');
	// Modals: separate Singleplayer avenue and Settings; only one open at a time.
	el('btn-singleplayer').listeners.click();
	assert.strictEqual(el('singleplayer-modal').hidden, false);
	assert.strictEqual(el('settings-modal').hidden, true);
	el('btn-settings').listeners.click();
	assert.strictEqual(el('settings-modal').hidden, false);
	assert.strictEqual(el('singleplayer-modal').hidden, true);
	press('Escape');
	assert.strictEqual(el('settings-modal').hidden, true, 'Esc closes the modal');
	el('btn-settings').listeners.click();
	lists['.modal-close'][1].listeners.click();
	assert.strictEqual(el('settings-modal').hidden, true, 'close button closes the modal');

	// Form is populated from defaults, with the documented dropdown contents.
	assert.deepStrictEqual(el('set-res').options.map((o) => o.text), ['Auto (Fill Window)', 'Auto (Original 4:3)', '1280x720', '1024x768', '800x600', '640x480']);
	assert.deepStrictEqual(el('set-texfilt').options.map((o) => o.text), ['Classic', 'Anisotropic', 'Linear']);
	assert.deepStrictEqual(el('s-smooth').options.map((o) => o.text), ['Off', 'Low 30ms', 'Default 60ms', 'High 120ms']);
	assert.strictEqual(el('set-launch').value, 'fullscreen', 'launch mode defaults to Fullscreen');
	assert.strictEqual(el('join-fullscreen').checked, true, 'Join Fullscreen defaults on');
	assert.strictEqual(el('s-smooth').value, '60');
	assert.strictEqual(el('tab-graphics').classes.has('active'), true);
	lists['.set-tab'][2].listeners.click();
	assert.strictEqual(el('tab-controls').classes.has('active'), true);
	assert.strictEqual(el('tab-graphics').classes.has('active'), false);

	// Settings persist in localStorage.
	el('set-res').value = '1024x768';
	el('set-res').listeners.input();
	el('set-sfx').value = '5';
	el('set-sfx').listeners.input();
	el('set-inverty').checked = true;
	el('set-inverty').listeners.input();
	el('set-mousex').value = '11';
	el('set-mousex').listeners.input();
	el('s-smooth').value = '120';
	el('s-smooth').listeners.input();
	assert.strictEqual(saved().graphics.resMode, '1024x768');
	assert.strictEqual(saved().audio.sfxVolume, 5);
	assert.strictEqual(saved().controls.invertY, true);
	assert.strictEqual(saved().controls.mouseX, 11);
	assert.strictEqual(storeMap.get('dxx.smooth'), '120');
	assert.strictEqual(el('out-sfx').text, '5');

	// Callsign stays in sync between the header and the Network tab.
	el('s-callsign').value = 'Ace';
	el('s-callsign').listeners.input();
	assert.strictEqual(storeMap.get('dxx.callsign'), 'Ace');
	assert.strictEqual(el('set-callsign').value, 'Ace');
	el('set-callsign').value = 'Bob';
	el('set-callsign').listeners.input();
	assert.strictEqual(el('s-callsign').value, 'Bob');
	el('set-callsign').value = '';
	el('set-callsign').listeners.input();

	// Click-to-rebind: D1 has no Afterburner row; reserved keys are refused.
	assert.ok(!el('key-body').children.some((tr) => tr.children[1].children[0].dataset.action === 'afterburner'));
	assert.strictEqual(keyButton('flare').text, 'F');
	el('settings-modal').hidden = false;
	keyButton('flare').listeners.click();
	assert.strictEqual(keyButton('flare').text, 'Press a key...');
	const rejected = press('Backquote');
	assert.strictEqual(rejected.prevented, true);
	assert.strictEqual(saved().controls.keys.flare, 'KeyF', 'backtick is reserved');
	assert.ok(/reserved/.test(el('key-hint').text));
	press('F12');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF', 'F12 is reserved');
	press('KeyG');
	assert.strictEqual(saved().controls.keys.flare, 'KeyG');
	assert.strictEqual(keyButton('flare').text, 'G');
	assert.strictEqual(el('settings-modal').hidden, false, 'rebind does not close the modal');
	keyButton('automap').listeners.click();
	press('Escape');
	assert.strictEqual(saved().controls.keys.automap, 'Tab', 'Esc cancels a rebind');
	assert.strictEqual(el('settings-modal').hidden, false, 'Esc while rebinding only cancels the rebind');
	keyButton('reverse').listeners.click();
	press('KeyW');
	assert.strictEqual(saved().controls.keys.reverse, 'KeyW');
	assert.strictEqual(saved().controls.keys.forward, null, 'key moved off Forward');
	assert.strictEqual(keyButton('forward').text, 'Unbound');

	// Reset to Defaults restores the PLAYER profile bindings.
	el('keys-reset').listeners.click();
	assert.strictEqual(saved().controls.keys.forward, 'KeyW');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF');
	assert.strictEqual(keyButton('forward').text, 'W');
	assert.strictEqual(saved().graphics.resMode, '1024x768', 'reset only touches key bindings');

	// Launch mode preference drives Join; D2 shows Afterburner.
	sandbox.DxxShell.setGame('d2');
	assert.strictEqual(keyButton('afterburner').text, 'ShiftLeft');
	el('set-launch').value = 'windowed';
	el('set-launch').listeners.input();
	assert.strictEqual(storeMap.get('dxx.joinFullscreen'), '0');
	assert.strictEqual(el('join-fullscreen').checked, false);
	// Back to the default (fullscreen): Join requests fullscreen + keyboard lock inside the click.
	el('set-launch').value = 'fullscreen';
	el('set-launch').listeners.input();
	assert.strictEqual(storeMap.get('dxx.joinFullscreen'), '1');
	assert.strictEqual(el('join-fullscreen').checked, true);
	let fullscreenRequests = 0, keyboardLocks = 0;
	el('viewport').requestFullscreen = () => { fullscreenRequests++; return Promise.resolve(); };
	sandbox.navigator = {keyboard: {lock: () => { keyboardLocks++; return Promise.resolve(); }}};
	const scripts = [];
	doc.body.appendChild = (s) => scripts.push(s);
	sandbox.Module = undefined;
	sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
	assert.strictEqual(fullscreenRequests, 1, 'Join requests fullscreen inside the click');
	assert.strictEqual(keyboardLocks, 1, 'Join requests keyboard lock inside the click');
	assert.strictEqual(sandbox.Module.dxxWebSettings.kb46, 0x2A, 'D2 payload carries Afterburner');
	assert.strictEqual(sandbox.Module.dxxWebSettings.resMode, 2);
	assert.strictEqual(sandbox.Module.dxxWebSettings.resX, 1024);
	assert.strictEqual(sandbox.Module.dxxWebSettings.sfxVolume, 5);
	assert.strictEqual(sandbox.Module.dxxWebSettings.invertY, 1);
	assert.strictEqual(sandbox.Module.dxxWebSettings.kb30, 0x11, 'Forward W -> KEY_W');
	assert.strictEqual(el('singleplayer-modal').hidden && el('settings-modal').hidden, true, 'modals close on boot');
	assert.strictEqual(scripts.length, 1);
	assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
	const M = sandbox.Module;
	assert.strictEqual(JSON.stringify(M.arguments.slice(0, 2)), '["-hogdir","/data"]');
	assert.ok(M.arguments.includes('-net-smooth-ms'));
	assert.strictEqual(M.arguments[M.arguments.indexOf('-net-smooth-ms') + 1], '120');
	for (const a of ['-notitles', '-nomovies', '-pilot'])
		assert.ok(M.arguments.includes(a), 'join passes ' + a);
	assert.strictEqual(M.arguments[M.arguments.indexOf('-pilot') + 1], 'pilot', 'blank callsign defaults to pilot');
	let joined = null, joinedAs = null;
	M.dxxWebConnectServer = (u, c) => { joined = u; joinedAs = c; return true; };
	M.postRun[0]();
	assert.strictEqual(joined, 'wss://play.test/ws/game/s');
	assert.strictEqual(joinedAs, 'pilot');
	assert.strictEqual(typeof M.dxxDownloadMission, 'function');
	assert.strictEqual(typeof M.dxxPollMission, 'function');
	assert.strictEqual(typeof M.dxxOnVoteState, 'function');
	// Engine exit reloads back to the server browser; abort must not.
	M.dxxGameplayActive = true;
	let flushes = 0;
	M.dxxFlushFS = (cb) => { flushes++; calls.push('flush'); cb(); };
	calls.length = 0;
	M.onAbort('boom');
	assert.ok(!calls.includes('reload') && !calls.some((c) => c.startsWith('assign:')), 'onAbort does not reload');
	assert.strictEqual(flushes, 0);
	M.onExit(0);
	assert.strictEqual(M.dxxAllowUnload, true, 'onExit allows unload');
	assert.strictEqual(M.dxxGameplayActive, false);
	assert.strictEqual(flushes, 1, 'onExit flushes IDBFS');
	assert.ok(calls.indexOf('flush') < calls.indexOf('reload'), 'reload happens after the flush');
	sandbox.location.search = '?game=d2&autostart=1';
	calls.length = 0;
	M.onExit(0);
	assert.ok(calls.includes('assign:/play/?game=d2'), 'autostart is stripped on reload: ' + calls);
	assert.ok(!calls.includes('reload'));
	sandbox.location.search = '?autostart';
	calls.length = 0;
	sandbox.window.dxxReload();
	assert.ok(calls.includes('assign:/play/'), 'dxxReload strips a lone autostart');
	sandbox.location.search = '?game=d2';

	// Top-bar tab filters the server table; no Game column.
	sandbox.DxxShell.setGame('d1');
	assert.strictEqual(el('server-body').children.length, 1, 'D1 tab shows only D1 servers');
	assert.strictEqual(el('server-body').children[0].children.length, 6, 'server row has 6 cells');
	assert.strictEqual(el('server-body').children[0].children[0].text, 'Y');
	assert.ok(/^1 of 1 servers shown/.test(el('server-status').text), el('server-status').text);
	assert.deepStrictEqual(el('f-mode').options.slice(1).map((o) => o.value), ['Team']);
	sandbox.DxxShell.setGame('d2');
	assert.strictEqual(el('server-body').children[0].children[0].text, 'X', 'D2 tab shows only D2 servers');
	assert.deepStrictEqual(el('f-mode').options.slice(1).map((o) => o.value), ['Anarchy']);
	// Callsigns are normalized the way the engine names the .plr file.
	sandbox.localStorage.getItem = (k) => (k === 'dxx.callsign' ? 'Ace Pilot!' : null);
	assert.strictEqual(sandbox.DxxShell.pilotName(), 'ace_pilo');
	console.log('play_shell_test.js ok');
	process.exit(0);
});
