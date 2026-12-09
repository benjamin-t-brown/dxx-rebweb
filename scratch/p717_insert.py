import os
p = r'C:\progs\dxx-rebirth-dedicated\gateway\web\play_join_test.js'
blk = open(r'C:\progs\dxx-rebirth-dedicated\scratch\p717_join_block.js', encoding='utf8').read()
raw = open(p, newline='', encoding='utf8').read()
nl = '\r\n' if '\r\n' in raw else '\n'
s = raw.replace('\r\n', '\n')
assert 'matchLobbyScenarios' not in s
s = s.replace('\nasync function run() {', blk + '\nasync function run() {', 1)
s = s.replace('\tawait postGameInviteScenarios();\n', '\tawait postGameInviteScenarios();\n\tawait matchLobbyScenarios();\n', 1)
open(p, 'w', newline='', encoding='utf8').write(s.replace('\n', nl))
