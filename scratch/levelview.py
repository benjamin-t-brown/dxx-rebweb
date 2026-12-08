def edit(p,pairs):
    s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
    for a,b in pairs:
        assert a in s,'MISSING '+p+': '+a[:70]
        s=s.replace(a,b,1)
    open(p,'w',newline='').write(s.replace('\n',nl))

# ---------- index.html ----------
p='play/index.html';s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
i=s.index('<div id="lb-invite-row"');j=s.index('</div>',i)+len('</div>')
row=s[i:j]
import re
new_row=row.replace(' <button type="button" id="lb-copy-invite" class="link-btn" data-bitmap="2">Copy Invite Link</button>','')
assert new_row!=row
s=s[:i]+new_row+s[j:]
a='<p class="lb-line">Mission: <span id="lb-map"></span></p>'
assert a in s
s=s.replace(a,'<p class="lb-line">Mission: <span id="lb-map"></span> <button type="button" id="lb-view-level" data-bitmap="2">View Level</button></p>',1)
# the level viewer modal, right after the lobby modal
k=s.index('\t<div id="replays-modal"')
modal='''\t<div id="level-modal" class="modal" hidden role="dialog" aria-modal="true" aria-label="Level Viewer">
\t\t<div class="modal-box lv-box">
\t\t\t<button type="button" class="modal-close" data-close="level-modal" aria-label="Close">&times;</button>
\t\t\t<h2 data-bitmap="3">Level Viewer</h2>
\t\t\t<div id="lv-map-preview" class="map-preview" aria-label="Interactive map preview">
\t\t\t\t<div class="map-preview-head">
\t\t\t\t\t<span class="map-preview-title" id="lv-map-title">Map Preview</span>
\t\t\t\t\t<div class="map-preview-tools">
\t\t\t\t\t\t<label class="map-preview-legend-toggle"><input id="lv-map-legend-toggle" type="checkbox" checked> Legend</label>
\t\t\t\t\t\t<button type="button" id="lv-map-reset" class="map-preview-reset">Reset View</button>
\t\t\t\t\t</div>
\t\t\t\t</div>
\t\t\t\t<canvas id="lv-map-canvas" class="map-preview-canvas" width="960" height="515" tabindex="0" aria-label="Interactive 3D automap preview: drag to orbit, right-drag to pan, wheel to zoom, double-click to reset"></canvas>
\t\t\t\t<p id="lv-map-status" class="map-preview-status" role="status">Loading map preview...</p>
\t\t\t\t<ul id="lv-map-legend" class="map-preview-legend" hidden></ul>
\t\t\t</div>
\t\t\t<div class="modal-actions"><button type="button" id="lv-ok" data-bitmap="3">Okay</button></div>
\t\t</div>
\t</div>

'''
s=s[:k]+modal+s[k:]
open(p,'w',newline='').write(s.replace('\n',nl))

# ---------- shell.css ----------
edit('play/shell.css',[(".lb-info { position: relative;",
"#lb-view-level { margin-left: 10px; font-size: 14px; }\n/* View Level: a roomy window over the lobby for the interactive map preview. */\n.lv-box { width: min(1100px, 100%); }\n#level-modal { z-index: 46; }\n#level-modal .map-preview-canvas { max-height: 65vh; }\n.lb-info { position: relative;")])

# ---------- shell.js ----------
p='play/shell.js';s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
def rep(a,b):
    global s
    assert a in s,'MISSING shell.js: '+a[:70]
    s=s.replace(a,b,1)
# remove copyLobbyInvite
i=s.index("\t// Copy the room's invite link.  navigator.clipboard");j=s.index("\t/* ---- server browser ---- */")
s=s[:i]+s[j:]
rep("\t$('lb-copy-invite').addEventListener('click', copyLobbyInvite);\n","\t$('lb-view-level').addEventListener('click', openLevelView);\n\t$('lv-ok').addEventListener('click', closeLevelView);\n")
rep("\t\tcopyLobbyInvite: copyLobbyInvite,\n","")
rep("interactive map preview: Create Game and Server Browser","interactive map preview: Create Game, the lobby's Level Viewer and Server Browser")
rep("\t\t\treset: 'cg-map-reset', legendToggle: 'cg-map-legend-toggle', title: 'cg-map-title'},\n\t};","\t\t\treset: 'cg-map-reset', legendToggle: 'cg-map-legend-toggle', title: 'cg-map-title'},\n\t\tlv: {canvas: 'lv-map-canvas', status: 'lv-map-status', legend: 'lv-map-legend',\n\t\t\treset: 'lv-map-reset', legendToggle: 'lv-map-legend-toggle', title: 'lv-map-title'},\n\t};")
rep("\t\tif (previewControllers.has('cg'))\n\t\t\trefreshCreatePreview();\n\t}\n","\t\tif (previewControllers.has('cg'))\n\t\t\trefreshCreatePreview();\n\t\tif (levelViewOpen && lobbyView && lobbyView.state)\n\t\t\trefreshLevelView(lobbyView.state);\n\t}\n")
# level viewer functions, placed after refreshCreatePreview
rep("\tfunction refreshCreatePreview() {\n\t\tstaticPreview('cg');\n\t\trefreshPreview('cg', createPreviewRequest());\n\t}\n","""\tfunction refreshCreatePreview() {
\t\tstaticPreview('cg');
\t\trefreshPreview('cg', createPreviewRequest());
\t}

\t// The lobby's View Level window: the interactive map preview of the lobby's current mission and level.  It opens over
\t// the lobby, so its X, Esc and Okay close only it.
\tlet levelViewOpen = false;

\tfunction refreshLevelView(st) {
\t\tstaticPreview('lv');
\t\trefreshPreview('lv', {game: DxxBrowser.gameKey(st.game) || game, mission: st.mission || '',
\t\t\tlevel: Number(st.level) || 1, title: st.mission_title || st.mission || 'Built-in Campaign'});
\t}

\tfunction openLevelView() {
\t\tconst st = lobbyView && lobbyView.state;
\t\tif (!st)
\t\t\treturn;
\t\tlevelViewOpen = true;
\t\t$('level-modal').hidden = false;
\t\trefreshLevelView(st);
\t\t// The preview now has its displayed size: sync the canvas buffer before the ResizeObserver's first tick.
\t\tconst preview = previewControllers.get('lv');
\t\tif (preview && typeof preview.render === 'function')
\t\t\tpreview.render();
\t}

\tfunction closeLevelView() {
\t\tlevelViewOpen = false;
\t\t$('level-modal').hidden = true;
\t}
""")
rep("\t\t$('lb-wait').hidden = host;\n","\t\t$('lb-wait').hidden = host;\n\t\tif (levelViewOpen)\n\t\t\trefreshLevelView(st);\n")
rep("\t\tif (editingLobby)\n\t\t\tcloseEditGame();\n\t\t$('lobby-modal').hidden = true;\n","\t\tif (editingLobby)\n\t\t\tcloseEditGame();\n\t\tif (levelViewOpen)\n\t\t\tcloseLevelView();\n\t\t$('lobby-modal').hidden = true;\n")
rep("\tfunction dismissModal() {\n\t\tif (editingLobby) {","\tfunction dismissModal() {\n\t\tif (levelViewOpen) {\n\t\t\tcloseLevelView();\n\t\t\treturn;\n\t\t}\n\t\tif (editingLobby) {")
rep("// The X and Esc: while the lobby editor is open they close only it, never the lobby underneath.","// The X and Esc: while the lobby editor or the Level Viewer is open they close only it, never the lobby underneath.")
open(p,'w',newline='').write(s.replace('\n',nl))

# ---------- tests ----------
edit('play_join_test.js',[("\t\tassert.ok(el('lb-copy-invite'), 'every lobby has a Copy Invite Link button');\n","\t\tassert.ok(!el('lb-copy-invite').listeners.click, 'the lobby has no Copy Invite Link button');\n")])
edit('play_shell_test.js',[
("for (const id of ['lb-summary', 'lb-summary-title', 'lb-summary-winner', 'lb-score-body', 'lb-copy-invite'])","for (const id of ['lb-summary', 'lb-summary-title', 'lb-summary-winner', 'lb-score-body', 'lb-view-level', 'level-modal', 'lv-map-canvas', 'lv-ok'])"),
("assert.ok(/<button type=\"button\" id=\"lb-copy-invite\"[^>]*>Copy Invite Link<\\/button>/.test(lobbyHtml), 'every lobby offers a Copy Invite Link button');",
 "assert.ok(!lobbyHtml.includes('lb-copy-invite') && !lobbyHtml.includes('Copy Invite Link'), 'the lobby has no Copy Invite Link button');\nassert.ok(/Mission: <span id=\"lb-map\"><\\/span>\\s*<button type=\"button\" id=\"lb-view-level\"[^>]*>View Level<\\/button>/.test(lobbyHtml), 'View Level sits next to the Mission');\nassert.ok(/function openLevelView\\(/.test(js) && !/copyLobbyInvite/.test(js), 'View Level opens the level viewer modal');"),
])
print('ok')
