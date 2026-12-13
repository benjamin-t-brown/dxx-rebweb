// Mocked-DOM test for the legacy startup demo writer in contrib/emscripten/pre.js (Module.dxxDataFiles).  A demo
// download that finishes after retail data was installed, by this tab or another, must not write over that data,
// in IndexedDB or in memory.  The download is gated so the retail install can land while it is pending.
// Run: node pre_test.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MIB = 1048576;
const PRE = path.join(__dirname, '..', '..', 'contrib', 'emscripten', 'pre.js');
const sized = (n) => ({byteLength: n});
const RETAIL_D1 = [['/data/descent.hog', sized(9 * MIB)], ['/data/descent.pig', sized(5092871)]];
const RETAIL_D2 = [['/data/descent2.hog', sized(1)]];

// IndexedDB stand-in for the /data database.  Requests and the transaction complete asynchronously, and an abort
// fires onabort, as in a browser.  puts and deletes record every write.
function fakeIDB(initial) {
	const data = new Map(initial || []);
	const writes = {puts: [], deletes: []};
	const indexedDB = {
		open() {
			const req = {};
			setImmediate(() => {
				req.result = {
					objectStoreNames: {contains: () => true}, close() {},
					transaction() {
						const tx = {aborted: false};
						let pending = 0;
						const settle = () => setImmediate(() => {
							if (pending === 0 && !tx.aborted && tx.oncomplete)
								tx.oncomplete();
						});
						tx.abort = () => {
							tx.aborted = true;
							setImmediate(() => { if (tx.onabort) tx.onabort(); });
						};
						tx.objectStore = () => ({
							get(k) {
								const r = {};
								pending++;
								setImmediate(() => {
									r.result = data.has(k) ? {contents: data.get(k)} : undefined;
									pending--;
									if (!tx.aborted && r.onsuccess)
										r.onsuccess();
									settle();
								});
								return r;
							},
							put(v, k) { writes.puts.push(k); data.set(k, v.contents); },
							getAllKeys() {
								const r = {};
								pending++;
								setImmediate(() => {
									r.result = [...data.keys()];
									pending--;
									if (!tx.aborted && r.onsuccess)
										r.onsuccess();
									settle();
								});
								return r;
							},
							delete(k) { writes.deletes.push(k); data.delete(k); },
							openCursor() {
								const r = {};
								setImmediate(() => { r.result = null; if (r.onsuccess) r.onsuccess(); });
								return r;
							},
						});
						settle();
						return tx;
					},
				};
				if (req.onsuccess)
					req.onsuccess();
			});
			return req;
		},
	};
	return {indexedDB, data, writes};
}

// Minimal in-memory FS for pre.js: the files the engine would see under /data.
function fakeFS() {
	const files = new Map();
	return {
		files,
		analyzePath: (p) => ({exists: files.has(p)}),
		mkdirTree() {},
		mount() {},
		syncfs(populate, cb) { cb(null); },
		writeFile: (p, b) => files.set(p, Buffer.from(b)),
	};
}

// Loads pre.js into a fresh context.  files are the Module.dxxDataFiles entries, cache the initial IndexedDB records,
// and the returned gate(url) is the response a download waits for.  run() starts the page's preRun hook and resolves
// once the startup has finished (its run dependency is removed).
function loadPre(files, cache, configure) {
	const idb = fakeIDB(cache);
	const FS = fakeFS();
	const Module = {dxxDataFiles: files, preRun: []};
	const gates = new Map();
	const localStore = new Map();
	let finished = null;
	const done = new Promise((resolve) => { finished = resolve; });
	const sandbox = {
		Module, FS, IDBFS: {}, indexedDB: idb.indexedDB, console,
		localStorage: {getItem: (k) => (localStore.has(k) ? localStore.get(k) : null), setItem: (k, v) => localStore.set(k, String(v))},
		addRunDependency() {}, removeRunDependency(name) { if (name === 'dxx-idbfs-load') finished(); },
		fetch: async (url) => {
			const bytes = await new Promise((resolve) => gates.set(url, resolve));
			return {ok: true, status: 200, headers: {get: () => null}, arrayBuffer: async () => bytes};
		},
		setTimeout, clearTimeout, performance: {now: () => 0},
		Element: function Element() {},
		document: {addEventListener() {}, removeEventListener() {}, getElementById: () => null, body: {}, documentElement: {}},
		window: {addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600},
		navigator: {keyboard: {lock() { return Promise.resolve(); }, unlock() {}}},
	};
	if (configure)
		configure(sandbox);
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(PRE, 'utf8'), sandbox, {filename: 'pre.js'});
	return {
		Module, FS, idb, sandbox, gates,
		// Starts the startup (the preRun hooks) and resolves when the data step has finished.
		run: async () => {
			for (const hook of Module.preRun)
				hook();
			await done;
			// The startup's writes and error reporting settle a tick after the run dependency is removed.
			await new Promise((r) => setImmediate(r));
		},
		waitForGate: async (url) => {
			for (let i = 0; i < 100 && !gates.has(url); i++)
				await new Promise((r) => setImmediate(r));
			assert.ok(gates.has(url), 'a download is pending for ' + url);
		},
		release: (url, bytes) => gates.get(url)(bytes),
	};
}

const demoFiles = (names) => names.map((n) => ({url: '/demo/' + n, path: '/data/' + n}));

/*
 * Two-tab IDBFS flush: a page that loaded pilot A must not delete pilot B that
 * another tab imported after this page started.  The fake FS is the page's
 * in-memory MEMFS tree; the fake IndexedDB is the shared /home/web database.
 */
const MODE_DIR = 0o040755, MODE_FILE = 0o100644;
const isDirMode = (m) => (m & 0o170000) === 0o040000;
const isFileMode = (m) => (m & 0o170000) === 0o100000;
const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';

function flushFS() {
	const nodes = new Map();
	let clock = 1700000000000;
	const fs = {
		nodes,
		isDir: isDirMode,
		isFile: isFileMode,
		isLink: (m) => (m & 0o170000) === 0o120000,
		mkdirTree(p) {
			const parts = String(p).split('/').filter(Boolean);
			let cur = '';
			for (const part of parts) {
				cur += '/' + part;
				if (!nodes.has(cur))
					nodes.set(cur, {mode: MODE_DIR, mtime: new Date(clock++)});
			}
		},
		mount() {},
		syncfs(populate, cb) { cb(null); },
		readdir(p) {
			const prefix = p === '/' ? '/' : p + '/';
			const out = ['.', '..'];
			for (const key of nodes.keys())
				if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
					out.push(key.slice(prefix.length));
			return out;
		},
		lstat(p) {
			const node = nodes.get(p);
			if (!node)
				throw new Error('ENOENT ' + p);
			return {mode: node.mode, mtime: node.mtime};
		},
		readFile(p) {
			const node = nodes.get(p);
			if (!node)
				throw new Error('ENOENT ' + p);
			return node.contents;
		},
		readlink(p) {
			const node = nodes.get(p);
			if (!node)
				throw new Error('ENOENT ' + p);
			return node.link;
		},
		writeFile(p, bytes) {
			fs.mkdirTree(String(p).slice(0, String(p).lastIndexOf('/')));
			nodes.set(p, {mode: MODE_FILE, contents: Buffer.from(bytes), mtime: new Date(clock++)});
		},
	};
	return fs;
}

function flushIDB(initial) {
	const data = new Map(initial);
	const indexedDB = {
		open(name) {
			const request = {};
			setImmediate(() => {
				const store = name === '/home/web' ? data : new Map();
				request.result = {
					objectStoreNames: {contains: (s) => name === '/home/web' && s === 'FILE_DATA'},
					close() {},
					transaction() {
						const tx = {aborted: false};
						let cursorActive = false;
						const complete = () => setImmediate(() => {
							if (!tx.aborted && !cursorActive && tx.oncomplete)
								tx.oncomplete();
						});
						tx.abort = () => {
							tx.aborted = true;
							setImmediate(() => { if (tx.onabort) tx.onabort(); });
						};
						tx.objectStore = () => ({
							openCursor() {
								cursorActive = true;
								const r = {};
								const keys = [...store.keys()];
								let i = 0;
								const step = () => setImmediate(() => {
									if (tx.aborted)
										return;
									if (i >= keys.length) {
										cursorActive = false;
										r.result = null;
										if (r.onsuccess)
											r.onsuccess();
										complete();
										return;
									}
									const key = keys[i++];
									r.result = {key, value: store.get(key), continue() { step(); }};
									if (r.onsuccess)
										r.onsuccess();
								});
								step();
								return r;
							},
							put(value, key) {
								if (!isDate(value.timestamp))
									throw new Error('IDBFS record ' + key + ' must carry a Date timestamp');
								store.set(key, value);
							},
							delete(key) { store.delete(key); },
						});
						complete();
						return tx;
					},
				};
				if (request.onsuccess)
					request.onsuccess();
			});
			return request;
		},
	};
	return {indexedDB, data};
}

function loadPreForFlush(initial) {
	const idb = flushIDB(initial);
	const FS = flushFS();
	// What the real IDBFS load copies into MEMFS, including the stored mtime.
	for (const [path, rec] of idb.data) {
		if (rec.contents !== undefined) {
			FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
			FS.nodes.set(path, {mode: rec.mode, contents: Buffer.from(rec.contents), mtime: rec.timestamp});
		} else
			FS.mkdirTree(path);
	}
	const Module = {preRun: [], dxxPersistentDirs: ['/home/web']};
	let finished = null;
	const done = new Promise((resolve) => { finished = resolve; });
	const localStore = new Map();
	const sandbox = {
		Module, FS, IDBFS: {}, indexedDB: idb.indexedDB, console,
		localStorage: {getItem: (k) => (localStore.has(k) ? localStore.get(k) : null), setItem: (k, v) => localStore.set(k, String(v))},
		addRunDependency() {}, removeRunDependency(name) { if (name === 'dxx-idbfs-load') finished(); },
		setTimeout, clearTimeout, performance: {now: () => 0},
		Element: function Element() {},
		document: {addEventListener() {}, removeEventListener() {}, getElementById: () => null, body: {}, documentElement: {}},
		window: {addEventListener() {}, removeEventListener() {}, innerWidth: 800, innerHeight: 600},
		navigator: {keyboard: {lock() { return Promise.resolve(); }, unlock() {}}},
	};
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(PRE, 'utf8'), sandbox, {filename: 'pre.js'});
	return {
		Module, FS, idb,
		localStore,
		run: async () => {
			for (const hook of Module.preRun)
				hook();
			await done;
			await new Promise((r) => setImmediate(r));
		},
		flush: () => new Promise((resolve) => Module.dxxFlushFS(resolve)),
	};
}


(async function () {
	{
		const calls = [];
		const contexts = [];
		let started = false;
		let blur;
		const {Module} = loadPre([], undefined, ({Module, window}) => {
			Module.onRuntimeInitialized = () => { started = true; };
			Module.dxxOnTouchContext = (context) => contexts.push(context);
			window.addEventListener = (name, callback) => {
				if (name === 'blur')
					blur = callback;
			};
			for (const name of ['axes', 'buttons', 'cycle', 'menu', 'reset'])
				Module['_dxx_web_touch_' + name] = (...args) => calls.push([name, ...args]);
			Module._dxx_web_menu_key = key => calls.push(['menuKey', key]);
		});
		const {axes, buttons, cycle, menu, menuKey, reset} = Module.dxxTouch;
		axes(1, 0, 0, 0, 0, 0);
		buttons(1);
		cycle(1);
		menu();
		menuKey('enter');
		reset();
		assert.deepStrictEqual(calls, [], 'no exports called before runtime initialization');
		Module.onRuntimeInitialized();
		assert.ok(started, 'preserves the embedding page startup callback');
		axes(1, -0.5, 0.3, 0.2, -1, 0);
		buttons(7);
		cycle(1);
		menu();
		reset();
		for (const name of ['up', 'down', 'left', 'right', 'enter', 'back', 'constructor', 'escape', 0xc8])
			menuKey(name);
		Module.dxxSetTouchSuspended(true);
		buttons(1);
		menu();
		menuKey('back');
		Module.dxxSetTouchSuspended(false);
		blur();
		assert.deepStrictEqual(calls, [
			['axes', 1, -0.5, 0.3, 0.2, -1, 0], ['buttons', 7], ['cycle', 1], ['menu'],
			['reset'], ['menuKey', 0xc8], ['menuKey', 0xd0], ['menuKey', 0xcb],
			['menuKey', 0xcd], ['menuKey', 0x1c], ['menuKey', 0x01], ['reset'], ['reset'],
		]);
		Module.dxxSetTouchContext('flight');
		menuKey('back');
		await Promise.resolve();
		Module.dxxSetTouchContext('menu');
		Module.dxxSetTouchContext('automap');
		await Promise.resolve();
		Module.dxxSetTouchContext('menu');
		await Promise.resolve();
		assert.deepStrictEqual(contexts, ['flight', 'automap', 'menu']);
		Module.onExit(0);
		buttons(1);
		menuKey('back');
		assert.strictEqual(calls.length, 13, 'no menu keys in flight or after runtime exit');
	}
	{
		const listeners = new Map();
		let requests = 0, releases = 0, blocked = false;
		const canvas = {requestPointerLock() { requests++; }};
		const env = loadPre([], undefined, ({document, Module}) => {
			Module.canvas = canvas;
			document.addEventListener = (name, callback) => {
				if (!listeners.has(name))
					listeners.set(name, []);
				listeners.get(name).push(callback);
			};
			document.exitPointerLock = () => { releases++; document.pointerLockElement = null; };
		});
		const dispatch = (type) => {
			blocked = false;
			for (const callback of listeners.get(type) || [])
				callback({target: canvas, stopPropagation() { blocked = true; }});
			return blocked;
		};
		const {Module} = env;
		Module.dxxSetPointerLockWanted(true);
		Module.dxxTouchMode = true;
		dispatch('click');
		assert.strictEqual(requests, 0, 'touch clicks skip pointer lock');
		Module.dxxTouchMode = false;
		dispatch('click');
		assert.strictEqual(requests, 1, 'mouse clicks still request pointer lock');
		env.sandbox.document.pointerLockElement = canvas;
		Module.dxxTouchMode = true;
		Module.dxxOnTouchModeChange(true);
		await new Promise((resolve) => setImmediate(resolve));
		assert.strictEqual(releases, 1, 'switching to touch releases an existing lock');
		assert.strictEqual(dispatch('touchmove'), false);
		Module.dxxTouchSuspended = true;
		for (const type of ['touchstart', 'touchmove', 'mousedown', 'mousemove'])
			assert.strictEqual(dispatch(type), true, type + ' stays out of SDL while suspended');
		assert.strictEqual(dispatch('mouseup'), false, 'releases can clear previous input');
		assert.strictEqual(dispatch('touchend'), false);
	}
	{
		const calls = [];
		let touchEnd;
		const canvas = {
			width: 800, height: 400,
			getBoundingClientRect: () => ({left: 20, top: 40, width: 400, height: 200}),
		};
		const {Module} = loadPre([], undefined, ({document, Module}) => {
			document.addEventListener = (name, callback) => {
				if (name === 'touchend')
					touchEnd = callback;
			};
			Module.canvas = canvas;
			Module.ccall = (name, result, types, [value]) => calls.push([name, value]);
			Module._dxx_web_text_entry_cancel = () => calls.push(['cancel']);
			Module._dxx_web_text_entry_tap = (...coords) => calls.push(['tap', ...coords]);
		});
		const tap = () => touchEnd({target: canvas, touches: [], changedTouches: [{clientX: 120, clientY: 90}]});
		Module.dxxTouchMode = true;
		tap();
		Module.dxxTextEntry.commit('Before startup');
		Module.onRuntimeInitialized();
		Module.dxxTouchMode = false;
		tap();
		Module.dxxTouchMode = true;
		Module.dxxTouchSuspended = true;
		tap();
		Module.dxxTouchSuspended = false;
		tap();
		Module.dxxTextEntry.commit('Checkpoint');
		Module.dxxOnTouchModeChange(false);
		assert.deepStrictEqual(calls, [
			['tap', 200, 100], ['dxx_web_text_entry_commit', 'Checkpoint'], ['cancel'],
		]);
	}
	// Control: with no retail cached, the demo downloads are stored in IndexedDB and written to /data in memory.
	{
		const env = loadPre(demoFiles(['descent.hog']), []);
		const run = env.run();
		await env.waitForGate('/demo/descent.hog');
		env.release('/demo/descent.hog', Buffer.from('demo-hog'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, ['/data/descent.hog'], 'the demo is stored when no retail is cached');
		assert.strictEqual(Buffer.from(env.FS.files.get('/data/descent.hog')).toString(), 'demo-hog', 'and written to /data in memory');
	}

	// Retail installed while the demo download is pending (another tab finished first): the late write is refused,
	// in IndexedDB and in memory, and the startup reports why.
	{
		const env = loadPre(demoFiles(['descent.hog', 'descent.pig']), []);
		const errors = [];
		env.Module.dxxOnDataError = (e) => errors.push(e.message);
		const run = env.run();
		await env.waitForGate('/demo/descent.hog');
		// The other tab's retail install lands now.
		for (const [p, c] of RETAIL_D1)
			env.idb.data.set(p, c);
		env.release('/demo/descent.hog', Buffer.from('demo-hog'));
		await env.waitForGate('/demo/descent.pig');
		env.release('/demo/descent.pig', Buffer.from('demo-pig'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, [], 'no demo record is written over retail');
		assert.deepStrictEqual(env.idb.writes.deletes, [], 'nothing is deleted');
		assert.strictEqual(env.idb.data.get('/data/descent.hog').byteLength, 9 * MIB, 'the retail descent.hog is intact');
		assert.strictEqual(env.FS.files.size, 0, 'and the demo is not written to memory either');
		assert.deepStrictEqual(errors, ['Retail game data is already installed, so the demo files were not written.']);
	}

	// Retail cached before the startup (a shell tab's install): the demo is refused without a download write.
	{
		const env = loadPre(demoFiles(['descent.hog', 'descent.pig']), RETAIL_D1);
		const errors = [];
		env.Module.dxxOnDataError = (e) => errors.push(e.message);
		const run = env.run();
		await env.waitForGate('/demo/descent.hog');
		env.release('/demo/descent.hog', Buffer.from('demo-hog'));
		await env.waitForGate('/demo/descent.pig');
		env.release('/demo/descent.pig', Buffer.from('demo-pig'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, [], 'retail cached beforehand is not overwritten');
		assert.strictEqual(errors.length, 1, 'the refusal is reported');
	}

	// Descent 2: the demo's files are refused while descent2.hog is cached; the retail records are left alone.
	{
		const env = loadPre(demoFiles(['d2demo.hog']), RETAIL_D2);
		const errors = [];
		env.Module.dxxOnDataError = (e) => errors.push(e.message);
		const run = env.run();
		await env.waitForGate('/demo/d2demo.hog');
		env.release('/demo/d2demo.hog', Buffer.from('demo-d2'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, [], 'a D2 demo file is not written beside retail');
		assert.strictEqual(errors.length, 1);
	}

	// A Descent 1 shareware-sized cache is not retail: the demo may be stored over it, as before.
	{
		const sw = [['/data/descent.hog', sized(2339773)], ['/data/descent.pig', sized(5092871)]];
		const env = loadPre(demoFiles(['descent.hog']), sw);
		const run = env.run();
		await env.waitForGate('/demo/descent.hog');
		env.release('/demo/descent.hog', Buffer.from('demo-hog'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, ['/data/descent.hog'], 'a shareware-sized cache takes the demo');
	}

	// A case variant of a retail record counts as retail, as the shell reads it: the demo is refused beside an
	// uppercase DESCENT2.HOG, and nothing is written.
	{
		const upper = [['/data/DESCENT2.HOG', sized(1)]];
		const env = loadPre(demoFiles(['d2demo.hog']), upper);
		const errors = [];
		env.Module.dxxOnDataError = (e) => errors.push(e.message);
		const run = env.run();
		await env.waitForGate('/demo/d2demo.hog');
		env.release('/demo/d2demo.hog', Buffer.from('demo-d2'));
		await run;
		assert.deepStrictEqual(env.idb.writes.puts, [], 'a demo file is not written beside an uppercase retail record');
		assert.strictEqual(errors.length, 1, 'the refusal is reported');
	}

	// A flush from a page that loaded pilot A must not delete or overwrite a
	// pilot another tab imported or updated after this page started.
	{
		const T0 = 1700000000000;
		const initial = new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth/ace.plx', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('ace')}],
			['/home/web/.d2x-rebirth/own.plx', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('own')}],
		]);
		const env = loadPreForFlush(initial);
		await env.run();
		// Tab B imports another pilot and updates the loaded one.
		env.idb.data.set('/home/web/.d2x-rebirth/other.plx',
			{timestamp: new Date(T0 + 5000), mode: MODE_FILE, contents: Buffer.from('other')});
		env.idb.data.set('/home/web/.d2x-rebirth/ace.plx',
			{timestamp: new Date(T0 + 6000), mode: MODE_FILE, contents: Buffer.from('newace')});
		// This tab writes a new pilot, leaving its stale in-memory ace alone.
		env.FS.writeFile('/home/web/.d2x-rebirth/fresh.plx', Buffer.from('fresh'));
		await env.flush();
		assert.ok(env.idb.data.has('/home/web/.d2x-rebirth/other.plx'),
			'another tab\'s imported pilot survives this tab\'s flush');
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/other.plx').contents).toString(), 'other');
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/ace.plx').contents).toString(), 'newace',
			'a newer stored pilot is not overwritten by the stale in-memory copy');
		const written = env.idb.data.get('/home/web/.d2x-rebirth/fresh.plx');
		assert.ok(written && isDate(written.timestamp), 'the new pilot is stored with a Date timestamp');
		assert.strictEqual(Buffer.from(written.contents).toString(), 'fresh');
		// A file this page loaded and another tab has not touched is still
		// removed when the engine deletes it.
		env.FS.nodes.delete('/home/web/.d2x-rebirth/own.plx');
		await env.flush();
		assert.ok(!env.idb.data.has('/home/web/.d2x-rebirth/own.plx'), 'an untouched engine deletion is propagated');
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/ace.plx').contents).toString(), 'newace',
			'a file another tab updated is not deleted by this tab');
		assert.ok(env.idb.data.has('/home/web/.d2x-rebirth/other.plx'), 'and the other tab\'s pilot remains');
	}

	// The reverse case: another tab replaces a pilot's stale .plx with an
	// imported .plr and deletes the .plx.  The stale tab must not write the
	// loaded .plx back, or the old options would shadow the import.
	{
		const T0 = 1700000000000;
		const env = loadPreForFlush(new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth/ace.plx', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('stale-options')}],
		]));
		await env.run();
		env.idb.data.delete('/home/web/.d2x-rebirth/ace.plx');
		env.idb.data.set('/home/web/.d2x-rebirth/ace.plr',
			{timestamp: new Date(T0 + 1000), mode: MODE_FILE, contents: Buffer.from('imported-pilot')});
		await env.flush();
		assert.ok(!env.idb.data.has('/home/web/.d2x-rebirth/ace.plx'),
			'a stale .plx deleted by an import is not resurrected');
		assert.ok(env.idb.data.has('/home/web/.d2x-rebirth/ace.plr'), 'the imported .plr stays');
	}

	// A stale running tab must not overwrite a newer import even when its own
	// engine wrote the same path afterwards.
	{
		const T0 = 1700000000000;
		const env = loadPreForFlush(new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth/ace.plx', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('old')}],
		]));
		await env.run();
		env.idb.data.set('/home/web/.d2x-rebirth/ace.plx',
			{timestamp: new Date(T0 + 6000), mode: MODE_FILE, contents: Buffer.from('imported')});
		// The in-memory engine copy now looks newer than the import.
		env.FS.nodes.get('/home/web/.d2x-rebirth/ace.plx').contents = Buffer.from('stale-edit');
		env.FS.nodes.get('/home/web/.d2x-rebirth/ace.plx').mtime = new Date(T0 + 9000);
		await env.flush();
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/ace.plx').contents).toString(), 'imported',
			'newer local mtime does not overwrite another tab\'s import');
	}

	// A local deletion must not remove a record another tab imported afterwards.
	{
		const T0 = 1700000000000;
		const env = loadPreForFlush(new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth/ace.plx', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('old')}],
		]));
		await env.run();
		env.idb.data.set('/home/web/.d2x-rebirth/ace.plx',
			{timestamp: new Date(T0 + 6000), mode: MODE_FILE, contents: Buffer.from('imported')});
		env.FS.nodes.delete('/home/web/.d2x-rebirth/ace.plx');
		await env.flush();
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/ace.plx').contents).toString(), 'imported',
			'a local deletion keeps another tab\'s newer import');
	}

	// A file the running tab created and flushed becomes part of the baseline,
	// so deleting it locally removes the stored record on the next flush.
	{
		const T0 = 1700000000000;
		const env = loadPreForFlush(new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
		]));
		await env.run();
		env.FS.writeFile('/home/web/.d2x-rebirth/created.plx', Buffer.from('created'));
		await env.flush();
		assert.ok(env.idb.data.has('/home/web/.d2x-rebirth/created.plx'), 'the created file is flushed');
		env.FS.nodes.delete('/home/web/.d2x-rebirth/created.plx');
		await env.flush();
		assert.ok(!env.idb.data.has('/home/web/.d2x-rebirth/created.plx'),
			'a locally deleted, previously flushed file is removed');
	}

	// A running tab that started with only a .plr may create a companion .plx in
	// memory.  If another tab then imports a .plr-only pilot for the same name,
	// the stale .plx must not be treated as a new file and restored.
	{
		const T0 = 1700000000000;
		const env = loadPreForFlush(new Map([
			['/home/web', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth', {timestamp: new Date(T0), mode: MODE_DIR}],
			['/home/web/.d2x-rebirth/ace.plr', {timestamp: new Date(T0), mode: MODE_FILE, contents: Buffer.from('original')}],
		]));
		env.localStore.set('dxx.pilotImport:/home/web/.d2x-rebirth/ace', 'rev1');
		await env.run();
		// The engine writes its in-memory .plx before this page first flushes.
		env.FS.writeFile('/home/web/.d2x-rebirth/ace.plx', Buffer.from('stale-options'));
		// Another tab imports a .plr-only pilot and records a new revision.
		env.localStore.set('dxx.pilotImport:/home/web/.d2x-rebirth/ace', 'rev2');
		env.idb.data.set('/home/web/.d2x-rebirth/ace.plr',
			{timestamp: new Date(T0 + 1000), mode: MODE_FILE, contents: Buffer.from('imported')});
		await env.flush();
		assert.ok(!env.idb.data.has('/home/web/.d2x-rebirth/ace.plx'),
			'a locally created companion .plx is not restored after a .plr import');
		assert.strictEqual(Buffer.from(env.idb.data.get('/home/web/.d2x-rebirth/ace.plr').contents).toString(), 'imported');
		// A pilot with its own unchanged revision still flushes normally.
		env.FS.writeFile('/home/web/.d2x-rebirth/other.plx', Buffer.from('other-options'));
		await env.flush();
		assert.ok(env.idb.data.has('/home/web/.d2x-rebirth/other.plx'), 'unrelated pilots still flush');
	}

	console.log('pre_test ok');
}()).catch((e) => {
	console.error(e);
	process.exit(1);
});
