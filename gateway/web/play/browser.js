/*
 * Web Server Browser logic: polling GET /api/servers, RTT measurement with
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

	async function fetchServers(deps, base) {
		const r = await deps.fetch((base || '') + '/api/servers', {cache: 'no-store'});
		if (!r.ok)
			throw new Error('HTTP ' + r.status);
		const body = await r.json();
		return Array.isArray(body.servers) ? body.servers : [];
	}

	// Absolute ws:// or wss:// URL for dxx_web_connect_server.
	function joinUrl(server, location) {
		const u = String(server.ws_url || '');
		if (/^wss?:\/\//.test(u))
			return u;
		const scheme = location.protocol === 'https:' ? 'wss://' : 'ws://';
		return scheme + location.host + (u.startsWith('/') ? u : '/' + u);
	}

	const api = {gameKey: gameKey, filterServers: filterServers, modes: modes, measureRtt: measureRtt,
		fetchServers: fetchServers, joinUrl: joinUrl};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxBrowser = api;
}(typeof window !== 'undefined' ? window : globalThis));
