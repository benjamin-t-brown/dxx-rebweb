def load(p):
    s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';return s.replace('\r\n','\n'),nl
def save(p,s,nl): open(p,'w',newline='').write(s.replace('\n',nl))
def rep(s,a,b):
    assert a in s,'MISSING: '+a[:80]
    return s.replace(a,b,1)

# ---------- shell.js ----------
p='play/shell.js';s,nl=load(p)
s=rep(s,"const MODALS = ['settings-modal', 'password-modal', 'create-modal', 'callsign-modal', 'data-modal', 'about-modal', 'host-map-modal', 'replays-modal'];","const MODALS = ['settings-modal', 'password-modal', 'create-modal', 'callsign-modal', 'data-modal', 'about-modal', 'host-map-modal', 'replays-modal', 'invite-modal'];")
# keep Join Lobby out of the backdrop-close list
s=rep(s,"if (id === 'settings-modal' || id === 'create-modal' || id === 'password-modal' || id === 'data-modal')","if (id === 'settings-modal' || id === 'create-modal' || id === 'password-modal' || id === 'data-modal' || id === 'invite-modal')")
# refreshData re-renders the invite modal
s=rep(s,"\t\t\trenderDataModal();\n","\t\t\trenderDataModal();\n\t\t\trenderInvite();\n")
# the invite-link flow
i=s.index("\t// Opens an invite link (/?lobby=<id>");j=s.index("\t// Continues a lobby invite once a callsign is known")
new_open='''\t// Opens an invite link (/?lobby=<id>, or the older /?room=<id>): resolve the room by id, including an unlisted one.  A
\t// lobby opens at once when this browser has a callsign and the game's retail data; otherwise the Join Lobby window
\t// collects what is missing first, and Cancel there returns to the server browser.  A live match uses the normal
\t// join flow.
\tasync function openInvite(id) {
\t\ttry {
\t\t\tconst r = await fetch('/api/servers/' + encodeURIComponent(id), {cache: 'no-store'});
\t\t\tif (!r.ok) {
\t\t\t\tlobbyToast(2, 'That invite link is invalid, or the room has closed.');
\t\t\t\treturn;
\t\t\t}
\t\t\tconst s = await r.json();
\t\t\tif (!DxxBrowser.isLobby(s)) {
\t\t\t\tjoinServer(s);
\t\t\t\treturn;
\t\t\t}
\t\t\tconst inviteGame = DxxBrowser.gameKey(s.game);
\t\t\tif (inviteGame && inviteGame !== game)
\t\t\t\tsetGame(inviteGame);
\t\t\twhenDataCurrent(function (ready) {
\t\t\t\tif (hasCallsign() && ready) {
\t\t\t\t\tpendingInvite = s;
\t\t\t\t\tresumeInviteLobby();
\t\t\t\t} else {
\t\t\t\t\topenInviteJoin(s, ready);
\t\t\t\t}
\t\t\t});
\t\t} catch (e) {
\t\t\tlobbyToast(2, 'Could not open that invite link.');
\t\t}
\t}

\t/* ---- Join Lobby: the pre-lobby window for an invite link ---- */

\t// The lobby being joined, and which of the callsign and game data it still needed when the window opened.  Each
\t// section shows only if it was missing, and stays visible while it is filled in.
\tlet inviteJoin = null;
\tlet inviteNeeds = {callsign: false, data: false};
\tlet inviteInstalling = false;

\tfunction openInviteJoin(s, dataOk) {
\t\tinviteJoin = s;
\t\tinviteNeeds = {callsign: !hasCallsign(), data: !dataOk};
\t\t$('iv-callsign-section').hidden = !inviteNeeds.callsign;
\t\t$('iv-data-section').hidden = !inviteNeeds.data;
\t\t$('iv-callsign').value = callsign();
\t\t$('iv-callsign-msg').textContent = '';
\t\t$('iv-data-detail').textContent = '';
\t\t$('iv-data-bar').hidden = true;
\t\topenModal('invite-modal');
\t\trenderInvite();
\t\t(inviteNeeds.callsign ? $('iv-callsign') : $('iv-data-dropzone')).focus();
\t}

\tfunction renderInvite() {
\t\tif (!inviteJoin)
\t\t\treturn;
\t\tconst name = GAME_NAME[game] || 'Descent';
\t\t$('iv-lobby').textContent = 'You are joining ' + (inviteJoin.name || 'a lobby') + '.';
\t\tconst status = $('iv-data-status');
\t\tif (dataReady) {
\t\t\tstatus.textContent = name + ' retail data ready.';
\t\t\tstatus.className = 'ok';
\t\t} else {
\t\t\tstatus.textContent = (cachedEdition === 'shareware' ? RETAIL_NEEDED + ': load your ' + name + ' retail .zip to join.'
\t\t\t\t: 'No ' + name + ' game data yet: load your retail .zip to join.');
\t\t\tstatus.className = 'need';
\t\t}
\t\t$('iv-data-load').hidden = dataReady;
\t\t$('iv-data-dropzone').classList.toggle('busy', inviteInstalling);
\t\t$('iv-data-url').disabled = inviteInstalling;
\t\t$('iv-data-url-load').disabled = inviteInstalling;
\t\t$('iv-join').disabled = !(hasCallsign() && dataReady && !inviteInstalling);
\t}

\t// Cancel (and X and Esc): forget the invite and go to the server browser.
\tfunction cancelInvite() {
\t\tinviteJoin = null;
\t\tpendingInvite = null;
\t\tcloseModals();
\t\ttry { history.replaceState(null, '', '/'); } catch (e) { /* no history API */ }
\t\tsetMode('multiplayer', true);
\t}

\tfunction submitInviteJoin() {
\t\tconst s = inviteJoin;
\t\tif (!s || !hasCallsign() || !dataReady || inviteInstalling)
\t\t\treturn;
\t\tinviteJoin = null;
\t\tcloseModals();
\t\tpendingInvite = s;
\t\tresumeInviteLobby();
\t}

\tfunction inviteSetDetail(text, cls) {
\t\tconst detail = $('iv-data-detail');
\t\tdetail.textContent = text;
\t\tdetail.className = 'field-msg' + (cls ? ' ' + cls : '');
\t}

\tfunction inviteProgress(text, fraction) {
\t\t$('iv-data-fill').style.width = Math.round(100 * Math.max(0, Math.min(1, fraction))) + '%';
\t\tinviteSetDetail(text, '');
\t}

\tfunction inviteZipReport(p) {
\t\tif (p.phase === 'download')
\t\t\treturn inviteProgress('Downloading ' + fmtBytes(p.received) + (p.total ? ' of ' + fmtBytes(p.total) : '') + '...', p.total ? p.received / p.total : 0);
\t\tif (p.phase === 'extract')
\t\t\treturn inviteProgress('Unpacking ' + p.name + ' (' + p.index + '/' + p.count + ')...', p.index / p.count);
\t\treturn inviteProgress('Saving to browser storage...', 1);
\t}

\tasync function runInviteInstall(task) {
\t\tif (inviteInstalling)
\t\t\treturn;
\t\tinviteInstalling = true;
\t\t$('iv-data-bar').hidden = false;
\t\t$('iv-data-fill').style.width = '0';
\t\trenderInvite();
\t\ttry {
\t\t\tinviteSetDetail(await task(), 'ok');
\t\t} catch (e) {
\t\t\tinviteSetDetail(String(e && e.message || e), 'err');
\t\t}
\t\tinviteInstalling = false;
\t\t$('iv-data-bar').hidden = true;
\t\tbumpDataEpoch();
\t\tawait refreshData();
\t\trenderInvite();
\t}

\tfunction loadInviteZipFile(file) {
\t\tif (!file)
\t\t\treturn;
\t\tif (!/\\.zip$/i.test(file.name) && file.type !== 'application/zip') {
\t\t\tinviteSetDetail('Choose a .zip file of your ' + GAME_NAME[game] + ' game data.', 'err');
\t\t\treturn;
\t\t}
\t\treturn runInviteInstall(async function () {
\t\t\tconst names = await DxxShareware.installFromZipFile(window.indexedDB, game, file, inviteZipReport);
\t\t\treturn GAME_NAME[game] + ' retail data installed (' + names.length + ' files from ' + file.name + ').';
\t\t});
\t}

\tfunction loadInviteZipUrl() {
\t\tconst url = $('iv-data-url').value.trim();
\t\tif (!/^https?:\\/\\/\\S+$/i.test(url)) {
\t\t\tinviteSetDetail('Paste a link that starts with http:// or https://.', 'err');
\t\t\treturn;
\t\t}
\t\treturn runInviteInstall(async function () {
\t\t\tconst names = await DxxShareware.installFromZipUrl({fetch: window.fetch.bind(window), indexedDB: window.indexedDB}, game, url, inviteZipReport);
\t\t\t$('iv-data-url').value = '';
\t\t\treturn GAME_NAME[game] + ' retail data installed (' + names.length + ' files).';
\t\t});
\t}

'''
s=s[:i]+new_open+s[j:]
# dismissModal: the X and Esc cancel the invite
s=rep(s,"\tfunction dismissModal() {\n","\tfunction dismissModal() {\n\t\tif (inviteJoin) {\n\t\t\tcancelInvite();\n\t\t\treturn;\n\t\t}\n")
s=rep(s,"// The X and Esc: while the lobby editor or the Level Viewer is open","// The X and Esc: while the invite window is open they cancel it; while the lobby editor or the Level Viewer is open")
# listeners
s=rep(s,"\t$('cs-ok').addEventListener('click', function () {\n","""\t$('iv-join').addEventListener('click', submitInviteJoin);
\t$('iv-cancel').addEventListener('click', cancelInvite);
\t$('iv-callsign').addEventListener('input', function () {
\t\tsetCallsign($('iv-callsign').value);
\t\t$('iv-callsign-msg').textContent = checkCallsign($('iv-callsign').value).message;
\t\trenderInvite();
\t});
\t$('iv-data-dropzone').addEventListener('click', function () { if (!inviteInstalling) $('iv-data-file').click(); });
\t$('iv-data-dropzone').addEventListener('keydown', function (e) {
\t\tif (e.key === 'Enter' || e.key === ' ') {
\t\t\te.preventDefault();
\t\t\tif (!inviteInstalling)
\t\t\t\t$('iv-data-file').click();
\t\t}
\t});
\t$('iv-data-dropzone').addEventListener('dragover', function (e) {
\t\te.preventDefault();
\t\t$('iv-data-dropzone').classList.add('over');
\t});
\t$('iv-data-dropzone').addEventListener('dragleave', function () { $('iv-data-dropzone').classList.remove('over'); });
\t$('iv-data-dropzone').addEventListener('drop', function (e) {
\t\te.preventDefault();
\t\t$('iv-data-dropzone').classList.remove('over');
\t\tif (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length)
\t\t\tloadInviteZipFile(e.dataTransfer.files[0]);
\t});
\t$('iv-data-file').addEventListener('change', function () {
\t\tloadInviteZipFile($('iv-data-file').files && $('iv-data-file').files[0]);
\t});
\t$('iv-data-url-form').addEventListener('submit', function (e) {
\t\te.preventDefault();
\t\tloadInviteZipUrl();
\t});
\t$('cs-ok').addEventListener('click', function () {
""")
s=rep(s,"\t\tloadZipFile: loadZipFile, loadZipUrl: loadZipUrl,","\t\tloadZipFile: loadZipFile, loadZipUrl: loadZipUrl, loadInviteZipFile: loadInviteZipFile,")
save(p,s,nl)
print('ok')
