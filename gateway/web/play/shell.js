/*
 * Browser shell for the D1X / D2X Emscripten builds served by dxx-gateway:
 * multiplayer-first server browser, game selector, retail game data loader, a
 * separate Singleplayer launcher, out-of-game Settings & Controls, on-demand
 * mission downloads, map vote overlay and server notices.  The engine is booted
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
	let rtt = null;
	let booted = false;
	let installing = false;
	let settings = DxxSettings.load(store);
	let pollTimer = 0;
	const viewport = $('viewport');
	const canvas = $('canvas');
	const launch = $('launch');
	const base = '';
	// The Singleplayer / Multiplayer tabs swap the launcher and the server browser.  /singleplayer
	// (served by the gateway as this same shell) opens on the launcher.
	let mode = /\/singleplayer\/?$/.test(location.pathname) ? 'singleplayer' : 'multiplayer';
	function setMode(m, fromTab) {
		mode = m;
		if (m === 'singleplayer')
			document.body.classList.add('sp-page');
		else
			document.body.classList.remove('sp-page');
		for (const tab of document.querySelectorAll('.mode-tab'))
			tab.setAttribute('aria-selected', tab.dataset.mode === m ? 'true' : 'false');
		if (fromTab && typeof history !== 'undefined' && history.replaceState)
			history.replaceState(null, '', (m === 'singleplayer' ? '/singleplayer' : '/') + location.search);
	}

	function append(text) {
		(window.dxxLog = window.dxxLog || []).push(text);
		console.log(text);
	}

	function fmtBytes(n) {
		return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
	}

	/* ---- game selection, favicon, title, launch icon ---- */

	function setGame(g) {
		game = g;
		store.setItem('dxx.game', g);
		const id = g + 'x-rebirth';
		document.title = 'DXX-Rebirth-Web';
		$('favicon-png').href = '/assets/' + id + '.png';
		$('favicon-ico').href = '/assets/' + id + '.ico';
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
		dataReady = false;
		dataSettled = false;
		cachedEdition = null;
		renderBadge();
		refreshData().then(promptRetailIfStale);
		renderServers();
		updateCreateButton();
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
			renderServers();
			renderBadge();
			renderDataModal();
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
	function promptRetailIfStale() {
		if (cachedEdition === 'shareware')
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
	function withCurrentData(fn) {
		whenDataCurrent(function (ready) {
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
	async function dataStillReady(forGame) {
		if (forGame === game)
			await refreshData();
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

	function rttClass(ms) { return ms < 60 ? 'rtt-good' : ms < 150 ? 'rtt-ok' : 'rtt-bad'; }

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
		for (const s of list) {
			const tr = document.createElement('tr');
			tr.className = 'server';
			tr.setAttribute('data-server-id', s.id);
			const cells = [s.name, s.mode || '-',
				(s.mission_title || s.mission || '-') + (s.level ? ' L' + s.level : ''), s.players + '/' + s.max_players];
			cells.forEach(function (c, i) {
				const td = document.createElement('td');
				td.textContent = c;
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
					badge.textContent = 'LOBBY';
					badge.title = 'Waiting for the host to start the game';
					td.appendChild(badge);
				}
				if (i === 0 && s.password_required)
					td.appendChild(lockIcon());
				tr.appendChild(td);
			});
			const rttCell = document.createElement('td');
			if (rtt !== null) {
				const total = rtt + (s.ping_ms || 0);
				rttCell.textContent = total + ' ms';
				rttCell.className = rttClass(total);
			} else
				rttCell.textContent = '-';
			tr.appendChild(rttCell);
			const joinCell = document.createElement('td');
			const join = document.createElement('button');
			join.type = 'button';
			join.className = 'join';
			join.dataset.bitmap = '2';
			join.textContent = DxxBrowser.joinLabel(s);
			join.disabled = !s.online;
			join.title = dataReady ? '' : 'Load your game data first (opens Game Data)';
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
				td.colSpan = 6;
				const roster = (s.player_list || []).map(function (p) {
					return p.name + (p.team ? ' [' + p.team + ']' : '') + ' ' + p.kills + '/' + p.deaths;
				});
				td.textContent = roster.length ? roster.join('   ') : 'No players connected.';
				rr.appendChild(td);
				body.appendChild(rr);
			}
		}
		$('server-status').textContent = list.length + ' of ' + gameServers.length + ' servers shown'
			+ (rtt !== null ? ' - gateway RTT ' + rtt + ' ms' : '');
	}

	async function pollServers() {
		const deps = {fetch: window.fetch.bind(window), now: function () { return performance.now(); }};
		try {
			servers = await DxxBrowser.fetchServers(deps, base);
			rtt = await DxxBrowser.measureRtt(deps, base, 3);
		} catch (e) {
			$('server-status').textContent = 'Server list unavailable: ' + (e && e.message || e);
			return;
		}
		if (!booted)
			renderServers();
	}

	/* ---- engine exit: back to the server browser ---- */

	// Called when the engine exits cleanly (match over, quit, or singleplayer
	// Quit).  Fatal boot errors go through onAbort and never reach this.
	function reloadToBrowser() {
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
		const go = function () {
			const q = new URLSearchParams(location.search);
			if (q.has('autostart')) {
				q.delete('autostart');
				const s = q.toString();
				location.assign(location.pathname + (s ? '?' + s : '') + (location.hash || ''));
			} else
				location.reload();
		};
		if (M && M.dxxFlushFS)
			M.dxxFlushFS(go);
		else
			go();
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

	function boot(opts) {
		if (booted)
			return;
		booted = true;
		clearInterval(pollTimer);
		document.body.classList.add('in-game');
		launch.classList.add('hidden');
		closeModals();
		const args = ['-hogdir', '/data', '-net-smooth-ms', String(Number(store.getItem('dxx.smooth') || 60))]
			.concat(DxxShareware.engineArgs(game, cachedSizes));
		// Joining a server goes straight into the match: no intro screens or
		// movies, and the pilot is created on first use instead of prompting.
		if (opts.join)
			args.push('-notitles', '-nomovies', '-pilot', pilotName());
		let pointerLocked = false, captureWanted = false;
		const updateHint = function () { document.body.classList.toggle('capture-wanted', captureWanted && !pointerLocked); };
		const vote = DxxVote.createVoteOverlay(document, $('vote'), function (i) {
			if (window.Module && Module._dxx_web_vote_cast)
				Module._dxx_web_vote_cast(i);
		});
		const toast = DxxVote.createToaster(document, $('toasts'));
		const transportHUD = $('transport-hud');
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
		window.Module = {
			canvas: canvas,
			dxxGame: game,
			dxxWebSettings: DxxSettings.toEngine(settings, game),
			dxxViewportElement: viewport,
			dxxFullscreenTarget: viewport,
			arguments: args,
			print: append,
			printErr: append,
			onAbort: function (what) { window.dxxFatal = 'abort: ' + what; append(window.dxxFatal); },
			onExit: function (code) { append('exited with status ' + code); reloadToBrowser(); },
			// Boot only happens with game data cached (see start), so the engine never downloads its own copy.
			dxxDataFiles: [],
			dxxOnDataProgress: function (p) { append('data ' + p.path + ' ' + p.received + '/' + p.total); },
			dxxOnDataError: function (e) { window.dxxFatal = String(e && e.message || e); append(window.dxxFatal); },
			dxxOnPointerLockChange: function (locked) { pointerLocked = !!locked; document.body.classList.toggle('pointer-locked', !!locked); updateHint(); },
			dxxOnFocusChange: function (wanted) { captureWanted = !!wanted; updateHint(); },
			dxxOnVoteState: function (s) { vote.update(s); },
			dxxOnServerNotice: function (severity, text) { toast(severity, text); },
			dxxOnTransport: function (info) {
				transportHUD.hidden = !info;
				transportHUD.textContent = info ? info.transport + ' · RTT ' + ms(info.rtt) + ' · Jitter ' + ms(info.jitter) : '';
			},
			dxxDownloadMission: function (slug, sha) { return manager().ensure(slug, sha); },
			dxxPollMission: function (slug, sha) { return manager().poll(slug, sha); },
			postRun: [function () {
				window.dxxRunning = true;
				canvas.focus();
				if (opts.join) {
					if (!Module.dxxWebConnectServer(opts.join, pilotName(), opts.joinName))
						toast(2, 'Could not join: invalid server address');
				}
			}],
		};
		const script = document.createElement('script');
		script.src = (webConfig.game_base || '/game') + '/' + game + 'x-rebirth/' + game + 'x-rebirth.js';
		script.onerror = function () {
			window.dxxFatal = 'cannot load ' + script.src;
			append(window.dxxFatal);
			booted = false;
			document.body.classList.remove('in-game');
			launch.classList.remove('hidden');
			$('data-status').textContent = 'Cannot load the game engine (' + script.src + ').';
			pollTimer = setInterval(pollServers, 5000);
		};
		document.body.appendChild(script);
	}

	// Fullscreen, keyboard lock and audio must be requested inside the click.
	function gestureSetup(fullscreen) {
		if (!fullscreen)
			return;
		const swallow = function (p) { if (p && p.catch) p.catch(function () {}); };
		try { swallow(viewport.requestFullscreen && viewport.requestFullscreen()); } catch (e) {}
		try { const k = navigator.keyboard; swallow(k && k.lock && k.lock()); } catch (e) {}
	}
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
	function start(fullscreen, join, name) {
		withCurrentData(function () {
			gestureSetup(fullscreen);
			bootAfterGesture(join, name);
		});
	}

	// Boots straight into a server URL once the gesture setup has run.  name is the server's display name, which the
	// game's join screen shows instead of an address.
	function bootAfterGesture(join, name) {
		audioSetup();
		boot({join: join, joinName: name || ''});
	}

	function joinServer(s) {
		if (DxxBrowser.gameKey(s.game) !== game)
			setGame(DxxBrowser.gameKey(s.game) || game);
		// A login-gated server sends the player through Discord first.
		requireVerifiedLogin(s, function () {
			// Game data is checked first, so a join without it opens Game Data.  Then validate before anything else
			// so a rejected join never requests fullscreen.
			withCurrentData(function () {
				if (!hasCallsign()) {
					promptCallsign();
					return;
				}
				if (s.password_required) {
					openPassword(s);
					return;
				}
				if (DxxBrowser.isLobby(s)) {
					openLobbyWindow(s, '');
					return;
				}
				start(launchFullscreen(), DxxBrowser.joinUrl(s, location), s.name);
			});
		});
	}

	// A server or room marked require_login needs a verified account.  Anonymous
	// players are sent to the OAuth start page and returned to this URL.
	function requireVerifiedLogin(s, proceed) {
		if (!s.require_login)
			return proceed();
		fetch('/auth/session', {cache: 'no-store'}).then(function (r) { return r.json(); }).then(function (st) {
			if (st && st.verified)
				return proceed();
			lobbyToast(2, 'This game requires a verified Discord login. Redirecting to sign in...');
			location.href = '/auth/discord/login?next=' + encodeURIComponent(location.pathname + location.search);
		}).catch(proceed);
	}

	/* ---- join passwords & Create Game ---- */

	let pendingServer = null;

	function netDeps() {
		return {fetch: window.fetch.bind(window)};
	}

	function setFormError(id, message) {
		$(id).textContent = message;
	}

	// Fullscreen and keyboard lock are released when a join or start does not happen.  Password and Create
	// requests take them only once the server has accepted them, so a refused request never enters fullscreen.
	function leaveFullscreen() {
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

	function openPassword(s) {
		pendingServer = s;
		$('pw-server').textContent = s.name + ' is password protected.';
		$('pw-input').value = '';
		setFormError('pw-error', '');
		openModal('password-modal');
		$('pw-input').focus();
	}

	async function submitPassword(e) {
		e.preventDefault();
		const s = pendingServer;
		if (!s || booted)
			return;
		// The game this join was asked for: the answer boots only while it is still the selected game.
		const reqGame = game;
		const password = $('pw-input').value;
		if (!password) {
			setFormError('pw-error', 'Enter the server password.');
			return;
		}
		if (!(dataIsCurrent() ? dataReady : await currentDataReady())) {
			setFormError('pw-error', 'Game data is missing; load it from Game Data first.');
			return;
		}
		$('pw-submit').disabled = true;
		try {
			const token = await DxxBrowser.authenticate(netDeps(), base, s.id, password);
			if (!(await dataStillReady(reqGame)))
				return;
			$('pw-input').value = '';
			pendingServer = null;
			if (DxxBrowser.isLobby(s)) {
				closeModals();
				openLobbyWindow(s, token);
			} else {
				// Only an accepted password boots the game, so fullscreen waits for it: a wrong password never flashes it.
				// A lobby waits for its host, whose Start click takes fullscreen.
				gestureSetup(launchFullscreen());
				bootAfterGesture(DxxBrowser.joinUrl(s, location, token), s.name);
			}
		} catch (err) {
			leaveFullscreen();
			setFormError('pw-error', err && err.message || String(err));
		} finally {
			$('pw-submit').disabled = false;
		}
	}

	const MODE_LABELS = {anarchy: 'Anarchy', team_anarchy: 'Team Anarchy', coop: 'Cooperative',
		capture_flag: 'Capture the Flag', hoard: 'Hoard'};
	const ROOM_PLAYERS = [2, 3, 4, 5, 6, 7, 8];

	function roomOptions() {
		const opts = (webConfig.rooms && webConfig.rooms[game]) || {};
		return Object.assign({modes: [], missions: [], default_levels: 1}, opts, {missions: Array.isArray(opts.missions) ? opts.missions : []});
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
	}

	// An anarchy-only mission cannot run Cooperative: that option is disabled, and a
	// Cooperative choice falls back to Anarchy.
	function updateModes() {
		const select = $('cg-mode');
		const coop = Array.from(select.options).find(function (o) { return o.value === 'coop'; });
		if (!coop)
			return;
		const anarchyOnly = !!selectedMission().anarchy_only;
		coop.disabled = anarchyOnly;
		if (anarchyOnly && select.value === 'coop')
			select.value = 'anarchy';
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

	function showCreateForm() {
		const opts = roomOptions();
		fillSelect($('cg-mission'), [[opts.default_mission || 'Built-in Campaign', '']].concat(opts.missions.map(function (m) { return [m.title, m.slug]; })));
		$('cg-mission').value = '';
		updateLevels();
		fillSelect($('cg-mode'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
		updateModes();
		fillSelect($('cg-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
		$('cg-players').value = '8';
		$('cg-name').value = '';
		$('cg-kills').value = '20';
		$('cg-time').value = '0';
		$('cg-password').value = '';
		$('cg-unlisted').checked = false;
		$('cg-login').checked = false;
		$('cg-login-row').hidden = !webConfig.login_enabled;
		setFormError('cg-error', '');
		openModal('create-modal');
		$('cg-name').focus();
	}

	async function submitCreate(e) {
		e.preventDefault();
		if (booted)
			return;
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
			wait_in_lobby: $('cg-lobby').checked};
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
			if (room.lobby) {
				closeModals();
				openLobbyWindow(room, room.token, room.host_token);
			} else {
				if (room.invite_url)
					lobbyToast(2, 'Unlisted game. Share this invite link: ' + room.invite_url);
				// Fullscreen waits for the room to exist, so a refused create never flashes it.  A lobby takes none: its host's Start click does.
				gestureSetup(launchFullscreen());
				bootAfterGesture(DxxBrowser.joinUrl({ws_url: room.ws_url}, location, room.token), room.name);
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
	let lobbyView = null;
	const lobbyToast = DxxVote.createToaster(document, $('toasts'));

	// Opens the lobby window on a room: a listing (or create reply) with id, name and ws_url.  token is the join
	// token for a passworded lobby; hostToken is only known to the creator, and makes this window the host's.
	function openLobbyWindow(room, token, hostToken) {
		endLobby('');
		const lobby = {id: room.id, name: room.name, ws_url: room.ws_url, token: token || '', hostToken: hostToken || '',
			callsign: callsign(), reqGame: game, state: null, ws: null, seen: false, isHost: false};
		lobbyView = lobby;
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
			if (lobby === lobbyView)
				endLobby(lobby.seen ? 'The lobby connection closed.' : 'Could not join the lobby.', 2);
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
			lobby.seen = true;
			lobby.state = ev;
			renderLobby();
		} else if (ev.type === 'chat')
			appendChat(ev.from + ': ' + ev.text);
		else if (ev.type === 'host_token') {
			lobby.hostToken = ev.token;
			renderLobby();
		} else if (ev.type === 'error')
			setFormError('lb-error', ev.message);
		else if (ev.type === 'starting')
			startedLobby(lobby, ev);
		else if (ev.type === 'kicked' || ev.type === 'closed')
			endLobby(ev.message, 1);
	}

	// Leaves the lobby window: its socket closes and the window hides.  A message, when given, is toasted.
	function endLobby(message, severity) {
		const lobby = lobbyView;
		if (!lobby)
			return;
		lobbyView = null;
		$('lobby-modal').hidden = true;
		try {
			if (lobby.ws && lobby.ws.readyState <= 1)
				lobby.ws.close(1000, 'left the lobby');
		} catch (e) { /* already closing */ }
		if (message)
			lobbyToast(severity || 1, message);
	}

	// The game started: leave the lobby and boot into the new server with this player's own join token.
	function startedLobby(lobby, ev) {
		const url = DxxBrowser.joinUrl({ws_url: ev.ws_url}, location, ev.token);
		endLobby('');
		dataStillReady(lobby.reqGame).then(function (ready) {
			if (ready)
				bootAfterGesture(url, lobby.name);
		});
	}

	function renderLobby() {
		const lobby = lobbyView;
		const st = lobby && lobby.state;
		if (!st)
			return;
		const host = st.host === lobby.callsign && !!lobby.hostToken;
		lobby.isHost = host;
		$('lb-name').textContent = st.name;
		$('lb-game').textContent = GAME_NAME[DxxBrowser.gameKey(st.game)] || st.game;
		$('lb-mode').textContent = MODE_LABELS[st.mode] || st.mode;
		$('lb-map').textContent = (st.mission_title || 'Built-in Campaign') + ' - Level ' + st.level;
		$('lb-rules').textContent = 'Kill goal ' + (st.kill_goal || 'none') + ', time limit ' + (st.time_limit ? st.time_limit + ' minutes' : 'none');
		const invite = st.unlisted && st.invite_url ? st.invite_url : '';
		$('lb-invite-row').hidden = !invite;
		if (invite) {
			$('lb-invite').href = invite;
			$('lb-invite').textContent = invite;
		}
		$('lb-count').textContent = st.players.length + '/' + st.max_players;
		renderRoster(st, lobby, host);
		$('lb-host-controls').hidden = !host;
		$('lb-wait').hidden = host;
		$('lb-start').hidden = !host;
		$('lb-cancel').hidden = !host;
		$('lb-leave').hidden = host;
		if (host)
			syncHostControls(st);
	}

	// The roster, with the host marked and, for the host, a Kick button beside each other player.
	function renderRoster(st, lobby, host) {
		const roster = $('lb-roster');
		roster.textContent = '';
		for (const p of st.players) {
			const item = document.createElement('li');
			item.textContent = p.name + (p.host ? ' (host)' : '') + (p.name === lobby.callsign ? ' (you)' : '');
			if (host && p.name !== lobby.callsign) {
				const kick = document.createElement('button');
				kick.type = 'button';
				kick.className = 'lb-kick';
				kick.textContent = 'Kick';
				kick.addEventListener('click', function () { hostAction('POST', '/kick', {callsign: p.name}); });
				item.appendChild(kick);
			}
			roster.appendChild(item);
		}
	}

	// The host's controls show the lobby's settings; their choices come from the gateway's Create Game options.
	function syncHostControls(st) {
		const opts = roomOptions();
		if (!$('lb-mission').options.length) {
			fillSelect($('lb-mission'), [[opts.default_mission || 'Built-in Campaign', '']].concat(opts.missions.map(function (m) { return [m.title, m.slug]; })));
			fillSelect($('lb-mode-select'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
			fillSelect($('lb-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
		}
		$('lb-mission').value = st.mission || '';
		const mission = missionFor('lb-mission');
		const levels = Math.max(1, mission.levels | 0);
		if ($('lb-level').options.length !== levels)
			fillSelect($('lb-level'), Array.from({length: levels}, function (_, i) { return ['Level ' + (i + 1), String(i + 1)]; }));
		$('lb-level').value = String(st.level);
		$('lb-level-row').hidden = levels <= 1;
		$('lb-mode-select').value = st.mode;
		const coop = Array.from($('lb-mode-select').options).find(function (o) { return o.value === 'coop'; });
		if (coop)
			coop.disabled = !!mission.anarchy_only;
		$('lb-kills').value = String(st.kill_goal);
		$('lb-time').value = String(st.time_limit);
		$('lb-players').value = String(st.max_players);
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
			setFormError('lb-error', res.body.error || 'The gateway refused that (HTTP ' + res.status + ').');
		} catch (err) {
			setFormError('lb-error', err && err.message || String(err));
		}
		if (lobbyView === lobby)
			renderLobby();
		return null;
	}

	// A change to the host's settings: the gateway answers with the lobby as it now stands.
	async function lobbyPatch(body) {
		const lobby = lobbyView;
		const res = await hostAction('PATCH', '', body);
		if (res && lobbyView === lobby) {
			lobby.state = res.body;
			renderLobby();
		}
	}

	async function startLobby() {
		const lobby = lobbyView;
		if (!lobby || !lobby.isHost)
			return;
		// The Start click is the gesture: fullscreen and audio are requested here.  The engine boots when the
		// starting event arrives over the socket.
		gestureSetup(launchFullscreen());
		audioSetup();
		$('lb-start').disabled = true;
		const res = await hostAction('POST', '/start');
		if (!res) {
			leaveFullscreen();
			$('lb-start').disabled = false;
		}
	}

	async function cancelLobby() {
		if (await hostAction('POST', '/close'))
			endLobby('');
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

	function appendChat(line) {
		const log = $('lb-chat-log');
		const item = document.createElement('div');
		item.className = 'lb-chat-line';
		item.textContent = line;
		log.appendChild(item);
		log.scrollTop = log.scrollHeight;
	}

	/* ---- modals, settings & controls ---- */

	const MODALS = ['settings-modal', 'password-modal', 'create-modal', 'callsign-modal', 'data-modal'];
	function openModal(id) {
		for (const m of MODALS)
			$(m).hidden = m !== id;
	}
	function closeModals() {
		if (lobbyView)
			endLobby('');
		for (const m of MODALS)
			$(m).hidden = true;
	}

	function persist() {
		settings = DxxSettings.save(store, settings);
	}

	function launchFullscreen() {
		return store.getItem('dxx.joinFullscreen') !== '0';
	}

	function setLaunchFullscreen(on) {
		store.setItem('dxx.joinFullscreen', on ? '1' : '0');
		$('join-fullscreen').checked = on;
		$('set-launch').value = on ? 'fullscreen' : 'windowed';
	}

	function setCallsign(v) {
		store.setItem('dxx.callsign', v);
		$('s-callsign').value = v;
		$('set-callsign').value = v;
		updateCallsignMessage();
	}

	const KEY_HINT = 'Click a key, then press the new key. Esc cancels. ` / ~ and F12 are reserved.';
	let listening = null;

	function keyLabel(code) {
		if (!code)
			return 'Unbound';
		return code.replace(/^Key/, '').replace(/^Digit/, '').replace(/^Arrow/, '');
	}

	function stopListening() {
		listening = null;
		renderKeyTable();
	}

	function renderKeyTable() {
		const body = $('key-body');
		body.textContent = '';
		for (const a of DxxSettings.actionsFor(game)) {
			const tr = document.createElement('tr');
			const name = document.createElement('td');
			name.textContent = a.label;
			const cell = document.createElement('td');
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.dataset.action = a.id;
			btn.textContent = listening === a.id ? 'Press a key...' : keyLabel(settings.controls.keys[a.id]);
			btn.className = listening === a.id ? 'listening' : '';
			btn.addEventListener('click', function () {
				listening = listening === a.id ? null : a.id;
				$('key-hint').textContent = KEY_HINT;
				renderKeyTable();
			});
			cell.appendChild(btn);
			tr.append(name, cell);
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
		const result = DxxSettings.rebind(settings, listening, e.code);
		if (!result.ok) {
			$('key-hint').textContent = DxxSettings.RESERVED_CODES.indexOf(e.code) >= 0
				? 'That key is reserved (` / ~ opens the menu, F12 is the browser dev-tools key).'
				: 'That key cannot be bound.';
			return true;
		}
		$('key-hint').textContent = result.displaced ? 'Key moved from another action.' : KEY_HINT;
		persist();
		stopListening();
		return true;
	}

	function showTab(name) {
		for (const t of document.querySelectorAll('.set-tab'))
			t.setAttribute('aria-selected', t.dataset.tab === name ? 'true' : 'false');
		for (const pane of ['graphics', 'audio', 'controls', 'network'])
			$('tab-' + pane).classList.toggle('active', pane === name);
	}

	function syncSettingsForm() {
		const g = settings.graphics, a = settings.audio, c = settings.controls;
		$('set-res').value = g.resMode;
		$('set-texfilt').value = g.texFilter;
		$('set-vsync').checked = g.vsync;
		$('set-fps').checked = g.fps;
		$('set-gamma').value = g.gamma;
		$('out-gamma').textContent = g.gamma;
		$('set-sfx').value = a.sfxVolume;
		$('out-sfx').textContent = a.sfxVolume;
		$('set-music').value = a.musicVolume;
		$('out-music').textContent = a.musicVolume;
		$('set-adlmidi').checked = a.adlmidi;
		$('set-mouse').checked = c.mouseEnabled;
		$('set-mousex').value = c.mouseX;
		$('out-mousex').textContent = c.mouseX;
		$('set-mousey').value = c.mouseY;
		$('out-mousey').textContent = c.mouseY;
		$('set-inverty').checked = c.invertY;
		$('set-grab').checked = c.grab;
		$('set-launch').value = launchFullscreen() ? 'fullscreen' : 'windowed';
		$('s-smooth').value = store.getItem('dxx.smooth') || '60';
		$('set-callsign').value = callsign();
		renderKeyTable();
	}

	function bindSetting(id, apply) {
		$(id).addEventListener('input', function () {
			apply($(id));
			persist();
			syncSettingsForm();
		});
	}

	function setupSettings() {
		for (const r of DxxSettings.RESOLUTIONS)
			$('set-res').add(new Option(r.label, r.id));
		for (const f of DxxSettings.TEXTURE_FILTERS)
			$('set-texfilt').add(new Option(f.label, f.id));
		for (const o of DxxSettings.SMOOTHING)
			$('s-smooth').add(new Option(o.label, o.value));
		bindSetting('set-res', function (e) { settings.graphics.resMode = e.value; });
		bindSetting('set-texfilt', function (e) { settings.graphics.texFilter = e.value; });
		bindSetting('set-vsync', function (e) { settings.graphics.vsync = e.checked; });
		bindSetting('set-fps', function (e) { settings.graphics.fps = e.checked; });
		bindSetting('set-gamma', function (e) { settings.graphics.gamma = Number(e.value); });
		bindSetting('set-sfx', function (e) { settings.audio.sfxVolume = Number(e.value); });
		bindSetting('set-music', function (e) { settings.audio.musicVolume = Number(e.value); });
		bindSetting('set-adlmidi', function (e) { settings.audio.adlmidi = e.checked; });
		bindSetting('set-mouse', function (e) { settings.controls.mouseEnabled = e.checked; });
		bindSetting('set-mousex', function (e) { settings.controls.mouseX = Number(e.value); });
		bindSetting('set-mousey', function (e) { settings.controls.mouseY = Number(e.value); });
		bindSetting('set-inverty', function (e) { settings.controls.invertY = e.checked; });
		bindSetting('set-grab', function (e) { settings.controls.grab = e.checked; });
		$('set-launch').addEventListener('input', function () { setLaunchFullscreen($('set-launch').value !== 'windowed'); });
		$('set-callsign').addEventListener('input', function () { setCallsign($('set-callsign').value); });
		$('s-smooth').addEventListener('input', function () { store.setItem('dxx.smooth', $('s-smooth').value); });
		$('keys-reset').addEventListener('click', function () {
			listening = null;
			DxxSettings.resetKeys(settings);
			persist();
			syncSettingsForm();
		});
		for (const t of document.querySelectorAll('.set-tab'))
			t.addEventListener('click', function () { showTab(t.dataset.tab); });
		syncSettingsForm();
		showTab('graphics');
	}

	/* ---- wiring ---- */

	for (const tab of document.querySelectorAll('.game-tab'))
		tab.addEventListener('click', function () { if (!booted) setGame(tab.dataset.game); });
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
	$('create-form').addEventListener('submit', submitCreate);
	$('lb-leave').addEventListener('click', function () { endLobby(''); });
	$('lb-cancel').addEventListener('click', cancelLobby);
	$('lb-start').addEventListener('click', startLobby);
	$('lb-chat-form').addEventListener('submit', function (e) { e.preventDefault(); sendLobbyChat(); });
	$('lb-mission').addEventListener('change', function () { lobbyPatch({mission: $('lb-mission').value}); });
	$('lb-mode-select').addEventListener('change', function () { lobbyPatch({mode: $('lb-mode-select').value}); });
	$('lb-level').addEventListener('change', function () { lobbyPatch({level: Number($('lb-level').value)}); });
	$('lb-kills').addEventListener('change', function () { lobbyPatch({kill_goal: Number($('lb-kills').value)}); });
	$('lb-time').addEventListener('change', function () { lobbyPatch({time_limit: Number($('lb-time').value)}); });
	$('lb-players').addEventListener('change', function () { lobbyPatch({max_players: Number($('lb-players').value)}); });
	$('cs-ok').addEventListener('click', function () { closeModals(); $('s-callsign').focus(); });
	$('pw-form').addEventListener('submit', submitPassword);
	$('btn-settings').addEventListener('click', function () { syncSettingsForm(); openModal('settings-modal'); });
	for (const tab of document.querySelectorAll('.mode-tab'))
		tab.addEventListener('click', function () { setMode(tab.dataset.mode, true); });
	setMode(mode);
	$('launch-fullscreen').addEventListener('click', function () { start(true, ''); });
	$('launch-windowed').addEventListener('click', function () { start(false, ''); });
	for (const btn of document.querySelectorAll('.modal-close'))
		btn.addEventListener('click', function () { stopListening(); closeModals(); });
	// Clicking the backdrop closes a modal, except the Create Game, password and Game Data windows: only their X
	// (or OK) closes them, so a half-filled form or a running install is not lost.
	for (const id of MODALS) {
		if (id === 'create-modal' || id === 'password-modal' || id === 'data-modal')
			continue;
		$(id).addEventListener('click', function (e) { if (e.target === $(id)) { stopListening(); closeModals(); } });
	}
	document.addEventListener('keydown', function (e) {
		if (booted)
			return;
		if (onRebindKey(e))
			return;
		if (e.key === 'Escape')
			closeModals();
	}, true);
	for (const id of ['f-text', 'f-mode', 'f-players'])
		$(id).addEventListener('input', renderServers);
	// Joining is fullscreen unless the user has explicitly chosen windowed.
	$('join-fullscreen').checked = launchFullscreen();
	$('join-fullscreen').addEventListener('change', function () { setLaunchFullscreen($('join-fullscreen').checked); });
	$('s-callsign').value = callsign();
	updateCallsignMessage();
	$('s-callsign').addEventListener('input', function () { setCallsign($('s-callsign').value); });
	setupSettings();
	canvas.addEventListener('click', function () { canvas.focus(); });
	window.addEventListener('error', function (e) { window.dxxFatal = e.message; });

	window.DxxShell = {pilotName: pilotName, setGame: setGame, start: start, joinServer: joinServer, refreshData: refreshData,
		loadZipFile: loadZipFile, loadZipUrl: loadZipUrl, clearGame: clearGame, openDataModal: openDataModal,
		settings: function () { return settings; }, openModal: openModal, closeModals: closeModals, onRebindKey: onRebindKey, checkCallsign: checkCallsign,
		lobby: function () { return lobbyView; },
		reloadToBrowser: reloadToBrowser};
	window.dxxReload = reloadToBrowser;

	// Opens an invite link (/?room=<id>): resolve the room by id, including an
	// unlisted one, then use the normal join, password and lobby flow.
	async function openInvite(id) {
		try {
			const r = await fetch('/api/servers/' + encodeURIComponent(id), {cache: 'no-store'});
			if (!r.ok) {
				lobbyToast(2, 'That invite link is invalid, or the room has closed.');
				return;
			}
			joinServer(await r.json());
		} catch (e) {
			lobbyToast(2, 'Could not open that invite link.');
		}
	}

	fetch('/api/web-config').then(function (r) { return r.json(); }).catch(function () { return {shareware: {}}; }).then(function (cfg) {
		webConfig = cfg;
		setGame(game);
		pollServers();
		pollTimer = setInterval(pollServers, 5000);
		if (query.has('room'))
			openInvite(query.get('room'));
		else if (query.has('autostart'))
			start(false, '');
	});
}());
