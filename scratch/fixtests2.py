p='play_join_test.js'
s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
def rep(a,b):
    global s
    assert a in s,'MISSING '+a[:70]
    s=s.replace(a,b,1)
rep("\t\tassert.strictEqual(el('lb-host-controls').hidden, false, 'the host sees the editable settings');\n","")
rep("\t\tassert.strictEqual(el('lb-host-controls').hidden, true, 'a guest has no settings controls');\n","")
i=s.index("\t\t// Both windows carry the interactive map preview; with no retail data\n")
j=s.index("\t\t// Start Game: fullscreen is requested by the click")
new = """\t\t// Create Game carries the interactive map preview; with no retail data installed it explains why instead of failing.
\t\tassert.ok(el('cg-map-canvas'), 'Create Game has a map preview canvas');
\t\tassert.ok(/game data to preview the built-in campaign/.test(el('cg-map-status').textContent),
\t\t\t'the Create Game preview explains the missing retail data: ' + el('cg-map-status').textContent);
\t\tawait shell.settle();

\t\t// The lobby shows the game as configured and has no inputs: a state update from the gateway re-renders it.
\t\tassert.ok(!el('lb-kills').listeners.change, 'the lobby has no game option inputs');
\t\tws.receive(lobbyState({kill_goal: 30}));
\t\tassert.ok(el('lb-rules').textContent.includes('Kill goal 30'), 'the rules follow the gateway');
\t\tassert.ok(el('lb-map').textContent.includes('Built-in Campaign'), 'the mission is shown');
\t\tconst seen = [];

"""
s=s[:i]+new+s[j:]
# drop the map switch scenario and its call
i=s.index("// The host switches map and level through POST /switch-map, and toggles whether")
j=s.index("// A live match with join-in-progress off is advisory in the browser")
s=s[:i]+s[j:]
rep("\tawait lobbyMapSwitchScenarios();\n","")
rep("\t\tassert.ok(/retail data ready/i.test(el('lb-data-status').textContent), 'the in-lobby loader reports installed retail data');\n","")
i=s.index("\t\t// The in-lobby loader validates its inputs through the existing zip path.\n")
j=s.index("\t}\n\n\t// /?lobby=<passworded id> prompts for the password")
s=s[:i].rstrip('\n')+"\n"+s[j:]
rep("\t// /?lobby=<passworded id> prompts for the password","""\t// A lobby has no game data loader: an invite arrival without retail data lands on Game Data instead.
\t{
\t\tconst shell = makeShell(Object.assign({}, BASE_CFG, {rooms_enabled: true, rooms: ROOMS}), '/', false, '?game=d2&lobby=room-open');
\t\tconst {el, sockets} = shell;
\t\tawait shell.settle();
\t\tawait new Promise((r) => setTimeout(r, 20));
\t\tassert.strictEqual(el('data-modal').hidden, false, 'an invite without game data opens Game Data');
\t\tassert.strictEqual(el('lobby-modal').hidden, true, 'the lobby stays closed until the data is loaded');
\t\tassert.strictEqual(sockets.length, 0, 'no lobby socket opens without game data');
\t}

\t// /?lobby=<passworded id> prompts for the password""")
s=s.replace("and the in-lobby retail data loader, all driven through the shell.","all driven through the shell.")
open(p,'w',newline='').write(s.replace('\n',nl))
print('ok')
