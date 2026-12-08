// Loads the real shell.js against a stubbed DOM and checks the multiplayer-first
// layout, the separate Singleplayer launcher, the out-of-game Settings &
// Controls modal (persistence, click-to-rebind, reset), favicon per game, one shared title,
// Descent bitmap labels, the Noto Sans UI face, the fixed-size Settings modal, the
// 2-20 character callsign rule, join wiring into dxx_web_connect_server and the
// Module.dxxWebSettings payload handed to the engine.  Nothing touches a real
// window, audio device, pointer lock or fullscreen.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {buildZip} = require('./zip_fixture.js');
const {fileBytes} = require('./game_data_fixture.js');

const read = (f) => fs.readFileSync(path.join(__dirname, 'play', f), 'utf8');
const html = read('index.html');
const css = read('shell.css');
const js = read('shell.js');

// ---- static layout checks (multiplayer first, singleplayer separate) ----
const at = (needle) => {
	const i = html.indexOf(needle);
	assert.ok(i >= 0, 'index.html contains ' + needle);
	return i;
};
const topbar = html.slice(at('id="topbar"'), at('id="servers"'));
for (const id of ['game-tabs', 'data-panel', 'data-open', 's-callsign', 'btn-settings', 'mode-tabs'])
	assert.ok(topbar.includes('id="' + id + '"'), 'top bar has #' + id);
assert.ok(topbar.includes('data-game="d1"') && topbar.includes('data-game="d2"'), 'top bar has the D1/D2 game switcher');
assert.ok(!topbar.includes('launch-fullscreen') && !topbar.includes('launch-windowed'), 'no giant launch buttons in the top bar');
const main = html.slice(at('id="servers"'), at('id="singleplayer"'));
assert.ok(!main.includes('launch-fullscreen') && !main.includes('launch-windowed'), 'no singleplayer launchers above the server browser');
for (const id of ['f-text', 'f-mode', 'f-players', 'server-body', 'join-fullscreen'])
	assert.ok(main.includes('id="' + id + '"'), 'server browser has #' + id);
assert.ok(!main.includes('id="f-game"'), 'redundant Game filter removed (top-bar tabs select the game)');
assert.ok(!/<th>Game<\/th>/.test(main), 'redundant Game column removed');
assert.strictEqual((main.match(/<th>/g) || []).length, 6, 'server table has 6 columns');
const footer = html.slice(at('id="footer-note"'), at('id="settings-modal"'));
assert.ok(footer.includes('F11') && footer.includes('backtick') && footer.includes('ESC'), 'footer reminds about F11 and the backtick');
assert.ok(!/id="footer-note"[^>]*data-bitmap/.test(html) && /#footer-note\s*\{[^}]*color:\s*#888/.test(css), 'footer text matches the server-status label color');
assert.ok(!html.includes('singleplayer-modal'), 'Singleplayer is a page, not a modal');
const spPage = html.slice(at('id="singleplayer"'), at('id="footer-note"'));
assert.ok(/<h2><img id="sp-title" alt="Singleplayer Descent 1"><\/h2>\s*<img id="sp-icon"/.test(spPage) && spPage.includes('Start Fullscreen') && spPage.includes('Start Windowed'), 'Singleplayer page has the title and launcher buttons');
assert.ok(spPage.includes('backtick') && spPage.includes('F11') && spPage.includes('Ctrl+W') && spPage.includes('Alt+F1-F11') && spPage.includes('Esc'), 'Singleplayer page note');
assert.ok(/data-mode="singleplayer"[^>]*>Singleplayer</.test(topbar) && /data-mode="multiplayer"[^>]*>Multiplayer</.test(topbar), 'Singleplayer / Multiplayer tabs in the top bar');
assert.ok(topbar.indexOf('id="game-tabs"') < topbar.indexOf('id="callsign-field"') && topbar.indexOf('id="callsign-field"') < topbar.indexOf('id="mode-tabs"'), 'game tabs left, callsign centered, mode tabs right');
assert.ok(/id="topbar-actions">\s*<div id="mode-tabs"/.test(topbar), 'mode tabs sit where Settings used to');
assert.ok(topbar.indexOf('id="btn-settings"') > topbar.indexOf('</header>') && topbar.indexOf('id="btn-settings"') < topbar.length, 'Settings is outside the top bar');
assert.ok(html.indexOf('id="btn-settings"') < html.indexOf('<h2>Server Browser</h2>'), 'Settings sits above the Server Browser heading');
assert.ok(/body\.sp-page #callsign-field[^{]*\{[^}]*display:\s*none/.test(css), 'Callsign only shows on the Multiplayer tab');
assert.ok(/body\.sp-page[^{]*#btn-settings[^{]*\{[^}]*display:\s*none/.test(css), 'Settings is hidden on the Singleplayer tab');
assert.ok(/button\[data-bitmap\]:not\(\[role="tab"\]\):disabled\s*\{[^}]*#a07c7c[^}]*opacity:\s*0\.7/.test(css), 'disabled Descent buttons are faded with a red tinge');
assert.ok(!/#sp-title\s*\{[^}]*(?<![-\w])width:\s*\d/.test(css), 'the splash keeps its native size');
assert.ok(/#singleplayer h2\s*\{[^}]*margin:\s*0 0 8px/.test(css) && /#sp-icon\s*\{[^}]*margin-bottom:\s*8px/.test(css) && /#singleplayer\s*\{[^}]*gap:\s*12px/.test(css), '20px between splash, GIF and buttons');
assert.ok(/#launch-note\s*\{[^}]*color:\s*#ccc/.test(css), 'the singleplayer note uses the paragraph light grey');
assert.ok(!html.includes('btn-singleplayer') && !html.includes('sp-back'), 'no Singleplayer button or back link');
assert.ok(!/class="mode-tab"[^>]*data-bitmap/.test(topbar), 'mode tabs are plain buttons, not Descent-font labels');
assert.ok(/\.mode-tab\s*\{[^}]*font-size:\s*14px/.test(css) && /\.mode-tab\[aria-selected="true"\]\s*\{[^}]*text-decoration:\s*underline/.test(css), 'mode tabs are small and underline the selected tab');
assert.ok(/\.mode-tab\s*\{[^}]*border:\s*none/.test(css) && /\.mode-tab\s*\{[^}]*background:\s*none/.test(css), 'mode tabs have no button outline or fill');
assert.ok(/#singleplayer\s*\{[^}]*display:\s*none/.test(css) && /body\.sp-page #singleplayer\s*\{[^}]*display:\s*flex/.test(css) && /body\.sp-page #servers\s*\{[^}]*display:\s*none/.test(css), 'sp-page swaps the server browser for the launcher');
assert.ok(!/<h2>Settings/.test(html), 'Settings modal has no title');
const setm = html.slice(at('id="settings-modal"'));
assert.ok(/id="settings-modal" class="modal" hidden/.test(html), 'settings modal starts hidden');
for (const tab of ['graphics', 'audio', 'controls', 'network'])
	assert.ok(setm.includes('data-tab="' + tab + '"') && setm.includes('id="tab-' + tab + '"'), 'settings tab ' + tab);
for (const id of ['set-res', 'set-launch', 'set-texfilt', 'set-vsync', 'set-fps', 'set-gamma', 'set-sfx', 'set-music', 'set-adlmidi', 'set-mouse',
	'set-mousex', 'set-mousey', 'set-inverty', 'set-grab', 'key-body', 'keys-reset', 'set-callsign', 's-smooth'])
	assert.ok(setm.includes('id="' + id + '"'), 'settings control #' + id);
assert.ok(setm.includes('Fullscreen (Recommended)') && setm.includes('Windowed') && setm.includes('Reset to Defaults'));
assert.ok(/<script src="\/settings\.js">/.test(html) && html.indexOf('/settings.js') < html.indexOf('/shell.js'), 'settings.js loads before shell.js');
assert.ok(!/position:\s*fixed[^}]*bottom/.test(css.split('#launch')[0] + ''), 'no floating corner buttons');
assert.ok(/<img class="tab-icon" data-game="d1" src="\/assets\/d1x-rebirth\.png"/.test(html) && /<img class="tab-icon" data-game="d2" src="\/assets\/d2x-rebirth\.png"/.test(html), 'tabs carry the D1X/D2X icons');
assert.ok(!topbar.includes('Download free shareware'), 'no prominent shareware download in the top bar');
for (const gone of ['launch-icon', 'launch-title', 'data-download'])
	assert.ok(!html.includes(gone) && !js.includes(gone), gone + ' removed');
assert.ok(/d1-mega-missile\.gif/.test(js) && /d2-earthshaker\.gif/.test(js), 'the Singleplayer heading is the per-game GIF');
assert.ok(!html.includes('mega-missile') && !html.includes('earthshaker'), 'GIFs are chosen by shell.js, not hardcoded in the page');
assert.ok(!js.includes('Shareware data ready'), 'no "data ready" message');
assert.ok(topbar.indexOf('id="game-tabs"') < topbar.indexOf('id="callsign-field"') && topbar.indexOf('id="callsign-field"') < topbar.indexOf('id="topbar-actions"'), 'tabs, centered callsign, then actions');
assert.ok(/#callsign-field\s*\{[^}]*justify-content:\s*center/.test(css), 'callsign is centered');

// ---- join passwords & Create Game: hidden until needed, forms carry their fields ----
assert.ok(/id="btn-create"[^>]*\bhidden\b/.test(html), 'Create Game button starts hidden');
assert.ok(/id="password-modal" class="modal" hidden/.test(html) && /id="create-modal" class="modal" hidden/.test(html), 'join and create modals start hidden');
const pwModal = html.slice(at('id="password-modal"'), at('id="create-modal"'));
for (const id of ['pw-form', 'pw-input', 'pw-error', 'pw-submit', 'pw-server'])
	assert.ok(pwModal.includes('id="' + id + '"'), 'password modal has #' + id);
const cgModal = html.slice(at('id="create-modal"'), at('<script src="/missions.js">'));
for (const id of ['create-form', 'cg-name', 'cg-mission', 'cg-level-row', 'cg-level', 'cg-mode', 'cg-players', 'cg-kills', 'cg-time', 'cg-password', 'cg-unlisted', 'cg-login', 'cg-login-row', 'cg-error', 'cg-submit'])
	assert.ok(cgModal.includes('id="' + id + '"'), 'create modal has #' + id);
for (const label of ['Server Name', 'Map / Mission', 'Starting Level', 'Mode', 'Max Players', 'Kill Goal', 'Time Limit', 'Optional Join Password'])
	assert.ok(cgModal.includes(label), 'Create Game asks for ' + label);
assert.ok(/\.lock\s*\{/.test(css) && /\.lock::before/.test(css), 'padlock drawn in CSS');

// ---- Game Data modal: retail only (drop, browse or URL), Clear Game Data, nothing fetched until a source is chosen ----
const dataModal = html.slice(at('id="data-modal"'), at('<script src="/missions.js">'));
assert.ok(/id="data-modal" class="modal" hidden/.test(html), 'Game Data modal starts hidden');
assert.ok(dataModal.includes('Game Data</h2>') && dataModal.includes('Load Retail Game Data') && !dataModal.includes('Recommended'), 'retail section is the primary');
for (const id of ['data-dropzone', 'data-file', 'data-url-form', 'data-url', 'data-url-load', 'data-bar', 'data-detail', 'data-ok',
	'data-clear-open'])
	assert.ok(dataModal.includes('id="' + id + '"'), 'Game Data modal has #' + id);
assert.ok(/id="data-file"[^>]*type="file"|type="file"[^>]*id="data-file"/.test(dataModal) && /accept="\.zip/.test(dataModal), 'file picker takes .zip files');
assert.ok(/id="data-url"[^>]*type="url"/.test(dataModal), 'the URL field is a url input');
assert.ok(/id="data-clear-open"[^>]*\bhidden\b/.test(dataModal) && !dataModal.includes('data-clear-confirm'), 'Clear Game Data uses the browser confirm, starting hidden');
assert.ok(!/shareware|demo|data-secondary/i.test(dataModal), 'the Game Data modal offers no shareware or demo download');
assert.ok(!/data-clear-top/.test(html + js), 'the top bar has no Clear Data button');
assert.ok(html.indexOf('id="btn-settings"') < html.indexOf('id="data-open"') && html.indexOf('id="data-open"') < html.indexOf('id="data-status"'), 'Settings, Game Data, then the status text');
assert.ok(!/game-badge/.test(html + js), 'no edition pill');
assert.ok(/\.modal-box\s*\{[^}]*menu-bg\.png[^}]*border:\s*10px solid/.test(css), 'modal windows use the Descent menu texture with a mitered bevel');
assert.ok(/<section id="data-url-section"[^>]*>[\s\S]*id="data-url-form"[\s\S]*id="data-detail"[\s\S]*<\/section>/.test(html), 'the URL form and its result are their own section');
assert.ok(/#data-detail\.field-msg\s*\{[^}]*text-align:\s*center/.test(css), 'the load result and error text is centered');
assert.ok(/\.data-url\s*\{[^}]*flex-direction:\s*column[^}]*align-items:\s*center/.test(css), 'the URL field and Load button are stacked and centered');
assert.ok(/id="data-clear-open" class="link-btn"/.test(html), 'Clear Game Data is a text link');
assert.ok(/body\.sp-page #settings-row\s*\{[^}]*justify-content:\s*center/.test(css) && /body\.sp-page #data-panel\s*\{[^}]*flex-direction:\s*column/.test(css), 'Singleplayer centers Game Data with the status text below');
assert.ok(/#game-tabs\s*\{[^}]*gap:\s*22px/.test(css), 'the game tabs sit 16px further apart');
assert.ok(/id="data-missing"[^>]*hidden>Game data not loaded\.</.test(html), 'a red Game data not loaded. line, hidden until no data');
assert.ok(/#data-missing\s*\{[^}]*#f66/.test(css), 'it is red');
assert.ok(/#launch \.data-actions #data-ok\s*\{[^}]*margin-left:\s*auto/.test(css), 'Okay stays bottom right');
assert.ok(!/VT323|font\.js/.test(html + css + js), 'no VT323 or font.js in the Game Data UI');
assert.ok(html.indexOf('/zip.js') > 0 && html.indexOf('/zip.js') < html.indexOf('/shareware.js'), 'zip.js loads before shareware.js');
assert.ok(!/installShareware|installPack|data-shareware/.test(js + html), 'the shell has no shareware install');
assert.ok(!js.includes('installData') && !js.includes("'data-download'"), 'the old prominent download flow is gone');

// ---- callsign fields accept up to 20 characters ----
for (const id of ['s-callsign', 'set-callsign'])
	assert.ok(new RegExp('id="' + id + '"[^>]*maxlength="20"').test(html), '#' + id + ' has maxlength 20');
assert.ok(/id="s-callsign-msg"/.test(topbar) && /id="set-callsign-msg"/.test(setm), 'inline callsign messages in the top bar and Network tab');

// ---- Descent bitmap controls: where each lives, its label, its font scale ----
const BITMAP_CONTROLS = [
	{attr: 'data-game="d1"', label: 'Descent 1', scale: '2'},
	{attr: 'data-game="d2"', label: 'Descent 2', scale: '2'},
	{attr: 'id="btn-settings"', label: 'Settings', scale: '2'},
	{attr: 'id="launch-fullscreen"', label: 'Start Fullscreen', scale: '4'},
	{attr: 'id="launch-windowed"', label: 'Start Windowed', scale: '3'},
	{attr: 'id="data-open"', label: 'Game Data', scale: '2'},
	{attr: 'data-tab="graphics"', label: 'Graphics', scale: '2'},
	{attr: 'data-tab="audio"', label: 'Audio', scale: '2'},
	{attr: 'data-tab="controls"', label: 'Controls &amp; Mouse', scale: '2'},
	{attr: 'data-tab="network"', label: 'Network', scale: '2'},
	{attr: 'id="keys-reset"', label: 'Reset to Defaults', scale: '2'},
	{attr: 'id="btn-create"', label: 'Create Game', scale: '2'},
	{attr: 'id="pw-submit"', label: 'Join Server', scale: '3'},
	{attr: 'id="cg-submit"', label: 'Create Game', scale: '3'},
];
for (const c of BITMAP_CONTROLS) {
	const i = at(c.attr);
	const open = html.slice(html.lastIndexOf('<', i), html.indexOf('>', i) + 1);
	assert.ok(open.includes('data-bitmap="' + c.scale + '"'), c.attr + ' carries data-bitmap=' + c.scale + ': ' + open);
	assert.ok(html.slice(i, i + 300).includes(c.label + '<'), c.attr + ' is labelled ' + c.label);
}

// ---- CSS: Noto Sans default face at 16px, fixed-size Settings modal, bitmap states ----
assert.ok(/@font-face\s*\{[^}]*font-family:\s*'NotoSans'[^}]*url\('\/assets\/NotoSans\.ttf'\)\s*format\('truetype'\)/.test(css), 'Noto Sans @font-face from /assets');
assert.ok(fs.existsSync(path.join(__dirname, 'play', 'assets', 'NotoSans.ttf')), 'Noto Sans font vendored');
assert.ok(/SIL Open Font License/.test(read('assets/NotoSans-OFL.txt')), 'Noto Sans license vendored');
// The declarations of the rule whose selector is exactly `selector` (comments before it are skipped).
const ruleFor = (selector) => {
	const chunk = css.split('}').find((r) => r.split('{')[0].split('\n').pop().trim() === selector);
	assert.ok(chunk, 'CSS rule for ' + selector);
	return chunk.split('{')[1];
};
assert.ok(/html,\s*body\s*\{[^}]*font:\s*16px[^;]*'NotoSans',\s*sans-serif/.test(css), 'html, body use Noto Sans 16px');
assert.ok(!/\b13px\b/.test(css), 'no legacy 13px UI font left');
const setBox = ruleFor('.set-box');
for (const decl of ['width: min(680px, 100%)', 'height: min(560px, 90vh)', 'display: flex', 'flex-direction: column', 'overflow: hidden'])
	assert.ok(setBox.includes(decl), '.set-box declares ' + decl);
const setBody = ruleFor('.set-body');
for (const decl of ['flex: 1 1 auto', 'overflow-y: auto', 'min-height: 0'])
	assert.ok(setBody.includes(decl), '.set-body declares ' + decl);
// Title and tabs stay fixed at the top of the modal; the panes scroll inside .set-body.
const divInner = (s, start) => {
	const re = /<(\/?)div\b[^>]*>/g;
	re.lastIndex = start;
	let depth = 0, m;
	while ((m = re.exec(s))) {
		depth += m[1] ? -1 : 1;
		if (depth === 0)
			return s.slice(start, m.index + m[0].length);
	}
	throw new Error('unbalanced div at ' + start);
};
const setBodyStart = html.lastIndexOf('<', html.indexOf('class="set-body"'));
assert.ok(html.indexOf('id="settings-tabs"') < setBodyStart, 'tab bar sits above the scroll container');
const bodyHtml = divInner(html, setBodyStart);
for (const tab of ['graphics', 'audio', 'controls', 'network'])
	assert.ok(bodyHtml.includes('id="tab-' + tab + '"'), 'tab pane ' + tab + ' scrolls inside .set-body');
// The password and Create Game modals live inside #launch so the Descent label styles apply to them.
const launchHtml = divInner(html, html.lastIndexOf('<', html.indexOf('id="launch"')));
assert.ok(launchHtml.includes('id="password-modal"') && launchHtml.includes('id="create-modal"'), 'join and create modals sit inside #launch');
const createHtml = html.slice(html.indexOf('id="create-modal"'), html.indexOf('<script src="/missions.js">'));
assert.ok(/<h2 data-bitmap="3">Create Game<\/h2>/.test(createHtml), 'Create Game title uses the Descent font');
assert.ok(/<div class="modal-actions"><button type="submit" id="cg-submit" data-bitmap="3">Create Game<\/button><\/div>/.test(createHtml), 'Create Game button is a Descent-font button in a bottom row');
assert.ok(/\.modal-actions\s*\{[^}]*justify-content:\s*flex-end/.test(css), 'Create Game button is right aligned');
const csHtml = html.slice(html.indexOf('id="callsign-modal"'), html.indexOf('<script src="/missions.js">'));
assert.ok(launchHtml.includes('id="callsign-modal"') && /<h2 data-bitmap="3">Enter a Callsign!<\/h2>/.test(csHtml) && /<div class="modal-actions"><button type="button" id="cs-ok" data-bitmap="3">Okay<\/button><\/div>/.test(csHtml), 'Enter a Callsign! modal with a Descent title and Okay button');
const pwHtml = html.slice(html.indexOf('id="password-modal"'), html.indexOf('id="create-modal"'));
assert.ok(/<h2 data-bitmap="3">Password Required<\/h2>/.test(pwHtml), 'password title uses the Descent font');
assert.ok(/<div class="modal-actions"><button type="submit" id="pw-submit" data-bitmap="3">Join Server<\/button><\/div>/.test(pwHtml), 'Join Server button is a Descent-font button in a right-aligned bottom row');
const bitmapRules = css.split('}').filter((r) => r.includes('data-bitmap'));
assert.ok(bitmapRules.length > 0 && bitmapRules.every((r) => !r.includes('1px solid #ffb020')), 'bitmap buttons have no orange box chrome');
assert.ok(css.split('}').some((r) => r.includes('[aria-selected="true"]') && r.includes('data-bitmap') && /linear-gradient\(to bottom, #fff570/.test(r)), 'selected tabs use the orange hot gradient');
assert.ok(css.split('}').some((r) => r.includes(':hover') && r.includes('data-bitmap') && /linear-gradient\(to bottom, #fff570/.test(r)), 'hover uses the orange hot gradient');
assert.ok(!/\bcanvas\.hot\b|\.bm\b/.test(css), 'no canvas bitmap-label CSS left');
// DescMenu: fan-made freeware Descent menu face, vendored with a notice, first in the label font stack.
assert.ok(/@font-face\s*\{[^}]*font-family:\s*'DescMenu'[^}]*url\('\/assets\/DescMenu\.ttf'\)\s*format\('truetype'\)/.test(css), 'DescMenu @font-face from /assets');
assert.ok(fs.existsSync(path.join(__dirname, 'play', 'assets', 'DescMenu.ttf')), 'DescMenu font vendored');
assert.ok(/freeware/i.test(read('assets/DescMenu-NOTICE.txt')), 'DescMenu notice vendored');
assert.ok(/font-family:\s*'DescMenu',\s*'NotoSans',\s*sans-serif/.test(ruleFor('#launch [data-bitmap]')), 'labels use DescMenu then Noto Sans');
assert.ok(!html.includes('font.js'), 'index.html no longer loads the bitmap font parser');

// ---- staging lobby: the Create Game checkbox, the Game Lobby window, the LOBBY badge ----
assert.ok(/<input id="cg-lobby" type="checkbox" checked>\s*Wait in lobby until I click Start/.test(cgModal), 'Create Game offers Wait in lobby, checked by default');
assert.ok(/<input id="cg-unlisted" type="checkbox">\s*Unlisted: join only by invite link/.test(cgModal), 'Create Game offers an unlisted invite-only room');
assert.ok(/id="cg-login-row"[^>]*\bhidden\b/.test(cgModal), 'the Discord login choice starts hidden when login is off');
assert.ok(/id="lobby-modal" class="modal" hidden/.test(html), 'the Game Lobby window starts hidden');
const lobbyHtml = html.slice(at('id="lobby-modal"'), at('<script src="/missions.js">'));
for (const id of ['lb-name', 'lb-game', 'lb-mode', 'lb-map', 'lb-rules', 'lb-host-controls', 'lb-mission', 'lb-level', 'lb-mode-select', 'lb-kills', 'lb-time',
	'lb-players', 'lb-wait', 'lb-count', 'lb-roster', 'lb-invite-row', 'lb-invite', 'lb-chat-log', 'lb-chat-form', 'lb-chat-input', 'lb-error', 'lb-leave', 'lb-cancel', 'lb-start'])
	assert.ok(lobbyHtml.includes('id="' + id + '"'), 'Game Lobby has #' + id);
assert.ok(/<h2 data-bitmap="3">Game Lobby<\/h2>/.test(lobbyHtml), 'Game Lobby title uses the Descent font');
for (const label of ['Leave Lobby', 'Cancel Lobby', 'Start Game', 'Waiting for host to start...', 'Kill Goal', 'Time Limit', 'Max Players'])
	assert.ok(lobbyHtml.includes(label), 'Game Lobby shows ' + label);
assert.ok(launchHtml.includes('id="lobby-modal"'), 'the Game Lobby sits inside #launch so the Descent label styles apply');
assert.ok(/<button type="button" id="lb-start" data-bitmap="3">Start Game<\/button>/.test(lobbyHtml), 'Start Game is a Descent-font button');
assert.ok(/\.server-lobby\s*\{/.test(css) && /\.lb-box\s*\{/.test(css), 'LOBBY badge and Game Lobby styles exist');
assert.ok(/\.cg-check input\s*\{[^}]*display:\s*inline-block/.test(css), 'the wait-in-lobby checkbox is not stretched across the form');

// browser.js: the lobby helpers the page builds on.  Loaded by Node as a CommonJS module.
async function lobbyHelperChecks() {
	const DxxBrowser = require('./play/browser.js');
	assert.strictEqual(DxxBrowser.joinLabel({state: 'lobby'}), 'Join Lobby', 'a lobby row says Join Lobby');
	assert.strictEqual(DxxBrowser.joinLabel({state: ''}), 'Join', 'a started game says Join');
	assert.strictEqual(DxxBrowser.joinLabel({}), 'Join');
	assert.strictEqual(DxxBrowser.isLobby({state: 'lobby'}), true);
	assert.strictEqual(DxxBrowser.isLobby({state: 'waiting_for_players'}), false);
	const where = {protocol: 'https:', host: 'play.test'};
	assert.strictEqual(DxxBrowser.lobbyUrl({ws_url: '/ws/lobby/room-1'}, where, 'Ace B', 'tok/1'),
		'wss://play.test/ws/lobby/room-1?callsign=Ace%20B&token=tok%2F1', 'relative lobby URL with callsign and token');
	assert.strictEqual(DxxBrowser.lobbyUrl({ws_url: 'wss://x.test/ws/lobby/room-1'}, where, 'Ace'),
		'wss://x.test/ws/lobby/room-1?callsign=Ace', 'absolute lobby URL, no token');
	const calls = [];
	const refuse = {fetch: async (url, init) => { calls.push({url, init}); return {ok: false, status: 403, json: async () => ({error: 'nope'})}; }};
	const res = await DxxBrowser.lobbyHostCall(refuse, '', 'room-1', 'host-tok', 'POST', '/start');
	assert.strictEqual(calls[0].url, '/api/rooms/room-1/start');
	assert.strictEqual(calls[0].init.method, 'POST');
	assert.strictEqual(calls[0].init.headers['X-Host-Token'], 'host-tok', 'the host token travels in a header');
	assert.strictEqual(calls[0].init.body, undefined, 'no body when none is sent');
	assert.deepStrictEqual([res.ok, res.status, res.body.error], [false, 403, 'nope']);
	await DxxBrowser.lobbyHostCall(refuse, '', 'room-1', 'host-tok', 'PATCH', '', {kill_goal: 5});
	assert.deepStrictEqual(JSON.parse(calls[1].init.body), {kill_goal: 5});
	assert.strictEqual(calls[1].init.headers['Content-Type'], 'application/json');
}

// ---- DOM stub ----
class El {
	constructor(id) {
		this.id = id; this.style = {}; this.dataset = {}; this.children = []; this.parent = null; this.listeners = {};
		this.value = ''; this.hidden = false; this.href = ''; this.src = ''; this.checked = false; this.options = []; this.text = '';
		this.classes = new Set(); this.attrs = {};
		const self = this;
		this.classList = {add: (c) => self.classes.add(c), remove: (c) => self.classes.delete(c),
			toggle: (c, on) => { if (on === undefined ? !self.classes.has(c) : on) self.classes.add(c); else self.classes.delete(c); }, contains: (c) => self.classes.has(c)};
		this.className = '';
	}
	get className() { return [...this.classes].join(' '); }
	set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
	get textContent() { return this.text; }
	set textContent(v) { this.text = String(v); for (const c of this.children) c.parent = null; this.children = []; }
	addEventListener(n, f) { this.listeners[n] = f; }
	setAttribute(k, v) { this.attrs[k] = v; }
	adopt(c) { c.parent = this; this.children.push(c); return c; }
	appendChild(c) { return this.adopt(c); }
	append(...cs) { cs.forEach((c) => this.adopt(c)); }
	add(o) { this.options.push(o); }
	focus() {}
	click() { this.clicks = (this.clicks || 0) + 1; }
	remove(i) {
		if (typeof i === 'number') {
			this.options.splice(i, 1);
			return;
		}
		if (this.parent) {
			this.parent.children = this.parent.children.filter((c) => c !== this);
			this.parent = null;
		}
	}
	focus() { calls.push('focus:' + this.id); }
	querySelector(sel) { return descendants(this).find((c) => matches(c, sel)) || null; }
	querySelectorAll(sel) { return descendants(this).filter((c) => matches(c, sel)); }
}
// Selector support: only the forms shell.js uses ([data-bitmap], .class).
const matches = (node, sel) => {
	if (sel === '[data-bitmap]')
		return node.dataset.bitmap !== undefined;
	if (sel.startsWith('.'))
		return node.classes.has(sel.slice(1));
	return false;
};
const descendants = (node, out = []) => {
	for (const c of node.children) {
		out.push(c);
		descendants(c, out);
	}
	return out;
};
const elements = {};
function el(id) { return elements[id] || (elements[id] = new El(id)); }
el('cg-lobby').checked = true; // index.html checks "Wait in lobby until I click Start" by default
const mkTab = (cls, key, val) => { const t = new El(cls + val); t.dataset[key] = val; return t; };
const lists = {
	'.game-tab': ['d1', 'd2'].map((g) => mkTab('game-tab-', 'game', g)),
	'.mode-tab': ['singleplayer', 'multiplayer'].map((m) => mkTab('mode-tab-', 'mode', m)),
	'.set-tab': ['graphics', 'audio', 'controls', 'network'].map((t) => mkTab('set-tab-', 'tab', t)),
	'.modal-close': ['settings-modal'].map((m) => mkTab('close-', 'close', m)),
};
const allRoots = () => [...Object.values(elements), ...Object.values(lists).flat()];
const queryAll = (roots, sel) => {
	const found = new Set();
	for (const r of roots) {
		if (matches(r, sel))
			found.add(r);
		for (const d of descendants(r))
			if (matches(d, sel))
				found.add(d);
	}
	return [...found];
};
const calls = [];
const mk = (g, names) => names.map((n) => ({name: n, url: '/shareware/' + g + '/' + n, sha256: 'a'.repeat(64), size: 1}));
const SW = {shareware: {d1: mk('d1', ['descent.hog', 'descent.pig']), d2: mk('d2', ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])}, game_base: '/game'};
const storeMap = new Map();
const docListeners = {};
const doc = {
	title: '', getElementById: el, createElement: (t) => Object.assign(new El('new-' + Math.random()), {tag: t}),
	querySelectorAll: (sel) => (lists[sel] ? lists[sel] : queryAll(allRoots(), sel)), addEventListener: (n, f) => { docListeners[n] = f; },
	body: Object.assign(el('body'), {classList: {add: (c) => calls.push('body+' + c), remove() {}, toggle() {}}}),
};
const sandbox = {
	document: doc, console, setTimeout, clearInterval, setInterval: () => 1, performance: {now: () => 0},
	URLSearchParams, location: {search: '?game=d2', pathname: '/play/', hash: '', protocol: 'https:', host: 'play.test',
		reload: () => calls.push('reload'), assign: (u) => calls.push('assign:' + u)},
	localStorage: {getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v))},
	crypto: require('crypto').webcrypto, indexedDB: undefined,
	fetch: async (u) => {
		if (u.startsWith('/shareware/'))
			return {ok: true, arrayBuffer: async () => new ArrayBuffer(8)};
		return {ok: true, json: async () => (u === '/api/web-config' ? SW : {servers: [
			{id: 's', name: 'X', game: 'd2x', mode: 'Anarchy', online: true, ws_url: '/ws/game/s', players: 1, max_players: 8, player_list: []},
			{id: 't', name: 'Y', game: 'd1x', mode: 'Team', online: true, ws_url: '/ws/game/t', players: 2, max_players: 8, player_list: []}]})};
	},
	Option: function (a, b) { return {text: a, value: b}; },
};
sandbox.window = sandbox;
sandbox.window.fetch = sandbox.fetch;
const winListeners = {};
sandbox.addEventListener = (n, f) => { winListeners[n] = f; };
vm.createContext(sandbox);
const SHELL_FILES = ['missions.js', 'zip.js', 'shareware.js', 'vote.js', 'browser.js', 'settings.js'];
for (const f of SHELL_FILES)
	vm.runInContext(read(f), sandbox, {filename: f});
// What /data holds for the Game Data checks: a Map of lower-case names to byte lengths.  Shareware by default.
const MIB = 1048576;
const SHAREWARE_D1 = [['descent.hog', 2339773], ['descent.pig', 5092871]];
const SHAREWARE_D2 = [['d2demo.hog', 2292566], ['d2demo.ham', 1961015], ['d2demo.pig', 2800295]];
const RETAIL_D1 = [['descent.hog', 9 * MIB], ['descent.pig', 4 * MIB]];
const RETAIL_D2 = ['descent2.hog', 'descent2.ham', 'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig', 'descent2.s22']
	.map((n) => [n, 4096]);
const cacheState = {files: SHAREWARE_D1.concat(SHAREWARE_D2)};
sandbox.DxxShareware.cachedFiles = async (idb, game) => new Map(cacheState.files.map(([n, size]) =>
	[n, {size, problem: sandbox.DxxShareware.fileProblem(game, n, size, fileBytes(n, size))}]));
// Mark the static bitmap controls the way index.html does.
const controlEl = (c) => {
	const game = /data-game="(\w+)"/.exec(c.attr), tab = /data-tab="(\w+)"/.exec(c.attr), id = /id="([^"]+)"/.exec(c.attr);
	if (game) return lists['.game-tab'].find((t) => t.dataset.game === game[1]);

	if (tab) return lists['.set-tab'].find((t) => t.dataset.tab === tab[1]);
	return el(id[1]);
};
for (const c of BITMAP_CONTROLS) {
	const e = controlEl(c);
	e.dataset.bitmap = c.scale;
	e.textContent = c.label.replace('&amp;', '&');
}
const bitmapLabel = (c) => c.label.replace('&amp;', '&');
const settle = () => new Promise((r) => setTimeout(r, 5));
// Labels are plain text styled by CSS in the DescMenu face: no canvas, no hidden text.
const assertLabel = (e, text, scale, why) => {
	assert.strictEqual(e.textContent, text, why + ': label text');
	assert.strictEqual(e.dataset.bitmap, scale, why + ': size scale');
	assert.strictEqual(e.querySelectorAll('canvas').length, 0, why + ': no canvas children');
	assert.ok(!e.classes.has('bitmap'), why + ': no bitmap painting class');
};

const keyButton = (action) => {
	const b = el('key-body').children.map((tr) => tr.children[1].children[0]).find((x) => x.dataset.action === action);
	assert.ok(b, 'key button for ' + action);
	return b;
};
const press = (code) => {
	const ev = {code, key: code, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}};
	docListeners.keydown(ev);
	return ev;
};
const saved = () => JSON.parse(storeMap.get('dxx.settings'));
// Join button of the row for a server name in the server table.
const joinOf = (name) => {
	const row = el('server-body').children.find((tr) => tr.children.length === 6 && tr.children[0].text === name);
	assert.ok(row, 'server row ' + name);
	return row.children[5].children[0];
};

// Loads the shell in the order index.html does; the boot script runs last.
vm.runInContext(read('shell.js'), sandbox, {filename: 'shell.js'});

setImmediate(async () => {
	await new Promise((r) => setTimeout(r, 50));
	assert.strictEqual(doc.title, 'DXX-Rebirth-Web');
	assert.strictEqual(el('sp-icon').src, '/assets/d2-earthshaker.gif', 'Singleplayer heading is the D2 GIF');
	assert.strictEqual(el('sp-title').src, '/assets/d2-splash.png', 'heading is the D2 splash');
	assert.strictEqual(el('sp-title').alt, 'Singleplayer Descent 2', 'splash alt text names the game');
	assert.strictEqual(el('favicon-png').href, '/assets/d2x-rebirth.png');
	assert.strictEqual(el('favicon-ico').href, '/assets/d2x-rebirth.ico');
	assert.strictEqual(lists['.game-tab'][1].attrs['aria-selected'], 'true');

	// Descent menu labels stay plain text (styled by CSS in DescMenu).
	for (const c of BITMAP_CONTROLS) {
		assertLabel(controlEl(c), bitmapLabel(c), c.scale, c.label);
	}
	assertLabel(joinOf('X'), 'Join', '2', 'dynamic Join row for D2');

	sandbox.DxxShell.setGame('d1');
	await settle();
	assert.strictEqual(doc.title, 'DXX-Rebirth-Web');
	assert.strictEqual(el('sp-icon').src, '/assets/d1-mega-missile.gif', 'Singleplayer heading follows the game');
	assert.strictEqual(el('sp-title').src, '/assets/d1-splash.png', 'heading splash follows the game');
	assert.strictEqual(el('sp-title').alt, 'Singleplayer Descent 1', 'splash alt text follows the game');
	assert.strictEqual(el('favicon-png').href, '/assets/d1x-rebirth.png');
	assert.strictEqual(el('favicon-ico').href, '/assets/d1x-rebirth.ico');
	assert.strictEqual(lists['.game-tab'][0].attrs['aria-selected'], 'true', 'D1 tab selected');
	assert.strictEqual(lists['.game-tab'][1].attrs['aria-selected'], 'false');

	// Mode tabs: Multiplayer (server browser) is the default; Singleplayer swaps in the launcher.
	const [spTab, mpTab] = lists['.mode-tab'];
	assert.strictEqual(spTab.attrs['aria-selected'], 'false');
	assert.strictEqual(mpTab.attrs['aria-selected'], 'true', 'Multiplayer tab starts selected');
	assert.ok(!calls.includes('body+sp-page'), 'server browser is the default view');
	spTab.listeners.click();
	assert.ok(calls.includes('body+sp-page'), 'Singleplayer tab shows the launcher');
	assert.strictEqual(spTab.attrs['aria-selected'], 'true');
	assert.strictEqual(mpTab.attrs['aria-selected'], 'false');
	mpTab.listeners.click();
	assert.strictEqual(mpTab.attrs['aria-selected'], 'true', 'Multiplayer tab returns to the server browser');
	assert.strictEqual(spTab.attrs['aria-selected'], 'false');
	el('btn-settings').listeners.click();
	assert.strictEqual(el('settings-modal').hidden, false);
	press('Escape');
	assert.strictEqual(el('settings-modal').hidden, true, 'Esc closes the modal');
	el('btn-settings').listeners.click();
	lists['.modal-close'][0].listeners.click();
	assert.strictEqual(el('settings-modal').hidden, true, 'close button closes the modal');
	// Backdrop clicks close Settings, but never the Create Game window (only its X does).
	el('btn-settings').listeners.click();
	el('settings-modal').listeners.click({target: el('settings-modal')});
	assert.strictEqual(el('settings-modal').hidden, true, 'a backdrop click closes Settings');
	assert.strictEqual(el('create-modal').listeners.click, undefined, 'the Create Game backdrop has no close handler');
	assert.strictEqual(el('password-modal').listeners.click, undefined, 'the password backdrop has no close handler');

	// Form is populated from defaults, with the documented dropdown contents.
	assert.deepStrictEqual(el('set-res').options.map((o) => o.text), ['Auto (Fill Window)', 'Auto (Original 4:3)', '1280x720', '1024x768', '800x600', '640x480']);
	assert.deepStrictEqual(el('set-texfilt').options.map((o) => o.text), ['Classic', 'Anisotropic', 'Linear']);
	assert.deepStrictEqual(el('s-smooth').options.map((o) => o.text), ['Off', 'Low 30ms', 'Default 60ms', 'High 120ms']);
	assert.strictEqual(el('set-launch').value, 'fullscreen', 'launch mode defaults to Fullscreen');
	assert.strictEqual(el('join-fullscreen').checked, true, 'Join Fullscreen defaults on');
	assert.strictEqual(el('s-smooth').value, '60');
	assert.strictEqual(el('tab-graphics').classes.has('active'), true);
	lists['.set-tab'][2].listeners.click();
	assert.strictEqual(el('tab-controls').classes.has('active'), true);
	assert.strictEqual(el('tab-graphics').classes.has('active'), false);

	// Settings persist in localStorage.
	el('set-res').value = '1024x768';
	el('set-res').listeners.input();
	el('set-sfx').value = '5';
	el('set-sfx').listeners.input();
	el('set-inverty').checked = true;
	el('set-inverty').listeners.input();
	el('set-mousex').value = '11';
	el('set-mousex').listeners.input();
	el('s-smooth').value = '120';
	el('s-smooth').listeners.input();
	assert.strictEqual(saved().graphics.resMode, '1024x768');
	assert.strictEqual(saved().audio.sfxVolume, 5);
	assert.strictEqual(saved().controls.invertY, true);
	assert.strictEqual(saved().controls.mouseX, 11);
	assert.strictEqual(storeMap.get('dxx.smooth'), '120');
	assert.strictEqual(el('out-sfx').text, '5');

	// Callsign stays in sync between the header and the Network tab.
	el('s-callsign').value = 'Ace';
	el('s-callsign').listeners.input();
	assert.strictEqual(storeMap.get('dxx.callsign'), 'Ace');
	assert.strictEqual(el('set-callsign').value, 'Ace');
	el('set-callsign').value = 'Bob';
	el('set-callsign').listeners.input();
	assert.strictEqual(el('s-callsign').value, 'Bob');
	assert.strictEqual(el('s-callsign-msg').text, '', 'a valid callsign shows no message');
	el('set-callsign').value = '';
	el('set-callsign').listeners.input();
	assert.strictEqual(el('set-callsign-msg').text, 'Enter a callsign of 2 to 20 characters.', 'cleared callsign is flagged inline');
	assert.strictEqual(el('s-callsign-msg').text, el('set-callsign-msg').text, 'both fields show the same message');
	el('set-callsign').value = 'Bob';
	el('set-callsign').listeners.input();

	// Callsign rule: 2 to 20 characters once trimmed; 0 and 1 are rejected.
	const check = sandbox.DxxShell.checkCallsign;
	assert.strictEqual(check('').ok, false, 'empty is rejected');
	assert.strictEqual(check('   ').ok, false, 'blank is rejected');
	assert.strictEqual(check('A').ok, false, 'one character is rejected');
	assert.ok(/you have 1/.test(check('A').message), 'one character message');
	assert.strictEqual(check('AB').ok, true, 'two characters are accepted');
	assert.strictEqual(check(' AB ').ok, true, 'trimmed before counting');
	assert.strictEqual(check('a'.repeat(20)).ok, true, 'twenty characters are accepted');
	assert.strictEqual(check('a'.repeat(21)).ok, false, 'twenty-one characters are rejected');
	assert.ok(/you have 21/.test(check('a'.repeat(21)).message));
	assert.strictEqual(check(' A').ok, false, 'one character after trimming is rejected');

	// Click-to-rebind: D1 has no Afterburner row; reserved keys are refused.
	assert.ok(!el('key-body').children.some((tr) => tr.children[1].children[0].dataset.action === 'afterburner'));
	assert.strictEqual(keyButton('flare').text, 'F');
	el('settings-modal').hidden = false;
	keyButton('flare').listeners.click();
	assert.strictEqual(keyButton('flare').text, 'Press a key...');
	const rejected = press('Backquote');
	assert.strictEqual(rejected.prevented, true);
	assert.strictEqual(saved().controls.keys.flare, 'KeyF', 'backtick is reserved');
	assert.ok(/reserved/.test(el('key-hint').text));
	press('F12');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF', 'F12 is reserved');
	press('KeyG');
	assert.strictEqual(saved().controls.keys.flare, 'KeyG');
	assert.strictEqual(keyButton('flare').text, 'G');
	assert.strictEqual(el('settings-modal').hidden, false, 'rebind does not close the modal');
	keyButton('automap').listeners.click();
	press('Escape');
	assert.strictEqual(saved().controls.keys.automap, 'Tab', 'Esc cancels a rebind');
	assert.strictEqual(el('settings-modal').hidden, false, 'Esc while rebinding only cancels the rebind');
	keyButton('reverse').listeners.click();
	press('KeyW');
	assert.strictEqual(saved().controls.keys.reverse, 'KeyW');
	assert.strictEqual(saved().controls.keys.forward, null, 'key moved off Forward');
	assert.strictEqual(keyButton('forward').text, 'Unbound');

	// Reset to Defaults restores the PLAYER profile bindings.
	el('keys-reset').listeners.click();
	assert.strictEqual(saved().controls.keys.forward, 'KeyW');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF');
	assert.strictEqual(keyButton('forward').text, 'W');
	assert.strictEqual(saved().graphics.resMode, '1024x768', 'reset only touches key bindings');

	// Launch mode preference drives Join; D2 shows Afterburner.
	sandbox.DxxShell.setGame('d2');
	await settle();
	assert.strictEqual(keyButton('afterburner').text, 'ShiftLeft');
	el('set-launch').value = 'windowed';
	el('set-launch').listeners.input();
	assert.strictEqual(storeMap.get('dxx.joinFullscreen'), '0');
	assert.strictEqual(el('join-fullscreen').checked, false);
	// Back to the default (fullscreen): Join requests fullscreen + keyboard lock inside the click.
	el('set-launch').value = 'fullscreen';
	el('set-launch').listeners.input();
	assert.strictEqual(storeMap.get('dxx.joinFullscreen'), '1');
	assert.strictEqual(el('join-fullscreen').checked, true);
	let fullscreenRequests = 0, keyboardLocks = 0;
	el('viewport').requestFullscreen = () => { fullscreenRequests++; return Promise.resolve(); };
	sandbox.navigator = {keyboard: {lock: () => { keyboardLocks++; return Promise.resolve(); }}};
	const scripts = [];
	doc.body.appendChild = (s) => scripts.push(s);
	sandbox.Module = undefined;

	// Join and boot need retail data cached (a demo-only cache opens Game Data instead, see below).
	cacheState.files = RETAIL_D2;
	await sandbox.DxxShell.refreshData();
	// Join is gated on the callsign: a stored 1-character name is refused before
	// fullscreen is requested, and the message lands inline.
	storeMap.set('dxx.callsign', 'A');
	calls.length = 0;
	sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
	assert.strictEqual(scripts.length, 0, 'a 1-character callsign does not join');
	assert.strictEqual(fullscreenRequests, 0, 'no fullscreen request for a refused join');
	assert.strictEqual(keyboardLocks, 0);
	assert.ok(/you have 1/.test(el('s-callsign-msg').text), 'inline message: ' + el('s-callsign-msg').text);
	assert.strictEqual(el('callsign-modal').hidden, false, 'the Enter a Callsign! modal opens');
	// A visitor with nothing stored is prompted too.
	storeMap.delete('dxx.callsign');
	el('callsign-modal').hidden = true;
	sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
	assert.strictEqual(el('callsign-modal').hidden, false, 'no callsign at all prompts for one');
	assert.strictEqual(scripts.length, 0, 'nothing boots without a callsign');
	// With a callsign the join goes ahead.  This is the one join that boots the engine in this sandbox.
	storeMap.set('dxx.callsign', 'Ace');
	sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
	assert.strictEqual(fullscreenRequests, 1, 'Join requests fullscreen inside the click');
	assert.strictEqual(keyboardLocks, 1, 'Join requests keyboard lock inside the click');
	assert.strictEqual(sandbox.Module.dxxWebSettings.kb46, 0x2A, 'D2 payload carries Afterburner');
	assert.strictEqual(sandbox.Module.dxxWebSettings.resMode, 2);
	assert.strictEqual(sandbox.Module.dxxWebSettings.resX, 1024);
	assert.strictEqual(sandbox.Module.dxxWebSettings.sfxVolume, 5);
	assert.strictEqual(sandbox.Module.dxxWebSettings.invertY, 1);
	assert.strictEqual(sandbox.Module.dxxWebSettings.kb30, 0x11, 'Forward W -> KEY_W');
	assert.strictEqual(el('settings-modal').hidden, true, 'modals close on boot');
	assert.strictEqual(scripts.length, 1);
	assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
	const M = sandbox.Module;
	assert.strictEqual(JSON.stringify(M.arguments.slice(0, 2)), '["-hogdir","/data"]');
	assert.ok(M.arguments.includes('-net-smooth-ms'));
	assert.strictEqual(M.arguments[M.arguments.indexOf('-net-smooth-ms') + 1], '120');
	for (const a of ['-notitles', '-nomovies', '-pilot'])
		assert.ok(M.arguments.includes(a), 'join passes ' + a);
	assert.strictEqual(M.arguments[M.arguments.indexOf('-pilot') + 1], 'ace', 'the callsign names the pilot');
	let joined = null, joinedAs = null;
	M.dxxWebConnectServer = (u, c) => { joined = u; joinedAs = c; return true; };
	M.postRun[0]();
	assert.strictEqual(joined, 'wss://play.test/ws/game/s');
	assert.strictEqual(joinedAs, 'ace');
	assert.strictEqual(typeof M.dxxDownloadMission, 'function');
	assert.strictEqual(typeof M.dxxPollMission, 'function');
	assert.strictEqual(typeof M.dxxOnVoteState, 'function');
	const transportHUD = el('transport-hud');
	M.dxxOnTransport({transport: 'WebRTC', rtt: 31.6, jitter: 3.4});
	assert.strictEqual(transportHUD.hidden, false);
	assert.strictEqual(transportHUD.textContent, 'WebRTC · RTT 32 ms · Jitter 3 ms');
	M.dxxOnTransport({transport: 'WSS', rtt: null, jitter: null});
	assert.strictEqual(transportHUD.textContent, 'WSS · RTT — · Jitter —');
	M.dxxOnTransport(null);
	assert.strictEqual(transportHUD.hidden, true);
	// Engine exit reloads back to the server browser; abort must not.
	M.dxxGameplayActive = true;
	let flushes = 0;
	M.dxxFlushFS = (cb) => { flushes++; calls.push('flush'); cb(); };
	calls.length = 0;
	M.onAbort('boom');
	assert.ok(!calls.includes('reload') && !calls.some((c) => c.startsWith('assign:')), 'onAbort does not reload');
	assert.strictEqual(flushes, 0);
	M.onExit(0);
	assert.strictEqual(M.dxxAllowUnload, true, 'onExit allows unload');
	assert.strictEqual(M.dxxGameplayActive, false);
	assert.strictEqual(flushes, 1, 'onExit flushes IDBFS');
	assert.ok(calls.indexOf('flush') < calls.indexOf('reload'), 'reload happens after the flush');
	sandbox.location.search = '?game=d2&autostart=1';
	calls.length = 0;
	M.onExit(0);
	assert.ok(calls.includes('assign:/play/?game=d2'), 'autostart is stripped on reload: ' + calls);
	assert.ok(!calls.includes('reload'));
	sandbox.location.search = '?autostart';
	calls.length = 0;
	sandbox.window.dxxReload();
	assert.ok(calls.includes('assign:/play/'), 'dxxReload strips a lone autostart');
	sandbox.location.search = '?game=d2';

	// Top-bar tab filters the server table; no Game column.
	sandbox.DxxShell.setGame('d1');
	assert.strictEqual(el('server-body').children.length, 1, 'D1 tab shows only D1 servers');
	assert.strictEqual(el('server-body').children[0].children.length, 6, 'server row has 6 cells');
	assert.strictEqual(el('server-body').children[0].children[0].text, 'Y');
	assert.ok(/^1 of 1 servers shown/.test(el('server-status').text), el('server-status').text);
	assert.deepStrictEqual(el('f-mode').options.slice(1).map((o) => o.value), ['Team']);
	assertLabel(joinOf('Y'), 'Join', '2', 'Join row after the tab switch');
	sandbox.DxxShell.setGame('d2');
	assert.strictEqual(el('server-body').children[0].children[0].text, 'X', 'D2 tab shows only D2 servers');
	assert.deepStrictEqual(el('f-mode').options.slice(1).map((o) => o.value), ['Anarchy']);

	// Callsigns are normalized the way the engine names the .plr file; up to 20 characters.
	sandbox.localStorage.getItem = (k) => (k === 'dxx.callsign' ? 'Ace Pilot!' : null);
	assert.strictEqual(sandbox.DxxShell.pilotName(), 'ace_pilot_');
	sandbox.localStorage.getItem = (k) => (k === 'dxx.callsign' ? 'abcdefghijklmnopqrstuvwxyz' : null);
	assert.strictEqual(sandbox.DxxShell.pilotName(), 'abcdefghijklmnopqrst', 'pilot names keep 20 characters');
	// ---- Game Data: retail only.  Demo files read Retail Data Needed and open the modal; the badge follows retail ----
	const badge = () => {
		const t = el('data-status').text;
		return {text: t === '' ? 'Ready' : /^Retail Data Needed/.test(t) ? 'Retail Data Needed' : 'No Game Data'};
	};
	const setCache = async (files) => { cacheState.files = files; await sandbox.DxxShell.refreshData(); };
	// Switching to D2 with only the demo cached opens Game Data on its own, with the reason.
	cacheState.files = SHAREWARE_D1.concat(SHAREWARE_D2);
	sandbox.DxxShell.setGame('d2');
	await settle();
	assert.strictEqual(badge().text, 'Retail Data Needed', 'the cached demo is not playable');
	assert.strictEqual(el('data-modal').hidden, false, 'stale demo files open Game Data');
	assert.ok(el('data-intro').text.startsWith('Retail Data Needed'), el('data-intro').text);
	assert.strictEqual(el('data-clear-open').hidden, false, 'Clear Game Data is offered for the demo files');
	sandbox.DxxShell.closeModals();
	await setCache(RETAIL_D2);
	assert.strictEqual(badge().text, 'Ready', 'retail files show as Retail');
	assert.strictEqual(el('data-status').text, '', 'no status line once retail data is cached');
	assert.strictEqual(el('data-modal').hidden, true, 'retail data does not open Game Data');
	assert.strictEqual(el('data-missing').hidden, true, 'no missing-data line while data is loaded');
	sandbox.DxxShell.openDataModal('');
	assert.strictEqual(el('data-intro').text, 'Retail Descent 2 files are installed.');
	assert.ok(el('data-intro').classes.has('data-installed'), 'the installed line is green');
	assert.strictEqual(el('data-replace').hidden, false, 'a separate paragraph says another .zip replaces them');
	sandbox.DxxShell.closeModals();
	await setCache([]);
	assert.strictEqual(badge().text, 'No Game Data');
	assert.ok(/Open Game Data to load retail data/.test(el('data-status').text), 'the status line asks for game data');
	sandbox.DxxShell.openDataModal('');
	assert.strictEqual(el('data-missing').hidden, false, 'red Game data not loaded. line shows with no data');
	sandbox.DxxShell.closeModals();

	el('data-open').listeners.click();
	assert.strictEqual(el('data-modal').hidden, false, 'Game Data opens the modal');
	assert.strictEqual(el('data-game-name').text, 'Descent 2');
	assert.ok(el('data-required').text.includes('descent2.s22 or descent2.s11'), 'the required list names the sound-file alternatives');
	assert.strictEqual(el('data-clear-open').hidden, true, 'nothing to clear in an empty cache');
	// Esc is ignored once the engine has booted (an earlier test does that), so close through the shell.
	sandbox.DxxShell.closeModals();
	assert.strictEqual(el('data-modal').hidden, true, 'closing hides Game Data');

	// Retail data from a pasted URL and from a dropped .zip.  Installing D2 retail clears the demo files.
	const toAB = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
	const retailEntries = (names) => names.map((n, i) => ({name: 'Descent2 Retail/' + (i % 2 ? 'Data/' : '') + n.toUpperCase(), data: fileBytes(n, 64)}));
	const D2_RETAIL_ZIP = buildZip(retailEntries(RETAIL_D2.map(([n]) => n)).concat([
		{name: 'Descent2 Retail/readme.txt', data: 'hello'}, {name: 'Descent2 Retail/d2demo.hog', data: 'demo'}]));
	const idb = {puts: [], deletes: []};
	const fakeIdb = {open: () => {
		const req = {};
		setImmediate(() => {
			req.result = {objectStoreNames: {contains: () => true}, close() {}, transaction() {
				const tx = {objectStore: () => ({
					put: (v, k) => idb.puts.push(k), delete: (k) => idb.deletes.push(k),
					getAllKeys: () => { const r = {}; setImmediate(() => { r.result = ['/data/d2demo.hog', '/data/d2demo.ham', '/data/d2demo.pig', '/data/descent.hog']; if (r.onsuccess) r.onsuccess(); }); return r; },
					indexNames: {contains: () => true}, createIndex() {},
				})};
				setImmediate(() => setImmediate(() => tx.oncomplete && tx.oncomplete()));
				return tx;
			}};
			req.onsuccess();
		});
		return req;
	}};
	const origFetch = sandbox.fetch;
	sandbox.fetch = async (u) => (u === 'https://cdn.test/d2-retail.zip'
		? {ok: true, headers: {get: () => null}, arrayBuffer: async () => toAB(D2_RETAIL_ZIP)} : origFetch(u));
	sandbox.indexedDB = fakeIdb;
	el('data-open').listeners.click();
	el('data-url').value = 'ftp://cdn.test/d2-retail.zip';
	await sandbox.DxxShell.loadZipUrl();
	assert.ok(el('data-detail').text.includes('http:// or https://'), 'only http(s) links are fetched: ' + el('data-detail').text);
	assert.strictEqual(idb.puts.length, 0, 'nothing written for a refused link');

	el('data-url').value = 'https://cdn.test/d2-retail.zip';
	await sandbox.DxxShell.loadZipUrl();
	assert.strictEqual(el('data-detail').text, 'Descent 2 retail data installed (9 files).', el('data-detail').text);
	assert.strictEqual(el('data-detail').className, 'field-msg ok', 'success is shown in the modal');
	assert.deepStrictEqual(idb.deletes, ['/data/d2demo.hog', '/data/d2demo.ham', '/data/d2demo.pig'], 'stale shareware demo files are removed');
	assert.ok(idb.puts.includes('/data/descent2.hog') && idb.puts.includes('/data/descent2.s22'), 'retail files written as /data/<lowercase name>');
	assert.ok(idb.puts.every((p) => p === p.toLowerCase() && p.startsWith('/data/')), 'every written path is lower-case under /data');
	assert.ok(!idb.puts.some((p) => /readme|d2demo/.test(p)), 'other files in the zip are not written');
	assert.strictEqual(el('data-bar').hidden, true, 'the progress bar is hidden when done');
	assert.strictEqual(el('data-url').disabled, false, 'the URL field is usable again');
	assert.strictEqual(el('data-url').value, '', 'a successful load clears the URL field');

	// An incomplete .zip (dropped) names every missing file and writes nothing.
	const partial = buildZip(retailEntries(['descent2.hog', 'descent2.ham']));
	const before = idb.puts.length;
	el('data-dropzone').listeners.drop({preventDefault() {}, dataTransfer: {files: [{name: 'd2.zip', arrayBuffer: async () => toAB(partial)}]}});
	await settle();
	await settle();
	assert.strictEqual(el('data-detail').text, 'This .zip is missing Descent 2 retail files: groupa.pig, water.pig, fire.pig, ice.pig, alien1.pig, alien2.pig, descent2.s22 or descent2.s11.', el('data-detail').text);
	assert.strictEqual(el('data-detail').className, 'field-msg err');
	assert.strictEqual(idb.puts.length, before, 'an incomplete zip writes nothing');
	assert.strictEqual(idb.deletes.length, 3, 'and removes nothing');

	// Browsing: the drop zone opens the file picker; a non-zip file is refused.
	el('data-dropzone').listeners.click();
	assert.strictEqual(el('data-file').clicks, 1, 'clicking the drop zone opens the file picker');
	await sandbox.DxxShell.loadZipFile({name: 'notes.txt', arrayBuffer: async () => toAB(partial)});
	assert.strictEqual(el('data-detail').text, 'Choose a .zip file of your Descent 2 game data.');
	sandbox.fetch = origFetch;
	sandbox.indexedDB = undefined;

	// Clear Game Data: the button asks with the browser's confirm; cancelling deletes nothing, accepting removes the
	// selected game's files only, and the status text refreshes to No Game Data.
	{
		cacheState.files = RETAIL_D2.concat(SHAREWARE_D1);
		const clearIdb = {open: () => {
			const req = {};
			setImmediate(() => {
				req.result = {objectStoreNames: {contains: () => true}, close() {}, transaction() {
					// The transaction completes after its one request, as in a browser: deletes run inside that request.
					const tx = {objectStore: () => ({
						getAllKeys() {
							const r = {};
							setImmediate(() => {
								r.result = cacheState.files.map(([n]) => '/data/' + n);
								if (r.onsuccess) r.onsuccess();
								setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); });
							});
							return r;
						},
						delete: (k) => { cacheState.files = cacheState.files.filter(([n]) => '/data/' + n !== k); },
					})};
					return tx;
				}};
				req.onsuccess();
			});
			return req;
		}};
		sandbox.indexedDB = clearIdb;
		sandbox.DxxShell.setGame('d2');
		await settle();
		assert.strictEqual(badge().text, 'Ready');
		sandbox.DxxShell.closeModals();
		el('data-open').listeners.click();
		let asked = '';
		sandbox.confirm = (msg) => { asked = msg; return false; };
		el('data-clear-open').listeners.click();
		assert.ok(asked.includes('Descent 2'), 'Clear Game Data asks with the browser confirm: ' + asked);
		await settle();
		assert.strictEqual(cacheState.files.length, RETAIL_D2.length + SHAREWARE_D1.length, 'nothing is deleted by cancelling');
		sandbox.confirm = () => true;
		el('data-clear-open').listeners.click();
		for (let i = 0; i < 10 && badge().text !== 'No Game Data'; i++)
			await settle();
		assert.strictEqual(cacheState.files.length, SHAREWARE_D1.length, 'only the Descent 2 files are removed');
		assert.strictEqual(badge().text, 'No Game Data', 'the status text refreshes to No Game Data');
		assert.strictEqual(el('data-detail').text, 'Descent 2 game data cleared from this browser (9 files removed).', el('data-detail').text);
		sandbox.indexedDB = undefined;
	}

	// Descent 1: the size of descent.hog tells retail (over 4 MB) from the 2.34 MB shareware demo.
	cacheState.files = [];
	sandbox.DxxShell.setGame('d1');
	await settle();
	assert.strictEqual(badge().text, 'No Game Data', 'nothing cached for D1 yet');
	await setCache(RETAIL_D1.concat(SHAREWARE_D2));
	assert.strictEqual(badge().text, 'Ready', 'a 9 MB descent.hog is retail');
	await setCache(SHAREWARE_D1.concat(SHAREWARE_D2));
	assert.strictEqual(badge().text, 'Retail Data Needed', 'a 2.3 MB descent.hog is the shareware demo, not playable');
	sandbox.DxxShell.setGame('d2');
	await settle();
	assert.strictEqual(badge().text, 'Retail Data Needed', 'the status text follows the selected game');
	cacheState.files = SHAREWARE_D1.concat(SHAREWARE_D2);

	// Partial or mixed demo data is stale too: it reads Retail Data Needed, opens Game Data and offers Clear Game Data.
	cacheState.files = [['d2demo.pig', 2800295]];
	sandbox.DxxShell.setGame('d2');
	await settle();
	assert.strictEqual(badge().text, 'Retail Data Needed', 'one demo file is stale');
	assert.strictEqual(el('data-modal').hidden, false, 'and opens Game Data');
	assert.strictEqual(el('data-clear-open').hidden, false, 'Clear Game Data is offered');
	sandbox.DxxShell.closeModals();
	await setCache([['descent.hog', 9 * MIB], ['descent.pig', 5092871]]);
	sandbox.DxxShell.setGame('d1');
	await settle();
	assert.strictEqual(badge().text, 'Retail Data Needed', 'a retail descent.hog beside the shareware descent.pig is not retail');
	await setCache([['descent.hog', 2339773]]);
	assert.strictEqual(badge().text, 'Retail Data Needed', 'a shareware-sized descent.hog alone is stale');
	sandbox.DxxShell.closeModals();
	await setCache([]);

	// The callsign checks above replaced localStorage.getItem; the shared store is read as in the browser again.
	sandbox.localStorage.getItem = (k) => (storeMap.has(k) ? storeMap.get(k) : null);
	// Two tabs share the cache.  Tab B clears it and moves the shared epoch on.  Tab A's badge is stale until it re-reads,
	// and Start re-reads first, so it opens Game Data rather than launching the engine on cleared data.
	sandbox.DxxShell.setGame('d2');
	await setCache(RETAIL_D2);
	assert.strictEqual(badge().text, 'Ready');
	sandbox.DxxShell.closeModals();
	cacheState.files = [];
	storeMap.set('dxx.dataEpoch', 'cleared-in-tab-b');
	assert.strictEqual(badge().text, 'Ready', 'tab A still shows its last read');
	sandbox.DxxShell.start(false, '');
	await settle();
	assert.strictEqual(el('data-modal').hidden, false, 'Start re-reads the shared cache and opens Game Data');
	assert.strictEqual(badge().text, 'No Game Data', 'and the badge follows the cleared cache');
	sandbox.DxxShell.closeModals();
	// Tab B installs retail again; its storage event reaches this tab, so the badge follows without a click.
	cacheState.files = RETAIL_D2;
	storeMap.set('dxx.dataEpoch', 'installed-in-tab-b');
	winListeners.storage({key: 'dxx.dataEpoch'});
	await settle();
	assert.strictEqual(badge().text, 'Ready', 'the storage event refreshes the badge');
	cacheState.files = [];
	storeMap.set('dxx.dataEpoch', 'cleared-again');
	winListeners.storage({key: 'dxx.dataEpoch'});
	await settle();
	assert.strictEqual(badge().text, 'No Game Data', 'and a clear in another tab does too');
	assert.strictEqual(el('data-modal').hidden, true, 'a storage event never opens Game Data by itself');
	cacheState.files = SHAREWARE_D1.concat(SHAREWARE_D2);

	await lobbyHelperChecks();
	await require('./play_join_test.js').run();
	console.log('play_shell_test.js ok');
	process.exit(0);
});
