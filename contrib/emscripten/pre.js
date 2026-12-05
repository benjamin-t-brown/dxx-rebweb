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

/*
 * Pointer lock.
 *
 * Browsers only grant pointer lock for a user gesture, so the C++ side (see
 * event_change_focus) sets Module.dxxPointerLockWanted while gameplay wants
 * mouse capture, and a click on the canvas turns that into a request.
 * pointerlockchange is reported back through Module._dxx_web_pointer_lock_changed,
 * which clears stale mouse state and, if the lock was lost while still wanted
 * (the browser consumes Esc to leave the lock), opens Descent's game menu.
 * That keeps Esc from both leaving lock and being lost, and the menu path
 * clears the wanted flag, so there is no re-lock fight until the next click.
 *
 * The embedding page can also set:
 *   Module.dxxOnFocusChange(wanted)   the game started or stopped wanting capture
 *   Module.dxxOnPointerLockChange(locked)   the browser lock state changed
 */
Module.dxxPointerLockWanted = false;
(function () {
	if (typeof document === 'undefined')
		return;
	function canvas() {
		return Module.canvas || document.getElementById('canvas');
	}
	function locked() {
		const c = canvas();
		return !!c && document.pointerLockElement === c;
	}
	document.addEventListener('click', function (e) {
		const c = canvas();
		if (!c || e.target !== c || !Module.dxxPointerLockWanted || locked())
			return;
		if (c.requestPointerLock)
			c.requestPointerLock();
	}, true);
	document.addEventListener('pointerlockchange', function () {
		const now = locked();
		if (Module.dxxOnPointerLockChange)
			Module.dxxOnPointerLockChange(now);
		if (Module._dxx_web_pointer_lock_changed)
			Module._dxx_web_pointer_lock_changed(now ? 1 : 0);
	});
	// Block the context menu so right-click can be a game button.
	document.addEventListener('contextmenu', function (e) {
		if (e.target === canvas())
			e.preventDefault();
	});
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
	function resumeAll() {
		const known = contexts.slice();
		if (Module.SDL2 && Module.SDL2.audioContext)
			known.push(Module.SDL2.audioContext);
		let pending = false;
		for (const ctx of known) {
			if (ctx.state === 'running')
				continue;
			pending = true;
			try {
				ctx.resume().catch(function () {});
			} catch (e) {
			}
		}
		Module.dxxAudioResumed = known.length > 0 && !pending;
	}
	for (const type of events)
		window.addEventListener(type, resumeAll, true);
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
		if (autoFill) {
			c.style.width = '100%';
			c.style.height = '100%';
		} else {
			c.style.width = w + 'px';
			c.style.height = h + 'px';
		}
		if (Module.dxxOnResolutionChange)
			Module.dxxOnResolutionChange(w, h, !!autoFill);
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
