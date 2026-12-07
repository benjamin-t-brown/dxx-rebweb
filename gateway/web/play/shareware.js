/*
 * Game data for the browser shell.  The WASM runtime copies /data from an
 * IndexedDB database named "/data" (object store FILE_DATA, keyed by full path)
 * when it starts, so the shell can see what is already cached before it boots
 * the engine.
 *
 * Retail only: the player's own .zip, dropped on the Game Data modal, picked with
 * the file browser or fetched from a pasted URL, is unpacked with zip.js and the
 * required files are written to /data.  Nothing is written unless every required
 * file is present and is retail: not a shareware demo file by its exact length,
 * not empty, and laid out the way the engine reads its format (the header, the
 * table of contents and the offsets; see formatProblem).  The shareware demo is
 * never offered: its files are recognised so that they are replaced, but nothing
 * downloads or installs them.  The engine never downloads game data itself
 * (shell.js passes Module.dxxDataFiles = []).
 */
(function (root) {
	'use strict';

	const MIB = 1048576;
	// The most .zip bytes one install takes in.  The unpacked files are capped separately (zip.js).
	const MAX_ARCHIVE_BYTES = 1024 * MIB;

	// The shareware demo's files, with their exact byte lengths.  A file of one of these lengths is demo data
	// whatever its name, so a demo file cannot pass as retail by being renamed.
	const DEMO_FILES = {
		'descent.hog': 2339773, 'descent.pig': 5092871,
		'd2demo.hog': 2292566, 'd2demo.ham': 1961015, 'd2demo.pig': 2800295,
	};
	// Every demo length the engine recognises (common/main/mission.h, common/main/piggy.h), with the browser's own
	// demo files above.  The Mac demo and shareware HOGs and the other PIG sizes are demo data too.
	const DEMO_SIZES = new Set(Object.values(DEMO_FILES).concat([
		2365676, 3370339,                    // descent.hog: PC shareware v1.0-1.2, Mac shareware
		2529454, 2509799, 2714487,           // descent.pig: PC shareware v1.0-1.2, PC shareware v1.4, Mac shareware
		4292746,                             // d2demo.hog: Mac demo
	]));

	// The demo's file names per game.  Their presence marks a cache as stale demo data.
	const NAMES = {
		d1: ['descent.hog', 'descent.pig'],
		d2: ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'],
	};

	// Retail files needed in /data.  anyOf groups need at least one of their names.  magic is the header each
	// required file starts with (HOG 'DHF', HAM 'HAM!', PIG 'PPIG', sound 'DSND').  Descent 1's PIG has no header
	// (LAYOUT.D1PIG reads its bitmap table instead).  Movies (*.mvl) are optional for Descent 2 only.
	const RETAIL = {
		d1: {required: ['descent.hog', 'descent.pig'], anyOf: [], optional: [], magic: {'descent.hog': 'DHF'}},
		d2: {
			required: ['descent2.hog', 'descent2.ham', 'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig'],
			anyOf: [['descent2.s22', 'descent2.s11']],
			optional: ['d2x.hog'],
			magic: {
				'descent2.hog': 'DHF', 'descent2.ham': 'HAM!',
				'groupa.pig': 'PPIG', 'water.pig': 'PPIG', 'fire.pig': 'PPIG', 'ice.pig': 'PPIG', 'alien1.pig': 'PPIG', 'alien2.pig': 'PPIG',
				'descent2.s22': 'DSND', 'descent2.s11': 'DSND',
			},
		},
	};
	const GAME_LABEL = {d1: 'Descent 1', d2: 'Descent 2'};

	// Shareware and retail descent.hog differ in size: the shareware one is 2.34 MB, the retail one is over
	// 4 MB.  Retail descent.pig is over 3.5 MB.  Both must pass for a Descent 1 install to count as retail.
	const D1_RETAIL_MIN = {'descent.hog': 4 * MIB, 'descent.pig': 3.5 * MIB};

	// The layout the engine reads (similar/main/piggy.cpp).  A HOG is 'DHF', then entries of a 13-byte name and a
	// 4-byte length, each entry's data following its header; the entries end exactly at the end of the file.  A HAM
	// is 'HAM!' and a version, which is 3 for retail (the demo's is 2).  A PIG is 'PPIG', version 2, a bitmap count
	// and one 18-byte header per bitmap, whose offsets lie within the file.  A sound file is 'DSND', version 1, a
	// sound count and one 20-byte header per sound.
	const PIG_VERSION = 2;
	const PIG_BITMAP_HEADER = 18;
	const HAM_RETAIL_VERSION = 3;
	const SND_VERSION = 1;
	const SND_HEADER = 20;
	const SND_MAX_COUNT = 254;
	// Descent 1's PIG: a bitmap count, then one 17-byte header per bitmap (similar/main/piggy.cpp).
	const D1_PIG_BITMAP_HEADER = 17;
	const D1_MAX_BITMAPS = 1800;
	// The Descent 2 table limits the HAM walk checks against (common/main/bm.h, sounds.h, effects.h, fwd-wall.h,
	// fwd-robot.h).  The record sizes are the engine's serialized sizes (bm.cpp, effects.cpp, wall.cpp, vclip.h).
	const D2_HAM_LIMITS = {textures: 1200, sounds: 254, effects: 110, wallAnims: 60, robots: 85};
	const D2_HAM_TMAP_INFO = 20;
	const D2_HAM_VCLIP = 82;
	const D2_HAM_ECLIP = 130;
	const D2_HAM_WCLIP = 126;

	function retailNames(game) {
		const r = RETAIL[game];
		return r.required.concat([].concat(...r.anyOf), r.optional);
	}

	// Every file name the game's installs use, retail and demo.  Their byte lengths and layouts are read from the cache.
	function probeNames(game) {
		const names = NAMES[game].concat(RETAIL[game].required, [].concat(...RETAIL[game].anyOf));
		return names.filter(function (n, i) { return names.indexOf(n) === i; });
	}

	function mb(n) {
		if (n < 1024)
			return n + ' bytes';
		if (n < MIB)
			return Math.round(n / 1024) + ' KB';
		return (n / MIB).toFixed(1).replace(/\.0$/, '') + ' MB';
	}

	// The bytes of a stored file's contents (a Uint8Array or an ArrayBuffer), or null when they are neither.
	function asBytes(contents) {
		if (ArrayBuffer.isView(contents))
			return new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength);
		if (Object.prototype.toString.call(contents) === '[object ArrayBuffer]')
			return new Uint8Array(contents);
		return null;
	}

	// The layout checks, each given the file's bytes as a DataView.  Each returns why the file is not usable, or null.
	const LAYOUT = {
		DHF: function (dv) {
			let off = 3;
			let count = 0;
			while (off < dv.byteLength) {
				if (off + 17 > dv.byteLength)
					return 'is cut short';
				off += 17 + dv.getUint32(off + 13, true);
				count++;
				if (off > dv.byteLength)
					return 'is cut short';
			}
			return count > 0 ? null : 'has no files';
		},
		// The sections before the robot table, in the engine's order (bm_read_all): textures and their tmap info,
		// sounds, vclips, effects, wall anims, then the robot types' count, which must be a real count.  The walk
		// stops there: the tables after it (robots, joints, weapons, polygon models) are not checked.
		'HAM!': function (dv) {
			if (dv.byteLength < 8)
				return 'is cut short';
			if (dv.getInt32(4, true) < HAM_RETAIL_VERSION)
				return 'is the shareware demo (not retail)';
			const bad = 'does not match the layout the engine reads';
			let off = 8;
			// Reads a count in 0..max, or null when it is out of range or the file ends before it.
			const count = function (max) {
				if (off + 4 > dv.byteLength)
					return null;
				const n = dv.getInt32(off, true);
				off += 4;
				return n >= 0 && n <= max ? n : null;
			};
			// Steps past n records of size bytes; false when n is missing or the records run past the end.
			const skip = function (n, size) {
				if (n === null || off + n * size > dv.byteLength)
					return false;
				off += n * size;
				return true;
			};
			const textures = count(D2_HAM_LIMITS.textures);
			if (!skip(textures, 2) || !skip(textures, D2_HAM_TMAP_INFO))
				return bad;
			if (!skip(count(D2_HAM_LIMITS.sounds), 2))
				return bad;
			if (!skip(count(Infinity), D2_HAM_VCLIP))
				return bad;
			if (!skip(count(D2_HAM_LIMITS.effects), D2_HAM_ECLIP))
				return bad;
			if (!skip(count(D2_HAM_LIMITS.wallAnims), D2_HAM_WCLIP))
				return bad;
			return count(D2_HAM_LIMITS.robots) > 0 ? null : bad;
		},
		PPIG: function (dv) {
			if (dv.byteLength < 12)
				return 'is cut short';
			if (dv.getInt32(4, true) !== PIG_VERSION)
				return 'is not a valid Descent 2 file';
			const count = dv.getUint32(8, true);
			if (count === 0)
				return 'has no bitmaps';
			const dataStart = 12 + count * PIG_BITMAP_HEADER;
			if (dataStart > dv.byteLength)
				return 'is cut short';
			for (let i = 0; i < count; i++) {
				const at = dataStart + dv.getInt32(12 + i * PIG_BITMAP_HEADER + 14, true);
				if (at < 0 || at > dv.byteLength)
					return 'is cut short';
			}
			return null;
		},
		DSND: function (dv) {
			if (dv.byteLength < 12)
				return 'is cut short';
			if (dv.getInt32(4, true) !== SND_VERSION)
				return 'is not a valid Descent 2 file';
			const count = dv.getUint32(8, true);
			if (count === 0 || count > SND_MAX_COUNT)
				return 'has no sounds';
			return 12 + count * SND_HEADER > dv.byteLength ? 'is cut short' : null;
		},
		// Descent 1's PIG has no magic.  The v1.0 style file (and the shareware demo) starts with the bitmap count.  The
		// v1.4/1.5 retail file starts with the offset of that table instead (piggy.cpp: Pigdata_start), which is far
		// above any bitmap count: at that offset come the bitmap count, the sound count, the bitmap headers and the sound
		// headers.  A bitmap's offset counts from the end of the headers and must lie within the file.
		D1PIG: function (dv) {
			if (dv.byteLength < 4)
				return 'is cut short';
			const first = dv.getInt32(0, true);
			const start = first >= D1_MAX_BITMAPS ? first : 0;
			if (start && start + 8 > dv.byteLength)
				return 'is cut short';
			const count = dv.getInt32(start, true);
			if (count <= 0)
				return 'has no bitmaps';
			if (count >= D1_MAX_BITMAPS)
				return 'has an impossible bitmap count';
			let headers = start + 4;
			let dataStart = headers + count * D1_PIG_BITMAP_HEADER;
			if (start) {
				const sounds = dv.getInt32(start + 4, true);
				if (sounds < 0 || sounds > SND_MAX_COUNT)
					return 'has an impossible sound count';
				headers = start + 8;
				dataStart = headers + count * D1_PIG_BITMAP_HEADER + sounds * SND_HEADER;
			}
			if (dataStart > dv.byteLength)
				return 'is cut short';
			for (let i = 0; i < count; i++) {
				const at = dataStart + dv.getInt32(headers + i * D1_PIG_BITMAP_HEADER + 13, true);
				if (at < 0 || at > dv.byteLength)
					return 'is cut short';
			}
			return null;
		},
	};

	// Why the bytes of a retail file are not its format, or null when they are.  Descent 1's PIG has no magic, so it is
	// checked by its bitmap table alone.
	function formatProblem(game, name, bytes) {
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const want = RETAIL[game].magic[name];
		if (!want)
			return game === 'd1' && name === 'descent.pig' ? LAYOUT.D1PIG(dv) : null;
		if (bytes.length < want.length || String.fromCharCode.apply(null, Array.from(bytes.subarray(0, want.length))) !== want)
			return 'is not a valid ' + GAME_LABEL[game] + ' file';
		return LAYOUT[want](dv);
	}

	// Why a file is not retail data for its game, or null when it is.  size is its byte length; bytes are its contents,
	// or undefined when they are not read yet (the size rules still apply).
	function fileProblem(game, name, size, bytes) {
		if (!(size > 0))
			return 'is empty';
		if (DEMO_SIZES.has(size))
			return 'is the shareware demo (not retail)';
		if (retailNames(game).indexOf(name) < 0)
			return 'is not a ' + GAME_LABEL[game] + ' retail file';
		if (game === 'd1' && D1_RETAIL_MIN[name] && size <= D1_RETAIL_MIN[name])
			return 'is ' + mb(size) + ' (retail needs over ' + mb(D1_RETAIL_MIN[name]) + ')';
		return bytes === undefined ? null : formatProblem(game, name, bytes);
	}

	// Resolves to Map(lower-case path under /data -> {size, problem}) for the game's file names, where problem is why
	// the file is not usable (null when it is).  Other records map to null, nested paths included, so Clear All can see
	// them.  Resolves to an empty Map on any failure.
	function cachedFiles(indexedDBImpl, game) {
		const probe = probeNames(game);
		return new Promise(function (resolve) {
			if (!indexedDBImpl)
				return resolve(new Map());
			let request;
			try {
				request = indexedDBImpl.open('/data');
			} catch (e) {
				return resolve(new Map());
			}
			request.onupgradeneeded = function () {
				// The database did not exist; do not create an empty one.
				request.transaction.abort();
			};
			request.onerror = function () { resolve(new Map()); };
			request.onsuccess = function () {
				const db = request.result;
				const out = new Map();
				const finish = function () {
					try { db.close(); } catch (e) { /* already closed */ }
					resolve(out);
				};
				try {
					if (!db.objectStoreNames.contains('FILE_DATA')) {
						return finish();
					}
					const tx = db.transaction('FILE_DATA', 'readonly');
					const store = tx.objectStore('FILE_DATA');
					const keysRequest = store.getAllKeys();
					keysRequest.onsuccess = function () {
						for (const k of keysRequest.result) {
							const key = String(k);
							if (key.indexOf('/data/') !== 0 || key.length === 6)
								continue;
							const rel = key.slice(6).toLowerCase();
							out.set(rel, null);
							if (probe.indexOf(rel) >= 0) {
								const got = store.get(key);
								got.onsuccess = function () {
									const bytes = asBytes(got.result && got.result.contents);
									const size = bytes ? bytes.length : 0;
									out.set(rel, {size: size, problem: fileProblem(game, rel, size, bytes || undefined)});
								};
							}
						}
					};
					tx.oncomplete = finish;
					tx.onerror = tx.onabort = function () { out.clear(); finish(); };
				} catch (e) {
					out.clear();
					finish();
				}
			};
		});
	}

	// Whether a cache entry for one of the game's files is usable retail data.
	function usable(cached, name) {
		const entry = cached.get(name);
		return !!entry && entry.problem === null;
	}

	/*
	 * 'retail', 'shareware' or 'missing' for the game, from the cached names, sizes and layouts.  'shareware' means
	 * demo or otherwise unusable files sit under a game file name, so the player must load retail data, even when a
	 * complete retail set is also cached.  'missing' means no usable retail set and no such files.
	 */
	function edition(game, cached) {
		const r = RETAIL[game];
		// An empty file is not stale data: it is simply not installed.
		const stale = probeNames(game).some(function (n) {
			const entry = cached.get(n);
			return !!entry && entry.size > 0 && entry.problem !== null;
		});
		if (stale)
			return 'shareware';
		const ok = function (n) { return usable(cached, n); };
		if (r.required.every(ok) && r.anyOf.every(function (g) { return g.some(ok); }))
			return 'retail';
		return 'missing';
	}

	// The engine reads descent2.s22 unless -sound11k is given, so a D2 install whose only usable sound file is
	// descent2.s11 must boot with that flag.  Returns the extra engine arguments for the cached data.
	function engineArgs(game, cached) {
		if (game === 'd2' && !usable(cached, 'descent2.s22') && usable(cached, 'descent2.s11'))
			return ['-sound11k'];
		return [];
	}

	// Human-readable list of every retail file the game needs, e.g. "descent2.hog, ..., descent2.s22 or descent2.s11".
	function retailRequirementText(game) {
		const r = RETAIL[game];
		return r.required.concat(r.anyOf.map(function (g) { return g.join(' or '); })).join(', ');
	}

	// Retail names that a zip listing (a Set of lower-case basenames) lacks, as display strings.
	function missingRetail(game, names) {
		const r = RETAIL[game];
		const out = r.required.filter(function (n) { return !names.has(n); });
		for (const g of r.anyOf) {
			if (!g.some(function (n) { return names.has(n); }))
				out.push(g.join(' or '));
		}
		return out;
	}

	// What is wrong with the required files: a Map of lower-case name -> {size, bytes}, where bytes is undefined before
	// the file is unpacked (then only the sizes are checked).  Each problem reads "name reason".
	function retailProblems(game, files) {
		const r = RETAIL[game];
		const out = [];
		for (const n of r.required.concat([].concat(...r.anyOf))) {
			const f = files.get(n);
			if (!f)
				continue;
			const problem = fileProblem(game, n, f.size, f.bytes);
			if (problem)
				out.push(n + ' ' + problem);
		}
		return out;
	}

	// Retail names are wanted whatever the archive's folders are called.  Movies are Descent 2's: a Descent 1 install
	// never extracts one, so it cannot replace a Descent 2 movie (ownsRecord agrees).
	function retailWanted(game, name) {
		const r = RETAIL[game];
		return r.required.indexOf(name) >= 0 || r.optional.indexOf(name) >= 0 ||
			r.anyOf.some(function (g) { return g.indexOf(name) >= 0; }) || (game === 'd2' && /\.mvl$/.test(name));
	}

	function archiveTooBig(limit) {
		return new Error('This .zip is larger than the ' + mb(limit) + ' limit for one install.');
	}

	function joinChunks(chunks, length) {
		const out = new Uint8Array(length);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.length;
		}
		return out;
	}

	// Reads a fetch Response body to a Uint8Array, calling onChunk(received, total) as it arrives.  The limit is
	// checked against the bytes the page receives (decoded bytes), and a body is cancelled as soon as it passes it.
	// Content-Length describes the encoded body, and a cross-origin response does not expose Content-Encoding, so
	// it is only a progress hint and an early refusal.  An exact length check and a fixed buffer are used only when
	// Content-Encoding is visibly 'identity'.
	async function readBody(response, onChunk, limit) {
		const header = function (name) { return response.headers && response.headers.get ? response.headers.get(name) : null; };
		const declared = Number(header('content-length')) || 0;
		if (declared > limit)
			throw archiveTooBig(limit);
		if (!(response.body && response.body.getReader)) {
			const whole = new Uint8Array(await response.arrayBuffer());
			if (whole.length > limit)
				throw archiveTooBig(limit);
			onChunk(whole.length, whole.length);
			return whole;
		}
		const encoding = header('content-encoding');
		const exact = declared > 0 && encoding !== null && String(encoding).trim().toLowerCase() === 'identity';
		const out = exact ? new Uint8Array(declared) : null;
		const reader = response.body.getReader();
		const chunks = [];
		let received = 0;
		for (;;) {
			const {done, value} = await reader.read();
			if (done)
				break;
			if (received + value.length > limit || (out && received + value.length > out.length)) {
				await reader.cancel();
				throw out ? new Error('The download is longer than its Content-Length (' + declared + ' bytes).') : archiveTooBig(limit);
			}
			if (out)
				out.set(value, received);
			else
				chunks.push(value);
			received += value.length;
			onChunk(received, declared);
		}
		if (out) {
			if (received !== out.length)
				throw new Error('The download ended after ' + received + ' of ' + out.length + ' bytes.');
			return out;
		}
		return joinChunks(chunks, received);
	}

	// Write [{path, bytes}] into the IndexedDB backing store of /data (database "/data" version 21, object store
	// FILE_DATA keyed by path), in one transaction.  removeMatch(key), when given, selects other records to delete in
	// the same transaction; the paths being written are never deleted.
	function storeFiles(indexedDBImpl, entries, removeMatch) {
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
				const written = new Set(entries.map(function (e) { return e.path; }));
				if (removeMatch) {
					const keys = store.getAllKeys();
					keys.onsuccess = function () {
						for (const k of keys.result) {
							if (!written.has(String(k)) && removeMatch(String(k)))
								store.delete(k);
						}
					};
				}
				for (const e of entries)
					store.put({timestamp: new Date(), mode: 0o100644, contents: e.bytes}, e.path);
				tx.oncomplete = function () { db.close(); resolve(); };
				tx.onerror = tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB write failed')); };
			};
		});
	}

	// Deletes the /data records whose key (e.g. '/data/descent.hog') satisfies match(key).  Resolves to how many were
	// removed.  A browser without the database resolves to 0 and creates nothing.
	function removeFiles(indexedDBImpl, match) {
		return new Promise(function (resolve, reject) {
			if (!indexedDBImpl)
				return resolve(0);
			let request;
			try {
				request = indexedDBImpl.open('/data');
			} catch (e) {
				return resolve(0);
			}
			request.onupgradeneeded = function () {
				// The database did not exist; do not create an empty one.
				request.transaction.abort();
			};
			request.onerror = function () { resolve(0); };
			request.onsuccess = function () {
				const db = request.result;
				if (!db.objectStoreNames.contains('FILE_DATA')) {
					db.close();
					return resolve(0);
				}
				const tx = db.transaction('FILE_DATA', 'readwrite');
				const store = tx.objectStore('FILE_DATA');
				let removed = 0;
				const keys = store.getAllKeys();
				keys.onsuccess = function () {
					for (const k of keys.result) {
						if (match(String(k))) {
							store.delete(k);
							removed++;
						}
					}
				};
				tx.oncomplete = function () { db.close(); resolve(removed); };
				tx.onerror = tx.onabort = function () { db.close(); reject(tx.error || new Error('IndexedDB delete failed')); };
			};
		});
	}

	// Whether a /data record is directly under /data with a name in names (a Set of lower-case file names).
	function directRecord(key, names) {
		if (key.indexOf('/data/') !== 0)
			return false;
		const rel = key.slice('/data/'.length).toLowerCase();
		return rel.indexOf('/') < 0 && names.has(rel);
	}

	// Every file name the game's installs write, retail and demo, directly under /data.
	function gameFileNames(game) {
		return NAMES[game].concat(retailNames(game));
	}

	// Whether a /data record belongs to one game: its own files directly under /data, and for Descent 2 its movies
	// (*.mvl) at any depth.  Descent 1 has no movies in the browser, so clearing it leaves the movies alone.
	function ownsRecord(game, key) {
		if (key.indexOf('/data/') !== 0)
			return false;
		const rel = key.slice('/data/'.length).toLowerCase();
		if (game === 'd2' && /\.mvl$/.test(rel))
			return true;
		return rel.indexOf('/') < 0 && gameFileNames(game).indexOf(rel) >= 0;
	}

	// Removes one game's cached /data records.  Resolves to the count removed.
	function clearGameData(indexedDBImpl, game) {
		return removeFiles(indexedDBImpl, function (key) { return ownsRecord(game, key); });
	}

	// Removes every record under /data: both games, their movies and any nested paths.  Records outside /data (the
	// pilots and settings live in another database) are never touched.  Resolves to the count removed.
	function clearAllGameData(indexedDBImpl) {
		return removeFiles(indexedDBImpl, function (key) { return key.indexOf('/data/') === 0; });
	}

	function zipLib() {
		if (root.DxxZip)
			return root.DxxZip;
		if (typeof require === 'function')
			return require('./zip.js');
		throw new Error('zip.js is not loaded');
	}

	/*
	 * Installs retail game data from the bytes of a .zip.  Nothing is written
	 * unless every required file for the game is in the archive, is retail by
	 * size and layout, and has no problem; the error lists what is wrong.  Sizes
	 * are checked from the archive listing before anything is unpacked, and the
	 * layouts once the files are unpacked.  The write replaces the names it
	 * brings, deletes the shareware d2demo.* files when installing D2 retail, and
	 * drops the sound file it replaces (an install with only descent2.s11 removes
	 * an older descent2.s22, and the reverse), all in one transaction.
	 * progress({phase, ...}) reports 'extract' (index, count, name) and 'write'.
	 * Resolves to the installed file names.
	 */
	async function installFromZipBytes(indexedDBImpl, game, zipBytes, progress) {
		const Zip = zipLib();
		const report = progress || function () {};
		const label = GAME_LABEL[game];
		const bytes = zipBytes instanceof Uint8Array ? zipBytes : new Uint8Array(zipBytes);
		if (bytes.length > MAX_ARCHIVE_BYTES)
			throw archiveTooBig(MAX_ARCHIVE_BYTES);
		const listing = Zip.listEntries(bytes);
		// Declared size of each file's first entry by lower-case name: the entry extractFiles picks.
		const declared = new Map();
		for (const e of listing) {
			if (!e.isDirectory && !declared.has(e.basename))
				declared.set(e.basename, {size: e.size});
		}
		const missing = missingRetail(game, new Set(declared.keys()));
		if (missing.length)
			throw new Error('This .zip is missing ' + label + ' retail files: ' + missing.join(', ') + '.');
		const problems = retailProblems(game, declared);
		if (problems.length)
			throw new Error('This .zip is not ' + label + ' retail data: ' + problems.join('; ') + '.');
		const files = await Zip.extractFiles(bytes, function (name) { return retailWanted(game, name); }, {
			onProgress: function (p) { report({phase: 'extract', index: p.index, count: p.count, name: p.name}); },
		});
		// The unpacked bytes are checked for their layout before anything is written.
		const unpacked = new Map(files.map(function (f) { return [f.basename, {size: f.bytes.length, bytes: f.bytes}]; }));
		const formats = retailProblems(game, unpacked);
		if (formats.length)
			throw new Error('This .zip is not ' + label + ' retail data: ' + formats.join('; ') + '.');
		const names = files.map(function (f) { return f.basename; });
		// Every record this install replaces, by lower-case name.  Those are the names it brings, the demo files for D2,
		// and a sound file it supersedes.
		const replaced = new Set(names);
		if (game === 'd2') {
			NAMES.d2.forEach(function (n) { replaced.add(n); });
			const sounds = RETAIL.d2.anyOf[0];
			const have = sounds.filter(function (n) { return names.indexOf(n) >= 0; });
			if (have.length === 1)
				sounds.forEach(function (n) { if (have.indexOf(n) < 0) replaced.add(n); });
		}
		report({phase: 'write', index: files.length, count: files.length, name: ''});
		await storeFiles(indexedDBImpl, files.map(function (f) { return {path: '/data/' + f.basename, bytes: f.bytes}; }),
			function (key) { return directRecord(key, replaced); });
		return names;
	}

	/*
	 * Installs a retail .zip the player picked or dropped.  Its size is checked
	 * before it is read into memory.
	 */
	async function installFromZipFile(indexedDBImpl, game, file, progress) {
		if (typeof file.size === 'number' && file.size > MAX_ARCHIVE_BYTES)
			throw archiveTooBig(MAX_ARCHIVE_BYTES);
		return installFromZipBytes(indexedDBImpl, game, await file.arrayBuffer(), progress);
	}

	/*
	 * Downloads a retail .zip from a http(s) URL and installs it like
	 * installFromZipBytes.  deps: {fetch, indexedDB}.  progress reports 'download'
	 * (received, total) before the 'extract' and 'write' phases.  deps.maxArchiveBytes
	 * lowers the archive limit (the tests use it).
	 */
	async function installFromZipUrl(deps, game, url, progress) {
		const target = String(url || '').trim();
		if (!/^https?:\/\/\S+$/i.test(target))
			throw new Error('Paste a link that starts with http:// or https://.');
		const report = progress || function () {};
		let response;
		try {
			response = await deps.fetch(target);
		} catch (e) {
			throw new Error('Could not download ' + target + '. Check the link and your connection; the server must also allow cross-origin (CORS) requests from this page.');
		}
		if (!response.ok)
			throw new Error('HTTP ' + response.status + ' fetching ' + target + '.');
		const bytes = await readBody(response, function (received, total) {
			report({phase: 'download', received: received, total: total});
		}, deps.maxArchiveBytes || MAX_ARCHIVE_BYTES);
		return installFromZipBytes(deps.indexedDB, game, bytes, progress);
	}

	const api = {NAMES: NAMES, RETAIL: RETAIL, DEMO_FILES: DEMO_FILES, DEMO_SIZES: DEMO_SIZES, MAX_ARCHIVE_BYTES: MAX_ARCHIVE_BYTES,
		cachedFiles: cachedFiles, edition: edition, fileProblem: fileProblem, formatProblem: formatProblem,
		engineArgs: engineArgs, retailRequirementText: retailRequirementText, missingRetail: missingRetail,
		retailProblems: retailProblems, retailWanted: retailWanted, storeFiles: storeFiles,
		clearGameData: clearGameData, clearAllGameData: clearAllGameData,
		installFromZipBytes: installFromZipBytes, installFromZipFile: installFromZipFile, installFromZipUrl: installFromZipUrl};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxShareware = api;
}(typeof window !== 'undefined' ? window : globalThis));
