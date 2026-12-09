// Mutation check: break one line of shell.js at a time and confirm play_shell_test.js notices.
const fs = require('fs');
const cp = require('child_process');
const f = 'gateway/web/play/shell.js';
const orig = fs.readFileSync(f, 'utf8');
const muts = [
	['confirmed-host', 'room.host !== true || ', ''],
	['drop-on-code', "if (ev.code === 'bad_host_token')", 'if (false)'],
	['host-token-branch', 'if (res.ok && res.body.token) {', 'if (false) {'],
	['discard-on-403', 'if (res.status === 403)', 'if (false)'],
	['host-flag', 'host: lobby.isHost', 'host: true'],
];
try {
	for (const [name, a, b] of muts) {
		if (!orig.includes(a)) { console.log(name + ': pattern missing'); continue; }
		fs.writeFileSync(f, orig.replace(a, b));
		const r = cp.spawnSync('node', ['gateway/web/play_shell_test.js'], {encoding: 'utf8', timeout: 120000});
		const m = (r.stderr + r.stdout).split('\n').find((l) => /AssertionError/.test(l));
		console.log(name + ' -> ' + (r.status === 0 ? 'SURVIVED (test did not notice)' : m || 'failed'));
	}
} finally {
	fs.writeFileSync(f, orig);
}
