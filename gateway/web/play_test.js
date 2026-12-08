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
const {fileBytes, headerFor, noHeader} = require('./game_data_fixture.js');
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

// IndexedDB stand-in for the /data database.  Requests complete asynchronously
// and the transaction completes once its requests are done, as in a browser.
// writes records every put and delete; opens counts open() calls.
function fakeIDB(initial) {
	const data = new Map(initial || []);
	const writes = {puts: [], deletes: [], opens: 0};
	const indexedDB = {
		open() {
			writes.opens++;
			const req = {};
			setImmediate(() => {
				req.result = {
					objectStoreNames: {contains: () => true}, close() {},
					transaction() {
						let pending = 0;
						let aborted = false;
						const tx = {};
						tx.abort = () => {
							aborted = true;
							setImmediate(() => { if (tx.onabort) tx.onabort(); });
						};
						const run = (fn) => {
							pending++;
							setImmediate(() => {
								fn();
								if (--pending === 0)
									setImmediate(() => { if (!aborted && tx.oncomplete) tx.oncomplete(); });
							});
						};
						tx.objectStore = () => ({
							getAllKeys() {
								const r = {};
								run(() => { r.result = [...data.keys()]; if (r.onsuccess) r.onsuccess(); });
								return r;
							},
							get(k) {
								const r = {};
								run(() => { r.result = data.has(k) ? {contents: data.get(k)} : undefined; if (r.onsuccess) r.onsuccess(); });
								return r;
							},
							put(v, k) { writes.puts.push(k); data.set(k, v.contents); },
							delete(k) { writes.deletes.push(k); data.delete(k); },
						});
						setImmediate(() => { if (!aborted && pending === 0 && tx.oncomplete) tx.oncomplete(); });
						return tx;
					},
				};
				if (req.onsuccess) req.onsuccess();
			});
			return req;
		},
	};
	return {indexedDB, data, writes};
}

const MIB_ = 1048576;
const RETAIL_D2_NAMES = ['descent2.hog', 'descent2.ham', 'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig', 'descent2.s22'];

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
	// A long mission slug (the .hog and descriptor keep the slug) is accepted.
	{
		const m = mkMission('metalgarden', 'd2');
		const fs = mockFS();
		const mgr = Missions.createMissionManager({game: 'd2', FS: fs, fetch: mockFetch(m.routes), subtle});
		assert.strictEqual(await mgr.ensure('metalgarden', ''), true);
		assert.ok(fs.files.has('/home/web/.d2x-rebirth/missions/metalgarden.hog'));
	}
	// A loose D1 mission (descriptor plus a .RDL level, no .hog) with the mixed
	// case used by the Descent install folders downloads and verifies.
	{
		const desc = Buffer.from('name = MINERVA\ntype = normal\nnum_levels = 1\nMINERVA.RDL\n');
		const level = Buffer.from('PLVL' + '\0'.repeat(60));
		const base = '/api/missions/minerva';
		const manifest = {slug: 'minerva', game: 'd1', sha256: sha(desc), size: desc.length + level.length, files: [
			{name: 'MINERVA.MSN', size: desc.length, sha256: sha(desc), url: base + '/files/MINERVA.MSN'},
			{name: 'MINERVA.RDL', size: level.length, sha256: sha(level), url: base + '/files/MINERVA.RDL'},
		]};
		const routes = {[base + '/manifest.json']: manifest, [base + '/files/MINERVA.MSN']: desc, [base + '/files/MINERVA.RDL']: level};
		const fs = mockFS();
		const mgr = Missions.createMissionManager({game: 'd1', FS: fs, fetch: mockFetch(routes), subtle});
		assert.strictEqual(await mgr.ensure('minerva', ''), true);
		assert.ok(fs.files.has('/home/web/.d1x-rebirth/missions/MINERVA.MSN'), 'the descriptor is written under its real name');
		assert.ok(fs.files.has('/home/web/.d1x-rebirth/missions/MINERVA.RDL'), 'the loose level is written beside it');
	}
	// Retail only: the shareware demo cannot be downloaded or installed (no install API).  Clear Game Data removes one
	// game's cached files and, for Descent 2, its movies at any depth; Clear All removes every record under /data.
	// Pilots and settings live in another database and are kept by both.
	{
		assert.deepStrictEqual(['installPack', 'dataFileList', 'downloadVerified'].filter((k) => k in Shareware), [], 'no shareware install API');
		const seed = () => fakeIDB([
			['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 4 * MIB_)],
			['/data/descent2.hog', fileBytes('descent2.hog', 16)], ['/data/d2demo.hog', fileBytes('d2demo.hog', 16)],
			['/data/intro.mvl', fileBytes('intro.mvl', 16)], ['/data/movies/other.mvl', fileBytes('other.mvl', 16)],
			['/data/notes/readme.txt', fileBytes('readme.txt', 16)], ['/home/web/pilot.plr', fileBytes('pilot.plr', 16)],
		]);
		const db = seed();
		assert.strictEqual(await Shareware.clearGameData(db.indexedDB, 'd1'), 2, 'the Descent 1 retail files');
		assert.strictEqual(await Shareware.clearGameData(db.indexedDB, 'd1'), 0, 'clearing twice is harmless');
		assert.strictEqual(await Shareware.clearGameData(db.indexedDB, 'd2'), 4, 'the Descent 2 files and its movies, nested or not');
		assert.deepStrictEqual([...db.data.keys()].sort(), ['/data/notes/readme.txt', '/home/web/pilot.plr'], 'other records stay');
		const d1Movies = seed();
		assert.strictEqual(await Shareware.clearGameData(d1Movies.indexedDB, 'd1'), 2);
		assert.ok(d1Movies.data.has('/data/intro.mvl') && d1Movies.data.has('/data/movies/other.mvl'), 'a Descent 1 clear leaves the Descent 2 movies');
		const all = seed();
		assert.strictEqual(await Shareware.clearAllGameData(all.indexedDB), 7, 'every /data record: retail, demo, movies and nested paths');
		assert.deepStrictEqual([...all.data.keys()], ['/home/web/pilot.plr'], 'pilots and settings are kept');
		assert.strictEqual(await Shareware.clearAllGameData(all.indexedDB), 0, 'clearing everything twice is harmless');
		assert.strictEqual(await Shareware.clearAllGameData(undefined), 0, 'no IndexedDB, nothing to clear');
		// A browser without the /data database resolves to 0 (the upgrade is aborted, so nothing is created).
		const none = fakeIDB();
		none.indexedDB.open = () => { const req = {}; setImmediate(() => req.onerror && req.onerror()); return req; };
		assert.strictEqual(await Shareware.clearGameData(none.indexedDB, 'd2'), 0);
		assert.strictEqual(await Shareware.clearAllGameData(none.indexedDB), 0);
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
		// A full roster can still be spectated; a disabled or exhausted cap cannot.
		assert.strictEqual(Browser.canSpectate({online: true, players: 8, max_players: 8, spectators: 0, max_spectators: 8}), true);
		assert.strictEqual(Browser.canSpectate({online: true, players: 2, max_players: 8, spectators: 8, max_spectators: 8}), false);
		assert.strictEqual(Browser.canSpectate({online: true, players: 2, max_players: 8, spectators: 0, max_spectators: 0}), false);
		assert.strictEqual(Browser.canSpectate({online: false, players: 0, max_players: 8, spectators: 0, max_spectators: 8}), false);
		assert.strictEqual(Browser.spectateLabel({}), 'Spec');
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
		assert.deepStrictEqual(Settings.RESOLUTIONS.map((r) => r.label), ['Auto (Fill Window)', 'Auto (Original 4:3)', '1280x720', '1024x768', '800x600', '640x480', 'Custom Resolution']);
		assert.deepStrictEqual(Settings.TEXTURE_FILTERS.map((r) => r.label), ['Classic', 'Blocky Filtered', 'Smooth']);
		assert.deepStrictEqual(Settings.SMOOTHING.map((r) => r.label), ['Off', 'Low 30ms', 'Default 60ms', 'High 120ms']);
		assert.deepStrictEqual(Settings.KEY_ACTIONS.map((a) => a.label),
			['Pitch Forward', 'Pitch Backward', 'Turn Left', 'Turn Right', 'Slide Modifier', 'Slide Left', 'Slide Right',
				'Slide Up', 'Slide Down', 'Bank Modifier', 'Bank Left', 'Bank Right', 'Fire Primary', 'Fire Secondary',
				'Fire Flare', 'Accelerate / Forward', 'Reverse', 'Drop Bomb / Proxy', 'Rear View',
				'Cruise Faster', 'Cruise Slower', 'Cruise Off', 'Automap', 'Cycle Primary', 'Cycle Secondary',
				'Afterburner', 'Headlight', 'Energy to Shield', 'Toggle Bomb', 'Place Marker']);
		assert.deepStrictEqual(Settings.WEAPON_ACTIONS.map((a) => a.label),
			['Select Weapon 1', 'Select Weapon 2', 'Select Weapon 3', 'Select Weapon 4', 'Select Weapon 5',
				'Select Weapon 6', 'Select Weapon 7', 'Select Weapon 8', 'Select Weapon 9', 'Select Weapon 0']);
		assert.ok(Settings.actionsFor('d2').some((a) => a.id === 'afterburner'));
		assert.ok(!Settings.actionsFor('d1').some((a) => a.id === 'afterburner'), 'Afterburner is D2 only');

		const s = Settings.load(store);
		s.graphics.resMode = '800x600';
		s.graphics.texFilter = 'linear';
		s.graphics.texAnisotropy = true;
		s.audio.sfxVolume = 3;
		s.controls.mouseSens.pitch = 12;
		s.controls.mouseY = 12;
		s.controls.mouseInvert.pitch = true;
		s.controls.invertY = true;
		assert.strictEqual(Settings.rebind(s, 'flare', 'KeyG').ok, true);
		Settings.save(store, s);
		assert.deepStrictEqual(Settings.load(store), s, 'settings persist through localStorage');

		// Corrupt / hostile storage never escapes the valid ranges.
		store.setItem(Settings.STORAGE_KEY, JSON.stringify({graphics: {resMode: '9x9', gamma: 99, vsync: 'yes'}, audio: {sfxVolume: -4}, controls: {mouseX: 'abc', keys: {flare: 'Backquote', automap: 'F12', rear_view: 'NotAKey', forward: 'KeyT'}}}));
		const bad = Settings.load(store);
		assert.strictEqual(bad.graphics.resMode, 'fill');
		assert.strictEqual(bad.graphics.gamma, 16);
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
		assert.strictEqual(p2.texFilter, 2);
		e.graphics.texFilter = 'upscale';
		assert.strictEqual(Settings.toEngine(e, 'd2').texFilter, 1, 'Blocky Filtered uses the native upscale mode');
		assert.strictEqual(p2.kb28, 0xff, 'unbound flare');
		assert.strictEqual(p2.kb24, 0x39, 'Space -> KEY_SPACEBAR in the first Fire Primary slot');
		assert.strictEqual(p2.kb25, 0x9d, 'Fire Primary keeps right Ctrl as its alternate');
		assert.strictEqual(p2.kb26, 0xff, 'Space was taken from Fire Secondary');
		assert.strictEqual(p2.kb46, 0x2A, 'D2 Afterburner = KEY_LSHIFT');
		assert.strictEqual(p1.kb46, 0x33, 'D1 cycle primary = KEY_COMMA');
		assert.strictEqual(p1.kb48, 0x34, 'D1 cycle secondary = KEY_PERIOD');
		assert.strictEqual(p2.kb48, 0x33, 'D2 cycle primary = KEY_COMMA');
		assert.strictEqual(p2.kb50, 0x34, 'D2 cycle secondary = KEY_PERIOD');
		assert.strictEqual(p2.kb52, 0x23, 'D2 headlight = KEY_H');
		assert.strictEqual(p2.kb54, 0x14, 'D2 energy-to-shield = KEY_T');
		for (const p of [p1, p2]) {
			for (let slot = 0; slot < 30; slot += 3) {
				assert.ok(Number.isInteger(p['wsb' + slot]), 'wsb' + slot + ' is emitted');
				assert.strictEqual(p['wsj' + (slot + 1)], undefined, 'no wsj in the payload');
				assert.strictEqual(p['wsm' + (slot + 2)], undefined, 'no wsm in the payload');
			}
			assert.strictEqual(p.wsb0, 0x02, 'default weapon 1 = KEY_1');
			assert.strictEqual(p.wsb27, 0x0b, 'default weapon 10 = KEY_0');
		}
		const w = Settings.defaults();
		Settings.rebind(w, 'flare', 'Digit1');
		for (const g of ['d1', 'd2'])
			assert.strictEqual(Settings.toEngine(w, g).wsb0, 0xff, g + ': Digit1 taken by Flare clears weapon 1');
		w.controls.keys.weapon_10 = null;
		assert.strictEqual(Settings.toEngine(w, 'd2').wsb27, 0xff, 'cleared weapon 10 is unbound');
		assert.strictEqual(p2.hudMode, 0);
		assert.strictEqual(p2.reverseStereo, 0);
		// P7-10: the boot payload carries only the pre-P7-02 control set, so the
		// native mouse/joystick tuning and keyboard sensitivity are untouched.
		assert.strictEqual(p2.mouseX, 8, 'turn sensitivity travels as mouseX');
		assert.strictEqual(p2.mouseY, 8, 'pitch sensitivity travels as mouseY');
		assert.strictEqual(p2.mouseEnabled, 1);
		assert.strictEqual(p2.invertY, 0);
		for (const gone of ['mouseDead', 'mouseFlightSim', 'mouseFSIndicator', 'joystickEnabled',
			'kbSensTurn', 'mouseSensTurn', 'invertPitch', 'mouseLook', 'pitchLock', 'autoLeveling',
			'mb0', 'ma13', 'mi14', 'mo0', 'jb0', 'ja13', 'ji14', 'jsSens0'])
			assert.strictEqual(p2[gone], undefined, 'the payload does not clobber ' + gone);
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
			for (const a of Settings.actionsFor(game)) {
				if (a.marker)
					continue;
				const slot = Settings.indexFor(a, game);
				assert.strictEqual(slots[slot], a.def ? Settings.SCANCODES[a.def] : 0xff,
					game + ' default for ' + a.id + ' (slot ' + slot + ') matches DefaultKeySettings');
				assert.strictEqual(slots[slot + 1], a.defAlt ? Settings.SCANCODES[a.defAlt] : ((a.id === 'cycle_primary' || a.id === 'cycle_secondary') && game === 'd1' ? 0x0 : 0xff),
					game + ' alternate default for ' + a.id + ' (slot ' + (slot + 1) + ') matches DefaultKeySettings');
			}
		}
		// "Invert pitch" must stay Mouse[14] for apply_web_player_settings.
		const playsave = fsx.readFileSync(pathx.join(root, 'similar', 'main', 'playsave.cpp'), 'utf8');
		for (const game of ['d1', 'd2']) {
			const {invertPitch} = parseSlots(block(/\/\*\s*Mouse\s*\*\/\s*\{\{\{/), game);
			assert.ok(new RegExp('mouse_invert_pitch_index\\{' + invertPitch + '\\}').test(playsave), game + ' Mouse invert-pitch index ' + invertPitch + ' matches playsave.cpp');
		}
	}
	// Game data: edition detection from cached names, sizes and headers, retail .zip installs, and URL installs.
	{
		const {buildZip} = require('./zip_fixture.js');
		const cachedFrom = async (entries, game) => Shareware.cachedFiles(fakeIDB(entries).indexedDB, game);

		// cachedFiles: lower-case names; size and header for the files the game installs, null for the rest.
		{
			const cached = await cachedFrom([
				['/data/descent.hog', fileBytes('descent.hog', 2339773)], ['/data/descent.pig', fileBytes('descent.pig', 5092871)],
				['/data/groupa.pig', fileBytes('groupa.pig', 4973944)], ['/data/notes/x.txt', fileBytes('x.txt', 1)],
			], 'd1');
			assert.strictEqual(cached.get('descent.hog').size, 2339773, 'the D1 byte length');
			assert.ok(/shareware demo/.test(cached.get('descent.hog').problem), 'a shareware-sized file says so');
			assert.strictEqual(cached.get('descent.pig').size, 5092871);
			assert.strictEqual(cached.get('groupa.pig'), null, 'names the game does not install are listed without a size');
			assert.strictEqual(cached.get('notes/x.txt'), null, 'nested paths are listed without a size, so Clear All sees them');
			const d2 = await cachedFrom([['/data/groupa.pig', fileBytes('groupa.pig', 4973944)], ['/data/descent2.s11', fileBytes('descent2.s11', 0)]], 'd2');
			assert.strictEqual(d2.get('groupa.pig').size, 4973944, 'D2 retail names have byte lengths');
			assert.strictEqual(d2.get('groupa.pig').problem, null, 'and a usable layout');
			assert.strictEqual(d2.get('descent2.s11').size, 0, 'an empty file is listed with length 0');
			assert.strictEqual((await Shareware.cachedFiles(undefined, 'd1')).size, 0, 'no IndexedDB, nothing cached');
		}

		// edition(): retail needs the right files with the right sizes and headers.  Stale demo or unusable files under a
		// game file name read 'shareware' (Retail Data Needed), however few there are; no such files read 'missing'.
		const edition = (game, entries) => cachedFrom(entries, game).then((c) => Shareware.edition(game, c));
		const named = (list) => list.map((n) => ['/data/' + n, fileBytes(n, 64)]);
		const withFile = (list, name, bytes) => list.filter(([p]) => p !== '/data/' + name).concat([['/data/' + name, bytes]]);
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 2339773)], ['/data/descent.pig', fileBytes('descent.pig', 5092871)]]), 'shareware');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 4 * MIB_)]]), 'retail');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 5092871)]]), 'shareware', 'a retail HOG beside the shareware PIG is not retail');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 2339773)]]), 'shareware', 'a shareware-sized descent.hog alone is stale');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)]]), 'missing', 'one D1 file is not a game');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 0)]]), 'missing', 'an empty D1 file is not installed');
		assert.strictEqual(await edition('d1', [['/data/descent.hog', noHeader(9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 4 * MIB_)]]), 'shareware', 'a descent.hog without the HOG header is not retail');
		assert.strictEqual(await edition('d2', [['/data/d2demo.hog', fileBytes('d2demo.hog', 2292566)], ['/data/d2demo.ham', fileBytes('d2demo.ham', 1961015)], ['/data/d2demo.pig', fileBytes('d2demo.pig', 2800295)]]), 'shareware');
		assert.strictEqual(await edition('d2', named(['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])), 'shareware');
		assert.strictEqual(await edition('d2', [['/data/d2demo.pig', fileBytes('d2demo.pig', 2800295)]]), 'shareware', 'one demo file is stale on its own');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES)), 'retail');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES.slice(0, 8).concat(['descent2.s11']))), 'retail', 'descent2.s11 satisfies the sound-file rule');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES.slice(1))), 'missing', 'retail without descent2.hog is missing');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES.slice(0, 8)).concat(named(['d2demo.hog', 'd2demo.ham', 'd2demo.pig']))), 'shareware', 'incomplete retail beside the demo is the demo');
		assert.strictEqual(await edition('d2', [['/data/groupa.pig', fileBytes('groupa.pig', 0)]].concat(named(RETAIL_D2_NAMES.filter((n) => n !== 'groupa.pig')))), 'missing', 'an empty retail file is not installed');
		assert.strictEqual(await edition('d2', withFile(named(RETAIL_D2_NAMES), 'descent2.hog', fileBytes('descent2.hog', 2292566))), 'shareware', 'the demo HOG under the retail name is the demo');
		assert.strictEqual(await edition('d2', withFile(named(RETAIL_D2_NAMES), 'descent2.hog', Buffer.alloc(4292746))), 'shareware', 'the Mac demo HOG under the retail name is the demo');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES).concat(named(['d2demo.hog']))), 'shareware', 'a complete retail set beside a stale d2demo.hog is not playable');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES).concat([['/data/D2DEMO.PIG', fileBytes('d2demo.pig', 64)]])), 'shareware', 'a cased demo name is stale too');
		assert.strictEqual(await edition('d2', withFile(named(RETAIL_D2_NAMES), 'descent2.s22', noHeader(64)).concat(named(['descent2.s11']))), 'shareware', 'an unusable sound file is stale beside a usable one');
		assert.strictEqual(await edition('d2', named(RETAIL_D2_NAMES).concat([['/data/descent2.s11', fileBytes('descent2.s11', 0)]])), 'retail', 'an empty sound file beside a usable one is not stale');
		assert.strictEqual(await edition('d2', withFile(named(RETAIL_D2_NAMES), 'descent2.ham', noHeader(16))), 'shareware', 'a descent2.ham without the HAM header is not retail');
		assert.strictEqual(await edition('d2', []), 'missing');
		assert.ok(Shareware.retailRequirementText('d2').endsWith('descent2.s22 or descent2.s11'), Shareware.retailRequirementText('d2'));
		assert.strictEqual(Shareware.retailRequirementText('d1'), 'descent.hog, descent.pig');

		// engineArgs: D2 boots with -sound11k only when descent2.s11 is the sound file that is installed.
		assert.deepStrictEqual(Shareware.engineArgs('d2', await cachedFrom(named(RETAIL_D2_NAMES.slice(0, 8).concat(['descent2.s11'])), 'd2')), ['-sound11k']);
		assert.deepStrictEqual(Shareware.engineArgs('d2', await cachedFrom(named(RETAIL_D2_NAMES), 'd2')), [], 'the S22 install keeps the 22 kHz default');
		assert.deepStrictEqual(Shareware.engineArgs('d1', await cachedFrom([['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)]], 'd1')), []);

		// Layouts: each file's table of contents and offsets must fit the file, as the engine reads them.
		const problemOf = (name, bytes) => Shareware.fileProblem('d2', name, bytes.length, bytes);
		assert.strictEqual(problemOf('descent2.hog', fileBytes('descent2.hog', 64)), null, 'a laid-out HOG is retail');
		const hogOverrun = fileBytes('descent2.hog', 64);
		hogOverrun.writeUInt32LE(1000, 16);
		assert.strictEqual(problemOf('descent2.hog', hogOverrun), 'is cut short', 'a HOG entry longer than the file');
		const hogTrail = Buffer.concat([fileBytes('descent2.hog', 64), Buffer.alloc(5)]);
		assert.strictEqual(problemOf('descent2.hog', hogTrail), 'is cut short', 'a HOG ending in a partial entry header');
		const pigTable = fileBytes('groupa.pig', 64);
		pigTable.writeUInt32LE(9, 8);
		assert.strictEqual(problemOf('groupa.pig', pigTable), 'is cut short', 'a PIG bitmap table longer than the file');
		const pigOffset = fileBytes('groupa.pig', 64);
		pigOffset.writeInt32LE(100000, 26);
		assert.strictEqual(problemOf('groupa.pig', pigOffset), 'is cut short', 'a PIG bitmap offset past the end');
		const pigVersion = fileBytes('groupa.pig', 64);
		pigVersion.writeUInt32LE(1, 4);
		assert.strictEqual(problemOf('groupa.pig', pigVersion), 'is not a valid Descent 2 file', 'the PIG version the engine reads');
		const sndEmpty = fileBytes('descent2.s11', 64);
		sndEmpty.writeUInt32LE(0, 8);
		assert.strictEqual(problemOf('descent2.s11', sndEmpty), 'has no sounds', 'a sound file with no sounds');
		const hamDemo = fileBytes('descent2.ham', 64);
		hamDemo.writeUInt32LE(2, 4);
		assert.strictEqual(problemOf('descent2.ham', hamDemo), 'is the shareware demo (not retail)', 'a HAM of the demo version');
		// A HAM whose texture table runs past the end, or that lists no robot types, is refused: the engine reads these tables.
		const hamTextures = fileBytes('descent2.ham', 200);
		hamTextures.writeUInt32LE(500, 8);
		assert.strictEqual(problemOf('descent2.ham', hamTextures), 'does not match the layout the engine reads', 'a texture table longer than the file');
		const hamNoRobots = fileBytes('descent2.ham', 64);
		hamNoRobots.writeUInt32LE(0, 28);
		assert.strictEqual(problemOf('descent2.ham', hamNoRobots), 'does not match the layout the engine reads', 'a HAM with no robot types');
		assert.strictEqual(problemOf('descent2.ham', fileBytes('descent2.ham', 64)), null, 'a HAM laid out as the engine reads it');
		// Descent 1's PIG has no header: its bitmap count and headers must fit, and each bitmap offset must lie in the file.
		const d1PigCount = fileBytes('descent.pig', 64);
		d1PigCount.writeInt32LE(0, 0);
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', d1PigCount), 'has no bitmaps', 'a Descent 1 PIG with no bitmaps');
		const d1PigOffset = fileBytes('descent.pig', 64);
		d1PigOffset.writeInt32LE(100000, 17);
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', d1PigOffset), 'is cut short', 'a Descent 1 bitmap offset past the end');
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', fileBytes('descent.pig', 64)), null, 'a Descent 1 PIG laid out as the engine reads it');
		// The v1.4/1.5 retail PIG starts with the offset of its bitmap table: counts, then headers, then data.
		const d1PigRetail = Buffer.alloc(4000);
		d1PigRetail.writeInt32LE(2000, 0);  // table offset
		d1PigRetail.writeInt32LE(2, 2000);  // bitmaps
		d1PigRetail.writeInt32LE(1, 2004);  // sounds
		d1PigRetail.writeInt32LE(0, 2008 + 13);
		d1PigRetail.writeInt32LE(20, 2008 + 17 + 13);
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', d1PigRetail), null, 'a retail Descent 1 PIG that starts with its table offset');
		d1PigRetail.writeInt32LE(100000, 2008 + 13);
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', d1PigRetail), 'is cut short', 'a retail PIG bitmap offset past the end');
		assert.strictEqual(Shareware.formatProblem('d1', 'descent.pig', Buffer.from(new Uint8Array(200).fill(0).map((_, k) => (k === 0 ? 250 : k === 1 ? 7 : 0)))), 'is cut short', 'a table offset past the end');
		assert.strictEqual(Shareware.fileProblem('d2', 'descent2.hog', 4292746, Buffer.alloc(4292746)), 'is the shareware demo (not retail)', 'the Mac demo HOG length');
		assert.strictEqual(Shareware.fileProblem('d2', 'descent2.hog', 64), null, 'without bytes only the sizes are checked');

		// Installing D2 retail: nested, mixed-case entries are written lower-case; the d2demo files are removed.
		const d2Zip = buildZip(RETAIL_D2_NAMES.map((n, i) => ({name: 'Descent 2/' + (i % 2 ? 'DATA/' : '') + n.toUpperCase(), data: fileBytes(n, 64)}))
			.concat([{name: 'Descent 2/readme.txt', data: 'x'}, {name: 'Descent 2/d2demo.hog', data: 'demo'}]));
		const stale = fakeIDB([['/data/d2demo.hog', fileBytes('d2demo.hog', 2292566)], ['/data/d2demo.ham', fileBytes('d2demo.ham', 1961015)], ['/data/d2demo.pig', fileBytes('d2demo.pig', 2800295)]]);
		stale.data.set('/data/D2DEMO.HOG', fileBytes('d2demo.hog', 2292566));
		const phases = [];
		const names = await Shareware.installFromZipBytes(stale.indexedDB, 'd2', d2Zip, (p) => phases.push(p.phase));
		assert.deepStrictEqual(names, RETAIL_D2_NAMES, 'the installed names, lower-case, in archive order');
		assert.deepStrictEqual(stale.writes.deletes.slice().sort(), ['/data/D2DEMO.HOG', '/data/d2demo.ham', '/data/d2demo.hog', '/data/d2demo.pig'], 'stale demo files removed, cased ones too');
		assert.ok(RETAIL_D2_NAMES.every((n) => stale.data.has('/data/' + n)), 'every retail file stored');
		assert.strictEqual(Buffer.from(stale.data.get('/data/descent2.s22')).toString('latin1', 0, 4), 'DSND', 'contents are the zip entry');
		assert.strictEqual(stale.data.get('/data/descent2.s22').length, 64);
		assert.ok(phases.includes('extract') && phases[phases.length - 1] === 'write', 'progress reports extract then write: ' + phases);

		// Descent 1 retail: the archive's descent.hog must be over 4 MB and descent.pig over 3.5 MB.
		const d1Zip = buildZip([{name: 'D1/DESCENT.HOG', data: fileBytes('descent.hog', 5 * MIB_, 1)}, {name: 'D1/Descent.PIG', data: fileBytes('descent.pig', 4 * MIB_)}]);
		const d1 = fakeIDB([['/data/d2demo.hog', fileBytes('d2demo.hog', 16)]]);
		assert.deepStrictEqual(await Shareware.installFromZipBytes(d1.indexedDB, 'd1', d1Zip, () => {}), ['descent.hog', 'descent.pig']);
		assert.deepStrictEqual(d1.writes.deletes, [], 'D1 install removes nothing');
		// A Descent 1 install takes no movies: the zip's intro.mvl is not extracted, so the Descent 2 movie stays as it was.
		const d1WithMovie = buildZip([{name: 'D1/DESCENT.HOG', data: fileBytes('descent.hog', 5 * MIB_, 1)}, {name: 'D1/Descent.PIG', data: fileBytes('descent.pig', 4 * MIB_)}, {name: 'D1/intro.mvl', data: 'd1-movie'}]);
		const d2Movie = fileBytes('intro.mvl', 16, 7);
		const movies = fakeIDB([['/data/intro.mvl', d2Movie]]);
		await Shareware.installFromZipBytes(movies.indexedDB, 'd1', d1WithMovie, () => {});
		assert.ok(Buffer.from(movies.data.get('/data/intro.mvl')).equals(d2Movie), 'a Descent 1 install leaves the Descent 2 movie as it was');
		assert.ok(!movies.writes.puts.includes('/data/intro.mvl'), 'and writes no movie');

		// Files that are the wrong size are refused before anything is written, so the cached retail survives.
		const cachedRetail = fakeIDB([['/data/descent.hog', fileBytes('descent.hog', 9 * MIB_)], ['/data/descent.pig', fileBytes('descent.pig', 4 * MIB_)]]);
		const tiny = buildZip([{name: 'D1/DESCENT.HOG', data: 'h'.repeat(3)}, {name: 'D1/Descent.PIG', data: 'p'.repeat(3)}]);
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd1', tiny, () => {}),
			(e) => e.message === 'This .zip is not Descent 1 retail data: descent.hog is 3 bytes (retail needs over 4 MB); descent.pig is 3 bytes (retail needs over 3.5 MB).');
		const shareware = buildZip([{name: 'D1/DESCENT.HOG', data: Buffer.alloc(2339773)}, {name: 'D1/DESCENT.PIG', data: Buffer.alloc(5092871)}]);
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd1', shareware, () => {}),
			(e) => e.message === 'This .zip is not Descent 1 retail data: descent.hog is the shareware demo (not retail); descent.pig is the shareware demo (not retail).');
		assert.strictEqual(cachedRetail.writes.opens, 0, 'the database is not opened for a refused zip');
		assert.strictEqual(cachedRetail.writes.puts.length + cachedRetail.writes.deletes.length, 0, 'nothing is written');
		assert.strictEqual(cachedRetail.data.get('/data/descent.hog').byteLength, 9 * MIB_, 'the cached retail descent.hog is untouched');

		// An empty D2 file is refused by name, and writes nothing.
		const emptyGroupa = buildZip(RETAIL_D2_NAMES.map((n) => ({name: n, data: n === 'groupa.pig' ? '' : 'x'})));
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd2', emptyGroupa, () => {}),
			(e) => e.message === 'This .zip is not Descent 2 retail data: groupa.pig is empty.');
		assert.strictEqual(cachedRetail.writes.opens, 0);

		// A file with the wrong header is refused after unpacking and before anything is written; the cache survives.
		const badHeader = buildZip(RETAIL_D2_NAMES.map((n) => ({name: n, data: n === 'descent2.ham' ? 'NOPE' + 'x'.repeat(12) : fileBytes(n, 64)})));
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd2', badHeader, () => {}),
			(e) => e.message === 'This .zip is not Descent 2 retail data: descent2.ham is not a valid Descent 2 file.');
		assert.strictEqual(cachedRetail.writes.opens, 0, 'a malformed file opens nothing');
		// A demo HOG renamed to descent2.hog is refused by its length.
		const renamedDemo = buildZip(RETAIL_D2_NAMES.map((n) => ({name: n, data: n === 'descent2.hog' ? Buffer.alloc(2292566) : fileBytes(n, 64)})));
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd2', renamedDemo, () => {}),
			(e) => e.message === 'This .zip is not Descent 2 retail data: descent2.hog is the shareware demo (not retail).');
		assert.strictEqual(cachedRetail.writes.opens, 0);

		// Truncated files with the right magic are refused by their layout, before the database is opened.
		const truncatedD2 = buildZip(RETAIL_D2_NAMES.map((n) => ({name: n, data: headerFor(n) + 'xxx'})));
		await assert.rejects(Shareware.installFromZipBytes(cachedRetail.indexedDB, 'd2', truncatedD2, () => {}),
			(e) => e.message.startsWith('This .zip is not Descent 2 retail data: descent2.hog is cut short; descent2.ham is cut short; '));
		assert.strictEqual(cachedRetail.writes.opens, 0, 'a truncated archive opens nothing');

		// An install of descent2.s11 alone replaces the cached descent2.s22, in any case, so nothing unusable is left and the
		// game boots with -sound11k.  An install with both sound files writes both, and the new bytes replace the cached ones.
		const withoutS22 = RETAIL_D2_NAMES.filter((n) => n !== 'descent2.s22');
		const s11Zip = buildZip(withoutS22.concat(['descent2.s11']).map((n) => ({name: n, data: fileBytes(n, 64)})));
		const oldSound = fakeIDB(withoutS22.map((n) => ['/data/' + n, fileBytes(n, 64)])
			.concat([['/data/descent2.s22', noHeader(64)], ['/data/DESCENT2.S22', noHeader(64)]]));
		assert.deepStrictEqual(await Shareware.installFromZipBytes(oldSound.indexedDB, 'd2', s11Zip, () => {}), withoutS22.concat(['descent2.s11']));
		assert.ok(oldSound.writes.deletes.includes('/data/descent2.s22') && oldSound.writes.deletes.includes('/data/DESCENT2.S22'), 'the superseded sound file is removed in any case');
		const afterS11 = await cachedFrom([...oldSound.data.entries()], 'd2');
		assert.strictEqual(Shareware.edition('d2', afterS11), 'retail', 's11 alone is a retail set');
		assert.deepStrictEqual(Shareware.engineArgs('d2', afterS11), ['-sound11k'], 'and boots with the 11 kHz sound file');
		const both = buildZip(RETAIL_D2_NAMES.concat(['descent2.s11']).map((n) => ({name: n, data: fileBytes(n, 64, n === 'descent2.s22' ? 2 : 1)})));
		const sameSound = fakeIDB([['/data/descent2.s22', fileBytes('descent2.s22', 64, 9)]]);
		await Shareware.installFromZipBytes(sameSound.indexedDB, 'd2', both, () => {});
		assert.ok(!sameSound.writes.deletes.includes('/data/descent2.s22'), 'a file the install writes is not deleted');
		assert.strictEqual(sameSound.data.get('/data/descent2.s22')[40], 2, 'the new bytes replace the cached ones');

		// Incomplete zips name every missing file and write nothing (not even a database open).
		const partialZip = buildZip(RETAIL_D2_NAMES.filter((n) => n !== 'groupa.pig' && n !== 'descent2.s22').map((n) => ({name: n, data: 'x'})));
		const untouched = fakeIDB();
		await assert.rejects(Shareware.installFromZipBytes(untouched.indexedDB, 'd2', partialZip, () => {}),
			(e) => e.message === 'This .zip is missing Descent 2 retail files: groupa.pig, descent2.s22 or descent2.s11.');
		assert.strictEqual(untouched.writes.opens, 0, 'the database is not opened for an incomplete zip');
		assert.strictEqual(untouched.writes.puts.length, 0);

		// Refusals before anything is written: not a zip, a traversal entry.
		await assert.rejects(Shareware.installFromZipBytes(untouched.indexedDB, 'd1', Buffer.from('plain text'), () => {}), /not a ZIP archive/);
		const evil = buildZip([{name: '../descent.hog', data: 'x'}, {name: 'descent.pig', data: 'y'}]);
		await assert.rejects(Shareware.installFromZipBytes(untouched.indexedDB, 'd1', evil, () => {}), /unsafe path/);
		assert.strictEqual(untouched.writes.opens, 0);

		// Picked or dropped files: a File over the archive limit is refused before it is read.
		let reads = 0;
		const huge = {name: 'd1.zip', size: Shareware.MAX_ARCHIVE_BYTES + 1, arrayBuffer: async () => { reads++; return new ArrayBuffer(0); }};
		await assert.rejects(Shareware.installFromZipFile(untouched.indexedDB, 'd1', huge, () => {}), /larger than the 1024 MB limit/);
		assert.strictEqual(reads, 0, 'an oversized file is not read');

		// Streamed URL bodies: a declared length over the limit is refused unread; a stream is cancelled once it passes it.
		const streamed = (chunks, headers) => {
			const log = {cancelled: false, reads: 0};
			let i = 0;
			const response = {ok: true, status: 200, headers: {get: (h) => (headers && headers[h]) || null},
				body: {getReader: () => ({
					read: async () => { log.reads++; return i < chunks.length ? {done: false, value: chunks[i++]} : {done: true}; },
					cancel: async () => { log.cancelled = true; },
				})}};
			return {log, response};
		};
		const limited = (s, limit) => ({fetch: async () => s.response, indexedDB: untouched.indexedDB, maxArchiveBytes: limit});
		const tooBig = streamed([new Uint8Array(6), new Uint8Array(6)]);
		await assert.rejects(Shareware.installFromZipUrl(limited(tooBig, 10), 'd1', 'https://cdn.test/big.zip', () => {}), /larger than the 10 bytes limit/);
		assert.ok(tooBig.log.cancelled && tooBig.log.reads === 2, 'the stream is cancelled once it passes the limit');
		const declaredBig = streamed([new Uint8Array(4)], {'content-length': '20'});
		await assert.rejects(Shareware.installFromZipUrl(limited(declaredBig, 10), 'd1', 'https://cdn.test/big.zip', () => {}), /larger than the 10 bytes limit/);
		assert.strictEqual(declaredBig.log.reads, 0, 'a declared length over the limit is refused unread');

		// URL installs: only http(s) links; network and CORS failures and HTTP errors are explained.
		await assert.rejects(Shareware.installFromZipUrl({fetch: async () => { throw new Error('never'); }, indexedDB: untouched.indexedDB}, 'd1', 'ftp://x/d1.zip', () => {}),
			/Paste a link that starts with http:\/\/ or https:\/\//);
		await assert.rejects(Shareware.installFromZipUrl({fetch: async () => { throw new TypeError('Failed to fetch'); }, indexedDB: untouched.indexedDB}, 'd1', 'https://cdn.test/d1.zip', () => {}),
			/Could not download https:\/\/cdn\.test\/d1\.zip.*CORS/);
		await assert.rejects(Shareware.installFromZipUrl({fetch: mockFetch({}), indexedDB: untouched.indexedDB}, 'd1', 'https://cdn.test/d1.zip', () => {}),
			/HTTP 404 fetching https:\/\/cdn\.test\/d1\.zip/);
		// A body whose length matches its visible identity Content-Encoding is read into one buffer; a short one is refused.
		const exact = streamed([d1Zip.subarray(0, 1000), d1Zip.subarray(1000)], {'content-length': String(d1Zip.length), 'content-encoding': 'identity'});
		const exactDb = fakeIDB();
		assert.deepStrictEqual(await Shareware.installFromZipUrl({fetch: async () => exact.response, indexedDB: exactDb.indexedDB}, 'd1', 'https://cdn.test/exact.zip', () => {}),
			['descent.hog', 'descent.pig'], 'a body that matches its Content-Length installs');
		const short = streamed([d1Zip.subarray(0, 1000)], {'content-length': String(d1Zip.length), 'content-encoding': 'identity'});
		await assert.rejects(Shareware.installFromZipUrl({fetch: async () => short.response, indexedDB: untouched.indexedDB}, 'd1', 'https://cdn.test/short.zip', () => {}),
			/ended after 1000 of/);
		// Content-Encoding is not exposed to cross-origin pages, so Content-Length (the encoded size) is no exact check:
		// a gzip-encoded body whose decoded bytes exceed its Content-Length installs, and a truncated one fails as a ZIP.
		const gzipped = streamed([d1Zip.subarray(0, 1000), d1Zip.subarray(1000)], {'content-length': '219'});
		const gzipDb = fakeIDB();
		assert.deepStrictEqual(await Shareware.installFromZipUrl({fetch: async () => gzipped.response, indexedDB: gzipDb.indexedDB}, 'd1', 'https://cdn.test/gzip.zip', () => {}),
			['descent.hog', 'descent.pig'], 'decoded bytes longer than an unexposed Content-Length install');
		const truncated = streamed([d1Zip.subarray(0, 1000)], {'content-length': String(d1Zip.length)});
		await assert.rejects(Shareware.installFromZipUrl({fetch: async () => truncated.response, indexedDB: untouched.indexedDB}, 'd1', 'https://cdn.test/truncated.zip', () => {}), /not a ZIP archive/);
		const urlDb = fakeIDB();
		const urlProgress = [];
		const fromUrl = await Shareware.installFromZipUrl({fetch: mockFetch({'https://cdn.test/d1.zip': d1Zip}), indexedDB: urlDb.indexedDB}, 'd1',
			'  https://cdn.test/d1.zip ', (p) => urlProgress.push(p.phase));
		assert.deepStrictEqual(fromUrl, ['descent.hog', 'descent.pig'], 'the URL install writes the zip');
		assert.ok(urlProgress[0] === 'download' && urlProgress.includes('extract') && urlProgress[urlProgress.length - 1] === 'write', 'download, extract, write: ' + urlProgress);
		assert.ok(urlDb.data.has('/data/descent.hog'));
	}

	console.log('play_test.js ok');
}()).catch((e) => { console.error(e); process.exit(1); });
