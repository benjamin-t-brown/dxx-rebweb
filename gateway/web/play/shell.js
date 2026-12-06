/*
 * Browser shell for the D1X / D2X Emscripten builds served by dxx-gateway:
 * game selector, shareware data loader, server browser, on-demand mission
 * downloads, map vote overlay and server notices.  The engine is booted only
 * from a user click so fullscreen, keyboard lock and audio requests are made
 * inside the gesture.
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
		icon.onload = function () { icon.style.width = (icon.naturalWidth * 4) + 'px'; };
		icon.src = g === 'd2' ? '/assets/d2-earthshaker.gif' : '/assets/d1-mega-missile.gif';
		$('launch-title').textContent = document.title;
		for (const tab of document.querySelectorAll('.game-tab'))
			tab.setAttribute('aria-selected', tab.dataset.game === g ? 'true' : 'false');
		$('f-game').value = g;
		refreshData();
		renderServers();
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
		if (!missing.length) {
			status.textContent = 'Game data ready (cached in your browser).';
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
		button.textContent = 'Download free shareware data';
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

	/* ---- Descent bitmap font buttons ---- */

	let fontGame = '';
	function loadFonts() {
		const files = webConfig.shareware[game];
		const hogName = game === 'd2' ? 'd2demo.hog' : 'descent.hog';
		const entry = files && files.find(function (f) { return f.name === hogName; });
		if (!entry || fontGame === game)
			return;
		fontGame = game;
		fetch(entry.url).then(function (r) {
			if (!r.ok)
				throw new Error('HTTP ' + r.status);
			return r.arrayBuffer();
		}).then(function (buf) {
			const hog = DxxFont.parseHog(buf);
			const idle = DxxFont.parseFont(hog['font2-1.fnt']);
			const hot = DxxFont.parseFont(hog['font2-2.fnt']);
			for (const btn of document.querySelectorAll('#launch-fullscreen, #launch-windowed')) {
				for (const old of btn.querySelectorAll('canvas'))
					old.remove();
				const text = btn.querySelector('.lbl').textContent;
				const scale = btn.id === 'launch-windowed' ? 3 : 4;
				const a = DxxFont.renderFont(idle, text, scale), b = DxxFont.renderFont(hot, text, scale);
				a.className = 'idle';
				b.className = 'hot';
				a.setAttribute('aria-hidden', 'true');
				b.setAttribute('aria-hidden', 'true');
				btn.append(a, b);
				btn.classList.add('bitmap');
			}
		}).catch(function (e) {
			fontGame = '';
			console.log('launch font unavailable: ' + e);
		});
	}

	/* ---- server browser ---- */

	function rttClass(ms) { return ms < 60 ? 'rtt-good' : ms < 150 ? 'rtt-ok' : 'rtt-bad'; }

	function filters() {
		return {text: $('f-text').value, game: $('f-game').value, mode: $('f-mode').value, players: $('f-players').value};
	}

	const expanded = new Set();

	function renderServers() {
		const body = $('server-body');
		body.textContent = '';
		const modeSelect = $('f-mode');
		const wanted = DxxBrowser.modes(servers);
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
			const cells = [s.name, DxxBrowser.gameKey(s.game).toUpperCase(), s.mode || '-',
				(s.mission_title || s.mission || '-') + (s.level ? ' L' + s.level : ''), s.players + '/' + s.max_players];
			for (const c of cells) {
				const td = document.createElement('td');
				td.textContent = c;
				tr.appendChild(td);
			}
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
				td.colSpan = 7;
				const roster = (s.player_list || []).map(function (p) {
					return p.name + (p.team ? ' [' + p.team + ']' : '') + ' ' + p.kills + '/' + p.deaths;
				});
				td.textContent = roster.length ? roster.join('   ') : 'No players connected.';
				rr.appendChild(td);
				body.appendChild(rr);
			}
		}
		$('server-status').textContent = list.length + ' of ' + servers.length + ' servers shown'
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

	/* ---- engine boot ---- */

	function callsign() {
		return (store.getItem('dxx.callsign') || '').replace(/[^\x20-\x7e]/g, '').slice(0, 8);
	}

	// The engine names the pilot file after the callsign: lower-case, only
	// a-z 0-9 _ -, at most 8 characters.  Mirror that so both sides agree.
	function pilotName() {
		return callsign().toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 8) || 'pilot';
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
			dxxViewportElement: viewport,
			dxxFullscreenTarget: viewport,
			arguments: args,
			print: append,
			printErr: append,
			onAbort: function (what) { window.dxxFatal = 'abort: ' + what; append(window.dxxFatal); },
			onExit: function (code) { append('exited with status ' + code); },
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

	function start(fullscreen, join) {
		if (DxxShareware.missingFiles(game, cached).length && !dataFiles()) {
			$('data-detail').textContent = 'Game data is missing; it cannot be started yet.';
			$('data-detail').className = 'err';
			return;
		}
		gestureSetup(fullscreen);
		audioSetup();
		boot({join: join});
	}

	function joinServer(s) {
		if (DxxBrowser.gameKey(s.game) !== game)
			setGame(DxxBrowser.gameKey(s.game) || game);
		start($('join-fullscreen').checked, DxxBrowser.joinUrl(s, location));
	}

	/* ---- wiring ---- */

	for (const tab of document.querySelectorAll('.game-tab'))
		tab.addEventListener('click', function () { if (!booted) setGame(tab.dataset.game); });
	$('data-download').addEventListener('click', installData);
	$('launch-fullscreen').addEventListener('click', function () { start(true, ''); });
	$('launch-windowed').addEventListener('click', function () { start(false, ''); });
	for (const id of ['f-text', 'f-game', 'f-mode', 'f-players'])
		$(id).addEventListener('input', renderServers);
	// Joining is fullscreen unless the user has explicitly chosen windowed.
	$('join-fullscreen').checked = store.getItem('dxx.joinFullscreen') !== '0';
	$('join-fullscreen').addEventListener('change', function () { store.setItem('dxx.joinFullscreen', $('join-fullscreen').checked ? '1' : '0'); });
	$('s-callsign').value = callsign();
	$('s-callsign').addEventListener('input', function () { store.setItem('dxx.callsign', $('s-callsign').value); });
	$('s-smooth').value = store.getItem('dxx.smooth') || '60';
	$('s-smooth').addEventListener('input', function () { store.setItem('dxx.smooth', $('s-smooth').value); });
	canvas.addEventListener('click', function () { canvas.focus(); });
	window.addEventListener('error', function (e) { window.dxxFatal = e.message; });

	window.DxxShell = {pilotName: pilotName, setGame: setGame, start: start, joinServer: joinServer, refreshData: refreshData, installData: installData};

	fetch('/api/web-config').then(function (r) { return r.json(); }).catch(function () { return {shareware: {}}; }).then(function (cfg) {
		webConfig = cfg;
		setGame(game);
		pollServers();
		pollTimer = setInterval(pollServers, 5000);
		if (query.has('autostart'))
			start(false, '');
	});
}());
