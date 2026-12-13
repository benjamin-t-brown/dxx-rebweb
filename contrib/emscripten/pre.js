/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * Linked into d1x-rebirth.js and d2x-rebirth.js with --pre-js.
 *
 * Persistent storage layout:
 *   /data       game data (-hogdir /data); descent.hog/.pig, d2demo.*, ...
 *               A snapshot: copied from IndexedDB into memory at start and
 *               never written back.  The browser shell installs retail and demo
 *               files straight into IndexedDB (gateway/web/play/shareware.js),
 *               and a tab's copy from load time must not overwrite what another
 *               tab installed.  The engine does not write here.
 *   /home/web   HOME; holds .d1x-rebirth/ and .d2x-rebirth/ (pilots, config,
 *               downloaded missions/)
 *
 * /home/web is an IDBFS mount.  IDBFS keeps its working copy in memory, so the
 * stored contents must be loaded (FS.syncfs(true)) before main() runs, which is
 * done by holding a run dependency.  Changes are written back through a merge
 * flush (Module.dxxPersistFS) that also leaves another tab's imported pilot in
 * place; see dxxSyncOut below.
 */

Module.dxxPersistentDirs = Module.dxxPersistentDirs || ['/home/web'];
Module.dxxSnapshotDirs = Module.dxxSnapshotDirs || ['/data'];

/* The shell can keep this object across startup and runtime exit. */
(function () {
	let ready = false;
	const onRuntimeInitialized = Module.onRuntimeInitialized;
	Module.onRuntimeInitialized = function () {
		ready = true;
		if (onRuntimeInitialized)
			onRuntimeInitialized.call(this);
	};
	const onExit = Module.onExit;
	Module.onExit = function (code) {
		ready = false;
		Module.dxxOnTextEntry({active: false});
		Module.dxxSetTouchContext('menu');
		if (onExit)
			return onExit.call(this, code);
	};
	function wrap(name, allowSuspended = false) {
		return function (...args) {
			if (ready && (allowSuspended || !Module.dxxTouchSuspended))
				Module[name](...args);
		};
	}
	// Descent key codes from common/include/key.h.
	const menuKeys = new Map([
		['up', 0xc8], ['down', 0xd0], ['left', 0xcb], ['right', 0xcd],
		['enter', 0x1c], ['back', 0x01],
	]);
	const sendMenuKey = wrap('_dxx_web_menu_key');
	Module.dxxTouch = {
		axes: wrap('_dxx_web_touch_axes'),
		buttons: wrap('_dxx_web_touch_buttons'),
		cycle: wrap('_dxx_web_touch_cycle'),
		menu: wrap('_dxx_web_touch_menu'),
		menuKey(name) {
			const key = menuKeys.get(name);
			if (key !== undefined && Module.dxxTouchContext === 'menu')
				sendMenuKey(key);
		},
		reset: wrap('_dxx_web_touch_reset', true),
	};
	Module.dxxTextEntry = {
		commit: function (value) {
			if (ready)
				Module.ccall('dxx_web_text_entry_commit', null, ['string'], [value]);
		},
		cancel: wrap('_dxx_web_text_entry_cancel', true),
	};
	// The trusted touchend runs before the next SDL poll. Focusing here lets
	// mobile browsers open the keyboard during the user's tap.
	document.addEventListener('touchend', function (event) {
		const canvas = Module.canvas;
		if (!ready || !Module.dxxTouchMode || Module.dxxTouchSuspended || Module.dxxTouchContext !== 'menu' ||
			event.target !== canvas || event.touches.length || event.changedTouches.length !== 1)
			return;
		const bounds = canvas.getBoundingClientRect();
		if (!bounds.width || !bounds.height)
			return;
		const touch = event.changedTouches[0];
		Module._dxx_web_text_entry_tap(
			Math.floor((touch.clientX - bounds.left) * canvas.width / bounds.width),
			Math.floor((touch.clientY - bounds.top) * canvas.height / bounds.height));
	});
	Module.dxxSetTouchSuspended = function (suspended) {
		if (suspended && !Module.dxxTouchSuspended)
			Module.dxxTouch.reset();
		Module.dxxTouchSuspended = !!suspended;
	};
	Module.dxxTouchContext = 'menu';
	let deliveredContext = Module.dxxTouchContext;
	let queued = false;
	Module.dxxSetTouchContext = function (state) {
		Module.dxxTouchContext = state;
		if (queued)
			return;
		queued = true;
		// Window activation and deactivation can happen in the same WASM call.
		// Notify the shell after the handoff so it can safely call the bridge.
		Promise.resolve().then(function () {
			queued = false;
			const current = Module.dxxTouchContext;
			if (current === deliveredContext)
				return;
			deliveredContext = current;
			if (Module.dxxOnTouchContext)
				Module.dxxOnTouchContext(current);
		});
	};
}());

// Default UI for pages that embed the game, including the gateway shell.
if (!Module.dxxOnTextEntry) {
	let overlay;
	Module.dxxOnTextEntry = function ({active, initial, maxLength}) {
		if (!active) {
			if (overlay) {
				overlay.remove();
				overlay = null;
				Module.canvas.focus({preventScroll: true});
			}
			return;
		}
		if (overlay || !Module.dxxTouchMode)
			return;

		const canvas = Module.canvas;
		overlay = document.createElement('div');
		overlay.className = 'dxx-text-entry';
		Object.assign(overlay.style, {position: 'absolute', inset: '0', zIndex: '19', display: 'grid', placeItems: 'start center'});
		const form = document.createElement('form');
		const input = document.createElement('input');
		const ok = document.createElement('button');
		const cancel = document.createElement('button');
		input.type = 'text';
		input.setAttribute('aria-label', 'Save name');
		input.setAttribute('enterkeyhint', 'done');
		input.style.fontSize = '16px';
		input.maxLength = maxLength;
		input.value = initial;
		ok.type = 'submit';
		ok.textContent = 'OK';
		cancel.type = 'button';
		cancel.textContent = 'Cancel';
		cancel.addEventListener('click', function () { Module.dxxTextEntry.cancel(); });
		form.addEventListener('submit', function (event) {
			event.preventDefault();
			Module.dxxTextEntry.commit(input.value);
		});
		form.addEventListener('keydown', function (event) {
			if (event.key === 'Escape' && !event.isComposing) {
				event.preventDefault();
				Module.dxxTextEntry.cancel();
			}
		});
		form.append(input, ok, cancel);
		overlay.append(form);
		(Module.dxxViewportElement || canvas.parentElement).append(overlay);
		input.focus({preventScroll: true});
		input.select();
	};
}

/*
 * Module.dxxWebSettings: flat {key: number} object from the browser shell's
 * Settings & Controls modal (gateway/web/play/settings.js).  The engine applies
 * it to CGameCfg and PlayerCfg right after descent.cfg and the pilot file are
 * read (apply_web_game_settings in similar/main/config.cpp, and
 * apply_web_player_settings in similar/main/playsave.cpp), then saves the result
 * back to IDBFS.  Normalise it here so the C++ readers only ever see finite
 * numbers; pages that provide none (dev.html) leave the stored config alone.
 */
(function () {
	const raw = Module.dxxWebSettings;
	if (!raw || typeof raw !== 'object') {
		Module.dxxWebSettings = null;
		return;
	}
	const clean = {};
	for (const key of Object.keys(raw)) {
		if (typeof raw[key] === 'number' && isFinite(raw[key]))
			clean[key] = raw[key];
	}
	if (typeof raw.statusBarCompact === 'boolean')
		clean.statusBarCompact = Number(raw.statusBarCompact);
	Module.dxxWebSettings = clean;
}());

// Report viewport-relative CSS coordinates for PointerEvent.clientX/clientY.
// The canvas bounds and the engine's backing dimensions already account for DPR.
(function () {
	let previous;
	let queued = false;
	const sameRect = (a, b) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
	Module.dxxSetStatusBarLayout = function (boxes, width, height) {
		let layout = null;
		if (boxes && Module.canvas) {
			const bounds = Module.canvas.getBoundingClientRect();
			if (bounds.width && bounds.height) {
				const sx = bounds.width / width;
				const sy = bounds.height / height;
				const toCSS = ({x, y, w, h}) => ({
					x: bounds.left + x * sx, y: bounds.top + y * sy,
					w: w * sx, h: h * sy,
				});
				layout = {primary: toCSS(boxes.primary), secondary: toCSS(boxes.secondary)};
			}
		}
		if (layout === previous || (layout && previous &&
			sameRect(layout.primary, previous.primary) && sameRect(layout.secondary, previous.secondary)))
			return;
		previous = layout;
		if (queued)
			return;
		queued = true;
		Promise.resolve().then(function () {
			queued = false;
			Module.dxxOnStatusBarLayout?.(previous);
		});
	};
}());

/*
 * Optional list of {url, path, sha256?, size?} entries set by the embedding
 * page.  Each entry whose path is not already present in the (just loaded)
 * filesystem is downloaded and stored, then persisted.  This is how the free
 * shareware data reaches /data on the first visit; later visits find it in
 * IndexedDB.  When sha256 is given the download is verified with
 * crypto.subtle.digest and rejected (nothing is written) on a mismatch.
 * Module.dxxOnDataProgress({path, received, total, index, count}) reports
 * progress and Module.dxxOnDataError(error) a failure.
 */
async function dxxDownloadVerified(f, progress) {
	const response = await fetch(f.url);
	if (!response.ok)
		throw new Error('HTTP ' + response.status + ' fetching ' + f.url);
	const total = Number(response.headers.get('content-length')) || f.size || 0;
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
	if (f.sha256) {
		if (typeof crypto === 'undefined' || !crypto.subtle)
			throw new Error('crypto.subtle is unavailable (secure context required) to verify ' + f.path);
		const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
		const hex = Array.from(digest, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
		if (hex !== f.sha256.toLowerCase())
			throw new Error('SHA-256 mismatch for ' + f.path);
	}
	return bytes;
}

/*
 * IndexedDB layout of an IDBFS directory (the one Emscripten's IDBFS uses): a
 * database named after the directory at version 21, object store FILE_DATA
 * keyed by full path, records {timestamp, mode, contents}.  /data uses the same
 * layout, but only dxxLoadSnapshot reads it and dxxStoreData writes it.
 */
const DXX_IDBFS_VERSION = 21;

// Copies the files IndexedDB holds for dir into memory.  A missing database
// leaves dir empty.  Resolves when the copy is done; a failure is logged.
function dxxLoadSnapshot(dir) {
	return new Promise(function (resolve) {
		if (typeof indexedDB === 'undefined') {
			resolve();
			return;
		}
		const request = indexedDB.open(dir);
		// Nothing has been stored yet: abort the upgrade so that no empty database is created.
		request.onupgradeneeded = function () { request.transaction.abort(); };
		request.onerror = function () { resolve(); };
		request.onsuccess = function () {
			const db = request.result;
			const done = function () {
				db.close();
				resolve();
			};
			if (!db.objectStoreNames.contains('FILE_DATA')) {
				done();
				return;
			}
			const tx = db.transaction('FILE_DATA', 'readonly');
			const cursor = tx.objectStore('FILE_DATA').openCursor();
			cursor.onsuccess = function () {
				const c = cursor.result;
				if (!c)
					return;
				const path = String(c.key);
				if (path.indexOf(dir + '/') === 0) {
					try {
						FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/');
						// Directory records carry no contents.
						if (c.value && c.value.contents !== undefined)
							FS.writeFile(path, c.value.contents);
						else
							FS.mkdirTree(path);
					} catch (e) {
						console.error('Could not load ' + path + ':', e);
					}
				}
				c.continue();
			};
			tx.oncomplete = done;
			tx.onerror = tx.onabort = function () {
				console.error('Reading ' + dir + ' from IndexedDB failed:', tx.error);
				done();
			};
		};
	});
}

// Demo files a startup download may write, by lower-case name, and the game each belongs to.
const DXX_DEMO_GAME = {'descent.hog': 'd1', 'descent.pig': 'd1', 'd2demo.hog': 'd2', 'd2demo.ham': 'd2', 'd2demo.pig': 'd2'};
// Byte lengths that mark a game's retail data as cached: a size test in the spirit of edition() in gateway/web/play/shareware.js
// (which also checks headers and demo lengths), so this guard never lets a demo write through where the shell reads retail.
// A retail file is larger than the shareware one (Descent 1), or present with data (Descent 2).
const DXX_RETAIL_MIN = {
	d1: {'descent.hog': 4 * 1048576, 'descent.pig': 3.5 * 1048576},
	d2: {'descent2.hog': 0},
};

// Writes [{path, bytes}] to IndexedDB under the dxxLoadSnapshot layout.  The retail check and the writes share one
// readwrite transaction, so a demo download cannot replace retail files that another tab installed in the meantime.
// Resolves to true when the entries were written, false (writing nothing) when retail data for their game is cached.
function dxxStoreData(entries) {
	return new Promise(function (resolve, reject) {
		const request = indexedDB.open('/data', DXX_IDBFS_VERSION);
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
			let refused = false;
			const games = new Set();
			for (const e of entries) {
				const game = DXX_DEMO_GAME[String(e.path).replace(/^\/data\//, '').toLowerCase()];
				if (game)
					games.add(game);
			}
			// The names the guard reads, lower-case.  The shell reads a cache record by its lower-case name (cachedFiles in
			// shareware.js), so a record under any case of the name counts as retail: every key is scanned, not only the exact one.
			const names = new Set();
			for (const g of games)
				for (const n of Object.keys(DXX_RETAIL_MIN[g]))
					names.add(n);
			const sizes = new Map();
			const decide = function () {
				for (const g of games) {
					const retail = Object.keys(DXX_RETAIL_MIN[g]).every(function (n) { return sizes.get(n) > DXX_RETAIL_MIN[g][n]; });
					if (retail) {
						refused = true;
						tx.abort();
						return;
					}
				}
				for (const e of entries)
					store.put({timestamp: new Date(), mode: 0o100644, contents: e.bytes}, e.path);
			};
			const keys = store.getAllKeys();
			keys.onsuccess = function () {
				const found = keys.result.map(String).filter(function (k) {
					return k.indexOf('/data/') === 0 && names.has(k.slice('/data/'.length).toLowerCase());
				});
				if (!found.length) {
					decide();
					return;
				}
				let pending = found.length;
				for (const k of found) {
					const n = k.slice('/data/'.length).toLowerCase();
					const got = store.get(k);
					got.onsuccess = function () {
						const c = got.result && got.result.contents;
						const size = c ? (c.byteLength !== undefined ? c.byteLength : c.length) : 0;
						sizes.set(n, Math.max(sizes.get(n) || 0, size));
						if (--pending === 0)
							decide();
					};
				}
			};
			tx.oncomplete = function () {
				db.close();
				resolve(true);
			};
			tx.onerror = tx.onabort = function () {
				db.close();
				if (refused)
					resolve(false);
				else
					reject(tx.error || new Error('IndexedDB write failed'));
			};
		};
	});
}

async function dxxFetchMissingData() {
	const files = Module.dxxDataFiles || [];
	const stored = [];
	let index = 0;
	for (const f of files) {
		++index;
		if (FS.analyzePath(f.path).exists)
			continue;
		if (Module.setStatus)
			Module.setStatus('Downloading ' + f.url);
		const bytes = await dxxDownloadVerified(f, function (received, total) {
			if (Module.dxxOnDataProgress)
				Module.dxxOnDataProgress({path: f.path, received: received, total: total, index: index, count: files.length});
		});
		stored.push({path: f.path, bytes: bytes});
	}
	if (!stored.length)
		return;
	// /data is not synced by syncfs, so a download is written to IndexedDB directly.  The write is refused, and the
	// in-memory copy left unwritten, when retail data for the game was installed while the download was pending.
	if (Module.dxxIDBFSEnabled && !(await dxxStoreData(stored)))
		throw new Error('Retail game data is already installed, so the demo files were not written.');
	for (const s of stored)
		FS.writeFile(s.path, s.bytes);
}

/*
 * Collects the in-memory files under dir, in the shape Emscripten's IDBFS
 * stores: {timestamp, mode} for directories, plus {contents} for files and
 * {link} for symlinks.
 */
function dxxWalkDir(root) {
	const entries = new Map();
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop();
		let names;
		try { names = FS.readdir(dir); } catch (e) { continue; }
		for (const name of names) {
			if (name === '.' || name === '..')
				continue;
			const path = (dir === '/' ? '' : dir) + '/' + name;
			let stat;
			try { stat = FS.lstat(path); } catch (e) { continue; }
			if (FS.isDir(stat.mode)) {
				entries.set(path, {timestamp: stat.mtime, mode: stat.mode});
				stack.push(path);
			} else if (FS.isFile(stat.mode)) {
				let contents;
				try { contents = FS.readFile(path, {encoding: 'binary'}); } catch (e) { continue; }
				entries.set(path, {timestamp: stat.mtime, mode: stat.mode, contents: contents});
			} else if (FS.isLink(stat.mode)) {
				let link;
				try { link = FS.readlink(path); } catch (e) { continue; }
				entries.set(path, {timestamp: stat.mtime, mode: stat.mode, link: link});
			}
		}
	}
	return entries;
}

// Pilot import coordination.  The shell records a revision for a pilot when it
// imports files for it.  A running engine page remembers the revision it
// loaded, so an in-memory .plx that was never flushed is not written back as a
// "new" file after another tab replaced the pilot with a .plr import.
function dxxPilotBasePath(path) {
	const m = /^(.*)\/([^/]+)\.(?:plx|plr)$/i.exec(String(path));
	return m ? m[1] + '/' + m[2].toLowerCase() : null;
}

function dxxImportRevision(base) {
	try {
		if (typeof localStorage === 'undefined' || !localStorage || !localStorage.getItem)
			return null;
		return localStorage.getItem('dxx.pilotImport:' + base);
	} catch (e) {
		return null;
	}
}

// Writes dir's in-memory tree to its IDBFS database.  Unlike FS.syncfs(false),
// this only writes a path whose stored record is still the version this page
// loaded or last committed, so a pilot imported or changed by another tab is
// preserved; paths this page loaded or wrote and has since deleted are removed.
function dxxWriteDir(dir, local, callback) {
	let request;
	try {
		request = indexedDB.open(dir, DXX_IDBFS_VERSION);
	} catch (e) {
		callback(e);
		return;
	}
	request.onupgradeneeded = function () {
		const db = request.result;
		const store = db.objectStoreNames.contains('FILE_DATA')
			? request.transaction.objectStore('FILE_DATA') : db.createObjectStore('FILE_DATA');
		if (store.indexNames && !store.indexNames.contains('timestamp'))
			store.createIndex('timestamp', 'timestamp', {unique: false});
	};
	request.onerror = function () { callback(request.error); };
	request.onsuccess = function () {
		const db = request.result;
		let done = false;
		const finish = function (err) {
			if (done)
				return;
			done = true;
			try { db.close(); } catch (e) { /* already closed */ }
			callback(err || null);
		};
		let tx;
		try {
			tx = db.transaction('FILE_DATA', 'readwrite');
		} catch (e) {
			finish(e);
			return;
		}
		const baseline = Module.dxxLoadedVersions || new Map();
		const committed = [], removed = [];
		tx.oncomplete = function () {
			if (baseline) {
				for (const [path, stamp] of committed)
					baseline.set(path, stamp);
				for (const path of removed)
					baseline.delete(path);
				Module.dxxLoadedVersions = baseline;
			}
			finish(null);
		};
		tx.onerror = tx.onabort = function () { finish(tx.error || new Error('IndexedDB save failed')); };
		const store = tx.objectStore('FILE_DATA');
		const remote = new Map();
		const cursor = store.openCursor();
		cursor.onsuccess = function () {
			const c = cursor.result;
			if (c) {
				remote.set(String(c.key), c.value);
				c.continue();
				return;
			}
			try {
				const stampOf = function (record) {
					return record && record.timestamp && record.timestamp.getTime ? record.timestamp.getTime() : null;
				};
				for (const [path, entry] of local) {
					const old = remote.get(path);
					const oldStamp = stampOf(old);
					const baseStamp = baseline.has(path) ? baseline.get(path) : null;
					// A record that exists but is not the version this page
					// knows belongs to another tab (or an import made after the
					// load); leave it untouched.
					if (old && (baseStamp === null || oldStamp !== baseStamp))
						continue;
					// This page loaded the path and another tab has since deleted
					// it (for example, replacing a stale .plx with an imported
					// .plr).  Do not write the stale in-memory copy back.
					if (!old && baseStamp !== null)
						continue;
					// The engine may have created a companion .plx in memory that
					// was never flushed before another tab imported a .plr and
					// removed that file.  A changed import revision means the
					// stored pilot was deliberately replaced, so the local copy
					// is stale even though it has no stored/baseline record.
					if (!old && baseStamp === null) {
						const base = dxxPilotBasePath(path);
						if (base) {
							const loadedRevision = Module.dxxPilotImportRevisions &&
								Module.dxxPilotImportRevisions.has(base)
								? Module.dxxPilotImportRevisions.get(base) : null;
							const currentRevision = dxxImportRevision(base);
							if (currentRevision !== null && currentRevision !== loadedRevision)
								continue;
						}
					}
					const stamp = entry.timestamp && entry.timestamp.getTime ? entry.timestamp.getTime() : 0;
					// Equal or older mtimes mean an untouched file.
					if (old && stamp <= oldStamp)
						continue;
					const record = {
						timestamp: Object.prototype.toString.call(entry.timestamp) === '[object Date]'
							? entry.timestamp : new Date(stamp),
						mode: entry.mode,
					};
					if (entry.contents !== undefined)
						record.contents = entry.contents;
					if (entry.link !== undefined)
						record.link = entry.link;
					store.put(record, path);
					committed.push([path, stamp]);
				}
				for (const path of remote.keys()) {
					if (local.has(path))
						continue;
					const baseStamp = baseline.has(path) ? baseline.get(path) : null;
					// Only delete a record this page loaded or last wrote and
					// another tab has not changed since; a newer import survives.
					if (baseStamp !== null && stampOf(remote.get(path)) === baseStamp) {
						store.delete(path);
						removed.push(path);
					}
				}
			} catch (e) {
				try { tx.abort(); } catch (e2) { /* already aborting */ }
				finish(e);
			}
		};
		cursor.onerror = function () { finish(cursor.error); };
	};
}

// Flushes every persistent mount, resolving after all of them finish.
function dxxSyncOut(callback) {
	const dirs = Module.dxxPersistentDirs || [];
	if (!Module.dxxIDBFSEnabled || typeof indexedDB === 'undefined' || typeof FS === 'undefined') {
		callback(null);
		return;
	}
	if (!dirs.length) {
		callback(null);
		return;
	}
	let pending = dirs.length, firstError = null;
	const done = function (err) {
		if (err)
			firstError = firstError || err;
		if (--pending === 0)
			callback(firstError);
	};
	for (const dir of dirs) {
		let local;
		try { local = dxxWalkDir(dir); } catch (e) { local = new Map(); firstError = firstError || e; }
		dxxWriteDir(dir, local, done);
	}
}

Module.preRun = Module.preRun || [];
if (typeof Module.preRun === 'function')
	Module.preRun = [Module.preRun];

Module.preRun.push(function () {
	const dirs = Module.dxxPersistentDirs;
	const snapshots = Module.dxxSnapshotDirs;
	const dependency = 'dxx-idbfs-load';
	// IDBFS needs IndexedDB; Node and some privacy modes lack it.  Fall back
	// to plain in-memory directories, which still lets the game run.
	const have_idbfs = (typeof IDBFS !== 'undefined') && (typeof indexedDB !== 'undefined');
	for (const d of dirs) {
		FS.mkdirTree(d);
		if (have_idbfs)
			FS.mount(IDBFS, {}, d);
	}
	for (const d of snapshots)
		FS.mkdirTree(d);
	Module.dxxIDBFSEnabled = have_idbfs;
	addRunDependency(dependency);
	const finish = function () {
		Module.dxxIDBFSLoaded = true;
		if (have_idbfs) {
			// Remember the version of every record this page started with, so a
			// flush can tell an untouched file from one another tab imported or
			// changed after the load.
			const versions = new Map();
			for (const d of dirs) {
				try {
					for (const [path, entry] of dxxWalkDir(d)) {
						const t = entry.timestamp && entry.timestamp.getTime ? entry.timestamp.getTime() : 0;
						versions.set(path, t);
					}
				} catch (e) { /* an empty mount has nothing to remember */ }
			}
			Module.dxxLoadedVersions = versions;
			// Remember which pilots another tab had already imported, so this
			// page can tell a locally created companion file from one an import
			// deliberately removed after the page loaded.
			const importRevisions = new Map();
			for (const path of versions.keys()) {
				const base = dxxPilotBasePath(path);
				if (base && !importRevisions.has(base))
					importRevisions.set(base, dxxImportRevision(base));
			}
			Module.dxxPilotImportRevisions = importRevisions;
		}
		dxxFetchMissingData().catch(function (e) {
			console.error('Loading game data failed:', e);
			if (Module.dxxOnDataError)
				Module.dxxOnDataError(e);
		}).then(function () {
			removeRunDependency(dependency);
		});
	};
	if (!have_idbfs) {
		finish();
		return;
	}
	const synced = new Promise(function (resolve) {
		FS.syncfs(true, function (err) {
			if (err)
				console.error('IDBFS load failed:', err);
			resolve();
		});
	});
	Promise.all([synced].concat(snapshots.map(dxxLoadSnapshot))).then(finish);
});

/*
 * Write /home/web to IndexedDB.  Calls are coalesced: the first
 * schedules a sync, and calls made while that is pending or running cause
 * exactly one more sync afterwards.  The short delay lets the C++ side close
 * the file it just wrote before the copy is made.
 */
(function () {
	let timer = 0;
	let running = false;
	let again = false;
	function run() {
		timer = 0;
		if (!Module.dxxIDBFSEnabled || !Module.dxxIDBFSLoaded)
			return;
		if (running) {
			again = true;
			return;
		}
		running = true;
		dxxSyncOut(function (err) {
			if (err)
				console.error('IDBFS save failed:', err);
			running = false;
			if (again) {
				again = false;
				schedule();
			}
		});
	}
	function schedule() {
		if (!timer)
			timer = setTimeout(run, 250);
	}
	Module.dxxPersistFS = schedule;
	/*
	 * Cancel the debounce timer and sync right now, then call back.  A
	 * fallback timeout makes sure an unavailable or stalled IndexedDB never
	 * blocks the caller (which typically reloads the page).
	 */
	Module.dxxFlushFS = function (callback) {
		let done = false;
		let fallback = 0;
		const finish = function () {
			if (done)
				return;
			done = true;
			clearTimeout(fallback);
			if (callback)
				callback();
		};
		fallback = setTimeout(finish, 600);
		if (timer) {
			clearTimeout(timer);
			timer = 0;
		}
		if (!Module.dxxIDBFSEnabled || !Module.dxxIDBFSLoaded || typeof FS === 'undefined') {
			finish();
			return;
		}
		try {
			dxxSyncOut(function (err) {
				if (err)
					console.error('IDBFS save failed:', err);
				finish();
			});
		} catch (e) {
			console.error('IDBFS save failed:', e);
			finish();
		}
	};
	// Flush when the tab is hidden or closed; syncfs is asynchronous, but
	// IndexedDB transactions already started normally complete.
	if (typeof document !== 'undefined') {
		document.addEventListener('visibilitychange', function () {
			if (document.visibilityState === 'hidden') {
				if (timer) {
					clearTimeout(timer);
					timer = 0;
				}
				run();
			}
		});
	}
})();

/*
 * Browsers refuse pointer lock and fullscreen requests that are not made in
 * response to a user gesture (or that follow the user leaving lock with
 * Escape), and report the refusal as a rejected promise.  The game asks for
 * relative mouse mode whenever the window gains focus, and for fullscreen when
 * its configuration says so, so these refusals are expected and harmless; do
 * not let them surface as uncaught errors.
 */
for (const name of ['requestPointerLock', 'requestFullscreen']) {
	if (typeof Element === 'undefined' || !Element.prototype[name])
		continue;
	const request = Element.prototype[name];
	Element.prototype[name] = function (...args) {
		try {
			const result = request.apply(this, args);
			if (result && result.catch)
				result.catch(function () {});
			return result;
		} catch (e) {
		}
	};
}

/*
 * Pointer lock.
 *
 * Browsers only grant pointer lock for a user gesture, so the C++ side (see
 * event_change_focus) sets Module.dxxPointerLockWanted while gameplay wants
 * mouse capture, and a click on the canvas turns that into a request.
 * pointerlockchange is reported back through Module._dxx_web_pointer_lock_changed,
 * which clears stale mouse state.  On an unexpected unlock, the browser that
 * swallowed the Escape keydown needs a fallback Escape immediately; a browser
 * that also delivers that keydown gets the duplicate suppressed.
 *
 * C++ also releases the lock deliberately when focus moves between windows
 * (for example, Game_wind <-> automap).  Those releases are deferred to a
 * microtask so that a same-turn handoff (Tab toggles the automap and the
 * destination window immediately wants capture again) never drops the lock or
 * shows the cursor.  A release that is still wanted after the microtask is
 * real and is recorded as programmatic, so the stale "unlocked" notification
 * is not mistaken for an Esc press.
 *
 * The embedding page can also set:
 *   Module.dxxOnFocusChange(wanted)   the game started or stopped wanting capture
 *   Module.dxxOnPointerLockChange(locked)   the browser lock state changed
 */
Module.dxxPointerLockWanted = false;
/* Last lock state actually observed for the canvas, and whether a release
 * requested by the game is still waiting for its unlock transition.  The
 * browser can deliver more than one pointerlockchange notification for one
 * logical release, and by then the next game window may already want capture
 * again.  Only a real locked -> unlocked transition consumes a pending
 * programmatic release; repeated unlocked observations are ignored.
 */
const dxxRecordEscapeKeydown = (function () {
	if (typeof document === 'undefined')
		return;
	const escapeGracePeriodMs = 200;
	/* When the browser delivers Escape *after* it has already reported the
	 * unlock, that keydown belongs to the same physical press as the now
	 * synthetic fallback Escape.  Suppress it for a short window (or until
	 * its keyup) so the pause menu does not receive a double Escape.
	 */
	const fallbackEscapeDedupMs = 50;
	let lastEscapeKeydown = -Infinity;
	let fallbackEscapeAt = -Infinity;
	let fallbackEscapeAwaitingKeyup = false;
	let dxxPointerLockObserved = false;
	let dxxPointerLockPendingRelease = false;
	let dxxPointerLockExitScheduled = false;
	function canvas() {
		return Module.canvas || document.getElementById('canvas');
	}
	function locked() {
		const c = canvas();
		return !!c && document.pointerLockElement === c;
	}
	function schedulePointerLockExit() {
		if (dxxPointerLockExitScheduled)
			return;
		dxxPointerLockExitScheduled = true;
		const exit = function () {
			dxxPointerLockExitScheduled = false;
			/* A window transition such as Tab to Automap can release the
			 * lock and then immediately ask for it again in the same task.
			 * A synchronous exitPointerLock would drop it and reveal the
			 * cursor until the next click.  Only release if the game still
			 * does not want capture when the microtask runs.
			 */
			if ((Module.dxxPointerLockWanted && !Module.dxxTouchMode) || !locked())
				return;
			dxxPointerLockPendingRelease = true;
			if (document.exitPointerLock)
				document.exitPointerLock();
		};
		if (typeof queueMicrotask === 'function')
			queueMicrotask(exit);
		else
			Promise.resolve().then(exit);
	}
	function reportPointerLock(now) {
		const c = canvas();
		if (c && c.style && c.style.setProperty)
			c.style.setProperty('cursor', now ? 'none' : 'default', 'important');
		if (Module.dxxOnPointerLockChange)
			Module.dxxOnPointerLockChange(now);
		if (Module._dxx_web_pointer_lock_changed)
			Module._dxx_web_pointer_lock_changed(now ? 1 : 0);
	}
	dxxPointerLockObserved = locked();
	/* Called by the C++ side whenever event_change_focus() runs.  A request
	 * to stop capturing while the browser still holds the lock means the
	 * pointerlockchange that follows was caused by the game, not by Esc.
	 */
	Module.dxxSetPointerLockWanted = function (wanted) {
		wanted = !!wanted;
		Module.dxxPointerLockWanted = wanted;
		if (!wanted && locked())
			schedulePointerLockExit();
		const c = canvas();
		if (c && c.style && c.style.setProperty)
			c.style.setProperty('cursor', locked() ? 'none' : 'default', 'important');
	};
	Module.dxxOnTouchModeChange = function (touchMode) {
		if (!touchMode)
			Module.dxxTextEntry.cancel();
		else if (locked())
			schedulePointerLockExit();
	};
	const initialCanvas = canvas();
	if (initialCanvas && initialCanvas.style && initialCanvas.style.setProperty)
		initialCanvas.style.setProperty('cursor', locked() ? 'none' : 'default', 'important');
	// SDL queues pointer events on the canvas (and mouseup on document). Block
	// uncaptured motion, clicks, and wheel events while gameplay wants pointer
	// lock so clicking the canvas to recapture mouse control does not steer or
	// fire weapons; the browser's click event still runs to request the lock.
	for (const type of ['mousemove', 'mousedown', 'mouseup', 'wheel']) {
		document.addEventListener(type, function (e) {
			const blocked = Module.dxxTouchSuspended ? type !== 'mouseup' : Module.dxxPointerLockWanted && !locked();
			if (e.target === canvas() && blocked)
				e.stopPropagation();
		}, true);
	}
	// An existing touch can keep targeting the canvas after the rotation
	// scrim appears. Allow release events to clear any input SDL retained.
	for (const type of ['touchstart', 'touchmove']) {
		document.addEventListener(type, function (e) {
			if (e.target === canvas() && Module.dxxTouchSuspended)
				e.stopPropagation();
		}, true);
	}
	document.addEventListener('click', function (e) {
		const c = canvas();
		if (!c || e.target !== c || Module.dxxTouchMode || !Module.dxxPointerLockWanted || locked())
			return;
		if (c.requestPointerLock)
			c.requestPointerLock();
	}, true);
	document.addEventListener('pointerlockchange', function () {
		const now = locked();
		if (now) {
			/* A queued notification can still observe the old locked state
			 * after a programmatic release has been requested.  Keep the
			 * marker until the matching locked -> unlocked transition.  A
			 * genuine reacquire is a transition from unlocked to locked.
			 */
			if (!dxxPointerLockObserved) {
				dxxPointerLockObserved = true;
				reportPointerLock(true);
				/* A request can be granted after focus has moved away.
				 * Immediately release it rather than trapping the pointer.
				 */
				if (!Module.dxxPointerLockWanted || Module.dxxTouchMode) {
					dxxPointerLockPendingRelease = true;
					if (document.exitPointerLock)
						document.exitPointerLock();
				} else
					dxxPointerLockPendingRelease = false;
			}
			return;
		}
		/* Ignore repeated "still unlocked" notifications.  They do not
		 * represent a second transition and must not be mistaken for Esc.
		 */
		if (!dxxPointerLockObserved)
			return;
		dxxPointerLockObserved = false;
		const programmatic = dxxPointerLockPendingRelease;
		dxxPointerLockPendingRelease = false;
		reportPointerLock(false);
		if (programmatic || !Module.dxxPointerLockWanted || Module.dxxTouchMode)
			return;
		const unlockTime = performance.now();
		/* A browser that delivers canvas Escape before the unlock has
		 * already given the game the key; no fallback is needed.
		 */
		if (unlockTime - lastEscapeKeydown <= escapeGracePeriodMs)
			return;
		/* A browser that swallows canvas Escape to exit pointer lock
		 * gives the game nothing.  Fire the fallback in the same turn
		 * rather than waiting a timer, so the pause menu opens without
		 * the old ~200ms delay.  Any trailing duplicate keydown from the
		 * same physical press is suppressed above.
		 */
		fallbackEscapeAt = unlockTime;
		fallbackEscapeAwaitingKeyup = true;
		if (Module._dxx_web_pointer_lock_fallback_escape)
			Module._dxx_web_pointer_lock_fallback_escape();
	});
	// Block the context menu so right-click can be a game button.
	document.addEventListener('contextmenu', function (e) {
		if (e.target === canvas())
			e.preventDefault();
	});
	const recordEscapeKeydown = function (delivered) {
		const keydownTime = performance.now();
		/* Consume the trailing keydown that some browsers deliver after
		 * they already reported the pointer-lock unlock that triggered the
		 * fallback Escape.  Its keyup ends the window early.
		 */
		if (fallbackEscapeAwaitingKeyup
			&& keydownTime - fallbackEscapeAt <= fallbackEscapeDedupMs)
			return delivered;
		fallbackEscapeAwaitingKeyup = false;
		/* Only an Escape that actually reaches the canvas reaches SDL.
		 * A browser that targets body gives the game nothing, so leaving
		 * lastEscapeKeydown untouched lets pointerlockchange synthesize
		 * the fallback instead of assuming the key was delivered.
		 */
		if (delivered)
			lastEscapeKeydown = keydownTime;
		return false;
	};
	/* A real keyup from that press also ends the suppression window, so a
	 * later deliberate Escape press is never mistaken for the duplicate.
	 */
	recordEscapeKeydown.noteKeyup = function () {
		fallbackEscapeAwaitingKeyup = false;
	};
	return recordEscapeKeydown;
})();

/*
 * Browser keyboard capture.
 *
 * The default controls bind LCTRL to fire and W to accelerate, so a player
 * holding both is pressing Ctrl+W to the browser, which closes the tab.  Other
 * game keys collide with browser behaviour too: Tab and the arrows move DOM
 * focus or scroll, Space scrolls, Backspace navigates back in some browsers,
 * and the function keys, Alt+* and Ctrl+* are browser shortcuts.
 *
 * While the game canvas owns the keyboard, preventDefault() those keys so the
 * browser does not act on them.  preventDefault() does not stop propagation,
 * so SDL2 still receives the same event.  HTML text fields are exempt so an
 * embedding page can still use them.  F12 is deliberately exempt as well, so
 * the browser's developer tools keep opening and closing normally.
 *
 * SDL2 listens on #canvas and cancels defaults there. Keep F12 out of that
 * listener so DevTools remains available. Page controls keep their DOM events.
 */
(function () {
	if (typeof window === 'undefined' || typeof document === 'undefined')
		return;
	Module.dxxGameplayActive = !!Module.dxxGameplayActive;
	Module.dxxKeyboardCapture = !!Module.dxxKeyboardCapture;
	/* Held game keys: identity -> {key, code, location}. */
	const gameKeysDown = new Map();

	function getCanvas() {
		return Module.canvas || document.getElementById('canvas');
	}
	function keyIdentity(event) {
		return event.code || event.key;
	}
	function forwardGameKeyRelease(canvas, event) {
		const forwarded = new KeyboardEvent('keyup', {
			key: event.key, code: event.code, location: event.location,
			ctrlKey: event.ctrlKey, altKey: event.altKey,
			shiftKey: event.shiftKey, metaKey: event.metaKey,
		});
		canvas.dispatchEvent(forwarded);
	}
	function isBrowserHijackedKey(e) {
		if (e.ctrlKey || e.altKey || e.metaKey)
			return true;
		switch (e.key) {
		case 'Tab':
		case ' ':
		case 'Spacebar':
		case 'Backspace':
		case 'ArrowUp':
		case 'ArrowDown':
		case 'ArrowLeft':
		case 'ArrowRight':
		case 'Home':
		case 'End':
		case 'PageUp':
		case 'PageDown':
			return true;
		}
		if (e.code === 'Space')
			return true;
		return /^F([1-9]|10|11)$/.test(e.key);
	}
	/* Plain F11 toggles JS fullscreen (keeps Keyboard Lock) instead of
	 * Chrome's native fullscreen; modified F11 is left alone.
	 */
	Module.dxxHandleF11 = function (event) {
		if (event.key !== 'F11' && event.code !== 'F11')
			return false;
		if (event.ctrlKey || event.altKey || event.shiftKey || event.metaKey)
			return false;
		event.preventDefault();
		event.stopImmediatePropagation();
		if (event.type === 'keydown' && !event.repeat)
			Module.dxxSetFullscreen(!document.fullscreenElement);
		return true;
	};
	function onKey(event) {
		if (Module.dxxHandleF11(event))
			return;
		const canvas = getCanvas();
		if (!canvas)
			return;
		const isEscape = event.key === 'Escape' || event.code === 'Escape';
		if (isEscape && dxxRecordEscapeKeydown)
		{
			/* Record Escape on any target, but mark whether it reached
			 * the canvas.  A body-targeted Escape never reaches SDL, so
			 * the fallback must still fire on the matching unlock.
			 */
			if (event.type === 'keydown' && dxxRecordEscapeKeydown(event.target === canvas))
			{
				/* This keydown is the duplicate of the physical press
				 * that already produced a fallback Escape.  SDL would
				 * otherwise see two Escapes and toggle the pause menu
				 * twice.
				 */
				event.stopImmediatePropagation();
				event.preventDefault();
				return;
			}
			if (event.type === 'keyup' && dxxRecordEscapeKeydown.noteKeyup)
				dxxRecordEscapeKeydown.noteKeyup();
		}
		/* Pointer lock does not change SDL's keyboard target. Release a held
		 * game key once if its keyup lands elsewhere, and let the original
		 * event continue to its page target.
		 */
		if (event.target !== canvas) {
			if (event.type === 'keyup' && gameKeysDown.delete(keyIdentity(event)))
				forwardGameKeyRelease(canvas, event);
			return;
		}
		if (event.key === 'F12' || event.code === 'F12') {
			event.stopImmediatePropagation();
			return;
		}
		if (event.type === 'keydown') {
			gameKeysDown.set(keyIdentity(event), {key: event.key, code: event.code, location: event.location});
		} else if (event.type === 'keyup') {
			gameKeysDown.delete(keyIdentity(event));
		}
		/* keypress only produces text; it is not a browser shortcut. */
		if (event.type !== 'keypress' && isBrowserHijackedKey(event))
			event.preventDefault();
	}
	/*
	 * A browser can swallow the keyup of a held key (for example, Ctrl+W
	 * raises the leave-site prompt, and releasing Ctrl while it is open
	 * delivers no keyup), leaving the key stuck in SDL and keyd_pressed.
	 * Release everything held on beforeunload, blur and hidden visibility.
	 */
	function releaseAllGameKeys() {
		Module.dxxTouch.reset();
		const canvas = getCanvas();
		if (canvas) {
			for (const rec of Array.from(gameKeysDown.values())) {
				canvas.dispatchEvent(new KeyboardEvent('keyup', {
					key: rec.key, code: rec.code, location: rec.location,
					bubbles: true, cancelable: true,
				}));
			}
		}
		gameKeysDown.clear();
		if (Module._dxx_web_release_all_keys)
			Module._dxx_web_release_all_keys();
	}
	Module.dxxReleaseAllGameKeys = releaseAllGameKeys;
	Module.dxxHeldGameKeys = function () { return Array.from(gameKeysDown.keys()); };
	window.addEventListener('blur', releaseAllGameKeys);
	document.addEventListener('visibilitychange', function () {
		if (document.visibilityState === 'hidden')
			releaseAllGameKeys();
	});
	window.addEventListener('keydown', onKey, true);
	window.addEventListener('keyup', onKey, true);
	window.addEventListener('keypress', onKey, true);

	/* Lock browser-reserved controls only while fullscreen; F12 is excluded
	 * so DevTools continues to work.
	 */
	const lockCodes = [
		'Escape', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
		'Tab', 'Space', 'Backspace',
		'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
		'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete',
		'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash',
		'Semicolon', 'Quote', 'Comma', 'Period', 'Slash', 'Backquote',
	];
	for (let i = 0; i <= 9; ++i)
		lockCodes.push('Digit' + i);
	for (let i = 0; i <= 9; ++i)
		lockCodes.push('Numpad' + i);
	for (let i = 65; i <= 90; ++i)
		lockCodes.push('Key' + String.fromCharCode(i));
	for (let i = 1; i <= 11; ++i)
		lockCodes.push('F' + i);
	Module.dxxKeyboardLockCodes = lockCodes;

	let keyboardLockSession;
	Module.dxxSyncKeyboardLock = function () {
		const keyboard = navigator.keyboard;
		if (!keyboard || typeof keyboard.lock !== 'function')
			return;
		if (document.fullscreenElement) {
			const session = keyboardLockSession ||= { requested: false };
			if (session.requested)
				return;
			session.requested = true;
			try {
				const result = keyboard.lock(lockCodes.slice());
				if (result && result.catch)
					result.catch(function () { session.requested = false; });
			} catch (e) {
				session.requested = false;
			}
		} else if (keyboardLockSession) {
			keyboardLockSession = undefined;
			try {
				keyboard.unlock();
			} catch (e) {
			}
		}
	};
	document.addEventListener('fullscreenchange', Module.dxxSyncKeyboardLock);
	/* keyboard.lock() needs a user gesture; retry from a later click if the
	 * first attempt was refused before fullscreen was fully established.
	 */
	document.addEventListener('click', Module.dxxSyncKeyboardLock, true);
	Module.dxxSyncKeyboardLock();

	/*
	 * Closing the tab while a game is in progress is almost always an
	 * accident (for example, Ctrl+W while firing and accelerating).  Ask the
	 * browser to confirm while gameplay is active.  The C++ side clears the
	 * flag when the game window closes; Module.dxxAllowUnload (or the page's
	 * window.dxxAllowUnload) lets an embedding page navigate away
	 * deliberately, such as the dev page's reset action.
	 */
	window.addEventListener('beforeunload', function (event) {
		releaseAllGameKeys();
		if (!Module.dxxGameplayActive
			|| Module.dxxAllowUnload || window.dxxAllowUnload)
			return;
		/* The browser freezes this thread while the "Leave site?" modal is
		 * visible, but WebAudio keeps playing (and looping its last buffer).
		 * Suspend every known context before the prompt and schedule a
		 * resume that only runs if the user stays on the page.
		 */
		if (Module.dxxSuspendAudio)
			Module.dxxSuspendAudio();
		setTimeout(function () {
			if (!Module.dxxGameplayActive || Module.dxxAllowUnload || window.dxxAllowUnload)
				return;
			if (Module.dxxResumeAudio)
				Module.dxxResumeAudio();
		}, 0);
		event.preventDefault();
		event.returnValue = '';
		return '';
	});
	Module.dxxSetGameplayActive = function (active) {
		Module.dxxGameplayActive = !!active;
	};
	/* The runtime exit path bypasses the game window teardown. */
	const previousOnExit = Module.onExit;
	Module.onExit = function (code) {
		Module.dxxGameplayActive = false;
		if (typeof previousOnExit === 'function')
			return previousOnExit(code);
	};
})();

/*
 * Audio.  Browsers create AudioContexts suspended until a user gesture.
 * Track every context the runtime creates (SDL2 makes its own) and resume
 * them all on the first click, key press, touch or pointer press, so sound
 * effects are not left muted after page load.  The listeners stay installed
 * until every known context is running, since a context may be created
 * after the first gesture.
 */
(function () {
	if (typeof window === 'undefined')
		return;
	const contexts = [];
	for (const name of ['AudioContext', 'webkitAudioContext']) {
		const Original = window[name];
		if (!Original || Original.dxxWrapped)
			continue;
		const Wrapped = function (...args) {
			const ctx = new Original(...args);
			contexts.push(ctx);
			return ctx;
		};
		Wrapped.prototype = Original.prototype;
		Wrapped.dxxWrapped = true;
		window[name] = Wrapped;
	}
	const events = ['click', 'keydown', 'touchend', 'pointerdown'];
	function knownContexts() {
		/* SDL2 can create its own context without going through the
		 * constructors above, so include it explicitly.  Deduplicate
		 * because it may also have been constructed through the wrapper.
		 */
		const known = new Set(contexts);
		if (Module.SDL2 && Module.SDL2.audioContext)
			known.add(Module.SDL2.audioContext);
		return known;
	}
	function resumeAll() {
		const known = knownContexts();
		let pending = false;
		for (const ctx of known) {
			if (ctx.state === 'running')
				continue;
			pending = true;
			try {
				const p = ctx.resume();
				if (p && p.catch)
					p.catch(function () {});
			} catch (e) {
			}
		}
		Module.dxxAudioResumed = known.size > 0 && !pending;
	}
	/* beforeunload calls this before the browser freezes the page for its
	 * leave-site confirmation.  Resuming is handled by the scheduled
	 * callback in the beforeunload listener plus focus/user-input events.
	 */
	function suspendAll() {
		for (const ctx of knownContexts()) {
			if (ctx.state !== 'running' || typeof ctx.suspend !== 'function')
				continue;
			try {
				const p = ctx.suspend();
				if (p && p.catch)
					p.catch(function () {});
			} catch (e) {
			}
		}
	}
	Module.dxxSuspendAudio = suspendAll;
	for (const type of events)
		window.addEventListener(type, resumeAll, true);
	/* Covers focus restored after the user cancels the leave-site prompt,
	 * plus a tab that was backgrounded while a context was suspended. */
	window.addEventListener('focus', resumeAll);
	if (typeof document !== 'undefined')
		document.addEventListener('visibilitychange', function () {
			if (document.visibilityState !== 'hidden')
				resumeAll();
		});
	Module.dxxResumeAudio = resumeAll;
})();

/*
 * Viewport auto-resolution & fullscreen bridge.
 *
 * By default the canvas fills the available viewport (or container element
 * supplied via Module.dxxViewportElement) and notifies C++ whenever the
 * window resizes or enters/exits fullscreen.  When the user chooses a fixed
 * smaller resolution from the in-game Screen Resolution menu, autoFill is
 * false and the canvas displays at that exact pixel size (capped to the
 * viewport if the window is smaller).
 */
(function () {
	if (typeof window === 'undefined' || typeof document === 'undefined')
		return;
	function getViewportEl() {
		return Module.dxxViewportElement || null;
	}
	function getCanvas() {
		return Module.canvas || document.getElementById('canvas');
	}
	function getViewportWidth() {
		const el = getViewportEl();
		const w = (el && el.clientWidth) ? el.clientWidth : window.innerWidth;
		return Math.max(320, Math.floor(w || 1024));
	}
	function getViewportHeight() {
		const el = getViewportEl();
		const h = (el && el.clientHeight) ? el.clientHeight : window.innerHeight;
		return Math.max(200, Math.floor(h || 768));
	}
	Module.dxxGetViewportWidth = getViewportWidth;
	Module.dxxGetViewportHeight = getViewportHeight;

	Module.dxxApplyCanvasSize = function (w, h, autoFill) {
		const c = getCanvas();
		if (!c)
			return;
		if (c.width !== w)
			c.width = w;
		if (c.height !== h)
			c.height = h;
		/* autoFill: 0 = fixed size, 1 = fill viewport, 2 = largest 4:3 fit,
		 * centered inside the viewport with letterbox/pillarbox bars. */
		const vp = getViewportEl();
		if (vp && vp.style) {
			if (autoFill === 2) {
				vp.style.display = 'flex';
				vp.style.alignItems = 'center';
				vp.style.justifyContent = 'center';
				vp.style.background = '#000';
			} else {
				vp.style.display = '';
				vp.style.alignItems = '';
				vp.style.justifyContent = '';
			}
		}
		c.style.margin = (autoFill === 2) ? 'auto' : '';
		if (autoFill === 1) {
			c.style.width = '100%';
			c.style.height = '100%';
		} else {
			c.style.width = w + 'px';
			c.style.height = h + 'px';
		}
		if (Module.dxxOnResolutionChange)
			Module.dxxOnResolutionChange(w, h, autoFill === 1 || autoFill === 2);
	};

	Module.dxxSetFullscreen = function (enable) {
		try {
			if (enable) {
				const target = Module.dxxFullscreenTarget || getViewportEl() || getCanvas();
				if (target && target.requestFullscreen && !document.fullscreenElement) {
					const p = target.requestFullscreen();
					if (p && p.catch)
						p.catch(function () {});
				}
			} else if (document.fullscreenElement && document.exitFullscreen) {
				const p = document.exitFullscreen();
				if (p && p.catch)
					p.catch(function () {});
			}
		} catch (e) {
		}
	};

	let resizeTimer = 0;
	function notifyViewportResize() {
		resizeTimer = 0;
		if (Module._dxx_web_viewport_resized)
			Module._dxx_web_viewport_resized(getViewportWidth(), getViewportHeight());
	}
	function scheduleViewportResize() {
		if (resizeTimer)
			clearTimeout(resizeTimer);
		resizeTimer = setTimeout(notifyViewportResize, 50);
	}
	window.addEventListener('resize', scheduleViewportResize);
	document.addEventListener('fullscreenchange', function () {
		// Notify promptly after fullscreen layout settles.
		scheduleViewportResize();
		if (Module.dxxOnFullscreenChange)
			Module.dxxOnFullscreenChange(!!document.fullscreenElement);
	});
})();

/*
 * Join a match from the Web Server Browser without typing an address:
 *   Module.dxxWebConnectServer('wss://host/game', 'Callsign', 'Server name')
 * returns true if the request was queued.  The request is always a normal,
 * playable join.  The game starts the join from its main menu (see
 * dxx_web_connect_server in net_transport_web.cpp).  The join screen shows
 * serverName instead of an address.
 */
Module.dxxWebConnectServer = function (wsUrl, callsign, serverName) {
	return !!Module.ccall('dxx_web_connect_server', 'number', ['string', 'string', 'string'], [wsUrl, callsign || '', serverName || '']);
};
