// Join passwords and Create Game in the Web Shell, loaded against a stubbed DOM
// and a scripted gateway.  Each scenario gets a fresh sandbox because one boot
// cannot be undone.  Nothing touches a real window, pointer lock, fullscreen,
// keyboard lock or audio device.  play_shell_test.js runs this via run().
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {fileBytes} = require('./game_data_fixture.js');
const vm = require('vm');

const read = (f) => fs.readFileSync(path.join(__dirname, 'play', f), 'utf8');
const SHELL_FILES = ['missions.js', 'map_parser.js', 'map_preview.js', 'zip.js', 'shareware.js', 'vote.js', 'browser.js', 'settings.js', 'touch_controls.js', 'shell.js'];
const settle = () => new Promise((r) => setTimeout(r, 5));
const MIB = 1048576;
const CHAT_TS = new Date(2026, 11, 9, 14, 37).getTime();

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
	get textContent() { return this.text + this.children.map((child) => child.textContent).join(''); }
	set textContent(v) { this.text = String(v); this.children = []; }
	addEventListener(n, f) { this.listeners[n] = f; }
	setAttribute(k, v) { this.attrs[k] = v; }
	appendChild(c) {
		if (c.parentNode) c.parentNode.children.splice(c.parentNode.children.indexOf(c), 1);
		c.parentNode = this; this.children.push(c); return c;
	}
	insertBefore(c, ref) {
		if (c.parentNode) c.parentNode.children.splice(c.parentNode.children.indexOf(c), 1);
		c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1;
		if (i < 0) this.children.push(c); else this.children.splice(i, 0, c);
		return c;
	}
	get firstChild() { return this.children[0] || null; }
	get lastElementChild() { return this.children[this.children.length - 1] || null; }
	get lastChild() { return this.children[this.children.length - 1] || null; }
	append(...cs) { cs.forEach((c) => this.children.push(c)); }
	add(o) { this.options.push(o); }
	remove(i) { this.options.splice(i, 1); }
	focus() {}
	select() { this.selected = true; }
	querySelector(sel) { return all(this, sel)[0] || null; }
	querySelectorAll(sel) { return all(this, sel); }
}

const matches = (node, sel) => {
	if (sel === '[data-bitmap]') return node.dataset.bitmap !== undefined;
	if (sel === '.modal-close') return node.classes.has('modal-close');
	if (sel === '.game-tab') return node.classes.has('game-tab');
	if (sel === '.mode-tab') return node.classes.has('mode-tab');
	if (sel === '.set-tab') return node.classes.has('set-tab');
	return false;
};
const descend = (node, out = []) => { for (const c of node.children) { out.push(c); descend(c, out); } return out; };
const all = (root, sel) => descend(root).filter((c) => matches(c, sel));

// Builds a shell in its own sandbox.  cfg is the /api/web-config reply.
function makeShell(cfg, pathname, data, search, beforeShell) {
	const els = {};
	const el = (id) => els[id] || (els[id] = new El(id));
	// The lobby's bottom row, in index.html order, so renderLobby can reorder it.
for (const id of ['lb-fullscreen', 'lb-rejoin', 'lb-start', 'lb-settings', 'lb-cancel', 'lb-leave']) el('lb-actions').appendChild(el(id));
	el('multiplayer-tab').classes.add('mode-tab');
	el('multiplayer-tab').dataset.mode = 'multiplayer';
	const net = [];
	const scripts = [];
	const navigation = [];
	// Pilots have a callsign unless a test removes it.
	const store = new Map([['dxx.callsign', 'Ace']]);
	const stub = {fullscreen: 0, exits: 0, kbdLocks: 0, kbdUnlocks: 0};
	const replies = {auth: () => ({status: 200, body: {token: 'tok-1'}}), rooms: () => ({status: 200, body: {}}),
		lobby: () => ({status: 200, body: {}}), joinCheck: () => ({status: 200, body: {admitted: true}}),
		hostToken: () => ({status: 200, body: {token: 'host-join-tok'}})};
	// Tab-scoped storage for room credentials.
	const session = new Map();
	const hostTokenCalls = [];
	const SERVERS = [
		{id: 'open', name: 'Open Arena', game: 'd2x', mode: 'Anarchy', online: true, shareware: false, ws_url: '/ws/game/open', players: 0, max_players: 8, player_list: []},
		{id: 'vault', name: 'Vault', game: 'd2x', mode: 'Anarchy', online: true, shareware: true, ws_url: '/ws/game/vault', players: 1, max_players: 8, password_required: true, player_list: []},
		{id: 'live-blocked', name: 'Live Blocked', game: 'd2x', mode: 'Anarchy', state: 'playing', online: true, shareware: false,
			ws_url: '/ws/game/live-blocked', players: 2, max_players: 8, allow_join_in_progress: false, player_list: []},
		{id: 'room-open', name: 'Lobby Open', game: 'd2x', mode: 'anarchy', state: 'lobby', online: true, shareware: false, ws_url: '/ws/lobby/room-open', players: 1, max_players: 4, player_list: [{slot: 1, name: 'Host'}]},
		{id: 'room-vault', name: 'Lobby Vault', game: 'd2x', mode: 'anarchy', state: 'lobby', online: true, shareware: false, password_required: true, ws_url: '/ws/lobby/room-vault', players: 0, max_players: 4, player_list: []},
		{id: 'teams', name: 'Team Arena', game: 'd2x', mode: 'team_anarchy', online: true, players: 3, max_players: 8,
			team_counts: {blue: 2, red: 1}, player_list: []},
	];
	// Every WebSocket the page opens, for the lobby scenarios to drive.
	const sockets = [];
	const streams = [];
	const reply = (r) => ({ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body});
	const sandbox = {
		console, setTimeout: (fn, ms) => ms >= 15000 ? setTimeout(fn, ms).unref() : setTimeout(fn, ms),
		clearTimeout, performance: {now: () => 0},
		addEventListener: () => {},
		URLSearchParams, crypto: require('crypto').webcrypto, indexedDB: undefined,
		location: {search: search || '?game=d2', pathname: pathname || '/', hash: '', protocol: 'https:', host: 'play.test',
			reload() { navigation.push(['reload']); }, assign(url) { navigation.push(['assign', url]); }},
		history: {replaceState(state, title, url) { navigation.push(['replace', url]); }, pushState() {}},
		localStorage: {getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v))},
		sessionStorage: {getItem: (k) => (session.has(k) ? session.get(k) : null), setItem: (k, v) => session.set(k, String(v)),
			removeItem: (k) => session.delete(k)},
		Option: function (text, value) { return {text: text, value: value}; },
		AudioContext: function () { this.resume = () => Promise.resolve(); },
		navigator: {keyboard: {lock: () => { stub.kbdLocks++; return Promise.resolve(); }, unlock: () => { stub.kbdUnlocks++; }}},
	};
	const docListeners = {};
	sandbox.document = {
		title: '', getElementById: el, createElement: (t) => new El('new' + net.length + '-' + scripts.length, t),
			createTextNode: (t) => { const n = new El('text', '#text'); n.text = String(t); return n; },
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
		if (/\/api\/servers\/[^/]+\/auth$/.test(url)) return reply(await replies.auth(body));
		if (/\/api\/servers\/[^/]+\/join-check$/.test(url)) return reply(await replies.joinCheck(url, opts));
		if (/^\/api\/servers\/[^/]+$/.test(url)) {
			const id = decodeURIComponent(url.split('/').pop());
			const found = SERVERS.find((s) => s.id === id);
			return found ? reply({status: 200, body: found}) : reply({status: 404, body: {error: 'unknown server'}});
		}
		if (url === '/api/rooms') return reply(await replies.rooms(body));
		if (/^\/api\/rooms\/[^/]+\/host-token$/.test(url)) {
			hostTokenCalls.push({url, token: opts.headers && opts.headers['X-Host-Token'], method: opts.method});
			return reply(await replies.hostToken(url, opts));
		}
		if (/^\/api\/rooms\/[^/]+(\/(start|start\/cancel|kick|close|balance-teams|auto-balance))?$/.test(url)) return reply(await replies.lobby(url, opts, body));
		return reply({status: 404, body: {error: 'not found'}});
	};
	sandbox.WebSocket = fakeSocketClass(sockets);
	sandbox.EventSource = class {
		constructor(url) {
			this.url = url; this.handlers = {}; this.readyState = 0;
			streams.push(this);
		}
		addEventListener(type, handler) {
			this.handlers[type] = handler;
			if (type === 'servers')
				queueMicrotask(() => { if (this.readyState !== 2) this.emit(type, {servers: SERVERS}); });
		}
		emit(type, listing) {
			this.readyState = 1;
			this.handlers[type]({data: JSON.stringify(listing)});
		}
		drop() { this.readyState = 0; this.onerror(); }
		close() { this.readyState = 2; }
	};
	sandbox.window = sandbox;
	sandbox.window.fetch = sandbox.fetch;
	sandbox.window.indexedDB = undefined;
	vm.createContext(sandbox);
	// The data check reads IndexedDB; here retail data for both games is present unless a test says otherwise.
	const have = {data: data !== false};
	for (const f of SHELL_FILES) {
		if (f === 'shell.js' && beforeShell)
			beforeShell(sandbox);
		vm.runInContext(read(f), sandbox, {filename: f});
		if (f === 'shareware.js') {
			// The cached files (name and byte length pairs, with the header each name starts with): retail for both games unless
			// a test sets have.files.
			sandbox.DxxShareware.cachedFiles = async (idb, game) => (have.hold && await have.hold, new Map((have.files || (have.data ? RETAIL_CACHE : [])).map(([n, size]) =>
				[n, {size, problem: sandbox.DxxShareware.fileProblem(game, n, size, fileBytes(n, size))}])));
		}
	}
	el('play-surface').requestFullscreen = () => { stub.fullscreen++; sandbox.document.fullscreenElement = el('play-surface'); return Promise.resolve(); };
	// index.html checks "Wait in lobby until I click Start" by default.
	el('cg-lobby').checked = true;
	return {sandbox, el, net, scripts, stub, replies, docListeners, store, have, sockets, streams, servers: SERVERS, session, hostTokenCalls, navigation, settle: async () => { await settle(); await settle(); }};
}

// A WebSocket stand-in.  The scenario opens it, sends it events and reads what the page sent; nothing real connects.
function fakeSocketClass(sockets) {
	return class FakeWS {
		constructor(url) {
			this.url = url; this.sent = []; this.readyState = 0; this.closedWith = null;
			sockets.push(this);
		}
		send(data) { this.sent.push(JSON.parse(data)); }
		close(code, reason) { this.readyState = 3; this.closedWith = {code, reason}; }
		open() { this.readyState = 1; this.onopen(); }
		receive(ev) { this.onmessage({data: JSON.stringify(ev)}); }
		drop() { this.readyState = 3; this.onclose(); }
	};
}

// Cells: name, mode, map, players, Join.  There is no spectator column.
const rowFor = (shell, name) => shell.el('server-body').children.find((tr) => tr.children.length === 5 && tr.children[0].text === name);
const joinButton = (shell, name) => rowFor(shell, name).children[4].children[0];
const hasLock = (td) => td.children.some((c) => c.classes.has('lock'));

const ROOMS = {
	d1: {modes: ['anarchy', 'coop', 'team_anarchy'], browser_retail: true, default_mission: 'Built-in Campaign', default_levels: 7, missions: []},
	d2: {modes: ['anarchy', 'capture_flag', 'coop', 'hoard', 'team_anarchy'], browser_retail: true, default_mission: 'Built-in Campaign', default_levels: 24,
		missions: [{slug: 'adak', title: 'Adak', levels: 4}, {slug: 'stadium', title: 'Stadium', levels: 1}]},
};
const MIB_J = 1048576;
// Retail files for both games, as a browser holds them after a .zip install: the data gate passes for each.
const RETAIL_CACHE = [['descent.hog', 9 * MIB_J], ['descent.pig', 4 * MIB_J]]
	.concat(['descent2.hog', 'descent2.ham', 'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig', 'descent2.s22'].map((n) => [n, 4096]));
const BASE_CFG = {game_base: '/game'};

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
	assert.strictEqual(stub.fullscreen, 0, 'a wrong password never requests fullscreen, so nothing flashes');
	assert.strictEqual(stub.exits, 0, 'and there is no fullscreen to leave');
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

	// Right password: the join boots with the single-use token in the query string and the field is cleared.
	// Fullscreen is requested only once the server has accepted the password, never while it is pending.
	el('pw-input').value = 'open-sesame';
	const requestsBefore = stub.fullscreen;
	let answer;
	replies.auth = () => new Promise((r) => { answer = r; });
	const pending = el('pw-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(stub.fullscreen, requestsBefore, 'no fullscreen while the password is being checked');
	answer({status: 200, body: {token: 'tok-1'}});
	await pending;
	await wait();
	assert.strictEqual(stub.fullscreen, requestsBefore + 1, 'fullscreen requested once the password is accepted');
	assert.strictEqual(scripts.length, 1, 'the engine boots after the right password');
	assert.strictEqual(el('pw-input').value, '', 'the password field is cleared on success');
	assert.strictEqual(el('password-modal').hidden, true, 'the modal closes when the game starts');
	const M = sandbox.Module;
	const joined = [];
	const names = [];
	M.dxxWebConnectServer = (u, callsign, name) => { joined.push(u); names.push(name); return true; };
	M.postRun[0]();
	assert.deepStrictEqual(joined, ['wss://play.test/ws/game/vault?token=tok-1'], 'tokenized WebSocket join');
	assert.deepStrictEqual(names, ['Vault'], "the game's join screen is told the server name");
	assert.ok(M.arguments.includes('-notitles') && M.arguments.includes('-nomovies'), 'a password join skips intros');
}

// Clicking Join on a live match with join-in-progress off is not blocked
// locally (a rostered player must be able to reclaim a slot): the gateway's
// join-check answers, and a refusal shows its "wait for the next round"
// message instead of booting the engine.
async function liveJoinCheckScenario() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: false}));
	const {el, scripts, replies, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	replies.joinCheck = () => ({status: 409, body: {error: 'this match is in progress; wait for the next round'}});
	joinButton(shell, 'Live Blocked').listeners.click({stopPropagation() {}});
	await wait();
	assert.strictEqual(scripts.length, 0, 'a refused newcomer does not boot the engine');
	assert.strictEqual(el('notice-modal').hidden, false, 'the refusal opens the notice modal');
	assert.ok(/wait for the next round/.test(el('notice-text').textContent), el('notice-text').textContent);

	// A rostered player is admitted by the same check and boots normally.
	replies.joinCheck = () => ({status: 200, body: {admitted: true}});
	joinButton(shell, 'Live Blocked').listeners.click({stopPropagation() {}});
	await wait();
	assert.strictEqual(scripts.length, 1, 'a rostered player still joins the live match');
}

// The engine loads through the content-hashed URLs the gateway publishes in game_assets (script and .wasm via
// locateFile); a gateway without game_assets leaves the plain paths, so an old gateway keeps working.
async function gameAssetScenarios() {
	const assets = {d2: {js: '/game/d2x-rebirth/d2x-rebirth.js?v=aaaaaaaaaaaa', wasm: '/game/d2x-rebirth/d2x-rebirth.wasm?v=bbbbbbbbbbbb'}};
	for (const withAssets of [true, false]) {
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: false}, withAssets ? {game_assets: assets} : {}));
		const {scripts, replies, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		replies.joinCheck = () => ({status: 200, body: {admitted: true}});
		joinButton(shell, 'Live Blocked').listeners.click({stopPropagation() {}});
		await wait();
		assert.strictEqual(scripts.length, 1, 'the engine boots');
		const loc = shell.sandbox.Module.locateFile;
		if (withAssets) {
			assert.strictEqual(scripts[0].src, assets.d2.js, 'the hashed engine script is loaded');
			assert.strictEqual(loc('d2x-rebirth.wasm', '/game/d2x-rebirth/'), assets.d2.wasm, 'the hashed .wasm is fetched');
		} else {
			assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js', 'no game_assets: the plain script path');
			assert.strictEqual(loc('d2x-rebirth.wasm', '/game/d2x-rebirth/'), '/game/d2x-rebirth/d2x-rebirth.wasm', 'no game_assets: Emscripten default .wasm path');
		}
		assert.strictEqual(loc('other.data', '/p/'), '/p/other.data', 'other files keep the default location');
	}
}

async function createScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	const {sandbox, el, net, scripts, stub, replies, settle: wait, store} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));

	assert.strictEqual(el('btn-create').hidden, false, 'Create Game shown when rooms are enabled');
	const openRow = rowFor(shell, 'Open Arena');
	assert.ok(!openRow.children[0].children.some((c) => c.text === 'Retail'), 'the server browser has no Retail pill');
	assert.ok(rowFor(shell, 'Vault').children[0].children.some((c) => c.text === 'Shareware'), 'server browser identifies shareware servers');
	el('btn-create').listeners.click();
	assert.strictEqual(el('create-modal').hidden, false, 'Create Game modal opens');
	const modes = el('cg-mode').options.map((o) => o.value);
	assert.deepStrictEqual(modes, ['anarchy', 'capture_flag', 'coop', 'hoard', 'team_anarchy'], 'modes come from the gateway');
	assert.strictEqual(el('cg-players').options.length, 7, 'players 2 to 8');
	assert.strictEqual(el('cg-players').value, '8');
	assert.strictEqual(el('cg-name').value, "Ace's Game", 'the server name defaults to the callsign plus Game');
	el('cg-cancel').listeners.click();
	assert.strictEqual(el('create-modal').hidden, true, 'Cancel closes Create Game');
	el('btn-create').listeners.click();
	assert.strictEqual(el('cg-name').selected, true, 'the default name is selected so typing replaces it');
	// A long callsign still respects the name field's 32-character limit.
	store.set('dxx.callsign', 'Ace Pilot Number One');
	el('btn-create').listeners.click();
	assert.strictEqual(el('cg-name').value, "Ace Pilot Number One's Game", 'the default follows the current callsign');
	assert.ok(el('cg-name').value.length <= 32, 'the default name fits the field limit');
	store.set('dxx.callsign', 'Ace');
	el('btn-create').listeners.click();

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

	// A passworded room that starts at once (the wait-in-lobby box unchecked): the request carries the settings, the reply carries a token.
	el('cg-lobby').checked = false;
	el('cg-name').value = '  Lab Arena  ';
	el('cg-mode').value = 'hoard';
	el('cg-players').value = '4';
	el('cg-kills').value = '15';
	el('cg-time').value = '10';
	el('cg-password').value = 'sesame';
	let answer;
	replies.rooms = () => new Promise((r) => { answer = r; });
	const pending = el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(stub.fullscreen, 0, 'no fullscreen while the room is being created');
	answer({status: 200, body: {id: 'room-ab12cd34', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-ab12cd34', password_required: true, token: 'room-tok', host_token: 'host-tok'}});
	await pending;
	await wait();
	assert.strictEqual(stub.fullscreen, 1, 'fullscreen requested once the room is accepted');
	const post = net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(post.method, 'POST');
	assert.deepStrictEqual(post.body, {game: 'd2', name: 'Lab Arena', mode: 'hoard', mission: '', level: 1, max_players: 4, kill_goal: 15, time_limit: 10, password: 'sesame', wait_in_lobby: false, allow_join_in_progress: true, team_damage: true});
	assert.strictEqual(scripts.length, 1, 'boots into the new room');
	assert.strictEqual(el('cg-password').value, '', 'the room password is cleared from the form');
	const joined = [];
	sandbox.Module.dxxWebConnectServer = (u) => { joined.push(u); return true; };
	sandbox.Module.postRun[0]();
	assert.deepStrictEqual(joined, ['wss://play.test/ws/game/room-ab12cd34?token=room-tok']);

	// A room creator gets no in-game map control: the live match's map is only changed from the admin console.
	assert.ok(!net.some((c) => /switch-map/.test(c.url)), 'the client never calls switch-map');
}

async function sharewareRoomCreateIsBlocked() {
	const rooms = {d2: Object.assign({}, ROOMS.d2, {browser_retail: false})};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms}));
	const {el, net, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	assert.strictEqual(el('create-modal').hidden, true, 'retail-only browser cannot create on a shareware-backed deployment');
	assert.strictEqual(el('data-modal').hidden, false, 'shareware deployment explains the retail requirement');
	assert.ok(/requires retail game data/.test(el('data-detail').text));
	assert.strictEqual(net.filter((c) => c.url === '/api/rooms').length, 0, 'shareware-backed Create Game does not submit');
}

// The Map / Mission list is alphabetical by name (case ignored, numbers in order), with the built-in campaign first.
async function missionOrderScenario() {
	const rooms = {d2: Object.assign({}, ROOMS.d2, {missions: [{slug: 'z', title: 'Zeta', levels: 1}, {slug: 'b10', title: 'Base 10', levels: 1},
		{slug: 'a', title: 'alpha', levels: 1}, {slug: 'b2', title: 'Base 2', levels: 1}, {slug: 'c', title: 'Charlie', levels: 1}]})};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms}));
	const {el, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	assert.deepStrictEqual(el('cg-mission').options.map((o) => o.text), ['Built-in Campaign', 'alpha', 'Base 2', 'Base 10', 'Charlie', 'Zeta'],
		'missions are alphabetical after the built-in campaign');
}

// Create Game opens on Athena when the catalog has it (Descent 2's athena2), in whichever pack holds it.
async function defaultMissionScenario() {
	const rooms = {d2: Object.assign({}, ROOMS.d2, {missions: [{slug: 'adak', title: 'Adak', levels: 4, pack: 'default'},
		{slug: 'athena2', title: 'Athena 2', levels: 3, pack: 'allmissions'}]})};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms}));
	const {el, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	assert.strictEqual(el('cg-mission').value, 'athena2', 'Create Game defaults to Athena');
	assert.strictEqual(el('cg-pack').value, 'allmissions', 'the pack that holds Athena is selected');
	assert.strictEqual(el('cg-level').options.length, 3, 'its levels are offered');
}

// Create Game's Map / Mission picker: the built-in campaign first, then each catalog mission.  Starting Level follows the
// chosen mission's level count (hidden for a one-level mission), and {mission, level} reach POST /api/rooms.
async function missionPickerScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	const {el, net, scripts, replies, store, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	const levelValues = () => el('cg-level').options.map((o) => o.value);
	const pickMission = (slug) => { el('cg-mission').value = slug; el('cg-mission').listeners.change(); };

	el('btn-create').listeners.click();
	assert.deepStrictEqual(el('cg-mission').options.map((o) => [o.text, o.value]),
		[['Built-in Campaign', ''], ['Adak', 'adak'], ['Stadium', 'stadium']], 'the built-in campaign leads the catalog missions');
	assert.strictEqual(el('cg-mission').value, '', 'the built-in campaign is chosen by default');
	assert.strictEqual(levelValues().length, 24, 'the built-in Descent 2 campaign has 24 levels');
	assert.strictEqual(el('cg-level').options[0].text, 'Level 1', 'levels are labelled');
	assert.strictEqual(el('cg-level-row').hidden, false, 'a multi-level campaign shows Starting Level');

	pickMission('adak');
	assert.deepStrictEqual(levelValues(), ['1', '2', '3', '4'], 'Adak offers levels 1 to 4');
	assert.strictEqual(el('cg-level').options[3].text, 'Level 4');
	assert.strictEqual(el('cg-level-row').hidden, false);

	pickMission('stadium');
	assert.deepStrictEqual(levelValues(), ['1'], 'a one-level mission offers only level 1');
	assert.strictEqual(el('cg-level').value, '1');
	assert.strictEqual(el('cg-level-row').hidden, true, 'a one-level mission hides Starting Level');

	// Submit Adak at level 3: the body carries the slug and the level.
	pickMission('adak');
	el('cg-level').value = '3';
	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'Lab Arena';
	el('cg-mode').value = 'anarchy';
	replies.rooms = () => ({status: 200, body: {id: 'room-m1', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-m1', password_required: false}});
	el('cg-lobby').checked = false;
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	const post = net.filter((c) => c.url === '/api/rooms').pop();
	assert.deepStrictEqual(post.body, {game: 'd2', name: 'Lab Arena', mode: 'anarchy', mission: 'adak', level: 3,
		max_players: 8, kill_goal: 20, time_limit: 0, password: '', wait_in_lobby: false, allow_join_in_progress: true, team_damage: true}, 'the mission and starting level are sent');
	assert.strictEqual(scripts.length, 1, 'boots into the room at the chosen level');

	// The built-in campaign at its last level: an empty mission and level 24.
	const builtin = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	await builtin.settle();
	await new Promise((r) => setTimeout(r, 20));
	builtin.el('btn-create').listeners.click();
	builtin.store.set('dxx.callsign', 'Ace');
	builtin.el('cg-name').value = 'Campaign Run';
	builtin.el('cg-mode').value = 'coop';
	builtin.el('cg-level').value = '24';
	builtin.replies.rooms = () => ({status: 200, body: {id: 'room-c24', name: 'Campaign Run', game: 'd2x', ws_url: '/ws/game/room-c24', password_required: false}});
	await builtin.el('create-form').listeners.submit({preventDefault() {}});
	await builtin.settle();
	const campaign = builtin.net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(campaign.body.mission, '', 'the built-in campaign sends an empty mission');
	assert.strictEqual(campaign.body.level, 24, 'and its last level');

	// Switching to a different game refreshes the picker from that game's options.
	shell.sandbox.DxxShell.closeModals();
	shell.sandbox.DxxShell.setGame('d1');
	await wait();
	el('btn-create').listeners.click();
	assert.deepStrictEqual(el('cg-mission').options.map((o) => o.value), [''], 'D1 has no catalog missions here');
	assert.strictEqual(levelValues().length, 7, 'D1 shareware built-in campaign has 7 levels');

	// Empty catalogs have historically serialized as null. The built-in campaign must still open and submit.
	const empty = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: {d2: {
		modes: ['anarchy'], browser_retail: true, default_mission: 'Built-in Campaign', default_levels: 3, missions: null,
	}}}));
	await empty.settle();
	await new Promise((r) => setTimeout(r, 20));
	empty.el('btn-create').listeners.click();
	assert.deepStrictEqual(empty.el('cg-mission').options.map((o) => [o.text, o.value]), [['Built-in Campaign', '']], 'null catalog leaves the campaign selectable');
	empty.el('cg-name').value = 'Empty Catalog';
	empty.el('cg-mode').value = 'anarchy';
	empty.replies.rooms = () => ({status: 200, body: {id: 'room-empty', name: 'Empty Catalog', game: 'd2x', ws_url: '/ws/game/room-empty'}});
	await empty.el('create-form').listeners.submit({preventDefault() {}});
	await empty.settle();
	const emptyPost = empty.net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(emptyPost.body.mission, '', 'empty catalog submits the built-in campaign');
	assert.strictEqual(emptyPost.body.level, 1, 'empty catalog defaults to level 1');
}

// An anarchy-only mission disables Cooperative in the Mode picker. A Cooperative choice falls back to Anarchy,
// and a normal mission enables it again.
async function anarchyOnlyModeScenario() {
	const rooms = {d2: Object.assign({}, ROOMS.d2, {missions: [{slug: 'brawl', title: 'Brawl', levels: 2, anarchy_only: true}, {slug: 'adak', title: 'Adak', levels: 4}]})};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms}));
	const {el, net, replies, store, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	const coopOption = () => el('cg-mode').options.find((o) => o.value === 'coop');
	const pickMission = (slug) => { el('cg-mission').value = slug; el('cg-mission').listeners.change(); };

	el('btn-create').listeners.click();
	assert.strictEqual(coopOption().disabled, false, 'Cooperative is open for the built-in campaign');
	el('cg-mode').value = 'coop';
	pickMission('brawl');
	assert.strictEqual(coopOption().disabled, true, 'an anarchy-only mission disables Cooperative');
	assert.strictEqual(el('cg-mode').value, 'anarchy', 'a Cooperative choice falls back to Anarchy');
	pickMission('adak');
	assert.strictEqual(coopOption().disabled, false, 'a normal mission enables Cooperative again');

	pickMission('brawl');
	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'Brawl Pit';
	replies.rooms = () => ({status: 200, body: {id: 'room-b1', name: 'Brawl Pit', game: 'd2x', ws_url: '/ws/game/room-b1', password_required: false}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	const post = net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(post.body.mission, 'brawl', 'the anarchy-only mission is sent');
	assert.strictEqual(post.body.mode, 'anarchy', 'and never in Cooperative');
}

async function createFailureScenario() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
	const {sandbox, el, scripts, stub, replies, settle: wait, store} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'Lab Arena';
	el('cg-lobby').checked = false; // a room that starts at once: the path that fullscreen and boot cover
	replies.rooms = () => ({status: 429, body: {error: 'you already have the maximum number of rooms'}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	assert.strictEqual(el('cg-error').text, 'you already have the maximum number of rooms', 'the gateway message shows inline');
	assert.strictEqual(scripts.length, 0, 'a failed create never boots the engine');
	assert.strictEqual(stub.fullscreen, 0, 'a failed create never requests fullscreen');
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

// Without the game's data files, Start, Join and Create Game stay clickable and open Game Data instead of booting.
async function dataGateScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/singleplayer', false);
	const {sandbox, el, scripts, store, have, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	for (const id of ['launch-fullscreen', 'launch-windowed', 'btn-create'])
		assert.strictEqual(el(id).disabled, false, id + ' stays clickable without game data');
	el('launch-fullscreen').listeners.click();
	assert.strictEqual(el('data-modal').hidden, false, 'Start opens Game Data without data');
	assert.strictEqual(scripts.length, 0, 'nothing boots without game data');
	sandbox.DxxShell.closeModals();

	el('multiplayer-tab').listeners.click();
	await wait();
	assert.strictEqual(joinButton(shell, 'Open Arena').disabled, false, 'Join stays clickable without game data');
	el('btn-create').listeners.click();
	assert.strictEqual(el('data-modal').hidden, false, 'Create Game opens Game Data without data');
	assert.strictEqual(el('create-modal').hidden, true, 'the create form does not open without data');
	sandbox.DxxShell.closeModals();

	store.delete('dxx.callsign');
	joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
	assert.strictEqual(el('data-modal').hidden, false, 'Join opens Game Data without data');
	assert.strictEqual(el('callsign-modal').hidden, true, 'Game Data comes before the callsign prompt');
	assert.strictEqual(scripts.length, 0, 'nothing booted');
	assert.ok(!shell.net.some((n) => n.url.startsWith('/shareware/')), 'no shareware download behind the modal');

	// Once the data is cached, the same Join boots.
	have.data = true;
	await sandbox.DxxShell.refreshData();
	sandbox.DxxShell.closeModals();
	store.set('dxx.callsign', 'Ace');
	joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
	assert.strictEqual(scripts.length, 1, 'Join boots once game data is cached');
}

// No game data: Start opens the Game Data modal and never boots or downloads; ?autostart does the same.
async function missingDataScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG), '/singleplayer', false);
	const {sandbox, el, scripts, net, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	sandbox.DxxShell.start(false, '');
	assert.strictEqual(el('data-modal').hidden, false, 'Start opens the Game Data modal');
	assert.strictEqual(el('data-detail').text, 'Load your Descent 2 game data first.', 'the modal says why');
	assert.strictEqual(scripts.length, 0, 'nothing boots without game data');
	assert.ok(!net.some((n) => n.url.startsWith('/shareware/')), 'no shareware download behind the modal');

	const auto = makeShell(Object.assign({}, BASE_CFG), '/', false, '?game=d2&autostart');
	await auto.settle();
	await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(auto.el('data-modal').hidden, false, 'autostart without game data opens Game Data');
	assert.strictEqual(auto.scripts.length, 0, 'autostart does not boot without game data');
	assert.ok(!auto.net.some((n) => n.url.startsWith('/shareware/')), 'autostart does not download the shareware');
}

// ?autostart waits for the cache read: with retail cached it boots (D1 and D2), and the engine gets no data files.
async function autostartScenarios() {
	const d1 = makeShell(Object.assign({}, BASE_CFG), '/', true, '?game=d1&autostart');
	d1.have.files = [['descent.hog', 9 * MIB], ['descent.pig', 4 * MIB_J]];
	await d1.settle();
	await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(d1.scripts.length, 1, 'autostart with cached D1 retail boots');
	assert.ok(Array.isArray(d1.sandbox.Module.dxxDataFiles) && d1.sandbox.Module.dxxDataFiles.length === 0, 'the engine gets no data files');
	assert.strictEqual(d1.el('data-modal').hidden, true, 'Game Data stays closed once booted');
	// A Singleplayer launch resolves the same pilot identity Settings and Pilot
	// Data use, so an imported .plx/.plr is the profile the engine opens.
	assert.ok(d1.sandbox.Module.arguments.includes('-pilot'), 'a Singleplayer launch names the pilot');
	assert.strictEqual(d1.sandbox.Module.arguments[d1.sandbox.Module.arguments.indexOf('-pilot') + 1], 'ace',
		'the stored callsign names the pilot');
	assert.ok(!d1.sandbox.Module.arguments.includes('-notitles'), 'Singleplayer keeps the intro screens');

	const d2 = makeShell(Object.assign({}, BASE_CFG), '/', true, '?game=d2&autostart');
	await d2.settle();
	await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(d2.scripts.length, 1, 'autostart with cached D2 retail boots');
}

// A demo-only cache is not playable: it opens Game Data with the reason on load, and Start, Join and Create Game
// open it again and boot nothing.  No shareware is fetched.
async function demoOnlyScenarios() {
	const shell = makeShell(Object.assign({}, BASE_CFG), '/singleplayer', false);
	const {sandbox, el, scripts, net, store, settle: wait} = shell;
	shell.have.files = [['d2demo.hog', 2292566], ['d2demo.ham', 1961015], ['d2demo.pig', 2800295]];
	sandbox.DxxShell.setGame('d2');
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	assert.strictEqual(el('data-status').text.split('.')[0], 'Retail Data Needed', 'the demo is not playable');
	assert.strictEqual(el('data-modal').hidden, false, 'Game Data opens with the reason');
	assert.ok(el('data-intro').text.startsWith('Retail Data Needed'), el('data-intro').text);
	sandbox.DxxShell.closeModals();
	sandbox.DxxShell.start(false, '');
	assert.strictEqual(el('data-modal').hidden, false, 'Start opens Game Data');
	assert.ok(el('data-detail').text.startsWith('Retail Data Needed: load your Descent 2 retail .zip first.'), el('data-detail').text);
	sandbox.DxxShell.closeModals();
	el('multiplayer-tab').listeners.click();
	await wait();
	store.set('dxx.callsign', 'Ace');
	await joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
	assert.strictEqual(el('data-modal').hidden, false, 'Join opens Game Data');
	assert.strictEqual(scripts.length, 0, 'nothing boots on a demo-only cache');
	assert.ok(!net.some((n) => n.url.startsWith('/shareware/')), 'the demo is never downloaded');
}

// The engine reads descent2.s22 by default: a D2 install whose only sound file is descent2.s11 boots with -sound11k.
async function soundFileScenarios() {
	const D2_OTHER = ['descent2.hog', 'descent2.ham', 'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig'];
	for (const [sound, flag] of [['descent2.s11', true], ['descent2.s22', false]]) {
		const shell = makeShell(Object.assign({}, BASE_CFG), '/singleplayer', true);
		shell.have.files = D2_OTHER.concat([sound]).map((n) => [n, 4096]);
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		shell.sandbox.DxxShell.start(false, '');
		assert.strictEqual(shell.scripts.length, 1, 'D2 retail with ' + sound + ' boots');
		assert.strictEqual(shell.sandbox.Module.arguments.includes('-sound11k'), flag, sound + ': -sound11k is ' + flag);
		assert.ok(shell.sandbox.Module.arguments.includes('-hogdir'), 'the data directory is still passed');
	}
}

// Without a valid callsign, Join and Create Game open the "Enter a Callsign!" modal instead of doing anything.
async function callsignPromptScenarios() {
	for (const callsign of [null, 'A']) {
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		const {sandbox, el, scripts, stub, store, settle: wait} = shell;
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
		// Cached game data is never fetched again by the engine, so it cannot be overwritten.
		assert.ok(Array.isArray(sandbox.Module.dxxDataFiles) && sandbox.Module.dxxDataFiles.length === 0, 'the engine gets no data files while game data is cached');
	}
}

// A password join or Create Game whose server answer arrives after another tab has cleared the game data: nothing boots,
// fullscreen is released and Game Data opens.  Once the data is back, the same join boots.
async function delayedAnswerScenarios() {
	const clearInOtherTab = async (shell) => {
		shell.have.files = [];
		await shell.sandbox.DxxShell.refreshData();
	};
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: false}));
		const {sandbox, el, scripts, stub, replies, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		joinButton(shell, 'Vault').listeners.click({stopPropagation() {}});
		el('pw-input').value = 'open-sesame';
		let answer;
		replies.auth = () => new Promise((r) => { answer = r; });
		const pending = el('pw-form').listeners.submit({preventDefault() {}});
		assert.strictEqual(stub.fullscreen, 0, 'no fullscreen while the password is checked');
		await wait();
		await clearInOtherTab(shell);
		answer({status: 200, body: {token: 'tok-late'}});
		await pending;
		await wait();
		assert.strictEqual(scripts.length, 0, 'a password join does not boot once its data is gone');
		assert.strictEqual(stub.fullscreen, 0, 'fullscreen is never requested for it');
		assert.strictEqual(el('password-modal').hidden, true, 'the password form closes');
		assert.strictEqual(el('data-modal').hidden, false, 'Game Data opens');
		assert.ok(/Load your Descent 2 game data first/.test(el('data-detail').text), el('data-detail').text);
		// The data is cached again: the same join now boots.
		shell.have.files = undefined;
		await sandbox.DxxShell.refreshData();
		replies.auth = () => ({status: 200, body: {token: 'tok-2'}});
		joinButton(shell, 'Vault').listeners.click({stopPropagation() {}});
		el('pw-input').value = 'open-sesame';
		await el('pw-form').listeners.submit({preventDefault() {}});
		await wait();
		assert.strictEqual(scripts.length, 1, 'the join boots once the data is back');
	}
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		const {el, scripts, stub, replies, net, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		el('btn-create').listeners.click();
		el('cg-name').value = 'Lab Arena';
		el('cg-lobby').checked = false;
		let answer;
		replies.rooms = () => new Promise((r) => { answer = r; });
		const pending = el('create-form').listeners.submit({preventDefault() {}});
		assert.strictEqual(stub.fullscreen, 0, 'no fullscreen while the room is created');
		await wait();
		await clearInOtherTab(shell);
		answer({status: 200, body: {id: 'room-late', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-late', password_required: false}});
		await pending;
		await wait();
		assert.strictEqual(net.filter((c) => c.url === '/api/rooms').length, 1, 'the room request itself was sent before the check');
		assert.strictEqual(scripts.length, 0, 'Create Game does not boot once its data is gone');
		assert.strictEqual(stub.fullscreen, 0, 'fullscreen is never requested for it');
		assert.strictEqual(el('data-modal').hidden, false, 'Game Data opens');
		assert.ok(/Load your Descent 2 game data first/.test(el('data-detail').text), el('data-detail').text);
	}
}

// An answer for a game the player has since left is obsolete: the other game's engine does not boot for it, and
// fullscreen is released.
async function switchedGameScenarios() {
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: false}));
		const {sandbox, el, scripts, stub, replies, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		joinButton(shell, 'Vault').listeners.click({stopPropagation() {}});
		el('pw-input').value = 'open-sesame';
		let answer;
		replies.auth = () => new Promise((r) => { answer = r; });
		const pending = el('pw-form').listeners.submit({preventDefault() {}});
		await wait();
		sandbox.DxxShell.setGame('d1');
		await wait();
		answer({status: 200, body: {token: 'tok-late'}});
		await pending;
		await wait();
		assert.strictEqual(scripts.length, 0, 'a Descent 2 join answered after the switch to Descent 1 boots nothing');
		assert.strictEqual(stub.fullscreen, 0, 'fullscreen is never requested for it');
	}
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		const {sandbox, el, scripts, stub, replies, settle: wait} = shell;
		await wait();
		await new Promise((r) => setTimeout(r, 20));
		el('btn-create').listeners.click();
		el('cg-name').value = 'Lab Arena';
		el('cg-lobby').checked = false;
		let answer;
		replies.rooms = () => new Promise((r) => { answer = r; });
		const pending = el('create-form').listeners.submit({preventDefault() {}});
		await wait();
		sandbox.DxxShell.setGame('d1');
		await wait();
		answer({status: 200, body: {id: 'room-late', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-late', password_required: false}});
		await pending;
		await wait();
		assert.strictEqual(scripts.length, 0, 'a Descent 2 room answered after the switch to Descent 1 boots nothing');
		assert.strictEqual(stub.fullscreen, 0, 'fullscreen is never requested for it');
	}
}

// The lobby as the gateway publishes it over its socket.
const lobbyState = (over) => Object.assign({type: 'state', id: 'room-l1', name: 'Lab Lobby', game: 'd2x', mode: 'anarchy',
	mission: '', mission_title: 'Built-in Campaign', level: 1, kill_goal: 20, time_limit: 0, max_players: 4,
	password_required: false, host: 'Ace', players: [{slot: 1, name: 'Ace', host: true}]}, over);

// Opens a lobby shell whose Create Game makes a room in the lobby; the host socket is then open and claimed.
async function hostedLobbyShell(beforeShell) {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), undefined, undefined, undefined, beforeShell);
	const {el, replies, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	el('cg-name').value = 'Lab Lobby';
	replies.rooms = () => ({status: 200, body: {id: 'room-l1', name: 'Lab Lobby', game: 'd2x', ws_url: '/ws/lobby/room-l1',
		password_required: false, lobby: true, host_token: 'host-tok'}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	const ws = shell.sockets[shell.sockets.length - 1];
	ws.open();
	ws.receive(lobbyState());
	return Object.assign(shell, {ws});
}

// A guest joins a listed lobby by its row's button.
async function guestLobbyShell(name, beforeShell) {
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), undefined, undefined, undefined, beforeShell);
	await shell.settle();
	await new Promise((r) => setTimeout(r, 20));
	joinButton(shell, name).listeners.click({stopPropagation() {}});
	await shell.settle();
	const ws = shell.sockets[shell.sockets.length - 1];
	return Object.assign(shell, {ws});
}

async function lobbyTeamScenarios() {
	const players = [{name: 'Ace', host: true, team: 'blue'}, {name: 'Bo', team: 'red'}, {name: 'Cy', team: 'blue'}];
	const teamState = (over) => lobbyState(Object.assign({state: 'lobby', mode: 'team_anarchy', autoBalance: true, players}, over));
	const {el, ws, replies} = await hostedLobbyShell();
	const split = rowFor({el}, 'Team Arena').children[3];
	assert.strictEqual(split.textContent, '3/8 (2B · 1R)');
	assert.deepStrictEqual(split.children[0].children.filter((e) => e.className).map((e) => e.className), ['team-blue', 'team-red']);
	assert.strictEqual(rowFor({el}, 'Open Arena').children[3].textContent, '0/8');
	ws.receive(teamState());
	assert.strictEqual(el('lb-roster').hidden, true);
	assert.strictEqual(el('lb-teams').hidden, false);
	assert.strictEqual(el('lb-blue-heading').textContent, 'BLUE TEAM (2)');
	assert.strictEqual(el('lb-red-heading').textContent, 'RED TEAM (1)');
	assert.strictEqual(el('lb-team-controls').hidden, false);
	assert.strictEqual(el('lb-auto-balance').checked, true);
	const buttons = (team) => descend(el('lb-' + team + '-roster')).filter((e) => e.tag === 'button');
	assert.deepStrictEqual(buttons('blue').map((e) => e.textContent), ['X']);
	assert.deepStrictEqual(buttons('red').map((e) => e.textContent), ['X']);
	const blueSwitch = el('lb-switch-blue'), redSwitch = el('lb-switch-red');
	assert.strictEqual(blueSwitch.hidden, true);
	assert.strictEqual(redSwitch.hidden, false);
	redSwitch.listeners.click();
	assert.deepStrictEqual(ws.sent.at(-1), {type: 'switch_team'});
	assert.strictEqual(redSwitch.disabled, true, 'the switch waits for the gateway state');
	ws.receive(teamState({players: [{...players[0], team: 'red'}, ...players.slice(1)]}));
	assert.strictEqual(el('lb-red-heading').textContent, 'RED TEAM (2)');
	assert.strictEqual(el('lb-blue-heading').textContent, 'BLUE TEAM (1)');
	assert.strictEqual(blueSwitch.hidden, false);
	assert.strictEqual(redSwitch.hidden, true);
	const calls = [];
	replies.lobby = (url, opts, body) => {
		calls.push([url.split('/').pop(), opts.method, opts.headers['X-Host-Token'], body]);
		return {status: 204, body: {}};
	};
	await el('lb-balance').listeners.click();
	el('lb-auto-balance').checked = false;
	await el('lb-auto-balance').listeners.change();
	assert.deepStrictEqual(calls, [
		['balance-teams', 'POST', 'host-tok', undefined],
		['auto-balance', 'POST', 'host-tok', {autoBalance: false}],
	]);
	ws.receive(teamState({mode: 'capture_flag', countdown: true, autoBalance: false}));
	assert.strictEqual(el('lb-auto-balance').checked, false);
	assert.ok([redSwitch, el('lb-balance'), el('lb-auto-balance')].every((b) => b.disabled));
	const sent = ws.sent.length;
	redSwitch.listeners.click();
	assert.strictEqual(ws.sent.length, sent);
	await el('lb-balance').listeners.click();
	assert.strictEqual(calls.length, 2);
	ws.receive(teamState());
	replies.lobby = () => ({status: 409, body: {error: 'Team changes are locked'}});
	await el('lb-balance').listeners.click();
	assert.strictEqual(el('lb-error').textContent, 'Team changes are locked');
	assert.strictEqual(el('lb-balance').disabled, true);
	ws.receive(teamState({mode: 'anarchy'}));
	assert.strictEqual(el('lb-teams').hidden, true);
	assert.strictEqual(el('lb-roster').hidden, false);
	assert.strictEqual(el('lb-roster').children.length, 3);

	const guest = await guestLobbyShell('Lobby Open');
	guest.ws.open();
	const guestPlayers = [{name: 'Bo', host: true, team: 'blue'}, {name: 'Ace', team: 'red'}];
	guest.ws.receive(teamState({host: 'Bo', players: guestPlayers, game: 'd1x'}));
	assert.strictEqual(guest.el('lb-team-controls').hidden, true);
	const guestButtons = (team) => descend(guest.el('lb-' + team + '-roster')).filter((e) => e.tag === 'button');
	assert.deepStrictEqual(guestButtons('blue'), []);
	assert.deepStrictEqual(guestButtons('red'), []);
	const guestSwitch = guest.el('lb-switch-blue');
	assert.strictEqual(guestSwitch.hidden, false);
	assert.strictEqual(guest.el('lb-switch-red').hidden, true);
	guestSwitch.listeners.click();
	assert.deepStrictEqual(guest.ws.sent.at(-1), {type: 'switch_team'});
	guest.ws.receive({type: 'error', message: 'Countdown has started'});
	assert.strictEqual(guest.el('lb-error').textContent, 'Countdown has started');
	assert.strictEqual(guestSwitch.disabled, true);
	guest.ws.receive(teamState({host: 'Bo', players: guestPlayers, state: 'starting'}));
	assert.strictEqual(guestSwitch.disabled, true);
}

// The Level Viewer's powerup totals panel: rows per label in category order with colour keys, a total, 'No powerups',
// the loading/error text, and a clean slate after the viewer closes.
async function levelViewerPowerupPanel() {
	const pu = (id, key, label) => ({id, key, label, segnum: 0, pos: {x: 0, y: 0, z: 0}});
	let current = {powerups: [pu(23, 'special', 'Cloak'), pu(13, 'primary', 'Vulcan Cannon'), pu(13, 'primary', 'Vulcan Cannon'),
		pu(11, 'secondary', 'Concussion x4'), pu(99, 'other', 'Powerup 99'), pu(2, 'defensive', 'Shield Boost')],
		segments: [], vertices: [], playerStarts: [], energyCenters: [], warnings: []};
	let fail = null;
	const shell = await hostedLobbyShell((sandbox) => {
		sandbox.DxxMapParser.createLevelLoader = () => ({
			load: async () => { if (fail) throw new Error(fail); return current; },
			invalidate() {},
		});
	});
	const {el} = shell;
	await shell.settle();
	el('lb-view-level').listeners.click();
	const panel = el('lv-powerups-inner');
	assert.ok(/Powerups/.test(panel.textContent) && /Loading/.test(panel.textContent), 'the panel follows the loading status: ' + panel.textContent);
	await shell.settle();
	const list = panel.children.find((c) => c.className === 'lv-powerups-list');
	assert.ok(list, 'the panel lists the powerups');
	assert.deepStrictEqual(list.children.map((li) => li.children[0].textContent + ' ' + li.children[1].textContent),
		['Concussion x4 1', 'Vulcan Cannon 2', 'Cloak 1', 'Shield Boost 1', 'Powerup 99 1'], 'missiles first, then primaries, then the rest');
	assert.deepStrictEqual(list.children.map((li) => li.dataset.key), ['secondary', 'primary', 'special', 'defensive', 'other']);
	assert.ok(list.children.every((li) => li.classes.has('map-preview-legend-item')), 'rows reuse the legend colour markers');
	assert.strictEqual(panel.children[panel.children.length - 1].textContent, 'Total 6', 'a total line');
	el('lv-ok').listeners.click();
	assert.strictEqual(panel.children.length, 0, 'closing the viewer clears the panel');
	el('lb-view-level').listeners.click();
	assert.ok(panel.children.some((c) => c.className === 'lv-powerups-list'), 'reopening repaints the same level');
	el('lv-ok').listeners.click();
	assert.strictEqual(panel.children.length, 0);

	current = {powerups: [], segments: [], vertices: [], playerStarts: [], energyCenters: [], warnings: []};
	const empty = await hostedLobbyShell((sandbox) => {
		sandbox.DxxMapParser.createLevelLoader = () => ({load: async () => current, invalidate() {}});
	});
	empty.el('lb-view-level').listeners.click();
	await empty.settle();
	assert.ok(/No powerups/.test(empty.el('lv-powerups-inner').textContent), 'an empty level says No powerups');

	fail = 'Retail data missing';
	const broken = await hostedLobbyShell((sandbox) => {
		sandbox.DxxMapParser.createLevelLoader = () => ({load: async () => { throw new Error(fail); }, invalidate() {}});
	});
	broken.el('lb-view-level').listeners.click();
	await broken.settle();
	assert.ok(/Retail data missing/.test(broken.el('lv-powerups-inner').textContent), 'a load error shows in the panel');
}

// Create Game's Powerups panel: the same rows as the Level Viewer for the selected level, empty once the form closes.
async function createGamePowerupPanel() {
	const pu = (id, key, label) => ({id, key, label, segnum: 0, pos: {x: 0, y: 0, z: 0}});
	const level = {powerups: [pu(23, 'special', 'Cloak'), pu(13, 'primary', 'Vulcan Cannon'), pu(45, 'secondary', 'Earthshaker')],
		segments: [], vertices: [], playerStarts: [], energyCenters: [], warnings: []};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), undefined, undefined, undefined, (sandbox) => {
		sandbox.DxxMapParser.createLevelLoader = () => ({load: async () => level, invalidate() {}});
	});
	const {el} = shell;
	await shell.settle();
	await new Promise((r) => setTimeout(r, 20));
	const panel = el('cg-powerups-inner');
	assert.strictEqual(panel.children.length, 0, 'the panel is empty before the form opens');
	el('btn-create').listeners.click();
	await shell.settle();
	const list = panel.children.find((c) => c.className === 'lv-powerups-list');
	assert.ok(list, 'the Create Game panel lists the powerups: ' + panel.textContent);
	assert.deepStrictEqual(list.children.map((li) => li.children[0].textContent + ' ' + li.children[1].textContent),
		['Earthshaker 1', 'Vulcan Cannon 1', 'Cloak 1'], 'missiles first, then primaries, then the rest');
	assert.strictEqual(panel.children[0].textContent, 'Powerups');
	assert.strictEqual(panel.children[panel.children.length - 1].textContent, 'Total 3');
	assert.strictEqual(el('cg-map-legend-toggle').checked, false, 'the Create Game legend starts unchecked');
	assert.strictEqual(el('cg-map-legend').hidden, true, 'and hidden');
	assert.strictEqual(el('lv-map-legend-toggle').checked, false, 'the Level Viewer legend starts unchecked');
	el('cg-cancel').listeners.click();
	assert.strictEqual(el('create-modal').hidden, true);
	assert.strictEqual(panel.children.length, 0, 'closing the form clears the panel');
	el('btn-create').listeners.click();
	assert.ok(panel.children.some((c) => c.className === 'lv-powerups-list'), 'reopening repaints it');
}

async function lobbyScenarios() {
	// Create Game waits in the lobby by default: no engine, no fullscreen, and the creator's socket claims the host role.
	{
		const shell = await hostedLobbyShell();
		const {el, net, scripts, stub, sockets, ws} = shell;
		const post = net.filter((c) => c.url === '/api/rooms').pop();
		assert.strictEqual(post.body.wait_in_lobby, true, 'the room waits in the lobby by default');
		assert.strictEqual(scripts.length, 0, 'a lobby does not boot the engine');
		assert.strictEqual(stub.fullscreen, 0, 'Create Game takes no fullscreen when it waits in the lobby');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the Game Lobby window opens');
		assert.strictEqual(el('create-modal').hidden, true, 'the Create Game form closes');
		assert.strictEqual(sockets.length, 1);
		assert.strictEqual(ws.url, 'wss://play.test/ws/lobby/room-l1?callsign=Ace', 'the socket names the callsign and no token');
		assert.deepStrictEqual(ws.sent, [{type: 'auth', host_token: 'host-tok'}], 'the creator claims the host role over its socket');
		assert.strictEqual(el('lb-start').hidden, false, 'the host sees Start Game');
		assert.strictEqual(el('lb-cancel').hidden, false, 'the host sees Cancel Lobby');
		assert.strictEqual(el('lb-leave').hidden, true, 'the host has no Leave button');
		assert.strictEqual(el('lb-wait').hidden, true, 'the host is not told to wait');
		assert.strictEqual(el('lb-count').textContent, '1/4');
		assert.ok(el('lb-roster').children[0].textContent.includes('Ace (host) [you]'), 'roster marks the host and you');
		assert.strictEqual(el('lb-roster').children[0].children.length, 0, 'the host has no Kick button for themself');
		// Create Game carries the interactive map preview; with no retail data installed it explains why instead of failing.
		assert.ok(el('cg-map-canvas'), 'Create Game has a map preview canvas');
		assert.ok(/game data to preview the built-in campaign/.test(el('cg-map-status').textContent),
			'the Create Game preview explains the missing retail data: ' + el('cg-map-status').textContent);
		await shell.settle();

		// The lobby shows the game as configured and has no inputs: a state update from the gateway re-renders it.
		assert.ok(!el('lb-kills').listeners.change, 'the lobby has no game option inputs');
		ws.receive(lobbyState({kill_goal: 30}));
		assert.ok(el('lb-rules').textContent.includes('Kill goal 30'), 'the rules follow the gateway');
		assert.ok(el('lb-map').textContent.includes('Built-in Campaign'), 'the mission is shown');
		const seen = [];

		// View Level opens the level viewer over the lobby; Okay and Esc close only it.
		el('lb-view-level').listeners.click();
		assert.strictEqual(el('level-modal').hidden, false, 'View Level opens the level viewer');
		assert.ok(el('lv-map-canvas'), 'the level viewer has a map canvas');
		await shell.settle();
		assert.ok(/game data to preview the built-in campaign/.test(el('lv-map-status').textContent), 'the viewer explains missing retail data: ' + el('lv-map-status').textContent);
		el('lv-ok').listeners.click();
		assert.strictEqual(el('level-modal').hidden, true, 'Okay closes the level viewer');
		el('lb-view-level').listeners.click();
		shell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
		assert.strictEqual(el('level-modal').hidden, true, 'Esc closes only the level viewer');
		assert.strictEqual(shell.sockets[0].readyState < 2, true, 'the lobby stays connected');
		assert.strictEqual(el('lv-powerups-inner').children.length, 0, 'the powerup panel is cleared when the viewer closes');

		// The host's Edit Game button reopens the Create Game window on this lobby: the same form, filled in and saved with a PATCH.
		assert.strictEqual(el('lb-edit').hidden, false, 'the host sees Edit Game');
		el('lb-edit').listeners.click();
		assert.strictEqual(el('create-modal').hidden, false, 'Edit Game opens the Create Game window');
		assert.strictEqual(el('cg-title').textContent, 'Edit Game', 'the window is titled Edit Game');
		assert.strictEqual(el('cg-submit').textContent, 'Save', 'its button saves');
		assert.strictEqual(el('cg-name').value, el('lb-name').textContent, 'the form shows the lobby name');
		assert.strictEqual(el('cg-name').disabled, true, 'the name is locked while editing');
		assert.strictEqual(el('cg-lobby-row').hidden, true, 'wait-in-lobby is not offered while editing');
		assert.strictEqual(el('cg-kills').value, '30', 'the form is filled from the current lobby');
		shell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
		assert.strictEqual(el('create-modal').hidden, true, 'Esc closes only the editor');
		assert.strictEqual(shell.sockets[0].readyState < 2, true, 'the lobby stays connected');
		el('lb-edit').listeners.click();
		shell.replies.lobby = (url, opts, body) => {
			seen.push({url, method: opts.method, token: opts.headers['X-Host-Token'], body});
			return {status: 200, body: lobbyState({kill_goal: 12})};
		};
		el('cg-kills').value = '12';
		await el('create-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(seen.length, 1, 'saving sends one request');
		assert.deepStrictEqual([seen[0].url, seen[0].method, seen[0].token, seen[0].body.kill_goal], ['/api/rooms/room-l1', 'PATCH', 'host-tok', 12], 'a save is a PATCH with the host token');
		assert.strictEqual(el('create-modal').hidden, true, 'a save closes the editor');
		assert.ok(el('lb-rules').textContent.includes('Kill goal 12'), 'the lobby shows the saved rules');
		seen.length = 0;

		// Start Game: fullscreen is requested by the click, and the engine boots once the starting event arrives.
		seen.length = 0;
		shell.replies.lobby = (url, opts, body) => {
			seen.push({url, method: opts.method, token: opts.headers['X-Host-Token'], body});
			return {status: 200, body: {id: 'room-l1', ws_url: '/ws/game/room-l1'}};
		};
		el('lb-start').listeners.click();
		assert.strictEqual(stub.fullscreen, 0, 'the host Start click does not request fullscreen');
		await shell.settle();
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays visible during the countdown');
		assert.deepStrictEqual(seen, [{url: '/api/rooms/room-l1/start', method: 'POST', token: 'host-tok', body: undefined}]);
		assert.strictEqual(scripts.length, 0, 'nothing boots until the starting event');
		ws.receive({type: 'starting', ws_url: '/ws/game/room-l1', token: ''});
		assert.strictEqual(ws.readyState, 3, 'the lobby socket closes as the game starts');
		assert.strictEqual(el('lobby-modal').hidden, true, 'the lobby window closes');
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'the starting event boots the engine');
		shell.sandbox.Module.dxxWebConnectServer = (u) => { shell.joined = (shell.joined || []).concat([u]); return true; };
		shell.sandbox.Module.postRun[0]();
		assert.deepStrictEqual(shell.joined, ['wss://play.test/ws/game/room-l1'], 'the engine joins the started server, with no token');
			// Fullscreen waits for the first click in the game area after the boot, and happens once.
			assert.strictEqual(stub.fullscreen, 0, 'the starting boot requests no fullscreen');
			assert.strictEqual(el('capture-hint').textContent, 'Click to go fullscreen', 'a hint says to click');
			el('play-surface').listeners.click();
			assert.strictEqual(stub.fullscreen, 1, 'the first click goes fullscreen');
			el('play-surface').listeners.click();
			assert.strictEqual(stub.fullscreen, 1, 'a second click does not');
	}

	// A guest's lobby-started boot arms the same way; Join fullscreen off arms nothing; engine exit disarms.
	for (const variant of ['on', 'off', 'exit']) {
		const shell = await hostedLobbyShell();
		const {el, scripts, stub, ws} = shell;
		if (variant === 'off') {
			el('lb-fullscreen').checked = false;
			el('lb-fullscreen').listeners.change();
		}
		ws.receive({type: 'starting', ws_url: '/ws/game/room-l1', token: 'guest-tok'});
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'the lobby-started match boots');
		assert.strictEqual(stub.fullscreen, 0);
		if (variant === 'exit') {
			shell.sandbox.Module.onExit(0);
			el('play-surface').listeners.click();
			assert.strictEqual(stub.fullscreen, 0, 'engine exit disarms');
			continue;
		}
		el('play-surface').listeners.click();
		assert.strictEqual(stub.fullscreen, variant === 'on' ? 1 : 0, 'the first click follows Join fullscreen');
	}

	// The lobby checkbox, Join fullscreen and Settings' launch mode are one setting.
	{
		const shell = await hostedLobbyShell();
		const {el, store} = shell;
		assert.strictEqual(el('lb-fullscreen').checked, true);
		el('lb-fullscreen').checked = false;
		el('lb-fullscreen').listeners.change();
		assert.strictEqual(el('join-fullscreen').checked, false);
		assert.strictEqual(el('set-launch').value, 'windowed');
		assert.strictEqual(store.get('dxx.joinFullscreen'), '0');
		el('join-fullscreen').checked = true;
		el('join-fullscreen').listeners.change();
		assert.strictEqual(el('lb-fullscreen').checked, true);
		el('set-launch').value = 'windowed';
		el('set-launch').listeners.input();
		assert.strictEqual(el('lb-fullscreen').checked, false);
		assert.strictEqual(el('join-fullscreen').checked, false);
	}

	// A refused Start shows the reason and boots nothing.
	{
		const shell = await hostedLobbyShell();
		const {el, scripts, stub} = shell;
		shell.replies.lobby = () => ({status: 403, body: {error: 'only the lobby host can do that'}});
		el('lb-start').listeners.click();
		await shell.settle();
		assert.strictEqual(el('lb-error').textContent, 'only the lobby host can do that', 'the refusal shows inline');
		assert.strictEqual(stub.fullscreen, 0, 'a refused Start never took fullscreen');
		assert.strictEqual(el('lb-start').disabled, false, 'Start can be tried again');
		assert.strictEqual(scripts.length, 0);
		assert.strictEqual(el('lobby-modal').hidden, false, 'the host stays in the lobby');
	}

	// Kick, Cancel Lobby.
	{
		const shell = await hostedLobbyShell();
		const {el, ws} = shell;
		ws.receive(lobbyState({players: [{slot: 1, name: 'Ace', host: true}, {slot: 2, name: 'Bo', host: false}]}));
		const bo = el('lb-roster').children[1];
		assert.ok(bo.textContent.includes('Bo') && bo.children.length === 1 && bo.children[0].textContent === 'X', 'the host gets an X (kick) button per other player');
		const seen = [];
		shell.replies.lobby = (url, opts, body) => { seen.push({url, token: opts.headers['X-Host-Token'], body}); return {status: 200, body: {kicked: true}}; };
		bo.children[0].listeners.click();
		await shell.settle();
		assert.deepStrictEqual(seen, [{url: '/api/rooms/room-l1/kick', token: 'host-tok', body: {callsign: 'Bo'}}]);
		seen.length = 0;
		shell.replies.lobby = (url, opts) => { seen.push({url, token: opts.headers['X-Host-Token']}); return {status: 200, body: {closed: true}}; };
		el('lb-cancel').listeners.click();
		await shell.settle();
		assert.deepStrictEqual(seen, [{url: '/api/rooms/room-l1/close', token: 'host-tok'}]);
		assert.strictEqual(el('lobby-modal').hidden, true, 'a cancelled lobby closes its window');
		assert.strictEqual(ws.readyState, 3, 'and its socket');
	}

	// A guest sees the lobby read-only, can chat, and joins the game when the host starts it.
	{
		const shell = await guestLobbyShell('Lobby Open');
		const {el, sockets, scripts, stub, ws} = shell;
		assert.strictEqual(joinButton(shell, 'Lobby Open').textContent, 'Join', 'a lobby row just says Join');
		assert.strictEqual(joinButton(shell, 'Open Arena').textContent, 'Join', 'a game row says Join');
		assert.ok(rowFor(shell, 'Lobby Open').children[0].children.some((c) => c.textContent === 'LOBBY'), 'a lobby row shows LOBBY');
		assert.strictEqual(sockets.length, 1);
		assert.strictEqual(ws.url, 'wss://play.test/ws/lobby/room-open?callsign=Ace', 'a guest joins without a token');
		assert.strictEqual(stub.fullscreen, 0, 'joining a lobby takes no fullscreen');
		ws.open();
		assert.deepStrictEqual(ws.sent, [], 'a guest claims nothing');
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', max_players: 4,
			players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		assert.strictEqual(el('lb-start').hidden, true, 'a guest has no Start Game');
		assert.strictEqual(el('lb-edit').hidden, true, 'a guest has no Edit Game');
		assert.strictEqual(el('lb-cancel').hidden, true, 'a guest has no Cancel Lobby');
		assert.strictEqual(el('lb-leave').hidden, false, 'a guest has Leave Lobby');
		assert.strictEqual(el('lb-wait').hidden, false, 'a guest waits for the host');
		const rowOrder = () => el('lb-actions').children.map((c) => c.id);
		assert.deepStrictEqual(rowOrder(), ['lb-fullscreen', 'lb-rejoin', 'lb-start', 'lb-settings', 'lb-cancel', 'lb-leave'], 'a guest has Leave Lobby far right, after Settings');
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Ace', max_players: 4,
			players: [{slot: 1, name: 'Host', host: false}, {slot: 2, name: 'Ace', host: true}]}));
		ws.receive({type: 'host_token', token: 'promoted-tok'});
		assert.deepStrictEqual(rowOrder(), ['lb-fullscreen', 'lb-rejoin', 'lb-start', 'lb-settings', 'lb-cancel', 'lb-leave'], 'a promoted host keeps Leave Lobby far right');
		assert.strictEqual(el('lb-leave').hidden, true, 'a staging host has no Leave button');
		ws.receive({type: 'host_token', token: ''});
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', max_players: 4,
			players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		assert.deepStrictEqual(rowOrder(), ['lb-fullscreen', 'lb-rejoin', 'lb-start', 'lb-settings', 'lb-cancel', 'lb-leave'], 'and back to the guest order');
		assert.strictEqual(el('lb-roster').children[0].children.length, 0, 'a guest sees no Kick buttons');
		assert.ok(el('lb-roster').children[1].textContent.includes('Ace [you]'));
		assert.ok(el('lb-map').textContent.includes('Built-in Campaign'), 'the guest reads the map');

		el('lb-chat-input').value = '  hi there  ';
		await el('lb-chat-form').listeners.submit({preventDefault() {}});
		assert.deepStrictEqual(ws.sent, [{type: 'chat', text: 'hi there'}], 'chat is sent trimmed, over the socket');
		assert.strictEqual(el('lb-chat-input').value, '', 'the chat box clears');
		ws.receive({type: 'chat', ts: CHAT_TS, from: 'Host', text: 'welcome'});
		const lines = el('lb-chat-log').children;
		assert.strictEqual(lines[lines.length - 1].children[1].textContent, 'Host: welcome', 'chat from the lobby appears in the log');

		// Leave Lobby closes the socket and the window.
		el('lb-leave').listeners.click();
		assert.strictEqual(ws.readyState, 3, 'Leave closes the socket');
		assert.strictEqual(el('lobby-modal').hidden, true, 'Leave hides the window');
		assert.strictEqual(scripts.length, 0, 'leaving boots nothing');
	}

	// The host's starting event boots a guest straight into the match, with the guest's own join token.
	{
		const shell = await guestLobbyShell('Lobby Open');
		const {scripts, ws} = shell;
		ws.open();
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		ws.receive({type: 'starting', ws_url: '/ws/game/room-open', token: 'start-tok'});
		assert.strictEqual(ws.readyState, 3, 'the lobby socket is done');
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'the starting event boots the engine');
		shell.sandbox.Module.dxxWebConnectServer = (u) => { shell.joined = [u]; return true; };
		shell.sandbox.Module.postRun[0]();
		assert.deepStrictEqual(shell.joined, ['wss://play.test/ws/game/room-open?token=start-tok'], 'the guest joins with its own token');
	}

	// A passworded lobby asks for the password first; the token it earns opens the lobby socket.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(joinButton(shell, 'Lobby Vault').textContent, 'Join');
		joinButton(shell, 'Lobby Vault').listeners.click({stopPropagation() {}});
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a passworded lobby asks for the password');
		assert.strictEqual(shell.sockets.length, 0, 'no socket before the password is accepted');
		shell.replies.auth = () => ({status: 200, body: {token: 'lobby-tok'}});
		shell.el('pw-input').value = 'sesame';
		await shell.el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(shell.el('password-modal').hidden, true);
		assert.strictEqual(shell.sockets.length, 1);
		assert.strictEqual(shell.sockets[0].url, 'wss://play.test/ws/lobby/room-vault?callsign=Ace&token=lobby-tok', 'the lobby socket carries the token');
		assert.strictEqual(shell.el('lobby-modal').hidden, false, 'the lobby window opens');
		assert.strictEqual(shell.scripts.length, 0, 'joining a lobby boots nothing');
		assert.strictEqual(shell.stub.fullscreen, 0, 'and takes no fullscreen');
	}

	// A kick or a closed lobby ends the window with the gateway's message.
	{
		for (const ev of [{type: 'kicked', message: 'The host kicked you from the lobby.'}, {type: 'closed', message: 'The host ended the lobby.'}, {type: 'closed', message: 'The lobby was closed.'}]) {
			const shell = await guestLobbyShell('Lobby Open');
			shell.ws.open();
			shell.ws.receive(lobbyState({id: 'room-open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}]}));
			shell.ws.receive(ev);
			assert.strictEqual(shell.el('lobby-modal').hidden, true, ev.type + ' closes the window');
			assert.strictEqual(shell.el('notice-modal').hidden, false, ev.type + ' shows the notice modal');
			assert.strictEqual(shell.el('notice-text').textContent, ev.message, ev.type + ' says why');
			shell.el('notice-ok').listeners.click();
			assert.strictEqual(shell.el('notice-modal').hidden, true, 'Okay dismisses the notice');
		}

		// Presence lines are passive: dimmer class, no chat blip.
		{
			const shell = await guestLobbyShell('Lobby Open');
			shell.ws.open();
			shell.ws.receive(lobbyState({id: 'room-open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}]}));
			const log = shell.el('lb-chat-log');
			const before = log.children.length;
			shell.ws.receive({type: 'chat', ts: 1, from: '', text: 'Zed joined the lobby.', badge: '', cue: 'presence'});
			assert.strictEqual(log.children.length, before + 1, 'the presence line is appended');
			const item = log.children[log.children.length - 1];
			assert.ok(item.classes.has('lb-chat-presence'), 'it renders in the passive style');
			shell.ws.receive({type: 'chat', ts: 2, from: 'Host', text: 'hi', badge: ''});
			assert.ok(!log.children[log.children.length - 1].classes.has('lb-chat-presence'), 'ordinary chat is not passive');
		}
	}

	// A lobby the server never accepted says so, rather than opening an empty window.
	{
		const shell = await guestLobbyShell('Lobby Open');
		shell.ws.drop();
		assert.strictEqual(shell.el('notice-modal').hidden, false, 'the failure opens the notice modal');
		assert.strictEqual(shell.el('notice-text').textContent, 'Could not join the lobby.', 'a socket that never sent state is reported');
		assert.strictEqual(shell.el('lobby-modal').hidden, true);
	}

	// A notice raised over the open Create Game form leaves it (and what was typed) in place; Okay dismisses only the notice.
	{
		const shell = await guestLobbyShell('Lobby Open');
		shell.el('btn-create').listeners.click();
		shell.el('cg-name').value = 'Half Typed';
		shell.el('notice-modal').hidden = true;
		shell.ws.drop();
		assert.strictEqual(shell.el('notice-modal').hidden, false, 'the notice appears');
		assert.strictEqual(shell.el('create-modal').hidden, false, 'Create Game stays open under the notice');
		assert.strictEqual(shell.el('cg-name').value, 'Half Typed', 'and keeps what was typed');
		shell.el('notice-ok').listeners.click();
		assert.strictEqual(shell.el('notice-modal').hidden, true, 'Okay dismisses the notice');
		assert.strictEqual(shell.el('create-modal').hidden, false, 'Create Game is still open after Okay');
		assert.strictEqual(shell.el('cg-name').value, 'Half Typed');
	}

	// An unlisted game's invite link is shown as text in the notice modal.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		shell.el('btn-create').listeners.click();
		shell.replies.rooms = () => ({status: 200, body: {id: 'room-u1', name: 'Hidden', game: 'd2x', ws_url: '/ws/game/room-u1', invite_url: 'https://play.test/?lobby=room-u1'}});
		shell.el('cg-lobby').checked = false;
		shell.el('cg-name').value = 'Hidden';
		await shell.el('create-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(shell.el('notice-modal').hidden, false, 'the invite notice opens');
		assert.ok(shell.el('notice-text').textContent.includes('https://play.test/?lobby=room-u1'), 'the notice shows the URL as text');
		assert.strictEqual(shell.el('notice-text').innerHTML, undefined, 'it is set as text, not markup');
	}
}


// Mission packs and search keep a 200-mission catalog usable: Default hides the
// add-on packs, Retail and All widen the list, and the built-in campaign stays
// one click away.  The join-in-progress switch reaches the create request.
async function missionPackScenario() {
	const rooms = {d2: Object.assign({}, ROOMS.d2, {missions: [
		{slug: 'adak', title: 'Adak', levels: 4, pack: 'default'},
		{slug: 'gigadeth', title: 'Giga Death', levels: 1, pack: 'allmissions'},
		{slug: 'stadium', title: 'Stadium', levels: 1, pack: 'retail'}]})};
	const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms}));
	const {el, net, replies, store, settle: wait} = shell;
	await wait();
	await new Promise((r) => setTimeout(r, 20));
	el('btn-create').listeners.click();
	const missionValues = () => el('cg-mission').options.map((o) => o.value);
	assert.deepStrictEqual(el('cg-pack').options.map((o) => o.value), ['default', 'retail', 'all', 'allmissions'],
		'packs are Default, Retail, All, then deployment tags');
	assert.deepStrictEqual(missionValues(), ['', 'adak'], 'Default shows the curated pack and the campaign');

	el('cg-pack').value = 'retail';
	el('cg-pack').listeners.change();
	assert.deepStrictEqual(missionValues(), ['', 'stadium'], 'Retail shows stock retail content');
	el('cg-pack').value = 'all';
	el('cg-pack').listeners.change();
	assert.deepStrictEqual(missionValues(), ['', 'adak', 'gigadeth', 'stadium'], 'All shows every pack');
	el('cg-mission-search').value = 'giga';
	el('cg-mission-search').listeners.input();
	assert.deepStrictEqual(missionValues(), ['gigadeth'], 'search narrows the pack');

	el('cg-mission-search').value = '';
	el('cg-mission-search').listeners.input();
	el('cg-pack').value = 'default';
	el('cg-pack').listeners.change();
	el('cg-mission').value = 'adak';
	el('cg-mission').listeners.change();
	el('cg-joinprogress').checked = false;
	store.set('dxx.callsign', 'Ace');
	el('cg-name').value = 'Lab Arena';
	replies.rooms = () => ({status: 200, body: {id: 'room-pack', name: 'Lab Arena', game: 'd2x', ws_url: '/ws/game/room-pack', password_required: false}});
	await el('create-form').listeners.submit({preventDefault() {}});
	await wait();
	const post = net.filter((c) => c.url === '/api/rooms').pop();
	assert.strictEqual(post.body.mission, 'adak');
	assert.strictEqual(post.body.allow_join_in_progress, false, 'the join-in-progress switch is sent');
}

// A live match with join-in-progress off is advisory in the browser (a
// rostered player must still be able to reclaim a slot); the gateway's
// join-check answers with the definitive admit/refuse decision.
async function joinInProgressBrowserChecks() {
	const DxxBrowser = require('./play/browser.js');
	assert.strictEqual(DxxBrowser.joinWaitSuggested({state: 'playing', allow_join_in_progress: false}), true);
	assert.strictEqual(DxxBrowser.joinWaitSuggested({state: 'waiting_for_players', allow_join_in_progress: false}), false);
	assert.strictEqual(DxxBrowser.joinWaitSuggested({state: 'playing', allow_join_in_progress: true}), false);
	assert.strictEqual(DxxBrowser.joinWaitSuggested({state: 'lobby', allow_join_in_progress: false}), false, 'a lobby is never gated');

	const call = async (status, body) => DxxBrowser.checkJoin({fetch: async (url) => {
		assert.strictEqual(url, '/api/servers/room-1/join-check');
		return {ok: status >= 200 && status < 300, status: status, json: async () => body};
	}}, '', 'room-1');
	assert.deepStrictEqual(await call(200, {admitted: true}), {ok: true, body: {admitted: true}});
	const refused = await call(409, {error: 'wait for the next round'});
	assert.deepStrictEqual([refused.ok, refused.status, refused.error], [false, 409, 'wait for the next round']);
	assert.deepStrictEqual(await call(404, {}), {ok: true, unchecked: true}, 'an older gateway without the check does not block');
}

// Direct lobby invite links, the persistent post-game summary, chat origin
// badges all driven through the shell.
async function postGameInviteScenarios() {
	// /?lobby=<id> opens a listed lobby before any browser click, and before
	// game data is loaded.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, '?game=d2&lobby=room-open');
		const {el, scripts, sockets} = shell;
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(el('lobby-modal').hidden, false, 'an invite link opens the lobby directly');
		assert.strictEqual(scripts.length, 0, 'the invite link does not boot the engine');
		assert.strictEqual(sockets.length, 1, 'the lobby socket opens');
		const ws = sockets[0];
		assert.strictEqual(ws.url, 'wss://play.test/ws/lobby/room-open?callsign=Ace', 'the invite socket carries the callsign');
		ws.open();
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}],
			invite_url: 'https://play.test/?lobby=room-open'}));
		assert.strictEqual(el('lb-invite').href, 'https://play.test/?lobby=room-open', 'the lobby shows its invite link');
		assert.ok(!el('lb-copy-invite').listeners.click, 'the lobby has no Copy Invite Link button');

		// In-game chat is badged; a lobby line is not.
		ws.receive({type: 'chat', ts: CHAT_TS, from: 'Host', text: 'gg', badge: 'Game'});
		const log = el('lb-chat-log');
		assert.strictEqual(log.children.length, 1, 'the bridged line reaches the lobby chat');
		assert.strictEqual(log.children[0].children[1].textContent, '[Game]', 'the line is badged as in-game');
		assert.strictEqual(log.children[0].children[2].textContent, 'Host: gg');
		ws.receive({type: 'chat', ts: CHAT_TS, from: 'Ace', text: 'one more?'});
		assert.strictEqual(log.children[1].children[1].textContent, 'Ace: one more?', 'a lobby line has no badge');

		log.scrollHeight = 600;
		log.clientHeight = 100;
		log.scrollTop = 0;
		const text = '<img src=x onerror=alert(1)>';
		ws.receive({type: 'chat_history', messages: [
			{ts: CHAT_TS, from: '<Host>', text, badge: '<Game>'},
			{ts: CHAT_TS + 60000, from: 'Ace', text: 'latest', badge: ''},
		]});
		assert.strictEqual(log.children.length, 2, 'history replaces the previous chat');
		const [stamp, badge, body] = log.children[0].children;
		assert.strictEqual(stamp.tag, 'time');
		assert.strictEqual(stamp.textContent, '14:37');
		assert.strictEqual(stamp.title, new Date(CHAT_TS).toLocaleString());
		assert.strictEqual(badge.textContent, '[<Game>]');
		assert.strictEqual(body.textContent, '<Host>: ' + text);
		assert.strictEqual(body.innerHTML, undefined, 'chat is written as literal text');
		assert.strictEqual(log.children[1].children[1].textContent, 'Ace: latest');
		assert.strictEqual(log.scrollTop, 600, 'history always scrolls to the latest message');
		log.scrollTop = 100;
		ws.receive({type: 'chat', ts: CHAT_TS + 120000, from: 'Ace', text});
		assert.strictEqual(log.children[2].children[0].textContent, '14:39');
		assert.strictEqual(log.children[2].children[1].textContent, 'Ace: ' + text);
		assert.strictEqual(log.scrollTop, 100, 'live chat leaves earlier messages in view');
		log.scrollTop = 490;
		ws.receive({type: 'chat', ts: CHAT_TS + 180000, from: 'Ace', text: 'new'});
		assert.strictEqual(log.scrollTop, 600, 'live chat follows the bottom when nearby');

		// A finished match keeps the lobby and shows its summary.
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', post_game: true,
			players: [{slot: 1, name: 'Host', host: true}],
			summary: {mission: '', mission_title: 'Built-in Campaign', level: 1, winner: 'Host',
				players: [{name: 'Host', kills: 7, deaths: 2}, {name: 'Ace', kills: 3, deaths: 5}]}}));
		assert.ok(!/id="lb-(summary|score-body)/.test(fs.readFileSync(path.join(__dirname, 'play', 'index.html'), 'utf8')), 'the post-game table is gone: results arrive as chat lines');
		assert.strictEqual(el('lb-start').textContent, 'Start Next Match', 'the host launches the next round from the same lobby');
		assert.strictEqual(el('lb-cancel').textContent, 'End Room');
		assert.ok(/next match/.test(el('lb-wait').textContent));
	}

	// An invite arrival without retail data lands in the Join Lobby window: nothing joins until the data is loaded, and
	// Cancel returns to the server browser.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', false, '?game=d2&lobby=room-open');
		const {el, sockets} = shell;
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(el('invite-modal').hidden, false, 'an invite without game data opens Join Lobby');
		assert.strictEqual(el('iv-data-section').hidden, false, 'the game data section is shown');
		assert.strictEqual(el('iv-callsign-section').hidden, true, 'a pilot who already has a callsign is not asked for one');
		assert.ok(/No Descent 2 game data yet/.test(el('iv-data-status').textContent), el('iv-data-status').textContent);
		assert.strictEqual(el('iv-join').disabled, true, 'Join waits for the game data');
		assert.strictEqual(sockets.length, 0, 'no lobby socket opens without game data');
		el('iv-cancel').listeners.click();
		assert.strictEqual(el('invite-modal').hidden, true, 'Cancel closes Join Lobby');
		assert.strictEqual(sockets.length, 0, 'Cancel never joins');
		assert.ok(el('body').classes.has('sp-page') === false, 'Cancel lands on the server browser');
	}

	// An invite arrival without a callsign asks for one in the same window; Join enables once it is valid.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, '?game=d2&lobby=room-open');
		const {el, sockets, store} = shell;
		store.delete('dxx.callsign');
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(el('invite-modal').hidden, false, 'an invite without a callsign opens Join Lobby');
		assert.strictEqual(el('iv-callsign-section').hidden, false, 'the callsign field is shown');
		assert.strictEqual(el('iv-data-section').hidden, true, 'a pilot with game data is not asked for it');
		assert.strictEqual(el('iv-join').disabled, true, 'Join waits for a callsign');
		el('iv-callsign').value = 'A';
		el('iv-callsign').listeners.input();
		assert.ok(/2 to 20/.test(el('iv-callsign-msg').textContent), 'a bad callsign shows its message: ' + el('iv-callsign-msg').textContent);
		assert.strictEqual(el('iv-join').disabled, true);
		el('iv-callsign').value = 'Ace';
		el('iv-callsign').listeners.input();
		assert.strictEqual(el('iv-join').disabled, false, 'a valid callsign enables Join');
		assert.strictEqual(sockets.length, 0, 'nothing joins until Join is clicked');
		el('iv-join').listeners.click();
		await shell.settle();
		assert.strictEqual(el('invite-modal').hidden, true, 'Join closes the window');
		assert.strictEqual(sockets.length, 1, 'Join enters the lobby');
	}

	// /?lobby=<passworded id> prompts for the password, then opens the lobby.
	{
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, '?game=d2&lobby=room-vault');
		const {el, scripts, sockets} = shell;
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(el('password-modal').hidden, false, 'a protected invite prompts for its password');
		assert.strictEqual(sockets.length, 0, 'no lobby socket before the password is accepted');
		el('pw-input').value = 'sesame';
		await el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(el('lobby-modal').hidden, false, 'the accepted password opens the lobby');
		assert.strictEqual(sockets.length, 1);
		assert.ok(/token=tok-1/.test(sockets[0].url), 'the lobby socket carries the join token');
		assert.strictEqual(scripts.length, 0, 'a protected lobby invite boots no engine');
	}

	// /?lobby=<protected post-game id> as the room's returning host: the stored host token is traded for a join token, the
	// lobby socket opens and claims the host role, and the password is never asked for.
	const PG = {id: 'room-pg', name: 'Lobby PG', game: 'd2x', mode: 'anarchy', state: 'postgame', online: true, shareware: false,
		password_required: true, ws_url: '/ws/lobby/room-pg', players: 0, max_players: 4, player_list: []};
	const protectedInvite = async (hostToken, setup) => {
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, '?game=d2&lobby=room-pg');
		shell.servers.push(Object.assign({}, PG));
		// The page's modals start hidden (the mock elements start shown).
		shell.el('password-modal').hidden = true;
		shell.el('lobby-modal').hidden = true;
		if (hostToken)
			shell.session.set('dxx.hostToken.room-pg', hostToken);
		if (setup)
			setup(shell);
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		return shell;
	};
	{
		const shell = await protectedInvite('host-secret');
		const {el, sockets, hostTokenCalls} = shell;
		assert.deepStrictEqual(hostTokenCalls, [{url: '/api/rooms/room-pg/host-token', token: 'host-secret', method: 'POST'}],
			'the invite trades the stored host token for a join token');
		assert.strictEqual(el('password-modal').hidden, true, 'the returning host is not asked for the password');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the host lands in the post-game lobby');
		assert.strictEqual(sockets.length, 1);
		assert.ok(/token=host-join-tok/.test(sockets[0].url), 'the lobby socket carries the host-issued join token: ' + sockets[0].url);
		sockets[0].open();
		assert.deepStrictEqual(sockets[0].sent, [{type: 'auth', host_token: 'host-secret'}], 'the socket claims the host role');
		assert.ok(!shell.net.some((c) => /\/auth$/.test(c.url)), 'no password exchange happens');
	}

	// A stale host token is refused: it is discarded and the password prompt takes over, with no socket.
	{
		const shell = await protectedInvite('stale-token', (s) => { s.replies.hostToken = () => ({status: 403, body: {error: 'only the lobby host can do that'}}); });
		assert.strictEqual(shell.hostTokenCalls.length, 1);
		assert.ok(!shell.session.has('dxx.hostToken.room-pg'), 'a refused host token is discarded');
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a refused host token falls back to the password prompt');
		assert.strictEqual(shell.sockets.length, 0, 'no lobby socket before the password');
	}

	// A network failure keeps the token and prompts for the password.
	{
		const shell = await protectedInvite('host-secret', (s) => { s.replies.hostToken = () => { throw new Error('offline'); }; });
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a failed exchange falls back to the password prompt');
		assert.strictEqual(shell.session.get('dxx.hostToken.room-pg'), 'host-secret', 'a network failure keeps the token');
		assert.strictEqual(shell.sockets.length, 0);
	}

	// A guest has no host token: the password prompt opens and the host-token endpoint is never called.
	{
		const shell = await protectedInvite('');
		assert.strictEqual(shell.hostTokenCalls.length, 0, 'a guest does not call the host-token endpoint');
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a guest is asked for the password');
		assert.strictEqual(shell.sockets.length, 0);
	}

	// A slow host-token answer that arrives after another lobby was chosen changes nothing: no second socket, no
	// prompt, and the stored token stays when the late answer is a refusal.
	for (const late of [{status: 200, body: {token: 'late-tok'}}, {status: 403, body: {error: 'no'}}]) {
		let answer;
		const shell = await protectedInvite('host-secret', (s) => { s.replies.hostToken = () => new Promise((r) => { answer = r; }); });
		const {el, sockets} = shell;
		assert.strictEqual(sockets.length, 0, 'the exchange is still pending');
		shell.sandbox.DxxShell.joinServer(Object.assign({}, shell.servers.find((s) => s.id === 'room-open')));
		await shell.settle();
		assert.strictEqual(sockets.length, 1, 'the newer lobby opens first');
		assert.ok(/room-open/.test(sockets[0].url));
		answer(late);
		await shell.settle();
		assert.strictEqual(sockets.length, 1, 'a superseded host-token answer opens no second socket');
		assert.strictEqual(el('password-modal').hidden, true, 'a superseded answer shows no password prompt');
		assert.strictEqual(shell.session.get('dxx.hostToken.room-pg'), 'host-secret', 'a superseded answer does not discard the stored token');
		assert.strictEqual(sockets[0].closedWith, null, 'the newer lobby stays open');
	}

	// Choosing a LIVE server while the exchange is pending also supersedes it: while that live join waits on its password
	// prompt, a late 200 opens no lobby socket and a late 403 neither replaces the prompt nor discards the stored token.
	for (const late of [{status: 200, body: {token: 'late-tok'}}, {status: 403, body: {error: 'no'}}]) {
		let answer;
		const shell = await protectedInvite('host-secret', (s) => { s.replies.hostToken = () => new Promise((r) => { answer = r; }); });
		const {el, sockets, scripts} = shell;
		assert.strictEqual(sockets.length, 0, 'the exchange is still pending');
		shell.sandbox.DxxShell.joinServer(Object.assign({}, shell.servers.find((s) => s.id === 'vault')));
		await shell.settle();
		assert.strictEqual(el('password-modal').hidden, false, 'the live join waits on its password prompt');
		assert.ok(/Vault is password protected/.test(el('pw-server').text), el('pw-server').text);
		answer(late);
		await shell.settle();
		assert.strictEqual(sockets.length, 0, 'a late answer after a live join opens no lobby socket');
		assert.strictEqual(el('lobby-modal').hidden, true, 'the late answer opens no lobby');
		assert.strictEqual(el('password-modal').hidden, false, 'the live join keeps its password prompt');
		assert.ok(/Vault is password protected/.test(el('pw-server').text), 'the prompt is still for the live server: ' + el('pw-server').text);
		assert.strictEqual(shell.session.get('dxx.hostToken.room-pg'), 'host-secret', 'a late answer does not discard the stored token');
		assert.strictEqual(scripts.length, 0, 'no engine boot');
	}
}

async function roomExitScenarios() {
	const cfg = Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS});
	const live = {id: 'room-match', name: 'Live Room', game: 'd2x', room: true, online: true, state: 'playing',
		ws_url: '/ws/game/room-match', players: 2, max_players: 8, player_list: []};
	const lobbyURL = '/?lobby=room-match&view=lobby';
	const openPage = async (listing, search) => {
		const shell = makeShell(cfg, '/', true, search);
		if (listing) {
			const index = shell.servers.findIndex((s) => s.id === listing.id);
			if (index < 0)
				shell.servers.push(listing);
			else
				shell.servers[index] = listing;
		}
		shell.el('password-modal').hidden = true;
		shell.el('lobby-modal').hidden = true;
		await shell.settle();
		return shell;
	};
	const exitEngine = (shell) => {
		assert.strictEqual(shell.scripts.length, 1, 'the engine started');
		shell.sandbox.Module.onExit(0);
		return shell.navigation.at(-1);
	};

	// A browser-row room join and a static server join have different destinations on Abort Game.
	const guest = await openPage(live);
	joinButton(guest, live.name).listeners.click({stopPropagation() {}});
	await guest.settle();
	assert.deepStrictEqual(exitEngine(guest), ['assign', lobbyURL], 'a browser-row room guest returns to the lobby');
	const staticServer = await openPage();
	joinButton(staticServer, 'Open Arena').listeners.click({stopPropagation() {}});
	await staticServer.settle();
	assert.deepStrictEqual(exitEngine(staticServer), ['reload'], 'a static-server guest returns to the browser');

	const watching = await openPage(Object.assign({}, live));
	joinButton(watching, live.name).listeners.click({stopPropagation() {}});
	await watching.settle();
	const module = watching.sandbox.Module;
	module.dxxWebConnectServer = () => true;
	module.postRun[0]();
	const watch = watching.streams.at(-1);
	assert.strictEqual(watch.url, '/api/servers/stream?id=room-match');
	watch.emit('server', live);
	assert.deepStrictEqual(watching.navigation, []);
	watch.emit('server', Object.assign({}, live, {state: 'postgame'}));
	assert.strictEqual(watch.readyState, 2, 'redirect closes the room stream');
	assert.deepStrictEqual(watching.navigation, [['assign', lobbyURL]], 'the room stream sends the player to the post-game lobby');
	module.onExit(0);
	assert.deepStrictEqual(watching.navigation, [['assign', lobbyURL]], 'the room stream and engine exit share one return');

	const roomClock = listingClock();
	const fallback = makeShell(cfg, '/', true, undefined, roomClock.install);
	fallback.servers.push(Object.assign({}, live));
	await fallback.settle();
	joinButton(fallback, live.name).listeners.click({stopPropagation() {}});
	await fallback.settle();
	fallback.sandbox.Module.dxxWebConnectServer = () => true;
	fallback.sandbox.Module.postRun[0]();
	const fallbackWatch = fallback.streams.at(-1);
	fallbackWatch.drop();
	fallbackWatch.drop();
	fallbackWatch.drop();
	await fallback.settle();
	const roomReads = () => fallback.net.filter((req) => req.url === '/api/servers/room-match').length;
	assert.strictEqual(roomReads(), 1);
	fallback.servers.at(-1).state = 'postgame';
	await roomClock.tick(14999);
	assert.strictEqual(roomReads(), 1);
	assert.deepStrictEqual(fallback.navigation, []);
	await roomClock.tick(1);
	assert.strictEqual(roomReads(), 2);
	assert.deepStrictEqual(fallback.navigation, [['assign', lobbyURL]], 'the room fallback checks again after 15 seconds');

	const returned = await openPage(live, lobbyURL.slice(1));
	const ws = returned.sockets[0];
	ws.open();
	assert.deepStrictEqual(ws.sent, [], 'the guest makes no host claim');
	ws.receive(lobbyState({id: live.id, host: 'Rival', state: 'playing'}));
	assert.strictEqual(returned.el('lb-rejoin').hidden, false);
	ws.receive(lobbyState({id: live.id, host: 'Rival', state: 'postgame', post_game: true}));
	assert.strictEqual(returned.el('lobby-modal').hidden, false);
	assert.strictEqual(returned.el('lb-rejoin').hidden, true);
	assert.strictEqual(returned.el('lb-start').hidden, true, 'the guest has no Start control after the match');

	// The engine exit can open the post-game lobby before the room stream reports it.
	const staging = await guestLobbyShell('Lobby Open');
	staging.ws.receive(lobbyState({id: 'room-open', host: 'Rival'}));
	staging.ws.receive({type: 'starting', ws_url: '/ws/game/room-open'});
	await staging.settle();
	assert.deepStrictEqual(exitEngine(staging), ['assign', '/?lobby=room-open&view=lobby'], 'a guest who entered through a lobby returns at match end');
	const finished = await openPage(Object.assign({}, live, {id: 'room-open', state: 'postgame', ws_url: '/ws/lobby/room-open'}), '?lobby=room-open&view=lobby');
	finished.sockets[0].receive(lobbyState({id: 'room-open', host: 'Rival', state: 'postgame', post_game: true}));
	assert.strictEqual(finished.el('lobby-modal').hidden, false);
	assert.strictEqual(finished.el('lb-rejoin').hidden, true);

	const host = await hostedLobbyShell();
	host.ws.receive({type: 'starting', ws_url: '/ws/game/room-l1'});
	await host.settle();
	assert.deepStrictEqual(exitEngine(host), ['assign', '/?lobby=room-l1&view=lobby']);
	assert.strictEqual(host.session.get('dxx.hostToken.room-l1'), 'host-tok');

	// A successful room-password join survives navigation in the same tab. Each lobby entry uses a new join token.
	const protectedRoom = Object.assign({}, live, {password_required: true});
	const password = 'room-secret';
	const passwordKey = 'dxx.roomPassword.' + live.id;
	const playing = await openPage(protectedRoom);
	joinButton(playing, live.name).listeners.click({stopPropagation() {}});
	await playing.settle();
	playing.el('pw-input').value = password;
	await playing.el('pw-form').listeners.submit({preventDefault() {}});
	assert.deepStrictEqual(exitEngine(playing), ['assign', lobbyURL]);
	assert.strictEqual(playing.session.get(passwordKey), password, 'the accepted password is saved for same-tab return');
	assert.ok(!Array.from(playing.store.values()).includes(password), 'the password is scoped to this tab');

	const reenter = async (status, listing = protectedRoom) => {
		const shell = makeShell(cfg, '/', true, lobbyURL.slice(1));
		if (listing)
			shell.servers.push(listing);
		for (const [key, value] of playing.session)
			shell.session.set(key, value);
		shell.el('password-modal').hidden = true;
		shell.el('lobby-modal').hidden = true;
		shell.replies.auth = () => ({status, body: status === 200 ? {token: 'fresh-lobby-token'} : {error: 'refused'}});
		await shell.settle();
		return shell;
	};
	const cached = await reenter(200);
	assert.strictEqual(cached.el('password-modal').hidden, true, 'a returning guest skips the password prompt');
	assert.deepStrictEqual(cached.net.filter((req) => req.method === 'POST'), [
		{url: '/api/servers/room-match/auth', method: 'POST', body: {password}},
	]);
	assert.strictEqual(cached.sockets[0].url, 'wss://play.test/ws/lobby/room-match?callsign=Ace&token=fresh-lobby-token');
	cached.sockets[0].open();
	assert.deepStrictEqual(cached.sockets[0].sent, []);

	for (const status of [401, 403]) {
		const refused = await reenter(status);
		assert.strictEqual(refused.el('password-modal').hidden, false, 'the password prompt returns after HTTP ' + status);
		assert.ok(!refused.session.has(passwordKey), 'the refused password is discarded after HTTP ' + status);
		assert.strictEqual(refused.sockets.length, 0);
	}

	for (const listing of [null, protectedRoom]) {
		const gone = await reenter(404, listing);
		assert.ok(!gone.session.has(passwordKey), 'a vanished room drops its password');
		assert.strictEqual(gone.el('password-modal').hidden, true);
		assert.strictEqual(gone.sockets.length, 0);
		assert.deepStrictEqual(gone.navigation, [['replace', '/']]);
		assert.match(gone.el('notice-text').textContent, /closed/);
	}
	const closed = await reenter(200);
	closed.sockets[0].receive({type: 'closed', message: 'The lobby was closed.'});
	assert.ok(!closed.session.has(passwordKey));
	assert.deepStrictEqual(closed.navigation, [['replace', '/']]);

	cached.sockets[0].drop();
	assert.strictEqual(cached.el('lobby-modal').hidden, true);
	assert.match(cached.el('notice-text').textContent, /Could not join the lobby/);
	assert.deepStrictEqual(cached.navigation, [['replace', '/']], 'a refused socket clears the invite in place');
}

// The match-in-progress lobby: the page a player lands on after leaving a live match (/?lobby=<id>&view=lobby). A fresh page,
// so Rejoin and Start Next Match boot the next engine in a fresh JavaScript context.
async function matchLobbyScenarios() {
	const LIVE = {id: 'room-live', name: 'Live Match', game: 'd2x', mode: 'anarchy', state: 'playing', online: true, shareware: false,
		ws_url: '/ws/game/room-live', players: 2, max_players: 8, player_list: [{slot: 1, name: 'Rival'}]};
	const page = async (opts) => {
		opts = opts || {};
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true,
			opts.search || '?game=d2&lobby=room-live&view=lobby', opts.beforeShell);
		shell.servers.push(Object.assign({}, LIVE, opts.listing || {}));
		shell.el('password-modal').hidden = true;
		shell.el('lobby-modal').hidden = true;
		if (opts.hostToken)
			shell.session.set('dxx.hostToken.room-live', opts.hostToken);
		if (opts.setup)
			opts.setup(shell);
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		return shell;
	};
	const state = (shell, host, phase, extra) => shell.sockets[0].receive(Object.assign({type: 'state', name: 'Live Match', game: 'd2x', mode: 'anarchy',
		level: 1, kill_goal: 0, time_limit: 0, max_players: 8, host: host, state: phase,
		players: [{slot: 1, name: 'Ace', host: host === 'Ace'}, {slot: 2, name: 'Rival', host: host === 'Rival'}]}, extra || {}));
	const toasts = (shell) => shell.el('notice-text').textContent;

	// The host's lobby link opens the lobby window on the live room, read-only, with Rejoin.
	{
		const shell = await page({hostToken: 'host-secret'});
		const {el, sockets, scripts} = shell;
		assert.strictEqual(scripts.length, 0, 'the match lobby boots no engine');
		assert.strictEqual(sockets.length, 1, 'one lobby socket');
		assert.ok(/\/ws\/lobby\/room-live\?/.test(sockets[0].url), 'it joins the lobby socket of the room, not the game socket: ' + sockets[0].url);
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby window is open at once');
		assert.strictEqual(el('lb-start').hidden, true, 'Start stays hidden before the first state frame');
		assert.strictEqual(el('lb-cancel').hidden, true, 'Cancel stays hidden before the first state frame');
		assert.strictEqual(el('lb-leave').hidden, false, 'Leave Lobby shows while connecting');
		assert.deepStrictEqual(el('lb-actions').children.filter((c) => !c.hidden).map((c) => c.id).slice(-2), ['lb-settings', 'lb-leave'], 'while connecting Leave Lobby is far right, Settings directly before it');
		sockets[0].open();
		assert.deepStrictEqual(sockets[0].sent, [{type: 'auth', host_token: 'host-secret'}], 'the host reclaims its role');
		state(shell, 'Ace', 'playing');
		assert.strictEqual(el('lb-start').hidden, true, 'no Start button');
		assert.strictEqual(el('lb-edit').hidden, true, 'no Edit Game: name, rules and map are read-only');
		assert.strictEqual(el('lb-cancel').hidden, true, 'the host cannot end the room');
		assert.strictEqual(el('lb-rejoin').hidden, false, 'Rejoin is offered');
		assert.strictEqual(el('lb-leave').hidden, false);
		assert.deepStrictEqual(el('lb-actions').children.filter((c) => !c.hidden).map((c) => c.id).slice(-2), ['lb-settings', 'lb-leave'], 'the playing host has Leave Lobby far right after Settings');
		assert.strictEqual(el('lb-invite-row').hidden, false, 'the invite is shown');
		assert.strictEqual(el('lb-roster').children.length, 2, 'the roster is shown');
		assert.ok(/in progress/.test(el('lb-wait').textContent));
		sockets[0].receive({type: 'chat', ts: CHAT_TS, from: 'Rival', text: 'gg'});
		assert.ok(/Rival: gg/.test(el('lb-chat-log').children.map((c) => c.textContent).join('|')), 'chat flows');

		// Rejoin boots the live game in this fresh page through the normal join flow.
		const fs0 = shell.stub.fullscreen;
		el('lb-rejoin').listeners.click();
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'Rejoin launches the engine');
		assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
		assert.strictEqual(shell.stub.fullscreen, fs0 + 1, 'the Rejoin click is the fullscreen gesture');
		assert.strictEqual(el('lobby-modal').hidden, true, 'the lobby gives way to the game');
		assert.strictEqual(sockets[0].closedWith && sockets[0].closedWith.code, 1000);
	}

	// A guest sees the same read-only window.
	{
		const shell = await page();
		shell.sockets[0].open();
		state(shell, 'Rival', 'playing');
		assert.strictEqual(shell.el('lb-start').hidden, true);
		assert.strictEqual(shell.el('lb-edit').hidden, true);
		assert.strictEqual(shell.el('lb-rejoin').hidden, false);
		shell.el('lb-rejoin').listeners.click();
		await shell.settle();
		shell.sandbox.Module.onExit(0);
		assert.deepStrictEqual(shell.navigation.at(-1), ['assign', '/?lobby=room-live&view=lobby'], 'Rejoin identifies a room even without a listing marker');
	}

	// Without view=lobby a live room's invite still joins the game directly.
	{
		const shell = await page({search: '?game=d2&lobby=room-live'});
		assert.strictEqual(shell.sockets.length, 0, 'no lobby socket for a plain live invite');
		assert.strictEqual(shell.scripts.length, 1, 'the plain live invite joins the game');
	}

	// The room turns post-game while the window is open: the same window becomes the post-game lobby.
	{
		const shell = await page({hostToken: 'host-secret'});
		const {el, sockets} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-start').disabled = true; // a Start that was pending in an earlier phase
		state(shell, 'Ace', 'postgame', {post_game: true, summary: {mission_title: 'Mine', level: 1, winner: 'Rival', players: [{name: 'Rival', kills: 3, deaths: 1}]}});
		assert.strictEqual(el('lb-rejoin').hidden, true, 'Rejoin is gone');
		assert.strictEqual(el('lb-start').hidden, false, 'the host can start the next match');
		assert.strictEqual(el('lb-start').textContent, 'Start Next Match');
		assert.strictEqual(el('lb-start').disabled, false, 'Start Next Match is enabled');
		assert.ok(!/in progress/.test(el('lb-wait').textContent));
		assert.strictEqual(sockets.length, 1, 'no new socket, no reload');
		// Start Next Match boots the engine in this fresh page.
		const started = shell.scripts.length;
		sockets[0].receive({type: 'starting', ws_url: '/ws/game/room-live', token: 'tok'});
		await shell.settle();
		assert.strictEqual(shell.scripts.length, started + 1, 'the next match boots an engine');
	}

	// A Rejoin whose answer arrives after the room turned post-game does not boot the ended match.
	{
		const shell = await page();
		const {el, sockets, scripts, sandbox} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		const inner = sandbox.fetch;
		let release;
		sandbox.window.fetch = sandbox.fetch = (u, o) => (u === '/api/servers/room-live' ? new Promise((r) => { release = () => r(inner(u, o)); }) : inner(u, o));
		el('lb-rejoin').listeners.click();
		await shell.settle();
		state(shell, 'Ace', 'postgame', {post_game: true});
		release();
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'the ended match is not rejoined');
		assert.strictEqual(shell.stub.fullscreen, 0, 'no fullscreen for it either');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the post-game lobby stays open');
	}

	// The room closes under the window: a toast, and the window is gone.
	{
		const shell = await page();
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		shell.sockets[0].receive({type: 'closed', message: 'The lobby was closed.'});
		assert.strictEqual(shell.el('lobby-modal').hidden, true);
		assert.strictEqual(shell.el('notice-modal').hidden, false, 'the notice modal explains');
		assert.strictEqual(shell.el('notice-text').textContent, 'The lobby was closed.');
	}

	// An unknown room (404) toasts and opens no window.
	{
		const shell = await page({search: '?game=d2&lobby=gone&view=lobby'});
		assert.strictEqual(shell.sockets.length, 0);
		assert.ok(/closed/.test(toasts(shell)), 'a vanished room toasts: ' + toasts(shell));
	}

	// A protected live room: the host token is traded for a join token; the password prompt is the fallback and
	// opens the lobby window, not a game join.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		assert.deepStrictEqual(shell.hostTokenCalls.map((c) => c.url), ['/api/rooms/room-live/host-token']);
		assert.ok(/token=host-join-tok/.test(shell.sockets[0].url), shell.sockets[0].url);
		assert.strictEqual(shell.scripts.length, 0);
	}
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			setup: (s) => { s.replies.hostToken = () => ({status: 429, body: {}}); }});
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a refused exchange falls back to the password');
		assert.strictEqual(shell.sockets.length, 0);
		shell.el('pw-input').value = 'secret';
		await shell.el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(shell.sockets.length, 1, 'the password opens the lobby window');
		assert.ok(/\/ws\/lobby\/room-live/.test(shell.sockets[0].url) && /token=tok-1/.test(shell.sockets[0].url), shell.sockets[0].url);
		assert.strictEqual(shell.scripts.length, 0, 'a playing listing is not booted as a game join');
	}
	// The room vanished between the listing and the token exchange: a toast, no password prompt.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			setup: (s) => { s.replies.hostToken = () => ({status: 404, body: {error: 'no such room'}}); }});
		assert.strictEqual(shell.el('password-modal').hidden, true, 'no password prompt for a room that is gone');
		assert.ok(/closed/.test(toasts(shell)), toasts(shell));
		assert.strictEqual(shell.sockets.length, 0);
	}
	// A join check that finishes after post-game cannot open a protected Rejoin prompt.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true, allow_join_in_progress: false}});
		const {el, sockets, replies} = shell;
		sockets[0].open();
		state(shell, 'Rival', 'playing');
		let answer;
		replies.joinCheck = () => new Promise((resolve) => { answer = resolve; });
		const rejoin = el('lb-rejoin').listeners.click();
		await shell.settle();
		state(shell, 'Rival', 'postgame', {post_game: true});
		answer({status: 200, body: {admitted: true}});
		await rejoin;
		await shell.settle();
		assert.strictEqual(el('password-modal').hidden, true, 'a late join check cannot open a password prompt');
	}
	// A protected Rejoin that passes the join check can submit its password and boot.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true, allow_join_in_progress: false}});
		const {el, sockets, scripts} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		assert.strictEqual(el('password-modal').hidden, false, 'Rejoin opens the password prompt');
		assert.strictEqual(shell.stub.fullscreen, 0, 'the launcher stays visible until the password is accepted');
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'the password boots the engine');
		const joined = [];
		const engine = shell.sandbox.Module;
		engine.dxxWebConnectServer = (url) => { joined.push(url); return true; };
		engine.postRun[0]();
		assert.deepStrictEqual(joined, ['wss://play.test/ws/game/room-live?token=tok-1']);
		assert.strictEqual(el('password-modal').hidden, true, 'launch clears the prompt');
	}
	// The lobby stays open underneath a Rejoin prompt and its post-game turn cancels the join.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		const {el, sockets, scripts} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-rejoin').listeners.click();
		await shell.settle();
		assert.strictEqual(el('password-modal').hidden, false, 'the password prompt opens for Rejoin');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays connected underneath');
		state(shell, 'Ace', 'postgame', {post_game: true});
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'a password given after the match ended boots nothing');
		assert.strictEqual(el('password-modal').hidden, true, 'the post-game turn closes the Rejoin prompt');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays as the post-game window');
	}
	// A room that closes under a Rejoin prompt takes the prompt with it.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		shell.el('lb-rejoin').listeners.click();
		await shell.settle();
		assert.strictEqual(shell.el('password-modal').hidden, false);
		shell.sockets[0].receive({type: 'closed', message: 'The lobby was closed.'});
		assert.strictEqual(shell.el('password-modal').hidden, true, 'a closed room clears the Rejoin prompt');
	}
	// Dismissing the Rejoin prompt closes only the prompt, and a late auth answer after that boots nothing.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		const {el, scripts} = shell;
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-rejoin').listeners.click();
		await shell.settle();
		let answer;
		shell.replies.auth = () => new Promise((r) => { answer = r; });
		el('pw-input').value = 'secret';
		const pending = el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		shell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
		assert.strictEqual(el('password-modal').hidden, true, 'Escape closes the prompt');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays open under a dismissed prompt');
		answer({status: 200, body: {token: 'late-tok'}});
		await pending;
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'a late auth answer after dismissal boots nothing');
		assert.strictEqual(el('lobby-modal').hidden, false, 'and leaves the lobby open');
	}
	// Dismissing the prompt after authentication succeeded, while the retail-data check is pending, boots nothing.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		const {el, scripts} = shell;
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-rejoin').listeners.click();
		await shell.settle();
		let release;
		shell.have.hold = new Promise((r) => { release = r; });
		el('pw-input').value = 'secret';
		const pending = el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		shell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
		assert.strictEqual(el('password-modal').hidden, true, 'Escape closes the prompt');
		release();
		await pending;
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'dismissal during the data check boots nothing');
		assert.strictEqual(el('lobby-modal').hidden, false, 'and leaves the lobby open');
	}
	// A Rejoin still waiting for pilot settings keeps its prompt cancelable until launch commits.
	{
		let releaseSettings;
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			beforeShell: (sandbox) => {
				sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSettings = resolve; });
			}});
		const {el, sockets, scripts} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		assert.strictEqual(scripts.length, 0, 'the engine waits for pilot settings');
		assert.strictEqual(el('password-modal').hidden, false, 'the pending launch still owns the prompt');
		state(shell, 'Ace', 'postgame', {post_game: true});
		assert.strictEqual(el('password-modal').hidden, true, 'post-game clears the prompt during the settings read');
		releaseSettings(null);
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'the late settings read cannot boot the ended match');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the same lobby stays open');
	}
	// A fullscreen request may finish after the lobby has canceled Rejoin.
for (const mode of ['none', 'start', 'rejected']) {
		const startNextMatch = mode !== 'none';
		let releaseSettings;
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			beforeShell: (sandbox) => {
				sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSettings = resolve; });
			}});
		const {el, sockets, scripts, sandbox, stub} = shell;
		const viewport = el('play-surface');
		const requestFullscreen = viewport.requestFullscreen;
		let finishFullscreen;
		viewport.requestFullscreen = () => new Promise((resolve) => {
			finishFullscreen = () => resolve(requestFullscreen());
		});
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		assert.ok(finishFullscreen, 'Rejoin has a fullscreen request in flight');
		assert.strictEqual(sandbox.document.fullscreenElement, null);

		state(shell, 'Ace', 'postgame', {post_game: true});
		assert.strictEqual(el('password-modal').hidden, true);
		if (startNextMatch) {
			// A rejected newer request cannot own the fullscreen an older canceled request enters later.
			viewport.requestFullscreen = mode === 'rejected' ? () => Promise.reject(new Error('denied')) : requestFullscreen;
			await el('launch-fullscreen').listeners.click();
			if (mode === 'start')
				assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'a newer launch owns fullscreen');
		}
		const exits = stub.exits;
		finishFullscreen();
		releaseSettings(null);
		await shell.settle();
		// The newer launch is its own boot; only the canceled Rejoin must not add a second one.
		assert.strictEqual(scripts.length, startNextMatch ? 1 : 0, 'the canceled Rejoin cannot boot');
		assert.strictEqual(el('lobby-modal').hidden, startNextMatch);
		assert.strictEqual(sandbox.document.fullscreenElement, mode === 'start' ? viewport : null,
			'a late Rejoin request releases fullscreen unless a live newer launch owns it');
			assert.strictEqual(stub.exits, exits + (mode === 'start' ? 0 : 1));
	}
	// Three requests: canceled A enters fullscreen while C is pending; superseded B rejects first, which must not
	// clear A's deferred release, so C's later rejection still lets go of fullscreen.
	{
		let releaseSettings;
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			beforeShell: (sandbox) => {
				sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSettings = resolve; });
			}});
		const {el, sockets, sandbox} = shell;
		const viewport = el('play-surface');
		const requestFullscreen = viewport.requestFullscreen;
		let finishA;
		viewport.requestFullscreen = () => new Promise((resolve) => { finishA = () => resolve(requestFullscreen()); });
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		assert.ok(finishA, 'request A is in flight');
		state(shell, 'Ace', 'postgame', {post_game: true});
		let rejectB;
		let rejectC;
		viewport.requestFullscreen = () => new Promise((resolve, reject) => { rejectB = reject; });
		await el('launch-fullscreen').listeners.click();
		assert.ok(rejectB, 'request B is in flight');
		viewport.requestFullscreen = () => new Promise((resolve, reject) => { rejectC = reject; });
		await el('launch-fullscreen').listeners.click();
		assert.ok(rejectC, 'request C is in flight');
		finishA();
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'A is kept while C may still acquire fullscreen');
		// More rejected requests than the history holds must not evict the request owing a deferred release.
		for (let i = 0; i < 20; i++) {
			viewport.requestFullscreen = () => Promise.reject(new Error('denied'));
			await el('launch-fullscreen').listeners.click();
			await shell.settle();
		}
		assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'A is kept while B and C are pending');
		rejectB(new Error('denied'));
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'B rejecting leaves the pending C its chance');
		rejectC(new Error('denied'));
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, null, 'A is released once no newer request can acquire fullscreen');
		releaseSettings(null);
	}
	// A canceled request whose promise is still pending must outlive the history pruning: when it enters
	// fullscreen later, newer requests have to be able to see and release it.
	{
		let releaseSettings;
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			beforeShell: (sandbox) => {
				sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSettings = resolve; });
			}});
		const {el, sockets, sandbox} = shell;
		const viewport = el('play-surface');
		const requestFullscreen = viewport.requestFullscreen;
		let finishA;
		viewport.requestFullscreen = () => new Promise((resolve) => { finishA = () => resolve(requestFullscreen()); });
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		assert.ok(finishA, 'request A is in flight');
		state(shell, 'Ace', 'postgame', {post_game: true});
		for (let i = 0; i < 20; i++) {
			viewport.requestFullscreen = () => Promise.reject(new Error('denied'));
			await el('launch-fullscreen').listeners.click();
			await shell.settle();
		}
		let rejectC;
		viewport.requestFullscreen = () => new Promise((resolve, reject) => { rejectC = reject; });
		await el('launch-fullscreen').listeners.click();
		assert.ok(rejectC, 'request C is in flight');
		finishA();
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'A is kept while C may still acquire fullscreen');
		rejectC(new Error('denied'));
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, null, 'a pruned-while-pending A is still released when C rejects');
		releaseSettings(null);
	}
	{
		// A newer launch was granted fullscreen and the user exited it; a canceled older request that resolves
		// afterwards must not drag the lobby back into fullscreen.
		let releaseSettings;
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			beforeShell: (sandbox) => {
				sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSettings = resolve; });
			}});
		const {el, sockets, sandbox} = shell;
		const viewport = el('play-surface');
		const requestFullscreen = viewport.requestFullscreen;
		let finishA;
		viewport.requestFullscreen = () => new Promise((resolve) => { finishA = () => resolve(requestFullscreen()); });
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		await el('lb-rejoin').listeners.click();
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		assert.ok(finishA, 'request A is in flight');
		state(shell, 'Ace', 'postgame', {post_game: true});
		viewport.requestFullscreen = requestFullscreen;
		await el('launch-fullscreen').listeners.click();
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, viewport, 'the newer launch was granted fullscreen');
		sandbox.document.fullscreenElement = null;
		shell.docListeners.fullscreenchange();
		finishA();
		await shell.settle();
		assert.strictEqual(sandbox.document.fullscreenElement, null, 'a late canceled request does not re-enter fullscreen');
		releaseSettings(null);
	}
}

function listingClock() {
	let now = 0;
	const timers = new Map();
	return {
		install(sandbox) {
			const {setTimeout, clearTimeout} = sandbox;
			sandbox.performance.now = () => now;
			sandbox.setTimeout = (fn, delay) => {
				if (delay < 10000)
					return setTimeout(fn, delay);
				const id = Symbol();
				timers.set(id, {fn, due: now + delay});
				return id;
			};
			sandbox.clearTimeout = (id) => typeof id === 'symbol' ? timers.delete(id) : clearTimeout(id);
		},
		async tick(ms) {
			const end = now + ms;
			for (;;) {
				const next = [...timers].filter(([, timer]) => timer.due <= end)
					.sort((a, b) => a[1].due - b[1].due)[0];
				if (!next)
					break;
				const [id, timer] = next;
				timers.delete(id);
				now = timer.due;
				timer.fn();
				await settle();
			}
			now = end;
		},
	};
}

async function listingStreamScenarios() {
	const clock = listingClock();
	const shell = makeShell(BASE_CFG, '/', true, undefined, clock.install);
	const {streams, net, sandbox, docListeners, servers, scripts} = shell;
	const requests = (url) => net.filter((req) => req.url === url).length;
	await shell.settle();
	const first = streams[0];
	assert.strictEqual(first.url, '/api/servers/stream');
	assert.ok(rowFor(shell, 'Open Arena'), 'a stream snapshot renders the list');
	assert.strictEqual(rowFor(shell, 'Open Arena').children.length, 5, 'the server row has no RTT cell');
	assert.ok(!rowFor(shell, 'Open Arena').children.some((td) => /rtt/.test(td.className || '')), 'no cell carries an rtt class');
	assert.strictEqual(requests('/api/servers'), 0);
	assert.strictEqual(requests('/api/ping'), 0, 'the page never probes /api/ping');
	const arena = Object.assign({}, servers[0], {name: 'Updated Arena'});
	first.emit('servers', {servers: [arena]});
	assert.ok(rowFor(shell, 'Updated Arena'), 'an updated snapshot replaces the old list');
	assert.strictEqual(rowFor(shell, 'Open Arena'), undefined);

	sandbox.document.hidden = true;
	docListeners.visibilitychange();
	assert.strictEqual(first.readyState, 2, 'hiding the tab closes the stream');
	await clock.tick(120000);
	assert.strictEqual(requests('/api/ping'), 0, 'the page never probes /api/ping');
	assert.strictEqual(requests('/api/servers'), 0);
	sandbox.document.hidden = false;
	docListeners.visibilitychange();
	await shell.settle();
	const resumed = streams[1];
	assert.strictEqual(resumed.url, '/api/servers/stream');
	assert.ok(rowFor(shell, 'Open Arena'), 'visibility resumes with a fresh snapshot');
	assert.strictEqual(requests('/api/ping'), 0, 'the page never probes /api/ping');
	await clock.tick(60000);
	assert.strictEqual(requests('/api/ping'), 0, 'the page never probes /api/ping');

	joinButton(shell, 'Open Arena').listeners.click({stopPropagation() {}});
	await shell.settle();
	assert.strictEqual(scripts.length, 1);
	assert.strictEqual(resumed.readyState, 2, 'engine boot closes the list stream');
	await clock.tick(120000);
	assert.strictEqual(requests('/api/ping'), 0, 'the page never probes /api/ping');
	assert.strictEqual(requests('/api/servers'), 0);
	scripts[0].onerror();
	await shell.settle();
	assert.strictEqual(streams[2].url, '/api/servers/stream', 'engine load failure resumes live updates');

	const fallbackClock = listingClock();
	const fallback = makeShell(BASE_CFG, '/', true, undefined, fallbackClock.install);
	await fallback.settle();
	const failedStream = fallback.streams[0];
	const listReads = () => fallback.net.filter((req) => req.url === '/api/servers').length;
	failedStream.drop();
	failedStream.drop();
	assert.strictEqual(listReads(), 0, 'transient errors let EventSource reconnect');
	failedStream.drop();
	await fallback.settle();
	assert.strictEqual(failedStream.readyState, 2);
	assert.strictEqual(listReads(), 1);
	await fallbackClock.tick(29999);
	assert.strictEqual(listReads(), 1);
	await fallbackClock.tick(1);
	assert.strictEqual(listReads(), 2, 'fallback refreshes after 30 seconds');
	fallback.sandbox.document.hidden = true;
	fallback.docListeners.visibilitychange();
	await fallbackClock.tick(60000);
	assert.strictEqual(listReads(), 2);

	const unsupported = makeShell(BASE_CFG, '/', true, undefined, (s) => { delete s.EventSource; });
	await unsupported.settle();
	assert.strictEqual(unsupported.net.filter((req) => req.url === '/api/servers').length, 1);
	assert.ok(rowFor(unsupported, 'Open Arena'));
}

// An Audio stand-in that records which sound files play.
function audioRecorder() {
	const played = [];
	return {played, install: (sandbox) => {
		sandbox.Audio = class {
			constructor(src) { this.src = src; this.volume = 1; this.currentTime = 0; }
			play() { played.push(this.src.replace('/assets/sounds/', '')); return Promise.resolve(); }
		};
	}};
}

const lineText = (el) => el('lb-chat-log').children.map((c) => c.textContent.replace(/^\d\d:\d\d/, ''));

// The gateway's start countdown: system lines, their sounds, the host's Cancel Countdown button and the host-away note.
async function countdownScenarios() {
	// Members see countdown lines as system lines and hear countdown.wav / game_start.wav instead of chat1.wav.
	{
		const audio = audioRecorder();
		const shell = await guestLobbyShell('Lobby Open', audio.install);
		const {el, ws} = shell;
		ws.open();
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		const say = (ev) => ws.receive(Object.assign({type: 'chat', ts: CHAT_TS, from: '', text: '', badge: ''}, ev));
		say({text: '3', cue: 'countdown'});
		say({text: '2', cue: 'countdown'});
		say({text: '1', cue: 'countdown'});
		say({text: 'Prepare for Descent!', cue: 'go'});
		assert.deepStrictEqual(audio.played, ['countdown.wav', 'countdown.wav', 'countdown.wav', 'game_start.wav'], 'each number plays countdown.wav and the go line game_start.wav, never chat1.wav');
		assert.deepStrictEqual(lineText(el), ['3', '2', '1', 'Prepare for Descent!'], 'system lines show no callsign');
		assert.ok(el('lb-chat-log').children.every((c) => c.classes.has('lb-chat-system')), 'they are system lines');
		say({text: 'Countdown cancelled by the host.'});
		assert.deepStrictEqual(audio.played.slice(4), ['chat1.wav'], 'a system line without a cue sounds like chat');
		// The intro and the post-game results are silent system lines.
		audio.played.length = 0;
		say({text: 'Game is starting...'});
		say({text: 'Game complete! Winner: Host', cue: 'summary'});
		say({text: '- Host | k/d 7/2', cue: 'summary'});
		assert.deepStrictEqual(audio.played, [], 'the intro and summary lines play no sound');
		assert.deepStrictEqual(lineText(el).slice(-3), ['Game is starting...', 'Game complete! Winner: Host', '- Host | k/d 7/2'], 'they render without a callsign');
		assert.ok(el('lb-chat-log').children.slice(-3).every((c) => c.classes.has('lb-chat-system')), 'as system lines');
		audio.played.length = 0;
		say({text: 'Ace joined the lobby.', cue: 'presence'});
		assert.deepStrictEqual(audio.played, [], 'a presence line plays no chat blip (the roster diff sounds join1)');
		audio.played.length = 0;
		el('lb-chat-log').textContent = '';
		say({text: 'Countdown cancelled by the host.'});
		audio.played.length = 0;
		assert.ok(/\.lb-chat-system\s*\{[^}]*var\(--accent-teal\)/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.css'), 'utf8')), 'system lines use the accent colour');
		// Structured spans: highlighted parts are classed spans, everything is text, never markup.
		el('lb-chat-log').textContent = '';
		const evil = '<img src=x onerror=1>';
		const spans = [{t: 'Game on '}, {t: 'Hydros2', hl: true}, {t: ' complete! Tie: '}, {t: 'Ben', hl: true}, {t: ', '}, {t: evil, hl: true}];
		say({text: 'Game on Hydros2 complete! Tie: Ben, ' + evil, cue: 'summary', spans});
		say({text: '- Ben | k/d 5/2', cue: 'summary'});
		const [hlLine, plainLine] = el('lb-chat-log').children;
		const body = hlLine.children[hlLine.children.length - 1];
		assert.deepStrictEqual(body.children.filter((c) => c.classes.has('lb-chat-hl')).map((c) => c.textContent), ['Hydros2', 'Ben', evil], 'exactly the highlighted parts carry the class');
		assert.strictEqual(body.textContent, 'Game on Hydros2 complete! Tie: Ben, ' + evil, 'the rendered text is the plain text, literal');
		assert.ok(body.children.every((c) => c.tag !== 'img'), 'no element is built from a name');
		assert.strictEqual(plainLine.children[plainLine.children.length - 1].children.length, 0, 'a line without spans is one text run');
		assert.strictEqual(plainLine.children[plainLine.children.length - 1].textContent, '- Ben | k/d 5/2');
		ws.receive({type: 'chat_history', messages: [{ts: CHAT_TS, from: '', text: 'Game on M complete! Winner: Ben', badge: '', cue: 'summary', spans: [{t: 'Game on '}, {t: 'M', hl: true}, {t: ' complete! Winner: '}, {t: 'Ben', hl: true}]}]});
		assert.strictEqual(el('lb-chat-log').children[0].children.slice(-1)[0].children.filter((c) => c.classes.has('lb-chat-hl')).length, 2, 'history spans render too');
		// The roster and chat keep the typed capital.
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Ben', players: [{slot: 1, name: 'Ben', host: true}]}));
		ws.receive({type: 'chat', ts: CHAT_TS, from: 'Ben', text: 'hi', badge: ''});
		assert.ok(/Ben: hi/.test(lineText(el).slice(-1)[0]), 'chat shows Ben with a capital');
		assert.ok(/Ben/.test(el('lb-roster').textContent), 'the roster shows Ben with a capital');
		// History replays only render.
		audio.played.length = 0;
		ws.receive({type: 'chat_history', messages: [{ts: CHAT_TS, from: '', text: '3', badge: '', cue: 'countdown'}, {ts: CHAT_TS, from: '', text: 'Prepare for Descent!', badge: '', cue: 'go'},
			{ts: CHAT_TS, from: 'Host', text: 'hi', badge: ''}]});
		assert.deepStrictEqual(audio.played, [], 'chat_history plays nothing');
		assert.deepStrictEqual(lineText(el), ['3', 'Prepare for Descent!', 'Host: hi']);
		// Host reconnecting.
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: '', host_away: true, players: [{slot: 1, name: 'Ace', host: false}]}));
		assert.strictEqual(el('lb-wait').textContent, 'Host reconnecting…');
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		assert.strictEqual(el('lb-wait').textContent, 'Waiting for host to start...');
	}

	// A lobby member watching a live match hears game_complete.wav once when it ends; late openers and players in the match do not.
	{
		const audio = audioRecorder();
		const shell = await guestLobbyShell('Lobby Open', audio.install);
		const {el, ws} = shell;
		ws.open();
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'postgame', post_game: true}));
		assert.deepStrictEqual(audio.played, [], 'a window first opened in post-game plays nothing');
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'playing'}));
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'playing'}));
		assert.ok(!audio.played.includes('game_complete.wav'), 'no sound while the match runs');
		audio.played.length = 0;
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'postgame', post_game: true}));
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'postgame', post_game: true}));
		assert.deepStrictEqual(audio.played, ['game_complete.wav'], 'the match end plays game_complete.wav once');
		// A player whose lobby window is not up (in the engine) hears nothing.
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'playing'}));
		audio.played.length = 0;
		el('lobby-modal').hidden = true;
		ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', state: 'postgame', post_game: true}));
		assert.deepStrictEqual(audio.played, [], 'no lobby window, no sound');
	}

	// The host's Start button is Cancel Countdown while the gateway counts down, and Cancel releases the gesture.
	{
		const shell = await hostedLobbyShell();
		const {el, ws, stub} = shell;
		const seen = [];
		shell.replies.lobby = (url, opts) => {
			seen.push({url, method: opts.method, token: opts.headers['X-Host-Token']});
			return url.endsWith('/start') ? {status: 202, body: {countdown: 3}} : {status: 200, body: {cancelled: true}};
		};
		el('lb-start').listeners.click();
		assert.strictEqual(stub.fullscreen, 0, 'the Start click takes no fullscreen');
		await shell.settle();
		assert.strictEqual(el('lb-start').disabled, true, 'Start waits for the countdown state');
		ws.receive(lobbyState({countdown: true}));
		assert.strictEqual(el('lb-start').textContent, 'Cancel Countdown');
		assert.strictEqual(el('lb-start').disabled, false, 'Cancel Countdown is enabled');
		await el('lb-start').listeners.click();
		await shell.settle();
		assert.deepStrictEqual(seen.slice(1), [{url: '/api/rooms/room-l1/start/cancel', method: 'POST', token: 'host-tok'}], 'the button calls the cancel endpoint');
		assert.strictEqual(stub.fullscreen, 0, 'no fullscreen was taken or released');
		assert.strictEqual(el('lb-start').textContent, 'Start Game');
		assert.strictEqual(el('lb-start').disabled, false);
		ws.receive(lobbyState({}));
		assert.strictEqual(el('lb-start').textContent, 'Start Game', 'it stays Start Game after the cancelled state');
		// A cancel by someone else (the host's own socket drop) flips it back as well.
		el('lb-start').listeners.click();
		await shell.settle();
		ws.receive(lobbyState({countdown: true}));
		assert.strictEqual(el('lb-start').textContent, 'Cancel Countdown');
		ws.receive(lobbyState({}));
		assert.strictEqual(el('lb-start').textContent, 'Start Game');
		assert.strictEqual(el('lb-start').disabled, false);
		// After the go line Cancel is gone, and a failed launch restores Start.
		el('lb-start').listeners.click();
		await shell.settle();
		ws.receive(lobbyState({countdown: true}));
		ws.receive({type: 'chat', ts: CHAT_TS, from: '', text: 'Prepare for Descent!', badge: '', cue: 'go'});
		assert.strictEqual(el('lb-start').disabled, true, 'Start cannot be pressed after the go line');
		ws.receive({type: 'error', message: 'the room failed to start'});
		assert.strictEqual(el('lb-error').textContent, 'the room failed to start');
		assert.strictEqual(el('lb-start').disabled, false, 'a failed launch restores Start');
		assert.strictEqual(el('lb-start').textContent, 'Start Game');
	}

	// A host who arrives while a countdown runs (reconnect or promotion) sees Cancel Countdown from the state alone.
	{
		const shell = await hostedLobbyShell();
		shell.ws.receive(lobbyState({countdown: true}));
		assert.strictEqual(shell.el('lb-start').textContent, 'Cancel Countdown');
	}
}

// After a reload the tab leads back to the room it was in.
async function resumeScenarios() {
	const boot = async (setup) => {
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}));
		shell.el('resume-modal').hidden = true; // index.html ships it hidden
		setup(shell);
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		return shell;
	};
	// A match the browser may join: a prominent prompt, and one click joins through the normal path.
	{
		const shell = await boot((sh) => sh.session.set('dxx.lastRoom', 'open'));
		const {el, scripts, stub, session} = shell;
		assert.strictEqual(el('resume-modal').hidden, false, 'the Join prompt shows');
				assert.strictEqual(scripts.length, 0, 'nothing boots without a click');
		assert.strictEqual(stub.fullscreen, 0, 'no fullscreen without a click');
		await el('resume-join').listeners.click();
		await shell.settle();
		assert.strictEqual(el('resume-modal').hidden, true, 'the prompt closes');
		assert.strictEqual(scripts.length, 1, 'the click joins the match');
		assert.strictEqual(stub.fullscreen, 1, 'the click is the fullscreen gesture');
		assert.strictEqual(session.has('dxx.lastRoom'), false, 'entering the match forgets the room');
	}
	// A refusal, a vanished room: silently the normal list.
	{
		const shell = await boot((sh) => { sh.session.set('dxx.lastRoom', 'open'); sh.replies.joinCheck = () => ({status: 409, body: {error: 'no'}}); });
		assert.strictEqual(shell.el('resume-modal').hidden, true, 'a refused join shows no prompt');
		assert.strictEqual(shell.session.has('dxx.lastRoom'), false);
		assert.strictEqual(shell.el('notice-text').textContent, '', 'and says nothing');
	}
	{
		const shell = await boot((sh) => sh.session.set('dxx.lastRoom', 'gone-room'));
		assert.strictEqual(shell.el('resume-modal').hidden, true, 'a vanished room shows no prompt');
		assert.strictEqual(shell.session.has('dxx.lastRoom'), false);
		assert.strictEqual(shell.scripts.length, 0);
	}
	// Declining forgets it.
	{
		const shell = await boot((sh) => sh.session.set('dxx.lastRoom', 'open'));
		shell.el('resume-dismiss').listeners.click();
		assert.strictEqual(shell.el('resume-modal').hidden, true);
		assert.strictEqual(shell.session.has('dxx.lastRoom'), false);
	}
	// A lobby still staging reopens its window.
	{
		const shell = await boot((sh) => sh.session.set('dxx.lastRoom', 'room-open'));
		assert.strictEqual(shell.el('lobby-modal').hidden, false, 'the lobby window reopens');
		assert.strictEqual(shell.sockets.length, 1);
		assert.ok(shell.sockets[0].url.includes('/ws/lobby/room-open'));
		assert.strictEqual(shell.el('resume-modal').hidden, true);
	}
	// The remembered id follows the lobby window: a dropped socket keeps it, a deliberate exit forgets it.
	{
		const shell = await guestLobbyShell('Lobby Open');
		assert.strictEqual(shell.session.get('dxx.lastRoom'), 'room-open', 'a lobby is remembered');
		shell.ws.open();
		shell.ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		shell.ws.drop();
		assert.strictEqual(shell.session.get('dxx.lastRoom'), 'room-open', 'a lost connection (a reload) keeps it');
	}
	for (const how of ['leave', 'kicked', 'closed', 'starting', 'cancel']) {
		const shell = how === 'cancel' ? await hostedLobbyShell() : await guestLobbyShell('Lobby Open');
		const {el, ws, session} = shell;
		if (how !== 'cancel') {
			ws.open();
			ws.receive(lobbyState({id: 'room-open', name: 'Lobby Open', host: 'Host', players: [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}]}));
		}
		assert.ok(session.get('dxx.lastRoom'), how + ': remembered while in the lobby');
		if (how === 'leave') el('lb-leave').listeners.click();
		else if (how === 'kicked') ws.receive({type: 'kicked', message: 'The host removed you from the lobby.'});
		else if (how === 'closed') ws.receive({type: 'closed', message: 'The lobby was closed.'});
		else if (how === 'starting') ws.receive({type: 'starting', ws_url: '/ws/game/room-open', token: ''});
		else {
			shell.replies.lobby = () => ({status: 200, body: {closed: true}});
			el('lb-cancel').listeners.click();
		}
		await shell.settle();
		assert.strictEqual(session.has('dxx.lastRoom'), false, how + ': the remembered room is cleared');
	}
}

// L-29: the lobby's Settings button opens the player's Settings & Controls over the lobby.
async function lobbySettingsScenarios() {
	const esc = (shell) => shell.docListeners.keydown({key: 'Escape', code: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
	const players = [{slot: 1, name: 'Host', host: true}, {slot: 2, name: 'Ace', host: false}];

	// Present for guests and the host in staging, live and post-game phases.
	for (const role of ['guest', 'host']) {
		const shell = role === 'host' ? await hostedLobbyShell() : await guestLobbyShell('Lobby Open');
		const {el, ws} = shell;
		ws.open();
		const base = role === 'host' ? {} : {id: 'room-open', host: 'Host', players};
		for (const phase of [{state: 'staging'}, {state: 'playing'}, {state: 'postgame', post_game: true}]) {
			ws.receive(lobbyState(Object.assign({}, base, phase)));
			assert.notStrictEqual(el('lb-settings').hidden, true, role + ' sees Settings in ' + phase.state);
		}
	}

	const shell = await guestLobbyShell('Lobby Open');
	const {el, ws} = shell;
	ws.open();
	ws.receive(lobbyState({id: 'room-open', host: 'Host', players}));
	el('lb-settings').listeners.click();
	assert.strictEqual(el('settings-modal').hidden, false, 'Settings opens');
	assert.ok(el('settings-modal').classes.has('over-lobby'), 'Settings stacks above the lobby');
	assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays open');
	assert.strictEqual(ws.readyState, 1, 'the lobby socket stays connected');
	ws.receive({type: 'chat', ts: CHAT_TS, from: 'Host', text: 'still here'});
	const lines = el('lb-chat-log').children;
	assert.strictEqual(lines[lines.length - 1].children[1].textContent, 'Host: still here', 'chat keeps updating underneath');

	// Escape and the X close only Settings.
	esc(shell);
	assert.strictEqual(el('settings-modal').hidden, true, 'Escape closes Settings');
	assert.strictEqual(el('lobby-modal').hidden, false, 'Escape never leaves the lobby');
	assert.strictEqual(ws.readyState, 1);
	el('lb-settings').listeners.click();
	for (const btn of shell.sandbox.document.querySelectorAll('.modal-close'))
		if (btn.dataset && btn.dataset.close === 'settings-modal' && btn.listeners.click)
			btn.listeners.click();
	assert.strictEqual(el('lobby-modal').hidden, false, 'closing Settings returns to the lobby');

	// A match start closes Settings before the engine boots.
	el('lb-settings').listeners.click();
	ws.receive({type: 'starting', ws_url: '/ws/game/room-open', token: 'tok'});
	assert.strictEqual(el('settings-modal').hidden, true, 'starting closes Settings');
	assert.strictEqual(el('lobby-modal').hidden, true);
	await shell.settle();
	assert.strictEqual(shell.scripts.length, 1, 'the engine boots');

	// A kick or a closed lobby closes Settings and shows the notice.
	for (const ev of [{type: 'kicked', message: 'The host kicked you.'}, {type: 'closed', message: 'The lobby was closed.'}]) {
		const s = await guestLobbyShell('Lobby Open');
		s.ws.open();
		s.ws.receive(lobbyState({id: 'room-open', host: 'Host', players}));
		s.el('lb-settings').listeners.click();
		s.ws.receive(ev);
		assert.strictEqual(s.el('settings-modal').hidden, true, ev.type + ' closes Settings');
		assert.strictEqual(s.el('notice-modal').hidden, false, ev.type + ' shows the notice');
		assert.strictEqual(s.el('notice-text').textContent, ev.message);
	}
}

async function run() {
	await lobbySettingsScenarios();
	await listingStreamScenarios();
	await lobbyScenarios();
	await lobbyTeamScenarios();
	await levelViewerPowerupPanel();
	await createGamePowerupPanel();
	await countdownScenarios();
	await resumeScenarios();
	await passwordScenarios();
	await liveJoinCheckScenario();
	await createScenarios();
	await sharewareRoomCreateIsBlocked();
	await missionPickerScenarios();
	await defaultMissionScenario();
	await missionOrderScenario();
	await missionPackScenario();
	await gameAssetScenarios();
	await postGameInviteScenarios();
	await roomExitScenarios();
	await matchLobbyScenarios();
	await joinInProgressBrowserChecks();
	await anarchyOnlyModeScenario();
	await createFailureScenario();
	await delayedAnswerScenarios();
	await switchedGameScenarios();
	await singleplayerScenarios();
	await dataGateScenarios();
	await missingDataScenarios();
	await autostartScenarios();
	await demoOnlyScenarios();
	await soundFileScenarios();
	await callsignPromptScenarios();
	console.log('play_join_test.js ok');
}

module.exports = {run};

// Run on its own (node play_join_test.js); play_shell_test.js calls run() itself.
if (require.main === module) {
	run().catch((e) => {
		console.error(e);
		process.exit(1);
	});
}
