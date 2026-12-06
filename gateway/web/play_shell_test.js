// Loads the real shell.js against a stubbed DOM and checks the launch flow:
// favicon/title per game, Descent-style launch copy, no floating buttons, join
// wiring into dxx_web_connect_server.  Nothing touches a real window, audio
// device, pointer lock or fullscreen.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, 'play', 'index.html'), 'utf8');
assert.ok(html.includes('Start Fullscreen') && html.includes('Start Windowed'));
assert.ok(html.includes('backtick'), 'launch screen must mention the backtick key');
assert.ok(html.includes('Ctrl+W') && html.includes('Alt+F1-F11') && html.includes('Esc'));
assert.ok(!/position:\s*fixed[^}]*bottom/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.css'), 'utf8').split('#launch')[0] + ''), 'no floating corner buttons');
assert.ok(/d1-mega-missile\.gif/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.js'), 'utf8')));
assert.ok(/d2-earthshaker\.gif/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.js'), 'utf8')));

const elements = {};
function el(id) {
	return elements[id] || (elements[id] = {
		id, style: {}, dataset: {}, children: [], listeners: {}, classList: {add() {}, remove() {}, toggle() {}},
		value: '', hidden: false, textContent: '', href: '', src: '', checked: false, options: [], className: '',
		addEventListener(n, f) { this.listeners[n] = f; }, setAttribute() {}, appendChild(c) { this.children.push(c); return c; },
		append() {}, remove() {}, focus() {}, querySelector: () => el('lbl'), querySelectorAll: () => [],
	});
}
const calls = [];
const mk = (g, names) => names.map((n) => ({name: n, url: '/shareware/' + g + '/' + n, sha256: 'a'.repeat(64), size: 1}));
const SW = {shareware: {d1: mk('d1', ['descent.hog', 'descent.pig']), d2: mk('d2', ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])}, game_base: '/game'};
const doc = {
	title: '', getElementById: el, createElement: (t) => Object.assign(el('new-' + Math.random()), {tag: t}),
	querySelectorAll: () => [], body: Object.assign(el('body'), {classList: {add: (c) => calls.push('body+' + c), remove() {}, toggle() {}}}),
};
const sandbox = {
	document: doc, console, setTimeout, clearInterval, setInterval: () => 1, performance: {now: () => 0},
	URLSearchParams, location: {search: '?game=d2', protocol: 'https:', host: 'play.test'},
	localStorage: {getItem: () => null, setItem() {}},
	crypto: require('crypto').webcrypto, indexedDB: undefined,
	fetch: async (u) => ({ok: true, json: async () => (u === '/api/web-config' ? SW : {servers: [{id: 's', name: 'X', game: 'd2x', online: true, ws_url: '/ws/game/s', players: 1, max_players: 8, player_list: []}]})}),
	Option: function (a, b) { return {text: a, value: b}; },
};
sandbox.window = sandbox;
sandbox.window.fetch = sandbox.fetch;
sandbox.addEventListener = () => {};
vm.createContext(sandbox);
for (const f of ['missions.js', 'shareware.js', 'vote.js', 'browser.js', 'font.js', 'shell.js'])
	vm.runInContext(fs.readFileSync(path.join(__dirname, 'play', f), 'utf8'), sandbox, {filename: f});

setImmediate(async () => {
	await new Promise((r) => setTimeout(r, 50));
	assert.strictEqual(doc.title, 'D2X-Rebirth');
	assert.strictEqual(el('favicon-png').href, '/assets/d2x-rebirth.png');
	assert.strictEqual(el('favicon-ico').href, '/assets/d2x-rebirth.ico');
	assert.strictEqual(el('launch-icon').src, '/assets/d2-earthshaker.gif');
	sandbox.DxxShell.setGame('d1');
	assert.strictEqual(doc.title, 'D1X-Rebirth');
	assert.strictEqual(el('favicon-png').href, '/assets/d1x-rebirth.png');
	assert.strictEqual(el('launch-icon').src, '/assets/d1-mega-missile.gif');
	// Join boots the engine script and connects once the runtime is up.
	const scripts = [];
	doc.body.appendChild = (s) => scripts.push(s);
	sandbox.Module = undefined;
	sandbox.DxxShell.setGame('d2');
	assert.strictEqual(el('join-fullscreen').checked, true, 'Join Fullscreen defaults on');
	let fullscreenRequests = 0, keyboardLocks = 0;
	el('viewport').requestFullscreen = () => { fullscreenRequests++; return Promise.resolve(); };
	sandbox.navigator = {keyboard: {lock: () => { keyboardLocks++; return Promise.resolve(); }}};
	sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
	assert.strictEqual(fullscreenRequests, 1, 'Join requests fullscreen inside the click');
	assert.strictEqual(keyboardLocks, 1, 'Join requests keyboard lock inside the click');
	assert.strictEqual(scripts.length, 1);
	assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
	const M = sandbox.Module;
	assert.strictEqual(JSON.stringify(M.arguments.slice(0, 2)), '["-hogdir","/data"]');
	assert.ok(M.arguments.includes('-net-smooth-ms'));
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
	// Callsigns are normalized the way the engine names the .plr file.
	sandbox.localStorage.getItem = (k) => (k === 'dxx.callsign' ? 'Ace Pilot!' : null);
	assert.strictEqual(sandbox.DxxShell.pilotName(), 'ace_pilo');
	console.log('play_shell_test.js ok');
	process.exit(0);
});
