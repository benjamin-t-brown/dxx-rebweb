import re
def load(p):
    s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';return s.replace('\r\n','\n'),nl
def save(p,s,nl): open(p,'w',newline='').write(s.replace('\n',nl))
def rep(s,a,b,cnt=1):
    assert a in s,'MISSING: '+a[:80]
    return s.replace(a,b,cnt)

# ---------- index.html ----------
p='play/index.html';s,nl=load(p)
s=rep(s,'<title>DXX-Rebirth-Web</title>','<title>DXX-Rebweb</title>')
s=rep(s,'<p>DXX-Rebirth-Web runs','<p>DXX-Rebweb runs')
s=s.replace('benjamin-t-brown/dxx-rebirth-dedicated','benjamin-t-brown/dxx-rebweb')
s=rep(s,'<div class="modal-box cs-box">\n\t\t\t<button type="button" class="modal-close" data-close="about-modal" aria-label="Close">&times;</button>\n\t\t\t<h2 data-bitmap="3">About</h2>\n','<div class="modal-box about-box">\n\t\t\t<button type="button" class="modal-close" data-close="about-modal" aria-label="Close">&times;</button>\n\t\t\t<div class="about-head"><img class="about-icon" src="/assets/dxx-web.png" alt=""><h2 data-bitmap="3">About</h2></div>\n')
# create form
a=s.index('\t\t\t<form id="create-form" autocomplete="off">\n');b=s.index('\t\t\t</form>\n',a)+len('\t\t\t</form>\n')
old=s[a:b]
i=old.index('\t\t\t\t<div id="cg-map-preview"');j=old.index('\t\t\t\t<label>Mode')
preview=old[i:j]
ind=''.join(('\t\t'+l if l.strip() else l) for l in preview.splitlines(True))
new='''\t\t\t<form id="create-form" class="cg-form" autocomplete="off">
\t\t\t\t<div class="cg-header">
\t\t\t\t\t<label>Server Name <input id="cg-name" maxlength="32" autocomplete="off" spellcheck="false"></label>
\t\t\t\t</div>
\t\t\t\t<div class="cg-columns">
\t\t\t\t\t<section class="cg-left" aria-label="Game settings">
\t\t\t\t\t\t<h3 class="cg-section-title">Game Options</h3>
\t\t\t\t\t\t<label>Mode <select id="cg-mode"></select></label>
\t\t\t\t\t\t<label>Max Players <select id="cg-players"></select></label>
\t\t\t\t\t\t<label>Kill Goal (0 = none) <input id="cg-kills" type="number" min="0" max="100" step="1" value="20"></label>
\t\t\t\t\t\t<label>Time Limit in minutes (0 = none) <input id="cg-time" type="number" min="0" max="60" step="1" value="0"></label>
\t\t\t\t\t\t<label>Optional Join Password <input id="cg-password" type="password" maxlength="64" autocomplete="new-password" spellcheck="false"></label>
\t\t\t\t\t\t<label class="cg-check"><input id="cg-lobby" type="checkbox" checked> Wait in lobby until I click Start</label>
\t\t\t\t\t\t<label class="cg-check"><input id="cg-joinprogress" type="checkbox" checked> Allow players to join after the match starts</label>
\t\t\t\t\t\t<label class="cg-check"><input id="cg-unlisted" type="checkbox"> Unlisted: join only by invite link</label>
\t\t\t\t\t\t<label class="cg-check" id="cg-login-row" hidden><input id="cg-login" type="checkbox"> Require a verified Discord login</label>
\t\t\t\t\t</section>
\t\t\t\t\t<section class="cg-right" aria-label="Mission select">
\t\t\t\t\t\t<h3 class="cg-section-title">Mission Select</h3>
\t\t\t\t\t\t<div class="mission-filter">
\t\t\t\t\t\t\t<label>Mission Pack <select id="cg-pack" aria-label="Mission pack"></select></label>
\t\t\t\t\t\t\t<label>Search Maps <input id="cg-mission-search" type="search" placeholder="Search maps" autocomplete="off" spellcheck="false" aria-label="Search maps"></label>
\t\t\t\t\t\t</div>
\t\t\t\t\t\t<label>Map / Mission <select id="cg-mission"></select></label>
\t\t\t\t\t\t<label id="cg-level-row">Starting Level <select id="cg-level"></select></label>
'''+ind+'''\t\t\t\t\t</section>
\t\t\t\t</div>
\t\t\t\t<div id="cg-error" class="field-msg" role="alert"></div>
\t\t\t\t<div class="modal-actions"><button type="submit" id="cg-submit" data-bitmap="3">Create</button></div>
\t\t\t</form>
'''
s=s[:a]+new+s[b:]
# lobby
a=s.index('\t\t\t<div class="lb-grid">\n');b=s.index('\t\t\t<div id="lb-error"',a)
lob='''\t\t\t<section class="lb-info" aria-label="Game information">
\t\t\t\t<p class="lb-line lb-title"><strong id="lb-name"></strong></p>
\t\t\t\t<p class="lb-line">Game: <span id="lb-game"></span></p>
\t\t\t\t<p class="lb-line">Mode: <span id="lb-mode"></span></p>
\t\t\t\t<p class="lb-line">Mission: <span id="lb-map"></span></p>
\t\t\t\t<p class="lb-line">Rules: <span id="lb-rules"></span></p>
\t\t\t\t<p id="lb-wait" class="lb-wait">Waiting for host to start...</p>
\t\t\t</section>
\t\t\t<div class="lb-columns">
\t\t\t\t<section class="lb-people" aria-label="Players">
\t\t\t\t\t<h3>Players <span id="lb-count"></span></h3>
\t\t\t\t\t<ul id="lb-roster"></ul>
\t\t\t\t\t<div id="lb-invite-row" class="lb-invite" hidden>Invite link: <a id="lb-invite" href="#" target="_blank" rel="noopener"></a> <button type="button" id="lb-copy-invite" class="link-btn" data-bitmap="2">Copy Invite Link</button></div>
\t\t\t\t</section>
\t\t\t\t<section class="lb-chat" aria-label="Chat">
\t\t\t\t\t<h3>Chat</h3>
\t\t\t\t\t<div id="lb-chat-log" class="lb-chat-log" aria-live="polite"></div>
\t\t\t\t\t<form id="lb-chat-form" autocomplete="off">
\t\t\t\t\t\t<input id="lb-chat-input" maxlength="200" placeholder="Say something to the lobby" autocomplete="off" spellcheck="false" aria-label="Lobby chat">
\t\t\t\t\t</form>
\t\t\t\t</section>
\t\t\t</div>
'''
s=s[:a]+lob+s[b:]
save(p,s,nl)

# ---------- shell.css ----------
p='play/shell.css';s,nl=load(p)
s=rep(s,".cg-box { width: min(560px, 100%); }","/* Create Game: nearly full screen; a name header over two columns, settings (1/3) and mission select (2/3). */\n.cg-box { width: min(1600px, 100%); height: 100%; display: flex; flex-direction: column; overflow: hidden; }\n.cg-form { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; }\n.cg-header { flex: 0 0 auto; padding-bottom: 8px; border-bottom: 1px solid #555; }\n.cg-columns { display: grid; grid-template-columns: 1fr 2fr; gap: 24px; flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 8px 4px 0; }\n.cg-left, .cg-right { min-width: 0; }\n.cg-section-title { margin: 8px 0 0; color: #fff; font: normal 20px/1.2 'DescentSmall', 'NotoSans', sans-serif; }\n.cg-form .modal-actions { flex: 0 0 auto; }\n@media (max-width: 800px) {\n\t.cg-columns { grid-template-columns: 1fr; }\n}")
s=rep(s,".cs-box p { margin: 0 0 6px; color: #ddd; }\n",".cs-box p { margin: 0 0 6px; color: #ddd; }\n/* About: 100px wider than the callsign window, headed by the app icon. */\n.about-box { width: min(520px, 100%); }\n.about-box p { margin: 0 0 8px; color: #ddd; }\n.about-head { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }\n.about-head h2 { margin: 0; }\n.about-icon { width: 64px; height: 64px; }\n")
if "aspect-ratio: 28 / 15; max-height: 300px;" in s:
    s=s.replace("aspect-ratio: 28 / 15; max-height: 300px;","aspect-ratio: 28 / 15; max-height: 420px;",1)
s=rep(s,".lb-box { width: min(760px, 100%); }\n.lb-grid { display: flex; flex-wrap: wrap; gap: 18px; }\n.lb-settings, .lb-people { flex: 1 1 260px; min-width: 0; }\n","/* Lobby: as wide as Create Game.  The configured game's details sit on top, then the player list (1/5) beside the chat (4/5). */\n.lb-box { width: min(1600px, 100%); height: 100%; display: flex; flex-direction: column; overflow: hidden; }\n.lb-info { flex: 0 0 auto; padding: 0 0 8px; border-bottom: 1px solid #555; }\n.lb-title { font-size: 20px; }\n.lb-columns { display: grid; grid-template-columns: 1fr 4fr; gap: 24px; flex: 1 1 auto; min-height: 0; padding-top: 8px; }\n.lb-people, .lb-chat { min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; }\n.lb-chat h3 { margin: 0 0 6px; color: #ffb020; font: normal 20px/1.2 'DescentSmall', 'NotoSans', sans-serif; }\n.lb-actions { flex: 0 0 auto; }\n")
s=re.sub(r"\.lb-data[^\n]*\n","",s)
s=rep(s,".lb-chat-log { height: 150px; overflow-y: auto;",".lb-chat-log { flex: 1 1 auto; min-height: 150px; overflow-y: auto;")
s=rep(s,".lb-people h3 span { color: #aaa; }",".lb-people h3 span { color: #aaa; }\n@media (max-width: 800px) {\n\t.lb-columns { grid-template-columns: 1fr; }\n}")
save(p,s,nl)

# ---------- shell.js ----------
p='play/shell.js';s,nl=load(p)
s=rep(s,"document.title = 'DXX-Rebirth-Web';","document.title = 'DXX-Rebweb';")
s=rep(s,"\t\t$('cg-name').value = '';\n","\t\t$('cg-name').value = defaultServerName();\n")
s=rep(s,"\tfunction showCreateForm() {","\t// The pilot's callsign names the game unless the host types something else.\n\tfunction defaultServerName() {\n\t\treturn callsign() + \"'s Game\";\n\t}\n\n\tfunction showCreateForm() {")
def cut(start,end):
    global s
    i=s.index(start);j=s.index(end,i);s=s[:i]+s[j:]
s=rep(s,"\t\t\trenderDataModal();\n\t\t\trenderLobbyData();\n","\t\t\trenderDataModal();\n")
cut("\t/* ---- in-lobby retail game data loader ---- */","\t// Copy the room's invite link.")
for a in ["\t\t$('lb-host-controls').hidden = !host;\n","\t\tif (host)\n\t\t\tsyncHostControls(st);\n\t\trenderLobbyData();\n\t\trefreshLobbyPreview(st);\n"]:
    s=rep(s,a,"")
cut("\t// The host's controls show the lobby's settings","\t// Runs a host action on the open lobby.")
cut("\t// A change to the host's settings: the gateway answers","\tasync function startLobby() {")
s=rep(s,"\t\tlb: {canvas: 'lb-map-canvas', status: 'lb-map-status', legend: 'lb-map-legend',\n\t\t\treset: 'lb-map-reset', legendToggle: 'lb-map-legend-toggle', title: 'lb-map-preview-title'},\n","")
s=rep(s,"\t\tif (previewControllers.has('lb') && lobbyView && lobbyView.state)\n\t\t\trefreshLobbyPreview(lobbyView.state);\n","")
cut("\tfunction refreshLobbyPreview(st) {","\t// The Server Browser details row carries its own preview")
s=s.replace("interactive map preview: Create Game, Lobby and Server Browser","interactive map preview: Create Game and Server Browser")
cut("\t$('lb-mission').addEventListener('change', function () {\n\t\thostSwitchMap","\t$('lb-copy-invite').addEventListener")
cut("\t$('lb-data-dropzone').addEventListener('click', openLobbyFileChooser);","\t$('cs-ok').addEventListener('click', function () {\n\t\tcloseModals();")
s=rep(s,"loadLobbyZipFile: loadLobbyZipFile, loadLobbyZipUrl: loadLobbyZipUrl, ","")
s=rep(s,"\tfunction openLobbyWindow(room, token, hostToken) {\n\t\tendLobby('');","\t// The lobby has no game data loader of its own, so a player without retail data is sent to Game Data first.\n\tfunction openLobbyWindow(room, token, hostToken) {\n\t\twhenDataCurrent(function (ready) {\n\t\t\tif (!ready)\n\t\t\t\topenNeedData();\n\t\t\telse\n\t\t\t\tshowLobbyWindow(room, token, hostToken);\n\t\t});\n\t}\n\n\tfunction showLobbyWindow(room, token, hostToken) {\n\t\tendLobby('');")
save(p,s,nl)
print('ok')
