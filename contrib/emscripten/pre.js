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
 * which clears stale mouse state. On unexpected unlock, wait briefly for a
 * matching canvas Escape before requesting a fallback Escape from the game.
 *
 * C++ also releases the lock deliberately when focus moves between windows
 * (for example, Game_wind <-> automap).  Those releases are asynchronous and
 * the target window may already want the lock again by the time the browser
 * reports the change, so remember that the release was programmatic.  Without
 * that, the stale "unlocked" notification would look like an Esc press and
 * open the pause menu every time the automap is toggled.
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
	let lastEscapeKeydown = -Infinity;
	let unlockEscapeTimer;
	let dxxPointerLockObserved = false;
	let dxxPointerLockPendingRelease = false;
	function canvas() {
		return Module.canvas || document.getElementById('canvas');
	}
	function locked() {
		const c = canvas();
		return !!c && document.pointerLockElement === c;
	}
	function cancelUnlockEscape() {
		clearTimeout(unlockEscapeTimer);
		unlockEscapeTimer = undefined;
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
		if (!wanted)
			cancelUnlockEscape();
		if (!wanted && locked())
		{
			/* Mark only an actual release request.  A stale marker would
			 * misclassify a later browser-initiated unlock as programmatic.
			 */
			dxxPointerLockPendingRelease = true;
			if (document.exitPointerLock)
				document.exitPointerLock();
		}
		const c = canvas();
		if (c && c.style && c.style.setProperty)
			c.style.setProperty('cursor', locked() ? 'none' : 'default', 'important');
	};
	const initialCanvas = canvas();
	if (initialCanvas && initialCanvas.style && initialCanvas.style.setProperty)
		initialCanvas.style.setProperty('cursor', locked() ? 'none' : 'default', 'important');
	// SDL queues these events on the canvas. Check lock at dispatch time so
	// an unlocked move cannot become steering if capture beats the next poll.
	document.addEventListener('mousemove', function (e) {
		if (e.target === canvas() && Module.dxxPointerLockWanted && !locked())
			e.stopPropagation();
	}, true);
	document.addEventListener('click', function (e) {
		const c = canvas();
		if (!c || e.target !== c || !Module.dxxPointerLockWanted || locked())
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
				cancelUnlockEscape();
				reportPointerLock(true);
				/* A request can be granted after focus has moved away.
				 * Immediately release it rather than trapping the pointer.
				 */
				if (!Module.dxxPointerLockWanted) {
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
		if (programmatic || !Module.dxxPointerLockWanted
			|| performance.now() - lastEscapeKeydown <= escapeGracePeriodMs)
			return;
		/* The browser can deliver pointerlockchange before the canvas gets
		 * Escape. Give SDL's keydown the same grace period in either order.
		 * Cursor and capture UI updates above still happen immediately.
		 */
		unlockEscapeTimer = setTimeout(function () {
			unlockEscapeTimer = undefined;
			if (Module.dxxPointerLockWanted && !locked() && Module._dxx_web_pointer_lock_fallback_escape)
				Module._dxx_web_pointer_lock_fallback_escape();
		}, escapeGracePeriodMs);
	});
	// Block the context menu so right-click can be a game button.
	document.addEventListener('contextmenu', function (e) {
		if (e.target === canvas())
			e.preventDefault();
	});
	return function () {
		lastEscapeKeydown = performance.now();
		cancelUnlockEscape();
	};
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
	const gameKeysDown = new Set();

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
	function onKey(event) {
		const canvas = getCanvas();
		if (!canvas)
			return;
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
			if (event.key === 'Escape' || event.code === 'Escape')
				dxxRecordEscapeKeydown();
			gameKeysDown.add(keyIdentity(event));
		} else if (event.type === 'keyup') {
			gameKeysDown.delete(keyIdentity(event));
		}
		/* keypress only produces text; it is not a browser shortcut. */
		if (event.type !== 'keypress' && isBrowserHijackedKey(event))
			event.preventDefault();
	}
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
		if (!Module.dxxGameplayActive
			|| Module.dxxAllowUnload || window.dxxAllowUnload)
			return;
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
