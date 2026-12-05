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
 *   /home/web   HOME; holds .d1x-rebirth/ and .d2x-rebirth/ (pilots, config,
 *               downloaded missions/)
 *
 * Both are IDBFS mounts.  IDBFS keeps its working copy in memory, so the
 * stored contents must be loaded (FS.syncfs(true)) before main() runs, which
 * is done by holding a run dependency, and written back (FS.syncfs(false))
 * after changes.  C++ asks for the latter through Module.dxxPersistFS.
 */

Module.dxxPersistentDirs = Module.dxxPersistentDirs || ['/data', '/home/web'];

/*
 * Optional list of {url, path} entries set by the embedding page.  Each entry
 * whose path is not already present in the (just loaded) filesystem is
 * downloaded and stored, then persisted.  This is how the free shareware data
 * reaches /data on the first visit; later visits find it in IndexedDB.
 */
async function dxxFetchMissingData() {
	const files = Module.dxxDataFiles || [];
	let fetched = false;
	for (const f of files) {
		if (FS.analyzePath(f.path).exists)
			continue;
		if (Module.setStatus)
			Module.setStatus('Downloading ' + f.url);
		const response = await fetch(f.url);
		if (!response.ok)
			throw new Error('HTTP ' + response.status + ' fetching ' + f.url);
		FS.writeFile(f.path, new Uint8Array(await response.arrayBuffer()));
		fetched = true;
	}
	if (fetched && Module.dxxPersistFS)
		Module.dxxPersistFS();
}

Module.preRun = Module.preRun || [];
if (typeof Module.preRun === 'function')
	Module.preRun = [Module.preRun];

Module.preRun.push(function () {
	const dirs = Module.dxxPersistentDirs;
	const dependency = 'dxx-idbfs-load';
	// IDBFS needs IndexedDB; Node and some privacy modes lack it.  Fall back
	// to plain in-memory directories, which still lets the game run.
	const have_idbfs = (typeof IDBFS !== 'undefined') && (typeof indexedDB !== 'undefined');
	for (const d of dirs) {
		FS.mkdirTree(d);
		if (have_idbfs)
			FS.mount(IDBFS, {}, d);
	}
	Module.dxxIDBFSEnabled = have_idbfs;
	addRunDependency(dependency);
	const finish = function () {
		Module.dxxIDBFSLoaded = true;
		dxxFetchMissingData().catch(function (e) {
			console.error('Loading game data failed:', e);
		}).then(function () {
			removeRunDependency(dependency);
		});
	};
	if (!have_idbfs) {
		finish();
		return;
	}
	FS.syncfs(true, function (err) {
		if (err)
			console.error('IDBFS load failed:', err);
		finish();
	});
});

/*
 * Write /data and /home/web to IndexedDB.  Calls are coalesced: the first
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
		FS.syncfs(false, function (err) {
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
