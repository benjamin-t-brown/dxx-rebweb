const fs = require('fs');
const f = 'C:/progs/dxx-rebirth-dedicated/gateway/web/play_join_test.js';
let s = fs.readFileSync(f, 'utf8');
const crlf = s.includes('\r\n');
if (crlf) s = s.replace(/\r\n/g, '\n');
const a = "sandbox.DxxShareware.cachedFiles = async (idb, game) => new Map(";
const b = "sandbox.DxxShareware.fileProblem(game, n, size, fileBytes(n, size))}]));";
if (!s.includes(a) || !s.includes(b)) throw new Error('anchor');
s = s.replace(a, "sandbox.DxxShareware.cachedFiles = async (idb, game) => (have.hold && await have.hold, new Map(");
s = s.replace(b, "sandbox.DxxShareware.fileProblem(game, n, size, fileBytes(n, size))}])));");
const marker = "\t}\n}\n\nasync function run() {";
if (!s.includes(marker)) throw new Error('marker');
const add = `\t}
	// Dismissing the prompt after authentication succeeded, while the retail-data check is pending, boots nothing.
	{
		const shell = await page({hostToken: 'host-secret', listing: {password_required: true}});
		const {el, scripts} = shell;
		shell.sockets[0].open();
		state(shell, 'Ace', 'playing');
		el('lb-rejoin').listeners.click();
		await shell.settle();
		let release;
		shell.have.hold = new Promise((r) => { release = r; });
		el('pw-input').value = 'secret';
		const pending = el('pw-form').listeners.submit({preventDefault() {}});
		await shell.settle();
		shell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
		assert.strictEqual(el('password-modal').hidden, true, 'Escape closes the prompt');
		release();
		await pending;
		await shell.settle();
		assert.strictEqual(scripts.length, 0, 'dismissal during the data check boots nothing');
		assert.strictEqual(el('lobby-modal').hidden, false, 'and leaves the lobby open');
	}
}

async function run() {`;
s = s.replace(marker, add);
if (crlf) s = s.replace(/\n/g, '\r\n');
fs.writeFileSync(f, s);
