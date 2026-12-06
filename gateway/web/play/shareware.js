/*
 * Shareware data detection for the game selector.  The WASM runtime keeps
 * /data in an IDBFS mount whose backing IndexedDB database is named "/data"
 * (object store FILE_DATA, keyed by full path), so the shell can see what is
 * already cached before it boots the engine.  The download itself runs inside
 * the engine's preRun (Module.dxxDataFiles in pre.js) with a progress bar and
 * SHA-256 verification.
 */
(function (root) {
	'use strict';

	const NAMES = {
		d1: ['descent.hog', 'descent.pig'],
		d2: ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'],
	};

	// Resolves to the set of lower-case file names stored below /data (empty if none).
	function cachedFiles(indexedDBImpl) {
		return new Promise(function (resolve) {
			if (!indexedDBImpl)
				return resolve(new Set());
			let request;
			try {
				request = indexedDBImpl.open('/data');
			} catch (e) {
				return resolve(new Set());
			}
			request.onupgradeneeded = function () {
				// The database did not exist; do not create an empty one.
				request.transaction.abort();
			};
			request.onerror = function () { resolve(new Set()); };
			request.onsuccess = function () {
				const db = request.result;
				try {
					if (!db.objectStoreNames.contains('FILE_DATA')) {
						db.close();
						return resolve(new Set());
					}
					const keysRequest = db.transaction('FILE_DATA', 'readonly').objectStore('FILE_DATA').getAllKeys();
					keysRequest.onsuccess = function () {
						const out = new Set();
						for (const k of keysRequest.result) {
							const m = /^\/data\/([^/]+)$/.exec(String(k));
							if (m)
								out.add(m[1].toLowerCase());
						}
						db.close();
						resolve(out);
					};
					keysRequest.onerror = function () { db.close(); resolve(new Set()); };
				} catch (e) {
					db.close();
					resolve(new Set());
				}
			};
		});
	}

	function missingFiles(game, cached) {
		return NAMES[game].filter(function (n) { return !cached.has(n); });
	}

	// Build Module.dxxDataFiles entries from the gateway's /api/web-config;
	// null if the gateway does not offer a complete pack for the game.
	function dataFileList(game, webConfig) {
		const files = (webConfig && webConfig.shareware && webConfig.shareware[game]) || [];
		const byName = new Map(files.map(function (f) { return [f.name, f]; }));
		const out = [];
		for (const name of NAMES[game]) {
			const f = byName.get(name);
			if (!f)
				return null;
			out.push({url: f.url, path: '/data/' + name, sha256: f.sha256, size: f.size});
		}
		return out;
	}

	function toHex(buffer) {
		return Array.from(new Uint8Array(buffer), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
	}

	// Fetch f ({url, sha256, size}) with progress(received, total) and verify
	// its SHA-256; rejects (writing nothing) on any mismatch.
	async function downloadVerified(deps, f, progress) {
		const response = await deps.fetch(f.url);
		if (!response.ok)
			throw new Error('HTTP ' + response.status + ' fetching ' + f.url);
		const total = f.size || Number(response.headers.get('content-length')) || 0;
		const chunks = [];
		let received = 0;
		if (response.body && response.body.getReader) {
			const reader = response.body.getReader();
			for (;;) {
				const {done, value} = await reader.read();
				if (done)
					break;
				chunks.push(value);
				received += value.length;
				progress(received, total);
			}
		} else {
			const whole = new Uint8Array(await response.arrayBuffer());
			chunks.push(whole);
			received = whole.length;
			progress(received, received);
		}
		const bytes = new Uint8Array(received);
		let off = 0;
		for (const c of chunks) {
			bytes.set(c, off);
			off += c.length;
		}
		if (f.size && bytes.length !== f.size)
			throw new Error('size mismatch for ' + f.path + ': got ' + bytes.length + ', expected ' + f.size);
		if (f.sha256 && toHex(await deps.subtle.digest('SHA-256', bytes)) !== f.sha256.toLowerCase())
			throw new Error('SHA-256 mismatch for ' + f.path);
		return bytes;
	}

	// Write [{path, bytes}] into the IDBFS backing store of /data so the engine
	// finds the files when it loads the mount (Emscripten IDBFS layout: database
	// "/data" version 21, object store FILE_DATA keyed by path).
	function storeFiles(indexedDBImpl, entries) {
		return new Promise(function (resolve, reject) {
			const request = indexedDBImpl.open('/data', 21);
			request.onupgradeneeded = function () {
				const db = request.result;
				const store = db.objectStoreNames.contains('FILE_DATA')
					? request.transaction.objectStore('FILE_DATA') : db.createObjectStore('FILE_DATA');
				if (!store.indexNames.contains('timestamp'))
					store.createIndex('timestamp', 'timestamp', {unique: false});
			};
			request.onerror = function () { reject(request.error); };
			request.onsuccess = function () {
				const db = request.result;
				const tx = db.transaction('FILE_DATA', 'readwrite');
				const store = tx.objectStore('FILE_DATA');
				for (const e of entries)
					store.put({timestamp: new Date(), mode: 0o100644, contents: e.bytes}, e.path);
				tx.oncomplete = function () { db.close(); resolve(); };
				tx.onerror = tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB write failed')); };
			};
		});
	}

	// One-click shareware cache: download every file (verified), then store them.
	// progress({path, index, count, received, total}).
	async function installPack(deps, files, progress) {
		const done = [];
		let index = 0;
		for (const f of files) {
			++index;
			const bytes = await downloadVerified(deps, f, function (received, total) {
				progress({path: f.path, index: index, count: files.length, received: received, total: total});
			});
			done.push({path: f.path, bytes: bytes});
		}
		await storeFiles(deps.indexedDB, done);
	}

	const api = {NAMES: NAMES, cachedFiles: cachedFiles, missingFiles: missingFiles, dataFileList: dataFileList,
		downloadVerified: downloadVerified, storeFiles: storeFiles, installPack: installPack};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxShareware = api;
}(typeof window !== 'undefined' ? window : globalThis));
