/*
 * Browser shell for the D1X / D2X Emscripten builds served by dxx-gateway:
 * multiplayer-first server browser, game selector, shareware data loader, a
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
	let cached = new Set();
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
		document.title = id.toUpperCase().replace('-REBIRTH', '-Rebirth');
		$('favicon-png').href = '/assets/' + id + '.png';
		$('favicon-ico').href = '/assets/' + id + '.ico';
		const icon = $('launch-icon');
		icon.onload = function () { icon.style.width = (icon.naturalWidth * 2) + 'px'; };
		icon.src = g === 'd2' ? '/assets/d2-earthshaker.gif' : '/assets/d1-mega-missile.gif';
		$('launch-title').textContent = document.title;
		$('game-badge').textContent = g === 'd2' ? 'D2X shareware' : 'D1X shareware';
		for (const tab of document.querySelectorAll('.game-tab'))
			tab.setAttribute('aria-selected', tab.dataset.game === g ? 'true' : 'false');
		renderKeyTable();
		refreshData();
		renderServers();
		updateCreateButton();
		loadFonts();
	}

	/* ---- shareware data (IDBFS /data) ---- */

	function dataFiles() {
		return DxxShareware.dataFileList(game, webConfig);
	}

	async function refreshData() {
		cached = await DxxShareware.cachedFiles(window.indexedDB);
		const missing = DxxShareware.missingFiles(game, cached);
		const status = $('data-status');
		const button = $('data-download');
		status.className = '';
		button.hidden = true;
		// Only prominent while game data is missing from IDBFS.
		$('data-panel').classList.toggle('needs-data', missing.length > 0);
		if (!missing.length) {
			status.textContent = 'Shareware data ready';
			status.className = 'ok';
			return;
		}
		const files = dataFiles();
		if (!files) {
			status.textContent = 'Game data missing: ' + missing.join(', ') + '. Add the files to /data or ask the host to enable shareware downloads.';
			status.className = 'err';
			return;
		}
		const total = files.reduce(function (n, f) { return n + (f.size || 0); }, 0);
		status.textContent = 'Free shareware data needed' + (total ? ' (' + fmtBytes(total) + ')' : '') + '.';
		button.hidden = installing;
	}

	async function installData() {
		const files = dataFiles();
		if (!files || installing)
			return;
		installing = true;
		const bar = $('data-bar'), fill = $('data-fill'), detail = $('data-detail');
		$('data-download').hidden = true;
		bar.hidden = false;
		detail.className = '';
		const total = files.reduce(function (n, f) { return n + (f.size || 0); }, 0);
		const finished = {};
		try {
			await DxxShareware.installPack({fetch: window.fetch.bind(window), subtle: crypto.subtle, indexedDB: window.indexedDB}, files, function (p) {
				finished[p.path] = p.received;
				const got = Object.values(finished).reduce(function (a, b) { return a + b; }, 0);
				fill.style.width = (total ? Math.min(100, 100 * got / total) : 0) + '%';
				detail.textContent = p.path.replace('/data/', '') + ' (' + p.index + '/' + p.count + ') ' + fmtBytes(got) + (total ? ' / ' + fmtBytes(total) : '');
			});
			detail.textContent = 'Downloaded and verified (SHA-256).';
		} catch (e) {
			detail.textContent = 'Download failed: ' + (e && e.message || e);
			detail.className = 'err';
		}
		installing = false;
		bar.hidden = true;
		await refreshData();
	}

	/* ---- Descent bitmap labels ---- */

	// Parsed launch fonts per game, read from the shareware HOG (nothing
	// copyrighted is checked in).  font2-1 is the metallic-silver idle label,
	// font2-2 the orange-to-yellow hot one.
	const bitmapFonts = {};
	const bitmapLoading = {};

	// Paints every [data-bitmap] element (its attribute is the font scale) with the
	// current game's fonts.  Until they load, the CSS label fallback stays visible.
	function paintBitmaps(root) {
		const fonts = bitmapFonts[game];
		for (const el of (root || document).querySelectorAll('[data-bitmap]')) {
			const old = el.querySelector('.bm');
			if (old)
				old.remove();
			el.classList.toggle('bitmap', !!fonts);
			if (!fonts)
				continue;
			const text = el.textContent;
			const scale = Number(el.dataset.bitmap);
			const wrap = document.createElement('span');
			wrap.className = 'bm';
			const idle = DxxFont.renderFont(fonts.idle, text, scale);
			const hot = DxxFont.renderFont(fonts.hot, text, scale);
			idle.className = 'idle';
			hot.className = 'hot';
			idle.setAttribute('aria-hidden', 'true');
			hot.setAttribute('aria-hidden', 'true');
			wrap.append(idle, hot);
			el.append(wrap);
		}
	}

	function loadFonts() {
		const g = game;
		const files = webConfig.shareware[g];
		const hogName = g === 'd2' ? 'd2demo.hog' : 'descent.hog';
		const entry = files && files.find(function (f) { return f.name === hogName; });
		if (bitmapFonts[g] || bitmapLoading[g] || !entry) {
			paintBitmaps();
			return;
		}
		bitmapLoading[g] = true;
		fetch(entry.url).then(function (r) {
			if (!r.ok)
				throw new Error('HTTP ' + r.status);
			return r.arrayBuffer();
		}).then(function (buf) {
			const hog = DxxFont.parseHog(buf);
			bitmapFonts[g] = {idle: DxxFont.parseFont(hog['font2-1.fnt']), hot: DxxFont.parseFont(hog['font2-2.fnt'])};
		}).catch(function (e) {
			console.log('launch font unavailable: ' + e);
		}).then(function () {
			delete bitmapLoading[g];
			paintBitmaps();
		});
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
			const cells = [s.name, s.mode || '-',
				(s.mission_title || s.mission || '-') + (s.level ? ' L' + s.level : ''), s.players + '/' + s.max_players];
			cells.forEach(function (c, i) {
				const td = document.createElement('td');
				td.textContent = c;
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
			join.textContent = 'Join';
			join.disabled = !s.online;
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
		paintBitmaps(body);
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
		const args = ['-hogdir', '/data', '-net-smooth-ms', String(Number(store.getItem('dxx.smooth') || 60))];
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
			dxxDataFiles: dataFiles() || [],
			dxxOnDataProgress: function (p) { append('data ' + p.path + ' ' + p.received + '/' + p.total); },
			dxxOnDataError: function (e) { window.dxxFatal = String(e && e.message || e); append(window.dxxFatal); },
			dxxOnPointerLockChange: function (locked) { pointerLocked = !!locked; document.body.classList.toggle('pointer-locked', !!locked); updateHint(); },
			dxxOnFocusChange: function (wanted) { captureWanted = !!wanted; updateHint(); },
			dxxOnVoteState: function (s) { vote.update(s); },
			dxxOnServerNotice: function (severity, text) { toast(severity, text); },
			dxxDownloadMission: function (slug, sha) { return manager().ensure(slug, sha); },
			dxxPollMission: function (slug, sha) { return manager().poll(slug, sha); },
			postRun: [function () {
				window.dxxRunning = true;
				canvas.focus();
				if (opts.join) {
					if (!Module.dxxWebConnectServer(opts.join, pilotName()))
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
			$('data-detail').textContent = 'Cannot load the game engine (' + script.src + ').';
			$('data-detail').className = 'err';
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

	function dataMissing() {
		return !!DxxShareware.missingFiles(game, cached).length && !dataFiles();
	}

	function start(fullscreen, join) {
		if (dataMissing()) {
			$('data-detail').textContent = 'Game data is missing; it cannot be started yet.';
			$('data-detail').className = 'err';
			return;
		}
		gestureSetup(fullscreen);
		bootAfterGesture(join);
	}

	// Boots straight into a server URL once the gesture setup has run.
	function bootAfterGesture(join) {
		audioSetup();
		boot({join: join});
	}

	function joinServer(s) {
		// Validate before anything else so a rejected join never requests fullscreen.
		updateCallsignMessage();
		const stored = store.getItem('dxx.callsign');
		if (stored !== null && !checkCallsign(stored).ok) {
			$('s-callsign').focus();
			return;
		}
		if (DxxBrowser.gameKey(s.game) !== game)
			setGame(DxxBrowser.gameKey(s.game) || game);
		if (s.password_required) {
			openPassword(s);
			return;
		}
		start(launchFullscreen(), DxxBrowser.joinUrl(s, location));
	}

	/* ---- join passwords & Create Game ---- */

	let pendingServer = null;

	function netDeps() {
		return {fetch: window.fetch.bind(window)};
	}

	function setFormError(id, message) {
		$(id).textContent = message;
	}

	// Fullscreen and keyboard lock are requested inside the submit click, before
	// the server answers.  When the join does not happen they are released again.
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
		const password = $('pw-input').value;
		if (!password) {
			setFormError('pw-error', 'Enter the server password.');
			return;
		}
		if (dataMissing()) {
			setFormError('pw-error', 'Game data is missing; it cannot be started yet.');
			return;
		}
		gestureSetup(launchFullscreen());
		$('pw-submit').disabled = true;
		try {
			const token = await DxxBrowser.authenticate(netDeps(), base, s.id, password);
			$('pw-input').value = '';
			pendingServer = null;
			bootAfterGesture(DxxBrowser.joinUrl(s, location, token));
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
		return (webConfig.rooms && webConfig.rooms[game]) || {modes: [], missions: []};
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
		const opts = roomOptions();
		fillSelect($('cg-mode'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
		fillSelect($('cg-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
		$('cg-players').value = '8';
		$('cg-name').value = '';
		$('cg-kills').value = '20';
		$('cg-time').value = '0';
		$('cg-password').value = '';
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
		if (dataMissing()) {
			setFormError('cg-error', 'Game data is missing; it cannot be started yet.');
			return;
		}
		const req = {game: game, name: name, mode: $('cg-mode').value, max_players: Number($('cg-players').value),
			kill_goal: Number($('cg-kills').value), time_limit: Number($('cg-time').value), password: $('cg-password').value};
		gestureSetup(launchFullscreen());
		$('cg-submit').disabled = true;
		setFormError('cg-error', 'Starting your game... this takes a few seconds.');
		try {
			const room = await DxxBrowser.createRoom(netDeps(), base, req);
			$('cg-password').value = '';
			bootAfterGesture(DxxBrowser.joinUrl({ws_url: room.ws_url}, location, room.token));
		} catch (err) {
			leaveFullscreen();
			setFormError('cg-error', err && err.message || String(err));
		} finally {
			$('cg-submit').disabled = false;
		}
	}

	/* ---- modals, settings & controls ---- */

	const MODALS = ['singleplayer-modal', 'settings-modal', 'password-modal', 'create-modal'];
	function openModal(id) {
		for (const m of MODALS)
			$(m).hidden = m !== id;
	}
	function closeModals() {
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
	$('data-download').addEventListener('click', installData);
	$('launch-fullscreen').addEventListener('click', function () { start(true, ''); });
	$('launch-windowed').addEventListener('click', function () { start(false, ''); });
	$('btn-create').addEventListener('click', openCreate);
	$('create-form').addEventListener('submit', submitCreate);
	$('pw-form').addEventListener('submit', submitPassword);
	$('btn-settings').addEventListener('click', function () { syncSettingsForm(); openModal('settings-modal'); });
	$('btn-singleplayer').addEventListener('click', function () { openModal('singleplayer-modal'); });
	for (const btn of document.querySelectorAll('.modal-close'))
		btn.addEventListener('click', function () { stopListening(); closeModals(); });
	for (const id of MODALS)
		$(id).addEventListener('click', function (e) { if (e.target === $(id)) { stopListening(); closeModals(); } });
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

	window.DxxShell = {pilotName: pilotName, setGame: setGame, start: start, joinServer: joinServer, refreshData: refreshData, installData: installData,
		settings: function () { return settings; }, openModal: openModal, closeModals: closeModals, onRebindKey: onRebindKey, checkCallsign: checkCallsign,
		reloadToBrowser: reloadToBrowser};
	window.dxxReload = reloadToBrowser;

	fetch('/api/web-config').then(function (r) { return r.json(); }).catch(function () { return {shareware: {}}; }).then(function (cfg) {
		webConfig = cfg;
		setGame(game);
		pollServers();
		pollTimer = setInterval(pollServers, 5000);
		if (query.has('autostart'))
			start(false, '');
	});
}());
