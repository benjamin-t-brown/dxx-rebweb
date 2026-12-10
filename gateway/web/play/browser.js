/*
 * Web Server Browser logic: server streams and fallback, RTT measurement with
 * GET /api/ping, and search/filter.  Rendering lives in shell.js.
 */
(function (root) {
	'use strict';

	// "d1x" / "d2x" / "d1" / "d2" -> "d1" | "d2" | ""
	function gameKey(game) {
		const m = /^d([12])/i.exec(String(game || ''));
		return m ? 'd' + m[1] : '';
	}

	/*
	 * filters: {text, game ('' | 'd1' | 'd2'), mode ('' | mode), players ('' | 'nonempty' | 'open' | 'empty')}
	 */
	function filterServers(servers, filters) {
		const text = String(filters.text || '').trim().toLowerCase();
		return servers.filter(function (s) {
			if (filters.game && gameKey(s.game) !== filters.game)
				return false;
			if (filters.mode && String(s.mode || '').toLowerCase() !== filters.mode.toLowerCase())
				return false;
			if (filters.players === 'nonempty' && !(s.players > 0))
				return false;
			if (filters.players === 'empty' && s.players !== 0)
				return false;
			if (filters.players === 'open' && !(s.max_players > s.players))
				return false;
			if (text) {
				const hay = [s.name, s.mode, s.mission, s.mission_title]
					.concat((s.player_list || []).map(function (p) { return p.name; }))
					.join('\n').toLowerCase();
				if (hay.indexOf(text) < 0)
					return false;
			}
			return true;
		});
	}

	function modes(servers) {
		return Array.from(new Set(servers.map(function (s) { return s.mode; }).filter(Boolean))).sort();
	}

	/*
	 * Median round trip in ms of `samples` GET /api/ping requests; null if
	 * they all fail.  deps: {fetch, now}.
	 */
	async function measureRtt(deps, base, samples) {
		const times = [];
		for (let i = 0; i < (samples || 3); ++i) {
			const t0 = deps.now();
			try {
				const r = await deps.fetch((base || '') + '/api/ping', {cache: 'no-store'});
				if (!r.ok)
					continue;
				await r.json();
				times.push(deps.now() - t0);
			} catch (e) {
			}
		}
		if (!times.length)
			return null;
		times.sort(function (a, b) { return a - b; });
		return Math.round(times[times.length >> 1]);
	}

	// List and room watches share retry and teardown behavior. EventSource
	// handles transient reconnects using the server's retry hint.
	function watchListing(id, receive, onError) {
		const path = '/api/servers';
		const encoded = id ? encodeURIComponent(id) : '';
		let source, timer, request;
		let failures = 0;
		let stopped = false;

		async function poll() {
			if (stopped)
				return;
			if (!root.document.hidden) {
				request = root.AbortController ? new root.AbortController() : null;
				try {
					const r = await root.fetch(path + (encoded ? '/' + encoded : ''), {
						cache: 'no-store', signal: request ? request.signal : undefined,
					});
					if (!r.ok)
						throw new Error('HTTP ' + r.status);
					const listing = await r.json();
					if (!stopped)
						receive(listing);
				} catch (e) {
					if (!stopped && onError)
						onError(e);
				} finally {
					request = null;
				}
			}
			if (!stopped)
				timer = root.setTimeout(poll, id ? 15000 : 30000);
		}

		if (root.EventSource) {
			try {
				source = new root.EventSource(path + '/stream' + (encoded ? '?id=' + encoded : ''));
			} catch (e) { /* use the fallback when a stream cannot be created */ }
		}
		if (source) {
			source.addEventListener(id ? 'server' : 'servers', function (event) {
				if (stopped || !source)
					return;
				const listing = JSON.parse(event.data);
				failures = 0;
				receive(listing);
			});
			source.onerror = function () {
				if (stopped || !source)
					return;
				if (++failures < 3 && source.readyState !== 2)
					return;
				source.close();
				source = null;
				poll();
			};
		} else
			poll();

		return function () {
			stopped = true;
			if (source)
				source.close();
			root.clearTimeout(timer);
			if (request)
				request.abort();
		};
	}

	/*
	 * The text of the server table's RTT cell.  A missing measurement reads "--"
	 * rather than a blank cell so the reserved-width column keeps its shape; the
	 * digits are the only thing that changes, and the cell uses tabular figures.
	 */
	function formatRtt(ms) {
		if (ms === null || ms === undefined || ms === '')
			return '--';
		const n = Number(ms);
		return Number.isFinite(n) && n >= 0 ? Math.round(n) + ' ms' : '--';
	}

	// Absolute ws:// or wss:// URL for dxx_web_connect_server.  A join token, when
	// the server needs one, goes in the query string; the password never does.
	function joinUrl(server, location, token) {
		const u = String(server.ws_url || '');
		let url;
		if (/^wss?:\/\//.test(u))
			url = u;
		else {
			const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
			url = scheme + location.host + (u.startsWith('/') ? u : '/' + u);
		}
		const query = [];
		if (token)
			query.push('token=' + encodeURIComponent(token));
		if (!query.length)
			return url;
		return url + (url.indexOf('?') < 0 ? '?' : '&') + query.join('&');
	}

	async function postJson(deps, base, path, body) {
		const r = await deps.fetch((base || '') + path, {
			method: 'POST', headers: {'Content-Type': 'application/json'},
			body: JSON.stringify(body), cache: 'no-store',
		});
		let reply = {};
		try {
			reply = await r.json();
		} catch (e) { /* not JSON: keep the status */ }
		return {status: r.status, ok: r.ok, body: reply || {}};
	}

	/*
	 * POST /api/servers/{id}/auth.  Resolves with the single-use join token, or
	 * rejects with a message fit to show inline in the Password modal.
	 */
	async function authenticate(deps, base, id, password) {
		const res = await postJson(deps, base, '/api/servers/' + encodeURIComponent(id) + '/auth', {password: password});
		if (!res.ok || !res.body.token) {
			let message = res.body.error || 'Could not check the password (HTTP ' + res.status + ').';
			if (res.status === 401)
				message = 'Wrong password.';
			if (res.status === 429)
				message = 'Too many attempts. Wait a minute and try again.';
			throw Object.assign(new Error(message), {status: res.status});
		}
		return res.body.token;
	}

	/*
	 * POST /api/rooms.  Resolves with {id, name, game, ws_url, password_required,
	 * token?}; rejects with the gateway's message.
	 */
	async function createRoom(deps, base, req) {
		const res = await postJson(deps, base, '/api/rooms', req);
		if (!res.ok)
			throw new Error(res.body.error || 'Could not create the game (HTTP ' + res.status + ').');
		return res.body;
	}

	// A staging or post-game lobby is listed with state "lobby" or "postgame":
	// its dedicated server is not offering a new round yet, and it opens the lobby
	// window; its button still just says Join.
	function isLobby(server) {
		return !!server && (server.state === 'lobby' || server.state === 'postgame');
	}

	function isPostGame(server) {
		return !!server && server.state === 'postgame';
	}

	function joinLabel(server) {
		return 'Join';
	}

	/*
	 * The page link that drops a friend straight into a room's lobby.  The
	 * gateway supplies an absolute invite_url; otherwise fall back to the
	 * canonical /?lobby=<id> form.
	 */
	function inviteUrl(server, location) {
		if (server && server.invite_url)
			return String(server.invite_url);
		const id = String(server && server.id || '');
		if (!id)
			return '';
		const loc = location || {};
		const origin = loc.origin || ((loc.protocol || 'https:') + '//' + (loc.host || ''));
		return origin + '/?lobby=' + encodeURIComponent(id);
	}

	// The room id in an invite link: /?lobby=<id> is canonical, /?room=<id> is
	// accepted for older links.  Returns '' when the page is not an invite.
	function inviteRoomId(search) {
		let query;
		try {
			query = search instanceof URLSearchParams ? search : new URLSearchParams(String(search || ''));
		} catch (e) {
			return '';
		}
		return String(query.get('lobby') || query.get('room') || '');
	}

	/*
	 * One lobby chat line: in-game lines carry a [In-Game] badge, plain lobby
	 * lines read "<callsign>: <text>".
	 */
	function chatLabel(message) {
		const from = String((message && message.from) || '');
		const text = String((message && message.text) || '');
		const badge = String((message && message.badge) || '');
		const body = from ? from + ': ' + text : text;
		return badge ? '[' + badge + '] ' + body : body;
	}

	// A live match whose host disallows join-in-progress refuses a newcomer at
	// the gateway.  This is advisory only: a player already rostered for the
	// match (a reconnect, or a staging-lobby member finishing their first
	// join) must still be allowed to try, so the shell never blocks the click.
	function joinWaitSuggested(server) {
		if (!server || isLobby(server))
			return false;
		const state = String(server.state || '');
		return server.allow_join_in_progress === false && (state === 'playing' || state === 'intermission');
	}

	/*
	 * GET /api/servers/{id}/join-check asks the gateway whether this browser may
	 * enter, using the same roster and settings as the WebSocket gate.  Resolves
	 * to {ok: true} when admitted, {ok: false, error} with the gateway's
	 * "wait for the next round" message when refused, and {ok: true, unchecked:
	 * true} when the gateway does not expose the check.
	 */
	async function checkJoin(deps, base, id) {
		const r = await deps.fetch((base || '') + '/api/servers/' + encodeURIComponent(id) + '/join-check', {cache: 'no-store'});
		if (r.status === 404)
			return {ok: true, unchecked: true};
		let body = {};
		try {
			body = await r.json();
		} catch (e) { /* non-JSON refusal */ }
		if (!r.ok)
			return {ok: false, status: r.status, error: body.error || 'The host does not admit new players to this live match. Wait for the next round.'};
		return {ok: true, body: body};
	}

	/*
	 * Absolute ws:// or wss:// URL of a staging lobby's socket, carrying the
	 * player's callsign and, for a passworded lobby, the single-use join token.
	 */
	function lobbyUrl(lobby, location, callsign, token) {
		const base = joinUrl({ws_url: lobby.ws_url}, location);
		const query = ['callsign=' + encodeURIComponent(callsign)];
		if (token)
			query.push('token=' + encodeURIComponent(token));
		return base + (base.indexOf('?') < 0 ? '?' : '&') + query.join('&');
	}

	/*
	 * A host action on a staging lobby: POST/PATCH to /api/rooms/{id}{sub}, with
	 * the host token in X-Host-Token.  Resolves to {ok, status, body}; the caller
	 * shows body.error when it is not ok.
	 */
	async function lobbyHostCall(deps, base, id, hostToken, method, sub, body) {
		const headers = {'X-Host-Token': hostToken || ''};
		const init = {method: method, headers: headers, cache: 'no-store'};
		if (body !== undefined) {
			headers['Content-Type'] = 'application/json';
			init.body = JSON.stringify(body);
		}
		const r = await deps.fetch((base || '') + '/api/rooms/' + encodeURIComponent(id) + (sub || ''), init);
		let reply = {};
		try {
			reply = await r.json();
		} catch (e) { /* not JSON: keep the status */ }
		return {ok: r.ok, status: r.status, body: reply || {}};
	}

	const api = {gameKey: gameKey, filterServers: filterServers, modes: modes, measureRtt: measureRtt,
		watchListing: watchListing, formatRtt: formatRtt, joinUrl: joinUrl, authenticate: authenticate, createRoom: createRoom,
		isLobby: isLobby, isPostGame: isPostGame, joinLabel: joinLabel, joinWaitSuggested: joinWaitSuggested, checkJoin: checkJoin,
		inviteUrl: inviteUrl, inviteRoomId: inviteRoomId, chatLabel: chatLabel,
		lobbyUrl: lobbyUrl, lobbyHostCall: lobbyHostCall};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxBrowser = api;
}(typeof window !== 'undefined' ? window : globalThis));
