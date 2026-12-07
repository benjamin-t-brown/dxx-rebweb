// Join passwords and Create Game in the Web Shell, loaded against a stubbed DOM
// and a scripted gateway.  Each scenario gets a fresh sandbox because one boot
// cannot be undone.  Nothing touches a real window, pointer lock, fullscreen,
// keyboard lock or audio device.  play_shell_test.js runs this via run().
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, 'play', f), 'utf8');
const SHELL_FILES = ['missions.js', 'shareware.js', 'vote.js', 'browser.js', 'settings.js', 'shell.js'];
const settle = () => new Promise((r) => setTimeout(r, 5));

// Minimal element: enough of the DOM surface shell.js touches.
class El {
	constructor(id, tag) {
		this.id = id; this.tag = tag || 'div'; this.dataset = {}; this.children = []; this.listeners = {};
		this.value = ''; this.hidden = false; this.text = ''; this.options = []; this.attrs = {}; this.disabled = false;
		this.classes = new Set(); this.title = ''; this.checked = false;
		const self = this;
		this.classList = {add: (c) => self.classes.add(c), remove: (c) => self.classes.delete(c),
			toggle: (c, on) => { if (on === undefined ? !self.classes.has(c) : on) self.classes.add(c); else self.classes.delete(c); },
			contains: (c) => self.classes.has(c)};
	}
	get className() { return [...this.classes].join(' '); }
	set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
	get textContent() { return this.text; }
	set textContent(v) { this.text = String(v); this.children = []; }
	addEventListener(n, f) { this.listeners[n] = f; }
	setAttribute(k, v) { this.attrs[k] = v; }
	appendChild(c) { this.children.push(c); return c; }
	append(...cs) { cs.forEach((c) => this.children.push(c)); }
	add(o) { this.options.push(o); }
	remove(i) { this.options.splice(i, 1); }
	focus() {}
	querySelector(sel) { return all(this, sel)[0] || null; }
	querySelectorAll(sel) { return all(this, sel); }
}

const matches = (node, sel) => {
	if (sel === '[data-bitmap]') return node.dataset.bitmap !== undefined;
	if (sel === '.modal-close') return node.classes.has('modal-close');
	if (sel === '.game-tab') return node.classes.has('game-tab');
	if (sel === '.set-tab') return node.classes.has('set-tab');
	return false;
};
const descend = (node, out = []) => { for (const c of node.children) { out.push(c); descend(c, out); } return out; };
const all = (root, sel) => descend(root).filter((c) => matches(c, sel));

// Builds a shell in its own sandbox.  cfg is the /api/web-config reply.
function makeShell(cfg, pathname, data) {
	const els = {};
	const el = (id) => els[id] || (els[id] = new El(id));
	const net = [];
	const scripts = [];
	// Pilots have a callsign unless a test removes it.
	const store = new Map([['dxx.callsign', 'Ace']]);
	const stub = {fullscreen: 0, exits: 0, kbdLocks: 0, kbdUnlocks: 0};
	const replies = {auth: () => ({status: 200, body: {token: 'tok-1'}}), rooms: () => ({status: 200, body: {}})};
	const SERVERS = [
		{id: 'open', name: 'Open Arena', game: 'd2x', mode: 'Anarchy', online: true, ws_url: '/ws/game/open', players: 0, max_players: 8, player_list: []},
		{id: 'vault', name: 'Vault', game: 'd2x', mode: 'Anarchy', online: true, ws_url: '/ws/game/vault', players: 1, max_players: 8, password_required: true, player_list: []},
	];
	const reply = (r) => ({ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body});
	const sandbox = {
		console, setTimeout, clearInterval, setInterval: () => 1, performance: {now: () => 0},
		addEventListener: () => {},
		URLSearchParams, crypto: require('crypto').webcrypto, indexedDB: undefined,
		location: {search: '?game=d2', pathname: pathname || '/', hash: '', protocol: 'https:', host: 'play.test', reload() {}, assign() {}},
		localStorage: {getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v))},
		Option: function (text, value) { return {text: text, value: value}; },
		AudioContext: function () { this.resume = () => Promise.resolve(); },
		navigator: {keyboard: {lock: () => { stub.kbdLocks++; return Promise.resolve(); }, unlock: () => { stub.kbdUnlocks++; }}},
	};
	const docListeners = {};
	sandbox.document = {
		title: '', getElementById: el, createElement: (t) => new El('new' + net.length + '-' + scripts.length, t),
		querySelectorAll: (sel) => all(sandbox.document.body, sel).concat(Object.values(els).filter((e) => matches(e, sel))),
		addEventListener: (n, f) => { docListeners[n] = f; },
		body: Object.assign(el('body'), {appendChild: (c) => { scripts.push(c); return c; }}),
		fullscreenElement: null,
		exitFullscreen: () => { stub.exits++; sandbox.document.fullscreenElement = null; return Promise.resolve(); },
		exitPointerLock() {}, pointerLockElement: null,
	};
	sandbox.fetch = async (url, opts = {}) => {
		const body = opts.body ? JSON.parse(opts.body) : undefined;
		net.push({url, method: opts.method || 'GET', body});
		if (url.startsWith('/shareware/')) return {ok: true, arrayBuffer: async () => new ArrayBuffer(8)};
		if (url === '/api/web-config') return reply({status: 200, body: cfg});
		if (url === '/api/servers') return reply({status: 200, body: {servers: SERVERS}});
		if (url === '/api/ping') return reply({status: 200, body: {pong: true}});
		if (/\/api\/servers\/[^/]+\/auth$/.test(url)) return reply(replies.auth(body));
		if (url === '/api/rooms') return reply(replies.rooms(body));
		return reply({status: 404, body: {error: 'not found'}});
	};
	sandbox.window = sandbox;
	sandbox.window.fetch = sandbox.fetch;
	sandbox.window.indexedDB = undefined;
	vm.createContext(sandbox);
	// The data check reads IndexedDB; here the game data is present unless a test says otherwise.
	const have = {data: data !== false};
	for (const f of SHELL_FILES) {
		vm.runInContext(read(f), sandbox, {filename: f});
		if (f === 'shareware.js')
			sandbox.DxxShareware.cachedFiles = async () => new Set(have.data ? [].concat(sandbox.DxxShareware.NAMES.d1, sandbox.DxxShareware.NAMES.d2) : []);
	}
	el('viewport').requestFullscreen = () => { stub.fullscreen++; sandbox.document.fullscreenElement = el('viewport'); return Promise.resolve(); };
	return {sandbox, el, net, scripts, stub, replies, docListeners, store, have, settle: async () => { await settle(); await settle(); }};
}

const rowFor = (shell, name) => shell.el('server-body').children.find((tr) => tr.children.length === 6 && tr.children[0].text === name);
const joinButton = (shell, name) => rowFor(shell, name).children[5].children[0];
const hasLock = (td) => td.children.some((c) => c.classes.has('lock'));

const ROOMS = {
	d1: {modes: ['anarchy', 'coop', 'team_anarchy'], missions: []},
	d2: {modes: ['anarchy', 'capture_flag', 'coop', 'hoard', 'team_anarchy'], missions: [{slug: 'adak', title: 'Adak'}]},
};
// Shareware entries make the data gate pass, as it does on a real page with the packs cached.
const pack = (g, names) => names.map((n) => ({name: n, url: '/shareware/' + g + '/' + n, sha256: 'a'.repeat(64), size: 1}));
const BASE_CFG = {shareware: {d1: pack('d1', ['descent.hog', 'descent.pig']), d2: pack('d2', ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])}, game_base: '/game'};

async function passwordScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: false}));
	const {sandbox, el, net, scripts, stub, replies, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));

	// Lock badge on the protected server only; the Join button is still there.
	const vaultName = rowFor(shell, 'Vault').children[0];
	assert.ok(hasLock(vaultName), 'protected server shows a lock beside its name');
	assert.strictEqual(vaultName.text, 'Vault', 'the lock does not change the name text');
	assert.ok(!hasLock(rowFor(shell, 'Open Arena').children[0]), 'open server shows no lock');
	assert.strictEqual(el('btn-create').hidden, true, 'Create Game hidden when rooms are disabled');

	// Join on a protected server opens the Password modal and boots nothing.
	joinButton(shell, 'Vault').listeners.click({stopPropagation() {}});
	assert.strictEqual(el('password-modal').hidden, false, 'password modal opens');
	assert.strictEqual(el('settings-modal').hidden, true, 'other modals stay closed');
	assert.ok(/Vault is password protected/.test(el('pw-server').text), el('pw-server').text);
	assert.strictEqual(scripts.length, 0, 'no engine boot before the password is accepted');
	assert.strictEqual(stub.fullscreen, 0, 'no fullscreen before the password is accepted');

	// Wrong password: inline error, no WASM, the password is not in the URL.
	replies.auth = () => ({status: 401, body: {error: 'wrong password'}});
	el('pw-input').value = 'guess';
	await el('pw-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(el('pw-error').text, 'Wrong password.', 'inline message: ' + el('pw-error').text);
	assert.strictEqual(scripts.length, 0, 'a wrong password does not boot the engine');
	assert.strictEqual(el('password-modal').hidden, false, 'the modal stays open for another try');
	assert.ok(stub.exits >= 1, 'fullscreen is released after a refused join');
	const authCall = net.filter((c) => /\/auth$/.test(c.url)).pop();
	assert.strictEqual(authCall.method, 'POST');
	assert.strictEqual(authCall.url, '/api/servers/vault/auth');
	assert.deepStrictEqual(authCall.body, {password: 'guess'}, 'the password travels in the POST body only');
	assert.ok(!/guess/.test(authCall.url), 'the password never appears in a URL');

	// Rate limited: a distinct message.
	replies.auth = () => ({status: 429, body: {error: 'too many attempts'}});
	await el('pw-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.ok(/Too many attempts/.test(el('pw-error').text), el('pw-error').text);

	// Right password: fullscreen is asked for inside the submit, then the join boots
	// with the single-use token in the query string and the field is cleared.
	replies.auth = () => ({status: 200, body: {token: 'tok-1'}});
	el('pw-input').value = 'open-sesame';
	const requestsBefore = stub.fullscreen;
	const pending = el('pw-form').listeners.submit({preventDefault() {}});
	assert.strictEqual(stub.fullscreen, requestsBefore + 1, 'fullscreen requested synchronously in the submit click');
	await pending;
	await wait();
	assert.strictEqual(scripts.length, 1, 'the engine boots after the right password');
	assert.strictEqual(el('pw-input').value, '', 'the password field is cleared on success');
	assert.strictEqual(el('password-modal').hidden, true, 'the modal closes when the game starts');
	const M = sandbox.Module;
	const joined = [];
	M.dxxWebConnectServer = (u) => { joined.push(u); return true; };
	M.postRun[0]();
	assert.deepStrictEqual(joined, ['wss://play.test/ws/game/vault?token=tok-1'], 'tokenized WebSocket join');
	assert.ok(M.arguments.includes('-notitles') && M.arguments.includes('-nomovies'), 'a password join skips intros');
}

async function createScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	const {sandbox, el, net, scripts, stub, replies, settle: wait, store} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));

	assert.strictEqual(el('btn-create').hidden, false, 'Create Game shown when rooms are enabled');
	el('btn-create').listeners.click();
	assert.strictEqual(el('create-modal').hidden, false, 'Create Game modal opens');
	const modes = el('cg-mode').options.map((o) => o.value);
	assert.deepStrictEqual(modes, ['anarchy', 'capture_flag', 'coop', 'hoard', 'team_anarchy'], 'modes come from the gateway');
	assert.strictEqual(el('cg-players').options.length, 7, 'players 2 to 8');
	assert.strictEqual(el('cg-players').value, '8');

	// The callsign rule applies first: no request and no fullscreen for a bad callsign.
	store.set('dxx.callsign', 'A');
	el('cg-name').value = 'Lab Arena';
	await el('create-form').listeners.submit({preventDefault() {}});
	assert.ok(/you have 1/.test(el('cg-error').text), el('cg-error').text);
	assert.strictEqual(net.filter((c) => c.url === '/api/rooms').length, 0, 'no room requested for a bad callsign');
	assert.strictEqual(stub.fullscreen, 0, 'no fullscreen for a refused create');

	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'X';
	await el('create-form').listeners.submit({preventDefault() {}});
	assert.ok(/2 to 32/.test(el('cg-error').text), 'name length checked inline');

	// A passworded room: the request carries the settings, the reply carries a token.
	el('cg-name').value = '  Lab Arena  ';
	el('cg-mode').value = 'hoard';
	el('cg-players').value = '4';
	el('cg-kills').value = '15';
	el('cg-time').value = '10';
	el('cg-password').value = 'sesame';
	replies.rooms = () => ({status: 200, body: {id: 'room-ab12cd34', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-ab12cd34', password_required: true, token: 'room-tok'}});
	const pending = el('create-form').listeners.submit({preventDefault() {}});
	assert.strictEqual(stub.fullscreen, 1, 'fullscreen requested inside the Create click');
	await pending;
	await wait();
	const post = net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(post.method, 'POST');
	assert.deepStrictEqual(post.body, {game: 'd2', name: 'Lab Arena', mode: 'hoard', max_players: 4, kill_goal: 15, time_limit: 10, password: 'sesame'});
	assert.strictEqual(scripts.length, 1, 'boots into the new room');
	assert.strictEqual(el('cg-password').value, '', 'the room password is cleared from the form');
	const joined = [];
	sandbox.Module.dxxWebConnectServer = (u) => { joined.push(u); return true; };
	sandbox.Module.postRun[0]();
	assert.deepStrictEqual(joined, ['wss://play.test/ws/game/room-ab12cd34?token=room-tok']);
}

async function createFailureScenario() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	const {sandbox, el, scripts, stub, replies, settle: wait, store} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'Lab Arena';
	replies.rooms = () => ({status: 429, body: {error: 'you already have the maximum number of rooms'}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(el('cg-error').text, 'you already have the maximum number of rooms', 'the gateway message shows inline');
	assert.strictEqual(scripts.length, 0, 'a failed create never boots the engine');
	assert.ok(stub.exits >= 1, 'fullscreen released after a failed create');
	assert.strictEqual(el('cg-submit').disabled, false, 'the submit button is usable again');

	// Open room: no token, so the plain URL is used.
	replies.rooms = () => ({status: 200, body: {id: 'room-open1', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-open1', password_required: false}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(scripts.length, 1, 'open room boots');
	const joined = [];
	sandbox.Module.dxxWebConnectServer = (u) => { joined.push(u); return true; };
	sandbox.Module.postRun[0]();
	assert.deepStrictEqual(joined, ['wss://play.test/ws/game/room-open1'], 'no token for an open room');
}

// /singleplayer opens on the Singleplayer tab, whose launcher boots the game without joining a server.
async function singleplayerScenarios() {
	const mp = makeShell(BASE_CFG);
	await mp.settle();
	assert.ok(!mp.el('body').classes.has('sp-page'), '/ opens on the server browser');

	for (const windowed of [false, true]) {
		const shell = makeShell(BASE_CFG, '/singleplayer');
		const {sandbox, el, scripts, stub, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		assert.ok(el('body').classes.has('sp-page'), '/singleplayer shows the singleplayer page');
		el(windowed ? 'launch-windowed' : 'launch-fullscreen').listeners.click();
		assert.strictEqual(scripts.length, 1, 'a launch button boots the engine');
		assert.strictEqual(stub.fullscreen, windowed ? 0 : 1, 'Start Fullscreen requests fullscreen, Start Windowed does not');
		const joined = [];
		sandbox.Module.dxxWebConnectServer = (u) => { joined.push(u); return true; };
		sandbox.Module.postRun[0]();
		assert.deepStrictEqual(joined, [], 'Singleplayer joins no server');
	}
}

// Without the game's data files, every Start, Join and Create Game control is disabled.
async function dataGateScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/singleplayer', false);
	const {sandbox, el, scripts, have, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	for (const id of ['launch-fullscreen', 'launch-windowed', 'btn-create'])
		assert.strictEqual(el(id).disabled, true, id + ' is disabled without game data');
	assert.strictEqual(joinButton(shell, 'Open Arena').disabled, true, 'Join is disabled without game data');
	assert.strictEqual(scripts.length, 0, 'nothing booted');

	have.data = true;
	await sandbox.DxxShell.refreshData();
	for (const id of ['launch-fullscreen', 'launch-windowed'])
		assert.strictEqual(el(id).disabled, false, id + ' is enabled once the data is downloaded');
	assert.strictEqual(el('btn-create').disabled, false, 'Create Game is enabled once the data is downloaded');
	assert.strictEqual(joinButton(shell, 'Open Arena').disabled, false, 'Join is enabled once the data is downloaded');
}

// Without a valid callsign, Join and Create Game open the "Enter a Callsign!" modal instead of doing anything.
async function callsignPromptScenarios() {
	for (const callsign of [null, 'A']) {
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		const {el, scripts, stub, store, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		if (callsign === null)
			store.delete('dxx.callsign');
		else
			store.set('dxx.callsign', callsign);
		assert.strictEqual(joinButton(shell, 'Open Arena').disabled, false, 'Join stays clickable without a callsign');
		assert.strictEqual(el('btn-create').disabled, false, 'Create Game stays clickable without a callsign');

		joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
		assert.strictEqual(el('callsign-modal').hidden, false, 'Join opens the callsign modal (' + callsign + ')');
		assert.strictEqual(scripts.length, 0, 'nothing boots without a callsign');
		assert.strictEqual(stub.fullscreen, 0, 'no fullscreen without a callsign');
		el('cs-ok').listeners.click();
		assert.strictEqual(el('callsign-modal').hidden, true, 'OK closes the callsign modal');

		el('btn-create').listeners.click();
		assert.strictEqual(el('callsign-modal').hidden, false, 'Create Game opens the callsign modal (' + callsign + ')');
		assert.strictEqual(el('create-modal').hidden, true, 'the create form does not open without a callsign');
		el('cs-ok').listeners.click();

		store.set('dxx.callsign', 'Ace');
		el('btn-create').listeners.click();
		assert.strictEqual(el('callsign-modal').hidden, true, 'no prompt with a callsign');
		assert.strictEqual(el('create-modal').hidden, false, 'the create form opens with a callsign');
		el('create-modal').hidden = true;
		joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
		assert.strictEqual(scripts.length, 1, 'Join boots with a callsign');
	}
}

async function run() {
	await passwordScenarios();
	await createScenarios();
	await createFailureScenario();
	await singleplayerScenarios();
	await dataGateScenarios();
	await callsignPromptScenarios();
	console.log('play_join_test.js ok');
}

module.exports = {run};
