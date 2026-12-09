
// The match-in-progress lobby: the page a host lands on after leaving a live match (/?lobby=<id>&view=lobby).  A fresh page,
// so Rejoin and Start Next Match boot the next engine in a fresh JavaScript context.
async function matchLobbyScenarios() {
	const LIVE = {id: 'room-live', name: 'Live Match', game: 'd2x', mode: 'anarchy', state: 'playing', online: true, shareware: false,
		ws_url: '/ws/game/room-live', players: 2, max_players: 8, player_list: [{slot: 1, name: 'Rival'}]};
	const page = async (opts) => {
		opts = opts || {};
		const shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, opts.search || '?game=d2&lobby=room-live&view=lobby');
		shell.servers.push(Object.assign({}, LIVE, opts.listing || {}));
		shell.el('password-modal').hidden = true;
		shell.el('lobby-modal').hidden = true;
		if (opts.hostToken)
			shell.session.set('dxx.hostToken.room-live', opts.hostToken);
		if (opts.setup)
			opts.setup(shell);
		await shell.settle();
		await new Promise((r) => setTimeout(r, 20));
		return shell;
	};
	const state = (shell, host, phase, extra) => shell.sockets[0].receive(Object.assign({type: 'state', name: 'Live Match', game: 'd2x', mode: 'anarchy',
		level: 1, kill_goal: 0, time_limit: 0, max_players: 8, host: host, state: phase,
		players: [{slot: 1, name: 'Ace', host: host === 'Ace'}, {slot: 2, name: 'Rival', host: host === 'Rival'}]}, extra || {}));
	const toasts = (shell) => shell.el('toasts').children.map((c) => c.textContent).join('|');

	// The host's lobby link opens the lobby window on the live room, read-only, with Rejoin.
	{
		const shell = await page({hostToken: 'host-secret'});
		const {el, sockets, scripts} = shell;
		assert.strictEqual(scripts.length, 0, 'the match lobby boots no engine');
		assert.strictEqual(sockets.length, 1, 'one lobby socket');
		assert.ok(/\/ws\/lobby\/room-live\?/.test(sockets[0].url), 'it joins the lobby socket of the room, not the game socket: ' + sockets[0].url);
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby window is open at once');
		sockets[0].open();
		assert.deepStrictEqual(sockets[0].sent, [{type: 'auth', host_token: 'host-secret'}], 'the host reclaims its role');
		state(shell, 'Ace', 'playing');
		assert.strictEqual(el('lb-start').hidden, true, 'no Start button');
		assert.strictEqual(el('lb-edit').hidden, true, 'no Edit Game: name, rules and map are read-only');
		assert.strictEqual(el('lb-cancel').hidden, true, 'the host cannot end the room');
		assert.strictEqual(el('lb-rejoin').hidden, false, 'Rejoin is offered');
		assert.strictEqual(el('lb-leave').hidden, false);
		assert.strictEqual(el('lb-invite-row').hidden, false, 'the invite is shown');
		assert.strictEqual(el('lb-roster').children.length, 2, 'the roster is shown');
		assert.ok(/in progress/.test(el('lb-wait').textContent));
		sockets[0].receive({type: 'chat', from: 'Rival', text: 'gg'});
		assert.ok(/Rival: gg/.test(el('lb-chat-log').children.map((c) => c.textContent).join('|')), 'chat flows');

		// Rejoin boots the live game in this fresh page through the normal join flow.
		const fs0 = shell.stub.fullscreen;
		el('lb-rejoin').listeners.click();
		await shell.settle();
		assert.strictEqual(scripts.length, 1, 'Rejoin launches the engine');
		assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
		assert.strictEqual(shell.stub.fullscreen, fs0 + 1, 'the Rejoin click is the fullscreen gesture');
		assert.strictEqual(el('lobby-modal').hidden, true, 'the lobby gives way to the game');
		assert.strictEqual(sockets[0].closedWith && sockets[0].closedWith.code, 1000);
	}

	// A guest sees the same read-only window.
	{
		const shell = await page();
		shell.sockets[0].open();
		state(shell, 'Rival', 'playing');
		assert.strictEqual(shell.el('lb-start').hidden, true);
		assert.strictEqual(shell.el('lb-edit').hidden, true);
		assert.strictEqual(shell.el('lb-rejoin').hidden, false);
	}

	// Without view=lobby a live room's invite still joins the game directly.
	{
		const shell = await page({search: '?game=d2&lobby=room-live'});
		assert.strictEqual(shell.sockets.length, 0, 'no lobby socket for a plain live invite');
		assert.strictEqual(shell.scripts.length, 1, 'the plain live invite joins the game');
	}

	// The room turns post-game while the window is open: the same window becomes the post-game lobby.
	{
		const shell = await page({hostToken: 'host-secret'});
		const {el, sockets} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-start').disabled = true; // a Start that was pending in an earlier phase
		state(shell, 'Ace', 'postgame', {post_game: true, summary: {mission_title: 'Mine', level: 1, winner: 'Rival', players: [{name: 'Rival', kills: 3, deaths: 1}]}});
		assert.strictEqual(el('lb-rejoin').hidden, true, 'Rejoin is gone');
		assert.strictEqual(el('lb-start').hidden, false, 'the host can start the next match');
		assert.strictEqual(el('lb-start').textContent, 'Start Next Match');
		assert.strictEqual(el('lb-start').disabled, false, 'Start Next Match is enabled');
		assert.strictEqual(el('lb-summary').hidden, false);
		assert.ok(!/in progress/.test(el('lb-wait').textContent));
		assert.strictEqual(sockets.length, 1, 'no new socket, no reload');
		// Start Next Match boots the engine in this fresh page.
		const started = shell.scripts.length;
		sockets[0].receive({type: 'starting', ws_url: '/ws/game/room-live', token: 'tok'});
		await shell.settle();
		assert.strictEqual(shell.scripts.length, started + 1, 'the next match boots an engine');
	}

	// A Rejoin whose answer arrives after the room turned post-game does not boot the ended match.
	{
		const shell = await page();
		const {el, sockets, scripts, sandbox} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		const inner = sandbox.fetch;
		let release;
		sandbox.window.fetch = sandbox.fetch = (u, o) => (u === '/api/servers/room-live' ? new Promise((r) => { release = () => r(inner(u, o)); }) : inner(u, o));
		el('lb-rejoin').listeners.click();
		await shell.settle();
		state(shell, 'Ace', 'postgame', {post_game: true});
		release();
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'the ended match is not rejoined');
		assert.strictEqual(shell.stub.fullscreen, 0, 'no fullscreen for it either');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the post-game lobby stays open');
	}

	// The room closes under the window: a toast, and the window is gone.
	{
		const shell = await page();
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		shell.sockets[0].receive({type: 'closed', message: 'The lobby was closed.'});
		assert.strictEqual(shell.el('lobby-modal').hidden, true);
		assert.ok(/closed/.test(toasts(shell)), toasts(shell));
	}

	// An unknown room (404) toasts and opens no window.
	{
		const shell = await page({search: '?game=d2&lobby=gone&view=lobby'});
		assert.strictEqual(shell.sockets.length, 0);
		assert.ok(/closed/.test(toasts(shell)), 'a vanished room toasts: ' + toasts(shell));
	}

	// A protected live room: the host token is traded for a join token; the password prompt is the fallback and
	// opens the lobby window, not a game join.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		assert.deepStrictEqual(shell.hostTokenCalls.map((c) => c.url), ['/api/rooms/room-live/host-token']);
		assert.ok(/token=host-join-tok/.test(shell.sockets[0].url), shell.sockets[0].url);
		assert.strictEqual(shell.scripts.length, 0);
	}
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			setup: (s) => { s.replies.hostToken = () => ({status: 429, body: {}}); }});
		assert.strictEqual(shell.el('password-modal').hidden, false, 'a refused exchange falls back to the password');
		assert.strictEqual(shell.sockets.length, 0);
		shell.el('pw-input').value = 'secret';
		await shell.el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(shell.sockets.length, 1, 'the password opens the lobby window');
		assert.ok(/\/ws\/lobby\/room-live/.test(shell.sockets[0].url) && /token=tok-1/.test(shell.sockets[0].url), shell.sockets[0].url);
		assert.strictEqual(shell.scripts.length, 0, 'a playing listing is not booted as a game join');
	}
	// The room vanished between the listing and the token exchange: a toast, no password prompt.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true},
			setup: (s) => { s.replies.hostToken = () => ({status: 404, body: {error: 'no such room'}}); }});
		assert.strictEqual(shell.el('password-modal').hidden, true, 'no password prompt for a room that is gone');
		assert.ok(/closed/.test(toasts(shell)), toasts(shell));
		assert.strictEqual(shell.sockets.length, 0);
	}
	// A protected Rejoin asks for its password with the lobby still open underneath, and a post-game turn cancels the join.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		const {el, sockets, scripts} = shell;
		sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-rejoin').listeners.click();
		await shell.settle();
		assert.strictEqual(el('password-modal').hidden, false, 'the password prompt opens for Rejoin');
		assert.strictEqual(el('lobby-modal').hidden, false, 'the lobby stays connected underneath');
		state(shell, 'Ace', 'postgame', {post_game: true});
		el('pw-input').value = 'secret';
		await el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'a password given after the match ended boots nothing');
	}
}
