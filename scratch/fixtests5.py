p='play_join_test.js'
s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
i=s.index("\t// A lobby has no game data loader: an invite arrival without retail data lands on Game Data instead.\n")
j=s.index("\t// /?lobby=<passworded id> prompts for the password, then opens the lobby.")
new='''\t// An invite arrival without retail data lands in the Join Lobby window: nothing joins until the data is loaded, and
\t// Cancel returns to the server browser.
\t{
\t\tconst shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', false, '?game=d2&lobby=room-open');
\t\tconst {el, sockets} = shell;
\t\tawait shell.settle();
\t\tawait new Promise((r) => setTimeout(r, 20));
\t\tassert.strictEqual(el('invite-modal').hidden, false, 'an invite without game data opens Join Lobby');
\t\tassert.strictEqual(el('iv-data-section').hidden, false, 'the game data section is shown');
\t\tassert.strictEqual(el('iv-callsign-section').hidden, true, 'a pilot who already has a callsign is not asked for one');
\t\tassert.ok(/No Descent 2 game data yet/.test(el('iv-data-status').textContent), el('iv-data-status').textContent);
\t\tassert.strictEqual(el('iv-join').disabled, true, 'Join waits for the game data');
\t\tassert.strictEqual(sockets.length, 0, 'no lobby socket opens without game data');
\t\tel('iv-cancel').listeners.click();
\t\tassert.strictEqual(el('invite-modal').hidden, true, 'Cancel closes Join Lobby');
\t\tassert.strictEqual(sockets.length, 0, 'Cancel never joins');
\t\tassert.ok(el('body').classList.has('sp-page') === false, 'Cancel lands on the server browser');
\t}

\t// An invite arrival without a callsign asks for one in the same window; Join enables once it is valid.
\t{
\t\tconst shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', true, '?game=d2&lobby=room-open');
\t\tconst {el, sockets, store} = shell;
\t\tstore.delete('dxx.callsign');
\t\tawait shell.settle();
\t\tawait new Promise((r) => setTimeout(r, 20));
\t\tassert.strictEqual(el('invite-modal').hidden, false, 'an invite without a callsign opens Join Lobby');
\t\tassert.strictEqual(el('iv-callsign-section').hidden, false, 'the callsign field is shown');
\t\tassert.strictEqual(el('iv-data-section').hidden, true, 'a pilot with game data is not asked for it');
\t\tassert.strictEqual(el('iv-join').disabled, true, 'Join waits for a callsign');
\t\tel('iv-callsign').value = 'A';
\t\tel('iv-callsign').listeners.input();
\t\tassert.ok(/2 to 20/.test(el('iv-callsign-msg').textContent), 'a bad callsign shows its message: ' + el('iv-callsign-msg').textContent);
\t\tassert.strictEqual(el('iv-join').disabled, true);
\t\tel('iv-callsign').value = 'Ace';
\t\tel('iv-callsign').listeners.input();
\t\tassert.strictEqual(el('iv-join').disabled, false, 'a valid callsign enables Join');
\t\tassert.strictEqual(sockets.length, 0, 'nothing joins until Join is clicked');
\t\tel('iv-join').listeners.click();
\t\tawait shell.settle();
\t\tassert.strictEqual(el('invite-modal').hidden, true, 'Join closes the window');
\t\tassert.strictEqual(sockets.length, 1, 'Join enters the lobby');
\t}

'''
s=s[:i]+new+s[j:]
open(p,'w',newline='').write(s.replace('\n',nl))
print('ok')
