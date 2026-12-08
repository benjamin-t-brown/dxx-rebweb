def load(p):
    s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';return s.replace('\r\n','\n'),nl
def save(p,s,nl): open(p,'w',newline='').write(s.replace('\n',nl))
def rep(s,a,b):
    assert a in s,'MISSING: '+a[:80]
    return s.replace(a,b,1)

# ---- shell.js ----
p='play/shell.js';s,nl=load(p)
# edit-mode helpers, placed before showCreateForm's comment block
anchor="\tfunction showCreateForm() {\n"
helpers='''\t// The Create Game window doubles as the host's lobby editor: the same form, filled from the lobby, saved with a
\t// PATCH.  The name and "wait in lobby" belong to creation, so they are locked or hidden while editing.
\tlet editingLobby = null;

\tfunction setEditMode(on) {
\t\t$('create-modal').classList.toggle('editing', on);
\t\t$('cg-title').textContent = on ? 'Edit Game' : 'Create Game';
\t\t$('cg-submit').textContent = on ? 'Save' : 'Create';
\t\t$('cg-name').disabled = on;
\t\t$('cg-lobby-row').hidden = on;
\t\t$('cg-password').placeholder = on ? 'Leave blank to keep the current password' : '';
\t}

\tfunction closeEditGame() {
\t\teditingLobby = null;
\t\tsetEditMode(false);
\t\t$('create-modal').hidden = true;
\t\tsetFormError('cg-error', '');
\t}

\tfunction openEditGame() {
\t\tconst lobby = lobbyView;
\t\tconst st = lobby && lobby.state;
\t\tif (!lobby || !lobby.isHost || !st)
\t\t\treturn;
\t\tconst opts = roomOptions();
\t\teditingLobby = lobby;
\t\tsetEditMode(true);
\t\tfillPackSelect($('cg-pack'));
\t\tconst current = opts.missions.find(function (m) { return m.slug === st.mission; });
\t\t$('cg-pack').value = current ? (current.pack || 'default') : 'default';
\t\t$('cg-mission-search').value = '';
\t\tfillMissionSelect('cg-mission', 'cg-pack', 'cg-mission-search', st.mission || '');
\t\tupdateLevels();
\t\t$('cg-level').value = String(st.level);
\t\trefreshCreatePreview();
\t\tfillSelect($('cg-mode'), opts.modes.map(function (m) { return [MODE_LABELS[m] || m, m]; }));
\t\t$('cg-mode').value = st.mode;
\t\tupdateModes();
\t\tfillSelect($('cg-players'), ROOM_PLAYERS.map(function (n) { return [String(n), String(n)]; }));
\t\t$('cg-players').value = String(st.max_players);
\t\t$('cg-name').value = st.name;
\t\t$('cg-kills').value = String(st.kill_goal);
\t\t$('cg-time').value = String(st.time_limit);
\t\t$('cg-password').value = '';
\t\t$('cg-joinprogress').checked = st.allow_join_in_progress !== false;
\t\t$('cg-unlisted').checked = !!st.unlisted;
\t\t$('cg-login-row').hidden = true;
\t\tsetFormError('cg-error', '');
\t\t$('create-modal').hidden = false;
\t}

\t// Saves the edited game: one PATCH carries the map, level and every setting the gateway lets a host change.
\tasync function submitEdit() {
\t\tconst lobby = editingLobby;
\t\tif (!lobby || lobbyView !== lobby || !lobby.isHost) {
\t\t\tcloseEditGame();
\t\t\treturn;
\t\t}
\t\tconst body = {mission: $('cg-mission').value, level: Number($('cg-level').value) || 1, mode: $('cg-mode').value,
\t\t\tkill_goal: Number($('cg-kills').value), time_limit: Number($('cg-time').value), max_players: Number($('cg-players').value),
\t\t\tallow_join_in_progress: $('cg-joinprogress').checked, unlisted: $('cg-unlisted').checked};
\t\tif ($('cg-password').value)
\t\t\tbody.password = $('cg-password').value;
\t\t$('cg-submit').disabled = true;
\t\tsetFormError('cg-error', '');
\t\ttry {
\t\t\tconst res = await DxxBrowser.lobbyHostCall(netDeps(), base, lobby.id, lobby.hostToken, 'PATCH', '', body);
\t\t\tif (!res.ok) {
\t\t\t\tsetFormError('cg-error', res.body.error || 'The gateway refused that (HTTP ' + res.status + ').');
\t\t\t\treturn;
\t\t\t}
\t\t\t$('cg-password').value = '';
\t\t\tif (lobbyView === lobby) {
\t\t\t\tlobby.state = res.body;
\t\t\t\tcloseEditGame();
\t\t\t\trenderLobby();
\t\t\t}
\t\t} catch (err) {
\t\t\tsetFormError('cg-error', err && err.message || String(err));
\t\t} finally {
\t\t\t$('cg-submit').disabled = false;
\t\t}
\t}

'''
s=rep(s,anchor,helpers+anchor)
# showCreateForm resets edit mode
s=rep(s,"\tfunction showCreateForm() {\n\t\tconst opts = roomOptions();\n","\tfunction showCreateForm() {\n\t\tconst opts = roomOptions();\n\t\teditingLobby = null;\n\t\tsetEditMode(false);\n")
# submitCreate dispatch
s=rep(s,"\tasync function submitCreate(e) {\n\t\te.preventDefault();\n\t\tif (booted)\n\t\t\treturn;\n","\tasync function submitCreate(e) {\n\t\te.preventDefault();\n\t\tif (booted)\n\t\t\treturn;\n\t\tif (editingLobby)\n\t\t\treturn submitEdit();\n")
# renderLobby: host-only edit button
s=rep(s,"\t\t$('lb-wait').hidden = host;\n","\t\t$('lb-wait').hidden = host;\n\t\t$('lb-edit').hidden = !host;\n")
# endLobby closes the editor
s=rep(s,"\t\tlobbyView = null;\n\t\t$('lobby-modal').hidden = true;\n","\t\tlobbyView = null;\n\t\tif (editingLobby)\n\t\t\tcloseEditGame();\n\t\t$('lobby-modal').hidden = true;\n")
# X and Escape dismiss only the editor while it is open
s=rep(s,"\t\tbtn.addEventListener('click', function () { stopListening(); closeModals(); });","\t\tbtn.addEventListener('click', function () { dismissModal(); });")
s=rep(s,"\t\tif (e.key === 'Escape')\n\t\t\tcloseModals();\n","\t\tif (e.key === 'Escape')\n\t\t\tdismissModal();\n")
s=rep(s,"\tfunction closeModals() {","\t// The X and Esc: while the lobby editor is open they close only it, never the lobby underneath.\n\tfunction dismissModal() {\n\t\tif (editingLobby) {\n\t\t\tcloseEditGame();\n\t\t\treturn;\n\t\t}\n\t\tstopListening();\n\t\tcloseModals();\n\t}\n\n\tfunction closeModals() {")
s=rep(s,"\t$('lb-leave').addEventListener('click', function () { endLobby(''); });\n","\t$('lb-leave').addEventListener('click', function () { endLobby(''); });\n\t$('lb-edit').addEventListener('click', openEditGame);\n")
save(p,s,nl)
print('ok')
