p='play_join_test.js'
s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
a="\t\t// Start Game: fullscreen is requested by the click"
assert a in s
new = """\t\t// The host's Edit Game button reopens the Create Game window on this lobby: the same form, filled in and saved with a PATCH.
\t\tassert.strictEqual(el('lb-edit').hidden, false, 'the host sees Edit Game');
\t\tel('lb-edit').listeners.click();
\t\tassert.strictEqual(el('create-modal').hidden, false, 'Edit Game opens the Create Game window');
\t\tassert.strictEqual(el('cg-title').textContent, 'Edit Game', 'the window is titled Edit Game');
\t\tassert.strictEqual(el('cg-submit').textContent, 'Save', 'its button saves');
\t\tassert.strictEqual(el('cg-name').value, el('lb-name').textContent, 'the form shows the lobby name');
\t\tassert.strictEqual(el('cg-name').disabled, true, 'the name is locked while editing');
\t\tassert.strictEqual(el('cg-lobby-row').hidden, true, 'wait-in-lobby is not offered while editing');
\t\tassert.strictEqual(el('cg-kills').value, '30', 'the form is filled from the current lobby');
\t\tshell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
\t\tassert.strictEqual(el('create-modal').hidden, true, 'Esc closes only the editor');
\t\tassert.strictEqual(shell.sockets[0].readyState < 2, true, 'the lobby stays connected');
\t\tel('lb-edit').listeners.click();
\t\tshell.replies.lobby = (url, opts, body) => {
\t\t\tseen.push({url, method: opts.method, token: opts.headers['X-Host-Token'], body});
\t\t\treturn {status: 200, body: lobbyState({kill_goal: 12})};
\t\t};
\t\tel('cg-kills').value = '12';
\t\tawait el('create-form').listeners.submit({preventDefault() {}});
\t\tawait shell.settle();
\t\tassert.strictEqual(seen.length, 1, 'saving sends one request');
\t\tassert.deepStrictEqual([seen[0].url, seen[0].method, seen[0].token, seen[0].body.kill_goal], ['/api/rooms/room-l1', 'PATCH', 'host-tok', 12], 'a save is a PATCH with the host token');
\t\tassert.strictEqual(el('create-modal').hidden, true, 'a save closes the editor');
\t\tassert.ok(el('lb-rules').textContent.includes('Kill goal 12'), 'the lobby shows the saved rules');
\t\tel('btn-create').listeners.click();
\t\tassert.strictEqual(el('cg-title').textContent, 'Create Game', 'a fresh Create Game is not in edit mode');
\t\tassert.strictEqual(el('cg-name').disabled, false);
\t\tshell.docListeners.keydown({key: 'Escape', target: {}, preventDefault() {}, stopPropagation() {}});
\t\tseen.length = 0;

"""
s=s.replace(a,new+a,1)
open(p,'w',newline='').write(s.replace('\n',nl))
print('ok')
