def edit(p, pairs):
    s=open(p,newline='').read();nl='\r\n' if '\r\n' in s else '\n';s=s.replace('\r\n','\n')
    for a,b in pairs:
        assert a in s,'MISSING '+a[:70]
        s=s.replace(a,b,1)
    open(p,'w',newline='').write(s.replace('\n',nl))

edit('play_shell_test.js',[(
"assert.ok(/id=\"about-modal\"/.test(html)",
"""const cgHtml = html.slice(at('id="create-form"'), at('id="lobby-modal"'));
assert.ok(cgHtml.indexOf('class="cg-header"') < cgHtml.indexOf('id="cg-name"') && cgHtml.indexOf('id="cg-name"') < cgHtml.indexOf('class="cg-columns"'), 'Create Game: the server name sits in a header above the columns');
assert.ok(cgHtml.includes('>Game Options</h3>') && cgHtml.indexOf('>Game Options</h3>') < cgHtml.indexOf('id="cg-mode"'), 'Create Game: the left column is headed Game Options');
assert.ok(cgHtml.indexOf('id="cg-mode"') < cgHtml.indexOf('class="cg-right"') && cgHtml.indexOf('class="cg-right"') < cgHtml.indexOf('id="cg-mission"') && cgHtml.indexOf('id="cg-unlisted"') < cgHtml.indexOf('class="cg-right"'), 'Create Game: settings on the left, Mission Select on the right');
assert.ok(/\\.cg-columns\\s*\\{[^}]*grid-template-columns:\\s*1fr 2fr/.test(css) && /\\.cg-box\\s*\\{[^}]*width:\\s*min\\(1600px, 100%\\)[^}]*height:\\s*100%/.test(css), 'Create Game is nearly full screen with 1/3 and 2/3 columns');
assert.ok(/\\.about-box\\s*\\{[^}]*width:\\s*min\\(520px/.test(css) && /class="about-icon" src="\\/assets\\/dxx-web\\.png"/.test(html), 'About is 520px wide and headed by the app icon');
assert.ok(/id="about-modal"/.test(html)""")])

edit('play_join_test.js',[(
"\tassert.strictEqual(el('cg-players').value, '8');\n",
"\tassert.strictEqual(el('cg-players').value, '8');\n\tassert.strictEqual(el('cg-name').value, \"Ace's Game\", 'the server name defaults to the callsign plus Game');\n")])
print('ok')
