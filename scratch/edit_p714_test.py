p = r'C:\progs\dxx-rebirth-dedicated\gateway\web\play_shell_test.js'
raw = open(p, 'rb').read().decode('utf-8')
crlf = '\r\n' in raw
s = raw.replace('\r\n', '\n')


def rep(a, b):
    global s
    assert s.count(a) == 1, (a, s.count(a))
    s = s.replace(a, b)


rep("""		const hostKey = 'dxx.hostToken.s';
		const reset = () => { calls.length = 0; polls.length = 0; stalls.length = 0; pollCount = 0; };
		try {
""", """		const hostKey = 'dxx.hostToken.s';
		const reset = () => { calls.length = 0; polls.length = 0; stalls.length = 0; pollCount = 0; };
		// Lobby sockets: each records what the page sends.  enterLobby opens a lobby window for room id with the
		// listing fields given; lobbyState tells that socket who the host is, as the gateway roster does.
		const sockets = [], hostCalls = [];
		const realWebSocket = sandbox.WebSocket;
		sandbox.WebSocket = class { constructor(u) { this.url = u; this.sent = []; sockets.push(this); } send(m) { this.sent.push(JSON.parse(m)); } close() {} };
		const me = () => storeMap.get('dxx.callsign');
		const enterLobby = async (id, extra) => {
			sandbox.DxxShell.joinServer(Object.assign({id: id, name: 'Lobby', game: 'd2x', online: true, state: 'lobby', ws_url: '/ws/lobby/' + id,
				players: 1, max_players: 8, player_list: []}, extra));
			for (let i = 0; i < 4; i++)
				await turn();
			return sockets[sockets.length - 1];
		};
		const lobbyState = (ws, host) => ws.onmessage({data: JSON.stringify({type: 'state', name: 'Lobby', game: 'd2x', mode: 'anarchy', level: 1,
			kill_goal: 0, time_limit: 0, max_players: 8, host: host, players: [{slot: 0, name: me(), host: host === me()}]})});
		const startLobbyMatch = async (ws) => {
			ws.onmessage({data: JSON.stringify({type: 'starting', ws_url: '/ws/game/x', token: 'tok'})});
			for (let i = 0; i < 4; i++)
				await turn();
		};
		// The lobby seats this browser as host, so the room it starts is a confirmed host's.
		const bootAsHost = async (id) => {
			const ws = await enterLobby(id);
			lobbyState(ws, me());
			await startLobbyMatch(ws);
		};
		try {
			sessionMap.set(hostKey, 'host-secret');
			await bootAsHost('s');
""")

rep("""				ws.onmessage({data: JSON.stringify({type: 'host_token', token: 'promo'})});
				assert.strictEqual(sessionMap.get('dxx.hostToken.L'), 'promo', 'a promoted host keeps the room host token');
				ws.onmessage({data: JSON.stringify({type: 'starting', ws_url: '/ws/game/L', token: 'tok'})});
				await turn();
				await turn();
""", """				ws.onmessage({data: JSON.stringify({type: 'host_token', token: 'promo'})});
				assert.strictEqual(sessionMap.get('dxx.hostToken.L'), 'promo', 'a promoted host keeps the room host token');
				lobbyState(ws, me());
				await startLobbyMatch(ws);
""")

rep("""			const sockets = [];
			const realWebSocket = sandbox.WebSocket;
			sandbox.WebSocket = class { constructor(u) { this.url = u; sockets.push(this); } send() {} close() {} };
			try {
				sandbox.DxxShell.joinServer({id: 'L', name: 'Lobby', game: 'd2x', online: true, state: 'lobby', ws_url: '/ws/lobby/L', players: 1, max_players: 8, player_list: []});
				await turn();
				const ws = sockets[sockets.length - 1];
""", """			try {
				const ws = await enterLobby('L');
""")

rep("""			} finally {
				sandbox.WebSocket = realWebSocket;
				sessionMap.delete('dxx.hostToken.L');
			}
""", """			} finally {
				sessionMap.delete('dxx.hostToken.L');
			}

			// A former host: the gateway rejects their stale token when they rejoin as a guest.  The token is
			// forgotten, and the exit from the match they then start goes to the server browser at once.
			sessionMap.set('dxx.hostToken.F', 'stale-token');
			let ws = await enterLobby('F');
			ws.onopen();
			assert.deepStrictEqual(ws.sent, [{type: 'auth', host_token: 'stale-token'}], 'the rejoin offers the stored host token');
			lobbyState(ws, 'Someone Else');
			ws.onmessage({data: JSON.stringify({type: 'error', code: 'bad_host_token', message: 'that is not the host token for this lobby'})});
			assert.ok(!sessionMap.has('dxx.hostToken.F'), 'a rejected host token is forgotten');
			await startLobbyMatch(ws);
			reset();
			let queuedFormer = timers.size;
			M.onExit(0);
			assert.deepStrictEqual(calls, ['reload'], 'a former host exits to the server browser at once');
			assert.strictEqual(timers.size, queuedFormer, 'a former host waits for nothing');
			assert.strictEqual(pollCount, 0, 'a former host does not poll the room');

			// A stored token alone is not ownership: no confirmation from the lobby, no host wait.
			sessionMap.set('dxx.hostToken.G', 'unconfirmed');
			ws = await enterLobby('G');
			lobbyState(ws, 'Someone Else');
			await startLobbyMatch(ws);
			reset();
			queuedFormer = timers.size;
			M.onExit(0);
			assert.deepStrictEqual(calls, ['reload'], 'a token the lobby never confirmed does not hold the exit');
			assert.strictEqual(pollCount, 0);
			assert.strictEqual(timers.size, queuedFormer);
			sessionMap.delete('dxx.hostToken.G');

			// A returning host enters a password-protected post-game lobby with the host token, not the password.
			const roomPath = '/api/rooms/P/host-token';
			const pwModal = el('password-modal');
			const protectedRoom = {id: 'P', state: 'postgame', password_required: true};
			const hostTokenAnswer = {value: {ok: true, status: 200, body: {token: 'join-tok'}}};
			sandbox.fetch = ((inner) => async (u, init) => {
				if (u === roomPath) {
					hostCalls.push({u: u, token: init.headers['X-Host-Token'], method: init.method});
					return {ok: hostTokenAnswer.value.ok, status: hostTokenAnswer.value.status, json: async () => hostTokenAnswer.value.body};
				}
				return inner(u, init);
			})(sandbox.fetch);
			sessionMap.set('dxx.hostToken.P', 'host-secret');
			pwModal.hidden = true;
			sockets.length = 0;
			ws = await enterLobby('P', protectedRoom);
			assert.deepStrictEqual(hostCalls, [{u: roomPath, token: 'host-secret', method: 'POST'}], 'the host trades its token for a join token');
			assert.strictEqual(pwModal.hidden, true, 'the returning host is not asked for the password');
			assert.ok(ws && /[?&]token=join-tok/.test(ws.url), 'the lobby socket carries the host-issued join token: ' + (ws && ws.url));
			ws.onopen();
			assert.deepStrictEqual(ws.sent, [{type: 'auth', host_token: 'host-secret'}], 'the socket claims the host role');

			// The gateway refuses the stored token (stale): it is discarded and the password prompt takes over.
			hostCalls.length = 0;
			sockets.length = 0;
			hostTokenAnswer.value = {ok: false, status: 403, body: {error: 'only the lobby host can do that'}};
			await enterLobby('P', protectedRoom);
			assert.strictEqual(hostCalls.length, 1);
			assert.ok(!sessionMap.has('dxx.hostToken.P'), 'a refused host token is discarded');
			assert.strictEqual(pwModal.hidden, false, 'a refused host token falls back to the password prompt');
			assert.strictEqual(sockets.length, 0, 'no lobby socket opens before the password');

			// A guest with no host token is asked for the password and never offers a host token.
			pwModal.hidden = true;
			hostCalls.length = 0;
			await enterLobby('P', protectedRoom);
			assert.strictEqual(hostCalls.length, 0, 'a guest does not call the host-token endpoint');
			assert.strictEqual(pwModal.hidden, false, 'a guest is asked for the password');
			pwModal.hidden = true;
""")

rep("""		} finally {
			sandbox.setTimeout = realSetTimeout;""", """		} finally {
			sandbox.WebSocket = realWebSocket;
			sandbox.setTimeout = realSetTimeout;""")

if crlf:
    s = s.replace('\n', '\r\n')
open(p, 'wb').write(s.encode('utf-8'))
