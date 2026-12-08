p='play_shell_test.js';s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
def rep(a,b):
    global s
    assert a in s,a[:70]
    s=s.replace(a,b,1)
rep(r"""'lb-rules', 'lb-host-controls', 'lb-mission', 'lb-level', 'lb-mode-select', 'lb-kills', 'lb-time',
	'lb-players', 'lb-wait',""", "'lb-rules', 'lb-wait',")
rep("['Leave Lobby', 'Cancel Lobby', 'Start Game', 'Waiting for host to start...', 'Kill Goal', 'Time Limit', 'Max Players']","['Leave Lobby', 'Cancel Lobby', 'Start Game', 'Waiting for host to start...', 'Mission:', 'Rules:']")
new_block = r"""// ---- the lobby layout: game info on top, players (1/5) beside the chat (4/5), then the buttons ----
assert.ok(lobbyHtml.indexOf('class="lb-info"') < lobbyHtml.indexOf('class="lb-columns"') && lobbyHtml.indexOf('class="lb-columns"') < lobbyHtml.indexOf('class="modal-actions lb-actions"'), 'Lobby: game info, then the two columns, then the buttons');
assert.ok(lobbyHtml.indexOf('id="lb-roster"') < lobbyHtml.indexOf('id="lb-chat-log"'), 'Lobby: players on the left, chat on the right');
assert.ok(/\.lb-columns\s*\{[^}]*grid-template-columns:\s*1fr 4fr/.test(css) && /\.lb-box\s*\{[^}]*width:\s*min\(1600px, 100%\)/.test(css), 'Lobby is as wide as Create Game with 1/5 and 4/5 columns');
for (const gone of ['lb-host-controls', 'lb-mission', 'lb-pack', 'lb-level', 'lb-mode-select', 'lb-kills', 'lb-time', 'lb-players', 'lb-joinprogress', 'lb-map-canvas', 'lb-data'])
	assert.ok(!lobbyHtml.includes('id="' + gone), 'the Lobby has no #' + gone + ': no game option edits and no Game Data section');

// ---- persistent post-game lobby and invite links ----"""
rep("// ---- persistent post-game lobby, invite links and the in-lobby data loader ----", new_block)
rep("""for (const id of ['lb-summary', 'lb-summary-title', 'lb-summary-winner', 'lb-score-body', 'lb-copy-invite',
	'lb-data', 'lb-data-status', 'lb-data-ready', 'lb-data-dropzone', 'lb-data-file', 'lb-data-url', 'lb-data-url-load', 'lb-data-bar', 'lb-data-detail'])""","for (const id of ['lb-summary', 'lb-summary-title', 'lb-summary-winner', 'lb-score-body', 'lb-copy-invite'])")
i=s.index('assert.ok(/id="lb-data-dropzone"');j=s.index(r'assert.ok(/\.lb-summary\s*\{/')
s=s[:i]+s[j:]
rep(r"/\.lb-data-dropzone\s*\{/.test(css) && ","")
rep("'post-game summary, data dropzone and chat badges have styles'","'post-game summary and chat badges have styles'")
i=s.index(r'assert.ok(/function loadLobbyZipFile\(/');j=s.index(r'assert.ok(/ev\.badge/')
s=s[:i]+s[j:]
rep("""	const lobbyHtml = html.slice(html.indexOf('id="lobby-modal"'), html.indexOf('<script src="/missions.js">'));
	for (const id of ['lb-map-preview', 'lb-map-canvas', 'lb-map-status', 'lb-map-legend', 'lb-map-reset', 'lb-map-legend-toggle', 'lb-map-preview-title'])
		assert.ok(lobbyHtml.includes('id="' + id + '"'), 'the Game Lobby has #' + id);
""","")
rep(r""" && /id="lb-map-legend"[^>]*\bhidden\b/.test(lobbyHtml),""",",")
rep("""	assert.ok(/<canvas id="lb-map-canvas"/.test(lobbyHtml), 'the Lobby preview canvas is present');
""","")
open(p,'w',newline='').write(s.replace('\n',nl))
