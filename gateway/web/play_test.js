// Mocked-DOM / mocked-FS Node tests for the browser shell modules (no browser,
// no audio, no pointer lock).  Run: node play_test.js
'use strict';
const assert = require('assert');
const nodeCrypto = require('crypto');
const Missions = require('./play/missions.js');
const Shareware = require('./play/shareware.js');
const Vote = require('./play/vote.js');
const Browser = require('./play/browser.js');
const Settings = require('./play/settings.js');
const fsx = require('fs');
const pathx = require('path');

const subtle = nodeCrypto.webcrypto.subtle;
const sha = (b) => nodeCrypto.createHash('sha256').update(b).digest('hex');

function mockFS() {
	const files = new Map();
	return {
		files,
		analyzePath: (p) => ({exists: files.has(p)}),
		mkdirTree() {},
		writeFile: (p, b) => files.set(p, Buffer.from(b)),
		unlink: (p) => files.delete(p),
		rename(a, b) { files.set(b, files.get(a)); files.delete(a); },
	};
}

function mockFetch(routes) {
	return async (url) => {
		const r = routes[url];
		if (r === undefined)
			return {ok: false, status: 404};
		const body = Buffer.isBuffer(r) ? r : Buffer.from(JSON.stringify(r));
		let sent = false;
		return {
			ok: true, status: 200, json: async () => JSON.parse(body.toString()),
			body: {getReader: () => ({read: async () => sent ? {done: true} : (sent = true, {done: false, value: new Uint8Array(body)})})},
			headers: {get: () => null},
		};
	};
}

function mkMission(slug, game, tamper) {
	const hog = Buffer.from('DHF' + slug.repeat(20));
	const desc = Buffer.from('name = ' + slug + '\n');
	const ext = game === 'd2' ? 'mn2' : 'msn';
	const base = '/api/missions/' + slug;
	const manifest = {
		slug, game, sha256: sha(hog), size: hog.length + desc.length,
		files: [
			{name: slug + '.' + ext, size: desc.length, sha256: sha(desc), url: base + '/files/' + slug + '.' + ext},
			{name: slug + '.hog', size: hog.length, sha256: tamper ? '0'.repeat(64) : sha(hog), url: base + '/files/' + slug + '.hog'},
		],
	};
	return {manifest, routes: {[base + '/manifest.json']: manifest, [base + '/files/' + slug + '.' + ext]: desc, [base + '/files/' + slug + '.hog']: hog}, hog, desc};
}

function el(tag) {
	return {tag, children: [], dataset: {}, style: {}, className: '', listeners: {}, hidden: false, text: '',
		get textContent() { return this.text; },
		set textContent(v) { this.text = v; if (v === '') this.children = []; },
		appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
		append(...cs) { cs.forEach((c) => this.appendChild(c)); },
		removeChild(c) { this.children.splice(this.children.indexOf(c), 1); },
		addEventListener(n, f) { this.listeners[n] = f; }};
}

(async function () {
	// Verified download into the game's missions dir.
	{
		const m = mkMission('adak', 'd2');
		const fs = mockFS();
		let persisted = 0;
		const events = [];
		const mgr = Missions.createMissionManager({game: 'd2', FS: fs, fetch: mockFetch(m.routes), subtle, persist: () => persisted++, onProgress: (e) => events.push(e.phase)});
		assert.strictEqual(await mgr.ensure('adak', m.manifest.sha256), true);
		assert.ok(fs.files.has('/home/web/.d2x-rebirth/missions/adak.hog'));
		assert.ok(fs.files.has('/home/web/.d2x-rebirth/missions/adak.mn2'));
		assert.deepStrictEqual([...fs.files.keys()].filter((k) => k.endsWith('.part')), []);
		assert.strictEqual(persisted, 1);
		assert.ok(events.includes('download') && events.at(-1) === 'done');
	}
	// A tampered file is rejected and nothing is mounted.
	{
		const m = mkMission('bad', 'd1', true);
		const fs = mockFS();
		const mgr = Missions.createMissionManager({game: 'd1', FS: fs, fetch: mockFetch(m.routes), subtle});
		assert.strictEqual(await mgr.ensure('bad', ''), false);
		assert.strictEqual(fs.files.size, 0);
	}
	// Wrong game, wrong hash, bad slug, path tricks.
	{
		const m = mkMission('adak', 'd2');
		const mgr = Missions.createMissionManager({game: 'd1', FS: mockFS(), fetch: mockFetch(m.routes), subtle});
		assert.strictEqual(await mgr.ensure('adak', ''), false);
		const mgr2 = Missions.createMissionManager({game: 'd2', FS: mockFS(), fetch: mockFetch(m.routes), subtle});
		assert.strictEqual(await mgr2.ensure('adak', 'f'.repeat(64)), false);
		await assert.rejects(mgr2.download('../etc', ''));
		const evil = mkMission('adak', 'd2');
		evil.manifest.files[0].name = '../x.mn2';
		const mgr3 = Missions.createMissionManager({game: 'd2', FS: mockFS(), fetch: mockFetch({'/api/missions/adak/manifest.json': evil.manifest}), subtle});
		assert.strictEqual(await mgr3.ensure('adak', ''), false);
	}
	// Non-blocking poll (mid-game change_mission) reports in-progress, then done once.
	{
		const m = mkMission('minerva', 'd2');
		const fs = mockFS();
		const mgr = Missions.createMissionManager({game: 'd2', FS: fs, fetch: mockFetch(m.routes), subtle});
		assert.strictEqual(mgr.poll('minerva', ''), 0);
		let result = 0;
		for (let i = 0; i < 200 && result === 0; ++i) {
			await new Promise((r) => setImmediate(r));
			result = mgr.poll('minerva', '');
		}
		assert.strictEqual(result, 1);
		assert.ok(fs.files.has('/home/web/.d2x-rebirth/missions/minerva.hog'));
	}
	// Shareware: file list, missing detection, verified install into IDBFS store.
	{
		const cfg = {shareware: {d1: [{name: 'descent.hog', url: '/shareware/d1/descent.hog', sha256: 'a', size: 5}, {name: 'descent.pig', url: '/shareware/d1/descent.pig', sha256: 'b', size: 6}]}};
		assert.strictEqual(Shareware.dataFileList('d2', cfg), null);
		const list = Shareware.dataFileList('d1', cfg);
		assert.deepStrictEqual(list.map((f) => f.path), ['/data/descent.hog', '/data/descent.pig']);
		assert.deepStrictEqual(Shareware.missingFiles('d1', new Set(['descent.hog'])), ['descent.pig']);
		assert.deepStrictEqual(Shareware.missingFiles('d2', new Set()), ['d2demo.hog', 'd2demo.ham', 'd2demo.pig']);
		const hog = Buffer.from('hogdata');
		const stored = [];
		const idb = {open: () => {
			const req = {};
			setImmediate(() => {
				req.result = {transaction: () => { const tx = {objectStore: () => ({put: (v, k) => stored.push([k, v])})}; setImmediate(() => tx.oncomplete()); return tx; }, close() {}, objectStoreNames: {contains: () => true}};
				req.onsuccess();
			});
			return req;
		}};
		const fileOk = {url: '/a', path: '/data/a', sha256: sha(hog), size: hog.length};
		await Shareware.installPack({fetch: mockFetch({'/a': hog}), subtle, indexedDB: idb}, [fileOk], () => {});
		assert.strictEqual(stored[0][0], '/data/a');
		await assert.rejects(Shareware.installPack({fetch: mockFetch({'/a': hog}), subtle, indexedDB: idb}, [{...fileOk, sha256: '0'.repeat(64)}], () => {}), /SHA-256 mismatch/);
		assert.strictEqual(stored.length, 1);
	}
	// Server browser filters, RTT, join URL.
	{
		const servers = [
			{id: 'a', name: 'D1 FFA', game: 'd1x', mode: 'Anarchy', mission: 'descent', players: 2, max_players: 8, player_list: [{name: 'Zed'}]},
			{id: 'b', name: 'D2 CTF', game: 'd2x', mode: 'CTF', mission: 'adak', mission_title: 'Adak', players: 0, max_players: 8, player_list: []},
			{id: 'c', name: 'D2 Full', game: 'd2x', mode: 'Anarchy', mission: 'stadium', players: 8, max_players: 8},
		];
		const ids = (f) => Browser.filterServers(servers, f).map((s) => s.id).join('');
		assert.strictEqual(ids({}), 'abc');
		assert.strictEqual(ids({game: 'd2'}), 'bc');
		assert.strictEqual(ids({mode: 'anarchy'}), 'ac');
		assert.strictEqual(ids({players: 'nonempty'}), 'ac');
		assert.strictEqual(ids({players: 'open'}), 'ab');
		assert.strictEqual(ids({text: 'zed'}), 'a');
		assert.strictEqual(ids({text: 'adak', game: 'd2'}), 'b');
		assert.deepStrictEqual(Browser.modes(servers), ['Anarchy', 'CTF']);
		const times = [0, 10, 100, 130, 200, 250];
		const rtt = await Browser.measureRtt({fetch: async () => ({ok: true, json: async () => ({pong: true})}), now: () => times.shift()}, '', 3);
		assert.strictEqual(rtt, 30); // samples 10, 30, 50 -> median 30
		assert.strictEqual(await Browser.measureRtt({fetch: async () => { throw new Error('x'); }, now: () => 0}, '', 2), null);
		assert.strictEqual(Browser.joinUrl({ws_url: '/ws/game/d1'}, {protocol: 'https:', host: 'h'}), 'wss://h/ws/game/d1');
		assert.strictEqual(Browser.joinUrl({ws_url: 'wss://x/y'}, {protocol: 'http:', host: 'h'}), 'wss://x/y');
	}
	// Vote overlay: tallies, casting, closed votes; toasts.
	{
		const doc = {createElement: el};
		const root = el('div');
		const casts = [];
		const overlay = Vote.createVoteOverlay(doc, root, (i) => casts.push(i), () => 1000);
		overlay.update({phase: 1, seconds: 20, my_vote: 255, options: [{slug: 'a', title: 'Adak', level: 1, votes: 3}, {slug: 'b', title: 'Athena', level: 2, votes: 1}]});
		assert.strictEqual(root.hidden, false);
		assert.strictEqual(root.children[0].textContent, 'VOTE FOR NEXT MAP - 20s');
		const cardA = root.children[1];
		assert.strictEqual(cardA.children[1].children[0].style.width, '75%');
		assert.strictEqual(cardA.children[2].textContent, '3');
		cardA.listeners.click({stopPropagation() {}});
		assert.deepStrictEqual(casts, [0]);
		assert.ok(root.children[1].className.includes('mine'));
		assert.strictEqual(overlay.key('2'), true);
		assert.deepStrictEqual(casts, [0, 1]);
		overlay.update({phase: 2, seconds: 0, my_vote: 1, options: [{slug: 'b', title: 'Athena', level: 2, votes: 4}]});
		assert.strictEqual(overlay.choose(0), false);
		overlay.update({phase: -1, seconds: 0, my_vote: 255, options: []});
		assert.strictEqual(root.hidden, true);
		overlay.stop();
		const toasts = el('div');
		const timers = [];
		const toast = Vote.createToaster(doc, toasts, (f) => timers.push(f));
		toast(1, 'Server restarting');
		assert.strictEqual(toasts.children[0].className, 'toast sev1');
		timers[0]();
		assert.strictEqual(toasts.children.length, 0);
	}
	// Settings & Controls model: defaults, persistence, sanitising, rebinding, engine payload.
	{
		const memory = () => { const m = new Map(); return {getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m}; };
		const store = memory();
		assert.deepStrictEqual(Settings.load(store), Settings.defaults(), 'missing storage -> defaults');
		const d = Settings.defaults();
		assert.strictEqual(d.graphics.resMode, 'fill');
		assert.deepStrictEqual(Settings.RESOLUTIONS.map((r) => r.label), ['Auto (Fill Window)', 'Auto (Original 4:3)', '1280x720', '1024x768', '800x600', '640x480']);
		assert.deepStrictEqual(Settings.TEXTURE_FILTERS.map((r) => r.label), ['Classic', 'Anisotropic', 'Linear']);
		assert.deepStrictEqual(Settings.SMOOTHING.map((r) => r.label), ['Off', 'Low 30ms', 'Default 60ms', 'High 120ms']);
		assert.deepStrictEqual(Settings.KEY_ACTIONS.map((a) => a.label), ['Forward', 'Reverse', 'Slide Left', 'Slide Right', 'Slide Up', 'Slide Down', 'Bank Left', 'Bank Right', 'Turn Left', 'Turn Right', 'Pitch Up', 'Pitch Down', 'Fire Primary', 'Fire Secondary', 'Flare', 'Afterburner', 'Automap', 'Rear View']);
		assert.ok(Settings.actionsFor('d2').some((a) => a.id === 'afterburner'));
		assert.ok(!Settings.actionsFor('d1').some((a) => a.id === 'afterburner'), 'Afterburner is D2 only');

		const s = Settings.load(store);
		s.graphics.resMode = '800x600';
		s.graphics.texFilter = 'anisotropic';
		s.audio.sfxVolume = 3;
		s.controls.mouseY = 12;
		s.controls.invertY = true;
		assert.strictEqual(Settings.rebind(s, 'flare', 'KeyG').ok, true);
		Settings.save(store, s);
		assert.deepStrictEqual(Settings.load(store), s, 'settings persist through localStorage');

		// Corrupt / hostile storage never escapes the valid ranges.
		store.setItem(Settings.STORAGE_KEY, JSON.stringify({graphics: {resMode: '9x9', gamma: 99, vsync: 'yes'}, audio: {sfxVolume: -4}, controls: {mouseX: 'abc', keys: {flare: 'Backquote', automap: 'F12', rear_view: 'NotAKey', forward: 'KeyT'}}}));
		const bad = Settings.load(store);
		assert.strictEqual(bad.graphics.resMode, 'fill');
		assert.strictEqual(bad.graphics.gamma, 8);
		assert.strictEqual(bad.graphics.vsync, false);
		assert.strictEqual(bad.audio.sfxVolume, 0);
		assert.strictEqual(bad.controls.mouseX, 8);
		assert.strictEqual(bad.controls.keys.flare, 'KeyF', 'reserved backtick falls back to default');
		assert.strictEqual(bad.controls.keys.automap, 'Tab', 'F12 is never bindable');
		assert.strictEqual(bad.controls.keys.rear_view, 'KeyR');
		assert.strictEqual(bad.controls.keys.forward, 'KeyT');
		store.setItem(Settings.STORAGE_KEY, '{not json');
		assert.deepStrictEqual(Settings.load(store), Settings.defaults());

		// Rebinding: reserved keys refused; a key moves instead of driving two controls.
		const r = Settings.defaults();
		for (const code of ['Backquote', 'F12', 'Bogus'])
			assert.strictEqual(Settings.rebind(r, 'flare', code).ok, false, code + ' refused');
		assert.strictEqual(r.controls.keys.flare, 'KeyF');
		assert.deepStrictEqual(Settings.rebind(r, 'flare', 'KeyW'), {ok: true, displaced: 'forward'});
		assert.strictEqual(r.controls.keys.forward, null);
		assert.strictEqual(r.controls.keys.flare, 'KeyW');
		Settings.resetKeys(r);
		assert.deepStrictEqual(r.controls.keys, Settings.defaults().controls.keys, 'reset to defaults');
		assert.deepStrictEqual(Settings.resetAll(store), Settings.defaults());
		assert.deepStrictEqual(Settings.load(store), Settings.defaults());

		// Engine payload: DOM code -> Descent KEY_* scancode, unbound = 0xff.
		const e = Settings.defaults();
		e.graphics.resMode = '1280x720';
		e.graphics.texFilter = 'linear';
		e.controls.keys.flare = null;
		Settings.rebind(e, 'fire_primary', 'Space');
		const p2 = Settings.toEngine(e, 'd2'), p1 = Settings.toEngine(e, 'd1');
		assert.strictEqual(p2.resMode, 2);
		assert.strictEqual(p2.resX, 1280);
		assert.strictEqual(p2.resY, 720);
		assert.strictEqual(p2.texFilter, 1);
		assert.strictEqual(p2.kb28, 0xff, 'unbound flare');
		assert.strictEqual(p2.kb25, 0x39, 'Space -> KEY_SPACEBAR');
		assert.strictEqual(p2.kb26, 0xff, 'Space was taken from Fire Secondary');
		assert.strictEqual(p2.kb46, 0x2A, 'D2 Afterburner = KEY_LSHIFT');
		assert.ok(!('kb46' in p1), 'D1 payload has no Afterburner slot');
		assert.strictEqual(Settings.toEngine(Settings.defaults(), 'd1').resMode, 0);
		const fourThree = Settings.defaults();
		fourThree.graphics.resMode = '43';
		assert.strictEqual(Settings.toEngine(fourThree, 'd1').resMode, 1);
		for (const v of Object.values(p2))
			assert.ok(Number.isInteger(v), 'engine payload is integers only');

		// Cross-check the JS tables against the C++ source of truth.
		const root = pathx.join(__dirname, '..', '..');
		const keyH = fsx.readFileSync(pathx.join(root, 'common', 'include', 'key.h'), 'utf8');
		const KEY = {};
		for (const m of keyH.matchAll(/#define\s+(KEY_\w+)\s+(0x[0-9A-Fa-f]+)/g))
			KEY[m[1]] = parseInt(m[2], 16);
		const kconfig = fsx.readFileSync(pathx.join(root, 'similar', 'main', 'kconfig.cpp'), 'utf8');
		const block = (startRe) => {
			const a = kconfig.search(startRe);
			assert.ok(a >= 0, 'kconfig block ' + startRe);
			return kconfig.slice(a, kconfig.indexOf('}}}', a));
		};
		const parseSlots = (text, game) => {
			const out = [];
			const marks = [];
			let on = true;
			for (const raw of text.split('\n')) {
				const line = raw.trim();
				if (/^#if\s+DXX_BUILD_DESCENT\s*==\s*1/.test(line)) on = game === 'd1';
				else if (/^#elif\s+DXX_BUILD_DESCENT\s*==\s*2/.test(line)) on = game === 'd2';
				else if (/^#endif/.test(line)) on = true;
				else if (on && /^\/\/\s*Invert pitch/.test(line)) marks.push(out.length);
				else if (on && line && !line.startsWith('//') && !line.startsWith('#') && !line.startsWith('/*'))
					for (const tok of line.split(',').map((t) => t.trim()).filter(Boolean))
						out.push(/^KEY_/.test(tok) ? KEY[tok] : parseInt(tok, 16));
			}
			return {slots: out, invertPitch: marks[0]};
		};
		for (const game of ['d1', 'd2']) {
			const {slots} = parseSlots(block(/\/\*\s*Keyboard\s*\*\/\s*\{\{\{/), game);
			for (const a of Settings.actionsFor(game))
				assert.strictEqual(slots[a.index], Settings.SCANCODES[a.def], game + ' default for ' + a.id + ' (slot ' + a.index + ') matches DefaultKeySettings');
		}
		// "Invert pitch" must stay Mouse[14] for apply_web_player_settings.
		const playsave = fsx.readFileSync(pathx.join(root, 'similar', 'main', 'playsave.cpp'), 'utf8');
		for (const game of ['d1', 'd2']) {
			const {invertPitch} = parseSlots(block(/\/\*\s*Mouse\s*\*\/\s*\{\{\{/), game);
			assert.ok(new RegExp('mouse_invert_pitch_index\\{' + invertPitch + '\\}').test(playsave), game + ' Mouse invert-pitch index ' + invertPitch + ' matches playsave.cpp');
		}
	}
	console.log('play_test.js ok');
}()).catch((e) => { console.error(e); process.exit(1); });
