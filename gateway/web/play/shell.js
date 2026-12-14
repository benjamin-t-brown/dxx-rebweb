/*
 * Browser shell for the D1X / D2X Emscripten builds served by dxx-gateway:
 * multiplayer-first server browser, game selector, retail game data loader, a
 * separate Singleplayer launcher, out-of-game Settings & Controls with pilot
 * data export/import, on-demand mission downloads, map vote overlay and server
 * notices.  The engine is booted
 * only from a user click so fullscreen, keyboard lock and audio requests are
 * made inside the gesture.
 */
(function () {
	'use strict';

	const $ = function (id) { return document.getElementById(id); };
	const query = new URLSearchParams(location.search);
	const store = (function () {
		try {
			localStorage.getItem('x');
			return localStorage;
		} catch (e) {
			return {getItem: function () { return null; }, setItem: function () {}};
		}
	}());
	// The room host token survives the post-game page reload; session storage
	// is scoped to this tab and cleared when it closes.
	const sessionStore = (function () {
		try {
			sessionStorage.getItem('x');
			return sessionStorage;
		} catch (e) {
			const data = {};
			return {getItem: function (k) { return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
				setItem: function (k, v) { data[k] = String(v); }, removeItem: function (k) { delete data[k]; }};
		}
	}());
	function hostTokenKey(id) { return 'dxx.hostToken.' + id; }
	function roomPasswordKey(id) { return 'dxx.roomPassword.' + id; }
	// The lobby or room this tab was last in, so a reload can lead back to it.
	const LAST_ROOM_KEY = 'dxx.lastRoom';

	function rememberRoom(id) {
		try { sessionStore.setItem(LAST_ROOM_KEY, id); } catch (e) { /* session storage is unavailable */ }
	}

	function forgetRoom() {
		try { sessionStore.removeItem(LAST_ROOM_KEY); } catch (e) { /* session storage is unavailable */ }
	}

	function roomPassword(id) {
		try { return sessionStorage.getItem(roomPasswordKey(id)); } catch (e) { return null; }
	}

	function saveRoomPassword(id, password) {
		try {
			if (password)
				sessionStorage.setItem(roomPasswordKey(id), password);
			else
				sessionStorage.removeItem(roomPasswordKey(id));
		} catch (e) { /* session storage is unavailable */ }
	}

	let game = query.get('game') === 'd2' || (!query.get('game') && store.getItem('dxx.game') === 'd2') ? 'd2' : 'd1';
	let webConfig = {shareware: {}};
	// 'retail', 'shareware' (demo or stale files: retail data is still needed) or 'missing' for the selected
	// game; null while it is being checked.
	let cachedEdition = null;
	// True once the selected game's retail data is cached; Start, Join and Create Game need it.
	let dataReady = false;
	// Whether the selected game's cache read has been applied.  Start, Join and Create Game queue in
	// dataWaiters until it has, so a click is never judged on data that is still being checked.
	let dataSettled = false;
	let dataWaiters = [];
	// The cached /data files for the selected game (see DxxShareware.cachedFiles): name -> {size, problem}, where
	// problem says why the file is not usable retail data (null when it is).
	let cachedSizes = new Map();
	// Every install and clear, in any tab, moves this localStorage key on.  A tab that last read the cache at an
	// older value re-reads it before it launches, since another tab may have cleared the shared data.
	const DATA_EPOCH_KEY = 'dxx.dataEpoch';
	let appliedEpoch = null;
	let servers = [];
	let booted = false;
	let installing = false;
	// The lobby window this page shows, if any.  While it is open, its socket is the only game connection, and the
	// engine has not booted.  The host's Start (or the server's starting event) leaves the lobby and boots.
	let lobbyView = null;
	let settings = DxxSettings.load(store);
	let importing = false;
	// Bumped by every explicit edit or import.  A native-file seed that
	// finishes later must not overwrite a value the player changed in the
	// meantime.
	let settingsRevision = 0;
	// Pilot-owned settings live under a per-game/per-callsign key.  The old
	// single `dxx.settings` object remains the migration/default fallback for
	// a profile that has never been saved, so switching pilots cannot leak an
	// import made into another one.
	function settingsProfileKey(g, cs) {
		return 'dxx.settings:' + g + ':' + DxxSettings.pilotFileBase(cs || '');
	}

	function loadProfileSettings(g, cs) {
		const raw = store.getItem(settingsProfileKey(g, cs));
		if (raw !== null) {
			try {
				return DxxSettings.sanitize(JSON.parse(raw), g);
			} catch (e) { /* fall through to the shared defaults */ }
		}
		return DxxSettings.load(store, g);
	}

	// Profiles whose native-value read is still running (or failed) stay in
	// this map.  Switching games or callsigns and coming back reuses the same
	// pending edits and read instead of saving defaults over them.
	const pendingProfiles = new Map();
	let currentProfile = null;

	function cloneSettings(value) {
		return JSON.parse(JSON.stringify(value));
	}

	function writeProfileState(state) {
		state.deferred = false;
		store.setItem(state.key, JSON.stringify(state.settings));
	}

	function profileSeedError(cause) {
		const err = new Error('Your saved pilot settings could not be read from browser storage. Wait a moment and try again.');
		err.cause = cause;
		return err;
	}

	// Flatten a settings object into leaf paths so a seed that resolves after
	// the player has already edited a field can replay just that field.
	function flattenSettings(value, path, out) {
		if (value && typeof value === 'object') {
			for (const key of Object.keys(value))
				flattenSettings(value[key], path.concat([key]), out);
		} else
			out.set(path.join('\u0000'), {path: path, value: value});
	}

	function settingsEditsSince(baseline, current) {
		const before = new Map();
		flattenSettings(baseline, [], before);
		const after = new Map();
		flattenSettings(current, [], after);
		const edits = [];
		for (const [id, leaf] of after) {
			const old = before.get(id);
			if (!old || JSON.stringify(old.value) !== JSON.stringify(leaf.value))
				edits.push(leaf);
		}
		return edits;
	}

	function replaySettingsEdits(target, edits) {
		for (const leaf of edits) {
			let node = target;
			for (let i = 0; i < leaf.path.length - 1; i++) {
				const key = leaf.path[i];
				if (!node[key] || typeof node[key] !== 'object')
					node[key] = {};
				node = node[key];
			}
			node[leaf.path[leaf.path.length - 1]] = leaf.value;
		}
	}

	// A profile the shell has never saved keeps the values the engine already
	// stored in its native .plx/.plr/descent.cfg.  Without this, a freshly
	// opened shell would send defaults at launch and export them over a pilot
	// that was created in-game (or imported from a desktop install).
	function seedProfileState(state) {
		if (state.pending || state.seeded)
			return state.seed || Promise.resolve();
		state.pending = true;
		state.deferred = false;
		state.seedError = null;
		const generation = ++state.generation;
		const g = state.game, cs = state.callsign;
		// Snapshot the values before the read starts.  Any field the player
		// edits while it is pending is replayed over the native seed, so the
		// first edit never saves defaults for the untouched fields.  A retry
		// after a storage failure keeps the original snapshot, so edits made
		// before the failure are still replayed.
		if (!state.baseline)
			state.baseline = cloneSettings(state.settings);
		pendingProfiles.set(state.key, state);
		const run = DxxSettings.settingsFromPilotFiles(pilotDeps(), g, cs).then(function (patch) {
			if (state.generation !== generation)
				return;
			const edits = settingsEditsSince(state.baseline, state.settings);
			if (patch) {
				state.settings = DxxSettings.sanitize(DxxSettings.merge(state.settings, patch, g), g);
				if (edits.length) {
					replaySettingsEdits(state.settings, edits);
					state.settings = DxxSettings.sanitize(state.settings, g);
				}
			}
			state.seeded = true;
			state.pending = false;
			state.baseline = null;
			writeProfileState(state);
			if (pendingProfiles.get(state.key) === state)
				pendingProfiles.delete(state.key);
			// The player may have switched to another pilot while this read was
			// running; only touch the visible form when this is still the one on
			// screen.
			if (currentProfile === state) {
				settings = state.settings;
				renderKeyTable();
				if ($('set-res').options.length)
					syncSettingsForm();
			}
		}).catch(function (e) {
			if (state.generation !== generation)
				return;
			// Leave the profile key unwritten and keep the state around so a
			// later activation retries the read; a storage failure must never
			// be persisted as defaults over the native pilot.
			state.pending = false;
			state.seedError = profileSeedError(e);
		});
		state.seed = run;
		return run;
	}

	// Selects a profile, loading saved shell values or starting the native
	// read for one that has never been saved.
	function startProfile(g, cs) {
		const key = settingsProfileKey(g, cs);
		const inFlight = pendingProfiles.get(key);
		if (inFlight) {
			currentProfile = inFlight;
			settings = inFlight.settings;
			if (inFlight.seedError && !inFlight.pending) {
				inFlight.seedError = null;
				seedProfileState(inFlight);
			}
			return inFlight;
		}
		const state = {
			key: key, game: g, callsign: cs,
			settings: loadProfileSettings(g, cs),
			seeded: store.getItem(key) !== null,
			pending: false, deferred: false, seedError: null,
			seed: Promise.resolve(), baseline: null, generation: 0,
		};
		currentProfile = state;
		settings = state.settings;
		if (!state.seeded)
			seedProfileState(state);
		return state;
	}

	function ensureProfile() {
		return currentProfile || startProfile(game, callsign());
	}

	// Resolves only once a profile's native read has supplied real values.
	// A stalled or failed read rejects with a clear error instead of letting a
	// launch/export overlay shell defaults on top of the native files.
	function waitForProfileSettings(state, timeoutMs) {
		if (!state)
			return Promise.resolve();
		if (!state.pending)
			return state.seedError ? Promise.reject(state.seedError) : Promise.resolve();
		return new Promise(function (resolve, reject) {
			let settled = false;
			const finish = function (err) {
				if (settled)
					return;
				settled = true;
				clearTimeout(timer);
				if (err)
					reject(err);
				else
					resolve();
			};
			const timer = setTimeout(function () {
				finish(profileSeedError());
			}, timeoutMs);
			state.seed.then(function () {
				finish(state.seedError ? state.seedError : null);
			}, function (e) {
				finish(e || profileSeedError());
			});
		});
	}

	function reportSettingsError(err) {
		const message = String(err && err.message || err);
		append('Settings: ' + message);
		setPilotStatus(message, 'err');
	}

	// Runs a launch once the selected profile's native values are available.
	function whenSettingsReady(fn) {
		const state = ensureProfile();
		if (!state.pending) {
			if (state.seedError) {
				reportSettingsError(state.seedError);
				return;
			}
			fn();
			return;
		}
		waitForProfileSettings(state, 2000).then(fn, reportSettingsError);
	}

	// After a game session, pick up options changed in the in-game menus.  The
	// engine's flush has already written its files to IDBFS when this runs.
	function reconcileSettingsFromNative() {
		const g = game, cs = callsign();
		return DxxSettings.settingsFromPilotFiles(pilotDeps(), g, cs).then(function (patch) {
			if (!patch || g !== game || cs !== callsign())
				return;
			const state = ensureProfile();
			// Any in-flight native read is now out of date; the engine has
			// written the authoritative values.
			state.generation++;
			state.seedError = null;
			state.pending = false;
			state.seeded = true;
			// Keep the startup-only phone default out of the saved desktop settings.
			if (automaticPhoneCockpit !== undefined && patch.graphics && patch.graphics.cockpit === automaticPhoneCockpit)
				delete patch.graphics.cockpit;
			state.settings = DxxSettings.sanitize(DxxSettings.merge(state.settings, patch, g), g);
			pendingProfiles.delete(state.key);
			settings = state.settings;
			writeProfileState(state);
			if ($('set-res').options.length)
				syncSettingsForm();
		}).catch(function () {});
	}
	const viewport = $('viewport');
	const canvas = $('canvas');
	const launch = $('launch');
	const playSurface = $('play-surface');
	const transportHUD = $('transport-hud');
	const touchRoot = $('touch-controls');
	const touchControls = window.DxxTouchControls.create(touchRoot, window, document, () => window.Module?.dxxTouch);
	const menuPad = window.DxxTouchControls.createMenuPad($('touch-menu-pad'), window, document, () => touchEngine?.dxxTouch);
	let touchEngine, portraitWidth, portraitHeight, portraitBottomInset;
	let lastPointerWasTouch = false;
	let automaticPhoneCockpit;

	function isPhone(matchMedia, screen) {
		return !!(matchMedia && screen && matchMedia('(pointer: coarse)').matches &&
			Math.min(screen.width, screen.height) <= 540);
	}

	// Portrait play uses the normal full-width bar; landscape phones keep the compact one.
	function useCompactStatusBar(phone) {
		return phone && window.innerWidth >= window.innerHeight;
	}

	function updatePhoneMode() {
		const classes = document.body.classList;
		const phone = isPhone(window.matchMedia && window.matchMedia.bind(window), window.screen);
		classes.toggle('phone', phone);
		const touchMode = phone || lastPointerWasTouch;
		classes.toggle('touch-mode', touchMode);
		const portrait = phone && classes.contains('in-game') && window.innerHeight > window.innerWidth;
		classes.toggle('portrait-play', portrait);
		const width = portrait ? window.innerWidth : undefined;
		const height = portrait ? window.innerHeight : undefined;
		const bottomInset = portrait ?
			parseFloat(window.getComputedStyle(touchRoot).getPropertyValue('--touch-bottom')) || 0 : undefined;
		if (width !== portraitWidth || height !== portraitHeight || bottomInset !== portraitBottomInset) {
			portraitWidth = width;
			portraitHeight = height;
			portraitBottomInset = bottomInset;
			if (portrait) {
				const layout = window.DxxTouchControls.portraitLayout(width, height, bottomInset);
				playSurface.style.setProperty('--portrait-game-height', layout.gameHeight + 'px');
				playSurface.style.setProperty('--portrait-unit', layout.unit + 'px');
				playSurface.style.setProperty('--portrait-offset', layout.offset + 'px');
			}
			touchControls.resetLayout();
			// Allow the next engine frame to publish the rectangles even if the
			// panel reflowed without changing the canvas bounds.
			window.Module?.dxxSetStatusBarLayout?.(null);
		}
		const engine = window.Module;
		// Set before the resize reaches the engine, which reads this every frame.
		if (engine?.dxxWebSettings)
			engine.dxxWebSettings.statusBarCompact = Number(useCompactStatusBar(phone));
		if (engine) {
			const changed = engine.dxxTouchMode !== touchMode;
			// The WASM input and menu code can read these directly with EM_ASM.
			engine.dxxTouchMode = touchMode;
			if (changed && engine.dxxOnTouchModeChange)
				engine.dxxOnTouchModeChange(touchMode);
		}
		updateGameOverlays();
	}

	function updateTransportHUD() {
		transportHUD.hidden = !transportHUD.textContent || !document.body.classList.contains('in-game') ||
			touchEngine?.dxxTouchContext !== 'menu';
	}

	function updateGameOverlays() {
		const classes = document.body.classList;
		touchControls.setVisible(classes.contains('phone') && classes.contains('in-game') &&
			touchEngine?.dxxTouchContext === 'flight', touchEngine?.dxxGame);
		menuPad.update(classes.contains('in-game') && touchEngine?.dxxTouchMode, touchEngine?.dxxTouchContext);
		updateTransportHUD();
	}

	function stopTouchControls() {
		touchEngine = null;
		transportHUD.textContent = '';
		updateTransportHUD();
		menuPad.update(false);
		touchControls.setVisible(false);
		touchControls.setLayout(null);
	}

	updatePhoneMode();
	function onScreenChange() {
		const wasPhone = document.body.classList.contains('phone');
		updatePhoneMode();
		if (wasPhone !== document.body.classList.contains('phone') && $('set-res').options.length)
			syncSettingsForm();
	}
	window.addEventListener('resize', onScreenChange);
	window.addEventListener('orientationchange', onScreenChange);
	document.addEventListener('pointerdown', function (event) {
		lastPointerWasTouch = event.pointerType === 'touch';
		updatePhoneMode();
	}, true);

	function cockpitChoiceKey() {
		return 'dxx.cockpit:' + game + ':' + pilotName();
	}

	function cockpitForDevice(choice = store.getItem(cockpitChoiceKey())) {
		return DxxSettings.cockpitForDevice(settings.graphics.cockpit, game,
			document.body.classList.contains('phone'), choice);
	}
	const base = '';
	// The Singleplayer / Multiplayer tabs swap the launcher and the server browser.  /singleplayer
	// (served by the gateway as this same shell) opens on the launcher; so does ?mode=singleplayer.  ?game=d1|d2 picks the game.
	const queryMode = query.get('mode');
	let mode = /\/singleplayer\/?$/.test(location.pathname) || queryMode === 'singleplayer' ? 'singleplayer' : 'multiplayer';
	// The address follows the tabs (?game=d1|d2&mode=singleplayer|multiplayer), so reloading or sharing it keeps them.
	// Other parameters (an invite, say) are left alone.
	function modeSearch(m) {
		const q = new URLSearchParams(location.search);
		q.set('game', game);
		q.set('mode', m);
		return '?' + q.toString();
	}

	// A tab click is a history entry, so Back and Forward step through the tabs.
	function syncTabUrl() {
		if (typeof history === 'undefined' || !history.pushState)
			return;
		const url = (mode === 'singleplayer' ? '/singleplayer' : '/') + modeSearch(mode);
		if (url !== location.pathname + location.search)
			history.pushState(null, '', url);
	}

	// Back/Forward land on an address written by syncTabUrl: show the tabs it names.
	function applyTabUrl() {
		const q = new URLSearchParams(location.search);
		setMode(/\/singleplayer\/?$/.test(location.pathname) || q.get('mode') === 'singleplayer' ? 'singleplayer' : 'multiplayer');
		const g = q.get('game');
		if ((g === 'd1' || g === 'd2') && g !== game && !booted)
			setGame(g);
	}

	function setMode(m, fromTab) {
		mode = m;
		if (m === 'singleplayer')
			document.body.classList.add('sp-page');
		else
			document.body.classList.remove('sp-page');
		for (const tab of document.querySelectorAll('.mode-tab'))
			tab.setAttribute('aria-selected', tab.dataset.mode === m ? 'true' : 'false');
		if (fromTab)
			syncTabUrl();
		syncServerBrowser();
	}

	function append(text) {
		(window.dxxLog = window.dxxLog || []).push(text);
		console.log(text);
	}

	function fmtBytes(n) {
		return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
	}

	/* ---- game selection, title, launch icon ---- */

	function setGame(g) {
		// An import is tied to the game and callsign captured when it started;
		// switching games mid-read would route it to another pilot.
		if (importing)
			return;
		game = g;
		store.setItem('dxx.game', g);
		// Each pilot owns its settings; switching games or callsigns loads that
		// profile instead of carrying the last import into the new pilot.  A
		// profile with no saved values is seeded from the engine's native files.
		startProfile(game, callsign());
		document.title = 'DXX-Rebweb';
		// The Singleplayer page is headed by the game's splash logo, then its launch GIF (shown at 2x, crisp).
		const splash = $('sp-title');
		splash.alt = 'Singleplayer ' + (g === 'd2' ? 'Descent 2' : 'Descent 1');
		splash.src = g === 'd2' ? '/assets/d2-splash.png' : '/assets/d1-splash.png';
		const icon = $('sp-icon');
		icon.onload = function () { icon.style.width = (icon.naturalWidth * 2) + 'px'; };
		icon.src = g === 'd2' ? '/assets/d2-earthshaker.gif' : '/assets/d1-mega-missile.gif';
		for (const tab of document.querySelectorAll('.game-tab'))
			tab.setAttribute('aria-selected', tab.dataset.game === g ? 'true' : 'false');
		renderKeyTable();
		// The HUD/Cockpit and Pilot Data panes list per-game choices; keep them in step with the game tabs.
		if ($('set-res').options.length)
			syncSettingsForm();
		dataReady = false;
		dataSettled = false;
		cachedEdition = null;
		renderBadge();
		refreshData().then(promptRetailIfStale);
		renderServers();
		updateCreateButton();
		if (previewControllers.size)
			refreshVisiblePreviews();
	}

	/* ---- game data (IDBFS /data): retail .zip only ---- */

	const GAME_NAME = {d1: 'Descent 1', d2: 'Descent 2'};
	const RETAIL_NEEDED = 'Retail Data Needed';

	// The status line, shown only while no usable data is cached, says what is missing for the selected game.  Demo or
	// stale shareware files are not playable, so they read Retail Data Needed.
	function renderBadge() {
		if (!cachedEdition || cachedEdition === 'retail')
			$('data-status').textContent = '';
		else
			$('data-status').textContent = (cachedEdition === 'shareware' ? RETAIL_NEEDED : 'No Game Data') + '. Open Game Data to load retail data.';
	}

	// Clear Game Data is offered whenever any game file is cached, so unusable files can always be removed.
	function hasCachedFiles() {
		return cachedSizes.size > 0;
	}

	// Reads the selected game's cache and applies it.  Resolves once applied; a read for a game that has since
	// been deselected changes nothing.
	function refreshData() {
		const forGame = game;
		const epochAtRead = store.getItem(DATA_EPOCH_KEY);
		return DxxShareware.cachedFiles(window.indexedDB, forGame).then(function (cached) {
			if (forGame !== game)
				return;
			cachedSizes = cached;
			appliedEpoch = epochAtRead;
			cachedEdition = DxxShareware.edition(game, cached);
			dataReady = cachedEdition === 'retail';
			dataSettled = true;
			refreshVisiblePreviews();
			renderServers();
			renderBadge();
			renderDataModal();
			renderInvite();
			const waiting = dataWaiters;
			dataWaiters = [];
			for (const fn of waiting)
				fn();
		});
	}

	// Whether the cache read applied here is still the shared cache's latest state.
	function dataIsCurrent() {
		return dataSettled && store.getItem(DATA_EPOCH_KEY) === appliedEpoch;
	}

	// Called after every install or clear, so the other open tabs re-read the cache before they launch.
	function bumpDataEpoch() {
		store.setItem(DATA_EPOCH_KEY, Date.now() + '-' + Math.random());
	}

	// Another tab's install or clear reaches this one at once, so its status text and Start/Join state follow the cache.
	window.addEventListener('storage', function (e) {
		if (e.key === DATA_EPOCH_KEY)
			refreshData();
	});

	// Demo or stale shareware-sized files open the Game Data modal with the reason, so the player loads retail data.
	// A lobby has its own inline loader, so it is never covered by that modal.
	function promptRetailIfStale() {
		if (cachedEdition === 'shareware' && !lobbyView)
			openDataModal(RETAIL_NEEDED + ': the ' + GAME_NAME[game] + ' files in this browser are the shareware demo. Load your retail .zip to play.');
	}

	// Runs fn once the selected game's cache is known: at once when it already is (so a click's fullscreen and
	// audio requests stay inside the gesture), otherwise when refreshData applies the read.
	function whenDataChecked(fn) {
		if (dataSettled)
			return fn();
		dataWaiters.push(fn);
	}

	// Calls then(ready) once the selected game's cache is known to be current.  When it is, that is at once, so a
	// click's requests stay inside the gesture.  Otherwise the cache is read again first, since another tab may have
	// installed or cleared game data since this one last read it.
	function whenDataCurrent(then) {
		whenDataChecked(function () {
			if (dataIsCurrent())
				return then(dataReady);
			const forGame = game;
			refreshData().then(function () {
				if (forGame === game)
					then(dataReady);
			});
		});
	}

	// Runs fn when the selected game's retail data is cached; otherwise opens Game Data with the reason.
	function withCurrentData(fn, attempt) {
		whenDataCurrent(function (ready) {
			if (!rejoinIsCurrent(attempt))
				return;
			if (ready)
				fn();
			else
				openNeedData();
		});
	}

	function currentDataReady() {
		return new Promise(function (resolve) { whenDataCurrent(resolve); });
	}

	// Checks forGame's data again once a join or create request for it has answered, since another tab may have cleared
	// it meanwhile.  Resolves to whether retail data is still cached.  When it is not, fullscreen is released, Game Data
	// opens and nothing boots.  When the player has switched games since the request, the answer is obsolete: fullscreen
	// is released and nothing boots, but Game Data is left alone.
	async function dataStillReady(forGame, attempt) {
		if (forGame === game)
			await refreshData();
		if (!rejoinIsCurrent(attempt))
			return false;
		if (forGame === game && dataReady)
			return true;
		leaveFullscreen();
		if (forGame === game)
			openNeedData();
		return false;
	}

	function openNeedData() {
		openDataModal(cachedEdition === 'shareware' ? RETAIL_NEEDED + ': load your ' + GAME_NAME[game] + ' retail .zip first.'
			: 'Load your ' + GAME_NAME[game] + ' game data first.');
	}

	// Installs run one at a time; the modal's bar and line show progress and the outcome.
	function setDataDetail(text, cls) {
		const detail = $('data-detail');
		detail.textContent = text;
		detail.className = 'field-msg' + (cls ? ' ' + cls : '');
	}

	function showDataProgress(text, fraction) {
		$('data-fill').style.width = Math.round(100 * Math.max(0, Math.min(1, fraction))) + '%';
		setDataDetail(text, '');
	}

	function setInstalling(busy) {
		installing = busy;
		for (const id of ['data-url', 'data-url-load', 'data-clear-open'])
			$(id).disabled = busy;
		$('data-dropzone').classList.toggle('busy', busy);
	}

	// Runs one install task; task(report) resolves to the success text.  Refreshes the status text afterwards either way.
	async function runInstall(task) {
		if (installing)
			return;
		setInstalling(true);
		$('data-bar').hidden = false;
		$('data-fill').style.width = '0';
		try {
			setDataDetail(await task(), 'ok');
		} catch (e) {
			setDataDetail(String(e && e.message || e), 'err');
		}
		setInstalling(false);
		$('data-bar').hidden = true;
		bumpDataEpoch();
		await refreshData();
	}

	function zipReport(p) {
		if (p.phase === 'download')
			return showDataProgress('Downloading ' + fmtBytes(p.received) + (p.total ? ' of ' + fmtBytes(p.total) : '') + '...', p.total ? p.received / p.total : 0);
		if (p.phase === 'extract')
			return showDataProgress('Unpacking ' + p.name + ' (' + p.index + '/' + p.count + ')...', p.index / p.count);
		return showDataProgress('Saving to browser storage...', 1);
	}

	function loadZipFile(file) {
		if (!file)
			return;
		if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip') {
			setDataDetail('Choose a .zip file of your ' + GAME_NAME[game] + ' game data.', 'err');
			return;
		}
		return runInstall(async function () {
			const names = await DxxShareware.installFromZipFile(window.indexedDB, game, file, zipReport);
			return GAME_NAME[game] + ' retail data installed (' + names.length + ' files from ' + file.name + ').';
		});
	}

	function loadZipUrl() {
		const url = $('data-url').value.trim();
		if (!/^https?:\/\/\S+$/i.test(url)) {
			setDataDetail('Paste a link that starts with http:// or https://.', 'err');
			return;
		}
		return runInstall(async function () {
			const names = await DxxShareware.installFromZipUrl({fetch: window.fetch.bind(window), indexedDB: window.indexedDB}, game, url, zipReport);
			$('data-url').value = '';
			return GAME_NAME[game] + ' retail data installed (' + names.length + ' files).';
		});
	}

	// Clear Game Data: the browser's confirm box asks first.  Clearing removes the selected game's cached files and its
	// movies.  The status text and the Join/Start state refresh right after (runInstall calls refreshData).
	function clearGame() {
		return runInstall(async function () {
			const removed = await DxxShareware.clearGameData(window.indexedDB, game);
			return GAME_NAME[game] + ' game data cleared from this browser (' + removed + ' files removed).';
		});
	}

	function confirmClearGame() {
		if (window.confirm('Delete the cached ' + GAME_NAME[game] + ' files, including its movies, from this browser? Your pilots and settings are kept. You can load the game data again from a .zip.'))
			return clearGame();
	}

	function renderDataModal() {
		if (!$('data-modal'))
			return;
		const intro = cachedEdition === 'retail' ? 'Retail ' + GAME_NAME[game] + ' files are installed.'
			: cachedEdition === 'shareware' ? RETAIL_NEEDED + '. The ' + GAME_NAME[game] + ' files here are the shareware demo, which cannot be played. Load your retail .zip to replace them.'
				: 'Load your own ' + GAME_NAME[game] + ' retail files to play. Nothing is downloaded until you choose a source.';
		$('data-intro').textContent = intro;
		$('data-missing').hidden = cachedEdition !== 'missing';
		$('data-intro').classList.toggle('data-installed', cachedEdition === 'retail');
		$('data-replace').hidden = cachedEdition !== 'retail';
		$('data-game-name').textContent = GAME_NAME[game];
		$('data-required').textContent = DxxShareware.retailRequirementText(game);
		$('data-clear-open').hidden = !hasCachedFiles();
	}

	function openDataModal(message) {
		renderDataModal();
		setDataDetail(message || '', message ? 'err' : '');
		openModal('data-modal');
		$('data-dropzone').focus();
	}

	function openFileChooser() {
		if (!installing)
			$('data-file').click();
	}

	/* ---- server browser ---- */


	// Padlock drawn in CSS (.lock) beside the name of a password-protected server.
	function lockIcon() {
		const lock = document.createElement('span');
		lock.className = 'lock';
		lock.title = 'Password required';
		lock.setAttribute('aria-label', 'Password required');
		return lock;
	}

	function filters() {
		return {text: $('f-text').value, game: game, mode: $('f-mode').value, players: $('f-players').value};
	}

	function serversForGame() {
		return servers.filter(function (s) { return DxxBrowser.gameKey(s.game) === game; });
	}

	const expanded = new Set();

	function renderServers() {
		const body = $('server-body');
		body.textContent = '';
		// A drawer is rebuilt with the table; keep the orbit each server's
		// preview was last left at so a poll does not reset the view.
		for (const [kind, controller] of Array.from(previewControllers)) {
			if (kind.indexOf('server:') !== 0)
				continue;
			serverPreviewViews.set(kind.slice('server:'.length), controller.getView());
			controller.dispose();
			previewControllers.delete(kind);
			previewRequests.delete(kind);
		}
		const modeSelect = $('f-mode');
		const gameServers = serversForGame();
		const wanted = DxxBrowser.modes(gameServers);
		if (Array.from(modeSelect.options).slice(1).map(function (o) { return o.value; }).join('|') !== wanted.join('|')) {
			const keep = modeSelect.value;
			while (modeSelect.options.length > 1)
				modeSelect.remove(1);
			for (const m of wanted)
				modeSelect.add(new Option(m, m));
			modeSelect.value = wanted.includes(keep) ? keep : '';
		}
		const list = DxxBrowser.filterServers(servers, filters());
		const CELL_CLASSES = ['col-name', 'col-mode', 'col-map', 'col-players'];
		for (const s of list) {
			const tr = document.createElement('tr');
			tr.className = 'server';
			tr.setAttribute('data-server-id', s.id);
			const mode = DxxBrowser.isTeamMode(s.mode) ? MODE_LABELS[s.mode] : s.mode;
			const cells = [s.name, mode || '-',
				(s.mission_title || s.mission || '-') + (s.level ? ' L' + s.level : ''), s.players + '/' + s.max_players];
			cells.forEach(function (c, i) {
				const td = document.createElement('td');
				td.className = CELL_CLASSES[i];
				td.textContent = c;
				td.title = String(c);
				if (i === 3)
					DxxBrowser.appendTeamSplit(document, td, s.team_counts);
				// Only shareware servers are flagged; retail is the norm and gets no pill.
				if (i === 0 && s.shareware) {
					const edition = document.createElement('span');
					edition.className = 'server-edition server-shareware';
					edition.textContent = 'Shareware';
					edition.title = 'Uses shareware game data';
					edition.setAttribute('aria-label', edition.title);
					td.appendChild(edition);
				}
				if (i === 0 && DxxBrowser.isLobby(s)) {
					const badge = document.createElement('span');
					badge.className = 'server-lobby';
					const post = DxxBrowser.isPostGame(s);
					badge.textContent = post ? 'POST-GAME' : 'LOBBY';
					badge.title = post ? 'Match finished; join the lobby for the next round' : 'Waiting for the host to start the game';
					td.appendChild(badge);
				}
				if (i === 0 && s.password_required)
					td.appendChild(lockIcon());
				tr.appendChild(td);
			});
			const joinCell = document.createElement('td');
			joinCell.className = 'col-join';
			const join = document.createElement('button');
			join.type = 'button';
			join.className = 'join';
			join.dataset.bitmap = '2';
			join.textContent = DxxBrowser.joinLabel(s);
			join.disabled = !s.online;
			join.title = DxxBrowser.joinWaitSuggested(s) ? 'Match in progress: newcomers wait for the next round; rejoining players are admitted'
				: (dataReady ? '' : 'Load your game data first (opens Game Data)');
			join.addEventListener('click', function (e) {
				e.stopPropagation();
				joinServer(s);
			});
			joinCell.appendChild(join);
			tr.appendChild(joinCell);
			tr.addEventListener('click', function () {
				if (!expanded.delete(s.id))
					expanded.add(s.id);
				renderServers();
			});
			body.appendChild(tr);
			if (expanded.has(s.id)) {
				const rr = document.createElement('tr');
				rr.className = 'roster';
				const td = document.createElement('td');
				td.colSpan = 5;
				const roster = (s.player_list || []).map(function (p) {
					return p.name + (p.team ? ' [' + p.team + ']' : '') + ' ' + p.kills + '/' + p.deaths;
				});
				td.textContent = roster.length ? roster.join('   ') : 'No players connected.';
				rr.appendChild(td);
				body.appendChild(rr);
				// The details drawer: who is connected, then the live 3D map preview.
				serverPreview(s, td);
			}
		}
		$('server-status').textContent = list.length + ' of ' + gameServers.length + ' servers shown';
	}

	// Request budget (apart from user actions and reconnects): one stream per
	// visible server browser.  If streaming fails, list reads run at most twice/minute while visible.
	// In-game players only open a stream for their gateway room, with up to
	// four room reads/minute as a visible-tab fallback. Hidden tabs do no polling.
	let stopServerWatch = null;
	let serverBrowserReady = false;

	function syncServerBrowser() {
		if (!serverBrowserReady || mode !== 'multiplayer' || document.hidden || booted) {
			if (stopServerWatch)
				stopServerWatch();
			stopServerWatch = null;
			return;
		}
		if (stopServerWatch)
			return;
		stopServerWatch = DxxBrowser.watchListing('', function (snapshot) {
			servers = Array.isArray(snapshot.servers) ? snapshot.servers : [];
			renderServers();
		}, function (e) {
			$('server-status').textContent = 'Server list unavailable: ' + (e && e.message || e);
		});
	}
	document.addEventListener('visibilitychange', syncServerBrowser);

	/* ---- engine exit: back to the server browser ---- */

	// Reloads the page so the server browser loads.  An autostart is dropped
	// first, or the page would boot the engine again.  dropInvite also drops a
	// lobby or room invite, so a host falling back from its room is not put
	// straight back into it.
	function reloadPage(dropInvite) {
		const q = new URLSearchParams(location.search);
		const keys = dropInvite ? ['autostart', 'lobby', 'room'] : ['autostart'];
		const dropped = keys.filter(function (k) { return q.has(k); });
		if (dropped.length) {
			dropped.forEach(function (k) { q.delete(k); });
			const s = q.toString();
			location.assign(location.pathname + (s ? '?' + s : '') + (location.hash || ''));
		} else
			location.reload();
	}

	// Everything that must happen however the engine ends: the unload and
	// gameplay guards come down, pointer lock and fullscreen are released, and
	// the engine's files flush.  next runs once that is done.
	function leaveEngine(next) {
		stopTouchControls();
		const M = window.Module;
		if (M) {
			M.dxxGameplayActive = false;
			M.dxxAllowUnload = true;
		}
		window.dxxAllowUnload = true;
		try {
			if (document.pointerLockElement && document.exitPointerLock)
				document.exitPointerLock();
		} catch (e) { /* ignore */ }
		try {
			if (document.fullscreenElement && document.exitFullscreen) {
				const p = document.exitFullscreen();
				if (p && p.catch)
					p.catch(function () {});
			}
		} catch (e) { /* ignore */ }
		// The engine may have changed options in its own menus; read them back
		// into the profile after the flush, before the page reloads.  Storage-less
		// pages (and the unit tests) take the synchronous path.
		const afterFlush = function () {
			if (!window.indexedDB) {
				next();
				return;
			}
			let settled = false;
			const finish = function () {
				if (settled)
					return;
				settled = true;
				next();
			};
			const guard = setTimeout(finish, 1500);
			reconcileSettingsFromNative().then(function () {
				clearTimeout(guard);
				finish();
			}, function () {
				clearTimeout(guard);
				finish();
			});
		};
		if (M && M.dxxFlushFS)
			M.dxxFlushFS(afterFlush);
		else
			afterFlush();
	}

	// Called when the engine exits cleanly (match over, quit, or singleplayer
	// Quit).  Fatal boot errors go through onAbort and never reach this.
	function reloadToBrowser() {
		// An invite link that brought the player here would put them straight back into the room.
		leaveEngine(function () { reloadPage(true); });
	}

	function onEngineExit() {
		disarmFirstClickFullscreen();
		const room = bootRoom;
		if (!room || !room.id || !room.gatewayRoom) {
			reloadToBrowser();
			return;
		}
		// The engine exit and room watch can both observe the end of the match.
		if (room === leavingRoom)
			return;
		leavingRoom = room;
		if (stopRoomWatch)
			stopRoomWatch();
		stopRoomWatch = null;
		leaveEngine(function () { location.assign(matchLobbyUrl(room.id)); });
	}

	/* ---- engine boot ---- */

	const CALLSIGN_MIN = 2, CALLSIGN_MAX = 20;

	function callsign() {
		return (store.getItem('dxx.callsign') || '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, CALLSIGN_MAX);
	}

	// A callsign is 2 to 20 printable characters once trimmed.  Returns the
	// message shown inline when it is not.
	function checkCallsign(raw) {
		const name = String(raw || '').replace(/[^\x20-\x7e]/g, '').trim();
		if (!name.length)
			return {ok: false, message: 'Enter a callsign of 2 to 20 characters.'};
		if (name.length < CALLSIGN_MIN || name.length > CALLSIGN_MAX)
			return {ok: false, message: 'Callsign must be 2 to 20 characters (you have ' + name.length + ').'};
		return {ok: true, message: ''};
	}

	// The engine names the pilot file after the callsign: lower-case, only
	// a-z 0-9 _ -, at most 20 characters.  Mirror that so both sides agree.
	function pilotName() {
		return callsign().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, CALLSIGN_MAX) || 'pilot';
	}

	function showCallsignMessage(message) {
		$('s-callsign-msg').textContent = message;
		$('set-callsign-msg').textContent = message;
	}

	// The message reflects what is stored.  A visitor who has never entered a
	// callsign has no stored value, so nothing is flagged and they join as "pilot".
	function updateCallsignMessage() {
		const raw = store.getItem('dxx.callsign');
		showCallsignMessage(raw === null ? '' : checkCallsign(raw).message);
	}

	function hasCallsign() {
		return checkCallsign(store.getItem('dxx.callsign')).ok;
	}

	// Joining or creating a game needs a callsign; without one the "Enter a Callsign!" modal asks for it.
	function promptCallsign() {
		showCallsignMessage(checkCallsign(store.getItem('dxx.callsign')).message);
		openModal('callsign-modal');
		$('cs-ok').focus();
	}

	function showMissionProgress(info) {
		const overlay = $('mission-overlay');
		if (info.phase === 'done' || info.phase === 'error') {
			$('mission-text').textContent = info.phase === 'done' ? 'Map ' + info.slug + ' ready' : 'Map download failed: ' + info.message;
			$('mission-fill').style.width = info.phase === 'done' ? '100%' : '0';
			setTimeout(function () { overlay.hidden = true; }, info.phase === 'done' ? 800 : 4000);
			return;
		}
		overlay.hidden = false;
		const pct = info.total ? Math.round(100 * info.received / info.total) : 0;
		$('mission-text').textContent = 'Downloading map ' + info.slug + (info.total ? ' - ' + pct + '%' : '...');
		$('mission-fill').style.width = pct + '%';
	}

	// The "Loading..." overlay covers the black canvas from Join/Start until the
	// engine reports gameplay, a fatal error, or exit.
	function setBootStatus(text) {
		const o = $('boot-overlay');
		if (!o)
			return;
		$('boot-status').textContent = text;
		$('boot-art').src = game === 'd2' ? '/assets/d2-earthshaker.gif' : '/assets/d1-mega-missile.gif';
		o.hidden = false;
	}

	function hideBootOverlay() {
		const o = $('boot-overlay');
		if (o)
			o.hidden = true;
	}

	function boot(opts) {
		if (booted || importing)
			return;
		booted = true;
		forgetRoom();
		window.dxxAllowUnload = false;
		syncServerBrowser();
		document.body.classList.add('in-game');
		launch.classList.add('hidden');
		// An open notice (an unlisted game's invite link) outlives the launcher until the player says Okay.
		const keepNotice = !$('notice-modal').hidden;
		closeModals();
		if (keepNotice)
			$('notice-modal').hidden = false;
		setBootStatus('Loading…');
		const args = ['-hogdir', '/data', '-net-smooth-ms', String(Number(store.getItem('dxx.smooth') || 60))]
			.concat(DxxShareware.engineArgs(game, cachedSizes));
		// Joining a server goes straight into the match: no intro screens or
		// movies.  Both Join and the Singleplayer launch use the pilot chosen
		// in Settings & Pilot Data, so the engine opens (and, for a .plx-only
		// import, initializes the .plr of) the same profile.
		if (opts.join)
			args.push('-notitles', '-nomovies');
		args.push('-pilot', pilotName());
		let pointerLocked = false, captureWanted = false;
		const updateHint = function () { document.body.classList.toggle('capture-wanted', captureWanted && !pointerLocked); };
		const vote = DxxVote.createVoteOverlay(document, $('vote'), function (i) {
			if (window.Module && Module._dxx_web_vote_cast)
				Module._dxx_web_vote_cast(i);
		});
		const toast = DxxVote.createToaster(document, $('toasts'));
		const ms = (value) => Number.isFinite(value) ? Math.round(value) + ' ms' : '—';
		let missions = null;
		const manager = function () {
			if (!missions)
				missions = DxxMissions.createMissionManager({
					game: game, FS: Module.FS || window.FS, fetch: window.fetch.bind(window), subtle: crypto.subtle,
					base: base, persist: Module.dxxPersistFS, onProgress: showMissionProgress,
				});
			return missions;
		};
		const engineSettings = DxxSettings.toEngine(settings, game);
		const phone = document.body.classList.contains('phone');
		const cockpitChoice = store.getItem(cockpitChoiceKey());
		engineSettings.cockpit = cockpitForDevice(cockpitChoice);
		engineSettings.statusBarCompact = useCompactStatusBar(phone);
		automaticPhoneCockpit = phone && cockpitChoice === null ? engineSettings.cockpit : undefined;
		touchEngine = window.Module = {
			canvas: canvas,
			dxxGame: game,
			locateFile: function (file, prefix) {
				// Emscripten resolves the .wasm next to the script and drops ?v=; use the hashed URL.
				const assets = (webConfig.game_assets && webConfig.game_assets[game]) || {};
				return /\.wasm$/.test(file) && assets.wasm ? assets.wasm : prefix + file;
			},
			dxxWebSettings: engineSettings,
			dxxViewportElement: viewport,
			dxxFullscreenTarget: playSurface,
			arguments: args,
			print: append,
			printErr: append,
			onRuntimeInitialized: updateGameOverlays,
			onAbort: function (what) { stopTouchControls(); hideBootOverlay(); disarmFirstClickFullscreen(); window.dxxFatal = 'abort: ' + what; append(window.dxxFatal); },
			onExit: function (code) { stopTouchControls(); hideBootOverlay(); append('exited with status ' + code); onEngineExit(); },
			// Boot only happens with game data cached (see start), so the engine never downloads its own copy.
			dxxDataFiles: [],
			dxxOnDataProgress: function (p) { append('data ' + p.path + ' ' + p.received + '/' + p.total); },
			dxxOnDataError: function (e) { hideBootOverlay(); disarmFirstClickFullscreen(); window.dxxFatal = String(e && e.message || e); append(window.dxxFatal); },
			dxxOnPointerLockChange: function (locked) { pointerLocked = !!locked; document.body.classList.toggle('pointer-locked', !!locked); updateHint(); },
			dxxOnFocusChange: function (wanted) { captureWanted = !!wanted; updateHint(); },
			dxxOnTouchContext: updateGameOverlays,
			dxxOnStatusBarLayout: touchControls.setLayout,
			dxxOnVoteState: function (s) { vote.update(s); },
			dxxOnServerNotice: function (severity, text) { toast(severity, text); },
			dxxOnStartHeld: function () { if (!gameplayActive) setBootStatus('Waiting for other pilots…'); },
			dxxOnTransport: function (info) {
				transportHUD.textContent = info ? info.transport + ' · RTT ' + ms(info.rtt) + ' · Jitter ' + ms(info.jitter) : '';
				updateTransportHUD();
			},
			dxxDownloadMission: function (slug, sha) { return manager().ensure(slug, sha); },
			dxxPollMission: function (slug, sha) { return manager().poll(slug, sha); },
			postRun: [function () {
				window.dxxRunning = true;
				canvas.focus();
				watchBootRoom();
				// Singleplayer shows title screens and menus before any level; the engine is presenting frames now.
				if (!opts.join)
					hideBootOverlay();
				if (opts.join) {
					if (!gameplayActive)
						setBootStatus('Connecting…');
					if (!Module.dxxWebConnectServer(opts.join, pilotName(), opts.joinName))
						toast(2, 'Could not join: invalid server address');
				}
			}],
		};
		updatePhoneMode();
		// The engine flips this flag (pre.js dxxSetGameplayActive); the overlay follows it.
		let gameplayActive = false;
		Object.defineProperty(window.Module, 'dxxGameplayActive', {
			enumerable: true, configurable: true,
			get: function () { return gameplayActive; },
			set: function (v) {
				gameplayActive = !!v;
				if (gameplayActive)
					hideBootOverlay();
			},
		});
		const script = document.createElement('script');
		// The gateway publishes content-hashed engine URLs; without them (old gateway) use the plain paths.
		const gameAssets = (webConfig.game_assets && webConfig.game_assets[game]) || {};
		script.src = gameAssets.js || ((webConfig.game_base || '/game') + '/' + game + 'x-rebirth/' + game + 'x-rebirth.js');
		script.onerror = function () {
			stopTouchControls();
			hideBootOverlay();
			disarmFirstClickFullscreen();
			window.dxxFatal = 'cannot load ' + script.src;
			append(window.dxxFatal);
			booted = false;
			document.body.classList.remove('in-game');
			updatePhoneMode();
			launch.classList.remove('hidden');
			$('data-status').textContent = 'Cannot load the game engine (' + script.src + ').';
			syncServerBrowser();
		};
		document.body.appendChild(script);
	}

	// Fullscreen, keyboard lock and audio must be requested inside the click.
	let fullscreenRequest = null;
	// Every request in order.  A canceled request that enters fullscreen while a newer one can still acquire it
	// is marked `deferred`; its fullscreen is released once no newer request is live (pending or granted).
	let fullscreenSeq = 0;
	const fullscreenRequests = [];
	// A request still pending, or granted and not yet exited, can hold fullscreen.  A grant the user has since
	// exited (see the fullscreenchange handler below) no longer counts as ownership.
	function holdsFullscreen(r) {
		return !r.canceled && !r.rejected && (!r.settled || r.granted);
	}
	document.addEventListener('fullscreenchange', function () {
		if (document.fullscreenElement !== playSurface) {
			for (const r of fullscreenRequests)
				r.granted = false;
			return;
		}
		disarmFirstClickFullscreen();
		updatePhoneMode();
	});
	function releaseDeferredFullscreen() {
		const deferred = fullscreenRequests.filter(function (r) { return r.deferred; });
		if (!deferred.length)
			return;
		for (const d of deferred) {
			const live = fullscreenRequests.some(function (r) { return r.seq > d.seq && holdsFullscreen(r); });
			if (!live)
				d.deferred = false;
			if (!live && document.fullscreenElement === playSurface)
				leaveFullscreen();
		}
	}
	// Returns the request this launch owns, so a refusal later can release exactly that one.
	function gestureSetup(fullscreen, attempt) {
		if (!fullscreen)
			return {canceled: false, none: true};
		if (attempt && attempt.fullscreen && attempt.fullscreen === fullscreenRequest)
			return attempt.fullscreen;
		const request = {canceled: false, rejected: false, deferred: false, settled: false, granted: false, seq: ++fullscreenSeq};
		fullscreenRequests.push(request);
		// Prune only requests whose browser promise has settled and that are canceled or rejected, with no
		// release owed.  A request still pending, even a canceled one, may yet enter fullscreen and must stay
		// visible to the handlers of newer requests until it resolves.
		for (let i = 0; fullscreenRequests.length > 16 && i < fullscreenRequests.length - 1;) {
			const old = fullscreenRequests[i];
			if (old.settled && (old.canceled || old.rejected) && !old.deferred)
				fullscreenRequests.splice(i, 1);
			else
				i++;
		}
		fullscreenRequest = request;
		if (attempt)
			attempt.fullscreen = request;
		const swallow = function (p) { if (p && p.catch) p.catch(function () {}); };
		try {
			const pending = playSurface.requestFullscreen && playSurface.requestFullscreen();
			if (!pending)
				request.settled = true;
			else {
				swallow(pending.then(function () {
					request.settled = true;
					request.granted = true;
					// The browser may enter fullscreen after the request was canceled or its launch refused.  A newer
					// request that was rejected or canceled, or whose grant the user exited, does not own it.
					if (request.canceled && document.fullscreenElement === playSurface) {
						const live = fullscreenRequests.some(function (r) { return r.seq > request.seq && holdsFullscreen(r); });
						if (live)
							request.deferred = true;
						else
							leaveFullscreen();
					}
				}, function () {
					request.settled = true;
					request.rejected = true;
					releaseDeferredFullscreen();
				}));
			}
		} catch (e) { request.settled = true; }
		try { const k = navigator.keyboard; swallow(k && k.lock && k.lock()); } catch (e) {}
		return request;
	}
	// A lobby-started match boots long after the Start click, so its fullscreen waits for the first click in the
	// game area.  The capture-phase listener runs in the same gesture as the engine's click -> pointer lock.
	let armedFullscreen = null;
	function disarmFirstClickFullscreen() {
		if (!armedFullscreen)
			return;
		const armed = armedFullscreen;
		armedFullscreen = null;
		document.body.classList.remove('fullscreen-wanted');
		const hint = $('capture-hint');
		if (hint)
			hint.textContent = armed.hint;
	}
	function armFirstClickFullscreen() {
		disarmFirstClickFullscreen();
		if (!launchFullscreen())
			return;
		const hint = $('capture-hint');
		armedFullscreen = {hint: hint ? hint.textContent : ''};
		if (hint)
			hint.textContent = 'Click to go fullscreen';
		document.body.classList.add('fullscreen-wanted');
	}
	playSurface.addEventListener('click', function () {
		if (!armedFullscreen)
			return;
		disarmFirstClickFullscreen();
		if (launchFullscreen())
			gestureSetup(true);
	}, true);
	function audioSetup() {
		try {
			const Ctx = window.AudioContext || window.webkitAudioContext;
			if (Ctx) {
				window.dxxLaunchAudio = new Ctx();
				window.dxxLaunchAudio.resume().catch(function () {});
			}
		} catch (e) {}
	}

	// Without game data, Start opens the Game Data modal instead of fetching anything behind the player's back.
	function start(fullscreen, join, name, room) {
		if (importing) {
			setPilotStatus('Wait for the pilot import to finish before starting.', 'err');
			return;
		}
		withCurrentData(function () {
			gestureSetup(fullscreen, room && room.rejoin);
			bootAfterGesture(join, name, room);
		}, room && room.rejoin);
	}

	// Boots straight into a server URL once the gesture setup has run.  name is the server's display name, which the
	// game's join screen shows instead of an address.  room identifies the gateway room, so a finished match can
	// return this player to the persistent post-game lobby.
	function bootAfterGesture(join, name, room, armFullscreen) {
		if (importing) {
			showNotice('Wait for the pilot import to finish before launching.', 'Notice');
			return;
		}
		audioSetup();
		const attempt = room && room.rejoin;
		const launchGame = game;
		const launchProfile = ensureProfile();
		whenSettingsReady(function () {
			if (!rejoinIsCurrent(attempt))
				return;
			// A game, callsign or profile switch during the native-settings read
			// must not launch the wrong game (or a profile the player did not
			// choose).
			if (game !== launchGame || currentProfile !== launchProfile) {
				reportSettingsError(new Error('The selected game or pilot changed before the launch could start. Start again.'));
				return;
			}
			// A lobby window still open (Rejoin from the match lobby) gives way to the game only now, so a
			// launch that is refused leaves the player in it.
			if (attempt) {
				// The game now owns fullscreen. Ending the lobby just clears the prompt.
				attempt.fullscreen = null;
				bootRoom = {id: room.id, gatewayRoom: true};
			} else {
				bootRoom = room || null;
			}
			if (lobbyView)
				endLobby('');
			boot({join: join, joinName: name || ''});
			if (armFullscreen && booted)
				armFirstClickFullscreen();
		});
	}

	/* ---- live game -> persistent post-game lobby ---- */

	// While the engine runs in a gateway room, watch its browser entry. When
	// the match ends the room becomes a post-game lobby; reloading into that
	// lobby's invite link shows the summary and keeps the player seated for the
	// next round.
	let bootRoom = null;
	let stopRoomWatch = null;
	// The room whose engine is being left for its lobby.
	let leavingRoom = null;

	function watchBootRoom() {
		const room = bootRoom;
		if (!room || !room.id || !room.gatewayRoom || room === leavingRoom || stopRoomWatch)
			return;
		stopRoomWatch = DxxBrowser.watchListing(room.id, function (s) {
			if (DxxBrowser.isPostGame(s) && bootRoom === room && room !== leavingRoom)
				onEngineExit();
		});
	}

	// A player who leaves a live match lands in the room's lobby window.  The page is reloaded into the room's lobby
	// link (view=lobby opens the window even while the room is live) so the next engine boots in a fresh JavaScript
	// context: the engine cannot be started twice in one page.  The room's state is the only signal: the lobby
	// socket reports it ("playing" while the match runs, "postgame" once it has ended), and the window follows it
	// (see renderLobby).
	function matchLobbyUrl(id) {
		return '/?lobby=' + encodeURIComponent(id) + '&view=lobby';
	}

	// A live listing names the game socket; the room's lobby socket is its sibling.
	function matchLobbyListing(s) {
		const wsUrl = String(s.ws_url || '').replace('/ws/game/', '/ws/lobby/');
		return Object.assign({}, s, {ws_url: wsUrl.indexOf('/ws/lobby/') >= 0 ? wsUrl : '/ws/lobby/' + encodeURIComponent(s.id)});
	}

	// attempt ties a Rejoin launch to its match lobby.
	async function joinServer(s, attempt) {
		if (attempt)
			s = Object.assign({}, s, {room: true, rejoin: attempt});
		if (importing) {
			showNotice('Wait for the pilot import to finish before joining.', 'Join Game');
			return;
		}
		// Choosing a live server supersedes any in-flight protected lobby exchange.
		if (!DxxBrowser.isLobby(s))
			lobbyOpenSeq++;
		if (DxxBrowser.gameKey(s.game) !== game)
			setGame(DxxBrowser.gameKey(s.game) || game);
		// A live match with join-in-progress off is only refused at the gateway for a newcomer; a rostered
		// player must still be able to reclaim a slot.  Ask the gateway, which knows the roster and the live
		// rules, and show its "wait for the next round" message instead of booting into a socket failure.
		// Take the fullscreen gesture before the lookup, unless a Rejoin password prompt needs the launcher.
		if (DxxBrowser.joinWaitSuggested(s)) {
			let taken = null;
			if (!attempt || !s.password_required)
				taken = gestureSetup(launchFullscreen(), attempt);
			let check;
			try {
				check = await DxxBrowser.checkJoin(netDeps(), base, s.id);
			} catch (e) {
				check = {ok: true, unchecked: true};
			}
			if (!rejoinIsCurrent(attempt))
				return;
			if (!check.ok) {
				if (taken)
					leaveFullscreen(taken);
				showNotice(check.error, 'Join Game');
				return;
			}
		}
		// A login-gated server sends the player through Discord first.
		requireVerifiedLogin(s, function () {
			if (!rejoinIsCurrent(attempt))
				return;
			// A lobby invite works before game data is loaded: the lobby has its
			// own retail .zip installer, so a friend never loses their place.
			if (DxxBrowser.isLobby(s)) {
				if (!hasCallsign()) {
					promptCallsign();
					return;
				}
				openLobby(s);
				return;
			}
			// A live game still needs data before the engine can boot.  Validate
			// before anything else so a rejected join never requests fullscreen.
			withCurrentData(function () {
				if (!hasCallsign()) {
					promptCallsign();
					return;
				}
				if (s.password_required) {
					openPassword(s);
					return;
				}
				start(launchFullscreen(), DxxBrowser.joinUrl(s, location, null), s.name, {id: s.id, gatewayRoom: s.room === true, rejoin: attempt});
			}, attempt);
		}, attempt);
	}

	// Exchange the host token or the tab's saved password for a fresh lobby join token.
	// Ignore answers that arrive after a newer room was chosen.
	let lobbyOpenSeq = 0;
	async function openLobby(s) {
		const seq = ++lobbyOpenSeq;
		const hostToken = sessionStore.getItem(hostTokenKey(s.id)) || '';
		if (!s.password_required) {
			openLobbyWindow(s, '', hostToken);
			return;
		}
		if (hostToken) {
			try {
				const res = await DxxBrowser.lobbyHostCall(netDeps(), base, s.id, hostToken, 'POST', '/host-token');
				if (seq !== lobbyOpenSeq)
					return;
				if (res.ok && res.body.token) {
					openLobbyWindow(s, res.body.token, hostToken);
					return;
				}
				if (res.status === 404) {
					closedRoom(s.id, 'That room has closed.');
					return;
				}
				if (res.status === 403)
					sessionStore.removeItem(hostTokenKey(s.id));
			} catch (e) {
				if (seq !== lobbyOpenSeq)
					return;
				/* fall back to the password */
			}
		} else {
			const password = roomPassword(s.id);
			if (password) {
				try {
					const token = await DxxBrowser.authenticate(netDeps(), base, s.id, password);
					if (seq === lobbyOpenSeq)
						openLobbyWindow(s, token, '');
					return;
				} catch (err) {
					if (seq !== lobbyOpenSeq)
						return;
					if (err.status === 404) {
						closedRoom(s.id, 'That room has closed.');
						return;
					}
					if (err.status === 401 || err.status === 403)
						saveRoomPassword(s.id, '');
				}
			}
		}
		// The destination is the lobby even when the listing is a live match (the match-in-progress window).
		openPassword(s, true);
	}

	// A server or room marked require_login needs a verified account.  Anonymous
	// players are sent to the OAuth start page and returned to this URL.
	function requireVerifiedLogin(s, proceed, attempt) {
		if (!s.require_login)
			return proceed();
		fetch('/auth/session', {cache: 'no-store'}).then(function (r) { return r.json(); }).then(function (st) {
			if (!rejoinIsCurrent(attempt))
				return;
			if (st && st.verified)
				return proceed();
			showNotice('This game requires a verified Discord login. Redirecting to sign in...', 'Join Game');
			location.href = '/auth/discord/login?next=' + encodeURIComponent(location.pathname + location.search);
		}).catch(proceed);
	}

	/* ---- join passwords & Create Game ---- */

	let pendingServer = null;
	// A lobby invite that is waiting for the callsign modal to be answered.
	let pendingInvite = null;

	function netDeps() {
		return {fetch: window.fetch.bind(window)};
	}

	function setFormError(id, message) {
		$(id).textContent = message;
	}

	// Fullscreen and keyboard lock are released when a join or start does not happen.  Password and Create
	// requests take them only once the server has accepted them, so a refused request never enters fullscreen.
	// request: the one this launch took.  A launch refused after a newer one has taken fullscreen leaves that
	// one alone.  Without it, whatever request is current is released.
	function leaveFullscreen(request) {
		if (request) {
			request.canceled = true;
			releaseDeferredFullscreen();
			if (request.none || fullscreenRequest && fullscreenRequest !== request && !fullscreenRequest.canceled && !fullscreenRequest.rejected)
				return;
		} else if (fullscreenRequest) {
			fullscreenRequest.canceled = true;
		}
		try {
			if (document.fullscreenElement && document.exitFullscreen) {
				const p = document.exitFullscreen();
				if (p && p.catch)
					p.catch(function () {});
			}
		} catch (e) { /* ignore */ }
		try {
			const k = navigator.keyboard;
			if (k && k.unlock)
				k.unlock();
		} catch (e) { /* ignore */ }
	}

	// toLobby: the password is for the room's lobby window, whatever phase the listing shows.
	let pendingToLobby = false;
	function openPassword(s, toLobby) {
		pendingServer = s;
		pendingToLobby = !!toLobby;
		$('pw-server').textContent = s.name + ' is password protected.';
		$('pw-input').value = '';
		$('pw-submit').disabled = false;
		setFormError('pw-error', '');
		openModal('password-modal');
		$('pw-input').focus();
	}

	function canRejoinMatch(lobby) {
		return lobby && (lobby.phase === 'starting' || lobby.phase === 'playing');
	}

	function rejoinIsCurrent(attempt) {
		return !attempt || lobbyView === attempt.lobby && canRejoinMatch(lobbyView) && lobbyView.rejoin === attempt;
	}

	// Leaving the playing phase or dismissing its password prompt cancels the entire attempt.
	function cancelRejoin(lobby) {
		const attempt = lobby.rejoin;
		if (!attempt)
			return;
		lobby.rejoin = null;
		if (attempt.fullscreen) {
			attempt.fullscreen.canceled = true;
			if (attempt.fullscreen === fullscreenRequest)
				leaveFullscreen();
		}
		if (pendingServer && pendingServer.rejoin === attempt) {
			pendingServer = null;
			$('pw-input').value = '';
			$('pw-submit').disabled = false;
			$('password-modal').hidden = true;
		}
	}

	async function submitPassword(e) {
		e.preventDefault();
		const s = pendingServer;
		if (!s || booted || $('pw-submit').disabled)
			return;
		// The game this join was asked for: the answer boots only while it is still the selected game.
		const reqGame = game;
		const password = $('pw-input').value;
		if (!password) {
			setFormError('pw-error', 'Enter the server password.');
			return;
		}
		const targetLobby = pendingToLobby || DxxBrowser.isLobby(s);
		const attempt = s.rejoin;
		const ready = targetLobby || (dataIsCurrent() ? dataReady : await currentDataReady());
		if (!rejoinIsCurrent(attempt) || pendingServer !== s || $('pw-submit').disabled)
			return;
		if (!ready) {
			setFormError('pw-error', 'Game data is missing; load it from Game Data first.');
			return;
		}
		$('pw-submit').disabled = true;
		try {
			const token = await DxxBrowser.authenticate(netDeps(), base, s.id, password);
			// A Rejoin prompt belongs to its lobby's "playing" phase; a late answer after post-game or closure is dropped.
			if (!rejoinIsCurrent(attempt) || attempt && pendingServer !== s)
				return;
			if (!targetLobby && !(await dataStillReady(reqGame, attempt)))
				return;
			// Dismissing the prompt or a phase change during the data check cancels the pending Rejoin.
			if (!rejoinIsCurrent(attempt) || attempt && pendingServer !== s)
				return;
			if (targetLobby || s.room === true)
				saveRoomPassword(s.id, password);
			$('pw-input').value = '';
			if (!attempt)
				pendingServer = null;
			if (targetLobby) {
				closeModals();
				openLobbyWindow(s, token, sessionStore.getItem(hostTokenKey(s.id)) || '');
			} else {
				// Only an accepted password boots the game, so fullscreen waits for it: a wrong password never flashes it.
				gestureSetup(launchFullscreen(), attempt);
				bootAfterGesture(DxxBrowser.joinUrl(s, location, token), s.name, {id: s.id, gatewayRoom: s.room === true, rejoin: attempt});
			}
		} catch (err) {
			if (!rejoinIsCurrent(attempt) || attempt && pendingServer !== s)
				return;
			if (targetLobby || s.room === true) {
				if (err.status === 404) {
					pendingServer = null;
					$('pw-input').value = '';
					$('password-modal').hidden = true;
					closedRoom(s.id, 'That room has closed.');
					return;
				}
				if (err.status === 401 || err.status === 403)
					saveRoomPassword(s.id, '');
			}
			leaveFullscreen();
			setFormError('pw-error', err && err.message || String(err));
		} finally {
			if (pendingServer === s || !pendingServer)
				$('pw-submit').disabled = false;
		}
	}

	const MODE_LABELS = {anarchy: 'Anarchy', team_anarchy: 'Team Anarchy', coop: 'Cooperative',
		capture_flag: 'Capture the Flag', hoard: 'Hoard'};
	const ROOM_PLAYERS = [2, 3, 4, 5, 6, 7, 8];

	/* ---- interactive map preview: Create Game, the lobby's Level Viewer and Server Browser ---- */

	// The three views share one cached level loader, so switching between the
	// Create Game form and a lobby socket state never re-downloads a map.
	const STATIC_PREVIEW_IDS = {
		cg: {canvas: 'cg-map-canvas', status: 'cg-map-status', legend: 'cg-map-legend',
			reset: 'cg-map-reset', legendToggle: 'cg-map-legend-toggle', title: 'cg-map-title'},
		lb: {canvas: 'lb-map-canvas'},
		lv: {canvas: 'lv-map-canvas', status: 'lv-map-status', legend: 'lv-map-legend',
			reset: 'lv-map-reset', legendToggle: 'lv-map-legend-toggle', title: 'lv-map-title'},
	};
	const previewControllers = new Map();
	const previewRequests = new Map();
	const previewTokens = new Map();
	const serverPreviewViews = new Map();
	let levelLoader = null;

	// The preview scripts are loaded before shell.js, but a deployment that
	// fails to serve them must still render Create Game, the Lobby and the
	// Server Browser: a missing preview degrades to a status line instead of a
	// ReferenceError taking down the surrounding UI.
	function previewAvailable() {
		return typeof DxxMapParser !== 'undefined' && DxxMapParser &&
			typeof DxxMapPreview !== 'undefined' && DxxMapPreview;
	}

	function unavailablePreview(elements, message) {
		function say() {
			if (elements.status) {
				elements.status.textContent = message;
				elements.status.hidden = false;
			}
		}
		if (elements.canvas)
			elements.canvas.hidden = true;
		if (elements.legend)
			elements.legend.hidden = true;
		say();
		return {
			dispose: function () {},
			setBusy: function () { say(); },
			setLevel: function () {},
			setMessage: function () { say(); },
			getView: function () { return null; },
		};
	}

	function mapLoader() {
		if (!levelLoader && typeof DxxMapParser !== 'undefined' && DxxMapParser) {
			levelLoader = DxxMapParser.createLevelLoader({
				base: base,
				fetch: function (url, init) { return window.fetch(url, init); },
				indexedDB: function () { return window.indexedDB; },
			});
		}
		return levelLoader;
	}

	// The powerup totals panel left of a map preview (the Level Viewer's and Create Game's).  Each remembers the last
	// level or message so a reopened window, whose same-level request is not repeated, repaints.
	const POWERUP_PANELS = {
		lv: {box: 'lv-powerups-inner', isOpen: function () { return levelViewOpen; },
			state: {level: null, message: 'Loading map preview...', error: false}},
		cg: {box: 'cg-powerups-inner', isOpen: function () { return !$('create-modal').hidden; },
			state: {level: null, message: 'Choose a map to preview it.', error: false}},
	};

	function renderPowerupPanel(kind, open) {
		const panel = POWERUP_PANELS[kind];
		const box = panel && $(panel.box);
		if (!box)
			return;
		box.textContent = '';
		if (open === undefined)
			open = panel.isOpen();
		if (!open)
			return;
		const state = panel.state;
		const title = document.createElement('h3');
		title.className = 'lv-powerups-title';
		title.textContent = 'Powerups';
		box.appendChild(title);
		const note = function (text, err) {
			const p = document.createElement('p');
			p.className = 'lv-powerups-note' + (err ? ' err' : '');
			p.textContent = text;
			box.appendChild(p);
		};
		if (!state.level || typeof DxxMapParser === 'undefined' || !DxxMapParser.summarizePowerups)
			return note(state.message, state.error);
		const summary = DxxMapParser.summarizePowerups(state.level);
		if (!summary.total)
			return note('No powerups');
		const list = document.createElement('ul');
		list.className = 'lv-powerups-list';
		for (const group of summary.groups) {
			for (const row of group.rows) {
				const li = document.createElement('li');
				li.className = 'map-preview-legend-item lv-powerup-row';
				li.dataset.key = group.key;
				const name = document.createElement('span');
				name.textContent = row.label;
				const count = document.createElement('span');
				count.textContent = String(row.count);
				li.appendChild(name);
				li.appendChild(count);
				list.appendChild(li);
			}
		}
		box.appendChild(list);
		const total = document.createElement('p');
		total.className = 'lv-powerups-total';
		total.textContent = 'Total ' + summary.total;
		box.appendChild(total);
	}

	function setPowerupPanel(kind, level, message, error) {
		const panel = POWERUP_PANELS[kind];
		if (!panel)
			return;
		panel.state.level = level;
		panel.state.message = message;
		panel.state.error = !!error;
		renderPowerupPanel(kind);
	}

	function attachPreview(kind, elements, view, keepView) {
		const existing = previewControllers.get(kind);
		if (existing)
			existing.dispose();
		const controller = previewAvailable()
			? DxxMapPreview.create(Object.assign({view: view, keepView: !!keepView}, elements))
			: unavailablePreview(elements, 'Map preview unavailable; the preview scripts did not load.');
		previewControllers.set(kind, controller);
		return controller;
	}

	// The Create Game and Lobby previews live in the page; create theirs lazily.
	function staticPreview(kind) {
		const existing = previewControllers.get(kind);
		if (existing)
			return existing;
		const ids = STATIC_PREVIEW_IDS[kind];
		const elements = {};
		for (const key of Object.keys(ids))
			elements[key] = $(ids[key]);
		// The lobby thumbnail renders at exactly 300x200 buffer pixels, whatever the display's pixel ratio.
		if (kind === 'lb')
			elements.devicePixelRatio = 1;
		if (kind === 'lb')
			elements.still = true;
		return attachPreview(kind, elements);
	}

	/*
	 * Loads (or reuses) the level for `request` and shows it in the preview
	 * `kind` owns.  A newer request for the same preview cancels the older one,
	 * so a host switching maps quickly never shows a stale level.
	 */
	function refreshPreview(kind, request) {
		const controller = previewControllers.get(kind);
		if (!controller)
			return;
		const level = Math.max(1, Number(request.level) || 1);
		const key = [request.game, request.mission || '', level].join('|');
		const current = previewRequests.get(kind);
		// The same level is already loading or shown: leave the in-flight request's token alone, or its result
		// would be dropped as stale and the preview would stay on "Loading" forever.
		if (current && current.key === key)
			return;
		const token = (previewTokens.get(kind) || 0) + 1;
		previewTokens.set(kind, token);
		previewRequests.set(kind, {key: key, token: token});
		const title = request.title || request.mission || 'the built-in campaign';
		const loader = mapLoader();
		if (!loader) {
			controller.setMessage('Map preview unavailable; the preview scripts did not load.', 'error');
			setPowerupPanel(kind, null, 'Map preview unavailable.', true);
			return;
		}
		const busy = 'Loading ' + title + (level > 1 ? ' level ' + level : '') + '...';
		controller.setBusy(busy);
		setPowerupPanel(kind, null, busy, false);
		loader.load({game: request.game, mission: request.mission || '', level: level}).then(function (parsed) {
			if (previewTokens.get(kind) !== token)
				return;
			controller.setLevel(parsed);
			setPowerupPanel(kind, parsed, '', false);
		}, function (error) {
			if (previewTokens.get(kind) !== token)
				return;
			const message = error && error.message || 'This map could not be previewed.';
			controller.setMessage(message, 'error');
			setPowerupPanel(kind, null, message, true);
		});
	}

	// Re-reads the Create Game and Lobby previews after the game data changes.
	// The Server Browser's drawers are rebuilt by its own render pass.
	function refreshVisiblePreviews() {
		if (levelLoader)
			levelLoader.invalidate();
		previewRequests.clear();
		if (previewControllers.has('cg'))
			refreshCreatePreview();
		if (lobbyView && lobbyView.state && previewControllers.has('lb'))
			refreshLobbyPreview(lobbyView.state);
		if (levelViewOpen && lobbyView && lobbyView.state)
			refreshLevelView(lobbyView.state);
	}

	function missionTitleFor(select) {
		const value = $(select).value || '';
		const option = Array.from($(select).options).find(function (o) { return o.value === value; });
		return option ? option.text : 'Built-in Campaign';
	}

	function createPreviewRequest() {
		return {game: game, mission: $('cg-mission').value || '',
			level: Number($('cg-level').value) || 1, title: missionTitleFor('cg-mission')};
	}

	function refreshCreatePreview() {
		staticPreview('cg');
		refreshPreview('cg', createPreviewRequest());
	}

	// The lobby's View Level window: the interactive map preview of the lobby's current mission and level.  It opens over
	// the lobby, so its X, Esc and Okay close only it.
	let levelViewOpen = false;

	function refreshLobbyPreview(st) {
		staticPreview('lb');
		refreshPreview('lb', {game: DxxBrowser.gameKey(st.game) || game, mission: st.mission || '',
			level: Number(st.level) || 1, title: st.mission_title || st.mission || 'Built-in Campaign'});
	}

	function refreshLevelView(st) {
		staticPreview('lv');
		refreshPreview('lv', {game: DxxBrowser.gameKey(st.game) || game, mission: st.mission || '',
			level: Number(st.level) || 1, title: st.mission_title || st.mission || 'Built-in Campaign'});
	}

	function openLevelView() {
		const st = lobbyView && lobbyView.state;
		if (!st)
			return;
		levelViewOpen = true;
		$('level-modal').hidden = false;
		refreshLevelView(st);
		renderPowerupPanel('lv', true);
		// The preview now has its displayed size: sync the canvas buffer before the ResizeObserver's first tick.
		const preview = previewControllers.get('lv');
		if (preview && typeof preview.render === 'function')
			preview.render();
	}

	function closeLevelView() {
		levelViewOpen = false;
		$('level-modal').hidden = true;
		renderPowerupPanel('lv', false);
	}

	// The Server Browser details row carries its own preview, with the view the
	// player last chose for that server so polling the list does not reset it.
	function serverPreview(s, td) {
		const box = document.createElement('div');
		box.className = 'map-preview server-map-preview';
		const head = document.createElement('div');
		head.className = 'map-preview-head';
		const heading = document.createElement('span');
		heading.className = 'map-preview-title';
		heading.textContent = 'Map Preview';
		const tools = document.createElement('div');
		tools.className = 'map-preview-tools';
		const legendLabel = document.createElement('label');
		legendLabel.className = 'map-preview-legend-toggle';
		const legendToggle = document.createElement('input');
		legendToggle.type = 'checkbox';
		legendToggle.checked = false;
		const legendText = document.createElement('span');
		legendText.textContent = 'Legend';
		legendLabel.appendChild(legendToggle);
		legendLabel.appendChild(legendText);
		const reset = document.createElement('button');
		reset.type = 'button';
		reset.className = 'map-preview-reset';
		reset.textContent = 'Reset View';
		tools.appendChild(legendLabel);
		tools.appendChild(reset);
		head.appendChild(heading);
		head.appendChild(tools);
		const previewCanvas = document.createElement('canvas');
		previewCanvas.className = 'map-preview-canvas';
		previewCanvas.width = 520;
		previewCanvas.height = 280;
		previewCanvas.tabIndex = 0;
		previewCanvas.setAttribute('aria-label', 'Interactive 3D automap preview for ' + s.name);
		const status = document.createElement('p');
		status.className = 'map-preview-status';
		status.textContent = 'Loading map preview...';
		const legend = document.createElement('ul');
		legend.className = 'map-preview-legend';
		legend.hidden = true;
		box.appendChild(head);
		box.appendChild(previewCanvas);
		box.appendChild(status);
		box.appendChild(legend);
		td.appendChild(box);
		const kind = 'server:' + s.id;
		const controller = attachPreview(kind, {canvas: previewCanvas, status: status, legend: legend,
			reset: reset, legendToggle: legendToggle, title: heading}, serverPreviewViews.get(s.id), true);
		refreshPreview(kind, {game: DxxBrowser.gameKey(s.game) || game, mission: s.mission || '',
			level: Number(s.level) || 1, title: s.mission_title || s.mission || 'Built-in Campaign'});
		return controller;
	}

	function roomOptions() {
		const opts = (webConfig.rooms && webConfig.rooms[game]) || {};
		return Object.assign({modes: [], missions: [], default_levels: 1}, opts, {missions: Array.isArray(opts.missions) ? opts.missions : []});
	}

	const PACK_LABELS = {default: 'Default', retail: 'Retail', allmissions: 'All Missions', ranger: 'Ranger Missions'};

	function packLabel(pack) {
		if (PACK_LABELS[pack])
			return PACK_LABELS[pack];
		const s = String(pack || '');
		return s ? s.charAt(0).toUpperCase() + s.slice(1) : 'Other';
	}

	// Packs present in this game's catalog, with the fixed Default/Retail/All
	// selector first and deployment-defined tags after it.  "All" is a view,
	// not a mission tag.
	function missionPackOptions() {
		const extra = [];
		for (const m of roomOptions().missions) {
			const p = m.pack || 'default';
			if (p !== 'default' && p !== 'retail' && !extra.includes(p))
				extra.push(p);
		}
		extra.sort();
		return [['Default', 'default'], ['Retail', 'retail'], ['All', 'all']]
			.concat(extra.map(function (p) { return [packLabel(p), p]; }));
	}

	function fillPackSelect(select) {
		fillSelect(select, missionPackOptions());
		if (!select.value)
			select.value = 'default';
	}

	// The missions a pack/search filter shows.  The built-in campaign is
	// always offered: it is the stock retail mission, and it must stay one
	// click away whichever pack is selected.
	function missionPairs(pack, search) {
		const opts = roomOptions();
		const q = String(search || '').trim().toLowerCase();
		const builtin = opts.default_mission || 'Built-in Campaign';
		const pairs = [];
		if (!q || builtin.toLowerCase().indexOf(q) >= 0)
			pairs.push([builtin, '']);
		const found = [];
		for (const m of opts.missions) {
			const p = m.pack || 'default';
			if (pack !== 'all' && p !== pack)
				continue;
			if (q && (String(m.title || '').toLowerCase().indexOf(q) < 0 && String(m.slug || '').toLowerCase().indexOf(q) < 0))
				continue;
			found.push([m.title || m.slug, m.slug]);
		}
		// Alphabetical by name (digits in order, case ignored), after the built-in campaign.
		found.sort(function (a, b) { return a[0].localeCompare(b[0], undefined, {numeric: true, sensitivity: 'base'}); });
		return pairs.concat(found);
	}

	// Repopulates a Map / Mission select from its pack and search controls,
	// keeping `selected` when it is still visible.
	function fillMissionSelect(selectId, packId, searchId, selected) {
		const pairs = missionPairs($(packId).value || 'default', $(searchId).value);
		fillSelect($(selectId), pairs);
		const values = pairs.map(function (p) { return p[1]; });
		$(selectId).value = values.indexOf(selected) >= 0 ? selected : (values.length ? values[0] : '');
	}

	// The Map / Mission choice: the built-in campaign is the empty value, and the others are catalog slugs.
	function missionFor(id) {
		const opts = roomOptions();
		const slug = $(id).value;
		const found = opts.missions.find(function (m) { return m.slug === slug; });
		return slug ? (found || {levels: 1}) : {levels: opts.default_levels || 1};
	}

	function selectedMission() {
		return missionFor('cg-mission');
	}

	// Starting Level runs 1 to the chosen mission's levels; a one-level mission hides the picker.
	function updateLevels() {
		const levels = Math.max(1, selectedMission().levels | 0);
		fillSelect($('cg-level'), Array.from({length: levels}, function (_, i) { return ['Level ' + (i + 1), String(i + 1)]; }));
		$('cg-level').value = '1';
		$('cg-level-row').hidden = levels <= 1;
		refreshCreatePreview();
	}

	function supportsInvincibleReactor(mode) {
		return mode === 'anarchy' || mode === 'team_anarchy' || mode === 'capture_flag';
	}

	// An anarchy-only mission cannot run Cooperative: that option is disabled, and a
	// Cooperative choice falls back to Anarchy.
	function updateModes() {
		const select = $('cg-mode');
		const coop = Array.from(select.options).find(function (o) { return o.value === 'coop'; });
		if (coop) {
			const anarchyOnly = !!selectedMission().anarchy_only;
			coop.disabled = anarchyOnly;
			if (anarchyOnly && select.value === 'coop')
				select.value = 'anarchy';
		}
		$('cg-teamdamage-row').hidden = !DxxBrowser.isTeamMode(select.value);
		$('cg-reactorinvul-row').hidden = !supportsInvincibleReactor(select.value);
	}

	// Create Game is offered only when the gateway lists rooms for this game.
	function updateCreateButton() {
		$('btn-create').hidden = !(webConfig.rooms_enabled && roomOptions().modes.length);
	}

	function fillSelect(select, pairs) {
		while (select.options.length)
			select.remove(0);
		for (const [label, value] of pairs)
			select.add(new Option(label, value));
	}

	function openCreate() {
		if (importing) {
			showNotice('Wait for the pilot import to finish before creating a game.', 'Create Game');
			return;
		}
		if (!roomOptions().browser_retail) {
			openDataModal('This game server uses shareware data. The browser shell requires retail game data and cannot join a shareware-backed server.');
			return;
		}
		withCurrentData(function () {
			if (!hasCallsign())
				promptCallsign();
			else
				showCreateForm();
		});
	}

	// The pilot's callsign names the game unless the host types something else; the field's 32-character limit applies.
	function defaultServerName() {
		const cs = callsign();
		return (cs ? cs + "'s Game" : '').slice(0, 32);
	}

	// The Create Game window doubles as the host's lobby editor: the same form, filled from the lobby, saved with a
	// PATCH.  The name and "wait in lobby" belong to creation, so they are locked or hidden while editing.
	let editingLobby = null;
	let autoTeamKillGoal = false;

	function setEditMode(on) {
		$('create-modal').classList.toggle('editing', on);
		$('cg-title').textContent = on ? 'Edit Game' : 'Create Game';
		$('cg-submit').textContent = on ? 'Save' : 'Create';
		$('cg-name').disabled = on;
		$('cg-lobby-row').hidden = on;
		$('cg-password').placeholder = on ? 'Leave blank to keep the current password' : '';
	}

	function closeEditGame() {
		editingLobby = null;
		setEditMode(false);
		$('create-modal').hidden = true;
		setFormError('cg-error', '');
		renderPowerupPanel('cg', false);
	}

	function openEditGame() {
		const lobby = lobbyView;
		const st = lobby && lobby.state;
		if (!lobby || !lobby.isHost || !st)
			return;
		const opts = roomOptions();
		editingLobby = lobby;
		setEditMode(true);
		fillPackSelect($('cg-pack'));
		const current = opts.missions.find(function (m) { return m.slug === st.mission; });
		$('cg-pack').value = current ? (current.pack || 'default') : 'default';
		$('cg-mission-search').value = '';
		fillMissionSelect('cg-mission', 'cg-pack', 'cg-mission-search', st.mission || '');
		updateLevels();
		$('cg-level').value = String(st.level);
		refreshCreatePreview();
		fillSelect($('cg-mode'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
		$('cg-mode').value = st.mode;
		updateModes();
		fillSelect($('cg-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
		$('cg-players').value = String(st.max_players);
		$('cg-name').value = st.name;
		$('cg-kills').value = String(st.kill_goal);
		autoTeamKillGoal = false;
		$('cg-time').value = String(st.time_limit);
		$('cg-password').value = '';
		$('cg-joinprogress').checked = st.allow_join_in_progress !== false;
		$('cg-teamdamage').checked = st.team_damage !== false;
		$('cg-reactorinvul').checked = !!st.reactor_invincible;
		$('cg-unlisted').checked = !!st.unlisted;
		$('cg-login-row').hidden = true;
		setFormError('cg-error', '');
		$('create-modal').hidden = false;
		renderPowerupPanel('cg', true);
	}

	// Saves the edited game: one PATCH carries the map, level and every setting the gateway lets a host change.
	async function submitEdit() {
		const lobby = editingLobby;
		if (!lobby || lobbyView !== lobby || !lobby.isHost) {
			closeEditGame();
			return;
		}
		const body = {mission: $('cg-mission').value, level: Number($('cg-level').value) || 1, mode: $('cg-mode').value,
			kill_goal: Number($('cg-kills').value), time_limit: Number($('cg-time').value), max_players: Number($('cg-players').value),
			allow_join_in_progress: $('cg-joinprogress').checked, team_damage: $('cg-teamdamage').checked, unlisted: $('cg-unlisted').checked};
		body.reactor_invincible = $('cg-reactorinvul').checked;
		if ($('cg-password').value)
			body.password = $('cg-password').value;
		$('cg-submit').disabled = true;
		setFormError('cg-error', '');
		try {
			const res = await DxxBrowser.lobbyHostCall(netDeps(), base, lobby.id, lobby.hostToken, 'PATCH', '', body);
			if (!res.ok) {
				setFormError('cg-error', res.body.error || 'The gateway refused that (HTTP ' + res.status + ').');
				return;
			}
			$('cg-password').value = '';
			if (lobbyView === lobby) {
				lobby.state = res.body;
				closeEditGame();
				renderLobby();
			}
		} catch (err) {
			setFormError('cg-error', err && err.message || String(err));
		} finally {
			$('cg-submit').disabled = false;
		}
	}

	// A new game starts on Athena (Descent 1's "athena", Descent 2's "athena2") when the catalog has it, else the built-in campaign.
	const DEFAULT_MISSION = {d1: 'athena', d2: 'athena2'};

	function showCreateForm() {
		const opts = roomOptions();
		editingLobby = null;
		setEditMode(false);
		fillPackSelect($('cg-pack'));
		const athena = opts.missions.find(function (m) { return m.slug === DEFAULT_MISSION[game]; });
		$('cg-pack').value = athena ? (athena.pack || 'default') : 'default';
		$('cg-mission-search').value = '';
		fillMissionSelect('cg-mission', 'cg-pack', 'cg-mission-search', athena ? athena.slug : '');
		updateLevels();
		fillSelect($('cg-mode'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
		updateModes();
		fillSelect($('cg-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
		$('cg-players').value = '8';
		$('cg-name').value = defaultServerName();
		$('cg-kills').value = '20';
		autoTeamKillGoal = false;
		$('cg-time').value = '0';
		$('cg-password').value = '';
		$('cg-joinprogress').checked = true;
		$('cg-teamdamage').checked = true;
		$('cg-reactorinvul').checked = false;
		$('cg-unlisted').checked = false;
		$('cg-login').checked = false;
		$('cg-login-row').hidden = !webConfig.login_enabled;
		setFormError('cg-error', '');
		openModal('create-modal');
		renderPowerupPanel('cg', true);
		// The preview now has its displayed size: sync the canvas buffer before the ResizeObserver's first tick.
		const preview = previewControllers.get('cg');
		if (preview && typeof preview.render === 'function')
			preview.render();
		// Select the default name so the first keystroke replaces it; it stays editable.
		const nameInput = $('cg-name');
		nameInput.focus();
		if (typeof nameInput.select === 'function')
			nameInput.select();
	}

	async function submitCreate(e) {
		e.preventDefault();
		if (booted)
			return;
		if (editingLobby)
			return submitEdit();
		// The same callsign rule as joining: a room is made for a named pilot.
		const cs = checkCallsign(store.getItem('dxx.callsign') || '');
		if (!cs.ok) {
			setFormError('cg-error', cs.message);
			$('s-callsign').focus();
			return;
		}
		const name = $('cg-name').value.trim();
		if (name.length < 2 || name.length > 32) {
			setFormError('cg-error', 'Server name must be 2 to 32 characters.');
			return;
		}
		if (!(dataIsCurrent() ? dataReady : await currentDataReady())) {
			setFormError('cg-error', 'Game data is missing; load it from Game Data first.');
			return;
		}
		// The game this room is for: the answer boots only while it is still the selected game.
		const reqGame = game;
		const req = {game: reqGame, name: name, mode: $('cg-mode').value, mission: $('cg-mission').value, level: Number($('cg-level').value),
			max_players: Number($('cg-players').value),
			kill_goal: Number($('cg-kills').value), time_limit: Number($('cg-time').value), password: $('cg-password').value,
			wait_in_lobby: $('cg-lobby').checked, allow_join_in_progress: $('cg-joinprogress').checked, team_damage: $('cg-teamdamage').checked};
		if (!$('cg-reactorinvul-row').hidden)
			req.reactor_invincible = $('cg-reactorinvul').checked;
		if ($('cg-unlisted').checked)
			req.unlisted = true;
		if (!$('cg-login-row').hidden && $('cg-login').checked)
			req.require_login = true;
		$('cg-submit').disabled = true;
		setFormError('cg-error', req.wait_in_lobby ? 'Opening the lobby...' : 'Starting your game... this takes a few seconds.');
		try {
			const room = await DxxBrowser.createRoom(netDeps(), base, req);
			if (!(await dataStillReady(reqGame)))
				return;
			$('cg-password').value = '';
			if (room.host_token)
				sessionStore.setItem(hostTokenKey(room.id), room.host_token);
			if (room.lobby) {
				closeModals();
				openLobbyWindow(room, room.token, room.host_token);
			} else {
				if (room.invite_url)
					showNotice('Unlisted game. Share this invite link: ' + room.invite_url, 'Create Game');
				// Fullscreen waits for the room to exist, so a refused create never flashes it.  A lobby takes none: its host's Start click does.
				gestureSetup(launchFullscreen());
				bootAfterGesture(DxxBrowser.joinUrl({ws_url: room.ws_url}, location, room.token), room.name, {id: room.id, gatewayRoom: true});
			}
		} catch (err) {
			leaveFullscreen();
			setFormError('cg-error', err && err.message || String(err));
		} finally {
			$('cg-submit').disabled = false;
		}
	}

	/* ---- staging lobby ---- */

	// The lobby window this page shows, if any.  While it is open, its socket is the only game connection, and the
	// engine has not booted.  The host's Start (or the server's starting event) leaves the lobby and boots.
	function clearLobbyLink() {
		try { history.replaceState(null, '', '/'); } catch (e) { /* no history API */ }
	}

	function closedRoom(id, message) {
		saveRoomPassword(id, '');
		if (lobbyView && lobbyView.id === id) {
			endLobby(message, 2);
			return;
		}
		showNotice(message, 'Lobby');
		clearLobbyLink();
	}

	// Opens the lobby window on a room: a listing (or create reply) with id, name and ws_url.  token is the join
	// token for a passworded lobby; hostToken is only known to the creator, and makes this window the host's.
	// The lobby has no game data loader of its own, so a player without retail data is sent to Game Data first.
	function openLobbyWindow(room, token, hostToken) {
		whenDataCurrent(function (ready) {
			if (!ready)
				openNeedData();
			else
				showLobbyWindow(room, token, hostToken);
		});
	}

	function showLobbyWindow(room, token, hostToken) {
		lobbyOpenSeq++;
		endLobby('');
		const lobby = {id: room.id, name: room.name, ws_url: room.ws_url, token: token || '', hostToken: hostToken || '',
			callsign: callsign(), reqGame: game, state: null, ws: null, seen: false, isHost: false};
		lobbyView = lobby;
		rememberRoom(room.id);
		for (const id of ['lb-start', 'lb-cancel', 'lb-edit', 'lb-rejoin', 'lb-invite-row'])
			$(id).hidden = true;
		$('lb-roster').textContent = '';
		$('lb-roster').hidden = false;
		$('lb-teams').hidden = true;
		$('lb-wait').hidden = false;
		$('lb-wait').textContent = 'Connecting to the room...';
		$('lb-leave').hidden = false;
		$('lb-start').disabled = false;
		$('lb-chat-log').textContent = '';
		setFormError('lb-error', '');
		$('lobby-modal').hidden = false;
		connectLobby(lobby);
		renderLobby();
	}

	function connectLobby(lobby) {
		const ws = new WebSocket(DxxBrowser.lobbyUrl({ws_url: lobby.ws_url}, location, lobby.callsign, lobby.token));
		lobby.ws = ws;
		ws.onopen = function () {
			// The creator claims the host role over this socket; the token never goes in a URL.
			if (lobby.hostToken)
				ws.send(JSON.stringify({type: 'auth', host_token: lobby.hostToken}));
		};
		ws.onmessage = function (e) {
			if (lobby === lobbyView)
				lobbyEvent(lobby, e.data);
		};
		ws.onclose = function () {
			if (lobby === lobbyView) {
				// The browser does not expose the HTTP status of a refused handshake.
				if (!lobby.seen)
					saveRoomPassword(lobby.id, '');
				// A reload during the spawn window is refused ("the game is starting"): wait for the match instead.
				if (!lobby.seen && resumeLobbyId === lobby.id) {
					resumeLobbyId = null;
					resumeRememberedRoom(8);
				}
				if (lobby.closing)
					return;
				endLobby(lobby.seen ? 'The lobby connection closed.' : 'Could not join the lobby.', 2);
			}
		};
	}

	function lobbyEvent(lobby, raw) {
		let ev;
		try {
			ev = JSON.parse(raw);
		} catch (e) {
			return;
		}
		if (ev.type === 'state') {
			// The first state is the roster the member walked into, not arrivals.
			if (lobby.seen)
				playRosterSounds(lobby, lobby.state, ev);
			lobby.seen = true;
			lobby.state = ev;
			lobby.switchPending = false;
			lobby.teamRejected = false;
			renderLobby();
		} else if (ev.type === 'chat_history') {
			const log = $('lb-chat-log');
			log.textContent = '';
			for (const line of ev.messages)
				appendChat(log, line);
			log.scrollTop = log.scrollHeight;
		} else if (ev.type === 'chat') {
			const log = $('lb-chat-log');
			const nearBottom = log.scrollHeight - log.clientHeight - log.scrollTop <= 24;
			appendChat(log, ev);
			if (nearBottom)
				log.scrollTop = log.scrollHeight;
			// A countdown line carries its own sound instead of the chat blip; history replays never sound.
			if (ev.cue === 'presence') {
				// Joins and leaves sound from the roster diff, so the line itself is silent.
			} else if (ev.cue === 'countdown')
				playLobbySound('countdown');
			else if (ev.cue === 'go') {
				playLobbySound('game_start');
				// The start is committed: Cancel no longer applies while the server spawns.
				lobby.launching = true;
				renderLobby();
			} else if (ev.cue === 'summary' || (ev.text === 'Game is starting...' && !ev.from)) {
				// The countdown intro and the post-game results are silent system lines.
			} else
				playLobbySound('chat1');
		} else if (ev.type === 'host_token') {
			lobby.hostToken = ev.token;
			// A promoted host keeps the room's host token for the return to the lobby.
			if (ev.token)
				sessionStore.setItem(hostTokenKey(lobby.id), ev.token);
			renderLobby();
		} else if (ev.type === 'error') {
			// The gateway refused the host token: it is stale (the host was replaced), so stop treating this member as host.
			if (ev.code === 'bad_host_token')
				dropHostToken(lobby);
			setFormError('lb-error', ev.message);
			if (lobby.switchPending) {
				lobby.switchPending = false;
				lobby.teamRejected = true;
				renderLobby();
				return;
			}
			// A start that failed after the countdown leaves the lobby as it was.
			if (lobby.launching)
				releaseStart(lobby);
		} else if (ev.type === 'starting')
			startedLobby(lobby, ev);
		else if (ev.type === 'kicked' || ev.type === 'closed') {
			if (ev.type === 'closed')
				saveRoomPassword(lobby.id, '');
			forgetRoom();
			endLobby('');
			showLobbyNotice(ev.message);
		}
	}

	// The lobby ended on this member (kicked, or the room closed): say why in a modal, not a toast.
	// Shows a shell (out-of-game) notice on top of whatever is open: other modals stay in place, and only the notice is
	// dismissed.  A second notice replaces the text of the open one.
	function showNotice(message, heading) {
		const h = String(heading || 'Notice');
		$('notice-title').textContent = h;
		$('notice-modal').setAttribute('aria-label', h);
		$('notice-text').textContent = String(message || '');
		$('notice-modal').hidden = false;
	}

	function showLobbyNotice(message) {
		showNotice(message, 'Lobby');
	}

	function closeNotice() {
		$('notice-modal').hidden = true;
	}

	// Forgets a host token the gateway rejected, so no later exit or invite relies on it.
	function dropHostToken(lobby) {
		lobby.hostToken = '';
		lobby.isHost = false;
		sessionStore.removeItem(hostTokenKey(lobby.id));
		renderLobby();
	}

	// Leaves the lobby window: its socket closes and the window hides.  A message, when given, is toasted.
	function endLobby(message, severity) {
		const lobby = lobbyView;
		if (!lobby)
			return;
		lobbyView = null;
		cancelRejoin(lobby);
		if (editingLobby)
			closeEditGame();
		if (levelViewOpen)
			closeLevelView();
		closeLobbySettings();
		$('lobby-modal').hidden = true;
		try {
			if (lobby.ws && lobby.ws.readyState <= 1)
				lobby.ws.close(1000, 'left the lobby');
		} catch (e) { /* already closing */ }
		if (message)
			showNotice(message, 'Lobby');
		// A match lobby reached by leaving the game was opened with ?lobby= in the URL; once it is left or its room
		// is gone, that link must not reopen it on a reload.
		clearLobbyLink();
	}

	// Rejoin Match: the normal join flow on the room's live listing.  The lobby window stays up until the game
	// boots, so a refused join (missing data, a full server) leaves the player where they were.  The join is tied to
	// this window and its "playing" phase: once the match has ended the window is the post-game lobby, and a late
	// Rejoin must not boot the ended match.
	async function rejoinMatch() {
		const lobby = lobbyView;
		if (!canRejoinMatch(lobby))
			return;
		cancelRejoin(lobby);
		const attempt = {lobby: lobby};
		lobby.rejoin = attempt;
		setFormError('lb-error', '');
		let s = null, gone = false;
		try {
			const r = await fetch('/api/servers/' + encodeURIComponent(lobby.id), {cache: 'no-store'});
			if (r.status === 404)
				gone = true;
			else if (r.ok)
				s = await r.json();
		} catch (e) { /* reported below */ }
		if (!rejoinIsCurrent(attempt))
			return;
		if (gone) {
			closedRoom(lobby.id, 'That room has closed.');
			return;
		}
		if (!s) {
			setFormError('lb-error', 'Could not reach the gateway.');
			return;
		}
		// The match ended meanwhile: the socket is about to turn this window into the post-game lobby.
		if (DxxBrowser.isLobby(s))
			return;
		return joinServer(s, attempt);
	}

	// The game started: leave the lobby and boot into the new server with this player's own join token.
	function startedLobby(lobby, ev) {
		forgetRoom();
		const url = DxxBrowser.joinUrl({ws_url: ev.ws_url}, location, ev.token);
		endLobby('');
		dataStillReady(lobby.reqGame).then(function (ready) {
			if (ready)
				bootAfterGesture(url, lobby.name, {id: lobby.id, gatewayRoom: true}, true);
		});
	}

	function renderLobby() {
		const lobby = lobbyView;
		const st = lobby && lobby.state;
		if (!st)
			return;
		const host = st.host === lobby.callsign && !!lobby.hostToken;
		lobby.isHost = host;
		// A pending Start belongs to the phase it was clicked in.
		if (lobby.phase !== st.state) {
			const wasJoinable = canRejoinMatch(lobby);
			const matchEnded = lobby.phase === 'playing' && st.state === 'postgame';
			lobby.phase = st.state;
			if (matchEnded)
				playLobbySound('game_complete');
			$('lb-start').disabled = false;
			if (!wasJoinable || !canRejoinMatch(lobby))
				cancelRejoin(lobby);
		}
		$('lb-name').textContent = st.name;
		$('lb-game').textContent = GAME_NAME[DxxBrowser.gameKey(st.game)] || st.game;
		$('lb-mode').textContent = MODE_LABELS[st.mode] || st.mode;
		$('lb-map').textContent = (st.mission_title || 'Built-in Campaign') + ' - Level ' + st.level;
		const teams = DxxBrowser.isTeamMode(st.mode);
		$('lb-rules').textContent = 'Kill goal ' + (st.kill_goal || 'none') + ', time limit ' + (st.time_limit ? st.time_limit + ' minutes' : 'none') +
			', join in progress ' + (st.allow_join_in_progress === false ? 'off' : 'on') +
			(teams ? ', team damage ' + (st.team_damage === false ? 'off' : 'on') : '') +
			(st.reactor_invincible && supportsInvincibleReactor(st.mode) ? ', invincible reactor' : '');
		// Every lobby has an invite link; an unlisted room is reachable only by it.
		const invite = st.invite_url || DxxBrowser.inviteUrl({id: lobby.id}, location);
		$('lb-invite-row').hidden = !invite;
		if (invite) {
			$('lb-invite').href = invite;
			$('lb-invite').textContent = invite;
		}
		$('lb-count').textContent = st.players.length + '/' + st.max_players;
		// One window, three modes: pre-game, match in progress (state "playing": read-only for everybody, the host
		// included, with a Rejoin button) and post-game.  The gateway's state event picks the mode, so the same
		// window turns into the post-game lobby when the match ends.
		const starting = st.state === 'starting';
		const playing = st.state === 'playing';
		const readOnly = starting || playing;
		renderRoster(st, lobby, host && !readOnly);
		$('lb-wait').hidden = host && !readOnly;
		refreshLobbyPreview(st);
		if (levelViewOpen)
			refreshLevelView(st);
		$('lb-edit').hidden = !host || readOnly;
		$('lb-edit-sep').hidden = $('lb-edit').hidden;
		$('lb-start').hidden = !host || readOnly;
		$('lb-cancel').hidden = !host || readOnly;
		$('lb-leave').hidden = host && !readOnly;
		// Leave Lobby is always the far-right button whenever it is shown (the host never sees it with Cancel Lobby). Keeping it last in the DOM keeps tab order visual.
		const leaveBtn = $('lb-leave'), bar = leaveBtn.parentNode;
		if (bar && bar.lastElementChild !== leaveBtn)
			bar.appendChild(leaveBtn);
		$('lb-rejoin').hidden = !readOnly;
		$('lb-start').textContent = st.post_game ? 'Start Next Match' : 'Start Game';
		// The gateway runs the countdown: its state tells the host (also one who just reconnected) to offer Cancel.
		if (st.countdown && !lobby.launching) {
			lobby.cdActive = true;
			$('lb-start').textContent = 'Cancel Countdown';
			$('lb-start').disabled = false;
		} else if (lobby.launching) {
			$('lb-start').disabled = true;
		} else if (lobby.cdActive) {
			// The countdown ended without a launch (cancelled by the host or by a drop): Start works again.
			releaseStart(lobby);
		}
		$('lb-cancel').textContent = st.post_game ? 'End Room' : 'Cancel Lobby';
		$('lb-wait').textContent = starting ? 'Waiting for players (' + (st.held_players || 0) + '/' + st.expected_players + ')...' :
			st.host_away ? 'Host reconnecting…' :
			playing ? 'A match is in progress. Rejoin to get back into it; this window becomes the post-game lobby when it ends.' :
			st.post_game ? 'Waiting for the host to start the next match...' : 'Waiting for host to start...';
	}

	function teamEditsLocked(lobby) {
		const st = lobby.state;
		return st.countdown || st.state === 'starting' || st.state === 'playing' || lobby.startPending ||
			lobby.launching || lobby.teamPending || lobby.switchPending || lobby.teamRejected;
	}

	function renderRoster(st, lobby, host) {
		const teams = DxxBrowser.isTeamMode(st.mode);
		const locked = teamEditsLocked(lobby);
		$('lb-roster').hidden = teams;
		$('lb-teams').hidden = !teams;
		$('lb-team-controls').hidden = !teams || !host;
		$('lb-balance').disabled = locked;
		const autoBalance = $('lb-auto-balance');
		autoBalance.checked = st.autoBalance === true;
		autoBalance.disabled = locked;

		function renderList(id, players) {
			const list = $(id);
			const scrollTop = list.scrollTop;
			list.textContent = '';
			for (const p of players)
				list.appendChild(playerRow(p));
			list.scrollTop = scrollTop;
		}

		function playerRow(p) {
			const self = p.name === lobby.callsign;
			const name = p.name + (p.host ? ' (host)' : '') + (self ? ' [you]' : '');
			const item = document.createElement('li');
			if (!teams)
				item.textContent = name;
			if (host && !self) {
				const kick = document.createElement('button');
				kick.type = 'button';
				kick.className = 'lb-kick';
				kick.textContent = 'X';
				kick.title = 'Kick ' + p.name;
				kick.setAttribute('aria-label', 'Kick ' + p.name);
				kick.addEventListener('click', function () { hostAction('POST', '/kick', {callsign: p.name}); });
				item.appendChild(kick);
			}
			if (teams) {
				const label = document.createElement('span');
				label.className = 'lb-team-player';
				label.textContent = name;
				label.title = name;
				item.appendChild(label);
			}
			return item;
		}

		if (teams) {
			const selfTeam = st.players.find((p) => p.name === lobby.callsign)?.team;
			for (const team of ['blue', 'red']) {
				const players = st.players.filter((p) => p.team === team);
				const button = $('lb-switch-' + team);
				button.hidden = selfTeam !== (team === 'blue' ? 'red' : 'blue');
				button.disabled = locked;
				$('lb-' + team + '-heading').textContent = team.toUpperCase() + ' TEAM (' + players.length + ')';
				renderList('lb-' + team + '-roster', players);
			}
		} else
			renderList('lb-roster', st.players);
	}

	function switchLobbyTeam(lobby) {
		if (!lobby?.state || teamEditsLocked(lobby))
			return;
		if (lobby.ws?.readyState !== 1) {
			setFormError('lb-error', 'Not connected to the lobby.');
			return;
		}
		setFormError('lb-error', '');
		lobby.ws.send(JSON.stringify({type: 'switch_team'}));
		lobby.switchPending = true;
		renderLobby();
	}

	async function hostTeamAction(sub, body) {
		const lobby = lobbyView;
		if (!lobby?.isHost || !DxxBrowser.isTeamMode(lobby.state.mode) || teamEditsLocked(lobby))
			return;
		const state = lobby.state;
		lobby.teamPending = true;
		renderLobby();
		const accepted = await hostAction('POST', sub, body);
		lobby.teamPending = false;
		lobby.teamRejected = !accepted && lobby.state === state;
		if (lobby === lobbyView)
			renderLobby();
	}

	// Runs a host action on the open lobby.  Resolves to the reply when the gateway accepted it; a refusal shows inline.
	async function hostAction(method, sub, body) {
		const lobby = lobbyView;
		if (!lobby || !lobby.isHost)
			return null;
		setFormError('lb-error', '');
		try {
			const res = await DxxBrowser.lobbyHostCall(netDeps(), base, lobby.id, lobby.hostToken, method, sub, body);
			if (res.ok)
				return res;
			if (lobbyView === lobby)
				setFormError('lb-error', res.body.error || 'The gateway refused that (HTTP ' + res.status + ').');
		} catch (err) {
			if (lobbyView === lobby)
				setFormError('lb-error', err && err.message || String(err));
		}
		if (lobbyView === lobby)
			renderLobby();
		return null;
	}

	// The Start button is also Cancel Countdown while the gateway counts down.
	async function startLobby() {
		const lobby = lobbyView;
		if (!lobby || !lobby.isHost)
			return;
		if (lobby.state && lobby.state.countdown && !lobby.launching) {
			if (await hostAction('POST', '/start/cancel') && lobby === lobbyView) {
				releaseStart(lobby);
			}
			return;
		}
		// The Start click is the audio gesture.  Fullscreen waits for the first click in the game once it boots (see
		// armFirstClickFullscreen), so the black canvas does not cover the lobby during the gateway's countdown.
		audioSetup();
		$('lb-start').disabled = true;
		lobby.startPending = true;
		renderLobby();
		const res = await hostAction('POST', '/start');
		lobby.startPending = false;
		if (!res && lobby === lobbyView)
			releaseStart(lobby);
	}

	// Puts the Start button back.
	function releaseStart(lobby) {
		lobby.launching = false;
		lobby.cdActive = false;
		// No countdown runs any more, whatever the last state frame said; the next frame confirms it.
		if (lobby.state)
			lobby.state = Object.assign({}, lobby.state, {countdown: false});
		if (lobby === lobbyView) {
			$('lb-start').disabled = false;
			renderLobby();
		}
	}

	async function cancelLobby() {
		const lobby = lobbyView;
		// The gateway may close this socket before the reply arrives; that is not a lost connection.
		lobby.closing = true;
		if (await hostAction('POST', '/close')) {
			saveRoomPassword(lobby.id, '');
			forgetRoom();
			if (lobby === lobbyView)
				endLobby('');
		} else
			lobby.closing = false;
	}

	function sendLobbyChat() {
		const lobby = lobbyView;
		const input = $('lb-chat-input');
		const text = input.value.trim();
		if (!lobby || !text)
			return;
		if (!lobby.ws || lobby.ws.readyState !== 1) {
			setFormError('lb-error', 'Not connected to the lobby.');
			return;
		}
		lobby.ws.send(JSON.stringify({type: 'chat', text: text}));
		input.value = '';
	}

	// Lobby sound cues: chat lines, joins and leaves play only while the lobby window is up and the engine is not
	// running, so nothing sounds over the game itself.
	const LOBBY_SOUNDS = {chat1: null, join1: null, leave1: null, countdown: null, game_start: null, game_complete: null};

	function playLobbySound(name) {
		if (booted || !lobbyView || $('lobby-modal').hidden)
			return;
		try {
			if (!LOBBY_SOUNDS[name])
				LOBBY_SOUNDS[name] = new Audio('/assets/sounds/' + name + '.wav');
			const sound = LOBBY_SOUNDS[name];
			sound.volume = 0.5;
			sound.currentTime = 0;
			const played = sound.play();
			if (played && played.catch)
				played.catch(function () { /* autoplay blocked or no audio device: stay silent */ });
		} catch (e) { /* no audio support */ }
	}

	function playRosterSounds(lobby, before, after) {
		const was = new Set(before.players.map(function (p) { return p.name; }));
		const now = new Set(after.players.map(function (p) { return p.name; }));
		let joined = false, left = false;
		for (const name of now)
			if (!was.has(name) && name !== lobby.callsign)
				joined = true;
		for (const name of was)
			if (!now.has(name) && name !== lobby.callsign)
				left = true;
		if (joined)
			playLobbySound('join1');
		if (left)
			playLobbySound('leave1');
	}

	const CHAT_COLORS = new Set(['team-blue', 'team-red', 'ship-0', 'ship-1', 'ship-2',
		'ship-3', 'ship-4', 'ship-5', 'ship-6', 'ship-7']);

	function appendChat(log, line) {
		const item = document.createElement('div');
		item.className = 'lb-chat-line';
		const when = new Date(line.ts);
		const stamp = document.createElement('time');
		stamp.className = 'lb-chat-time';
		stamp.dateTime = when.toISOString();
		stamp.textContent = when.toLocaleTimeString([], {hour: '2-digit', minute: '2-digit', hour12: false});
		stamp.title = when.toLocaleString();
		item.appendChild(stamp);
		if (line.badge) {
			const tag = document.createElement('span');
			tag.className = 'lb-chat-badge';
			tag.textContent = '[' + line.badge + ']';
			item.appendChild(tag);
		}
		const body = document.createElement('span');
		// A line with no callsign is the room speaking: the start countdown and its cancellation.
		if (line.from) {
			body.textContent = line.from + ': ' + line.text;
		} else {
			item.className = line.cue === 'presence' ? 'lb-chat-line lb-chat-system lb-chat-presence' : 'lb-chat-line lb-chat-system';
			if (Array.isArray(line.spans) && line.spans.length) {
				// Structured parts become text nodes, so a callsign or map title never parses as markup.
				for (const part of line.spans) {
					const text = String((part && part.t) || '');
					if (part && part.hl) {
						const hl = document.createElement('span');
						hl.className = 'lb-chat-hl';
						if (CHAT_COLORS.has(part.color))
							hl.classList.add('lb-chat-c-' + part.color);
						hl.textContent = text;
						body.appendChild(hl);
					} else
						body.appendChild(document.createTextNode(text));
				}
			} else
				body.textContent = line.text;
		}
		item.appendChild(body);
		log.appendChild(item);
	}

	/* ---- modals, settings & controls ---- */

	const MODALS = ['settings-modal', 'password-modal', 'create-modal', 'callsign-modal', 'data-modal', 'about-modal','replays-modal', 'invite-modal', 'resume-modal', 'notice-modal'];
	function openModal(id) {
		for (const m of MODALS)
			$(m).hidden = m !== id;
		if (id !== 'create-modal')
			renderPowerupPanel('cg', false);
	}
	// The X and Esc: while the invite window is open they cancel it; while the lobby editor or the Level Viewer is open they close only it, never the lobby underneath.
	function dismissModal() {
		// A notice sits over whatever the user was doing: its X and Esc close only the notice.
		if (!$('notice-modal').hidden) {
			closeNotice();
			return;
		}
		// The Rejoin password prompt sits over the open match lobby: its X closes only the prompt.
		if (pendingServer && pendingServer.rejoin && !$('password-modal').hidden) {
			cancelRejoin(pendingServer.rejoin.lobby);
			return;
		}
		if (inviteJoin) {
			cancelInvite();
			return;
		}
		if (lobbyView && closeLobbySettings())
			return;
		if (levelViewOpen) {
			closeLevelView();
			return;
		}
		if (editingLobby) {
			closeEditGame();
			return;
		}
		stopListening();
		closeModals();
	}

	// The lobby's Settings button opens the player's Settings & Controls over the open lobby; closing it returns there.
	function openLobbySettings() {
		syncSettingsForm();
		openModal('settings-modal');
		$('settings-modal').classList.add('over-lobby');
	}

	// Returns true when the Settings window was open over the lobby and is now closed.
	function closeLobbySettings() {
		const modal = $('settings-modal');
		if (!modal.classList.contains('over-lobby'))
			return false;
		modal.classList.remove('over-lobby');
		stopListening();
		modal.hidden = true;
		return true;
	}

	function closeModals() {
		if (lobbyView)
			endLobby('');
		for (const m of MODALS)
			$(m).hidden = true;
		renderPowerupPanel('cg', false);
	}

	function persist() {
		// Write only the selected pilot's profile.  `dxx.settings` is a legacy
		// migration source (see loadProfileSettings); rewriting it here would
		// make every game/callsign that has never saved inherit this pilot's
		// values.
		settingsRevision++;
		const state = ensureProfile();
		settings = DxxSettings.sanitize(settings, game);
		state.settings = settings;
		// Do not save defaults over an existing pilot while its native values
		// are still being read (or after a failed read); the seed replays this
		// edit and writes once real values are available.
		if (state.pending || state.seedError) {
			state.deferred = true;
			return;
		}
		writeProfileState(state);
	}

	function launchFullscreen() {
		return store.getItem('dxx.joinFullscreen') !== '0';
	}

	function setLaunchFullscreen(on) {
		store.setItem('dxx.joinFullscreen', on ? '1' : '0');
		$('join-fullscreen').checked = on;
		$('lb-fullscreen').checked = on;
		$('set-launch').value = on ? 'fullscreen' : 'windowed';
	}

	// Writes a validated callsign.  Used by the import path after a successful
	// write, so the pilot the files landed under is the one the next launch
	// resolves; the external setCallsign keeps the race guard.  `reload` is
	// false for an import: the caller has already installed the imported
	// profile and persists it after committing the callsign.
	function applyCallsign(v, reload) {
		store.setItem('dxx.callsign', v);
		$('s-callsign').value = v;
		$('set-callsign').value = v;
		updateCallsignMessage();
		if (reload !== false) {
			// Never create a profile just by typing a callsign: a profile with no
			// saved values is seeded from the native files (or reused while that
			// read is still pending).
			startProfile(game, v);
			renderKeyTable();
			if ($('set-res').options.length)
				syncSettingsForm();
		}
	}

	function setCallsign(v) {
		if (importing) {
			// The import is bound to the callsign captured before its file read.
			$('s-callsign').value = callsign();
			$('set-callsign').value = callsign();
			return;
		}
		applyCallsign(v);
	}

	const KEY_HINT = 'Click a key, then press the new key. Esc cancels. Right-click a key to clear it. ` / ~ and F12 are reserved.';
	let listening = null;	// {id, alt}

	function keyLabel(code) {
		if (!code)
			return 'Unbound';
		return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '');
	}

	function isListening(id, alt) {
		return !!listening && listening.id === id && listening.alt === !!alt;
	}

	function stopListening() {
		listening = null;
		renderKeyTable();
	}

	function bindKeyButton(cell, action, alt) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.dataset.action = action.id;
		btn.dataset.slot = alt ? 'alt' : 'primary';
		const map = alt ? settings.controls.altKeys : settings.controls.keys;
		if (action.marker && alt) {
			// Marker placement is a single in-game key handler.
			btn.disabled = true;
			btn.textContent = '\u2014';
			cell.appendChild(btn);
			return;
		}
		btn.textContent = isListening(action.id, alt) ? 'Press a key...' : keyLabel(map[action.id]);
		btn.className = isListening(action.id, alt) ? 'listening' : '';
		btn.addEventListener('click', function () {
			listening = isListening(action.id, alt) ? null : {id: action.id, alt: !!alt};
			$('key-hint').textContent = KEY_HINT;
			renderKeyTable();
		});
		btn.addEventListener('contextmenu', function (e) {
			e.preventDefault();
			DxxSettings.rebind(settings, action.id, null, !!alt, game);
			listening = null;
			persist();
			syncSettingsForm();
		});
		cell.appendChild(btn);
	}

	function renderKeyTable() {
		const body = $('key-body');
		body.textContent = '';
		for (const a of DxxSettings.actionsFor(game).concat(DxxSettings.weaponActions())) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = a.label;
			const primary = document.createElement('td');
			const alternate = document.createElement('td');
			const clear = document.createElement('td');
			bindKeyButton(primary, a, false);
			if (a.weapon || a.marker || a.singleSlot) {
				// KeySettingsRebirth holds one keyboard slot per weapon, the
				// marker key is a single handler, and Toggle Bomb has one native
				// keyboard slot, so none of them has an alternate.
				alternate.className = 'key-none';
				alternate.textContent = '\u2014';
			} else
				bindKeyButton(alternate, a, true);
			const clearBtn = document.createElement('button');
			clearBtn.type = 'button';
			clearBtn.className = 'key-clear';
			clearBtn.textContent = '\u00d7';
			clearBtn.title = 'Clear both bindings';
			clearBtn.addEventListener('click', function () {
				DxxSettings.clearAction(settings, a.id);
				listening = null;
				persist();
				syncSettingsForm();
			});
			clear.appendChild(clearBtn);
			tr.append(name, primary, alternate, clear);
			body.appendChild(tr);
		}
	}

	// Returns true when the key event was consumed by the rebind table.
	function onRebindKey(e) {
		if (!listening)
			return false;
		e.preventDefault();
		e.stopPropagation();
		if (e.code === 'Escape') {
			stopListening();
			return true;
		}
		const result = DxxSettings.rebind(settings, listening.id, e.code, listening.alt, game);
		if (!result.ok) {
			$('key-hint').textContent = (DxxSettings.RESERVED_CODES.indexOf(e.code) >= 0 ||
				DxxSettings.SYSTEM_RESERVED_CODES.indexOf(e.code) >= 0)
				? 'That key is reserved (` / ~ opens the menu, F12 is the browser dev-tools key, and the function keys are system shortcuts).'
				: 'That key cannot be bound.';
			return true;
		}
		$('key-hint').textContent = result.displaced ? 'Key moved from another action.' : KEY_HINT;
		persist();
		stopListening();
		return true;
	}

	function renderMouseAxes() {
		const body = $('mouse-axis-body');
		if (!body)
			return;
		body.textContent = '';
		for (const axis of DxxSettings.MOUSE_SENS_AXES) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = axis.label;
			const slot = document.createElement('td');
			const select = document.createElement('select');
			select.id = 'set-maxis-' + axis.id;
			for (const opt of DxxSettings.MOUSE_AXIS_VALUES)
				select.add(new Option(opt.label, String(opt.value)));
			select.value = String(settings.controls.mouseAxes[axis.id]);
			select.addEventListener('input', function () {
				settings.controls.mouseAxes[axis.id] = Number(select.value);
				persist();
			});
			slot.appendChild(select);
			const sensCell = document.createElement('td');
			const sens = document.createElement('input');
			sens.type = 'range';
			sens.id = 'set-masens-' + axis.id;
			sens.min = '0'; sens.max = '16'; sens.step = '1';
			sens.value = String(settings.controls.mouseSens[axis.id]);
			const out = document.createElement('output');
			out.id = 'out-masens-' + axis.id;
			out.textContent = String(settings.controls.mouseSens[axis.id]);
			sens.addEventListener('input', function () {
				settings.controls.mouseSens[axis.id] = Number(sens.value);
				out.textContent = sens.value;
				// The Network tab also has top-of-pane turn/pitch controls that
				// mirror these axes; keep them in step without rebuilding the
				// table (which would drop the slider focus).
				if (axis.id === 'turn' && $('set-mousex')) {
					$('set-mousex').value = sens.value;
					$('out-mousex').textContent = sens.value;
				} else if (axis.id === 'pitch' && $('set-mousey')) {
					$('set-mousey').value = sens.value;
					$('out-mousey').textContent = sens.value;
				}
				persist();
			});
			sensCell.append(sens, out);
			const invertCell = document.createElement('td');
			const invert = document.createElement('input');
			invert.type = 'checkbox';
			invert.id = 'set-mainv-' + axis.id;
			invert.checked = !!settings.controls.mouseInvert[axis.id];
			invert.addEventListener('input', function () {
				settings.controls.mouseInvert[axis.id] = invert.checked;
				// Mirror the Network tab's Invert Y control for the pitch axis.
				if (axis.id === 'pitch' && $('set-inverty'))
					$('set-inverty').checked = invert.checked;
				persist();
			});
			invertCell.appendChild(invert);
			tr.append(name, slot, sensCell, invertCell);
			body.appendChild(tr);
		}
	}

	function renderMouseButtons() {
		const body = $('mouse-button-body');
		if (!body)
			return;
		body.textContent = '';
		for (const a of DxxSettings.actionsFor(game)) {
			const index = DxxSettings.mouseFor(a, game);
			if (index === undefined)
				continue;
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = a.label;
			const cell = document.createElement('td');
			const select = document.createElement('select');
			select.id = 'set-mb-' + a.id;
			for (const opt of DxxSettings.MOUSE_BUTTONS)
				select.add(new Option(opt.label, String(opt.value)));
			const value = settings.controls.mouseButtons[a.id];
			select.value = String(value === null || value === undefined ? 255 : value);
			select.addEventListener('input', function () {
				settings.controls.mouseButtons[a.id] = select.value === '255' ? null : Number(select.value);
				persist();
			});
			cell.appendChild(select);
			tr.append(name, cell);
			body.appendChild(tr);
		}
	}

	function buttonSelect(id, options, value, onChange) {
		const select = document.createElement('select');
		select.id = id;
		for (const opt of options)
			select.add(new Option(opt.label, String(opt.value)));
		select.value = String(value === null || value === undefined ? 255 : value);
		select.addEventListener('input', function () {
			onChange(select.value === '255' ? null : Number(select.value));
		});
		return select;
	}

	function renderMouseOverrun() {
		const body = $('mouse-overrun-body');
		if (!body)
			return;
		body.textContent = '';
		for (const axis of DxxSettings.MOUSE_SENS_AXES) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = axis.label;
			const cell = document.createElement('td');
			const input = document.createElement('input');
			input.type = 'range';
			input.id = 'set-mo-' + axis.id;
			input.min = '0'; input.max = '16'; input.step = '1';
			input.value = String(settings.controls.mouseOverrun[axis.id]);
			const out = document.createElement('output');
			out.id = 'out-mo-' + axis.id;
			out.textContent = String(settings.controls.mouseOverrun[axis.id]);
			input.addEventListener('input', function () {
				settings.controls.mouseOverrun[axis.id] = Number(input.value);
				out.textContent = input.value;
				persist();
			});
			cell.append(input, out);
			tr.append(name, cell);
			body.appendChild(tr);
		}
	}

	function renderWeaponButtons(bodyId, mapName, options, prefix) {
		const body = $(bodyId);
		if (!body)
			return;
		body.textContent = '';
		for (const a of DxxSettings.weaponActions()) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = a.label;
			const cell = document.createElement('td');
			cell.appendChild(buttonSelect('set-' + prefix + '-' + a.id, options, settings.controls[mapName][a.id], function (value) {
				settings.controls[mapName][a.id] = value;
				persist();
			}));
			tr.append(name, cell);
			body.appendChild(tr);
		}
	}

	function renderJoystickButtons() {
		const body = $('joystick-button-body');
		if (!body)
			return;
		body.textContent = '';
		for (const a of DxxSettings.joystickActions()) {
			if (DxxSettings.joystickFor(a, game) === undefined && DxxSettings.joystickAltFor(a, game) === undefined)
				continue;
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = a.label;
			const cell = document.createElement('td');
			cell.appendChild(buttonSelect('set-jb-' + a.id, DxxSettings.JOYSTICK_BUTTONS,
				settings.controls.joystickButtons[a.id], function (value) {
					settings.controls.joystickButtons[a.id] = value;
					persist();
				}));
			const altCell = document.createElement('td');
			altCell.appendChild(buttonSelect('set-jba-' + a.id, DxxSettings.JOYSTICK_BUTTONS,
				settings.controls.joystickAltButtons[a.id], function (value) {
					settings.controls.joystickAltButtons[a.id] = value;
					persist();
				}));
			tr.append(name, cell, altCell);
			body.appendChild(tr);
		}
	}

	function renderJoystickAxes() {
		const body = $('joystick-axis-body');
		if (!body)
			return;
		body.textContent = '';
		for (const axis of DxxSettings.JOYSTICK_AXES) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = axis.label;
			const slot = document.createElement('td');
			slot.appendChild(buttonSelect('set-ja-' + axis.id, DxxSettings.JOYSTICK_AXIS_VALUES,
				settings.controls.joystickAxes[axis.id], function (value) {
					settings.controls.joystickAxes[axis.id] = value === null ? 255 : value;
					persist();
				}));
			const invertCell = document.createElement('td');
			const invert = document.createElement('input');
			invert.type = 'checkbox';
			invert.id = 'set-ji-' + axis.id;
			invert.checked = !!settings.controls.joystickInvert[axis.id];
			invert.addEventListener('input', function () {
				settings.controls.joystickInvert[axis.id] = invert.checked;
				persist();
			});
			invertCell.appendChild(invert);
			tr.append(name, slot, invertCell);
			body.appendChild(tr);
		}
	}

	function renderJoystickTuning() {
		const body = $('joystick-tuning-body');
		if (!body)
			return;
		body.textContent = '';
		const fields = [['joystickSens', 'sens'], ['joystickDead', 'dead'],
			['joystickLinear', 'linear'], ['joystickSpeed', 'speed']];
		for (const axis of DxxSettings.JOYSTICK_TUNING) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = axis.label;
			tr.appendChild(name);
			for (const field of fields) {
				const cell = document.createElement('td');
				const input = document.createElement('input');
				input.type = 'range';
				input.id = 'set-j' + field[1] + '-' + axis.id;
				input.min = '0'; input.max = '16'; input.step = '1';
				input.value = String(settings.controls[field[0]][axis.id]);
				const out = document.createElement('output');
				out.id = 'out-j' + field[1] + '-' + axis.id;
				out.textContent = String(settings.controls[field[0]][axis.id]);
				input.addEventListener('input', function () {
					settings.controls[field[0]][axis.id] = Number(input.value);
					out.textContent = input.value;
					persist();
				});
				cell.append(input, out);
				tr.appendChild(cell);
			}
			body.appendChild(tr);
		}
	}


	function showTab(name) {
		for (const t of document.querySelectorAll('.set-tab'))
			t.setAttribute('aria-selected', t.dataset.tab === name ? 'true' : 'false');
		for (const pane of ['graphics', 'audio', 'controls', 'hud', 'network', 'pilot'])
			$('tab-' + pane).classList.toggle('active', pane === name);
	}

	function syncSettingsForm() {
		const g = settings.graphics, a = settings.audio, c = settings.controls;
		$('set-res').value = g.resMode;
		$('set-resw').value = String(g.resWidth);
		$('set-resh').value = String(g.resHeight);
		$('set-aspecty').value = String(g.aspectY);
		$('set-aspectx').value = String(g.aspectX);
		$('set-rescustom-row').hidden = g.resMode !== 'custom';
		$('set-texfilt').value = g.texFilter;
		$('set-texanis').checked = g.texAnisotropy;
		$('set-vsync').checked = g.vsync;
		$('set-fps').checked = g.fps;
		$('set-gamma').value = g.gamma;
		$('out-gamma').textContent = g.gamma;
		$('set-sfx').value = a.sfxVolume;
		$('out-sfx').textContent = a.sfxVolume;
		$('set-music').value = a.musicVolume;
		$('out-music').textContent = a.musicVolume;
		$('set-adlmidi').checked = a.adlmidi;
		$('set-adlbank').value = String(a.adlmidiBank);
		$('set-adlchips').value = String(a.adlmidiChips);
		$('set-revstereo').checked = a.reverseStereo;
		$('set-musictype').value = String(a.musicType);
		$('set-moviesmooth').checked = g.movieSmoothing;
		$('set-autosave').value = String(settings.gameplay.autosaveInterval);
		$('set-mouse').checked = c.mouseEnabled;
		$('set-mouseflightsim').checked = c.mouseFlightSim;
		$('set-mousex').value = c.mouseX;
		$('out-mousex').textContent = c.mouseX;
		$('set-mousey').value = c.mouseY;
		$('out-mousey').textContent = c.mouseY;
		$('set-inverty').checked = c.invertY;
		$('set-grab').checked = c.grab;
		$('set-mousedead').value = c.mouseDead;
		$('out-mousedead').textContent = c.mouseDead;
		$('set-mousefsindicator').checked = c.mouseFSIndicator;
		for (const axis of DxxSettings.KEYBOARD_SENS_AXES) {
			const id = 'set-kb' + axis.key.toLowerCase();
			$(id).value = c.keyboardSens[axis.key];
			$('out-kb' + axis.key.toLowerCase()).textContent = c.keyboardSens[axis.key];
		}
		$('set-hud').value = String(g.hudMode);
		$('set-pinghud').checked = g.multiPing;
		$('set-reticletype').value = String(g.reticleType);
		$('set-reticlesize').value = String(g.reticleSize);
		$('out-reticlesize').textContent = String(g.reticleSize);
		$('set-reticlecolor').value = '#' + [0, 1, 2].map(function (i) {
			return Number(g.reticleColor[i] || 0).toString(16).padStart(2, '0');
		}).join('');
		$('set-reticlealpha').value = String(g.reticleColor[3]);
		$('out-reticlealpha').textContent = String(g.reticleColor[3]);
		$('set-autoleveling').checked = settings.gameplay.autoLeveling;
		$('set-automapfreeflight').checked = settings.gameplay.automapFreeFlight;
		$('set-persistentdebris').checked = settings.gameplay.persistentDebris;
		$('set-prshot').checked = settings.gameplay.prShot;
		$('set-noredundancy').checked = settings.gameplay.noRedundancy;
		$('set-multimessages').checked = settings.gameplay.multiMessages;
		$('set-norankings').checked = settings.gameplay.noRankings;
		$('set-cloakinvultimer').checked = settings.gameplay.cloakInvulTimer;
		$('set-respawnany').checked = settings.gameplay.respawnAnyKey;
		$('set-bombgauge').checked = settings.gameplay.bombGauge;
		$('set-escorthotkeys').checked = settings.gameplay.escortHotKeys;
		$('set-thiefabsent').checked = settings.gameplay.thiefAbsent;
		$('set-thiefnoenergy').checked = settings.gameplay.thiefNoEnergyWeapons;
		$('set-moviesubtitles').checked = settings.gameplay.movieSubtitles;
		$('set-guidedbig').checked = settings.gameplay.guidedInBigWindow;
		for (const mode of DxxSettings.CYCLE_MODES) {
			$('set-mouselook-' + mode.id).checked = !!settings.gameplay.mouseLook[mode.id];
			$('set-pitchlock-' + mode.id).checked = !!settings.gameplay.pitchLock[mode.id];
		}
		$('set-alphafx').checked = g.alphaEffects;
		$('set-dynlight').checked = g.dynLightColor;
		$('set-joystickenabled').checked = c.joystickEnabled;
		$('set-primaryorder').value = settings.gameplay.primaryOrder[game].join(',');
		$('set-secondaryorder').value = settings.gameplay.secondaryOrder[game].join(',');
		// The native tables differ: Bomb Counter is D1, the Thief/Escort/Movie
		// and guided-missile choices are D2.
		$('set-bombgauge-row').hidden = game !== 'd1';
		for (const id of ['set-escort-row', 'set-thief-absent-row', 'set-thief-energy-row', 'set-moviesubtitles-row', 'set-guided-row'])
			$(id).hidden = game !== 'd2';
		$('set-autoselect').value = String(settings.gameplay.autoSelect);
		$('set-cycleautoselect').checked = settings.gameplay.cycleAutoSelect;
		fillSelect($('set-cockpit'), DxxSettings.COCKPIT_MODES[game].map(function (m) { return [m.label, m.value]; }));
		const cockpit = String(cockpitForDevice());
		$('set-cockpit').value = DxxSettings.COCKPIT_MODES[game].some(function (m) { return m.value === cockpit; }) ? cockpit : '0';
		const d2 = game === 'd2';
		$('set-missileview-row').hidden = !d2;
		$('set-headlight-row').hidden = !d2;
		$('set-moviesmooth-row').hidden = !d2;
		$('set-missileview').value = String(settings.gameplay.missileView);
		$('set-headlight-default').checked = settings.gameplay.headlightDefault;
		$('set-launch').value = launchFullscreen() ? 'fullscreen' : 'windowed';
		$('s-smooth').value = store.getItem('dxx.smooth') || '60';
		$('set-callsign').value = callsign();
		$('pilot-name').textContent = GAME_NAME[game] + ' pilot: ' + pilotName();
		$('pilot-game-name').textContent = GAME_NAME[game];
		renderKeyTable();
		renderMouseAxes();
		renderMouseButtons();
		renderMouseOverrun();
		renderWeaponButtons('mouse-weapon-body', 'mouseWeapons', DxxSettings.MOUSE_BUTTONS, 'mw');
		renderJoystickButtons();
		renderWeaponButtons('joystick-weapon-body', 'joystickWeapons', DxxSettings.JOYSTICK_BUTTONS, 'jw');
		renderJoystickAxes();
		renderJoystickTuning();
	}

	function bindSetting(id, apply) {
		$(id).addEventListener('input', function () {
			apply($(id));
			persist();
			syncSettingsForm();
		});
	}

	/* ---- pilot data export / import ---- */

	function pilotDeps() {
		return {indexedDB: window.indexedDB, zip: window.DxxZip, now: Date.now()};
	}

	function setPilotStatus(text, cls) {
		const status = $('pilot-status');
		status.textContent = text;
		status.className = 'field-msg' + (cls ? ' ' + cls : '');
	}

	// Hands the bytes to the browser as a download.  Returns false when the page
	// runs somewhere without Blob URLs (the unit tests), so the caller can still
	// report what it built.
	function saveDownload(filename, bytes, mime) {
		try {
			if (typeof Blob === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL)
				return false;
			const url = URL.createObjectURL(new Blob([bytes], {type: mime}));
			const link = document.createElement('a');
			link.href = url;
			link.download = filename;
			link.rel = 'noopener';
			link.style.display = 'none';
			document.body.appendChild(link);
			link.click();
			setTimeout(function () {
				if (link.remove)
					link.remove();
				URL.revokeObjectURL(url);
			}, 5000);
			return true;
		} catch (e) {
			return false;
		}
	}

	// Builds and (in a browser) downloads the pilot bundle or the raw .plx.
	async function exportPilot(format) {
		const raw = format === 'raw';
		// Bind the export to the profile selected when the user clicked.  A game
		// or callsign change while the native read is pending must not export a
		// different pilot with this profile's settings.
		const state = ensureProfile();
		const exportGame = state.game, exportCallsign = state.callsign;
		setPilotStatus('Preparing your ' + GAME_NAME[exportGame] + ' pilot data...', '');
		try {
			// A first-time shell may still be reading the pilot's native values.
			// Wait for the values that belong to this profile; a stalled read is
			// reported instead of exporting defaults over the native files.
			await waitForProfileSettings(state, 2000);
			if (currentProfile !== state || game !== exportGame || callsign() !== exportCallsign) {
				setPilotStatus('The selected game or pilot changed while preparing the export. Start the export again.', 'err');
				return null;
			}
			const shell = {launchFullscreen: launchFullscreen(), smoothMs: Number(store.getItem('dxx.smooth') || 60)};
			const result = raw
				? await DxxSettings.buildRawPilot(pilotDeps(), exportGame, exportCallsign, state.settings)
				: await DxxSettings.buildBundle(pilotDeps(), exportGame, exportCallsign, state.settings, shell);
			saveDownload(result.filename, result.bytes, raw ? 'application/octet-stream' : 'application/zip');
			setPilotStatus('Exported ' + result.filename + ' (' + result.bytes.length + ' bytes).', 'ok');
			return result;
		} catch (e) {
			setPilotStatus(String(e && e.message || e), 'err');
			return null;
		}
	}

	// Installs an imported pilot's settings as the selected profile.  Any
	// native read still in flight for that profile is invalidated: the files
	// on disk are now the ones the import wrote, and a late read could apply
	// the old values over them.
	function adoptImportedProfile(g, cs, patch) {
		const key = settingsProfileKey(g, cs);
		const inFlight = pendingProfiles.get(key);
		if (inFlight) {
			inFlight.generation++;
			inFlight.pending = false;
			inFlight.seedError = null;
			pendingProfiles.delete(key);
		}
		const base = inFlight ? inFlight.settings
			: (currentProfile && currentProfile.key === key ? currentProfile.settings : loadProfileSettings(g, cs));
		const merged = DxxSettings.sanitize(DxxSettings.merge(base, patch || {}, g), g);
		const state = {
			key: key, game: g, callsign: cs, settings: merged,
			seeded: true, pending: false, deferred: false, seedError: null,
			seed: Promise.resolve(), baseline: null, generation: inFlight ? inFlight.generation + 1 : 1,
		};
		currentProfile = state;
		settings = merged;
		applyCallsign(cs, false);
		writeProfileState(state);
		return state;
	}

	// Installs a .zip bundle or a desktop .plx/.plr into the browser's IDBFS and
	// refreshes every control the imported config or bundle restored.  The
	// destination game and callsign are captured before the file is read:
	// game switching, callsign changes and launches are blocked until the
	// write finishes, so the bytes can never land on a different pilot.
	async function importPilotFile(file) {
		if (!file || booted || importing)
			return null;
		const reqGame = game;
		const reqCallsign = callsign();
		// Enforce the size limit from the File metadata before reading the bytes.
		const limit = /\.zip$/i.test(file.name || '') ? DxxSettings.MAX_BUNDLE_BYTES : DxxSettings.MAX_PILOT_BYTES;
		if (typeof file.size === 'number' && file.size > limit) {
			setPilotStatus((file.name || 'That file') + ' is too large; the limit is ' + Math.round(limit / 1024) + ' KB.', 'err');
			return null;
		}
		importing = true;
		$('pilot-import').disabled = true;
		setPilotStatus('Importing ' + (file.name || 'pilot data') + '...', '');
		try {
			const bytes = new Uint8Array(await file.arrayBuffer());
			if (booted)
				throw new Error('The game started before the import finished, so the pilot was not changed.');
			if (game !== reqGame || callsign() !== reqCallsign)
				throw new Error('The game or callsign changed during the import, so the pilot was not changed.');
			const report = await DxxSettings.importPilot(pilotDeps(), reqGame, reqCallsign, file.name, bytes);
			if (game !== reqGame || callsign() !== reqCallsign)
				throw new Error('The game or callsign changed during the import, so the pilot was not changed.');
			if (report.shell) {
				if (typeof report.shell.launchFullscreen === 'boolean')
					setLaunchFullscreen(report.shell.launchFullscreen);
				if (report.shell.smoothMs !== undefined)
					store.setItem('dxx.smooth', String(report.shell.smoothMs));
			}
			// The importer resolved one valid destination before writing.  Install
			// the imported settings as that profile (not the pilot that happened
			// to be selected when the file read started) and commit its callsign
			// through the internal path: the external guard belongs to user input
			// during the read and must not discard the resolved destination.
			if (report.callsign && checkCallsign(report.callsign).ok) {
				adoptImportedProfile(reqGame, report.callsign.trim(), report.settings);
			} else {
				if (report.settings)
					settings = DxxSettings.sanitize(DxxSettings.merge(settings, report.settings, reqGame), reqGame);
				persist();
			}
			syncSettingsForm();
			const names = report.files.map(function (p) { return p.slice(p.lastIndexOf('/') + 1); });
			setPilotStatus('Imported ' + names.join(', ') + '. It is used the next time ' + GAME_NAME[reqGame] + ' starts.', 'ok');
			return report;
		} catch (e) {
			setPilotStatus(String(e && e.message || e), 'err');
			return null;
		} finally {
			importing = false;
			$('pilot-import').disabled = false;
		}
	}

	function setupSettings() {
		for (const r of DxxSettings.RESOLUTIONS)
			$('set-res').add(new Option(r.label, r.id));
		for (const f of DxxSettings.TEXTURE_FILTERS)
			$('set-texfilt').add(new Option(f.label, f.id));
		for (const o of DxxSettings.SMOOTHING)
			$('s-smooth').add(new Option(o.label, o.value));
		for (const h of DxxSettings.HUD_MODES)
			$('set-hud').add(new Option(h.label, h.value));
		for (const m of DxxSettings.MISSILE_VIEW)
			$('set-missileview').add(new Option(m.label, m.value));
		for (const r of DxxSettings.RETICLE_TYPES)
			$('set-reticletype').add(new Option(r.label, r.value));
		for (const a of DxxSettings.AUTOSELECT_MODES)
			$('set-autoselect').add(new Option(a.label, a.value));
		for (const m of DxxSettings.MUSIC_TYPES)
			$('set-musictype').add(new Option(m.label, m.value));
		const gcd = function (a, b) { return b ? gcd(b, a % b) : a; };
		$('set-res').addEventListener('input', function () {
			const mode = $('set-res').value;
			settings.graphics.resMode = mode;
			// Picking a preset also adopts its aspect ratio, as the native
			// resolution menu does; a custom pair keeps the edited ratio.
			if (mode !== 'fill' && mode !== '43' && mode !== 'custom') {
				const res = DxxSettings.resolution(mode);
				if (res) {
					const div = gcd(res.w, res.h);
					settings.graphics.aspectY = Math.min(255, Math.max(1, res.w / div));
					settings.graphics.aspectX = Math.min(255, Math.max(1, res.h / div));
				}
			}
			persist();
			syncSettingsForm();
		});
		bindSetting('set-resw', function (e) { settings.graphics.resWidth = Math.max(320, Math.min(4096, Number(e.value) || 1024)); });
		bindSetting('set-resh', function (e) { settings.graphics.resHeight = Math.max(200, Math.min(4096, Number(e.value) || 768)); });
		bindSetting('set-aspecty', function (e) { settings.graphics.aspectY = Math.max(1, Math.min(255, Number(e.value) || 4)); });
		bindSetting('set-aspectx', function (e) { settings.graphics.aspectX = Math.max(1, Math.min(255, Number(e.value) || 3)); });
		bindSetting('set-texfilt', function (e) { settings.graphics.texFilter = e.value; });
		bindSetting('set-texanis', function (e) { settings.graphics.texAnisotropy = e.checked; });
		bindSetting('set-vsync', function (e) { settings.graphics.vsync = e.checked; });
		bindSetting('set-fps', function (e) { settings.graphics.fps = e.checked; });
		bindSetting('set-gamma', function (e) { settings.graphics.gamma = Number(e.value); });
		bindSetting('set-sfx', function (e) { settings.audio.sfxVolume = Number(e.value); });
		bindSetting('set-music', function (e) { settings.audio.musicVolume = Number(e.value); });
		bindSetting('set-adlmidi', function (e) { settings.audio.adlmidi = e.checked; });
		bindSetting('set-adlbank', function (e) { settings.audio.adlmidiBank = Number(e.value); });
		bindSetting('set-adlchips', function (e) { settings.audio.adlmidiChips = Math.max(1, Math.min(100, Number(e.value) || 1)); });
		bindSetting('set-revstereo', function (e) { settings.audio.reverseStereo = e.checked; });
		bindSetting('set-musictype', function (e) { settings.audio.musicType = Number(e.value); });
		bindSetting('set-moviesmooth', function (e) { settings.graphics.movieSmoothing = e.checked; });
		bindSetting('set-autosave', function (e) {
			settings.gameplay.autosaveInterval = Math.max(0, Math.min(65535, Number(e.value) || 0));
		});
		bindSetting('set-mouse', function (e) { settings.controls.mouseEnabled = e.checked; });
		bindSetting('set-mouseflightsim', function (e) { settings.controls.mouseFlightSim = e.checked; });
		bindSetting('set-mousex', function (e) { settings.controls.mouseSens.turn = Number(e.value); });
		bindSetting('set-mousey', function (e) { settings.controls.mouseSens.pitch = Number(e.value); });
		bindSetting('set-inverty', function (e) { settings.controls.mouseInvert.pitch = e.checked; });
		bindSetting('set-grab', function (e) { settings.controls.grab = e.checked; });
		bindSetting('set-mousedead', function (e) { settings.controls.mouseDead = Number(e.value); });
		bindSetting('set-mousefsindicator', function (e) { settings.controls.mouseFSIndicator = e.checked; });
		for (const axis of DxxSettings.KEYBOARD_SENS_AXES) {
			bindSetting('set-kb' + axis.key.toLowerCase(), function (e) {
				settings.controls.keyboardSens[axis.key] = Number(e.value);
			});
		}
		bindSetting('set-hud', function (e) { settings.graphics.hudMode = Number(e.value); });
		bindSetting('set-pinghud', function (e) { settings.graphics.multiPing = e.checked; });
		bindSetting('set-reticletype', function (e) { settings.graphics.reticleType = Number(e.value); });
		bindSetting('set-reticlesize', function (e) { settings.graphics.reticleSize = Number(e.value); });
		bindSetting('set-reticlealpha', function (e) { settings.graphics.reticleColor[3] = Number(e.value); });
		bindSetting('set-autoleveling', function (e) { settings.gameplay.autoLeveling = e.checked; });
		bindSetting('set-automapfreeflight', function (e) { settings.gameplay.automapFreeFlight = e.checked; });
		bindSetting('set-persistentdebris', function (e) { settings.gameplay.persistentDebris = e.checked; });
		bindSetting('set-prshot', function (e) { settings.gameplay.prShot = e.checked; });
		bindSetting('set-noredundancy', function (e) { settings.gameplay.noRedundancy = e.checked; });
		bindSetting('set-multimessages', function (e) { settings.gameplay.multiMessages = e.checked; });
		bindSetting('set-norankings', function (e) { settings.gameplay.noRankings = e.checked; });
		bindSetting('set-cloakinvultimer', function (e) { settings.gameplay.cloakInvulTimer = e.checked; });
		bindSetting('set-respawnany', function (e) { settings.gameplay.respawnAnyKey = e.checked; });
		bindSetting('set-bombgauge', function (e) { settings.gameplay.bombGauge = e.checked; });
		bindSetting('set-escorthotkeys', function (e) { settings.gameplay.escortHotKeys = e.checked; });
		bindSetting('set-thiefabsent', function (e) { settings.gameplay.thiefAbsent = e.checked; });
		bindSetting('set-thiefnoenergy', function (e) { settings.gameplay.thiefNoEnergyWeapons = e.checked; });
		bindSetting('set-moviesubtitles', function (e) { settings.gameplay.movieSubtitles = e.checked; });
		bindSetting('set-guidedbig', function (e) { settings.gameplay.guidedInBigWindow = e.checked; });
		bindSetting('set-alphafx', function (e) { settings.graphics.alphaEffects = e.checked; });
		bindSetting('set-dynlight', function (e) { settings.graphics.dynLightColor = e.checked; });
		bindSetting('set-joystickenabled', function (e) { settings.controls.joystickEnabled = e.checked; });
		for (const mode of DxxSettings.CYCLE_MODES) {
			bindSetting('set-mouselook-' + mode.id, function (e) { settings.gameplay.mouseLook[mode.id] = e.checked; });
			bindSetting('set-pitchlock-' + mode.id, function (e) { settings.gameplay.pitchLock[mode.id] = e.checked; });
		}
		const bindOrder = function (id, key) {
			$(id).addEventListener('input', function () {
				const nums = $(id).value.split(',').map(function (s) { return Number(s.trim()); });
				const size = DxxSettings.orderSize(game);
				const expected = new Set();
				for (let i = 0; i < size - 1; i++)
					expected.add(i);
				expected.add(255);
				const seen = new Set(nums);
				if (nums.length !== size || nums.some(function (n) { return !Number.isInteger(n) || !expected.has(n); }) ||
					seen.size !== size)
					return;
				settings.gameplay[key][game] = nums;
				persist();
			});
		};
		bindOrder('set-primaryorder', 'primaryOrder');
		bindOrder('set-secondaryorder', 'secondaryOrder');
		bindSetting('set-reticlecolor', function (e) {
			const hex = /^#([0-9a-f]{6})$/i.exec(e.value);
			if (hex) {
				settings.graphics.reticleColor[0] = Number.parseInt(hex[1].slice(0, 2), 16);
				settings.graphics.reticleColor[1] = Number.parseInt(hex[1].slice(2, 4), 16);
				settings.graphics.reticleColor[2] = Number.parseInt(hex[1].slice(4, 6), 16);
			}
		});
		bindSetting('set-autoselect', function (e) { settings.gameplay.autoSelect = Number(e.value); });
		bindSetting('set-cycleautoselect', function (e) { settings.gameplay.cycleAutoSelect = e.checked; });
		bindSetting('set-cockpit', function (e) {
			settings.graphics.cockpit = Number(e.value);
			store.setItem(cockpitChoiceKey(), e.value);
		});
		bindSetting('set-missileview', function (e) { settings.gameplay.missileView = Number(e.value); });
		bindSetting('set-headlight-default', function (e) { settings.gameplay.headlightDefault = e.checked; });
		$('set-launch').addEventListener('input', function () { setLaunchFullscreen($('set-launch').value !== 'windowed'); });
		$('set-callsign').addEventListener('input', function () { setCallsign($('set-callsign').value); });
		$('s-smooth').addEventListener('input', function () { store.setItem('dxx.smooth', $('s-smooth').value); });
		$('keys-reset').addEventListener('click', function () {
			if (!window.confirm('Reset all key bindings to their defaults?'))
				return;
			listening = null;
			DxxSettings.resetKeys(settings);
			persist();
			syncSettingsForm();
		});
		$('pilot-export-zip').addEventListener('click', function () { exportPilot('bundle'); });
		$('pilot-export-plx').addEventListener('click', function () { exportPilot('raw'); });
		$('pilot-import').addEventListener('click', function () {
			if (!booted)
				$('pilot-file').click();
		});
		$('pilot-file').addEventListener('change', function () {
			const input = $('pilot-file');
			const file = input.files && input.files[0];
			input.value = '';
			importPilotFile(file);
		});
		for (const t of document.querySelectorAll('.set-tab'))
			t.addEventListener('click', function () { showTab(t.dataset.tab); });
		syncSettingsForm();
		showTab('graphics');
	}

	/* ---- match replays ---- */

	let replayEntries = [];
	let replayPlayer = null;
	let replayViewer = null;
	let replaySeeking = false;

	function replayStatus(text, bad) {
		const el = $('replays-status');
		el.textContent = text || '';
		el.style.color = bad ? '#ff9a9a' : '';
	}

	function replayDuration(ms) {
		return DxxReplay.formatTime(ms);
	}

	function replayRowScoreboard(r) {
		const players = (r.scoreboard || r.players || []).slice(0, 6);
		if (!players.length)
			return '—';
		return players.map(function (p) { return (p.callsign || 'Pilot') + ' ' + (p.score || 0); }).join(', ');
	}

	function renderReplayList(data) {
		const body = $('replays-body');
		body.textContent = '';
		replayEntries = data.replays || [];
		if (!replayEntries.length) {
			const tr = document.createElement('tr');
			const td = document.createElement('td');
			td.colSpan = 6;
			td.className = 'rp-empty';
			td.textContent = data.total ? 'No replays match this filter.' : 'No recorded matches yet. Play on a dedicated server, then come back.';
			tr.appendChild(td);
			body.appendChild(tr);
			return;
		}
		for (const r of replayEntries) {
			const tr = document.createElement('tr');
			const cells = [
				r.started_at ? new Date(r.started_at).toLocaleString() : '',
				(r.mission_title || r.mission || '') + ' / ' + (r.level || 1),
				r.mode || '',
				replayRowScoreboard(r),
				replayDuration(r.duration_ms),
			];
			for (const text of cells) {
				const td = document.createElement('td');
				td.textContent = text;
				tr.appendChild(td);
			}
			const actions = document.createElement('td');
			actions.className = 'rp-actions';
			const watch = document.createElement('button');
			watch.type = 'button';
			watch.textContent = 'Watch';
			watch.addEventListener('click', function () { watchReplayEntry(r); });
			const download = document.createElement('button');
			download.type = 'button';
			download.className = 'link-btn';
			download.textContent = 'Download';
			download.addEventListener('click', function () { downloadReplay(r); });
			actions.append(watch, download);
			tr.appendChild(actions);
			body.appendChild(tr);
		}
	}

	async function loadReplays() {
		replayStatus('Loading replays...');
		const params = new URLSearchParams({limit: '50'});
		const gameFilter = $('replays-game').value;
		const search = $('replays-search').value.trim();
		if (gameFilter)
			params.set('game', gameFilter);
		if (search)
			params.set('q', search);
		try {
			const res = await fetch('/api/replays?' + params.toString(), {cache: 'no-store'});
			if (!res.ok)
				throw new Error('HTTP ' + res.status);
			const data = await res.json();
			renderReplayList(data);
			replayStatus(data.total ? ('Showing ' + replayEntries.length + ' of ' + data.total + ' recorded matches') : '');
		} catch (e) {
			replayEntries = [];
			renderReplayList({replays: []});
			replayStatus('Could not load replays: ' + e.message, true);
		}
	}

	function downloadReplay(entry) {
		const a = document.createElement('a');
		a.href = entry.download_url || ('/api/replays/' + encodeURIComponent(entry.id));
		a.download = (entry.id || 'replay') + '.dxr';
		document.body.appendChild(a);
		a.click();
		a.remove();
	}

	function replayTitle(entry, metadata) {
		metadata = metadata || {};
		const map = entry.mission_title || entry.title || metadata.mission_title || metadata.mission || 'Match';
		const level = entry.level || metadata.level || 1;
		return map + ' / Level ' + level + (entry.mode ? ' · ' + entry.mode : '');
	}

	async function watchReplayEntry(entry) {
		replayStatus('Loading replay...');
		try {
			const res = await fetch(entry.download_url || ('/api/replays/' + encodeURIComponent(entry.id)), {cache: 'no-store'});
			if (!res.ok)
				throw new Error('HTTP ' + res.status);
			const buffer = await res.arrayBuffer();
			const replay = DxxReplay.parse(buffer);
			openReplayPlayer(replay, entry);
			replayStatus('');
		} catch (e) {
			replayStatus('Could not play replay: ' + e.message, true);
		}
	}

	async function watchReplayFile(file) {
		if (!file)
			return;
		if (file.size > (128 << 20)) {
			replayStatus('That replay is larger than the 128 MiB safety limit.', true);
			return;
		}
		replayStatus('Reading ' + file.name + '...');
		try {
			const buffer = await file.arrayBuffer();
			const replay = DxxReplay.parse(buffer);
			openReplayPlayer(replay, {id: file.name, mission_title: file.name, mode: replay.metadata.mode || ''});
			replayStatus('');
		} catch (e) {
			replayStatus('Not a valid replay: ' + e.message, true);
		}
	}

	function replayBookmarkLabel(replay, bookmark) {
		return DxxReplay.formatTime(bookmark.t) + '  ' + bookmark.label;
	}

	function openReplayPlayer(replay, entry) {
		closeReplayPlayer();
		const canvas = $('replay-canvas');
		canvas.width = Math.max(640, Math.floor(window.innerWidth));
		canvas.height = Math.max(360, Math.floor(window.innerHeight));
		replayPlayer = DxxReplay.createPlayer(replay);
		$('replay-title').textContent = replayTitle(entry || {}, replay.metadata);
		const subtitle = [];
		if (entry && entry.started_at)
			subtitle.push(new Date(entry.started_at).toLocaleString());
		if (replay.duration)
			subtitle.push('Duration ' + DxxReplay.formatTime(replay.duration));
		if (replay.metadata && replay.metadata.level_sha256)
			subtitle.push('Level ' + String(replay.metadata.level_sha256).slice(0, 8));
		$('replay-subtitle').textContent = subtitle.join(' · ');
		const select = $('replay-follow');
		select.textContent = '';
		for (const id of replayPlayer.ids()) {
			const option = document.createElement('option');
			option.value = String(id);
			option.textContent = replayPlayer.name(id);
			select.appendChild(option);
		}
		select.value = String(replayPlayer.follow);
		const bookmarks = $('replay-bookmarks');
		bookmarks.textContent = '';
		for (const b of replayPlayer.bookmarks()) {
			const li = document.createElement('li');
			const button = document.createElement('button');
			button.type = 'button';
			button.textContent = replayBookmarkLabel(replay, b);
			button.addEventListener('click', function () {
				replayPlayer.seek(b.t);
				replayPlayer.pause();
				updateReplayHud();
			});
			li.appendChild(button);
			bookmarks.appendChild(li);
		}
		if (!bookmarks.children.length) {
			const li = document.createElement('li');
			li.textContent = 'No player kills in this match.';
			bookmarks.appendChild(li);
		}
		const chat = $('replay-chat');
		chat.textContent = '';
		for (const line of replayPlayer.chat()) {
			const li = document.createElement('li');
			li.textContent = DxxReplay.formatTime(line.t) + '  ' + line.name + ': ' + line.text;
			chat.appendChild(li);
		}
		if (!chat.children.length) {
			const li = document.createElement('li');
			li.textContent = 'No public chat.';
			chat.appendChild(li);
		}
		$('replay-seek').max = String(Math.max(1, replay.duration));
		$('replay-duration').textContent = replayDuration(replay.duration);
		$('replay-player').hidden = false;
		document.body.classList.add('replay-open');
		replayViewer = DxxReplay.createViewer(canvas, replayPlayer, {onFrame: updateReplayHud});
		replayViewer.start();
		updateReplayHud();
	}

	function closeReplayPlayer() {
		if (replayViewer) {
			replayViewer.stop();
			replayViewer = null;
		}
		replayPlayer = null;
		$('replay-player').hidden = true;
		document.body.classList.remove('replay-open');
	}

	function updateReplayHud() {
		if (!replayPlayer)
			return;
		$('replay-time').textContent = replayDuration(replayPlayer.time);
		if (!replaySeeking)
			$('replay-seek').value = String(Math.round(replayPlayer.time));
		$('replay-play').textContent = replayPlayer.playing ? 'Pause' : 'Play';
		$('replay-freefly').classList.toggle('active', replayPlayer.freeFly);
		$('replay-automap').classList.toggle('active', replayPlayer.automap);
		$('replay-follow').value = String(replayPlayer.follow);
		for (const b of document.querySelectorAll('#replay-speeds button'))
			b.classList.toggle('active', Number(b.dataset.speed) === replayPlayer.speed);
	}

	function openReplays() {
		openModal('replays-modal');
		loadReplays();
	}

	/* ---- wiring ---- */

	$('btn-replays').addEventListener('click', openReplays);
	$('replays-game').addEventListener('change', loadReplays);
	$('replays-search').addEventListener('input', function () {
		if (replaySearchTimer)
			clearTimeout(replaySearchTimer);
		replaySearchTimer = setTimeout(loadReplays, 200);
	});
	let replaySearchTimer = 0;
	$('replays-drop').addEventListener('click', function () { $('replays-file').click(); });
	$('replays-drop').addEventListener('keydown', function (e) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			$('replays-file').click();
		}
	});
	$('replays-drop').addEventListener('dragover', function (e) {
		e.preventDefault();
		$('replays-drop').classList.add('drag');
	});
	$('replays-drop').addEventListener('dragleave', function () { $('replays-drop').classList.remove('drag'); });
	$('replays-drop').addEventListener('drop', function (e) {
		e.preventDefault();
		$('replays-drop').classList.remove('drag');
		watchReplayFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
	});
	$('replays-file').addEventListener('change', function () {
		const input = $('replays-file');
		const file = input.files && input.files[0];
		input.value = '';
		watchReplayFile(file);
	});
	$('replay-close').addEventListener('click', closeReplayPlayer);
	$('replay-play').addEventListener('click', function () { replayPlayer.toggle(); updateReplayHud(); });
	$('replay-follow-prev').addEventListener('click', function () { replayPlayer.cycleFollow(-1); updateReplayHud(); });
	$('replay-follow-next').addEventListener('click', function () { replayPlayer.cycleFollow(1); updateReplayHud(); });
	$('replay-follow').addEventListener('change', function () {
		replayPlayer.setFollow(Number($('replay-follow').value));
		updateReplayHud();
	});
	$('replay-freefly').addEventListener('click', function () { replayPlayer.toggleFreeFly(); updateReplayHud(); });
	$('replay-automap').addEventListener('click', function () { replayPlayer.toggleAutomap(); updateReplayHud(); });
	for (const button of document.querySelectorAll('#replay-speeds button'))
		button.addEventListener('click', function () { replayPlayer.setSpeed(Number(button.dataset.speed)); updateReplayHud(); });
	$('replay-seek').addEventListener('input', function () {
		replaySeeking = true;
		replayPlayer.seek(Number($('replay-seek').value));
		updateReplayHud();
	});
	$('replay-seek').addEventListener('change', function () {
		replaySeeking = false;
		replayPlayer.seek(Number($('replay-seek').value));
	});
	for (const tab of document.querySelectorAll('.game-tab'))
		tab.addEventListener('click', function () { if (!booted) { setGame(tab.dataset.game); syncTabUrl(); } });
	$('data-open').addEventListener('click', function () { openDataModal(''); });
	$('data-dropzone').addEventListener('click', openFileChooser);
	$('data-dropzone').addEventListener('keydown', function (e) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			openFileChooser();
		}
	});
	$('data-dropzone').addEventListener('dragover', function (e) { e.preventDefault(); $('data-dropzone').classList.add('drag'); });
	$('data-dropzone').addEventListener('dragleave', function () { $('data-dropzone').classList.remove('drag'); });
	$('data-dropzone').addEventListener('drop', function (e) {
		e.preventDefault();
		$('data-dropzone').classList.remove('drag');
		loadZipFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
	});
	$('data-file').addEventListener('change', function () {
		const input = $('data-file');
		const file = input.files && input.files[0];
		input.value = '';
		loadZipFile(file);
	});
	$('data-url-form').addEventListener('submit', function (e) { e.preventDefault(); loadZipUrl(); });
	$('data-ok').addEventListener('click', closeModals);
	$('data-clear-open').addEventListener('click', confirmClearGame);
	$('btn-create').addEventListener('click', openCreate);
	$('cg-mission').addEventListener('change', function () { updateLevels(); updateModes(); });
	$('cg-mode').addEventListener('change', function () {
		updateModes();
		const kills = $('cg-kills');
		if ($('cg-mode').value === 'team_anarchy') {
			kills.value = '40';
			autoTeamKillGoal = true;
		} else {
			if (autoTeamKillGoal && kills.value === '40')
				kills.value = '20';
			autoTeamKillGoal = false;
		}
	});
	$('cg-kills').addEventListener('input', function () { autoTeamKillGoal = false; });
	$('cg-level').addEventListener('change', function () { refreshPreview('cg', createPreviewRequest()); });
	$('cg-pack').addEventListener('change', function () {
		fillMissionSelect('cg-mission', 'cg-pack', 'cg-mission-search', '');
		updateLevels();
		updateModes();
	});
	$('cg-mission-search').addEventListener('input', function () {
		fillMissionSelect('cg-mission', 'cg-pack', 'cg-mission-search', $('cg-mission').value);
		updateLevels();
		updateModes();
	});
	$('create-form').addEventListener('submit', submitCreate);
	$('lb-leave').addEventListener('click', function () { forgetRoom(); endLobby(''); });
	// Short phones collapse the roster to its heading (with the count); tapping the heading opens it.
	$('lb-people-head').addEventListener('click', function () {
		if ($('lb-teams').hidden)
			$('lb-people-head').parentNode.classList.toggle('open');
	});
	$('lb-edit').addEventListener('click', openEditGame);
	$('lb-settings').addEventListener('click', openLobbySettings);
	$('cg-cancel').addEventListener('click', dismissModal);
	$('lb-cancel').addEventListener('click', cancelLobby);
	$('lb-start').addEventListener('click', startLobby);
	for (const team of ['blue', 'red']) {
		const button = $('lb-switch-' + team);
		button.addEventListener('click', function () {
			if (!button.hidden)
				switchLobbyTeam(lobbyView);
		});
	}
	$('lb-balance').addEventListener('click', function () { return hostTeamAction('/balance-teams'); });
	$('lb-auto-balance').addEventListener('change', function () {
		return hostTeamAction('/auto-balance', {autoBalance: $('lb-auto-balance').checked});
	});
	$('lb-rejoin').addEventListener('click', rejoinMatch);
	$('lb-chat-form').addEventListener('submit', function (e) { e.preventDefault(); sendLobbyChat(); });
	$('lb-view-level').addEventListener('click', openLevelView);
	$('lv-ok').addEventListener('click', closeLevelView);
	$('iv-join').addEventListener('click', submitInviteJoin);
	$('iv-cancel').addEventListener('click', cancelInvite);
	$('iv-callsign').addEventListener('input', function () {
		setCallsign($('iv-callsign').value);
		$('iv-callsign-msg').textContent = checkCallsign($('iv-callsign').value).message;
		renderInvite();
	});
	$('iv-data-dropzone').addEventListener('click', function () { if (!inviteInstalling) $('iv-data-file').click(); });
	$('iv-data-dropzone').addEventListener('keydown', function (e) {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			if (!inviteInstalling)
				$('iv-data-file').click();
		}
	});
	$('iv-data-dropzone').addEventListener('dragover', function (e) {
		e.preventDefault();
		$('iv-data-dropzone').classList.add('over');
	});
	$('iv-data-dropzone').addEventListener('dragleave', function () { $('iv-data-dropzone').classList.remove('over'); });
	$('iv-data-dropzone').addEventListener('drop', function (e) {
		e.preventDefault();
		$('iv-data-dropzone').classList.remove('over');
		if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length)
			loadInviteZipFile(e.dataTransfer.files[0]);
	});
	$('iv-data-file').addEventListener('change', function () {
		loadInviteZipFile($('iv-data-file').files && $('iv-data-file').files[0]);
	});
	$('iv-data-url-form').addEventListener('submit', function (e) {
		e.preventDefault();
		loadInviteZipUrl();
	});
	$('cs-ok').addEventListener('click', function () {
		closeModals();
		$('s-callsign').focus();
		if (pendingInvite)
			resumeInviteLobby();
	});
	$('pw-form').addEventListener('submit', submitPassword);
	$('btn-settings').addEventListener('click', function () { syncSettingsForm(); openModal('settings-modal'); });
	$('btn-about').addEventListener('click', function () { openModal('about-modal'); });
	$('about-ok').addEventListener('click', closeModals);
	$('notice-ok').addEventListener('click', closeNotice);
	$('resume-join').addEventListener('click', function () {
		const s = resumeListing;
		resumeListing = null;
		closeModals();
		// This click is the fullscreen and audio gesture of the normal join path.
		if (s)
			joinServer(s);
	});
	$('resume-dismiss').addEventListener('click', function () {
		resumeListing = null;
		forgetRoom();
		closeModals();
	});
	for (const tab of document.querySelectorAll('.mode-tab'))
		tab.addEventListener('click', function () { setMode(tab.dataset.mode, true); });
	setMode(mode);
	window.addEventListener('popstate', applyTabUrl);
	$('launch-fullscreen').addEventListener('click', function () { start(true, ''); });
	$('launch-windowed').addEventListener('click', function () { start(false, ''); });
	for (const btn of document.querySelectorAll('.modal-close'))
		btn.addEventListener('click', function () { dismissModal(); });
	// Clicking the backdrop closes a modal, except the Settings, Create Game, password and Game Data windows: only their X
	// (or OK) closes them, so a half-filled form, an edit in progress or a running install is not lost.
	for (const id of MODALS) {
		if (id === 'notice-modal') {
			$(id).addEventListener('click', function (e) { if (e.target === $(id)) closeNotice(); });
			continue;
		}
		if (id === 'settings-modal' || id === 'create-modal' || id === 'password-modal' || id === 'data-modal' || id === 'invite-modal' || id === 'resume-modal')
			continue;
		$(id).addEventListener('click', function (e) { if (e.target === $(id)) { stopListening(); closeModals(); } });
	}
	document.addEventListener('keydown', function (e) {
		if (replayPlayer && !$('replay-player').hidden && !(e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName || ''))) {
			if (e.key === 'Escape') {
				e.preventDefault();
				closeReplayPlayer();
				return;
			}
			if (e.key === ' ') {
				e.preventDefault();
				replayPlayer.toggle();
				updateReplayHud();
				return;
			}
			if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
				e.preventDefault();
				replayPlayer.seek(replayPlayer.time + (e.key === 'ArrowLeft' ? -5000 : 5000));
				updateReplayHud();
				return;
			}
		}
		if (booted)
			return;
		if (onRebindKey(e))
			return;
		if (e.key === 'Escape')
			dismissModal();
	}, true);
	for (const id of ['f-text', 'f-mode', 'f-players'])
		$(id).addEventListener('input', renderServers);
	// Joining is fullscreen unless the user has explicitly chosen windowed.
	$('join-fullscreen').checked = launchFullscreen();
	$('join-fullscreen').addEventListener('change', function () { setLaunchFullscreen($('join-fullscreen').checked); });
	$('lb-fullscreen').checked = launchFullscreen();
	$('lb-fullscreen').addEventListener('change', function () { setLaunchFullscreen($('lb-fullscreen').checked); });
	$('s-callsign').value = callsign();
	updateCallsignMessage();
	$('s-callsign').addEventListener('input', function () { setCallsign($('s-callsign').value); });
	// Establish the selected pilot's profile (and begin its native-value read)
	// before the Settings controls are wired, so the first edit is replayed
	// over the native values instead of being saved as defaults.
	ensureProfile();
	setupSettings();
	canvas.addEventListener('click', function () { canvas.focus(); });
	window.addEventListener('error', function (e) { window.dxxFatal = e.message; hideBootOverlay(); });

	window.DxxShell = {pilotName: pilotName, setGame: setGame, start: start, joinServer: joinServer, refreshData: refreshData,
		loadZipFile: loadZipFile, loadZipUrl: loadZipUrl, loadInviteZipFile: loadInviteZipFile, clearGame: clearGame, openDataModal: openDataModal,
		exportPilot: exportPilot, importPilotFile: importPilotFile, pilotFileBase: DxxSettings.pilotFileBase,
		settings: function () { return settings; }, openModal: openModal, closeModals: closeModals, onRebindKey: onRebindKey, checkCallsign: checkCallsign,
		lobby: function () { return lobbyView; }, openInvite: openInvite,
		openReplays: openReplays, loadReplays: loadReplays, watchReplayEntry: watchReplayEntry,
		watchReplayFile: watchReplayFile, closeReplayPlayer: closeReplayPlayer,
		replayPlayer: function () { return replayPlayer; }, replayViewer: function () { return replayViewer; },
		reloadToBrowser: reloadToBrowser, isPhone: isPhone};
	window.dxxReload = reloadToBrowser;

	// Opens an invite link (/?lobby=<id>, or the older /?room=<id>): resolve the room by id, including an unlisted one.  A
	// lobby opens at once when this browser has a callsign and the game's retail data; otherwise the Join Lobby window
	// collects what is missing first, and Cancel there returns to the server browser.  A live match uses the normal
	// join flow.
	async function openInvite(id) {
		try {
			const r = await fetch('/api/servers/' + encodeURIComponent(id), {cache: 'no-store'});
			if (!r.ok) {
				const message = 'That invite link is invalid, or the room has closed.';
				if (r.status === 404)
					closedRoom(id, message);
				else {
					showNotice(message, 'Invite');
					clearLobbyLink();
				}
				return;
			}
			let s = await r.json();
			// view=lobby asks for the room's lobby window whatever phase the room is in (a live match is read-only).
			if (!DxxBrowser.isLobby(s)) {
				if (query.get('view') !== 'lobby') {
					joinServer(s);
					return;
				}
				s = matchLobbyListing(s);
			}
			const inviteGame = DxxBrowser.gameKey(s.game);
			if (inviteGame && inviteGame !== game)
				setGame(inviteGame);
			whenDataCurrent(function (ready) {
				if (hasCallsign() && ready) {
					pendingInvite = s;
					resumeInviteLobby();
				} else {
					openInviteJoin(s, ready);
				}
			});
		} catch (e) {
			showNotice('Could not open that invite link.', 'Invite');
		}
	}

	/* ---- reload: lead back to the room this tab was in ---- */

	// The match the reloaded tab may rejoin, shown in the resume prompt.
	let resumeListing = null;
	// The lobby a reload reopened; if its socket is refused because the game is starting, poll for the match.
	let resumeLobbyId = null;

	// After a reload: a lobby still in staging reopens its window; a match this browser may join gets a one-click
	// prompt (the click is the fullscreen and audio gesture, so nothing boots on its own).  Anything else falls back
	// to the normal list without a word.
	async function resumeRememberedRoom(polls) {
		let id = null;
		try { id = sessionStore.getItem(LAST_ROOM_KEY); } catch (e) { /* no storage */ }
		if (!id || booted || lobbyView)
			return;
		try {
			const r = await fetch('/api/servers/' + encodeURIComponent(id), {cache: 'no-store'});
			if (!r.ok) {
				forgetRoom();
				return;
			}
			const s = await r.json();
			if (DxxBrowser.isLobby(s)) {
				if (polls) {
					// Still staging while its game spawns: look again shortly.
					if (polls > 1)
						setTimeout(function () { resumeRememberedRoom(polls - 1); }, 1000);
					return;
				}
				resumeLobbyId = id;
				openInvite(id);
				return;
			}
			const check = await DxxBrowser.checkJoin(netDeps(), base, id);
			if (!check.ok || check.unchecked) {
				forgetRoom();
				return;
			}
			resumeListing = s;
			$('resume-name').textContent = s.name || 'your match';
			openModal('resume-modal');
		} catch (e) {
			forgetRoom();
		}
	}

	/* ---- Join Lobby: the pre-lobby window for an invite link ---- */

	// The lobby being joined, and which of the callsign and game data it still needed when the window opened.  Each
	// section shows only if it was missing, and stays visible while it is filled in.
	let inviteJoin = null;
	let inviteNeeds = {callsign: false, data: false};
	let inviteInstalling = false;

	function openInviteJoin(s, dataOk) {
		inviteJoin = s;
		inviteNeeds = {callsign: !hasCallsign(), data: !dataOk};
		$('iv-callsign-section').hidden = !inviteNeeds.callsign;
		$('iv-data-section').hidden = !inviteNeeds.data;
		$('iv-callsign').value = callsign();
		$('iv-callsign-msg').textContent = '';
		$('iv-data-detail').textContent = '';
		$('iv-data-bar').hidden = true;
		openModal('invite-modal');
		renderInvite();
		(inviteNeeds.callsign ? $('iv-callsign') : $('iv-data-dropzone')).focus();
	}

	function renderInvite() {
		if (!inviteJoin)
			return;
		const name = GAME_NAME[game] || 'Descent';
		$('iv-lobby').textContent = 'You are joining ' + (inviteJoin.name || 'a lobby') + '.';
		const status = $('iv-data-status');
		if (dataReady) {
			status.textContent = name + ' retail data ready.';
			status.className = 'ok';
		} else {
			status.textContent = (cachedEdition === 'shareware' ? RETAIL_NEEDED + ': load your ' + name + ' retail .zip to join.'
				: 'No ' + name + ' game data yet: load your retail .zip to join.');
			status.className = 'need';
		}
		$('iv-data-load').hidden = dataReady;
		$('iv-data-dropzone').classList.toggle('busy', inviteInstalling);
		$('iv-data-url').disabled = inviteInstalling;
		$('iv-data-url-load').disabled = inviteInstalling;
		$('iv-join').disabled = !(hasCallsign() && dataReady && !inviteInstalling);
	}

	// Cancel (and X and Esc): forget the invite and go to the server browser.
	function cancelInvite() {
		inviteJoin = null;
		pendingInvite = null;
		closeModals();
		try { history.replaceState(null, '', '/'); } catch (e) { /* no history API */ }
		setMode('multiplayer', true);
	}

	function submitInviteJoin() {
		const s = inviteJoin;
		if (!s || !hasCallsign() || !dataReady || inviteInstalling)
			return;
		inviteJoin = null;
		closeModals();
		pendingInvite = s;
		resumeInviteLobby();
	}

	function inviteSetDetail(text, cls) {
		const detail = $('iv-data-detail');
		detail.textContent = text;
		detail.className = 'field-msg' + (cls ? ' ' + cls : '');
	}

	function inviteProgress(text, fraction) {
		$('iv-data-fill').style.width = Math.round(100 * Math.max(0, Math.min(1, fraction))) + '%';
		inviteSetDetail(text, '');
	}

	function inviteZipReport(p) {
		if (p.phase === 'download')
			return inviteProgress('Downloading ' + fmtBytes(p.received) + (p.total ? ' of ' + fmtBytes(p.total) : '') + '...', p.total ? p.received / p.total : 0);
		if (p.phase === 'extract')
			return inviteProgress('Unpacking ' + p.name + ' (' + p.index + '/' + p.count + ')...', p.index / p.count);
		return inviteProgress('Saving to browser storage...', 1);
	}

	async function runInviteInstall(task) {
		if (inviteInstalling)
			return;
		inviteInstalling = true;
		$('iv-data-bar').hidden = false;
		$('iv-data-fill').style.width = '0';
		renderInvite();
		try {
			inviteSetDetail(await task(), 'ok');
		} catch (e) {
			inviteSetDetail(String(e && e.message || e), 'err');
		}
		inviteInstalling = false;
		$('iv-data-bar').hidden = true;
		bumpDataEpoch();
		await refreshData();
		renderInvite();
	}

	function loadInviteZipFile(file) {
		if (!file)
			return;
		if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip') {
			inviteSetDetail('Choose a .zip file of your ' + GAME_NAME[game] + ' game data.', 'err');
			return;
		}
		return runInviteInstall(async function () {
			const names = await DxxShareware.installFromZipFile(window.indexedDB, game, file, inviteZipReport);
			return GAME_NAME[game] + ' retail data installed (' + names.length + ' files from ' + file.name + ').';
		});
	}

	function loadInviteZipUrl() {
		const url = $('iv-data-url').value.trim();
		if (!/^https?:\/\/\S+$/i.test(url)) {
			inviteSetDetail('Paste a link that starts with http:// or https://.', 'err');
			return;
		}
		return runInviteInstall(async function () {
			const names = await DxxShareware.installFromZipUrl({fetch: window.fetch.bind(window), indexedDB: window.indexedDB}, game, url, inviteZipReport);
			$('iv-data-url').value = '';
			return GAME_NAME[game] + ' retail data installed (' + names.length + ' files).';
		});
	}

	// Continues a lobby invite once a callsign is known: a passworded lobby
	// asks for its password inline, otherwise the lobby window opens directly.
	function resumeInviteLobby() {
		const s = pendingInvite;
		pendingInvite = null;
		if (!s)
			return;
		openLobby(s);
	}

	/* ---- ?datalink=<url>: install the selected game's data zip from a link as the page opens ---- */

	// Shows the loading container while the zip downloads and installs in the background.  On success the container
	// goes away and the page is there to use; on any failure it says so and offers Continue.  Resolves either way.
	// Drops the parameter so a reload (or a tab click's new address) does not download the zip again.
	function dropDataLinkParam() {
		try {
			const q = new URLSearchParams(location.search);
			q.delete('datalink');
			const s = q.toString();
			history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + location.hash);
		} catch (e) { /* no history API */ }
	}

	async function runDataLink(url) {
		const modal = $('datalink-modal'), status = $('dl-status');
		const fail = function () {
			status.textContent = 'Error, data link invalid.';
			status.className = 'dl-status err';
			$('dl-bar').hidden = true;
			$('dl-continue').hidden = false;
			$('dl-continue').focus();
			return new Promise(function (resolve) {
				$('dl-continue').addEventListener('click', function () { modal.hidden = true; resolve(); });
			});
		};
		status.textContent = 'Loading game data...';
		status.className = 'dl-status';
		$('dl-fill').style.width = '0';
		$('dl-bar').hidden = false;
		$('dl-continue').hidden = true;
		modal.hidden = false;
		dropDataLinkParam();
		if (!/^https?:\/\/\S+$/i.test(url))
			return fail();
		if (installing)
			return fail();
		setInstalling(true);
		try {
			await DxxShareware.installFromZipUrl({fetch: window.fetch.bind(window), indexedDB: window.indexedDB}, game, url, function (p) {
				if (p.phase === 'download')
					$('dl-fill').style.width = Math.round(100 * (p.total ? p.received / p.total : 0)) + '%';
				else if (p.phase === 'extract')
					$('dl-fill').style.width = Math.round(100 * p.index / p.count) + '%';
				status.textContent = p.phase === 'download' ? 'Downloading game data...' : p.phase === 'extract' ? 'Unpacking game data...' : 'Saving to browser storage...';
			});
		} catch (e) {
			setInstalling(false);
			return fail();
		}
		setInstalling(false);
		bumpDataEpoch();
		await refreshData();
		modal.hidden = true;
	}

	fetch('/api/web-config').then(function (r) { return r.json(); }).catch(function () { return {shareware: {}}; }).then(async function (cfg) {
		webConfig = cfg;
		setGame(game);
		serverBrowserReady = true;
		syncServerBrowser();
		const dataLink = (query.get('datalink') || '').trim();
		if (query.has('datalink')) {
			// Retail data for the selected game is already installed: the link is ignored, nothing is downloaded.
			await refreshData();
			if (dataReady)
				dropDataLinkParam();
			else
				await runDataLink(dataLink);
		}
		const invite = DxxBrowser.inviteRoomId(query);
		if (invite)
			openInvite(invite);
		else if (query.has('autostart'))
			start(false, '');
		else
			resumeRememberedRoom();
	});
}());
