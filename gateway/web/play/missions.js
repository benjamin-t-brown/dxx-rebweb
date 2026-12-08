/*
 * On-demand mission downloader.  Installed as Module.dxxDownloadMission (async,
 * used by the EM_ASYNC_JS bridge dxx_web_download_mission on initial join) and
 * Module.dxxPollMission (non-blocking, used mid-game on upid::change_mission).
 *
 * A mission is a manifest plus files served by dxx-gateway:
 *   /api/missions/{slug}/manifest.json  -> {slug, game, sha256, files:[{name,size,sha256,url}]}
 * Every file is SHA-256 verified with crypto.subtle.digest, written below
 * /home/web/.d{1,2}x-rebirth/missions/ and persisted to IDBFS.  PhysicsFS reads
 * that directory live, so the game mounts the mission without a restart.
 */
(function (root) {
	'use strict';

	const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
	// A mission file is the descriptor (named after the slug) or one of its
	// levels: a .hog, or loose .rdl/.rl2/.sdl/.sl2 level files shipped beside
	// the descriptor (D1 MINERVA and TILEMMA work this way).  Engine level
	// names are at most 12 characters and may use the punctuation below; the
	// case of both the name and the extension follows the folder on disk.
	const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_.^~-]{0,31}\.(msn|mn2|hog|rdl|rl2|sdl|sl2)$/i;

	function toHex(buffer) {
		return Array.from(new Uint8Array(buffer), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
	}

	async function readBody(response, size, onBytes) {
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
				onBytes(value.length);
			}
		} else {
			const whole = new Uint8Array(await response.arrayBuffer());
			chunks.push(whole);
			received = whole.length;
			onBytes(received);
		}
		if (size && received !== size)
			throw new Error('size mismatch: got ' + received + ', expected ' + size);
		const out = new Uint8Array(received);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.length;
		}
		return out;
	}

	/*
	 * opts: game ('d1'|'d2'), FS (Emscripten FS), fetch, subtle, base (URL
	 * prefix of the gateway), persist() (Module.dxxPersistFS), onProgress(info).
	 */
	function createMissionManager(opts) {
		const game = opts.game;
		const FS = opts.FS;
		const doFetch = opts.fetch;
		const subtle = opts.subtle;
		const base = opts.base || '';
		const dir = '/home/web/.' + game + 'x-rebirth/missions';
		const progress = opts.onProgress || function () {};
		const states = new Map();

		function exists(path) {
			return FS.analyzePath(path).exists;
		}

		async function download(slug, expectedSha) {
			if (!SLUG_RE.test(slug))
				throw new Error('invalid mission slug');
			progress({phase: 'manifest', slug: slug, received: 0, total: 0});
			const mres = await doFetch(base + '/api/missions/' + slug + '/manifest.json');
			if (!mres.ok)
				throw new Error('manifest HTTP ' + mres.status);
			const manifest = await mres.json();
			if (manifest.slug !== slug || manifest.game !== game)
				throw new Error('manifest is for a different mission or game');
			if (expectedSha && manifest.sha256 !== expectedSha.toLowerCase())
				throw new Error('server mission hash differs from the gateway copy');
			const files = manifest.files || [];
			let total = 0;
			let hasDescriptor = false;
			const seen = new Set();
			for (const f of files) {
				if (!FILE_RE.test(f.name))
					throw new Error('unexpected file ' + f.name);
				const lower = f.name.toLowerCase();
				if (seen.has(lower))
					throw new Error('duplicate file ' + f.name);
				seen.add(lower);
				const stem = lower.replace(/\.[^.]+$/, '');
				const ext = lower.slice(lower.lastIndexOf('.') + 1);
				if (stem === slug && (ext === 'msn' || ext === 'mn2'))
					hasDescriptor = true;
				if (typeof f.url !== 'string' || !f.url.startsWith('/api/missions/' + slug + '/files/'))
					throw new Error('unexpected file URL for ' + f.name);
				total += f.size || 0;
			}
			if (!files.length || !hasDescriptor)
				throw new Error('manifest has no mission descriptor');
			FS.mkdirTree(dir);
			let received = 0;
			const staged = [];
			for (const f of files) {
				const res = await doFetch(base + f.url);
				if (!res.ok)
					throw new Error(f.name + ' HTTP ' + res.status);
				const bytes = await readBody(res, f.size, function (n) {
					received += n;
					progress({phase: 'download', slug: slug, file: f.name, received: received, total: total});
				});
				const digest = toHex(await subtle.digest('SHA-256', bytes));
				if (digest !== String(f.sha256).toLowerCase())
					throw new Error('SHA-256 mismatch for ' + f.name);
				staged.push([f.name, bytes]);
			}
			// Nothing is visible to the game until every file verified.
			for (const [name, bytes] of staged) {
				const tmp = dir + '/.' + name + '.part';
				FS.writeFile(tmp, bytes);
				if (exists(dir + '/' + name))
					FS.unlink(dir + '/' + name);
				FS.rename(tmp, dir + '/' + name);
			}
			if (opts.persist)
				opts.persist();
			progress({phase: 'done', slug: slug, received: total, total: total});
		}

		function start(slug, sha) {
			const state = {status: 0, error: null};
			state.promise = download(slug, sha).then(function () {
				state.status = 1;
			}, function (e) {
				state.status = 2;
				state.error = e;
				progress({phase: 'error', slug: slug, message: String(e && e.message || e)});
			});
			states.set(slug, state);
			return state;
		}

		return {
			dir: dir,
			download: download,
			// Resolves true once the mission is present and verified.
			ensure: async function (slug, sha) {
				const state = states.get(slug) || start(slug, sha);
				await state.promise;
				states.delete(slug);
				return state.status === 1;
			},
			// 0 in progress, 1 done, 2 failed; the result is reported once.
			poll: function (slug, sha) {
				const state = states.get(slug) || start(slug, sha);
				if (state.status === 0)
					return 0;
				states.delete(slug);
				return state.status;
			},
		};
	}

	const api = {createMissionManager: createMissionManager, SLUG_RE: SLUG_RE, toHex: toHex};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxMissions = api;
}(typeof window !== 'undefined' ? window : globalThis));
