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
function loadPre(files, cache) {
	const idb = fakeIDB(cache);
	const FS = fakeFS();
	const Module = {dxxDataFiles: files, preRun: []};
	const gates = new Map();
	let finished = null;
	const done = new Promise((resolve) => { finished = resolve; });
	const sandbox = {
		Module, FS, IDBFS: {}, indexedDB: idb.indexedDB, console,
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

(async function () {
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

	console.log('pre_test ok');
}()).catch((e) => {
	console.error(e);
	process.exit(1);
});
