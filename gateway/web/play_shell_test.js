// Loads the real shell.js against a stubbed DOM and checks the multiplayer-first
// layout, the separate Singleplayer launcher, the out-of-game Settings &
// Controls modal (persistence, click-to-rebind, reset, every D1/D2 control and
// weapon key), pilot data export/import, the wide single-row Settings tabs, the
// fixed-width five-column server table, one favicon for both games, one
// shared title, Descent bitmap labels, the Noto Sans UI face, the 2-20 character
// callsign rule, join wiring into dxx_web_connect_server and the
// Module.dxxWebSettings payload handed to the engine.  Nothing touches a real
// window, audio device, pointer lock or fullscreen.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {buildZip} = require('./zip_fixture.js');
const {fileBytes} = require('./game_data_fixture.js');
const DxxMapParser = require('./play/map_parser.js');
const DxxMapPreview = require('./play/map_preview.js');
const {makeReplay} = require('./replay_test.js');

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
assert.strictEqual((main.match(/<th\b/g) || []).length, 5, 'server table has 5 columns');
// Fixed column layout: the table declares one width per column and shows no RTT column.
assert.ok(/<colgroup>[\s\S]*class="col-name"[\s\S]*class="col-mode"[\s\S]*class="col-map"[\s\S]*class="col-players"[\s\S]*class="col-join"/.test(main), 'server table declares every column width');
assert.ok(!/rtt/i.test(main.slice(main.indexOf('<colgroup>'), main.indexOf('</thead>'))), 'the server table has no RTT column or header');
const tableRule = css.split('}').find((r) => r.split('{')[0].split('\n').pop().trim() === '#server-table');
assert.ok(tableRule && tableRule.split('{')[1].includes('table-layout: fixed'), 'server table uses a fixed layout');
assert.ok(!/col-rtt|\.rtt-/.test(css), 'no RTT styles remain');
assert.ok(/#server-table col\.col-name[^{]*\{[^}]*width:\s*32%/.test(css), 'the name column takes a percentage share');
assert.ok(/#server-table col\.col-join[^{]*\{[^}]*width:\s*14%/.test(css), 'the Join column has a fixed width');
assert.ok(/#lb-chat-form input:focus\s*\{[^}]*outline-offset:\s*-/.test(css), 'the lobby chat input focus highlight is drawn inside its box so .lb-chat overflow cannot clip it');
assert.ok(!/col-spec|>Spec</.test(main) && !/col-spec/.test(css), 'the server table has no spectator column');
assert.ok(/#server-table td\.col-join\s*\{[^}]*text-align:\s*left[^}]*overflow:\s*visible/.test(css) && /td\.col-join button\.join\s*\{[^}]*max-width:\s*4\.5rem/.test(css) && !/spectate/i.test(css), 'Join is the same fixed size at the left of its cell, and no spectate rule remains');
assert.ok(!/#server-table\s*\{[^}]*min-width/.test(css) && !/#servers\s*\{[^}]*overflow-x:\s*auto/.test(css) && /#server-table\s*\{[^}]*table-layout:\s*fixed/.test(css), 'the server table fits its container and never scrolls horizontally');
const footer = html.slice(at('id="footer-note"') + 'id="footer-note">'.length, at('</footer>'));
assert.strictEqual(footer.replace(/<[^>]+>/g, ''), 'This site is free software licensed under the GNU GPL v3, like DXX-Rebirth. Source code. dxx.revirtualis.com provided via the Revirtualis Network.');
for (const [label, url] of [
  ['GNU GPL v3', 'https://www.gnu.org/licenses/gpl-3.0.html'],
  ['Source code', 'https://github.com/benjamin-t-brown/dxx-rebweb'],
  ['Revirtualis Network', 'https://revirtualis.net'],
]) {
  assert.ok(footer.includes(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`), `footer links to ${label} in a new tab without opener or referrer`);
}
assert.ok(!/id="footer-note"[^>]*data-bitmap/.test(html) && /#footer-note\s*\{[^}]*color:\s*#888/.test(css), 'footer text matches the server-status label color');
assert.ok(!html.includes('singleplayer-modal'), 'Singleplayer is a page, not a modal');
const spPage = html.slice(at('id="singleplayer"'), at('id="footer-note"'));
assert.ok(/<h2><img id="sp-title" alt="Singleplayer Descent 1"><\/h2>\s*<img id="sp-icon"/.test(spPage) && spPage.includes('Start Fullscreen') && spPage.includes('Start Windowed'), 'Singleplayer page has the title and launcher buttons');
assert.ok(spPage.includes('backtick') && spPage.includes('F11') && spPage.includes('Ctrl+W') && spPage.includes('Alt+F1-F11') && spPage.includes('Esc'), 'Singleplayer page note');
assert.ok(/data-mode="singleplayer"[^>]*>Singleplayer</.test(topbar) && /data-mode="multiplayer"[^>]*>Multiplayer</.test(topbar), 'Singleplayer / Multiplayer tabs in the top bar');
assert.ok(topbar.indexOf('id="game-tabs"') < topbar.indexOf('id="mode-tabs"') && !topbar.slice(0, topbar.indexOf('</header>')).includes('id="callsign-field"'), 'game tabs left, mode tabs right, callsign no longer in the top bar');
assert.ok(/data-mode="multiplayer"[^>]*>Multiplayer<\/button>\s*<\/div>\s*<span class="topbar-sep"[^>]*><\/span>\s*(?:<!--[\s\S]*?-->\s*)?<button type="button" id="btn-replays"[^>]*\bhidden\b[^>]*>Replays<\/button>\s*<button type="button" id="btn-about"[^>]*>About<\/button>/.test(topbar), 'Replays (hidden for now) and About follow the mode tabs, split by a vertical rule');
assert.ok(html.indexOf('id="create-section"') < html.indexOf('id="callsign-row"') && html.indexOf('id="callsign-row"') < html.indexOf('<h2>Server Browser</h2>') && html.indexOf('id="callsign-field"') > html.indexOf('id="callsign-row"'), 'Callsign has its own row below the settings row and above the Server Browser');
assert.ok(/#callsign-row\s*\{[^}]*border-bottom:\s*1px solid #555/.test(css), 'the callsign row has the same divider as the settings row');
// Create Game: a full-width Server Name header, settings down the left column, Mission Select down the right and the
// error line plus Create button in a footer that never scrolls away.
const cgHtml = html.slice(at('id="create-form"'), at('id="lobby-modal"'));
const cgLeft = cgHtml.slice(cgHtml.indexOf('id="cg-col-left"'), cgHtml.indexOf('id="cg-col-right"'));
const cgRight = cgHtml.slice(cgHtml.indexOf('id="cg-col-right"'), cgHtml.indexOf('class="cg-footer"'));
const idsInOrder = (chunk, ids) => ids.map((id) => chunk.indexOf('id="' + id + '"'));
const ascending = (list) => list.every((v, i) => v >= 0 && (i === 0 || v > list[i - 1]));
assert.ok(cgHtml.indexOf('class="cg-header"') < cgHtml.indexOf('id="cg-name"') && cgHtml.indexOf('id="cg-name"') < cgHtml.indexOf('class="cg-columns"'),
	'Create Game: the server name sits in a full-width header above the columns');
assert.ok(ascending(idsInOrder(cgLeft, ['cg-mode', 'cg-players', 'cg-kills', 'cg-time', 'cg-password', 'cg-lobby', 'cg-teamdamage', 'cg-reactorinvul', 'cg-joinprogress', 'cg-unlisted', 'cg-login-row'])),
	'the left column holds Mode, Max Players, Kill Goal, Time Limit, password, the three checkboxes and the conditional login row in order');
assert.ok(ascending(idsInOrder(cgRight, ['cg-pack', 'cg-mission-search', 'cg-mission', 'cg-level-row', 'cg-map-preview'])),
	'the right column holds the pack/search filter, Map / Mission, Starting Level and the preview in order');
assert.ok(cgHtml.indexOf('class="cg-footer"') < cgHtml.indexOf('id="cg-error"') && cgHtml.indexOf('id="cg-error"') < cgHtml.indexOf('id="cg-submit"'),
	'the footer carries the error line and the Create button');
assert.ok(/#create-modal \.cg-box\s*\{[^}]*height:\s*92vh[^}]*overflow:\s*hidden/.test(css) && /\.cg-columns\s*\{[^}]*grid-template-columns:\s*1fr 2fr/.test(css)
	&& /\.cg-col\s*\{[^}]*overflow-y:\s*auto/.test(css), 'Create Game is nearly full screen with independently scrolling 1/3 and 2/3 columns');
assert.ok(/@media \(max-width: 800px\)\s*\{[\s\S]*?\.cg-form, \.cg-columns\s*\{[^}]*display:\s*block/.test(css)
	&& /@media \(max-width: 800px\)\s*\{[\s\S]*?#create-modal \.cg-box\s*\{[^}]*overflow:\s*auto/.test(css),
	'the columns stack and the modal may scroll below 800px');
assert.ok(/#cg-map-preview\s*\{[^}]*flex:\s*1 1 auto/.test(css) && /#cg-map-preview \.map-preview-canvas\s*\{[^}]*flex:\s*1 1 0/
	.test(css), 'the map preview grows to fill the right column');
assert.ok(/\.cg-box\s*\{\s*width:\s*min\(560px, 100%\)/.test(css), 'the Change Map window keeps the compact box width');
assert.ok(/\.mission-filter\s*\{[^}]*display:\s*flex/.test(css), 'Mission Pack and Search Maps share one filter row');
assert.ok(/\.about-box\s*\{[^}]*width:\s*min\(520px/.test(css) && /class="about-icon" src="\/assets\/dxx-web\.png"/.test(html), 'About is 520px wide and headed by the app icon');
assert.ok(html.indexOf('id="title-bar"') < html.indexOf('id="topbar"') && html.includes('DXX-RebWeb - Browser-based classic Descent!') && /id="title-bar">\s*<img class="title-icon" src="\/assets\/dxx-web\.png"/.test(html), 'a title bar with the icon and tagline sits above the top bar');
assert.ok(/#title-bar\s*\{[^}]*justify-content:\s*center/.test(css), 'the title bar content is centered');
assert.ok(!/sp-page #title-bar/.test(css), 'the title bar shows on both the Multiplayer and Singleplayer pages');
const ivHtml = html.slice(at('id="invite-modal"'), at('id="callsign-modal"'));
for (const id of ['iv-callsign', 'iv-callsign-msg', 'iv-data-status', 'iv-data-dropzone', 'iv-data-file', 'iv-data-url', 'iv-data-url-load', 'iv-data-bar', 'iv-data-detail', 'iv-join', 'iv-cancel'])
	assert.ok(ivHtml.includes('id="' + id + '"'), 'Join Lobby has #' + id);
assert.ok(/<h2 data-bitmap="3">Join Lobby<\/h2>/.test(ivHtml) && ivHtml.indexOf('id="iv-join"') < ivHtml.indexOf('id="iv-cancel"') && /id="iv-join"[^>]*disabled/.test(ivHtml), 'Join Lobby: a Join button (disabled until ready) then Cancel');
assert.ok(/id="about-modal"/.test(html) && html.includes('href="https://github.com/benjamin-t-brown/dxx-rebweb"'), 'About opens a modal that links to the GitHub repository');
assert.ok(/id="replays-modal"/.test(html) && /id="replays-table"/.test(html) && /id="replays-drop"/.test(html), 'the Replays modal lists matches and accepts dropped .dxr files');
assert.ok(/id="replay-player"/.test(html) && /id="replay-canvas"/.test(html) && /id="replay-follow"/.test(html) && /data-speed="0.25"/.test(html) && /data-speed="4"/.test(html) && /id="replay-seek"/.test(html) && /id="replay-bookmarks"/.test(html), 'the replay player exposes Follow-Cam, speed, timeline and kill bookmark controls');
assert.ok(/id="replay-freefly"/.test(html) && /id="replay-automap"/.test(html), 'the replay player exposes Free-Fly and Automap');
assert.ok(/id="topbar-actions">\s*<div id="mode-tabs"/.test(topbar), 'mode tabs sit where Settings used to');
assert.ok(topbar.indexOf('id="btn-settings"') > topbar.indexOf('</header>') && topbar.indexOf('id="btn-settings"') < topbar.length, 'Settings is outside the top bar');
assert.ok(html.indexOf('id="btn-settings"') < html.indexOf('<h2>Server Browser</h2>'), 'Settings sits above the Server Browser heading');
assert.ok(/body\.sp-page #callsign-row[^{]*\{[^}]*display:\s*none/.test(css), 'Callsign only shows on the Multiplayer tab');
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
for (const tab of ['graphics', 'audio', 'controls', 'hud', 'network', 'pilot'])
	assert.ok(setm.includes('data-tab="' + tab + '"') && setm.includes('id="tab-' + tab + '"'), 'settings tab ' + tab);
for (const id of ['set-res', 'set-rescustom-row', 'set-resw', 'set-resh', 'set-aspecty', 'set-aspectx', 'set-launch', 'set-texfilt', 'set-texanis', 'set-vsync', 'set-fps', 'set-gamma', 'set-sfx', 'set-music', 'set-adlmidi', 'set-adlbank', 'set-adlchips',
	'set-revstereo', 'set-mouse', 'set-mouseflightsim', 'set-mousex', 'set-mousey', 'set-inverty', 'set-grab', 'set-mousedead',
	'set-mousefsindicator', 'mouse-overrun-body', 'mouse-weapon-body',
	'set-musictype', 'set-moviesmooth', 'set-moviesmooth-row', 'set-autosave',
	'joystick-button-body', 'joystick-weapon-body', 'joystick-axis-body', 'joystick-tuning-body',
	'set-kbturn', 'set-kbpitch', 'set-kbslidelr', 'set-kbslideud', 'set-kbbank',
	'mouse-axis-body', 'mouse-button-body',
	'set-hud', 'set-pinghud', 'set-cockpit', 'set-missileview', 'set-missileview-row', 'set-headlight-default',
	'set-reticletype', 'set-reticlesize', 'out-reticlesize', 'set-reticlecolor', 'set-reticlealpha', 'out-reticlealpha',
	'set-autoleveling', 'set-autoselect', 'set-cycleautoselect',
	'set-alphafx', 'set-dynlight', 'set-joystickenabled',
	'set-mouselook-sp', 'set-mouselook-coop', 'set-mouselook-anarchy',
	'set-pitchlock-sp', 'set-pitchlock-coop', 'set-pitchlock-anarchy',
	'set-automapfreeflight', 'set-persistentdebris', 'set-prshot', 'set-noredundancy',
	'set-multimessages', 'set-norankings', 'set-cloakinvultimer', 'set-respawnany',
	'set-bombgauge', 'set-bombgauge-row', 'set-escort-row', 'set-thief-absent-row',
	'set-thief-energy-row', 'set-moviesubtitles-row', 'set-guided-row',
	'set-primaryorder', 'set-secondaryorder', 'order-hint',
	'key-body', 'keys-reset', 'set-callsign', 's-smooth',
	'pilot-export-zip', 'pilot-export-plx', 'pilot-import', 'pilot-file', 'pilot-status'])
	assert.ok(setm.includes('id="' + id + '"'), 'settings control #' + id);
assert.ok(/<th>Action<\/th><th>Primary<\/th><th>Alternate<\/th>/.test(setm), 'the key table binds both keyboard slots');
assert.ok(/<thead><tr><th>Action<\/th><th>Primary<\/th><th>Alternate<\/th><\/tr><\/thead>/.test(setm), 'the joystick table binds both native button slots');
assert.ok(setm.includes('Fullscreen (Recommended)') && setm.includes('Windowed') && setm.includes('Reset to Defaults'));
assert.ok(/id="pilot-file"[^>]*type="file"|type="file"[^>]*id="pilot-file"/.test(setm) && /accept="\.zip,\.plx,\.plr/.test(setm), 'pilot import takes .zip, .plx and .plr');
assert.ok(/<script src="\/settings\.js">/.test(html) && html.indexOf('/settings.js') < html.indexOf('/shell.js'), 'settings.js loads before shell.js');
assert.ok(!/position:\s*fixed[^}]*bottom/.test(css.split('#launch')[0] + ''), 'no floating corner buttons');
assert.ok(/<img class="tab-icon" data-game="d1" src="\/assets\/d1x-rebirth\.png"/.test(html) && /<img class="tab-icon" data-game="d2" src="\/assets\/d2x-rebirth\.png"/.test(html), 'tabs carry the D1X/D2X icons');
assert.ok(!topbar.includes('Download free shareware'), 'no prominent shareware download in the top bar');
for (const gone of ['launch-icon', 'launch-title', 'data-download'])
	assert.ok(!html.includes(gone) && !js.includes(gone), gone + ' removed');
assert.ok(/d1-mega-missile\.gif/.test(js) && /d2-earthshaker\.gif/.test(js), 'the Singleplayer heading is the per-game GIF');
assert.ok(!html.includes('mega-missile') && !html.includes('earthshaker'), 'GIFs are chosen by shell.js, not hardcoded in the page');
assert.ok(!js.includes('Shareware data ready'), 'no "data ready" message');
assert.ok(/#callsign-field\s*\{[^}]*justify-content:\s*flex-start/.test(css), 'callsign is left aligned');

// ---- join passwords & Create Game: hidden until needed, forms carry their fields ----
assert.ok(/rel="icon"[^>]*href="\/assets\/dxx-web\.png"/.test(html) && /rel="alternate icon"[^>]*href="\/assets\/dxx-web\.ico"/.test(html), 'one static favicon serves both games');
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
	{attr: 'data-tab="hud"', label: 'HUD &amp; Cockpit', scale: '2'},
	{attr: 'data-tab="network"', label: 'Network', scale: '2'},
	{attr: 'data-tab="pilot"', label: 'Pilot Data', scale: '2'},
	{attr: 'id="pilot-export-zip"', label: 'Export Pilot Bundle', scale: '2'},
	{attr: 'id="pilot-import"', label: 'Import Pilot Data', scale: '2'},
	{attr: 'id="keys-reset"', label: 'Reset to Defaults', scale: '2'},
	{attr: 'id="btn-create"', label: 'Create Game', scale: '2'},
	{attr: 'id="pw-submit"', label: 'Join Server', scale: '3'},
	{attr: 'id="cg-submit"', label: 'Create', scale: '3'},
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
assert.ok(/html,\s*body\s*\{[^}]*font:\s*20px[^;]*'NotoSans',\s*sans-serif/.test(css), 'html, body use Noto Sans 20px');
assert.ok(!/\b13px\b/.test(css), 'no legacy 13px UI font left');
const setBox = ruleFor('.set-box');
for (const decl of ['width: min(1240px, 100%)', 'height: min(620px, 90vh)', 'display: flex', 'flex-direction: column', 'overflow: hidden'])
	assert.ok(setBox.includes(decl), '.set-box declares ' + decl);
// All Settings tabs sit on one horizontal row on desktop, with a wrap only on narrow viewports.
const tabsRule = ruleFor('#settings-tabs');
assert.ok(tabsRule.includes('flex-wrap: nowrap') && tabsRule.includes('flex: 0 0 auto'), 'settings tabs do not wrap by default');
assert.ok(/#settings-tabs \.set-tab\s*\{[^}]*font-size:\s*clamp\(14px,\s*1\.5vw,\s*20px\)/.test(css), 'tab labels shrink to stay on one row at desktop widths');
assert.ok(/@media \(max-width: 900px\)\s*\{[^}]*#settings-tabs\s*\{[^}]*flex-wrap:\s*wrap/.test(css), 'narrow viewports let the tabs wrap');
assert.ok(/#settings-tabs \.set-tab\s*\{[^}]*white-space:\s*nowrap/.test(css), 'a tab label never wraps mid-word');
assert.ok(/#settings-tabs \.set-tab\s*\{[^}]*padding:\s*2px 2px[^}]*letter-spacing:\s*0\.01em/.test(css), 'tab padding and tracking keep six tabs on one row at 901px');
assert.ok(/\.set-pane label\[hidden\]\s*\{[^}]*display:\s*none/.test(css), 'the hidden attribute hides game-specific and custom-resolution rows');
assert.ok(/@media \(max-width: 900px\)\s*\{[\s\S]*?#settings-tabs\s*\{[^}]*overflow-x:\s*visible/.test(css), 'below the breakpoint the tabs wrap rather than scroll');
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
assert.ok(/<h2 id="cg-title" data-bitmap="3">Create Game<\/h2>/.test(createHtml), 'Create Game title uses the Descent font');
assert.ok(/<div class="modal-actions"><button type="submit" id="cg-submit" data-bitmap="3">Create<\/button><button type="button" id="cg-cancel" data-bitmap="3">Cancel<\/button><\/div>/.test(createHtml), 'Create Game: Create and, to its right, Cancel are Descent-font buttons in the bottom row');
assert.ok(/\.modal-actions\s*\{[^}]*justify-content:\s*flex-end/.test(css), 'Create Game button is right aligned');
assert.ok(/\.cg-footer \.modal-actions\s*\{[^}]*margin:\s*0 0 0 auto/.test(css) && /\.cg-footer \.modal-actions button\s*\{[^}]*width:\s*10rem[^}]*text-align:\s*center/.test(css), 'Create and Cancel sit at the bottom right and are the same size');
assert.ok(/#create-form \.cg-footer button\[type="submit"\]\s*\{[^}]*margin-top:\s*0/.test(css), 'the footer Create button drops the form submit margin, so it lines up with Cancel');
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
for (const id of ['lb-name', 'lb-game', 'lb-mode', 'lb-map', 'lb-rules', 'lb-wait', 'lb-count', 'lb-roster', 'lb-invite-row', 'lb-invite', 'lb-chat-log', 'lb-chat-form', 'lb-chat-input', 'lb-error', 'lb-leave', 'lb-cancel', 'lb-start', 'lb-settings'])
	assert.ok(lobbyHtml.includes('id="' + id + '"'), 'Game Lobby has #' + id);
assert.ok(/<h2 data-bitmap="3">Game Lobby - <span id="lb-name"><\/span><\/h2>/.test(lobbyHtml), 'Game Lobby title uses the Descent font');
for (const label of ['Leave Lobby', 'Cancel Lobby', 'Start Game', 'Waiting for host to start...', 'Mission:', 'Rules:'])
	assert.ok(lobbyHtml.includes(label), 'Game Lobby shows ' + label);
assert.ok(launchHtml.includes('id="lobby-modal"'), 'the Game Lobby sits inside #launch so the Descent label styles apply');
assert.ok(/<button type="button" id="lb-start" data-bitmap="3" hidden>Start Game<\/button>/.test(lobbyHtml), 'Start Game uses the Descent font and starts hidden');
for (const id of ['resume-modal', 'resume-join', 'resume-dismiss', 'resume-name'])
	assert.ok(html.includes('id="' + id + '"'), 'the reload prompt has #' + id);
assert.ok(/id="resume-modal"[^>]*\bhidden\b/.test(html), 'the reload prompt starts hidden');
assert.ok(/\.lb-chat-system\s*\{[^}]*var\(--accent-teal\)/.test(css), 'countdown system lines use the accent colour');
for (const name of ['countdown', 'game_start'])
	assert.ok(fs.statSync(path.join(__dirname, 'play', 'assets', 'sounds', name + '.wav')).size > 1000, name + '.wav ships with the shell');
assert.ok(/id="lb-cancel"[^>]*\bhidden\b/.test(lobbyHtml), 'Cancel Lobby also starts hidden');
assert.ok(html.includes('id="resume-modal" class="modal"') && !html.includes('launch-toasts'), 'resume-modal attribute spacing fixed; the bottom launch toasts are gone');
assert.ok(at('<div id="notice-modal"') > html.indexOf('\n</div>', at('<div id="launch"')), 'the notice modal sits outside #launch so it still shows when the launcher is hidden by boot()');
const viewportHtml = html.slice(at('<div id="play-surface">'), at('<div id="launch"'));
assert.ok(viewportHtml.indexOf('id="toasts"') > 0 && viewportHtml.indexOf('id="toasts"') < viewportHtml.indexOf('\n</div>'),
	'in-game toasts stay inside the fullscreen viewport');
assert.ok(/\.server-lobby\s*\{/.test(css) && /\.lb-box\s*\{/.test(css), 'LOBBY badge and Game Lobby styles exist');
assert.ok(/\.cg-check input\s*\{[^}]*display:\s*inline-block/.test(css), 'the wait-in-lobby checkbox is not stretched across the form');

// ---- the lobby layout: game info on top, players (1/5) beside the chat (4/5), then the buttons ----
assert.ok(lobbyHtml.indexOf('class="lb-info"') < lobbyHtml.indexOf('class="lb-columns"') && lobbyHtml.indexOf('class="lb-columns"') < lobbyHtml.indexOf('class="modal-actions lb-actions"'), 'Lobby: game info, then the two columns, then the buttons');
assert.ok(lobbyHtml.indexOf('id="lb-roster"') < lobbyHtml.indexOf('id="lb-chat-log"'), 'Lobby: players on the left, chat on the right');
assert.ok(/id="lb-edit"[^>]*hidden/.test(lobbyHtml) && lobbyHtml.indexOf('id="lb-invite-row"') < lobbyHtml.indexOf('id="lb-edit"') && lobbyHtml.indexOf('id="lb-edit"') < lobbyHtml.indexOf('id="lb-edit-sep"') && lobbyHtml.indexOf('id="lb-edit-sep"') < lobbyHtml.indexOf('id="lb-game"') && /#create-modal\.editing\s*\{[^}]*z-index/.test(css), 'Lobby: a host-only Edit Game button sits above the game info with a separator below it, and its window stacks above the lobby');
assert.ok(lobbyHtml.indexOf('id="lb-name"') < lobbyHtml.indexOf('id="lb-invite-row"') && lobbyHtml.indexOf('id="lb-invite-row"') < lobbyHtml.indexOf('id="lb-game"'), 'Lobby: the invite link sits at the top, right below the lobby name');
assert.ok(/\.lb-columns\s*\{[^}]*grid-template-columns:\s*1fr 4fr/.test(css) && /\.lb-box\s*\{[^}]*width:\s*min\(1600px, 100%\)/.test(css), 'Lobby is as wide as Create Game with 1/5 and 4/5 columns');
for (const gone of ['lb-host-controls', 'lb-mission', 'lb-pack', 'lb-level', 'lb-mode-select', 'lb-kills', 'lb-time', 'lb-players', 'lb-joinprogress', 'lb-data'])
	assert.ok(!lobbyHtml.includes('id="' + gone), 'the Lobby has no #' + gone + ': no game option edits and no Game Data section');
assert.ok(lobbyHtml.includes('id="lb-map-canvas"') && /\.lb-map-canvas\s*\{[^}]*width:\s*300px;[^}]*height:\s*200px/.test(css) && lobbyHtml.indexOf('id="lb-map"') < lobbyHtml.indexOf('id="lb-view-level"') && lobbyHtml.indexOf('id="lb-view-level"') < lobbyHtml.indexOf('id="lb-map-canvas"'), 'Lobby: the right column holds the mission, View Level and a 300x200 map preview');
assert.ok(/\.lb-map-canvas\s*\{[^}]*pointer-events:\s*none/.test(css) && /kind === 'lb'\)\s*elements\.still = true/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.js'), 'utf8')), 'Lobby: the map preview is a still image, not interactive');

// ---- lobby chat font floor and short-screen layout ----
{
	const sizeOf = (selector) => {
		const m = css.split('}').map((r) => r.split('{')).find((p) => p.length === 2 && p[0].trim() === selector && /font-size:\s*\d/.test(p[1]));
		return m ? Number(/font-size:\s*(\d+(?:\.\d+)?)px/.exec(m[1])[1]) : 0;
	};
	assert.ok(sizeOf('.lb-chat-log') >= 16, '.lb-chat-log is at least 16px');
	assert.ok(sizeOf('#lb-chat-input') >= 16, '#lb-chat-input is at least 16px');
	for (const m of css.matchAll(/([^{}]*)\{([^{}]*)\}/g))
		if (/lb-chat/.test(m[1]) && /font-size:\s*\d+(?:\.\d+)?px/.test(m[2]))
			assert.ok(Number(/font-size:\s*(\d+(?:\.\d+)?)px/.exec(m[2])[1]) >= 16, 'no lobby chat rule shrinks below 16px: ' + m[1].trim());
	assert.ok(!/\.lb-chat-log\s*\{[^}]*min-height:\s*\d+px/.test(css), 'the chat log has no fixed pixel min-height');
	assert.ok(/#lb-roster\s*\{[^}]*overflow-y:\s*auto/.test(css) && /\.lb-chat-log\s*\{[^}]*flex:\s*1 1 0/.test(css) && /\.lb-box\s*\{[^}]*100dvh/.test(css), 'only the chat log and roster shrink and scroll inside a viewport-bounded lobby');
}

assert.ok(/\.lb-team h4\s*\{[^}]*color:\s*var\(--team-color\)[^}]*'DescentSmall',\s*'NotoSans',\s*sans-serif/.test(css),
	'team headings use DescentSmall and their team color');
assert.ok(/\.lb-team button:focus-visible\s*\{[^}]*outline:\s*1px dotted/.test(css),
	'team buttons have a visible keyboard focus outline');
for (const [team, label] of [['blue', 'Blue'], ['red', 'Red']]) {
	const teamBox = lobbyHtml.slice(lobbyHtml.indexOf('class="lb-team lb-team-' + team), lobbyHtml.indexOf('</section>', lobbyHtml.indexOf('class="lb-team lb-team-' + team)));
	assert.ok(new RegExp('<ul [^>]*id="lb-' + team + '-roster"[^>]*></ul>\\s*' +
		'<button [^>]*id="lb-switch-' + team + '"[^>]* hidden>Switch to ' + label + ' Team</button>\\s*$').test(teamBox),
		'the ' + label + ' switch starts hidden below its roster');
}

// ---- persistent post-game lobby and invite links ----
for (const id of ['lb-view-level', 'level-modal', 'lv-map-canvas', 'lv-ok'])
	assert.ok(lobbyHtml.includes('id="' + id + '"'), 'post-game lobby has #' + id);
for (const gone of ['lb-summary', 'lb-summary-title', 'lb-summary-winner', 'lb-score-body'])
	assert.ok(!lobbyHtml.includes(gone) && !/renderLobbySummary/.test(js), 'the lobby has no post-game table (#' + gone + '): results are chat lines');
assert.ok(!/\.lb-summary|\.lb-score/.test(css), 'the post-game table has no styles left');
assert.ok(!lobbyHtml.includes('lb-copy-invite') && !lobbyHtml.includes('Copy Invite Link'), 'the lobby has no Copy Invite Link button');
assert.ok(/Mission: <span id="lb-map"><\/span><\/p>\s*<button type="button" id="lb-view-level"[^>]*>View Level<\/button>/.test(lobbyHtml), 'View Level sits right below the Mission');
assert.ok(/function openLevelView\(/.test(js) && !/copyLobbyInvite/.test(js), 'View Level opens the level viewer modal');
assert.ok(/\.lb-chat-badge\s*\{/.test(css), 'chat badges have styles');
assert.ok(/\.lb-chat-hl\s*\{[^}]*color:\s*#ffb020/.test(css), 'highlighted chat parts use the shell yellow');
assert.ok(/post_game/.test(js) && /Start Next Match/.test(js) && /End Room/.test(js), 'shell.js renders the post-game summary and next-match controls');
assert.ok(/function openInvite\(/.test(js) && /inviteRoomId/.test(js) && /\/\?lobby=/.test(js), 'invite links use /?lobby=<roomId>');
assert.ok(/line\.badge/.test(js) && /\[Game\]/.test(require('./play/browser.js').chatLabel({from: 'Ace', text: 'gg', badge: 'Game'})),
	'bridge chat lines carry their origin badge');
// The host cannot change a live match's map from the web client; the admin console and the post-game lobby still can.
assert.ok(!/host-map|hx-(pack|mission|level|apply|error)|Change Map/.test(html), 'the page has no host map controls');
assert.ok(!/host-map|hx-(pack|mission|level|apply)|switch-map|hostedRoom/.test(js), 'shell.js has no host map switch code');
assert.ok(!/host-map/.test(css), 'shell.css has no host map styles');

// browser.js: the lobby helpers the page builds on.  Loaded by Node as a CommonJS module.
async function lobbyHelperChecks() {	const DxxBrowser = require('./play/browser.js');
	assert.strictEqual(DxxBrowser.joinLabel({state: 'lobby'}), 'Join', 'a lobby row just says Join');
	assert.strictEqual(DxxBrowser.joinLabel({state: ''}), 'Join', 'a started game says Join');
	assert.strictEqual(DxxBrowser.joinLabel({}), 'Join');
	assert.strictEqual(DxxBrowser.isLobby({state: 'lobby'}), true);
	assert.strictEqual(DxxBrowser.isLobby({state: 'postgame'}), true, 'a post-game room is still a lobby');
	assert.strictEqual(DxxBrowser.isPostGame({state: 'postgame'}), true);
	assert.strictEqual(DxxBrowser.isPostGame({state: 'lobby'}), false);
	assert.strictEqual(DxxBrowser.joinLabel({state: 'postgame'}), 'Join', 'a post-game row just says Join');
	assert.strictEqual(DxxBrowser.isLobby({state: 'waiting_for_players'}), false);
	const where = {protocol: 'https:', host: 'play.test'};
	assert.strictEqual(DxxBrowser.inviteUrl({id: 'room-1'}, where), 'https://play.test/?lobby=room-1', 'invite link form');
	assert.strictEqual(DxxBrowser.inviteUrl({id: 'room-1', invite_url: 'https://x.test/?lobby=room-1'}, where),
		'https://x.test/?lobby=room-1', 'the gateway invite_url wins');
	assert.strictEqual(DxxBrowser.inviteRoomId('?lobby=room-1'), 'room-1');
	assert.strictEqual(DxxBrowser.inviteRoomId('?room=room-2'), 'room-2', 'older /?room= links still work');
	assert.strictEqual(DxxBrowser.inviteRoomId('?game=d2'), '');
	assert.strictEqual(DxxBrowser.chatLabel({from: 'Ace', text: 'gg', badge: 'In-Game'}), '[In-Game] Ace: gg');
	assert.strictEqual(DxxBrowser.chatLabel({from: 'Ace', text: 'gg'}), 'Ace: gg');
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

// settings.js: every bindable D1/D2 action maps to its engine slot, the whole
// settings model survives a JSON round trip, and pilot export/import handles
// both raw files and bundles.  Loaded as CommonJS, with no DOM at all.
async function settingsModelChecks() {
	const S = require('./play/settings.js');
	const Zip = require('./play/zip.js');
	const byId = (list, id) => {
		const a = list.find((x) => x.id === id);
		assert.ok(a, 'action ' + id);
		return a;
	};
	// The PlayerCfg.KeySettings.Keyboard slots the repo's kconfig tables define for each game.
	const EXPECTED = {
		d1: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48],
		d2: [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40, 42, 44, 46, 48, 50, 52, 54, 56],
	};
	for (const game of ['d1', 'd2']) {
		const actions = S.actionsFor(game).filter((a) => !a.marker);
		const slots = actions.map((a) => S.indexFor(a, game)).sort((a, b) => a - b);
		assert.deepStrictEqual(slots, EXPECTED[game], game + ' exposes every keyboard action slot');
		assert.strictEqual(new Set(slots).size, slots.length, game + ' slots are unique');
		for (const a of actions) {
			assert.ok(a.label && a.label.length > 1, game + ' action ' + a.id + ' has a label');
			assert.ok(a.def === undefined || a.def === null || S.SCANCODES[a.def] !== undefined, game + ' action ' + a.id + ' has a valid default');
			assert.ok(a.defAlt === undefined || a.defAlt === null || S.SCANCODES[a.defAlt] !== undefined, game + ' action ' + a.id + ' has a valid alternate default');
		}
		// The named controls the spec calls out are all present.
		for (const id of ['forward', 'reverse', 'flare', 'rear_view', 'automap', 'drop_bomb', 'cruise_plus', 'cruise_minus', 'cruise_off',
			'cycle_primary', 'cycle_secondary', 'slide_on', 'bank_on', 'fire_primary', 'fire_secondary',
			'pitch_up', 'pitch_down', 'turn_left', 'turn_right', 'slide_left', 'slide_right', 'slide_up', 'slide_down', 'bank_left', 'bank_right'])
			byId(actions, id);
	}
	byId(S.actionsFor('d2'), 'afterburner');
	byId(S.actionsFor('d2'), 'headlight');
	byId(S.actionsFor('d2'), 'energy_to_shield');
	byId(S.actionsFor('d2'), 'toggle_bomb');
	byId(S.actionsFor('d2'), 'marker');
	assert.ok(!S.actionsFor('d1').some((a) => a.id === 'afterburner'), 'D1 has no Afterburner action');
	assert.ok(!S.actionsFor('d1').some((a) => a.id === 'marker'), 'D1 has no marker placement');
	assert.strictEqual(S.indexFor(byId(S.actionsFor('d1'), 'cycle_primary'), 'd1'), 46);
	assert.strictEqual(S.indexFor(byId(S.actionsFor('d2'), 'cycle_primary'), 'd2'), 48);
	assert.strictEqual(S.indexFor(byId(S.actionsFor('d1'), 'fire_primary'), 'd1'), 24, 'fire primary uses the first of its two slots');
	assert.strictEqual(S.mouseFor(byId(S.actionsFor('d2'), 'afterburner'), 'd2'), 27);

	// The ten direct weapon keys occupy every third KeySettingsRebirth slot.
	const weapons = S.weaponActions();
	assert.deepStrictEqual(weapons.map((w) => w.slot), [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]);
	assert.deepStrictEqual(weapons.map((w) => w.def), ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0']);

	// Defaults: the repo's PLAYER profile bindings, including alternate slots.
	const d = S.defaults();
	const engineD1 = S.toEngine(d, 'd1');
	const engineD2 = S.toEngine(d, 'd2');
	assert.strictEqual(engineD1.kb0, 0xc8, 'pitch forward is the up arrow');
	assert.strictEqual(engineD1.kb1, 0x48, 'pitch forward alternate is Numpad8');
	assert.strictEqual(engineD1.kb24, 0xff, 'Fire Primary first slot starts unbound');
	assert.strictEqual(engineD1.kb25, 0x9d, 'Fire Primary alternate is right Ctrl');
	assert.strictEqual(engineD1.kb26, 0x39, 'fire secondary is Space');
	assert.strictEqual(engineD1.kb27, 0xff, 'fire secondary alternate starts unbound');
	assert.strictEqual(engineD1.kb30, 0x11, 'forward is W');
	assert.strictEqual(engineD1.kb32, 0x1f, 'reverse is S');
	assert.strictEqual(engineD1.kb34, 0x30, 'drop bomb is B');
	assert.strictEqual(engineD1.kb38, 0xff, 'cruise faster starts unbound');
	assert.strictEqual(engineD1.kb46, 0x33, 'D1 cycle primary is ,');
	assert.strictEqual(engineD1.kb47, 0xff, 'D1 cycle primary alternate starts unbound');
	assert.strictEqual(engineD1.kb48, 0x34, 'D1 cycle secondary is .');
	assert.strictEqual(engineD2.kb46, 0x2a, 'D2 afterburner is left Shift');
	assert.strictEqual(engineD2.kb47, 0xff, 'D2 afterburner alternate starts unbound');
	assert.strictEqual(engineD2.kb48, 0x33, 'D2 cycle primary is ,');
	assert.strictEqual(engineD2.kb49, 0xff, 'D2 cycle primary alternate starts unbound');
	assert.strictEqual(engineD2.kb50, 0x34, 'D2 cycle secondary is .');
	assert.strictEqual(engineD2.kb52, 0x23, 'D2 headlight is H');
	assert.strictEqual(engineD2.kb54, 0x14, 'D2 energy-to-shield is T');
	assert.strictEqual(engineD2.kb56, 0xff, 'D2 toggle bomb starts unbound');
	assert.strictEqual(engineD2.kb57, undefined, 'D2 toggle bomb has no alternate keyboard slot');
	// DefaultKeySettings.Mouse binds only the two fire buttons; every other
	// mouse slot is unbound until the player assigns it.
	assert.strictEqual(d.controls.mouseButtons.fire_primary, 0);
	assert.strictEqual(d.controls.mouseButtons.fire_secondary, 1);
	for (const id of ['forward', 'reverse', 'flare', 'slide_on', 'slide_left', 'slide_right',
		'slide_up', 'slide_down', 'bank_on', 'bank_left', 'bank_right', 'rear_view', 'drop_bomb'])
		assert.strictEqual(d.controls.mouseButtons[id], null, 'mouse ' + id + ' starts unbound');
	assert.strictEqual(engineD2.markerKey, S.SCANCODES.F4, 'D2 marker placement defaults to F4');
	// P7-10: the shell no longer ships the native control envelope.  Mouse
	// flight sim, the dead zone/overrun, the slide/bank/throttle axes, keyboard
	// sensitivity, mouselook/pitch-lock, auto-leveling, the joystick enable bit
	// and the Mouse/Joystick tables stay with the pilot's own .plr/.plx, so none
	// of them may appear in the boot payload.
	for (const key of ['mouseFlightSim', 'mouseFSIndicator', 'mouseDead', 'joystickEnabled', 'autoLeveling',
		'mouseLook', 'pitchLock'])
		assert.strictEqual(engineD2[key], undefined, 'the payload leaves ' + key + ' to the pilot file');
	for (const key of ['mouseSensTurn', 'mouseSensPitch', 'mouseSensSlideLr', 'mouseSensSlideUd', 'mouseSensBank',
		'mouseSensThrottle', 'kbSensTurn', 'kbSensPitch', 'kbSensSlideLr', 'kbSensSlideUd', 'kbSensBank',
		'invertPitch', 'invertTurn', 'invertSlideLr', 'invertSlideUd', 'invertBank', 'invertThrottle'])
		assert.strictEqual(engineD2[key], undefined, 'the payload drops the ' + key + ' override');
	for (const key of Object.keys(engineD2))
		assert.ok(!/^(mb|ma|mi|mo|jb|ja|ji)\d|^js(Sens|Dead|Linear|Speed)\d/.test(key),
			'the payload carries no native control-table key ' + key);
	// What does travel is the pre-P7-02 set: the two fire buttons' enable bit,
	// the turn/pitch sensitivities, inverted pitch and the grab toggle.
	assert.strictEqual(engineD2.mouseEnabled, 1, 'mouse input is enabled by default');
	assert.strictEqual(engineD2.mouseX, 8, 'mouseX carries the turn sensitivity');
	assert.strictEqual(engineD2.mouseY, 8, 'mouseY carries the pitch sensitivity');
	assert.strictEqual(engineD2.invertY, 0, 'invertY is the only Mouse slot the shell owns');
	assert.strictEqual(engineD2.grab, 1, 'the pointer grab default reaches the engine');
	assert.strictEqual(engineD2.po0, 9, 'D2 primary order starts with Omega');
	assert.strictEqual(engineD2.so10, 2, 'D2 secondary order ends with proximity');
	assert.strictEqual(engineD1.po0, 4, 'D1 primary order starts with Fusion');
	assert.strictEqual(engineD2.automapFreeFlight, 0, 'automap free flight starts off');
	assert.strictEqual(engineD2.persistentDebris, 0, 'persistent debris starts off');
	assert.strictEqual(engineD2.alphaEffects, 0, 'transparency effects start off');
	assert.strictEqual(engineD2.dynLightColor, 0, 'colored dynamic light starts off');
	assert.strictEqual(engineD2.respawnMode, 0, 'respawn any key is the native default');
	assert.strictEqual(engineD1.bombGauge, 1, 'the D1 bomb counter is on by default');
	assert.strictEqual(engineD2.guidedInBigWindow, 0, 'the guided-missile display starts off');
	assert.strictEqual(engineD2.escortHotKeys, 1, 'escort hot keys are on by default');
	for (const [game, engine] of [['d1', engineD1], ['d2', engineD2]]) {
		for (const key of Object.keys(engine))
			assert.ok(!/^ws[jm]\d+$/.test(key), 'joystick/mouse weapon buttons stay with the pilot file: ' + key);
		for (let slot = 0; slot < 30; slot += 3)
			assert.ok(Number.isInteger(engine['wsb' + slot]), game + ' payload carries wsb' + slot);
		assert.strictEqual(engine.wsb0, 0x02, game + ' default weapon 1 = KEY_1');
	}
	const rebound = S.defaults();
	S.rebind(rebound, 'flare', 'Digit1');
	assert.strictEqual(S.toEngine(rebound, 'd1').wsb0, 0xff, 'D1 rebinding Digit1 to Flare clears weapon 1');
	assert.strictEqual(S.toEngine(rebound, 'd2').wsb0, 0xff, 'D2 rebinding Digit1 to Flare clears weapon 1');
	assert.deepStrictEqual([engineD2.reticleR, engineD2.reticleG, engineD2.reticleB], [8, 25, 32], 'the default reticle is 42CAFD on the native 0-32 scale');
	for (const key of ['hudMode', 'cockpit', 'hudPing', 'reverseStereo',
		'reticleType', 'reticleSize', 'reticleR', 'reticleG', 'reticleB', 'reticleA', 'autoSelect', 'cycleAutoSelect'])
		assert.ok(typeof engineD1[key] === 'number', 'payload carries ' + key);
	assert.ok(S.MARKER_RESERVED_CODES.includes('F2') && S.MARKER_RESERVED_CODES.includes('F12'), 'marker rejects system keys');
	assert.strictEqual(engineD1.missileView, undefined, 'D1 payload has no D2 missile view');
	assert.strictEqual(engineD2.missileView, d.gameplay.missileView);

	// Round trip: every option survives sanitize -> JSON -> sanitize unchanged.
	const full = S.defaults();
	full.graphics.resMode = '1280x720';
	full.graphics.texFilter = 'upscale';
	full.graphics.texAnisotropy = true;
	full.graphics.vsync = true;
	full.graphics.fps = true;
	full.graphics.gamma = 6;
	full.graphics.hudMode = 2;
	full.graphics.cockpit = 3;
	full.graphics.multiPing = true;
	full.graphics.reticleType = 5;
	full.graphics.reticleSize = 3;
	full.graphics.reticleColor = [12, 34, 56, 78];
	full.audio.sfxVolume = 3;
	full.audio.musicVolume = 7;
	full.audio.adlmidi = false;
	full.audio.adlmidiChips = 5;
	full.audio.adlmidiBank = 9;
	full.audio.reverseStereo = true;
	full.audio.musicType = 0;
	full.graphics.movieSmoothing = true;
	full.gameplay.autosaveInterval = 1234;
	full.gameplay.missileView = 2;
	full.gameplay.headlightDefault = false;
	full.gameplay.autoSelect = 2;
	full.gameplay.cycleAutoSelect = true;
	full.gameplay.autoLeveling = false;
	full.gameplay.automapFreeFlight = true;
	full.gameplay.persistentDebris = true;
	full.gameplay.prShot = true;
	full.gameplay.noRedundancy = true;
	full.gameplay.multiMessages = true;
	full.gameplay.noRankings = true;
	full.gameplay.cloakInvulTimer = true;
	full.gameplay.respawnAnyKey = false;
	full.gameplay.escortHotKeys = false;
	full.gameplay.thiefAbsent = true;
	full.gameplay.thiefNoEnergyWeapons = true;
	full.gameplay.movieSubtitles = true;
	full.gameplay.bombGauge = false;
	full.gameplay.guidedInBigWindow = true;
	full.gameplay.mouseLook = {sp: true, coop: false, anarchy: true};
	full.gameplay.pitchLock = {sp: false, coop: true, anarchy: false};
	full.gameplay.primaryOrder.d2 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 255];
	full.gameplay.secondaryOrder.d1 = [0, 1, 2, 3, 255, 4];
	full.graphics.alphaEffects = true;
	full.graphics.dynLightColor = true;
	full.controls.joystickEnabled = true;
	full.controls.mouseEnabled = false;
	full.controls.mouseFlightSim = true;
	full.controls.mouseFSIndicator = false;
	full.controls.mouseX = 4;
	full.controls.mouseY = 12;
	full.controls.invertY = true;
	full.controls.grab = false;
	full.controls.mouseDead = 5;
	full.controls.mouseSens = {turn: 4, pitch: 12, slideLr: 6, slideUd: 7, bank: 9, throttle: 10};
	full.controls.mouseAxes = {turn: 2, pitch: 1, slideLr: 0, slideUd: 1, bank: 2, throttle: 1};
	full.controls.mouseInvert = {turn: true, pitch: true, slideLr: false, slideUd: true, bank: false, throttle: true};
	full.controls.mouseButtons = {fire_primary: 2, fire_secondary: 1, forward: 4, reverse: 3, flare: 5,
		slide_on: 6, slide_left: 7, slide_right: 8, slide_up: 9, slide_down: 10,
		bank_on: 11, bank_left: 12, bank_right: 13, rear_view: 14, drop_bomb: 15,
		cycle_primary: 255, cycle_secondary: 255, afterburner: 255};
	full.controls.mouseOverrun = {turn: 1, pitch: 2, slideLr: 3, slideUd: 4, bank: 5, throttle: 6};
	full.controls.mouseWeapons = {weapon_1: 2, weapon_2: null, weapon_3: 4, weapon_4: null, weapon_5: null,
		weapon_6: null, weapon_7: null, weapon_8: null, weapon_9: null, weapon_10: 15};
	full.controls.joystickButtons = {fire_primary: 3, fire_secondary: 4, forward: 5, reverse: 6, flare: 7,
		slide_on: 8, slide_left: 9, slide_right: 10, slide_up: 11, slide_down: 12,
		bank_on: 13, bank_left: 14, bank_right: 15, rear_view: 16, drop_bomb: 17,
		cycle_primary: null, cycle_secondary: null, afterburner: 20, menu: 21};
	full.controls.joystickAltButtons = {fire_primary: 22, fire_secondary: null, forward: null, reverse: null,
		flare: null, slide_on: null, slide_left: null, slide_right: null, slide_up: null, slide_down: null,
		bank_on: null, bank_left: null, bank_right: null, rear_view: null, drop_bomb: null,
		cycle_primary: null, cycle_secondary: null, afterburner: null, headlight: null,
		energy_to_shield: null, toggle_bomb: null, automap: null, menu: null};
	full.controls.joystickWeapons = {weapon_1: 1, weapon_2: null, weapon_3: 3, weapon_4: null, weapon_5: null,
		weapon_6: null, weapon_7: null, weapon_8: null, weapon_9: null, weapon_10: 31};
	full.controls.joystickAxes = {turn: 2, pitch: 1, slideLr: 0, slideUd: 3, bank: 2, throttle: 1};
	full.controls.joystickInvert = {turn: true, pitch: false, slideLr: true, slideUd: false, bank: true, throttle: false};
	full.controls.joystickSens = {turn: 1, pitch: 2, slideLr: 3, slideUd: 4, bank: 5, throttle: 6};
	full.controls.joystickDead = {turn: 6, pitch: 5, slideLr: 4, slideUd: 3, bank: 2, throttle: 1};
	full.controls.joystickLinear = {turn: 7, pitch: 8, slideLr: 9, slideUd: 10, bank: 11, throttle: 12};
	full.controls.joystickSpeed = {turn: 12, pitch: 11, slideLr: 10, slideUd: 9, bank: 8, throttle: 7};
	full.controls.keyboardSens = {turn: 3, pitch: 9, slideLr: 2, slideUd: 11, bank: 1};
	full.controls.keys.flare = 'KeyG';
	full.controls.altKeys.flare = 'Numpad5';
	const round = S.sanitize(JSON.parse(JSON.stringify(S.sanitize(full))));
	assert.deepStrictEqual(round, S.sanitize(full), 'settings round trip is stable');
	assert.deepStrictEqual(S.toEngine(round, 'd2'), S.toEngine(full, 'd2'), 'engine payload round trips');
	const engineFull = S.toEngine(round, 'd2');
	assert.strictEqual(engineFull.resMode, 2);
	assert.strictEqual(engineFull.resX, 1280);
	assert.strictEqual(engineFull.texFilter, 1);
	assert.strictEqual(engineFull.texAnisotropy, 1, 'anisotropy is independent of the filter mode');
	assert.strictEqual(engineFull.hudMode, 2);
	assert.strictEqual(engineFull.cockpit, 3);
	assert.strictEqual(engineFull.hudPing, 1);
	assert.strictEqual(engineFull.reverseStereo, 1);
	assert.strictEqual(engineFull.adlmidiChips, 5, 'the chip count reaches the engine');
	assert.strictEqual(engineFull.adlmidiBank, 9, 'the bank reaches the engine');
	assert.strictEqual(engineFull.missileView, 2);
	// Only the two sensitivities, inverted pitch and the bindings cross into the
	// engine; every other edited control-feel value stays in the shell.
	assert.strictEqual(engineFull.mouseEnabled, 0);
	assert.strictEqual(engineFull.mouseX, 4, 'the edited turn sensitivity is emitted');
	assert.strictEqual(engineFull.mouseY, 12, 'the edited pitch sensitivity is emitted');
	assert.strictEqual(engineFull.invertY, 1, 'inverted pitch reaches the engine');
	for (const key of ['mouseDead', 'mouseFlightSim', 'mouseFSIndicator', 'joystickEnabled', 'autoLeveling',
		'mouseLook', 'pitchLock', 'kbSensSlideUd', 'mouseSensSlideLr', 'mouseSensThrottle',
		'mo0', 'jb0', 'ja13', 'jsSens0'])
		assert.strictEqual(engineFull[key], undefined, 'the edited ' + key + ' stays in the shell');
	assert.strictEqual(engineFull.headlightDefault, 0);
	assert.strictEqual(engineFull.reticleType, 5);
	assert.strictEqual(engineFull.reticleSize, 3);
	// The native reticle sliders store 0-32, so 8-bit shell values convert.
	assert.deepStrictEqual([engineFull.reticleR, engineFull.reticleG, engineFull.reticleB, engineFull.reticleA], [2, 4, 7, 10]);
	assert.strictEqual(engineFull.autoSelect, 2);
	assert.strictEqual(engineFull.cycleAutoSelect, 1);
	assert.strictEqual(engineFull.musicType, 0);
	assert.strictEqual(engineFull.movieSmoothing, 1);
	assert.strictEqual(engineFull.autosaveInterval, 1234);
	assert.strictEqual(engineFull.alphaEffects, 1);
	assert.strictEqual(engineFull.dynLightColor, 1);
	assert.strictEqual(engineFull.automapFreeFlight, 1);
	assert.strictEqual(engineFull.persistentDebris, 1);
	assert.strictEqual(engineFull.prShot, 1);
	assert.strictEqual(engineFull.noRedundancy, 1);
	assert.strictEqual(engineFull.multiMessages, 1);
	assert.strictEqual(engineFull.noRankings, 1);
	assert.strictEqual(engineFull.cloakInvulTimer, 1);
	assert.strictEqual(engineFull.respawnMode, 1);
	assert.strictEqual(engineFull.escortHotKeys, 0);
	assert.strictEqual(engineFull.thiefAbsent, 1);
	assert.strictEqual(engineFull.thiefNoEnergyWeapons, 1);
	assert.strictEqual(engineFull.movieSubtitles, 1);
	assert.strictEqual(engineFull.bombGauge, 0);
	assert.strictEqual(engineFull.guidedInBigWindow, 1);
	assert.strictEqual(engineFull.po0, 0, 'the edited D2 primary order is emitted');
	assert.strictEqual(engineFull.so0, 9, 'the D2 secondary order keeps its default head');
	assert.strictEqual(S.toEngine(full, 'd1').so0, 0, 'the edited D1 secondary order is emitted for D1');
	assert.strictEqual(engineFull.kb28, S.SCANCODES.KeyG, 'flare primary is rebound');
	assert.strictEqual(engineFull.kb29, S.SCANCODES.Numpad5, 'flare alternate is bound');
	// Invalid values are clamped or dropped, never passed through.
	const dirty = S.sanitize({graphics: {hudMode: 99, cockpit: -4, gamma: 42, reticleType: 99, reticleSize: 9, reticleColor: [999, -1, 300, 4]},
		controls: {mouseDead: 99, keyboardSens: {turn: 99}, mouseSens: {pitch: 99}, mouseAxes: {pitch: 8},
			mouseButtons: {fire_primary: 99}, mouseInvert: {pitch: 'yes'},
			mouseOverrun: {turn: 99}, joystickButtons: {fire_primary: 260},
			joystickAxes: {pitch: 260}, joystickSens: {pitch: 99}, keys: {marker: 'F2'}},
		audio: {sfxVolume: -3}, gameplay: {missileView: 9, autoSelect: 9}});
	assert.strictEqual(dirty.graphics.hudMode, 3);
	assert.strictEqual(dirty.graphics.cockpit, 0);
	assert.strictEqual(dirty.graphics.gamma, 16);
	assert.strictEqual(dirty.graphics.reticleType, 8);
	assert.strictEqual(dirty.graphics.reticleSize, 4);
	assert.deepStrictEqual(dirty.graphics.reticleColor, [255, 0, 255, 4]);
	assert.strictEqual(dirty.controls.mouseDead, 16);
	assert.strictEqual(dirty.controls.keyboardSens.turn, 16);
	assert.strictEqual(dirty.controls.mouseSens.pitch, 16);
	assert.strictEqual(dirty.controls.mouseAxes.pitch, 1, 'an invalid axis keeps the default');
	assert.strictEqual(dirty.controls.mouseButtons.fire_primary, 0, 'an invalid button keeps the default');
	assert.strictEqual(dirty.controls.mouseInvert.pitch, false, 'a non-boolean inversion keeps the default');
	assert.strictEqual(dirty.controls.mouseOverrun.turn, 16);
	assert.strictEqual(dirty.controls.joystickButtons.fire_primary, 0, 'an invalid joystick button keeps the default');
	assert.strictEqual(dirty.controls.joystickAxes.pitch, 1, 'an invalid joystick axis keeps the default');
	assert.strictEqual(dirty.controls.joystickSens.pitch, 16);
	assert.strictEqual(dirty.controls.keys.marker, 'F4', 'a reserved marker key falls back to F4');
	assert.strictEqual(dirty.audio.sfxVolume, 0);
	assert.strictEqual(dirty.gameplay.missileView, 2);
	assert.strictEqual(dirty.gameplay.autoSelect, 2);
	// New options are clamped/validated rather than trusted.
	const dirtyMore = S.sanitize({gameplay: {
		primaryOrder: {d2: [0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]},
		secondaryOrder: {d2: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]},
		mouseLook: {sp: 'yes'},
	}, graphics: {alphaEffects: 'yes'}, controls: {joystickEnabled: 'yes', joystickAltButtons: {fire_primary: 260}}});
	assert.deepStrictEqual(dirtyMore.gameplay.primaryOrder.d2, S.DEFAULT_PRIMARY_ORDER.d2, 'a duplicate order falls back to the default');
	assert.deepStrictEqual(dirtyMore.gameplay.secondaryOrder.d2, S.DEFAULT_SECONDARY_ORDER.d2, 'a short order falls back to the default');
	assert.strictEqual(dirtyMore.gameplay.mouseLook.sp, false);
	assert.strictEqual(dirtyMore.graphics.alphaEffects, false);
	assert.strictEqual(dirtyMore.controls.joystickEnabled, false, 'a non-boolean enable flag keeps the native-off default');
	assert.strictEqual(dirtyMore.controls.joystickAltButtons.fire_primary, null, 'an invalid alternate joystick button stays unbound');
	// Rebinding a weapon key moves the digit off the weapon, not onto two controls;
	// the alternate slot works the same way and clearing empties both slots.
	const moved = S.sanitize(d);
	assert.deepStrictEqual(S.rebind(moved, 'flare', 'Digit1'), {ok: true, displaced: 'weapon_1'});
	assert.strictEqual(moved.controls.keys.flare, 'Digit1');
	assert.strictEqual(moved.controls.keys.weapon_1, null);
	assert.deepStrictEqual(S.rebind(moved, 'reverse', 'Numpad8', true), {ok: true, displaced: 'pitch_up'});
	assert.strictEqual(moved.controls.altKeys.reverse, 'Numpad8');
	assert.strictEqual(moved.controls.altKeys.pitch_up, null, 'the alternate slot moved off Pitch Forward');
	assert.strictEqual(S.clearAction(moved, 'reverse'), true);
	assert.strictEqual(moved.controls.keys.reverse, null);
	assert.strictEqual(moved.controls.altKeys.reverse, null);
	assert.strictEqual(S.isBindable('Backquote'), false);
	assert.strictEqual(S.isBindable('F12'), false);
	// HandleSystemKey consumes these before kconfig_read_controls, so ordinary
	// actions and direct weapon shortcuts refuse them as well as marker does.
	for (const code of ['Escape', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F11', 'Pause', 'PrintScreen'])
		for (const id of ['fire_primary', 'weapon_1']) {
			const refused = S.rebind(S.defaults(), id, code);
			assert.strictEqual(refused.ok, false, id + ' refuses system key ' + code);
		}
	assert.strictEqual(S.rebind(S.defaults(), 'fire_primary', 'KeyM').ok, true, 'an ordinary key still binds');
	// D2 marker placement must not take a key HandleSystemKey consumes first.
	const marker = S.defaults();
	for (const code of ['F1', 'F2', 'F3', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'Escape', 'Pause',
		'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'])
		assert.strictEqual(S.rebind(marker, 'marker', code).ok, false, 'marker refuses ' + code);
	assert.strictEqual(marker.controls.keys.marker, 'F4');
	assert.deepStrictEqual(S.rebind(marker, 'marker', 'KeyM'), {ok: true, displaced: null});
	assert.strictEqual(marker.controls.keys.marker, 'KeyM', 'marker takes an ordinary key');
	assert.strictEqual(S.toEngine(marker, 'd2').markerKey, S.SCANCODES.KeyM);
	assert.strictEqual(S.clearAction(marker, 'marker'), true);
	assert.strictEqual(marker.controls.keys.marker, null, 'the marker binding can be cleared');
	assert.strictEqual(S.toEngine(marker, 'd2').markerKey, 0xff);
	// Toggle Bomb has one native keyboard slot, so an alternate binding is
	// rejected and any stored/imported alternate is dropped.
	assert.strictEqual(byId(S.actionsFor('d2'), 'toggle_bomb').singleSlot, true);
	assert.strictEqual(S.rebind(S.defaults(), 'toggle_bomb', 'KeyJ', true, 'd2').ok, false,
		'Toggle Bomb refuses an alternate binding');
	const bombAlt = S.sanitize({controls: {keys: {toggle_bomb: 'KeyG'}, altKeys: {toggle_bomb: 'KeyJ'}}}, 'd2');
	assert.strictEqual(bombAlt.controls.keys.toggle_bomb, 'KeyG');
	assert.strictEqual(bombAlt.controls.altKeys.toggle_bomb, null, 'Toggle Bomb alternate is cleared on sanitise');
	assert.strictEqual(S.toEngine(bombAlt, 'd2').kb56, S.SCANCODES.KeyG);
	assert.strictEqual(S.toEngine(bombAlt, 'd2').kb57, undefined, 'no out-of-table alternate is emitted');
	// F4 is available to ordinary actions once D2's marker moves or clears, and
	// always in D1, but stays reserved while the marker still uses it.
	assert.strictEqual(S.rebind(S.defaults(), 'fire_primary', 'F4', false, 'd2').ok, false,
		'D2 keeps F4 for the marker while it still uses F4');
	const movedMarker = S.defaults();
	assert.strictEqual(S.rebind(movedMarker, 'marker', 'KeyM', false, 'd2').ok, true);
	assert.strictEqual(S.rebind(movedMarker, 'fire_primary', 'F4', false, 'd2').ok, true,
		'F4 binds an ordinary action after the marker moves');
	assert.strictEqual(S.sanitize(movedMarker, 'd2').controls.keys.fire_primary, 'F4',
		'the F4 binding survives sanitising with the marker moved');
	const markerCleared = S.defaults();
	S.clearAction(markerCleared, 'marker');
	assert.strictEqual(S.rebind(markerCleared, 'fire_primary', 'F4', false, 'd2').ok, true,
		'F4 binds an ordinary action after the marker is cleared');
	assert.strictEqual(S.rebind(S.defaults(), 'fire_primary', 'F4', false, 'd1').ok, true,
		'Descent 1 has no marker handler, so F4 is free');
	// The engine leaves F4 to the normal binding handler once the shell moves
	// marker placement elsewhere, so a weapon/action bound to F4 still works.
	const gamecntlSource = fs.readFileSync(path.join(__dirname, '..', '..', 'similar', 'main', 'gamecntl.cpp'), 'utf8');
	assert.ok(/PlayerCfg\.MarkerKey != KEY_F4\)\s*\n\s*return window_event_result::ignored;/.test(gamecntlSource),
		'F4 reaches the binding handler when the marker binding moved');
	assert.ok(/const int marker_key\{PlayerCfg\.MarkerKey\}/.test(gamecntlSource),
		'marker dispatch uses the persisted pilot binding');

	// --- pilot export / import ---
	const PLX = makePlx('d2', {sens: [3, 4, 5, 6, 7], mouseSens: [9, 10, 11, 12, 13, 14],
		weapons: {1: 0x21, 0: 0x02}, weaponRows: {1: [0x21, 0x05, 0x02]}, hud: 3, cockpit: 2, reticle: 5, reticleSize: 2,
		multiPing: true, autoSelect: 1, cycleAutoSelect: true, overrun: [1, 2, 3, 4, 5, 6],
		joSens: [1, 2, 3, 4, 5, 6], joDead: [6, 5, 4, 3, 2, 1], joLinear: [2, 3, 4, 5, 6, 7],
		joSpeed: [7, 8, 9, 10, 11, 12], joystickWeapons: null, mouseFSIndicator: false, retrgba: '0,32,0,16'});
	const plxBytes = new Uint8Array(Buffer.from(PLX, 'latin1'));
	const PLR_D2 = makeD2Plr({levels: 1, keys: {46: 0x2a, 47: 0xff, 48: 0x33, 49: 0xff},
		mouse: {0: 1, 13: 1, 14: 1}, joystick: {0: 3, 15: 2, 27: 9, 31: 8, 56: 11}, control: 3, cockpit: 2, missile: 2, headlight: 0,
		autoLeveling: false});
	const PLR_D1 = makeD1Plr({levels: 1, registered: true,
		keys: {0: 0xc8, 1: 0x48, 24: 0x39, 25: 0x9d}, mouse: {0: 1, 13: 1, 14: 1},
		joystick: {0: 4, 15: 1}, control: 2});
	const CFG = 'DigiVolume=4\nMusicVolume=6\nReverseStereo=1\nGammaLevel=6\nVSync=1\nTexFilt=2\nTexAnisotropy=1\nAutoResolution=1\nAutoResolutionKeepAspect=1\n';
	const cfgBytes = new Uint8Array(Buffer.from(CFG, 'latin1'));
	assert.strictEqual(S.checkPilotFile('ace.plx', plxBytes, 'd2'), 'plx');
	assert.strictEqual(S.checkPilotFile('ACE.PLR', PLR_D2, 'd2'), 'plr');
	assert.strictEqual(S.checkPilotFile('ace.plr', PLR_D1, 'd1'), 'plr');
	assert.throws(() => S.checkPilotFile('ace.plr', PLR_D1, 'd2'), /Descent 2 pilot/);
	assert.throws(() => S.checkPilotFile('ace.plx', plxBytes, 'd1'), /Descent 2 \.plx/);

	const idb = makeIdbfs();
	const deps = {indexedDB: idb, zip: Zip, now: 1700000000000, inflate: async () => { throw new Error('no deflate expected'); }};
	// Nothing saved yet: exporting says so instead of writing an empty archive.
	await assert.rejects(() => S.buildBundle(deps, 'd2', 'Ace', d, {launchFullscreen: true, smoothMs: 60}), /No Descent 2 pilot is saved/);
	await assert.rejects(() => S.buildRawPilot(deps, 'd2', 'Ace'), /No pilot is saved/);

	// The engine writes pilots directly under the game's user directory because
	// the web shell does not pass -use_players_dir.
	assert.deepStrictEqual(S.pilotPaths('d2', 'Ace Pilot!'),
		{dir: '/home/web/.d2x-rebirth', base: 'ace_pilot_', config: '/home/web/.d2x-rebirth/descent.cfg',
			plx: '/home/web/.d2x-rebirth/ace_pilot_.plx', plr: '/home/web/.d2x-rebirth/ace_pilot_.plr'},
		'pilot paths match the engine write directory');
	assert.strictEqual(S.pilotFileBase('Ace Pilot!'), 'ace_pilot_');

	idb.seed('/home/web/.d2x-rebirth/ace.plx', plxBytes);
	idb.seed('/home/web/.d2x-rebirth/ace.plr', PLR_D2);
	idb.seed('/home/web/.d2x-rebirth/descent.cfg', cfgBytes);

	const bundle = await S.buildBundle(deps, 'd2', 'Ace', full, {launchFullscreen: false, smoothMs: 120});
	assert.strictEqual(bundle.filename, 'dxx-d2-pilot-ace.zip');
	const names = Zip.listEntries(bundle.bytes).map((e) => e.name);
	assert.deepStrictEqual(names, ['dxx-pilot.json', 'ace.plx', 'ace.plr', 'descent.cfg']);
	const readBack = await Zip.extractFiles(bundle.bytes, () => true, {inflate: deps.inflate});
	const plxBack = readBack.find((e) => e.basename === 'ace.plx');
	const plxBackText = Buffer.from(plxBack.bytes).toString('latin1');
	assert.ok(/sensitivity0=3\n/.test(plxBackText), 'the bundle .plx carries the current keyboard sensitivity');
	assert.ok(/flightsim=1\n/.test(plxBackText), 'the bundle .plx carries the current mouse FlightSim flag');
	assert.ok(/rettype=5\n/.test(plxBackText), 'the bundle .plx carries the current reticle type');
	assert.ok(/alphaeffects=1\n/.test(plxBackText), 'the bundle .plx carries the current transparency setting');
	const plrBack = readBack.find((e) => e.basename === 'ace.plr');
	assert.strictEqual(plrBack.bytes[21 + 10 * 1 + 140 + 28], S.SCANCODES.KeyG, 'the bundle .plr carries the current flare binding');
	const manifest = JSON.parse(Buffer.from(readBack.find((e) => e.basename === 'dxx-pilot.json').bytes).toString('utf8'));
	assert.strictEqual(manifest.format, 'dxx-pilot-bundle');
	assert.strictEqual(manifest.version, 2);
	assert.strictEqual(manifest.game, 'd2');
	assert.strictEqual(manifest.callsign, 'Ace');
	assert.deepStrictEqual(manifest.settings, S.sanitize(full), 'the bundle carries the shell settings');
	assert.deepStrictEqual(manifest.shell, {launchFullscreen: false, smoothMs: 120}, 'the bundle carries launch and smoothing');

	// A pilot imported into a fresh browser has no descent.cfg yet; the bundle
	// still ships a native config snapshot built from the current settings.
	{
		const noCfgIdb = makeIdbfs();
		noCfgIdb.seed('/home/web/.d2x-rebirth/ace.plx', plxBytes);
		const noCfgDeps = {indexedDB: noCfgIdb, zip: Zip, now: 1700000000001,
			inflate: async () => { throw new Error('no deflate expected'); }};
		const noCfgBundle = await S.buildBundle(noCfgDeps, 'd2', 'Ace', full, {launchFullscreen: true, smoothMs: 60});
		const noCfgEntries = await Zip.extractFiles(noCfgBundle.bytes, () => true, {inflate: noCfgDeps.inflate});
		const cfgEntry = noCfgEntries.find((e) => e.basename === 'descent.cfg');
		assert.ok(cfgEntry, 'a bundle always carries descent.cfg');
		const cfgText = Buffer.from(cfgEntry.bytes).toString('latin1');
		assert.ok(/GammaLevel=6\n/.test(cfgText), 'the snapshot carries the shell gamma');
		assert.ok(/TexFilt=1(\n|$)/.test(cfgText) && /TexAnisotropy=1(\n|$)/.test(cfgText), 'the snapshot carries the filter and anisotropy');
		assert.ok(/DigiVolume=3\n/.test(cfgText), 'the snapshot carries the shell volume');
		assert.doesNotThrow(() => S.validateConfig(cfgEntry.bytes, 'descent.cfg'), 'the generated snapshot validates');
	}

	const raw = await S.buildRawPilot(deps, 'd2', 'Ace');
	assert.strictEqual(raw.filename, 'ace.plx');
	assert.deepStrictEqual(Array.from(raw.bytes), Array.from(plxBytes));
	// Editing the modal after the last game session still updates a raw export:
	// the exported native file is synchronised with the shell's live settings.
	const rawSynced = await S.buildRawPilot(deps, 'd2', 'Ace', full);
	const rawSyncedText = Buffer.from(rawSynced.bytes).toString('latin1');
	assert.ok(/sensitivity0=3\n/.test(rawSyncedText), 'a raw .plx export carries the edited sensitivity');
	assert.strictEqual(S.settingsFromPlx(rawSyncedText).controls.keyboardSens.turn, 3, 'the exported .plx reads back the edited value');
	// A .plr-only pilot gets a generated .plx (the Export Raw .plx button must
	// not hand back the binary .plr), and the ZIP carries both native files.
	idb.seed('/home/web/.d2x-rebirth/plr_only.plr', PLR_D2);
	const rawPlr = await S.buildRawPilot(deps, 'd2', 'Plr Only', full);
	assert.strictEqual(rawPlr.filename, 'plr_only.plx', 'the raw export is a real option file');
	assert.strictEqual(S.checkPilotFile('plr_only.plx', rawPlr.bytes, 'd2'), 'plx', 'the generated option file validates');
	const rawPlrText = Buffer.from(rawPlr.bytes).toString('latin1');
	assert.ok(/sensitivity0=3\n/.test(rawPlrText), 'the generated .plx carries the edited keyboard sensitivity');
	assert.strictEqual(S.settingsFromPlx(rawPlrText).controls.keyboardSens.turn, 3, 'the generated .plx reads back');
	assert.strictEqual(S.settingsFromPlx(rawPlrText).controls.keys.weapon_1, 'Digit1', 'direct weapon keys are generated');
	const plrBundle = await S.buildBundle(deps, 'd2', 'Plr Only', full, {launchFullscreen: true, smoothMs: 60});
	const plrNames = Zip.listEntries(plrBundle.bytes).map((e) => e.name);
	assert.deepStrictEqual(plrNames, ['dxx-pilot.json', 'plr_only.plx', 'plr_only.plr', 'descent.cfg'],
		'the .plr-only bundle carries both native files');
	// The same applies to Descent 1: a generated .plx with the D1 option header
	// and weapon-order section.
	idb.seed('/home/web/.d1x-rebirth/d1_only.plr', PLR_D1);
	const rawD1 = await S.buildRawPilot(deps, 'd1', 'D1 Only', full);
	assert.strictEqual(rawD1.filename, 'd1_only.plx', 'a D1 .plr-only pilot exports a .plx');
	assert.strictEqual(S.checkPilotFile('d1_only.plx', rawD1.bytes, 'd1'), 'plx', 'the D1 option file validates');
	const d1Text = Buffer.from(rawD1.bytes).toString('latin1');
	assert.ok(/^\[D1X Options\]$/.test(d1Text.split('\n')[0]), 'the D1 header is present');
	assert.ok(/\[weapon reorder\]/.test(d1Text), 'the D1 weapon order section is present');

	// A bundle's manifest settings are authoritative over older engine files.
	const fromBundle = await S.importPilot(deps, 'd2', 'New Pilot', 'dxx-d2-pilot-ace.zip', bundle.bytes);
	assert.deepStrictEqual(fromBundle.files.map((p) => p.slice(p.lastIndexOf('/') + 1)), ['new_pilot.plx', 'new_pilot.plr', 'descent.cfg']);
	assert.ok(idb.has('/home/web/.d2x-rebirth/new_pilot.plx'));
	assert.ok(idb.has('/home/web/.d2x-rebirth/new_pilot.plr'));
	assert.strictEqual(fromBundle.settings.audio.sfxVolume, 3, 'manifest volume survives the older descent.cfg');
	assert.strictEqual(fromBundle.settings.graphics.hudMode, 2, 'manifest HUD survives the older .plx');
	assert.strictEqual(fromBundle.settings.graphics.texFilter, 'upscale', 'manifest graphics survive the older .cfg');
	assert.strictEqual(fromBundle.settings.controls.keys.flare, 'KeyG', 'manifest keyboard bindings survive the older .plr');
	assert.deepStrictEqual(fromBundle.shell, {launchFullscreen: false, smoothMs: 120});

	// Raw imports: desktop .plr bindings and D2 cockpit/headlight are decoded,
	// while a .plx carries sensitivities, reticle, HUD and weapon keys.
	idb.seed('/home/web/.d1x-rebirth/player_one.plx', plxBytes);
	const imported = await S.importPilot(deps, 'd1', 'Player One', 'DesktopPilot.plr', PLR_D1);
	assert.deepStrictEqual(imported.files, ['/home/web/.d1x-rebirth/player_one.plr']);
	assert.deepStrictEqual(imported.deleted, ['/home/web/.d1x-rebirth/player_one.plx'], 'a stale .plx is removed');
	assert.strictEqual(imported.settings.controls.keys.fire_primary, 'Space', 'the .plr primary slot is decoded');
	assert.strictEqual(imported.settings.controls.altKeys.fire_primary, 'ControlRight');
	assert.strictEqual(imported.settings.controls.mouseButtons.fire_primary, 1);
	assert.strictEqual(imported.settings.controls.mouseAxes.pitch, 1);
	assert.strictEqual(imported.settings.controls.mouseInvert.pitch, true);
	assert.strictEqual(imported.settings.controls.mouseEnabled, true);
	assert.strictEqual(imported.settings.controls.joystickButtons.fire_primary, 4, 'the .plr joystick button is decoded');
	assert.strictEqual(imported.settings.controls.joystickAxes.turn, 1, 'the .plr joystick axis is decoded');
	assert.strictEqual(imported.settings.gameplay.autoLeveling, true, 'D1 auto-leveling comes from the .plr');
	const current = S.defaults();
	current.audio.sfxVolume = 2;
	current.graphics.resMode = '800x600';
	const applied = S.merge(current, imported.settings);
	assert.strictEqual(applied.audio.sfxVolume, 2, 'a raw PLR import leaves unrelated audio alone');
	assert.strictEqual(applied.graphics.resMode, '800x600', 'a raw PLR import leaves unrelated graphics alone');
	assert.strictEqual(applied.controls.keys.fire_primary, 'Space', 'and applies the imported keys');
	assert.ok(idb.has('/home/web/.d1x-rebirth/player_one.plr'));
	assert.ok(!idb.has('/home/web/.d1x-rebirth/player_one.plx'));

	// A profile the shell has never saved is seeded from the engine's native
	// files for both games, so the first launch/export keeps those values.
	{
		const d1SeedIdb = makeIdbfs();
		d1SeedIdb.seed('/home/web/.d1x-rebirth/d1_seed.plx',
			new Uint8Array(Buffer.from(makePlx('d1', {sens: [11, 2, 3, 4, 5]}), 'latin1')));
		d1SeedIdb.seed('/home/web/.d1x-rebirth/descent.cfg',
			new Uint8Array(Buffer.from('DigiVolume=2\nMusicVolume=6\nGammaLevel=6\n', 'latin1')));
		const d1Seed = await S.settingsFromPilotFiles({indexedDB: d1SeedIdb, zip: Zip, now: 1700000000000}, 'd1', 'D1 Seed');
		assert.strictEqual(d1Seed.controls.keyboardSens.turn, 11, 'the D1 native sensitivity seeds the profile');
		assert.strictEqual(d1Seed.audio.sfxVolume, 2, 'the D1 native volume seeds the profile');
		idb.seed('/home/web/.d2x-rebirth/d2_seed.plr', PLR_D2);
		const d2Seed = await S.settingsFromPilotFiles(deps, 'd2', 'D2 Seed');
		assert.strictEqual(d2Seed.controls.joystickButtons.fire_primary, 3, 'the D2 native bindings seed the profile');
		assert.strictEqual(d2Seed.gameplay.missileView, 2, 'and the D2 native options do too');
	}

	const d2Import = await S.importPilot(deps, 'd2', 'Marker', 'desktop-d2.plr', PLR_D2);
	assert.strictEqual(d2Import.settings.graphics.cockpit, 2, 'D2 cockpit mode comes from the .plr');
	assert.strictEqual(d2Import.settings.gameplay.missileView, 2, 'D2 missile view comes from the .plr');
	assert.strictEqual(d2Import.settings.gameplay.headlightDefault, false, 'D2 headlight default comes from the .plr');
	assert.strictEqual(d2Import.settings.controls.keys.afterburner, 'ShiftLeft');
	assert.strictEqual(d2Import.settings.controls.mouseButtons.cycle_primary, null, '0xff mouse slots import as unbound');
	assert.strictEqual(d2Import.settings.controls.joystickButtons.fire_primary, 3, 'D2 joystick button 3 is decoded');
	assert.strictEqual(d2Import.settings.controls.joystickButtons.afterburner, 9, 'D2 afterburner joystick button');
	assert.strictEqual(d2Import.settings.controls.joystickAltButtons.fire_primary, 8, 'the alternate joystick slot is decoded');
	assert.strictEqual(d2Import.settings.controls.joystickButtons.menu, 11, 'the joystick Menu binding is decoded');
	assert.strictEqual(d2Import.settings.controls.joystickEnabled, true, 'the joystick enable bit is decoded');
	assert.strictEqual(d2Import.settings.gameplay.guidedInBigWindow, false, 'D2 guided-missile display is decoded');
	assert.strictEqual(d2Import.settings.controls.joystickAxes.turn, 2, 'D2 joystick turn axis');
	assert.strictEqual(d2Import.settings.gameplay.autoLeveling, false, 'D2 auto-leveling comes from the .plr');
	// The .plr offsets mirror the engine writer exactly (Keyboard[60],
	// Joystick[60], three obsolete maps, Mouse[60], Cyberman[60], Winjoy[60]).
	const d2Info = S.inspectPlr(PLR_D2, 'd2');
	assert.strictEqual(d2Info.keyboard, 21 + 10 * 1 + 140);
	assert.strictEqual(d2Info.mouse, d2Info.keyboard + 60 + 60 + 180);
	assert.strictEqual(d2Info.control, d2Info.mouse + 60 + 60 + 60);
	const d1Info = S.inspectPlr(PLR_D1, 'd1');
	assert.strictEqual(d1Info.keyboard, 20 + 10 * 1 + 10 * 174 + 140, 'D1 saved-game records precede the macros');
	assert.strictEqual(d1Info.mouse, d1Info.keyboard + 50 + 50 + 150);
	assert.strictEqual(d1Info.control, d1Info.mouse + 50 + 50);

	// A PLX-only import works without a matching PLR and refreshes the modal.
	idb.seed('/home/web/.d2x-rebirth/only.plr', new Uint8Array([1, 2, 3]));
	const plxOnly = await S.importPilot(deps, 'd2', 'Only Plx', 'desktop.plx', plxBytes);
	assert.deepStrictEqual(plxOnly.files, ['/home/web/.d2x-rebirth/only_plx.plx']);
	assert.strictEqual(plxOnly.settings.graphics.hudMode, 3);
	assert.strictEqual(plxOnly.settings.graphics.cockpit, 2);
	assert.strictEqual(plxOnly.settings.graphics.reticleType, 5);
	assert.strictEqual(plxOnly.settings.graphics.reticleSize, 2);
	assert.strictEqual(plxOnly.settings.controls.keyboardSens.slideLr, 5);
	assert.strictEqual(plxOnly.settings.controls.mouseSens.throttle, 14);
	assert.strictEqual(plxOnly.settings.controls.mouseFlightSim, true);
	assert.strictEqual(plxOnly.settings.gameplay.autoSelect, 1);
	assert.strictEqual(plxOnly.settings.gameplay.cycleAutoSelect, true);
	assert.strictEqual(plxOnly.settings.controls.keys.weapon_1, 'KeyF');
	assert.strictEqual(plxOnly.settings.controls.keys.weapon_10, 'Digit1');
	assert.ok(idb.has('/home/web/.d2x-rebirth/only_plx.plx'));
	assert.ok(idb.has('/home/web/.d2x-rebirth/only.plr'), 'the unrelated PLR is untouched');
	// A pilot that has never had a .plr at all also accepts a .plx.
	const plxNoPlr = await S.importPilot(deps, 'd2', 'Fresh Plx', 'fresh.plx', plxBytes);
	assert.deepStrictEqual(plxNoPlr.files, ['/home/web/.d2x-rebirth/fresh_plx.plx']);
	assert.strictEqual(plxNoPlr.settings.graphics.hudMode, 3);

	// An empty or invalid current callsign must resolve to the name the files
	// were written under, so the next launch loads the imported pilot instead of
	// the default "pilot".
	const noCallsign = await S.importPilot(deps, 'd2', '', 'Ace Pilot.plr', PLR_D2);
	assert.strictEqual(noCallsign.callsign, 'Ace Pilot', 'the file name supplies a destination callsign');
	assert.deepStrictEqual(noCallsign.files, ['/home/web/.d2x-rebirth/ace_pilot.plr']);
	assert.strictEqual(S.pilotPaths('d2', noCallsign.callsign).plr, noCallsign.files[0], 'the launch path matches the written file');
	const badCallsign = await S.importPilot(deps, 'd2', 'A', 'Ace.plr', PLR_D2);
	assert.strictEqual(badCallsign.callsign, 'Ace', 'an invalid callsign falls back to the file name');
	assert.deepStrictEqual(badCallsign.files, ['/home/web/.d2x-rebirth/ace.plr']);
	const bundleName = await S.importPilot(deps, 'd2', '', 'dxx-d2-pilot-ace.zip', bundle.bytes);
	assert.strictEqual(bundleName.callsign, 'Ace', 'a bundle manifest supplies the destination callsign');
	assert.strictEqual(bundleName.files[0], '/home/web/.d2x-rebirth/ace.plx');

	const cfgOnly = S.settingsFromConfig(CFG);
	assert.deepStrictEqual([cfgOnly.audio.sfxVolume, cfgOnly.audio.musicVolume, cfgOnly.audio.reverseStereo], [4, 6, true]);
	assert.deepStrictEqual([cfgOnly.graphics.gamma, cfgOnly.graphics.vsync, cfgOnly.graphics.texFilter, cfgOnly.graphics.texAnisotropy, cfgOnly.graphics.resMode],
		[6, true, 'linear', true, '43']);
	assert.strictEqual(S.settingsFromConfig('nothing here'), null);
	// Native config values use the opengl_texture_filter numbering and the
	// ADLMIDI/MusicType/Cutscene fields; export and import must agree.
	const cfgRich = 'DigiVolume=4\nMusicVolume=6\nTexFilt=2\nTexAnisotropy=0\nADLMIDI_Enabled=0\nMusicType=0\nMovieTexFilt=1\n';
	const cfgRichPatch = S.settingsFromConfig(cfgRich);
	assert.strictEqual(cfgRichPatch.graphics.texFilter, 'linear', 'TexFilt 2 without anisotropy is linear');
	assert.strictEqual(cfgRichPatch.graphics.texAnisotropy, false);
	assert.strictEqual(cfgRichPatch.audio.adlmidi, false);
	assert.strictEqual(cfgRichPatch.audio.musicType, 0);
	assert.strictEqual(cfgRichPatch.graphics.movieSmoothing, true);
	assert.strictEqual(S.settingsFromConfig('DigiVolume=4\nMusicVolume=6\nMusicType=2\n').audio.musicType, 1,
		'a desktop CD-music choice maps to the supported Built-in type');
	assert.strictEqual(S.settingsFromConfig('DigiVolume=4\nMusicVolume=6\nMusicType=3\n').audio.musicType, 1,
		'a desktop Jukebox choice maps to the supported Built-in type');
	const cfgState = S.defaults();
	cfgState.audio.adlmidi = true;
	cfgState.audio.musicType = 1;
	cfgState.graphics.texFilter = 'linear';
	cfgState.graphics.texAnisotropy = true;
	cfgState.graphics.movieSmoothing = true;
	const cfgOut = S.applySettingsToConfig('DigiVolume=8\nMusicVolume=8\nTexFilt=0\nTexAnisotropy=0\nADLMIDI_Enabled=0\nMusicType=0\nMovieTexFilt=0\n', cfgState);
	assert.ok(/TexFilt=2\n/.test(cfgOut), 'Smooth maps to native trilinear (2)');
	assert.ok(/TexAnisotropy=1\n/.test(cfgOut), 'anisotropy is exported independently');
	assert.ok(/ADLMIDI_Enabled=1\n/.test(cfgOut), 'ADLMIDI is exported');
	assert.ok(/MusicType=1\n/.test(cfgOut), 'the music type is exported');
	assert.ok(/MovieTexFilt=1\n/.test(cfgOut), 'cutscene smoothing is exported');
	const cfgBack = S.settingsFromConfig(cfgOut);
	assert.deepStrictEqual([cfgBack.graphics.texFilter, cfgBack.graphics.texAnisotropy, cfgBack.audio.adlmidi, cfgBack.audio.musicType, cfgBack.graphics.movieSmoothing],
		['linear', true, true, 1, true]);
	// Every filter mode combines with anisotropy on and off.
	for (const pair of [['classic', 0], ['upscale', 1], ['linear', 2]]) {
		for (const anis of [false, true]) {
			const state = S.defaults();
			state.graphics.texFilter = pair[0];
			state.graphics.texAnisotropy = anis;
			const out = S.applySettingsToConfig('', state);
			assert.ok(new RegExp('TexFilt=' + pair[1] + '(\\n|$)').test(out), pair[0] + ' exports TexFilt ' + pair[1]);
			assert.ok(new RegExp('TexAnisotropy=' + (anis ? 1 : 0) + '(\\n|$)').test(out), pair[0] + ' anisotropy ' + anis);
			const back = S.settingsFromConfig(out);
			assert.strictEqual(back.graphics.texFilter, pair[0]);
			assert.strictEqual(back.graphics.texAnisotropy, anis);
		}
	}
	// Native TexFilt=1 is the Blocky Filtered (upscale) mode, not Smooth, and
	// a full-range GammaLevel survives import/export.
	const cfgUpscale = S.settingsFromConfig('DigiVolume=4\nMusicVolume=6\nTexFilt=1\nTexAnisotropy=0\nGammaLevel=12\n');
	assert.strictEqual(cfgUpscale.graphics.texFilter, 'upscale', 'TexFilt 1 is Blocky Filtered');
	assert.strictEqual(cfgUpscale.graphics.gamma, 12, 'the native 0-16 gamma range is preserved');
	const upscaleState = S.defaults();
	upscaleState.graphics.texFilter = 'upscale';
	upscaleState.graphics.gamma = 12;
	const upscaleOut = S.applySettingsToConfig('TexFilt=2\nTexAnisotropy=1\nGammaLevel=0\n', upscaleState);
	assert.ok(/TexFilt=1\n/.test(upscaleOut), 'Blocky Filtered exports TexFilt 1');
	assert.ok(/TexAnisotropy=0\n/.test(upscaleOut), 'Blocky Filtered clears anisotropy');
	assert.ok(/GammaLevel=12\n/.test(upscaleOut), 'gamma 12 is exported');
	// The engine writes the window aspect ratio as two bytes; a live D2 Retail
	// session can produce values above the old 64 cap (e.g. 175x255).
	const sliced = 'AspectX=175\nAspectY=255\nDigiVolume=8\nMusicVolume=8\n';
	assert.doesNotThrow(() => S.validateConfig(new Uint8Array(Buffer.from(sliced, 'latin1')), 'descent.cfg'),
		'a native 175x255 aspect config validates');
	assert.doesNotThrow(() => S.validateConfig(new Uint8Array(Buffer.from('AspectX=0\nAspectY=0\nDigiVolume=8\nMusicVolume=8\n', 'latin1')), 'descent.cfg'),
		'the full native aspect byte range validates');
	assert.throws(() => S.validateConfig(new Uint8Array(Buffer.from('AspectX=256\nAspectY=4\nDigiVolume=8\nMusicVolume=8\n', 'latin1')), 'descent.cfg'),
		/out-of-range value for AspectX/);
	// An engine-generated bundle from an irregular viewport round trips: the
	// exported descent.cfg from a live session uses these exact values.
	{
		const aspectCfg = new Uint8Array(Buffer.from(
			'DigiVolume=8\nMusicVolume=8\nGammaLevel=6\nAspectX=175\nAspectY=255\nTexFilt=1\nTexAnisotropy=1\n', 'latin1'));
		const aspectIdb = makeIdbfs();
		const aspectZip = new Uint8Array(buildZip([
			{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 2, game: 'd2', callsign: 'Ace'})},
			{name: 'ace.plr', data: PLR_D2},
			{name: 'descent.cfg', data: aspectCfg},
		]));
		const aspectDeps = {indexedDB: aspectIdb, zip: Zip, now: 1700000000002,
			inflate: async () => { throw new Error('no deflate expected'); }};
		const aspectImport = await S.importPilot(aspectDeps, 'd2', 'Ace', 'engine.zip', aspectZip);
		assert.strictEqual(aspectImport.settings.graphics.texFilter, 'upscale');
		assert.strictEqual(aspectImport.settings.graphics.texAnisotropy, true);
		// The shell seeds its profile from the imported native config, so the
		// aspect pair is part of the settings it exports again.
		const aspectSettings = S.merge(S.defaults(), aspectImport.settings, 'd2');
		assert.strictEqual(aspectSettings.graphics.aspectX, 175);
		assert.strictEqual(aspectSettings.graphics.aspectY, 255);
		const aspectOut = await S.buildBundle(aspectDeps, 'd2', 'Ace', aspectSettings, {launchFullscreen: true, smoothMs: 60});
		const aspectEntries = await Zip.extractFiles(aspectOut.bytes, () => true, {inflate: aspectDeps.inflate});
		const aspectText = Buffer.from(aspectEntries.find((e) => e.basename === 'descent.cfg').bytes).toString('latin1');
		assert.ok(/AspectX=175\n/.test(aspectText) && /AspectY=255\n/.test(aspectText),
			'an engine-written aspect ratio survives the bundle round trip');
	}
	const cfgAppend = S.applySettingsToConfig('DigiVolume=8\nMusicVolume=8\nVSync=0\n', cfgState);
	assert.ok(/ADLMIDI_Enabled=1\n/.test(cfgAppend) && /MusicType=1\n/.test(cfgAppend), 'missing native fields are appended');

	// A minimal .plx with only a [keyboard] section must gain the sections the
	// modal owns, or an edit to mouse/HUD/weapons would never reach the file.
	{
		const minimal = '[D2X OPTIONS]\n[keyboard]\nsensitivity0=8\n[end]\n[end]\n';
		const edited = S.defaults();
		edited.graphics.hudMode = 3;
		edited.controls.mouseFSIndicator = false;
		edited.controls.mouseWeapons.weapon_1 = 4;
		const grown = S.applySettingsToPlx(minimal, edited, 'd2');
		for (const section of ['[joystick]', '[mouse]', '[weapon keys v2]', '[cockpit]', '[toggles]', '[graphics]'])
			assert.ok(grown.includes(section), 'a missing ' + section + ' section is inserted');
		assert.strictEqual(S.checkPilotFile('grown.plx', new Uint8Array(Buffer.from(grown, 'latin1')), 'd2'), 'plx',
			'the grown .plx stays structurally valid');
		const grownBack = S.settingsFromPlx(grown);
		assert.strictEqual(grownBack.graphics.hudMode, 3);
		assert.strictEqual(grownBack.controls.mouseFSIndicator, false);
		assert.strictEqual(grownBack.controls.mouseWeapons.weapon_1, 4);
	}
	// Repeated managed sections are canonicalized: export must not throw and
	// must leave one effective value for each option and weapon key.
	{
		const repeated = '[D2X OPTIONS]\n[keyboard]\nsensitivity0=3\n[end]\n[mouse]\nflightsim=0\n[end]\n[keyboard]\nsensitivity0=6\n[end]\n[end]\n';
		const edited = S.defaults();
		edited.controls.keyboardSens.turn = 13;
		edited.controls.mouseFSIndicator = false;
		edited.controls.mouseWeapons.weapon_1 = 4;
		let out;
		assert.doesNotThrow(() => { out = S.applySettingsToPlx(repeated, edited, 'd2'); }, 'repeated sections do not throw');
		const lastKeyboard = out.split('[keyboard]').pop().split('[end]')[0];
		const rows = lastKeyboard.split('\n').filter((l) => /^sensitivity0=/.test(l));
		assert.deepStrictEqual(rows, ['sensitivity0=13'], 'one current sensitivity row remains in the final section');
		assert.ok(/^fsindi=0$/m.test(out), 'missing mouse keys are inserted at the last section');
		const weapons = out.split('[weapon keys v2]')[1].split('[end]')[0];
		assert.ok(/^1=0x2,0xff,0x4$/m.test(weapons), 'weapon keys are present once');
		assert.strictEqual(S.checkPilotFile('repeated.plx', new Uint8Array(Buffer.from(out, 'latin1')), 'd2'), 'plx',
			'the canonicalized file stays valid');
		assert.strictEqual(S.settingsFromPlx(out).controls.keyboardSens.turn, 13);
	}
	// Repeated [toggles] sections reset mouselook/pitchlock/thief flags when the
	// native reader enters them, so managed values must land in the final
	// effective section or they are lost on desktop.
	{
		const repeated = '[D2X OPTIONS]\n[toggles]\nmouselook=0\n[end]\n[graphics]\nalphaeffects=1\n[end]\n[toggles]\nlives=3\n[end]\n[end]\n';
		const edited = S.defaults();
		edited.gameplay.mouseLook = {sp: true, coop: false, anarchy: true};
		edited.gameplay.pitchLock = {sp: false, coop: true, anarchy: false};
		edited.gameplay.thiefAbsent = true;
		edited.controls.mouseEnabled = true;
		const out = S.applySettingsToPlx(repeated, edited, 'd2');
		const lastToggles = out.split('[toggles]').pop().split('[end]')[0];
		assert.ok(/^mouselook=5$/m.test(lastToggles), 'mouselook lands in the final toggles section');
		assert.ok(/^pitchlock=2$/m.test(lastToggles), 'pitchlock lands in the final toggles section');
		assert.ok(/^thiefabsent=1$/m.test(lastToggles), 'the thief flag lands in the final toggles section');
		assert.ok(/^lives=3$/m.test(lastToggles), 'an unmanaged line is preserved');
		assert.strictEqual((out.match(/^mouselook=/gm) || []).length, 1, 'one effective mouselook row remains');
		const back = S.settingsFromPlx(out);
		assert.strictEqual(back.gameplay.mouseLook.sp, true);
		assert.strictEqual(back.gameplay.mouseLook.anarchy, true);
		assert.strictEqual(back.gameplay.mouseLook.coop, false);
		assert.strictEqual(back.gameplay.pitchLock.coop, true);
		assert.strictEqual(back.gameplay.thiefAbsent, true);
	}
	// ADLMIDI bank and chip count are native descent.cfg fields; they round
	// trip through the model, the engine payload and the config codec.
	{
		const patch = S.settingsFromConfig('DigiVolume=4\nMusicVolume=6\nADLMIDI_Enabled=1\nADLMIDI_NumberOfChips=9\nADLMIDI_Bank=12\n');
		assert.strictEqual(patch.audio.adlmidiChips, 9);
		assert.strictEqual(patch.audio.adlmidiBank, 12);
		const adl = S.merge(S.defaults(), patch, 'd2');
		assert.strictEqual(S.toEngine(adl, 'd2').adlmidiChips, 9, 'the chip count reaches the engine payload');
		assert.strictEqual(S.toEngine(adl, 'd2').adlmidiBank, 12, 'the bank reaches the engine payload');
		const adlOut = S.applySettingsToConfig('', adl);
		assert.ok(/ADLMIDI_NumberOfChips=9\n/.test(adlOut) && /ADLMIDI_Bank=12\n/.test(adlOut), 'the config carries both fields');
		assert.doesNotThrow(() => S.validateConfig(new Uint8Array(Buffer.from(adlOut, 'latin1')), 'descent.cfg'));
		assert.strictEqual(S.settingsFromConfig(adlOut).audio.adlmidiChips, 9);
		assert.strictEqual(S.sanitize({audio: {adlmidiBank: 78}}, 'd2').audio.adlmidiBank, 78,
			'the highest bank the linked libADLMIDI provides is accepted');
		assert.strictEqual(S.sanitize({audio: {adlmidiBank: 79}}, 'd2').audio.adlmidiBank, 31,
			'the first unsupported bank falls back to the engine default');
		assert.strictEqual(S.settingsFromConfig('ADLMIDI_Bank=78\n').audio.adlmidiBank, 78);
		assert.strictEqual(S.settingsFromConfig('ADLMIDI_Bank=200\n').audio.adlmidiBank, 31,
			'a legacy out-of-range config bank falls back instead of showing an unusable id');
		assert.throws(() => S.validateConfig(new Uint8Array(Buffer.from('DigiVolume=4\nMusicVolume=6\nADLMIDI_NumberOfChips=0\n', 'latin1')), 'descent.cfg'),
			/chips|out-of-range|NumberOfChips|ADLMIDI/, 'an out-of-range chip count is rejected');
	}
	// A duplicate managed key in an older/hand-edited .plx is reduced to one
	// effective value on export, so reimport cannot restore the stale one.
	{
		const duplicated = makePlx('d2', {sens: [3, 4, 5, 6, 7]})
			.replace('sensitivity1=4', 'sensitivity1=4\nsensitivity1=6');
		const edited = S.defaults();
		edited.controls.keyboardSens.pitch = 13;
		const canonical = S.applySettingsToPlx(duplicated, edited, 'd2');
		const lastKeyboard = canonical.split('[keyboard]').pop().split('[end]')[0];
		const rows = lastKeyboard.split('\n').filter((l) => /^sensitivity1=/.test(l));
		assert.deepStrictEqual(rows, ['sensitivity1=13'], 'one sensitivity1 line is written');
		assert.strictEqual(S.settingsFromPlx(canonical).controls.keyboardSens.pitch, 13,
			'the exported duplicate reads back as the edited value');
	}
	// A custom fixed resolution and aspect come from descent.cfg like the native
	// resolution menu allows, reach the engine payload, and export again.
	{
		const customCfg = 'DigiVolume=8\nMusicVolume=8\nAutoResolution=0\nResolutionX=1152\nResolutionY=864\nAspectX=5\nAspectY=4\n';
		const patch = S.settingsFromConfig(customCfg);
		assert.strictEqual(patch.graphics.resMode, 'custom', 'a non-preset mode is kept as custom');
		assert.strictEqual(patch.graphics.resWidth, 1152);
		assert.strictEqual(patch.graphics.resHeight, 864);
		assert.strictEqual(patch.graphics.aspectX, 5);
		assert.strictEqual(patch.graphics.aspectY, 4);
		const custom = S.merge(S.defaults(), patch, 'd2');
		const engine = S.toEngine(custom, 'd2');
		assert.strictEqual(engine.resMode, 2);
		assert.strictEqual(engine.resX, 1152);
		assert.strictEqual(engine.resY, 864);
		assert.strictEqual(engine.aspectX, 5, 'the custom aspect reaches the engine');
		assert.strictEqual(engine.aspectY, 4);
		const cfgOut = S.applySettingsToConfig('', custom);
		assert.ok(/AutoResolution=0\n/.test(cfgOut));
		assert.ok(/ResolutionX=1152\n/.test(cfgOut) && /ResolutionY=864\n/.test(cfgOut));
		assert.ok(/AspectX=5\n/.test(cfgOut) && /AspectY=4\n/.test(cfgOut));
		assert.doesNotThrow(() => S.validateConfig(new Uint8Array(Buffer.from(cfgOut, 'latin1')), 'descent.cfg'));
		// A preset still decodes to its named entry rather than custom.
		const preset = S.settingsFromConfig('DigiVolume=8\nMusicVolume=8\nAutoResolution=0\nResolutionX=1024\nResolutionY=768\n');
		assert.strictEqual(preset.graphics.resMode, '1024x768');
	}
	// The native web menu supports custom resolution and aspect; the engine
	// bridge applies the pair for a fixed mode (checked with configSource below).
	{
		const high = S.defaults();
		high.controls.joystickAxes.pitch = 17;
		high.controls.joystickButtons.fire_primary = 34;
		high.controls.joystickAltButtons.fire_primary = 35;
		const clean = S.sanitize(high);
		assert.strictEqual(clean.controls.joystickAxes.pitch, 17);
		assert.strictEqual(clean.controls.joystickButtons.fire_primary, 34);
		assert.strictEqual(clean.controls.joystickAltButtons.fire_primary, 35);
		// P7-10: those bindings live in the shell profile (and its .plx export);
		// the boot payload never rewrites the native joystick tables.
		const engineHigh = S.toEngine(clean, 'd2');
		assert.strictEqual(engineHigh.ja13, undefined, 'a virtual axis index stays out of the boot payload');
		assert.strictEqual(engineHigh.jb0, undefined, 'a joystick button stays out of the boot payload');
		assert.strictEqual(engineHigh.jb31, undefined, 'an alternate joystick button stays out of the boot payload');
		assert.ok(S.JOYSTICK_BUTTONS.some((o) => o.value === 34) && S.JOYSTICK_AXIS_VALUES.some((o) => o.value === 254),
			'the pickers offer the full representable joystick range');
	}

	// The native player writer/reader and the web startup path are bounded.
	const configSource = fs.readFileSync(path.join(__dirname, '..', '..', 'similar', 'main', 'config.cpp'), 'utf8');
	assert.ok(/gr_palette_set_gamma\(CGameCfg\.GammaLevel\)/.test(configSource),
		'the resolved web gamma is applied to the palette on the first launch');
	assert.ok(/CGameCfg\.AspectX = setting\("aspectX"/.test(configSource) && /CGameCfg\.AspectY = setting\("aspectY"/.test(configSource),
		'the engine applies the shell aspect pair for a fixed resolution');
	assert.ok(/CGameCfg\.TexAnisotropy = setting\("texAnisotropy"/.test(configSource),
		'the engine applies the independent anisotropy flag');

	const plxPatch = S.settingsFromPlx(PLX);
	assert.deepStrictEqual(plxPatch.controls.keyboardSens, {turn: 3, pitch: 4, slideLr: 5, slideUd: 6, bank: 7});
	assert.deepStrictEqual(plxPatch.controls.mouseSens, {turn: 9, pitch: 10, slideLr: 11, slideUd: 12, bank: 13, throttle: 14});
	assert.deepStrictEqual(plxPatch.controls.mouseOverrun, {turn: 1, pitch: 2, slideLr: 3, slideUd: 4, bank: 5, throttle: 6});
	assert.strictEqual(plxPatch.controls.mouseFSIndicator, false);
	assert.deepStrictEqual(plxPatch.controls.joystickSens, {turn: 1, pitch: 2, slideLr: 3, slideUd: 4, bank: 5, throttle: 6});
	assert.deepStrictEqual(plxPatch.controls.joystickDead, {turn: 6, pitch: 5, slideLr: 4, slideUd: 3, bank: 2, throttle: 1});
	assert.deepStrictEqual(plxPatch.controls.joystickLinear, {turn: 2, pitch: 3, slideLr: 4, slideUd: 5, bank: 6, throttle: 7});
	assert.deepStrictEqual(plxPatch.controls.joystickSpeed, {turn: 7, pitch: 8, slideLr: 9, slideUd: 10, bank: 11, throttle: 12});
	assert.deepStrictEqual(S.settingsFromPlx(makePlx('d2').replace(/linearity/g, 'linear')).controls.joystickLinear,
		{turn: 0, pitch: 0, slideLr: 0, slideUd: 0, bank: 0, throttle: 0},
		'older web exports that wrote linear<i> still decode');
	assert.deepStrictEqual(plxPatch.graphics.reticleColor, [0, 255, 0, 128], 'native 0-32 reticle rgba becomes 0-255');
	assert.strictEqual(plxPatch.controls.joystickWeapons.weapon_1, 5, 'the weapon joystick button is decoded');
	assert.strictEqual(plxPatch.controls.mouseWeapons.weapon_1, 2, 'the weapon mouse button is decoded');
	assert.strictEqual(plxPatch.controls.mouseDead, 6);
	assert.strictEqual(plxPatch.graphics.hudMode, 3);
	assert.strictEqual(plxPatch.graphics.cockpit, 2);
	assert.strictEqual(plxPatch.graphics.multiPing, true);
	assert.deepStrictEqual(plxPatch.controls.keys,
		{weapon_1: 'KeyF', weapon_2: null, weapon_3: null, weapon_4: null, weapon_5: null,
			weapon_6: null, weapon_7: null, weapon_8: null, weapon_9: null, weapon_10: 'Digit1'},
		'unbound weapon keys are preserved as null');
	// Explicitly unbound weapon keys are preserved as null, not ignored.
	const unbound = S.settingsFromPlx(makePlx('d1', {weapons: {1: 0xff, 2: 0x03}}));
	assert.strictEqual(unbound.controls.keys.weapon_1, null, 'an unbound weapon key clears the binding');
	assert.strictEqual(unbound.controls.keys.weapon_2, 'Digit2');
	const mergedPlx = S.merge(S.defaults(), plxPatch);
	assert.strictEqual(mergedPlx.controls.keys.weapon_1, 'KeyF', 'an imported weapon key is applied');
	assert.strictEqual(mergedPlx.controls.keys.flare, null, 'and displaces the conflicting default binding');
	assert.strictEqual(S.settingsFromPlx('not a pilot file'), null);
	// Even when called directly, a malformed boolean is ignored rather than
	// coerced to true (import validation rejects it first).
	const badBoolean = S.settingsFromPlx(makePlx('d2').replace('flightsim=1', 'flightsim=not-a-boolean'));
	assert.strictEqual(badBoolean.controls.mouseFlightSim, undefined, 'a malformed flightsim value is not enabled');
	// New gameplay/graphics options round trip through the native option text.
	const richPlx = S.settingsFromPlx(makePlx('d1')
		.replace('[graphics]', '[graphics]\nalphaeffects=1\ndynlightcolor=1')
		.replace('[toggles]', '[toggles]\nmouselook=5\npitchlock=2\nbombgauge=0\nautomapfreeflight=1\nrespawnkey=1\npersistentdebris=1'));
	assert.strictEqual(richPlx.graphics.alphaEffects, true);
	assert.strictEqual(richPlx.graphics.dynLightColor, true);
	assert.deepStrictEqual(richPlx.gameplay.mouseLook, {sp: true, coop: false, anarchy: true});
	assert.deepStrictEqual(richPlx.gameplay.pitchLock, {sp: false, coop: true, anarchy: false});
	assert.strictEqual(richPlx.gameplay.bombGauge, false);
	assert.strictEqual(richPlx.gameplay.automapFreeFlight, true);
	assert.strictEqual(richPlx.gameplay.respawnAnyKey, false);
	assert.strictEqual(richPlx.gameplay.persistentDebris, true);
	// The native weapon reorder is hexadecimal; decode it without losing a
	// non-default permutation, and reject one that is not a permutation.
	const orderPlx = S.settingsFromPlx(makePlx('d1')
		.replace('[plx version]', '[weapon reorder]\nprimary=0x0,0x1,0x2,0x3,0x4,0xff\nsecondary=0x3,0x2,0x1,0x0,0xff,0x4\n[end]\n[plx version]'));
	assert.deepStrictEqual(orderPlx.gameplay.primaryOrder.d1, [0, 1, 2, 3, 4, 255]);
	assert.deepStrictEqual(orderPlx.gameplay.secondaryOrder.d1, [3, 2, 1, 0, 255, 4]);
	const badOrder = S.settingsFromPlx(makePlx('d1')
		.replace('[plx version]', '[weapon reorder]\nprimary=0x0,0x0,0x2,0x3,0x4,0xff\n[end]\n[plx version]'));
	assert.strictEqual(badOrder.gameplay.primaryOrder, undefined, 'a duplicate weapon order is ignored');
	// The marker binding and autosave interval round trip through the shell's
	// .plx representation (the marker line is a shell extension the native
	// reader ignores).
	const markerState = S.defaults();
	markerState.controls.keys.marker = 'KeyM';
	markerState.gameplay.autosaveInterval = 900;
	const markerText = S.applySettingsToPlx(makePlx('d2'), markerState, 'd2');
	assert.ok(/marker=\d+\n/.test(markerText), 'the D2 marker key is serialized');
	assert.ok(/autosaveinterval=900\n/.test(markerText), 'the autosave interval is serialized');
	const markerPatch = S.settingsFromPlx(markerText);
	assert.strictEqual(markerPatch.controls.keys.marker, 'KeyM');
	assert.strictEqual(markerPatch.gameplay.autosaveInterval, 900);
	const clearedMarker = S.defaults();
	clearedMarker.controls.keys.marker = null;
	assert.strictEqual(S.settingsFromPlx(S.applySettingsToPlx(makePlx('d2'), clearedMarker, 'd2')).controls.keys.marker, null,
		'a cleared marker binding round trips as unbound');
	// The native D2 writer/reader store the same key under [toggles], so a
	// launch rewrites it instead of dropping the imported binding.
	const playsaveSource = fs.readFileSync(path.join(__dirname, '..', '..', 'similar', 'main', 'playsave.cpp'), 'utf8');
	assert.ok(/TOGGLES_MARKER_KEY_SP "=%i\\n", PlayerCfg\.MarkerKey/.test(playsaveSource),
		'the native pilot writer emits the marker binding');
	assert.ok(/compare_nonterminated_name\(name, TOGGLES_MARKER_KEY_SP\)/.test(playsaveSource) ||
		/strcmp\(line, TOGGLES_MARKER_KEY_SP\)/.test(playsaveSource),
		'the native pilot reader restores the marker binding');
	// The native D2 thief flag is a bitmask, so the enabled value is 2.
	const thiefTwo = makePlx('d2').replace('\n[end]\n[graphics]', '\nthiefnoenergyweapons=2\n[end]\n[graphics]');
	assert.strictEqual(S.checkPilotFile('thief.plx', new Uint8Array(Buffer.from(thiefTwo, 'latin1')), 'd2'), 'plx');
	assert.strictEqual(S.settingsFromPlx(thiefTwo).gameplay.thiefNoEnergyWeapons, true, 'thief flag 2 imports as enabled');
	const thiefOut = S.applySettingsToPlx(makePlx('d2'), (() => {
		const t = S.defaults();
		t.gameplay.thiefNoEnergyWeapons = true;
		return t;
	})(), 'd2');
	assert.ok(/thiefnoenergyweapons=2\n/.test(thiefOut), 'the enabled thief flag exports as native value 2');
	// Native [weapon keys v2] rows are "1=0x..,0x..,0x.."; the C++ reader
	// splits the key from the value before scanning, so it must parse `line`
	// for the key rather than expecting it in `value`.
	assert.ok(/sscanf\(line, "%u", &weapon_text_key\)/.test(playsaveSource) &&
		/sscanf\(value, WEAPON_KEYv2_VALUE_TEXT/.test(playsaveSource),
		'the native weapon-key reader parses the split key and value');
	// The native mission-count readers validate before assigning, and the
	// writers cannot read past the fixed array.
	assert.ok(/const uint16_t levels\{swap/.test(playsaveSource) &&
		/levels > PlayerCfg\.HighestLevels\.size\(\)/.test(playsaveSource),
		'the D2 reader validates the count before storing it');
	assert.ok(/std::cmp_greater\(levels, PlayerCfg\.HighestLevels\.size\(\)\)/.test(playsaveSource),
		'the D1 reader validates the count against the array size');
	assert.strictEqual((playsaveSource.match(/std::min<std::size_t>\(PlayerCfg\.NHighestLevels, PlayerCfg\.HighestLevels\.size\(\)\)/g) || []).length, 2,
		'both pilot writers clamp the count to the array size');
	const infernoSource = fs.readFileSync(path.join(__dirname, '..', '..', 'similar', 'main', 'inferno.cpp'), 'utf8');
	assert.ok(/if \(read_web_pilot_plx\(\)\)\s*\n\s*write_player_file\(\);/.test(infernoSource),
		'a .plx-only first launch loads the import before creating the .plr');
	assert.ok(/if \(read_player_file\(\) == EZERO\)\s*\n\s*write_player_file\(\);/.test(infernoSource),
		'a rejected pilot is not rewritten on startup');

	// A desktop-style Deflate bundle imports through the supplied inflater, the
	// same path the browser takes with DecompressionStream.
	const zlib = require('zlib');
	const deflated = new Uint8Array(buildZip([
		{name: 'backup/desk.plr', data: PLR_D1, method: 8},
		{name: 'backup/descent.cfg', data: CFG, method: 8},
	]));
	const deflatedImport = await S.importPilot({indexedDB: idb, zip: Zip, now: 1, inflate: async (d) => new Uint8Array(zlib.inflateRawSync(d))},
		'd1', 'Zip Pilot', 'desktop.zip', deflated);
	assert.deepStrictEqual(deflatedImport.files, ['/home/web/.d1x-rebirth/zip_pilot.plr', '/home/web/.d1x-rebirth/descent.cfg']);
	assert.strictEqual(deflatedImport.settings.audio.musicVolume, 6, 'a deflated cfg inside a bundle refreshes the settings');

	// Rejections: wrong extension, empty file, bad magic, wrong .plx shape, a
	// bundle for the other game, a mixed-pilot pair, and over-size files.
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'notes.txt', PLR_D2), /\.zip bundle, or a \.plx \/ \.plr/);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'ace.plr', new Uint8Array(0)), /empty|too short/);
	const badMagic = new Uint8Array(64);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'ace.plr', badMagic), /bad header/);
	// Right magic and version, but far too short to hold the engine records: the
	// old validator accepted any 32-byte file with the shared header.
	const stunted = new Uint8Array(64);
	new DataView(stunted.buffer).setUint32(0, 0x44504c52, true);
	new DataView(stunted.buffer).setUint16(4, 24, true);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'ace.plr', stunted), /truncated|Descent 2 pilot/);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'ace.plx', new Uint8Array(Buffer.from('hello world'))), /missing option header/);
	const wrongGame = new Uint8Array(buildZip([
		{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 2, game: 'd1', callsign: 'Ace'})},
		{name: 'ace.plx', data: plxBytes},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'wrong.zip', wrongGame), /switch games/);
	const mixed = new Uint8Array(buildZip([
		{name: 'ace.plx', data: plxBytes},
		{name: 'bob.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'mixed.zip', mixed), /different pilots/);
	const wrongCallsign = new Uint8Array(buildZip([
		{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 2, game: 'd2', callsign: 'Ace'})},
		{name: 'bob.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'wrong-name.zip', wrongCallsign), /manifest|dxx-pilot\.json|do not match/);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'empty.zip', Zip.createZip([{name: 'readme.txt', data: 'hi'}])), /contains no \.plx or \.plr/);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'huge.plr', new Uint8Array(S.MAX_PILOT_BYTES + 1)), /pilot limit/);
	// A PLR that is long enough but has a file-controlled mission count is rejected.
	const hugeCount = new Uint8Array(PLR_D2);
	new DataView(hugeCount.buffer).setUint16(19, 9000, true);
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badcount.plr', hugeCount), /mission count/);
	// A D1 v6 file must include the saved-game block the native reader consumes.
	const v6 = plrBytes(472);
	new DataView(v6.buffer).setUint32(0, 0x44504c52, true);
	new DataView(v6.buffer).setUint16(4, 6, true);
	new DataView(v6.buffer).setUint16(6, 17, true);
	new DataView(v6.buffer).setInt32(8, 0, true);
	await assert.rejects(() => S.importPilot(deps, 'd1', 'Ace', 'old.plr', v6), /truncated/);
	const d1Legacy = (version, size) => {
		const b = plrBytes(size);
		const dv = new DataView(b.buffer);
		dv.setUint32(0, 0x44504c52, true);
		dv.setUint16(4, version, true);
		dv.setUint16(6, 17, true);
		dv.setInt32(8, 0, true);
		dv.setInt32(16, 1, true);
		return b;
	};
	const validV6 = d1Legacy(6, 20 + 10 * 174 + 4 * 35 + 350 + 2);
	assert.strictEqual(S.checkPilotFile('old.plr', validV6, 'd1'), 'plr', 'a complete legacy v6 pilot is accepted');
	// Native v4/v5 layouts (shareware macros / no highest-level table).
	assert.strictEqual(S.checkPilotFile('v4.plr', d1Legacy(4, 20 + 10 * 174 + 4 * 25 + 352), 'd1'), 'plr');
	assert.strictEqual(S.checkPilotFile('v5.plr', d1Legacy(5, 20 + 10 * 174 + 4 * 35 + 352), 'd1'), 'plr');
	// The native reader bounds-checks the mission count even for the layouts
	// that do not store a highest-level table.
	const v4HugeCount = d1Legacy(4, 20 + 10 * 174 + 4 * 25 + 352);
	new DataView(v4HugeCount.buffer).setInt32(8, 9000, true);
	assert.throws(() => S.checkPilotFile('v4bad.plr', v4HugeCount, 'd1'), /mission count/);
	// v7 has no saved-game array.  The native reader accepts exactly 472
	// (shareware) or 512 (registered) bytes at zero levels; a byte-long file
	// and the 513-byte guess are refused.
	const v7Shareware = d1Legacy(7, 472);
	v7Shareware[120 + 28] = S.SCANCODES.KeyF;
	v7Shareware[120 + 350] = 2;
	const v7Patch = S.settingsFromPlr(v7Shareware, 'd1');
	assert.strictEqual(v7Patch.controls.keys.flare, 'KeyF', 'v7 bindings are decoded');
	assert.strictEqual(v7Patch.controls.mouseEnabled, true);
	assert.strictEqual(S.checkPilotFile('v7.plr', v7Shareware, 'd1'), 'plr', 'the 472-byte shareware v7 layout is accepted');
	assert.strictEqual(S.checkPilotFile('v7r.plr', d1Legacy(7, 512), 'd1'), 'plr', 'the 512-byte registered v7 layout is accepted');
	assert.throws(() => S.checkPilotFile('v7bad.plr', d1Legacy(7, 513), 'd1'), /unexpected size/);
	assert.throws(() => S.checkPilotFile('v8bad.plr', d1Legacy(8, 513), 'd1'), /unexpected size/);
	// The native reader uses a signed short for these version fields, so a
	// file-controlled 0x8000 is -32768 and must be rejected.
	const v7Signed = d1Legacy(7, 472);
	new DataView(v7Signed.buffer).setUint16(4, 0x8000, true);
	assert.throws(() => S.checkPilotFile('v7signed.plr', v7Signed, 'd1'), /unsupported save version/);
	const v7SignedStruct = d1Legacy(7, 472);
	new DataView(v7SignedStruct.buffer).setUint16(6, 0x8000, true);
	assert.throws(() => S.checkPilotFile('v7struct.plr', v7SignedStruct, 'd1'), /unsupported player version/);
	// A D2 v24 file must end exactly after its final record.
	const d2Extra = new Uint8Array(PLR_D2.length + 1);
	d2Extra.set(PLR_D2);
	assert.throws(() => S.checkPilotFile('d2extra.plr', d2Extra, 'd2'), /trailing data/);
	// A big-endian v24 file stores the version and mission count most
	// significant byte first; the native reader swaps both.
	const d2BigEndian = new Uint8Array(PLR_D2);
	d2BigEndian[4] = 0x00; d2BigEndian[5] = 0x18;	// 24, big-endian
	d2BigEndian[19] = 0x00; d2BigEndian[20] = 0x01;	// one mission, big-endian
	const beInfo = S.inspectPlr(d2BigEndian, 'd2');
	assert.strictEqual(beInfo.version, 24);
	assert.strictEqual(beInfo.levels, 1, 'the swapped mission count is used for the layout');
	assert.strictEqual(S.checkPilotFile('be.plr', d2BigEndian, 'd2'), 'plr');
	const bePatched = S.applySettingsToPlr(d2BigEndian, full, 'd2');
	assert.strictEqual(bePatched[beInfo.keyboard + 28], S.SCANCODES.KeyG, 'a big-endian pilot is patched at the swapped offsets');
	assert.strictEqual(S.inspectPlr(bePatched, 'd2').levels, 1, 'the mission count survives export');
	// The v23/v24 lifetime checksum is validated in both byte orders before a
	// pilot is accepted; a damaged record is the "Lifetime kill error" the
	// native reader refuses.
	{
		const d2Info = S.inspectPlr(PLR_D2, 'd2');
		const lifetime = d2Info.order + 22 + 8;
		const damaged = new Uint8Array(PLR_D2);
		new DataView(damaged.buffer).setUint32(lifetime + 8, 1, true);
		assert.throws(() => S.checkPilotFile('badchecksum.plr', damaged, 'd2'), /Lifetime kill checksum/);
		const stats = new Uint8Array(PLR_D2);
		const statsView = new DataView(stats.buffer);
		statsView.setInt32(lifetime, 7, true);
		statsView.setInt32(lifetime + 4, 11, true);
		statsView.setUint32(lifetime + 8, lifetimeChecksum(7, 11) >>> 0, true);
		assert.strictEqual(S.checkPilotFile('stats.plr', stats, 'd2'), 'plr',
			'a matching little-endian lifetime checksum is accepted');
		const beStats = new Uint8Array(stats);
		beStats[4] = 0x00; beStats[5] = 0x18;	// 24, big-endian
		beStats[19] = 0x00; beStats[20] = 0x01;	// one mission, big-endian
		const beView = new DataView(beStats.buffer);
		beView.setInt32(lifetime, 7, false);
		beView.setInt32(lifetime + 4, 11, false);
		beView.setUint32(lifetime + 8, lifetimeChecksum(7, 11) >>> 0, false);
		assert.strictEqual(S.checkPilotFile('bestats.plr', beStats, 'd2'), 'plr',
			'a matching big-endian lifetime checksum is accepted');
		beView.setUint32(lifetime + 8, 0, false);
		assert.throws(() => S.checkPilotFile('badbechecksum.plr', beStats, 'd2'), /Lifetime kill checksum/);
		const damagedZip = new Uint8Array(buildZip([{name: 'ace.plr', data: damaged}]));
		await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badchecksum.zip', damagedZip),
			/Lifetime kill checksum/, 'a ZIP bundle with a damaged checksum is rejected');
		// A rejected import leaves the stored records untouched.
		const guardIdb = makeIdbfs();
		guardIdb.seed('/home/web/.d2x-rebirth/ace.plr', PLR_D2);
		await assert.rejects(() => S.importPilot(Object.assign({}, deps, {indexedDB: guardIdb}),
			'd2', 'Ace', 'bad.plr', damaged), /Lifetime kill checksum/);
		assert.strictEqual(Buffer.from(guardIdb.bytes('/home/web/.d2x-rebirth/ace.plr')).toString('latin1'),
			Buffer.from(PLR_D2).toString('latin1'), 'a rejected import does not rewrite the existing pilot');
	}
	// Importing a legacy v7 pilot keeps its bindings through the next launch.
	const v7Import = await S.importPilot(deps, 'd1', 'V7 Pilot', 'v7.plr', v7Shareware);
	assert.deepStrictEqual(v7Import.files, ['/home/web/.d1x-rebirth/v7_pilot.plr']);
	const mergedV7 = S.merge(S.defaults(), v7Import.settings);
	assert.strictEqual(mergedV7.controls.keys.flare, 'KeyF', 'the imported v7 binding survives the shell merge');
	assert.strictEqual(S.toEngine(mergedV7, 'd1').kb28, S.SCANCODES.KeyF, 'and reaches the engine payload');
	// A populated legacy save slot makes the native reader throw, so the import
	// must refuse it before writing anything.
	const populated = d1Legacy(6, 20 + 10 * 174 + 4 * 35 + 352);
	populated[20] = 65;
	await assert.rejects(() => S.importPilot(deps, 'd1', 'Ace', 'saves.plr', populated), /old-format saved game/);
	// A .plx with a section unfinished after a [end] is rejected.
	const unfinished = new Uint8Array(Buffer.from('[D2X OPTIONS]\n[keyboard]\nsensitivity0=8\n[end]\n[joystick]\nsensitivity0=1\n', 'latin1'));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'cut.plx', unfinished), /unfinished|truncated/);
	const afterEnd = new Uint8Array(Buffer.from(makePlx('d2') + 'stray=1\n', 'latin1'));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'stray.plx', afterEnd), /after its final \[end\]/);
	// A bundle's descent.cfg and manifest version are validated before any write.
	const badCfg = new Uint8Array(buildZip([
		{name: 'ace.plr', data: PLR_D2},
		{name: 'descent.cfg', data: new Uint8Array(Buffer.from('not a config\n'))},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badcfg.zip', badCfg), /descent\.cfg/);
	const badVersion = new Uint8Array(buildZip([
		{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 'two', game: 'd2', callsign: 'Ace'})},
		{name: 'ace.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badver.zip', badVersion), /not a DXX pilot bundle/);
	const badShell = new Uint8Array(buildZip([
		{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 2, game: 'd2', callsign: 'Ace',
			shell: {smoothMs: 'fast'}})},
		{name: 'ace.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badshell.zip', badShell), /invalid smoothing preference/);
	const badLaunch = new Uint8Array(buildZip([
		{name: 'dxx-pilot.json', data: JSON.stringify({format: S.BUNDLE_FORMAT, version: 2, game: 'd2', callsign: 'Ace',
			shell: {launchFullscreen: 'yes'}})},
		{name: 'ace.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badlaunch.zip', badLaunch), /invalid launch preference/);
	// Ambiguous archives and malformed recognised values are refused before any
	// bytes reach IDBFS.
	const duplicates = new Uint8Array(buildZip([
		{name: 'a/ace.plr', data: PLR_D2},
		{name: 'b/ace.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'dup.zip', duplicates), /more than one ace\.plr/);
	const duplicateCfg = new Uint8Array(buildZip([
		{name: 'one/descent.cfg', data: cfgBytes},
		{name: 'two/descent.cfg', data: cfgBytes},
		{name: 'ace.plr', data: PLR_D2},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'dupcfg.zip', duplicateCfg), /more than one descent\.cfg/);
	const badFlightsim = new Uint8Array(Buffer.from(makePlx('d2').replace('flightsim=1', 'flightsim=not-a-boolean'), 'latin1'));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badvalue.plx', badFlightsim), /invalid mouse value/);
	const badToggle = new Uint8Array(Buffer.from(makePlx('d2', {multiPing: true}).replace('multipinghud=1', 'multipinghud=7'), 'latin1'));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badtoggle.plx', badToggle), /invalid toggles value/);
	const badCfgValue = new Uint8Array(buildZip([
		{name: 'ace.plr', data: PLR_D2},
		{name: 'descent.cfg', data: new Uint8Array(Buffer.from('DigiVolume=99\nMusicVolume=2\nVSync=0\n'))},
	]));
	await assert.rejects(() => S.importPilot(deps, 'd2', 'Ace', 'badcfgval.zip', badCfgValue), /out-of-range value for DigiVolume/);
	// A rejection never opens the IDBFS write transaction or changes shell state.
	const fresh = makeIdbfs();
	await assert.rejects(() => S.importPilot({indexedDB: fresh, zip: Zip, now: 1}, 'd2', 'Ace', 'badcfg2.zip', badCfg), /descent\.cfg/);
	assert.strictEqual(fresh.versions.size, 0, 'a rejected import writes nothing to IndexedDB');
	for (const [name, bytes, pattern] of [['badvalue.plx', badFlightsim, /invalid mouse value/],
		['dup.zip', duplicates, /more than one ace\.plr/], ['badcfgval.zip', badCfgValue, /out-of-range/],
		['badshell.zip', badShell, /invalid smoothing preference/], ['badlaunch.zip', badLaunch, /invalid launch preference/]]) {
		const probe = makeIdbfs();
		await assert.rejects(() => S.importPilot({indexedDB: probe, zip: Zip, now: 1}, 'd2', 'Ace', name, bytes), pattern);
		assert.strictEqual(probe.versions.size, 0, name + ' rejection leaves IndexedDB untouched');
	}

	// IDBFS: the writer opens version 21, stores Date timestamps, and creates the
	// parent directory records the real runtime needs before files.
	const record = idb.record('/home/web/.d2x-rebirth/only_plx.plx');
	assert.strictEqual(idb.versions.get('/home/web'), S.IDBFS_VERSION, 'IDBFS is opened at version 21');
	assert.ok(record.timestamp instanceof Date, 'file records use Date timestamps');
	assert.strictEqual(record.mode, 0o100644);
	const dir = idb.record('/home/web/.d2x-rebirth');
	assert.ok(dir && dir.timestamp instanceof Date && dir.mode === 0o040755, 'parent directory records exist');
	assert.strictEqual(dir.contents, undefined, 'directory records carry no contents');

	const DxxBrowser = require('./play/browser.js');
	assert.strictEqual(DxxBrowser.formatRtt, undefined);
	assert.strictEqual(DxxBrowser.measureRtt, undefined);
}

// A real engine-written .plx: [D1X Options] / [D2X OPTIONS], [keyboard], and
// every section write_player_dxx emits.
function makePlx(game, opts) {
	const o = opts || {};
	const lines = [game === 'd1' ? '[D1X Options]' : '[D2X OPTIONS]'];
	lines.push('[keyboard]');
	const sens = o.sens || [8, 8, 8, 8, 8];
	sens.forEach((v, i) => lines.push('sensitivity' + i + '=' + v));
	lines.push('[end]', '[joystick]');
	const jsens = o.joSens || [8, 8, 8, 8, 8, 8];
	jsens.forEach((v, i) => lines.push('sensitivity' + i + '=' + v));
	const jdead = o.joDead || [4, 4, 4, 4, 4, 4];
	jdead.forEach((v, i) => lines.push('deadzone' + i + '=' + v));
	const jlin = o.joLinear || [0, 0, 0, 0, 0, 0];
	jlin.forEach((v, i) => lines.push('linearity' + i + '=' + v));
	const jspeed = o.joSpeed || [16, 16, 16, 16, 16, 16];
	jspeed.forEach((v, i) => lines.push('speed' + i + '=' + v));
	lines.push('[end]', '[mouse]');
	lines.push('flightsim=' + (o.mouseFlightSim === false ? 0 : 1));
	const msens = o.mouseSens || [8, 8, 8, 8, 8, 8];
	msens.forEach((v, i) => lines.push('sensitivity' + i + '=' + v));
	const overrun = o.overrun || [0, 0, 0, 0, 0, 0];
	overrun.forEach((v, i) => lines.push('overrun' + i + '=' + v));
	lines.push('fsdead=' + (o.mouseDead === undefined ? 6 : o.mouseDead), 'fsindi=' + (o.mouseFSIndicator === false ? 0 : 1), '[end]');
	lines.push('[weapon keys v2]');
	const weapons = o.weapons || {1: 0x02, 2: 0x03};
	for (const k of ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']) {
		const triple = (o.weaponRows && o.weaponRows[k]) || [weapons[k] === undefined ? 0xff : weapons[k], 0xff, 0xff];
		lines.push(k + '=' + triple.map((v) => '0x' + Number(v).toString(16)).join(','));
	}
	lines.push('[end]', '[cockpit]');
	if (o.hud !== undefined) lines.push('hud=' + o.hud);
	if (o.cockpit !== undefined) lines.push('mode=' + o.cockpit);
	if (o.reticle !== undefined) lines.push('rettype=' + o.reticle);
	lines.push('retrgba=' + (o.retrgba || '0,32,0,0'));
	if (o.reticleSize !== undefined) lines.push('retsize=' + o.reticleSize);
	lines.push('[end]', '[toggles]');
	if (o.multiPing) lines.push('multipinghud=1');
	if (o.autoSelect !== undefined) lines.push('nofireautoselect=' + o.autoSelect);
	if (o.cycleAutoSelect) lines.push('cycleautoselectonly=1');
	lines.push('[end]', '[graphics]', '[end]', '[plx version]', 'plx version=0.61.0', '[end]', '[end]', '');
	return lines.join('\n');
}

function plrBytes(size) {
	const b = new Uint8Array(size);
	new DataView(b.buffer).setUint32(0, 0x44504c52, true);	// "RLPD"
	return b;
}

// D1 v8 (registered) layout: 20-byte header, hli[levels], ten 174-byte
// saved-game records, four 35-byte macros, Keyboard[50], Joystick[50],
// obsolete[150], Mouse[50], Cyberman[50], ControlType, average joystick
// sensitivity.  Offsets match similar/main/playsave.cpp read_player_file.
function makeD1Plr(opts) {
	const o = opts || {};
	const levels = o.levels === undefined ? 0 : o.levels;
	const macros = o.registered === false ? 25 : 35;
	const savedGames = 10 * 174;
	const keyboardSize = 50;
	const joystickSize = 50;
	const obsoleteSize = 3 * 50;
	const mouseSize = 50;
	const cybermanSize = 50;
	const kb = 20 + 10 * levels + savedGames + 4 * macros;
	const mouse = kb + keyboardSize + joystickSize + obsoleteSize;
	const size = mouse + mouseSize + cybermanSize + 2;
	const b = plrBytes(size);
	const dv = new DataView(b.buffer);
	dv.setUint16(4, 8, true);
	dv.setUint16(6, 17, true);
	dv.setInt32(8, levels, true);
	dv.setInt32(16, o.autoLeveling === false ? 0 : 1, true);
	const keys = o.keys || {};
	for (const k of Object.keys(keys)) b[kb + Number(k)] = keys[k];
	const joystick = kb + keyboardSize;
	for (let i = 0; i < joystickSize; i++) b[joystick + i] = 0xff;
	for (const i of [14, 16, 18, 20, 22, 24]) b[joystick + i] = 0;
	b[joystick + 13] = 1;
	b[joystick + 15] = 0;
	const joy = o.joystick || {};
	for (const k of Object.keys(joy)) b[joystick + Number(k)] = joy[k];
	// A real pilot leaves unbound mouse slots at 0xff and stores 0 in every
	// axis-invert slot; bound buttons and axes are then written over this.
	for (let i = 0; i < mouseSize; i++) b[mouse + i] = 0xff;
	for (const i of [14, 16, 18, 20, 22, 24]) b[mouse + i] = 0;
	for (const i of [13, 15]) b[mouse + i] = i === 13 ? 1 : 0;
	const mb = o.mouse || {};
	for (const k of Object.keys(mb)) b[mouse + Number(k)] = mb[k];
	b[mouse + mouseSize + cybermanSize] = o.control === undefined ? 0 : o.control;
	return b;
}

// D2 v24 layout: 21-byte header (through the mission count), hli[levels],
// four 35-byte macros, Keyboard[60], Joystick[60], obsolete[180], Mouse[60],
// Cyberman[60], Winjoy[60], ControlType DOS/Windows/avg-joy, weapon order[22],
// two cockpit views, lifetime stats, guidebot name, joystick name.
function makeD2Plr(opts) {
	const o = opts || {};
	const levels = o.levels === undefined ? 0 : o.levels;
	const kb = 21 + 10 * levels + 140;
	const mouse = kb + 60 + 60 + 180;
	const control = mouse + 60 + 60 + 60;
	const tail = control + 3 + 22 + 8 + 12;
	const b = plrBytes(tail + 2);
	const dv = new DataView(b.buffer);
	dv.setUint16(4, 24, true);
	dv.setUint16(19, levels, true);
	b[12] = 1;	// ReticleOn
	b[13] = o.cockpit === undefined ? 0 : o.cockpit;
	b[15] = o.missile === undefined ? 1 : o.missile;
	b[16] = o.headlight === undefined ? 1 : o.headlight;
	b[11] = o.autoLeveling === false ? 0 : 1;
	const keys = o.keys || {};
	for (const k of Object.keys(keys)) b[kb + Number(k)] = keys[k];
	const joystick = kb + 60;
	for (let i = 0; i < 60; i++) b[joystick + i] = 0xff;
	for (const i of [14, 16, 18, 20, 22, 24]) b[joystick + i] = 0;
	b[joystick + 13] = 1;
	b[joystick + 15] = 0;
	const joy = o.joystick || {};
	for (const k of Object.keys(joy)) b[joystick + Number(k)] = joy[k];
	for (let i = 0; i < 60; i++) b[mouse + i] = 0xff;
	for (const i of [14, 16, 18, 20, 22, 24]) b[mouse + i] = 0;
	for (const i of [13, 15]) b[mouse + i] = i === 13 ? 1 : 0;
	const mb = o.mouse || {};
	for (const k of Object.keys(mb)) b[mouse + Number(k)] = mb[k];
	b[control] = o.control === undefined ? 0 : o.control;
	b[control + 1] = 0;
	b[control + 2] = 8;
	return b;
}

// Mirrors get_lifetime_checksum in similar/main/playsave.cpp.
function lifetimeChecksum(a, b) {
	let num = (a << 8) ^ b;
	num ^= (a | b);
	num = Math.imul(num, num >> 2);
	return num | 0;
}

// Minimal Emscripten-IDBFS-shaped IndexedDB: one database per mount directory
// ('/home/web'), object store FILE_DATA keyed by full path, records
// {timestamp, mode, contents}.
function makeIdbfs() {
	const dbs = new Map();
	const versions = new Map();
	const dbName = (path) => {
		const seg = path.split('/');
		return '/' + seg[1] + '/' + seg[2];
	};
	const storeFor = (name) => {
		if (!dbs.has(name))
			dbs.set(name, new Map());
		return dbs.get(name);
	};
	const isRecord = (v) => v && typeof v === 'object' && 'timestamp' in v && 'mode' in v;
	// The shell-mode tests run settings.js in a vm context, whose Date is a
	// different intrinsic than this file's; recognise both as Date values.
	const isDate = (v) => v instanceof Date || Object.prototype.toString.call(v) === '[object Date]';
	return {
		seed(path, bytes) {
			storeFor(dbName(path)).set(path, {timestamp: new Date(1700000000000), mode: 0o100644, contents: bytes});
		},
		has(path) {
			return storeFor(dbName(path)).has(path);
		},
		bytes(path) {
			const r = storeFor(dbName(path)).get(path);
			return r && r.contents;
		},
		record(path) {
			return storeFor(dbName(path)).get(path);
		},
		versions,
		open(name, version) {
			// The real IDBFS opens version 21; a lower version would upgrade and
			// lose the schema the engine depends on.
			if (version !== 21)
				throw new Error('IDBFS must open version 21, got ' + version);
			versions.set(name, version);
			const request = {};
			setImmediate(() => {
				const store = storeFor(name);
				request.result = {
					objectStoreNames: {contains: (s) => s === 'FILE_DATA'},
					close() {},
					transaction() {
						const tx = {};
						tx.objectStore = () => ({
							get(key) {
								const r = {};
								setImmediate(() => {
									const value = store.get(key);
									if (value !== undefined)
										r.result = value;
									if (r.onsuccess)
										r.onsuccess();
								});
								return r;
							},
							// Match Emscripten's IDBFS record shape: Date timestamps,
							// directory records before their files, and no numeric
							// timestamps (reconcile calls getTime() on them).
							put(value, key) {
								if (!isRecord(value) || !isDate(value.timestamp))
									throw new Error('IDBFS record for ' + key + ' must use a Date timestamp');
								if (value.contents !== undefined) {
									let i = key.lastIndexOf('/');
									while (i > '/home/web'.length) {
										const parent = key.slice(0, i);
										if (!store.has(parent))
											throw new Error('IDBFS file ' + key + ' was written before directory ' + parent);
										i = key.lastIndexOf('/', i - 1);
									}
								} else if (value.mode !== 0o040755)
									throw new Error('IDBFS directory ' + key + ' has mode ' + value.mode);
								store.set(key, value);
							},
							delete(key) { store.delete(key); },
						});
						setImmediate(() => setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); }));
						return tx;
					},
				};
				if (request.onsuccess)
					request.onsuccess();
			});
			return request;
		},
	};
}

const bodyClasses = new Set();
// ---- DOM stub ----
class El {
	constructor(id) {
		this.id = id; this.style = {setProperty(name, value) { this[name] = value; }}; this.dataset = {}; this.children = []; this.parent = null; this.listeners = {};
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
	'.set-tab': ['graphics', 'audio', 'controls', 'hud', 'network', 'pilot'].map((t) => mkTab('set-tab-', 'tab', t)),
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
const SW = {shareware: {d1: mk('d1', ['descent.hog', 'descent.pig']), d2: mk('d2', ['d2demo.hog', 'd2demo.ham', 'd2demo.pig'])}, game_base: '/game',
	rooms: {d2: {browser_retail: true, modes: ['anarchy', 'team_anarchy', 'capture_flag']}}};
const storeMap = new Map();
const docListeners = {};
const doc = {
	title: '', getElementById: el, createElement: (t) => Object.assign(new El('new-' + Math.random()), {tag: t}),
	querySelectorAll: (sel) => (lists[sel] ? lists[sel] : queryAll(allRoots(), sel)), addEventListener: (n, f) => { docListeners[n] = f; },
	body: Object.assign(el('body'), {classList: {add: (c) => { bodyClasses.add(c); calls.push('body+' + c); }, remove: (c) => { bodyClasses.delete(c); },
		toggle: (c, on) => on ? bodyClasses.add(c) : bodyClasses.delete(c), contains: (c) => bodyClasses.has(c)}}),
};
// The tab's session store: a booted room's host token lives here.
const sessionMap = new Map();
const sandbox = {
	document: doc, console, setTimeout: (fn, ms) => ms >= 15000 ? setTimeout(fn, ms).unref() : setTimeout(fn, ms),
	clearTimeout, performance: {now: () => 0},
	URLSearchParams, location: {search: '?game=d2', pathname: '/play/', hash: '', protocol: 'https:', host: 'play.test',
		reload: () => calls.push('reload'), assign: (u) => calls.push('assign:' + u)},
	localStorage: {getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v))},
	sessionStorage: {getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null), setItem: (k, v) => sessionMap.set(k, String(v)),
		removeItem: (k) => sessionMap.delete(k)},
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
sandbox.confirm = () => true;
sandbox.window.fetch = sandbox.fetch;
const winListeners = {};
const windowHandlers = new Map();
sandbox.addEventListener = (name, fn) => {
	if (!windowHandlers.has(name)) {
		windowHandlers.set(name, new Set());
		winListeners[name] = (...args) => {
			for (const handler of windowHandlers.get(name))
				handler(...args);
		};
	}
	windowHandlers.get(name).add(fn);
};
sandbox.removeEventListener = (name, fn) => { windowHandlers.get(name)?.delete(fn); };
vm.createContext(sandbox);
const SHELL_FILES = ['missions.js', 'map_parser.js', 'map_preview.js', 'zip.js', 'shareware.js', 'vote.js', 'browser.js', 'replay.js', 'settings.js'];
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

// Replays UI: list a recorded match, load it into the in-page player, switch
// Follow-Cam, seek, and close.  Everything runs against the stub DOM; no
// browser, canvas, pointer lock, fullscreen or audio is touched.
async function replayShellChecks() {
	const entry = {
		id: '20261208T120000Z-d2-1-abcdef12', game: 'd2', mission: 'd2', mission_title: 'Test Mine',
		level: 1, mode: 'anarchy', started_at: '2026-12-08T12:00:00Z', duration_ms: 60000,
		download_url: '/api/replays/20261208T120000Z-d2-1-abcdef12',
		scoreboard: [{callsign: 'Alpha', score: 5}], players: [{callsign: 'Alpha', score: 5}],
	};
	const original = sandbox.fetch;
	sandbox.fetch = async function (u, init) {
		if (String(u).startsWith('/api/replays?'))
			return {ok: true, json: async () => ({replays: [entry], total: 1})};
		if (String(u) === entry.download_url)
			return {ok: true, arrayBuffer: async () => makeReplay().buffer};
		return original(u, init);
	};
	try {
		await sandbox.DxxShell.loadReplays();
		assert.strictEqual(el('replays-body').children.length, 1, 'Replays lists the recorded match');
		assert.ok(el('replays-body').children[0].children[1].text.includes('Test Mine'), 'the map and level are shown');
		assert.strictEqual(el('replays-body').children[0].children[4].text, '1:00', 'the duration is shown');
		await sandbox.DxxShell.watchReplayEntry(entry);
		assert.strictEqual(el('replay-player').hidden, false, 'Watch opens the replay player');
		assert.ok(sandbox.DxxShell.replayPlayer(), 'the player state machine is active');
		assert.ok(el('replay-follow').children.length >= 2, 'Follow-Cam offers every recorded player');
		assert.ok(el('replay-bookmarks').children.length >= 1, 'kill bookmarks are listed');
		assert.strictEqual(el('replay-duration').textContent, '0:02', 'the timeline is bounded by the replay duration');
		sandbox.DxxShell.replayPlayer().setSpeed(4);
		sandbox.DxxShell.replayPlayer().seek(1000);
		assert.strictEqual(sandbox.DxxShell.replayPlayer().speed, 4, 'speed control applied');
		assert.strictEqual(sandbox.DxxShell.replayPlayer().time, 1000, 'timeline scrubbing applied');
		sandbox.DxxShell.closeReplayPlayer();
		assert.strictEqual(el('replay-player').hidden, true, 'the replay player closes');
	} finally {
		sandbox.fetch = original;
	}
}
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
const findKeyAlt = (action) => el('key-body').children
	.map((tr) => tr.children[2].children[0]).find((x) => x && x.dataset.action === action);
const keyAltButton = (action) => {
	const b = findKeyAlt(action);
	assert.ok(b, 'alternate key button for ' + action);
	return b;
};
const press = (code) => {
	const ev = {code, key: code, prevented: false, preventDefault() { this.prevented = true; }, stopPropagation() {}};
	docListeners.keydown(ev);
	return ev;
};
const activeProfileKey = () => 'dxx.settings:' + (storeMap.get('dxx.game') || 'd2') + ':' +
	sandbox.DxxSettings.pilotFileBase(storeMap.get('dxx.callsign') || '');
const saved = () => JSON.parse(storeMap.get(activeProfileKey()));
// Join button of the row for a server name in the server table.
const joinOf = (name) => {
	const row = el('server-body').children.find((tr) => tr.children.length === 5 && tr.children[0].text === name);
	assert.ok(row, 'server row ' + name);
	return row.children[4].children[0];
};

// ---- P7-06 fixtures: compiled level bytes and a DHF HOG around them ----
class ByteWriter {
	constructor() { this.out = []; }
	u8(v) { this.out.push(v & 0xff); return this; }
	u16(v) { this.out.push(v & 0xff, (v >>> 8) & 0xff); return this; }
	i16(v) { return this.u16(v & 0xffff); }
	i32(v) { this.u8(v); this.u8(v >>> 8); this.u8(v >>> 16); this.u8(v >>> 24); return this; }
	pad(n, v = 0) { for (let i = 0; i < n; i++) this.u8(v); return this; }
	ascii(text, n) { for (let i = 0; i < n; i++) this.u8(i < text.length ? text.charCodeAt(i) : 0); return this; }
	buffer() { return Buffer.from(this.out); }
	get length() { return this.out.length; }
}

// Builds a real compiled level in the layout similar/main/gamemine.cpp and
// similar/main/gamesave.cpp read: header, mine geometry, then the game-data
// section with the object and wall tables.
function buildLevel(options) {
	const o = options || {};
	const game = o.game === 'd1' ? 'd1' : 'd2';
	const version = o.version || (game === 'd1' ? 1 : 7);
	const newFormat = o.oldFormat !== true;
	const segments = o.segments || 2;
	const players = o.players === undefined ? 8 : o.players;
	const powerupIds = o.powerupIds || (game === 'd1' ? [3, 23, 25] : [13, 23, 25, 36]);
	const withReactor = o.reactor !== false;
	const withWalls = o.walls !== false;
	const vertices = [];
	for (let s = 0; s < segments; s++) {
		const cx = s * 20;
		vertices.push(
			[cx, 0, 0], [cx + 20, 0, 0], [cx + 20, 0, 20], [cx, 0, 20],
			[cx, 20, 0], [cx + 20, 20, 0], [cx + 20, 20, 20], [cx, 20, 20]);
	}
	const mine = new ByteWriter();
	mine.u8(0);
	if (newFormat) {
		mine.u16(vertices.length);
		mine.u16(segments);
	} else {
		// Descent 1 shareware .sdl: 32-bit counts and no per-segment masks.
		mine.i32(vertices.length);
		mine.i32(segments);
	}
	for (const v of vertices) {
		mine.i32(v[0] * 65536);
		mine.i32(v[1] * 65536);
		mine.i32(v[2] * 65536);
	}
	for (let s = 0; s < segments; s++) {
		const children = [0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff];
		let special = 0;
		if (s === 0) {
			special = 1;	// energy center
			if (segments > 1)
				children[4] = 1;
		} else
			children[5] = 0xfffe;	// exit tunnel
		const walls = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
		if (withWalls && s === 0)
			walls[0] = 0;
		let mask = 0;
		for (let side = 0; side < 6; side++)
			if (children[side] !== 0xffff)
				mask |= 1 << side;
		if (special)
			mask |= 0x40;
		if (newFormat)
			mine.u8(mask);
		const specialBytes = () => {
			mine.u8(special);
			mine.u8(0xff);
			mine.i16(-1);
		};
		const writeChildren = () => {
			for (let side = 0; side < 6; side++)
				if (!newFormat || (mask & (1 << side)))
					mine.u16(children[side]);
		};
		const writeVerts = () => {
			for (let v = 0; v < 8; v++)
				mine.u16(s * 8 + v);
		};
		if (version === 5) {
			if (mask & 0x40)
				specialBytes();
			writeVerts();
			writeChildren();
		} else {
			writeChildren();
			writeVerts();
			if (version <= 1 && (!newFormat || (mask & 0x40)))
				specialBytes();
		}
		if (version <= 5)
			mine.u16(0);	// static light
		let wallMask = 0;
		for (let side = 0; side < 6; side++)
			if (walls[side] !== 0xff)
				wallMask |= 1 << side;
		if (newFormat)
			mine.u8(wallMask);
		for (let side = 0; side < 6; side++)
			if (!newFormat || (wallMask & (1 << side)))
				mine.u8(walls[side]);
		for (let side = 0; side < 6; side++) {
			if (children[side] === 0xffff || walls[side] !== 0xff) {
				mine.u16(1 | 0x8000);	// a texture plus an overlay
				mine.u16(2);
				mine.pad(24);
			}
		}
	}
	if (version > 5) {
		for (let s = 0; s < segments; s++) {
			mine.u8(s === 0 ? 1 : 0);
			mine.u8(0xff);
			mine.u8(0xff);
			mine.u8(0);
			mine.i32(0);
		}
	}

	const objects = [];
	for (let i = 0; i < players; i++)
		objects.push({type: 4, id: i % 8, segnum: i % segments, pos: [i * 2, 0, 0]});
	for (const id of powerupIds)
		objects.push({type: 7, id: id, segnum: 1 % segments, pos: [5, 0, 5]});
	if (withReactor)
		objects.push({type: 9, id: 0, segnum: 0, pos: [10, 0, 10]});
	const objectRecord = new ByteWriter();
	for (const obj of objects) {
		objectRecord.u8(obj.type);
		objectRecord.u8(obj.id);
		objectRecord.u8(0);	// control
		objectRecord.u8(0);	// movement
		objectRecord.u8(0);	// render
		objectRecord.u8(0);
		objectRecord.u16(obj.segnum);
		objectRecord.i32(obj.pos[0] * 65536);
		objectRecord.i32(obj.pos[1] * 65536);
		objectRecord.i32(obj.pos[2] * 65536);
		objectRecord.pad(36);	// orientation
		objectRecord.i32(65536);	// size
		objectRecord.i32(0);	// shields
		objectRecord.pad(12);	// last position
		objectRecord.u8(0);
		objectRecord.u8(0);
		objectRecord.u8(0);
	}
	const walls = new ByteWriter();
	const wallCount = withWalls ? 1 : 0;
	if (withWalls) {
		// The v20+ wall record (similar/main/wall.cpp): the segment is
		// sign-extended to 32 bits, the side follows it, then hit points,
		// linked wall and a 2-byte pad, with the type at offset 16.
		walls.i32(0);	// segment
		walls.u8(0);	// side
		walls.pad(3);
		walls.i32(0);	// hit points
		walls.u16(0xffff);	// linked wall
		walls.pad(2);
		walls.u8(2);	// WALL_DOOR
		walls.u8(0);	// flags
		walls.u8(0);	// state
		walls.u8(0xff);	// trigger
		walls.u8(0xff);	// clip
		walls.u8(1);	// keys
		walls.u16(0xffff);	// controlling trigger
		walls.u8(0);	// cloak value
		walls.pad(1);
	}

	const gameData = new ByteWriter();
	gameData.u16(0x6705);
	gameData.u16(game === 'd1' ? 25 : 31);
	gameData.pad(31);
	const objectEntry = gameData.length;
	gameData.i32(0);
	gameData.i32(objects.length);
	gameData.i32(79);
	const wallEntry = gameData.length;
	gameData.i32(0);
	gameData.i32(wallCount);
	gameData.i32(24);
	gameData.i32(-1); gameData.i32(0); gameData.i32(16);	// active doors
	gameData.i32(-1); gameData.i32(0); gameData.i32(0);		// triggers
	gameData.i32(-1); gameData.i32(0); gameData.i32(0);		// links
	gameData.i32(-1); gameData.i32(0); gameData.i32(42);	// control center triggers
	gameData.i32(-1); gameData.i32(0); gameData.i32(8);		// robot centers
	const objectOffset = 20 + mine.length + gameData.length;
	const wallOffset = objectOffset + objectRecord.length;
	const gd = gameData.buffer();
	gd.writeInt32LE(objectOffset, objectEntry);
	gd.writeInt32LE(wallOffset, wallEntry);
	const header = new ByteWriter();
	header.ascii('LVLP', 4);
	header.i32(version);
	header.i32(20);
	header.i32(20 + mine.length);
	header.i32(0);	// the D1-era hostage text offset keeps the header 20 bytes
	return Buffer.concat([header.buffer(), mine.buffer(), gd, objectRecord.buffer(), walls.buffer()]);
}

function buildHog(files) {
	const parts = [Buffer.from('DHF', 'ascii')];
	for (const file of files) {
		const name = Buffer.alloc(13);
		name.write(file.name.slice(0, 12), 'ascii');
		const size = Buffer.alloc(4);
		size.writeUInt32LE(file.data.length);
		parts.push(name, size, file.data);
	}
	return Buffer.concat(parts);
}

// Minimal IndexedDB for the engine's IDBFS `/data` mount: one database, one
// FILE_DATA store, records shaped like Emscripten's {timestamp, mode, contents}.
function makeDataIdb() {
	const files = new Map();
	return {
		files: files,
		seed(path, bytes) { files.set(path, {timestamp: new Date(0), mode: 0o100644, contents: bytes}); },
		open(name, version) {
			if (version !== 21)
				throw new Error('IDBFS must open version 21, got ' + version);
			const request = {};
			setImmediate(() => {
				request.result = {
					objectStoreNames: {contains: (s) => s === 'FILE_DATA'},
					close() {},
					transaction() {
						const tx = {};
						tx.objectStore = () => ({
							get(key) {
								const r = {};
								setImmediate(() => {
									if (files.has(key))
										r.result = files.get(key);
									if (r.onsuccess)
										r.onsuccess();
								});
								return r;
							},
						});
						setImmediate(() => setImmediate(() => { if (tx.oncomplete) tx.oncomplete(); }));
						return tx;
					},
				};
				request.onsuccess();
			});
			return request;
		},
	};
}

async function mapParserChecks() {
	// D1 .rdl (version 1): geometry, portals, player starts, spawns and the reactor.
	const d1Bytes = buildLevel({game: 'd1'});
	const d1 = DxxMapParser.parseLevel(new Uint8Array(d1Bytes), {game: 'd1', name: 'level01.rdl'});
	assert.strictEqual(d1.version, 1, 'D1 level version');
	assert.strictEqual(d1.format, 'rdl');
	assert.strictEqual(d1.vertices.length, 16, 'D1 vertices');
	assert.strictEqual(d1.segments.length, 2, 'D1 segments');
	assert.strictEqual(d1.segments[0].children[4], 1, 'the segment portal');
	assert.strictEqual(d1.segments[0].sides[4].portal, true, 'the portal side is marked');
	assert.strictEqual(d1.playerStarts.length, 8, '8 D1 player starts');
	assert.deepStrictEqual(d1.playerStarts.map((p) => p.id), [0, 1, 2, 3, 4, 5, 6, 7], 'player ids 0-7');
	assert.strictEqual(d1.powerups.length, 3, 'D1 powerup spawns');
	assert.deepStrictEqual(d1.powerups.map((p) => p.key), ['primary', 'special', 'special'], 'D1 powerup categories');
	assert.ok(d1.powerups.some((p) => p.label === 'Laser'), 'D1 laser spawn is named');
	assert.strictEqual(d1.reactor && d1.reactor.segnum, 0, 'D1 reactor');
	assert.deepStrictEqual(d1.energyCenters, [0], 'the energy center segment');
	assert.deepStrictEqual(d1.exit, {segnum: 1, sidenum: 5}, 'the exit tunnel');
	assert.strictEqual(d1.walls.length, 1, 'the wall table');
	assert.strictEqual(d1.walls[0].type, 2, 'the wall type');
	assert.strictEqual(d1.doorSides.get('0:0'), true, 'the door side is indexed');
	assert.strictEqual(d1.stats.hasExit, true);
	assert.strictEqual(d1.radius > 10, true, 'the mine has a framing radius');
	assert.deepStrictEqual([d1.bounds.min.x, d1.bounds.max.x], [0, 40], 'the mine bounds');

	// Descent 1 shareware .sdl: 32-bit geometry counts and no segment masks.
	const d1sdlBytes = buildLevel({game: 'd1', oldFormat: true});
	const d1sdl = DxxMapParser.parseLevel(new Uint8Array(d1sdlBytes), {game: 'd1', name: 'level01.sdl'});
	assert.strictEqual(d1sdl.format, 'sdl');
	assert.strictEqual(d1sdl.vertices.length, 16, 'the .sdl vertex count is a 32-bit count');
	assert.strictEqual(d1sdl.segments.length, 2, 'the .sdl segment count is a 32-bit count');
	assert.strictEqual(d1sdl.segments[0].special, 1, 'the .sdl special is always present');
	assert.strictEqual(d1sdl.playerStarts.length, 8, 'the .sdl objects stay aligned');
	assert.strictEqual(d1sdl.powerups.length, 3, 'the .sdl powerup spawns');
	assert.deepStrictEqual(d1sdl.exit, {segnum: 1, sidenum: 5}, 'the .sdl exit tunnel');
	assert.strictEqual(d1sdl.walls.length, 1, 'the .sdl always writes all six wall numbers');
	assert.strictEqual(d1sdl.walls[0].type, 2, 'the .sdl wall type reads at offset 14');

	// D2 .rl2 (version 7): the segment2 table carries the specials.
	const d2Bytes = buildLevel({game: 'd2'});
	const d2 = DxxMapParser.parseLevel(new Uint8Array(d2Bytes), {game: 'd2', name: 'd2leva-1.rl2'});
	assert.strictEqual(d2.version, 7, 'D2 level version');
	assert.strictEqual(d2.format, 'rl2');
	assert.strictEqual(d2.segments[0].special, 1, 'the D2 segment2 energy center');
	assert.strictEqual(d2.playerStarts.length, 8);
	assert.strictEqual(d2.powerups.length, 4);
	assert.strictEqual(d2.reactor && d2.reactor.segnum, 0);
	assert.strictEqual(d2.stats.segments, 2);

	// D2 shareware .sl2 (version 5) orders the special before the vertices.
	const d2v5Bytes = buildLevel({game: 'd2', version: 5});
	const d2v5 = DxxMapParser.parseLevel(new Uint8Array(d2v5Bytes), {game: 'd2', name: 'd2leva-1.sl2'});
	assert.strictEqual(d2v5.version, 5);
	assert.strictEqual(d2v5.format, 'sl2');
	assert.strictEqual(d2v5.segments[0].special, 1);
	assert.strictEqual(d2v5.playerStarts.length, 8, 'the version 5 segment order keeps objects aligned');
	assert.deepStrictEqual(d2v5.exit, {segnum: 1, sidenum: 5});

	// HOG: entries are found case-insensitively; malformed directories are refused.
	const hog = DxxMapParser.parseHog(new Uint8Array(buildHog([
		{name: 'd2.mn2', data: Buffer.from('name = Demo\r\nnum_levels = 1\r\nDEMO.RL2\r\n', 'latin1')},
		{name: 'DEMO.RL2', data: d2Bytes},
	])));
	assert.deepStrictEqual(DxxMapParser.hogNames(hog), ['d2.mn2', 'DEMO.RL2']);
	assert.strictEqual(hog.entries.get('demo.rl2').size, d2Bytes.length, 'HOG entry size');
	assert.strictEqual(DxxMapParser.hogEntry(hog, 'demo.rl2').length, d2Bytes.length, 'HOG entry bytes');
	assert.strictEqual(DxxMapParser.hogEntry(hog, 'missing.rl2'), null, 'a missing entry reads null');
	assert.throws(() => DxxMapParser.parseHog(new Uint8Array(Buffer.from('NOPE'))), /not a DHF HOG/);
	assert.throws(() => DxxMapParser.parseHog(new Uint8Array(Buffer.from('DHF\x01\x02', 'latin1'))), /too small|truncated/);
	const cutHog = buildHog([{name: 'x.rl2', data: Buffer.alloc(64, 1)}]);
	assert.throws(() => DxxMapParser.parseHog(new Uint8Array(cutHog.subarray(0, cutHog.length - 8))), /runs past the end/);

	// Mission descriptors: the engine reads level names after num_levels.
	const desc = DxxMapParser.parseDescriptor(Buffer.from(
		'name = Adak\r\ntype = anarchy\r\nnum_levels = 3\r\nadak1.rl2 ; first\r\nadak2.rl2\r\n../evil.rl2\r\n', 'latin1'));
	assert.strictEqual(DxxMapParser.decodeText(Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x42])), 'AB', 'a UTF-8 BOM is skipped');
	assert.strictEqual(desc.title, 'Adak');
	assert.strictEqual(desc.anarchyOnly, true);
	assert.deepStrictEqual(desc.levels, ['adak1.rl2', 'adak2.rl2'], 'path traversal is not a level name');
	assert.strictEqual(DxxMapParser.stockLevelName('d1', 1), 'level01.rdl');
	assert.strictEqual(DxxMapParser.stockLevelName('d1', 27), 'level27.rdl');
	assert.strictEqual(DxxMapParser.stockLevelName('d1', 28), 'levels1.rdl');
	assert.strictEqual(DxxMapParser.stockLevelName('d2', 1), 'd2leva-1.rl2');
	assert.strictEqual(DxxMapParser.stockLevelName('d2', 24), 'd2levf-4.rl2');
	assert.strictEqual(DxxMapParser.stockGameHog('d1'), 'descent.hog');
	assert.strictEqual(DxxMapParser.stockGameHog('d2'), 'descent2.hog');
	assert.strictEqual(DxxMapParser.powerupInfo('d1', 25).key, 'special', 'invulnerability is a special');
	assert.strictEqual(DxxMapParser.powerupInfo('d2', 45).label, 'Earthshaker');

	// Level Viewer powerup totals: grouped by category (secondary, primary, special, defensive, key, other), most powerful first in
	// the weapon groups (4-packs right after their single, unknown ids last), alphabetical elsewhere.
	{
		const sum = (game, ids) => DxxMapParser.summarizePowerups({powerups: ids.map((id) => Object.assign({id}, DxxMapParser.powerupInfo(game, id)))});
		const flat = (s) => s.groups.map((g) => g.key + ':' + g.rows.map((r) => r.label + '=' + r.count).join(','));
		assert.deepStrictEqual(flat(sum('d1', [13, 13, 3, 23, 2, 4, 11])),
			['secondary:Missile x4=1', 'primary:Vulcan Cannon=2,Laser=1', 'special:Cloak=1', 'defensive:Shield Boost=1', 'key:Blue Key=1']);
		assert.strictEqual(sum('d1', [13, 13, 3, 23, 2, 4, 11]).total, 7);
		assert.deepStrictEqual(flat(sum('d2', [28, 45, 45, 7, 999, 999])),
			['secondary:Earthshaker=2', 'primary:Gauss Cannon=1', 'special:Hoard Orb=1', 'other:Powerup 999=2']);
		assert.strictEqual(sum('d2', [28, 45, 45, 7, 999, 999]).groups[3].count, 2);
		const order = (game, ids, g) => sum(game, ids).groups.find((x) => x.key === g).rows.map((r) => r.label);
		assert.deepStrictEqual(order('d2', [11, 10, 19, 18, 17, 39, 38, 20, 41, 40, 42, 44, 43, 21, 45], 'secondary'),
			['Earthshaker', 'Mega Missile', 'Mercury Missile', 'Mercury x4', 'Smart Mine', 'Guided Missile', 'Guided x4', 'Smart Bomb', 'Flash Missile',
				'Flash x4', 'Proximity Bomb', 'Homing Missile', 'Homing Missile x4', 'Concussion Missile', 'Concussion x4'], 'D2 missiles by power');
		assert.deepStrictEqual(order('d2', [3, 13, 14, 15, 16, 32, 28, 29, 30, 31], 'primary'),
			['Omega', 'Phoenix', 'Helix', 'Gauss Cannon', 'Super Laser', 'Fusion', 'Plasma', 'Spreadfire', 'Vulcan Cannon', 'Laser'], 'D2 primaries by power');
		assert.deepStrictEqual(order('d1', [11, 10, 19, 18, 17, 20, 21], 'secondary'),
			['Mega Missile', 'Smart Bomb', 'Proximity Bomb', 'Homing Missile', 'Homing Missile x4', 'Missile', 'Missile x4'], 'D1 missiles by power');
		assert.deepStrictEqual(order('d1', [3, 13, 14, 15, 16], 'primary'), ['Fusion', 'Plasma', 'Spreadfire', 'Vulcan Cannon', 'Laser'], 'D1 primaries by power');
		// Mission-defined ids follow the listed ones, alphabetically.
		const withUnknown = DxxMapParser.summarizePowerups({game: 'd2', powerups: [
			{id: 90, key: 'secondary', label: 'Zed'}, {id: 91, key: 'secondary', label: 'Alpha'}, {id: 10, key: 'secondary', label: 'Concussion Missile'}]});
		assert.deepStrictEqual(withUnknown.groups[0].rows.map((r) => r.label), ['Concussion Missile', 'Alpha', 'Zed']);
		// Mega Missile is a secondary weapon in both games.
		assert.strictEqual(DxxMapParser.powerupInfo('d1', 21).key, 'secondary');
		assert.strictEqual(DxxMapParser.powerupInfo('d2', 21).key, 'secondary');
		assert.deepStrictEqual(DxxMapParser.summarizePowerups({powerups: []}), {total: 0, groups: []}, 'an empty level has no rows');
		assert.deepStrictEqual(DxxMapParser.summarizePowerups({}), {total: 0, groups: []}, 'a level without powerups has no rows');
		assert.deepStrictEqual(DxxMapParser.summarizePowerups(d2).groups.map((g) => g.rows.reduce((n, r) => n + r.count, 0)).reduce((a, b) => a + b, 0),
			d2.powerups.length, 'counts match the parsed level placements');
	}

	// Level Viewer layout: a height-bounded flex column; the box never scrolls and the map shrinks to fit at 28:15.
	{
		const rule = (sel) => {
			for (const m of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]*)\{([^{}]*)\}/g))
				if (m[1].split(',').some((s) => s.trim() === sel))
					return m[2];
			return '';
		};
		const box = rule('#level-modal .lv-box');
		assert.ok(/overflow:\s*hidden/.test(box) && /max-height:\s*100%/.test(box) && /flex-direction:\s*column/.test(box), 'the Level Viewer box does not scroll');
		assert.ok(/min-height:\s*0/.test(rule('#level-modal #lv-map-preview')) && /flex:\s*1 1 auto/.test(rule('#level-modal #lv-map-preview')), 'the preview region shrinks');
		assert.ok(/min-height:\s*120px/.test(rule('.lv-body')) && /flex:\s*1 1 min\(65vh/.test(rule('.lv-body')), 'the map row shrinks from a 65vh basis to a 120px floor');
		const canvasRule = rule('#level-modal .lv-canvas-wrap .map-preview-canvas');
		assert.ok(/100cqh/.test(canvasRule) && /100cqw/.test(canvasRule) && /aspect-ratio:\s*28 \/ 15/.test(canvasRule), 'the canvas is limited by both width and height at 28:15');
		assert.ok(/container-type:\s*size/.test(rule('.lv-canvas-wrap')) && /min-height:\s*0/.test(rule('.lv-canvas-wrap')) && /height:\s*auto/.test(rule('.lv-canvas-wrap')), 'the map area is a size container that takes the height left (no fixed height)');
		assert.ok(/overflow-y:\s*auto/.test(rule('.lv-powerups-inner')) && /overflow-y:\s*auto/.test(rule('#level-modal .map-preview-legend')), 'the panel and legend scroll internally');
		assert.ok(/@media \(max-width: 800px\) \{\s*#level-modal #lv-map-preview \{ flex-direction: column/.test(css), 'the panel stacks above the map on narrow screens');
		assert.ok(html.indexOf('id="lv-powerups"') < html.indexOf('id="lv-map-canvas"'), 'the panel sits left of (before) the map');
		// The panel is its own left column from the top of the preview; the head row (title and tools) sits in the map column.
		assert.ok(/flex-direction:\s*row/.test(rule('#level-modal #lv-map-preview')), 'the preview is two columns');
		const iPanel = html.indexOf('id="lv-powerups"'), iMain = html.indexOf('lv-main'), iTitle = html.indexOf('id="lv-map-title"');
		const iReset = html.indexOf('id="lv-map-reset"'), iCanvas = html.indexOf('id="lv-map-canvas"');
		assert.ok(iPanel < iMain && iMain < iTitle && iTitle < iReset && iReset < iCanvas, 'the title and tools are in the map column, above the canvas');
		assert.ok(/<\/aside>\s*<div class="map-preview-main lv-main">\s*<div class="map-preview-head">/.test(html), 'the head row opens the map column');
		assert.ok(/var\(--accent-teal\)/.test(rule('.lv-powerups-title')) && !/#ffb020/i.test(rule('.lv-powerups-title')), 'the Powerups title is cyan');
		// Create Game: the same two-column preview with a narrow panel.
		assert.ok(/<aside id="cg-powerups"[^>]*><div id="cg-powerups-inner"/.test(html), 'Create Game has the Powerups panel');
		assert.ok(html.indexOf('id="cg-powerups"') < html.indexOf('id="cg-map-title"') && html.indexOf('id="cg-map-title"') < html.indexOf('id="cg-map-canvas"'), 'its head sits in the map column');
		assert.ok(/flex:\s*0 0 170px/.test(rule('#cg-map-preview .cg-powerups')), 'Create Game has a narrow panel column');
		// Every legend starts unchecked, and the lobby buttons end with Settings then the host's Cancel Lobby / End Room.
		assert.ok(!/type="checkbox" checked> Legend/.test(html) && /id="lv-map-legend-toggle" type="checkbox">/.test(html) && /id="cg-map-legend-toggle" type="checkbox">/.test(html), 'the legend toggles start unchecked');
		const actions = html.slice(html.indexOf('class="modal-actions lb-actions"'));
		const ids = Array.from(actions.slice(0, actions.indexOf('</div>')).matchAll(/id="(lb-[a-z]+)"/g), (m) => m[1]);
		assert.deepStrictEqual(ids, ['lb-fullscreen', 'lb-rejoin', 'lb-start', 'lb-settings', 'lb-cancel', 'lb-leave'], 'Leave Lobby is last (far right) even while connecting; Cancel Lobby / End Room sits just before it, Settings before that');
			assert.ok(/bar\.appendChild\(leaveBtn\)/.test(fs.readFileSync(path.join(__dirname, 'play', 'shell.js'), 'utf8')), 'renderLobby keeps Leave Lobby last');
	}

	// Bounds safety: every truncation either parses or raises a friendly parse
	// error; no RangeError, TypeError or infinite loop escapes.
	const whole = buildLevel({game: 'd2'});
	for (let cut = 0; cut <= whole.length; cut += 7) {
		try {
			DxxMapParser.parseLevel(new Uint8Array(whole.subarray(0, cut)), {game: 'd2', name: 'd2leva-1.rl2'});
		} catch (e) {
			assert.ok(e instanceof Error, 'a truncation raises an Error');
			assert.strictEqual(e.name, 'MapParseError', 'a truncation raises a MapParseError at ' + cut + ': ' + e.message);
		}
	}
	const huge = Buffer.from(whole);
	huge.writeUInt16LE(0xffff, 21);	// vertex count
	assert.throws(() => DxxMapParser.parseLevel(new Uint8Array(huge), {game: 'd2', name: 'x.rl2'}), /truncated|too many/);
	const badSig = Buffer.from(whole);
	badSig.write('NOPE', 0, 'ascii');
	assert.throws(() => DxxMapParser.parseLevel(new Uint8Array(badSig), {game: 'd2', name: 'x.rl2'}), /not a Descent level/);
	const badOffset = Buffer.from(whole);
	badOffset.writeInt32LE(0x7fffffff, 8);
	assert.throws(() => DxxMapParser.parseLevel(new Uint8Array(badOffset), {game: 'd2', name: 'x.rl2'}), /offset is outside/);
	assert.throws(() => DxxMapParser.parseLevel(new Uint8Array(0), {game: 'd2'}), /empty/);

	// The staged community maps, when this checkout has them (they are git-ignored).
	const staged = [
		['shareware-data/missions/d1/holesky1.hog', 'holesky.rdl', 'd1'],
		['shareware-data/missions/d2/stadium.hog', 'stadium.rl2', 'd2'],
	];
	for (const [file, name, game] of staged) {
		const full = path.join(__dirname, '..', '..', file);
		if (!fs.existsSync(full))
			continue;
		const parsedHog = DxxMapParser.parseHog(new Uint8Array(fs.readFileSync(full)));
		const level = DxxMapParser.parseLevel(parsedHog.entries.get(name).data, {game: game, name: name});
		assert.strictEqual(level.playerStarts.length, 8, name + ' has 8 player starts');
		assert.ok(level.powerups.length > 0, name + ' has powerup spawns');
		assert.ok(level.reactor, name + ' has a reactor');
		assert.ok(level.segments.length > 50, name + ' has mine geometry');
		assert.strictEqual(level.warnings.length, 0, name + ' parses cleanly: ' + level.warnings.join('; '));
	}

	// Local IDBFS: the installed stock HOG is read and its built-in level parsed.
	const idb = makeDataIdb();
	idb.seed('/data/descent2.hog', buildHog([
		{name: 'd2.mn2', data: Buffer.from('name = Descent 2\r\nnum_levels = 1\r\nd2leva-1.rl2\r\n', 'latin1')},
		{name: 'd2leva-1.rl2', data: d2Bytes},
	]));
	assert.strictEqual(await DxxMapParser.readDataFile(undefined, '/data/descent2.hog'), null, 'no IndexedDB reads null');
	assert.strictEqual(await DxxMapParser.readDataFile(idb, '/data/missing.hog'), null, 'a missing file reads null');
	const installed = await DxxMapParser.readDataFile(idb, '/data/descent2.hog');
	assert.ok(installed && installed.length === idb.files.get('/data/descent2.hog').contents.length, 'the HOG is read back');

	const loader = DxxMapParser.createLevelLoader({indexedDB: () => idb, fetch: async () => ({ok: false, status: 404})});
	const stock = await loader.load({game: 'd2', mission: '', level: 1});
	assert.strictEqual(stock.name, 'd2leva-1.rl2', 'the built-in D2 level name');
	assert.strictEqual(stock.playerStarts.length, 8);
	assert.strictEqual(stock.source, 'installed game data');
	assert.strictEqual(await loader.load({game: 'd2', mission: '', level: 1}), stock, 'the parsed level is cached');
	await assert.rejects(() => loader.load({game: 'd1', mission: '', level: 1}), /Load your retail Descent 1 game data/,
		'missing D1 retail data is reported, not thrown raw');
	const emptyLoader = DxxMapParser.createLevelLoader({indexedDB: () => undefined, fetch: async () => ({ok: false, status: 404})});
	await assert.rejects(() => emptyLoader.load({game: 'd2', mission: '', level: 1}), /Load your retail Descent 2 game data/);

	// A catalog mission: manifest, descriptor and level inside the mission HOG.
	const missionHog = buildHog([{name: 'adak.rl2', data: d2Bytes}]);
	const missionText = Buffer.from('name = Adak\r\nnum_levels = 2\r\nadak.rl2\r\nadak2.rl2\r\n', 'latin1');
	const served = {
		'/api/missions/adak/manifest.json': {
			slug: 'adak', game: 'd2', files: [
				{name: 'adak.mn2', size: missionText.length, url: '/api/missions/adak/files/adak.mn2'},
				{name: 'adak.hog', size: missionHog.length, url: '/api/missions/adak/files/adak.hog'},
			],
		},
		'/api/missions/adak/files/adak.mn2': missionText,
		'/api/missions/adak/files/adak.hog': missionHog,
	};
	const responding = async (url) => {
		const body = served[url];
		if (!body)
			return {ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0)};
		const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
		return {ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
			json: async () => body};
	};
	const missionLoader = DxxMapParser.createLevelLoader({indexedDB: () => undefined, fetch: responding});
	const adak = await missionLoader.load({game: 'd2', mission: 'adak', level: 1});
	assert.strictEqual(adak.name, 'adak.rl2', 'the mission level comes from the mission HOG');
	assert.strictEqual(adak.playerStarts.length, 8);
	await assert.rejects(() => missionLoader.load({game: 'd2', mission: 'adak', level: 2}), /no level data/,
		'a missing mission level is reported gracefully');
	await assert.rejects(() => missionLoader.load({game: 'd2', mission: 'nope', level: 1}), /catalog entry is unavailable/);
}

// A recording 2D context: enough surface for the preview, nothing visual.
function recordingContext() {
	const calls = [];
	const gradient = {addColorStop() { calls.push('stop'); }};
	const handler = {
		get(target, key) {
			if (key === 'measureText') return () => ({width: 42});
			if (key === 'createLinearGradient') return () => gradient;
			if (key === 'calls') return calls;
			if (typeof key === 'string')
				return (...args) => { calls.push(key + '(' + args.map((a) => typeof a === 'number' ? Math.round(a) : a).join(',') + ')'); };
			return undefined;
		},
		set() { return true; },
	};
	return new Proxy({}, handler);
}

async function mapPreviewChecks() {
	const level = DxxMapParser.parseLevel(new Uint8Array(buildLevel({game: 'd2'})), {game: 'd2', name: 'd2leva-1.rl2'});
	const ctx = recordingContext();
	const canvas = Object.assign(new El('preview-canvas'), {
		width: 560, height: 300, getContext: () => ctx,
	});
	canvas.setAttribute = function (k, v) { this.attrs[k] = v; };
	const status = new El('preview-status');
	const legend = new El('preview-legend');
	const reset = new El('preview-reset');
	const toggle = new El('preview-toggle');
	const title = new El('preview-title');
	toggle.checked = true;
	const preview = DxxMapPreview.create({canvas, status, legend, reset, legendToggle: toggle, title, document: doc});
	assert.ok(preview.scene() === null, 'no level is shown before one is set');
	assert.ok(/No map selected/.test(status.text), 'the empty preview says so');

	preview.setLevel(level);
	assert.strictEqual(preview.level(), level);
	assert.ok(/d2leva-1\.rl2/.test(status.text), 'the status names the level: ' + status.text);
	assert.ok(/8 player starts/.test(status.text) && /reactor/.test(status.text), 'the status summarises the landmarks');
	preview.setBusy('Loading next map...');
	assert.ok(/Loading next map/.test(status.text), 'the busy message is not hidden by the old level');
	preview.setLevel(level);
	assert.strictEqual(preview.scene().edges.length, 24, 'two cubes give 24 unique edges');
	assert.strictEqual(preview.scene().wallQuads.length, 1, 'the door quad is collected');
	assert.ok(ctx.calls.some((c) => c.startsWith('lineTo')), 'the wireframe is stroked');
	assert.ok(ctx.calls.length > 100, 'the level is actually drawn');
	const markers = preview.markers();
	assert.strictEqual(markers.length, 8 + 4 + 1 + 1 + 1, 'players, spawns, reactor, energy and exit are marked');
	const keys = legend.children.map((item) => item.dataset.key);
	assert.deepStrictEqual(keys, ['primary', 'special', 'players', 'reactor', 'energy', 'exit'], 'the legend groups the landmarks');
	assert.ok(legend.children.every((item) => !item.hidden), 'the legend starts shown');
	assert.strictEqual(legend.children[2].textContent, 'Player start points 8', 'the player count is accurate');
	assert.strictEqual(legend.children[3].textContent, 'Reactor / Control Center 1');
	assert.strictEqual(legend.children[4].textContent, 'Energy centers 1');

	// Clicking a legend entry hides that group's markers and dims the entry.
	legend.children[3].listeners.click();
	assert.strictEqual(preview.markers().length, markers.length - 1, 'the reactor marker is hidden');
	assert.strictEqual(legend.children[3].dataset.off, '1', 'the legend entry shows it is off');
	legend.children[3].listeners.click();
	assert.strictEqual(preview.markers().length, markers.length, 'clicking again shows it');

	// The legend toggle hides the whole list.
	toggle.checked = false;
	toggle.listeners.click();
	assert.strictEqual(legend.hidden, true, 'the Legend checkbox hides the list');
	toggle.checked = true;
	toggle.listeners.click();
	assert.strictEqual(legend.hidden, false, 'and shows it again');

	// Orbit, zoom, pan and reset.
	const before = preview.getView();
	canvas.listeners.mousedown({button: 0, clientX: 100, clientY: 100, preventDefault() {}});
	canvas.listeners.mousemove({clientX: 160, clientY: 120});
	canvas.listeners.mouseup({});
	assert.notStrictEqual(preview.getView().yaw, before.yaw, 'dragging orbits the mine');
	canvas.listeners.wheel({deltaY: -240, preventDefault() {}});
	assert.ok(preview.getView().zoom > 1, 'the wheel zooms in');
	canvas.listeners.dblclick({});
	assert.deepStrictEqual(preview.getView(), DxxMapPreview.DEFAULT_VIEW, 'double-click resets the view');
	reset.listeners.click();
	assert.deepStrictEqual(preview.getView(), DxxMapPreview.DEFAULT_VIEW, 'Reset View resets it too');
	preview.setView({zoom: 3});
	assert.strictEqual(preview.getView().zoom, 3, 'setView applies');
	preview.setView({zoom: 99});
	assert.strictEqual(preview.getView().zoom, 8, 'zoom is clamped');

	// Hover tooltips come from the projected markers, and hit-testing finds them.
	const player = preview.markers().find((m) => m.kind === 'player');
	canvas.listeners.mousemove({clientX: player.x, clientY: player.y});
	assert.ok(preview.hover() && preview.hover().kind === 'player', 'hovering a marker selects it');
	assert.ok(/Player \d+ start/.test(canvas.title), 'the canvas title is the marker tooltip: ' + canvas.title);
	canvas.listeners.mouseleave({});
	assert.strictEqual(preview.hover(), null);

	// A preview stretched to fill a column: the drawing buffer tracks the
	// displayed CSS size times the device pixel ratio, the canvas is observed
	// for later size changes, and pointer hit-testing follows the scaled buffer.
	let observer = null;
	let disconnected = 0;
	const observedCanvas = Object.assign(new El('observed-canvas'), {
		width: 560, height: 300, clientWidth: 840, clientHeight: 420,
		getBoundingClientRect: () => ({left: 10, top: 20, width: 840, height: 420}),
		getContext: () => recordingContext(),
	});
	observedCanvas.setAttribute = function (k, v) { this.attrs[k] = v; };
	const sized = DxxMapPreview.create({canvas: observedCanvas, status: new El('observed-status'),
		document: doc, devicePixelRatio: 2,
		ResizeObserver: function (cb) { observer = this; this.cb = cb; this.observe = () => {}; this.disconnect = () => { disconnected++; }; }});
	assert.strictEqual(observedCanvas.width, 1680, 'the buffer matches the displayed width x devicePixelRatio');
	assert.strictEqual(observedCanvas.height, 840, 'and the displayed height x devicePixelRatio');
	assert.ok(observer && typeof observer.cb === 'function', 'the canvas is watched for size changes');
	sized.setLevel(level);
	observer.cb();
	assert.strictEqual(observedCanvas.width, 1680, 'a redraw at the same size keeps the buffer');
	const scaledPlayer = sized.markers().find((m) => m.kind === 'player');
	const displayX = 10 + scaledPlayer.x / 2;
	const displayY = 20 + scaledPlayer.y / 2;
	observedCanvas.listeners.mousemove({clientX: displayX, clientY: displayY});
	assert.ok(sized.hover() && sized.hover().kind === 'player', 'hit-testing maps CSS pixels onto the scaled buffer');
	const yawBefore = sized.getView().yaw;
	observedCanvas.listeners.mousedown({button: 0, clientX: displayX, clientY: displayY, preventDefault() {}});
	observedCanvas.listeners.mousemove({clientX: displayX + 40, clientY: displayY});
	observedCanvas.listeners.mouseup({});
	assert.ok(Math.abs(sized.getView().yaw - yawBefore - 0.4) < 1e-9, 'an orbit drag follows CSS pixels, not buffer pixels');
	observedCanvas.listeners.mousedown({button: 2, clientX: displayX, clientY: displayY, preventDefault() {}});
	observedCanvas.listeners.mousemove({clientX: displayX + 10, clientY: displayY});
	observedCanvas.listeners.mouseup({});
	assert.ok(Math.abs(sized.getView().panX - 20) < 1e-9, 'panning moves the buffer by the DPR-scaled distance');
	sized.dispose();
	assert.strictEqual(disconnected, 1, 'dispose stops watching the canvas');

	// Missing or malformed level data degrades to a message.
	preview.setMessage('This level is truncated.', 'error');
	assert.strictEqual(preview.level(), null);
	assert.strictEqual(status.text, 'This level is truncated.');
	assert.ok(status.classes.has('err'), 'the error message is styled');
	assert.strictEqual(legend.hidden, true, 'the legend is emptied');
	preview.setLevel({vertices: [], segments: []});
	assert.strictEqual(preview.level().segments.length, 0, 'an empty level is still valid');
	preview.setLevel(null);
	assert.ok(/could not be read/.test(status.text), 'a null level is refused');

	// A DOM without a canvas context keeps its state and still reports.
	const bare = DxxMapPreview.create({canvas: new El('bare-canvas'), status: new El('bare-status'),
		legend: new El('bare-legend'), document: doc});
	bare.setLevel(level);
	assert.strictEqual(bare.level(), level, 'the canvas-less preview keeps the level');
	assert.ok(/d2leva-1\.rl2/.test(bare.level().name));
	bare.setMessage('No canvas here.');
	assert.strictEqual(bare.level(), null);
}

async function mapShellChecks() {
	// Static layout: every view carries the preview, and the page loads both scripts.
	const createHtml = html.slice(html.indexOf('id="create-modal"'), html.indexOf('<script src="/missions.js">'));
	for (const id of ['cg-map-preview', 'cg-map-canvas', 'cg-map-status', 'cg-map-legend', 'cg-map-reset', 'cg-map-legend-toggle', 'cg-map-title'])
		assert.ok(createHtml.includes('id="' + id + '"'), 'the Create Game window has #' + id);
	assert.ok(/<canvas id="cg-map-canvas"[^>]*width="560"[^>]*height="300"[^>]*tabindex="0"[^>]*aria-label="Interactive 3D automap preview/.test(createHtml),
		'the Create Game preview is a focusable canvas with a label');
	assert.ok(/id="cg-map-legend"[^>]*\bhidden\b/.test(createHtml),
		'the legends start hidden until a level is read');
	assert.ok(html.indexOf('/map_parser.js') > html.indexOf('/missions.js') && html.indexOf('/map_parser.js') < html.indexOf('/shell.js'),
		'map_parser.js loads before shell.js');
	assert.ok(html.indexOf('/map_preview.js') > html.indexOf('/map_parser.js') && html.indexOf('/map_preview.js') < html.indexOf('/shell.js'),
		'map_preview.js loads after the parser and before shell.js');
	assert.ok(/DxxMapPreview\.create\(/.test(js) && /DxxMapParser\.createLevelLoader\(/.test(js), 'the shell wires both modules');
	assert.ok(/refreshLobbyPreview\(/.test(js) && /lb: \{canvas: 'lb-map-canvas'\}/.test(js), 'the Lobby carries a thumbnail map preview');
	assert.ok(/serverPreview\(s, td\)/.test(js), 'the Server Browser details drawer shows a preview');
	assert.ok(/refreshCreatePreview\(\)/.test(js), 'the Create Game form drives the preview');
	assert.ok(/\.map-preview-canvas\s*\{[^}]*aspect-ratio/.test(css) && /\.map-preview-legend-item\[data-key="players"\]\s*\{[^}]*--map-dot/.test(css),
		'the preview canvas and colour-coded legend are styled');
	assert.ok(/\.map-preview-legend-item\.off\s*\{[^}]*opacity/.test(css), 'a toggled-off legend entry is dimmed');
	assert.ok(/\.server-map-preview\s*\{/.test(css), 'the Server Browser drawer preview is styled');

	// End to end: the installed stock HOG feeds the Server Browser drawer.
	const drawerIdb = makeDataIdb();
	drawerIdb.seed('/data/descent2.hog', buildHog([
		{name: 'd2.mn2', data: Buffer.from('name = Descent 2\r\nnum_levels = 1\r\nd2leva-1.rl2\r\n', 'latin1')},
		{name: 'd2leva-1.rl2', data: buildLevel({game: 'd2'})},
	]));
	const previousIdb = sandbox.indexedDB;
	sandbox.indexedDB = drawerIdb;
	try {
		sandbox.DxxShell.setGame('d2');
		await settle();
		const row = el('server-body').children.find((tr) => tr.children.length === 5 && tr.children[0].text === 'X');
		assert.ok(row, 'the D2 server row exists');
		row.listeners.click();
		for (let i = 0; i < 200; i++) {
			const drawerStatus = el('server-body').children[1] && el('server-body').children[1].children[0] && el('server-body').children[1].children[0].children[0] && el('server-body').children[1].children[0].children[0].children.find(function (c) { return /map-preview-status/.test(c.className || ''); });
			if (drawerStatus && /d2leva-1.rl2/.test(drawerStatus.text)) break;
			await settle();
		}
		const details = el('server-body').children[1];
		assert.ok(details && details.className === 'roster', 'expanding a server adds its details row');
		assert.strictEqual(details.children[0].colSpan, 5, 'the details row spans the five server-table columns');
		const box = details.children[0].children[0];
		assert.ok(box && /map-preview/.test(box.className), 'the details row carries the preview');
		const previewCanvas = box.children.find((c) => c.tag === 'canvas');
		assert.ok(previewCanvas, 'the drawer has a canvas');
		assert.strictEqual(previewCanvas.width, 520);
		const previewStatus = box.children.find((c) => /map-preview-status/.test(c.className || ''));
		assert.ok(previewStatus && /d2leva-1\.rl2/.test(previewStatus.text), 'the drawer preview reads the stock level: ' + (previewStatus && previewStatus.text));
		const previewLegend = box.children.find((c) => /map-preview-legend/.test(c.className || ''));
		assert.ok(previewLegend && previewLegend.children.length >= 4, 'the drawer legend lists the landmarks');
		assert.ok(previewLegend.children.some((c) => c.dataset.key === 'players'), 'player starts are in the drawer legend');
		assert.strictEqual(previewLegend.hidden, true, 'the drawer legend starts hidden');
		const drawerToggle = box.children[0].children[1].children[0].children[0];
		assert.strictEqual(drawerToggle.checked, false, 'the drawer Legend checkbox starts unchecked');
		drawerToggle.checked = true;
		drawerToggle.listeners.change();
		assert.strictEqual(previewLegend.hidden, false, 'turning the legend on shows it');
	} finally {
		sandbox.indexedDB = previousIdb;
	}
}

// Loads the shell in the order index.html does; the boot script runs last.
assert.ok(html.indexOf('/touch_controls.js') >= 0 && html.indexOf('/touch_controls.js') < html.indexOf('/shell.js'));
vm.runInContext(read('touch_controls.js'), sandbox, {filename: 'touch_controls.js'});
vm.runInContext(read('shell.js'), sandbox, {filename: 'shell.js'});
{
	const {isPhone} = sandbox.DxxShell;
	const coarse = (query) => {
		assert.strictEqual(query, '(pointer: coarse)');
		return {matches: true};
	};
	const fine = () => ({matches: false});
	for (const screen of [{width: 390, height: 844}, {width: 844, height: 390}, {width: 540, height: 900}]) {
		assert.strictEqual(isPhone(coarse, screen), true);
		assert.strictEqual(isPhone(fine, screen), false);
	}
	assert.strictEqual(isPhone(coarse, {width: 900, height: 541}), false);
	for (const game of ['d1', 'd2']) {
		const mode = sandbox.DxxSettings.cockpitForDevice;
		assert.strictEqual(mode(0, game, true, null), 2);
		assert.strictEqual(mode(0, game, true, '0'), 0);
		assert.strictEqual(mode(0, game, true, '3'), 3);
		assert.strictEqual(mode(0, game, false, null), 0);
	}
}

setImmediate(async () => {
	await new Promise((r) => setTimeout(r, 50));
	assert.strictEqual(doc.title, 'DXX-Rebweb');
	assert.strictEqual(el('sp-icon').src, '/assets/d2-earthshaker.gif', 'Singleplayer heading is the D2 GIF');
	assert.strictEqual(el('sp-title').src, '/assets/d2-splash.png', 'heading is the D2 splash');
	assert.strictEqual(el('sp-title').alt, 'Singleplayer Descent 2', 'splash alt text names the game');
	assert.strictEqual(lists['.game-tab'][1].attrs['aria-selected'], 'true');

	// Descent menu labels stay plain text (styled by CSS in DescMenu).
	for (const c of BITMAP_CONTROLS) {
		assertLabel(controlEl(c), bitmapLabel(c), c.scale, c.label);
	}
	assertLabel(joinOf('X'), 'Join', '2', 'dynamic Join row for D2');

	sandbox.DxxShell.setGame('d1');
	await settle();
	assert.strictEqual(doc.title, 'DXX-Rebweb');
	assert.strictEqual(el('sp-icon').src, '/assets/d1-mega-missile.gif', 'Singleplayer heading follows the game');
	assert.strictEqual(el('sp-title').src, '/assets/d1-splash.png', 'heading splash follows the game');
	assert.strictEqual(el('sp-title').alt, 'Singleplayer Descent 1', 'splash alt text follows the game');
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
	// About opens its own modal; Okay closes it.
	el('btn-about').listeners.click();
	assert.strictEqual(el('about-modal').hidden, false, 'About opens its modal');
	el('about-ok').listeners.click();
	assert.strictEqual(el('about-modal').hidden, true, 'Okay closes the About modal');
	// Backdrop clicks never close Settings or the Create Game window (only their X does).
	el('btn-settings').listeners.click();
	assert.strictEqual(el('settings-modal').listeners.click, undefined, 'the Settings backdrop has no close handler');
	assert.strictEqual(el('settings-modal').hidden, false, 'Settings stays open');
	lists['.modal-close'][0].listeners.click();
	assert.strictEqual(el('settings-modal').hidden, true, 'the X closes Settings');
	assert.strictEqual(el('create-modal').listeners.click, undefined, 'the Create Game backdrop has no close handler');
	assert.strictEqual(el('password-modal').listeners.click, undefined, 'the password backdrop has no close handler');

	// Form is populated from defaults, with the documented dropdown contents.
	assert.deepStrictEqual(el('set-res').options.map((o) => o.text), ['Auto (Fill Window)', 'Auto (Original 4:3)', '1280x720', '1024x768', '800x600', '640x480', 'Custom Resolution']);
	// Custom resolution and aspect, as the native screen-resolution menu offers.
	el('set-res').value = 'custom';
	el('set-res').listeners.input();
	assert.strictEqual(el('set-rescustom-row').hidden, false, 'the custom size fields appear');
	el('set-resw').value = '1152';
	el('set-resw').listeners.input();
	el('set-resh').value = '864';
	el('set-resh').listeners.input();
	el('set-aspecty').value = '16';
	el('set-aspecty').listeners.input();
	el('set-aspectx').value = '9';
	el('set-aspectx').listeners.input();
	assert.strictEqual(saved().graphics.resMode, 'custom');
	assert.strictEqual(saved().graphics.resWidth, 1152);
	assert.strictEqual(saved().graphics.resHeight, 864);
	assert.strictEqual(saved().graphics.aspectY, 16);
	assert.strictEqual(saved().graphics.aspectX, 9);
	el('set-res').value = '1280x720';
	el('set-res').listeners.input();
	assert.strictEqual(el('set-rescustom-row').hidden, true, 'a preset hides the custom fields');
	assert.strictEqual(saved().graphics.aspectY, 16, 'a preset adopts its own 16:9 aspect');
	assert.strictEqual(saved().graphics.aspectX, 9);
	assert.deepStrictEqual(el('set-texfilt').options.map((o) => o.text), ['Classic', 'Blocky Filtered', 'Smooth']);
	assert.deepStrictEqual(el('s-smooth').options.map((o) => o.text), ['Off', 'Low 30ms', 'Default 60ms', 'High 120ms']);
	assert.strictEqual(el('set-launch').value, 'fullscreen', 'launch mode defaults to Fullscreen');
	assert.strictEqual(el('join-fullscreen').checked, true, 'Join Fullscreen defaults on');
	assert.strictEqual(el('s-smooth').value, '60');
	assert.strictEqual(el('tab-graphics').classes.has('active'), true);
	lists['.set-tab'][2].listeners.click();
	assert.strictEqual(el('tab-controls').classes.has('active'), true);
	assert.strictEqual(el('tab-graphics').classes.has('active'), false);
	lists['.set-tab'][3].listeners.click();
	assert.strictEqual(el('tab-hud').classes.has('active'), true);
	assert.strictEqual(el('tab-controls').classes.has('active'), false);
	lists['.set-tab'][5].listeners.click();
	assert.strictEqual(el('tab-pilot').classes.has('active'), true);
	assert.strictEqual(el('tab-hud').classes.has('active'), false);
	assert.strictEqual(el('pilot-name').text, 'Descent 1 pilot: pilot');
	assert.strictEqual(typeof el('pilot-export-zip').listeners.click, 'function', 'Export Pilot Bundle is wired');
	assert.strictEqual(typeof el('pilot-export-plx').listeners.click, 'function', 'Export Raw .plx is wired');
	assert.strictEqual(typeof el('pilot-import').listeners.click, 'function', 'Import Pilot Data is wired');
	assert.strictEqual(typeof el('pilot-file').listeners.change, 'function', 'the import file picker is wired');
	assert.strictEqual(el('set-hud').options.map((o) => o.text).join('|'), 'Standard|Alternate 1|Alternate 2|Hidden');
	assert.strictEqual(el('set-missileview').options.map((o) => o.text).join('|'), 'Off|Own missiles|Own and allied missiles');
	assert.strictEqual(el('set-musictype').options.map((o) => o.text).join('|'), 'No Music|Built-in / Addon Music');
	lists['.set-tab'][0].listeners.click();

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

	// Every HUD/cockpit, audio and sensitivity option persists and is carried into the engine payload.
	el('set-hud').value = '2';
	el('set-hud').listeners.input();
	el('set-pinghud').checked = true;
	el('set-pinghud').listeners.input();
	el('set-cockpit').value = '3';
	el('set-cockpit').listeners.input();
	el('set-revstereo').checked = true;
	el('set-revstereo').listeners.input();
	el('set-musictype').value = '0';
	el('set-musictype').listeners.input();
	el('set-moviesmooth').checked = true;
	el('set-moviesmooth').listeners.input();
	el('set-autosave').value = '900';
	el('set-autosave').listeners.input();
	assert.strictEqual(saved().audio.musicType, 0, 'the music type persists');
	el('set-adlchips').value = '9';
	el('set-adlchips').listeners.input();
	el('set-adlbank').value = '12';
	el('set-adlbank').listeners.input();
	assert.strictEqual(saved().audio.adlmidiChips, 9, 'the ADLMIDI chip count persists');
	assert.strictEqual(saved().audio.adlmidiBank, 12, 'the ADLMIDI bank persists');
	assert.strictEqual(saved().graphics.movieSmoothing, true, 'D2 cutscene smoothing persists');
	assert.strictEqual(saved().gameplay.autosaveInterval, 900, 'the autosave interval persists');
	el('set-mousedead').value = '4';
	el('set-mousedead').listeners.input();
	el('set-kbturn').value = '12';
	el('set-kbturn').listeners.input();
	el('set-kbslideud').value = '3';
	el('set-kbslideud').listeners.input();
	el('set-missileview').value = '2';
	el('set-missileview').listeners.input();
	el('set-headlight-default').checked = false;
	el('set-headlight-default').listeners.input();
	assert.strictEqual(saved().graphics.hudMode, 2);
	assert.strictEqual(saved().graphics.multiPing, true);
	assert.strictEqual(saved().graphics.cockpit, 3);
	assert.strictEqual(saved().audio.reverseStereo, true);
	assert.strictEqual(saved().controls.mouseDead, 4);
	assert.strictEqual(saved().controls.keyboardSens.turn, 12);
	assert.strictEqual(saved().controls.keyboardSens.slideUd, 3);
	assert.strictEqual(saved().gameplay.missileView, 2);
	assert.strictEqual(saved().gameplay.headlightDefault, false);
	assert.strictEqual(el('out-mousedead').text, '4');
	assert.strictEqual(el('out-kbturn').text, '12');
	assert.strictEqual(el('out-kbslideud').text, '3');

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
	await settle();

	// Bob is a fresh profile, so edits made under the default pilot name stay
	// with that pilot.  Re-apply the one option the reset test inspects.
	el('set-res').value = '1024x768';
	el('set-res').listeners.input();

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
	assert.strictEqual(el('key-body').children.length, 25 + 10, 'D1 shows all 25 controls plus the 10 weapon keys');
	assert.strictEqual(keyButton('cycle_primary').text, 'Comma');
	assert.strictEqual(keyButton('cycle_secondary').text, 'Period');
	assert.strictEqual(keyButton('weapon_1').text, '1');
	assert.strictEqual(keyButton('weapon_10').text, '0');
	assert.strictEqual(findKeyAlt('weapon_1'), undefined, 'weapon rows have no alternate keyboard slot');
	assert.strictEqual(el('key-body').children.find((tr) => tr.children[1].children[0].dataset.action === 'weapon_1').children[2].className,
		'key-none');
	assert.strictEqual(el('set-missileview-row').hidden, true, 'D1 has no missile-view option');
	assert.strictEqual(el('set-headlight-row').hidden, true, 'D1 has no headlight option');
	assert.strictEqual(el('set-moviesmooth-row').hidden, true, 'D1 has no cutscene smoothing option');
	assert.deepStrictEqual(el('set-cockpit').options.map((o) => o.value), ['0', '2', '3'], 'D1 cockpit modes');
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

	// Reset to Defaults asks with the browser confirm first: cancelling leaves the bindings alone.
	let resetAsked = '';
	sandbox.confirm = (msg) => { resetAsked = msg; return false; };
	el('keys-reset').listeners.click();
	assert.ok(resetAsked.includes('key bindings'), 'Reset to Defaults asks with the browser confirm: ' + resetAsked);
	assert.strictEqual(saved().controls.keys.reverse, 'KeyW', 'cancelling keeps the custom bindings');
	sandbox.confirm = () => true;

	// Accepting restores the PLAYER profile bindings.
	el('keys-reset').listeners.click();
	assert.strictEqual(saved().controls.keys.forward, 'KeyW');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF');
	assert.strictEqual(keyButton('forward').text, 'W');
	assert.strictEqual(saved().graphics.resMode, '1024x768', 'reset only touches key bindings');

	// Alternate keyboard slots, mouse axes/buttons, reticle and autoselect are
	// all exposed and persist immediately.
	assert.strictEqual(keyAltButton('pitch_up').text, 'Numpad8', 'the alternate pitch key is shown');
	keyAltButton('flare').listeners.click();
	press('KeyJ');
	assert.strictEqual(saved().controls.altKeys.flare, 'KeyJ', 'the alternate slot accepts a new key');
	assert.strictEqual(saved().controls.keys.flare, 'KeyF', 'the primary slot is untouched');
	assert.strictEqual(keyAltButton('flare').text, 'J');
	const axisRow = (label) => el('mouse-axis-body').children.find((tr) => tr.children[0].text === label);
	const pitchAxis = axisRow('Pitch U/D');
	assert.ok(pitchAxis, 'pitch mouse-axis row');
	pitchAxis.children[1].children[0].value = '2';
	pitchAxis.children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseAxes.pitch, 2, 'mouse axis assignment persists');
	pitchAxis.children[2].children[0].value = '7';
	pitchAxis.children[2].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseSens.pitch, 7, 'mouse sensitivity persists');
	assert.strictEqual(el('set-mousey').value, '7', 'the top-of-tab mouse Y slider follows the table');
	assert.strictEqual(el('out-mousey').text, '7', 'and its readout follows too');
	pitchAxis.children[3].children[0].checked = true;
	pitchAxis.children[3].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseInvert.pitch, true, 'per-axis inversion persists');
	assert.strictEqual(el('set-inverty').checked, true, 'the top-of-tab Invert Y checkbox follows the table');
	const turnAxis = axisRow('Turn L/R');
	turnAxis.children[2].children[0].value = '11';
	turnAxis.children[2].children[0].listeners.input();
	assert.strictEqual(el('set-mousex').value, '11', 'the top-of-tab mouse X slider follows the table');
	assert.strictEqual(el('out-mousex').text, '11');
	const buttonRow = (label) => el('mouse-button-body').children.find((tr) => tr.children[0].text === label);
	buttonRow('Fire Primary').children[1].children[0].value = '2';
	buttonRow('Fire Primary').children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseButtons.fire_primary, 2, 'mouse button binding persists');
	const overrunRow = (label) => el('mouse-overrun-body').children.find((tr) => tr.children[0].text === label);
	const pitchOverrun = overrunRow('Pitch U/D');
	pitchOverrun.children[1].children[0].value = '6';
	pitchOverrun.children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseOverrun.pitch, 6, 'mouse overrun persists');
	assert.strictEqual(pitchOverrun.children[1].children[1].text, '6');
	const mouseWeaponRow = (label) => el('mouse-weapon-body').children.find((tr) => tr.children[0].text === label);
	mouseWeaponRow('Select Weapon 1').children[1].children[0].value = '3';
	mouseWeaponRow('Select Weapon 1').children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.mouseWeapons.weapon_1, 3, 'mouse weapon button persists');
	const joyButtonRow = (label) => el('joystick-button-body').children.find((tr) => tr.children[0].text === label);
	joyButtonRow('Fire Primary').children[1].children[0].value = '4';
	joyButtonRow('Fire Primary').children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickButtons.fire_primary, 4, 'joystick button persists');
	joyButtonRow('Fire Primary').children[2].children[0].value = '7';
	joyButtonRow('Fire Primary').children[2].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickAltButtons.fire_primary, 7, 'the alternate joystick button persists');
	assert.ok(el('joystick-button-body').children.some((tr) => tr.children[0].text === 'Menu'), 'the joystick-only Menu binding is exposed');
	const joyWeaponRow = (label) => el('joystick-weapon-body').children.find((tr) => tr.children[0].text === label);
	joyWeaponRow('Select Weapon 2').children[1].children[0].value = '9';
	joyWeaponRow('Select Weapon 2').children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickWeapons.weapon_2, 9, 'joystick weapon button persists');
	const joyAxisRow = (label) => el('joystick-axis-body').children.find((tr) => tr.children[0].text === label);
	joyAxisRow('Turn L/R').children[1].children[0].value = '2';
	joyAxisRow('Turn L/R').children[1].children[0].listeners.input();
	joyAxisRow('Turn L/R').children[2].children[0].checked = true;
	joyAxisRow('Turn L/R').children[2].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickAxes.turn, 2);
	assert.strictEqual(saved().controls.joystickInvert.turn, true);
	// The engine numbers inputs across devices (hats and virtual axes use high
	// indices), so the pickers offer and keep the full representable range.
	joyAxisRow('Pitch U/D').children[1].children[0].value = '17';
	joyAxisRow('Pitch U/D').children[1].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickAxes.pitch, 17, 'a high joystick axis index persists');
	joyButtonRow('Fire Secondary').children[1].children[0].value = '34';
	joyButtonRow('Fire Secondary').children[1].children[0].listeners.input();
	joyButtonRow('Fire Secondary').children[2].children[0].value = '35';
	joyButtonRow('Fire Secondary').children[2].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickButtons.fire_secondary, 34, 'a high joystick button index persists');
	assert.strictEqual(saved().controls.joystickAltButtons.fire_secondary, 35, 'a high alternate joystick button index persists');
	const joyTuneRow = (label) => el('joystick-tuning-body').children.find((tr) => tr.children[0].text === label);
	const turnTune = joyTuneRow('Turn L/R');
	turnTune.children[1].children[0].value = '5';
	turnTune.children[1].children[0].listeners.input();
	turnTune.children[3].children[0].value = '11';
	turnTune.children[3].children[0].listeners.input();
	assert.strictEqual(saved().controls.joystickSens.turn, 5, 'joystick sensitivity persists');
	assert.strictEqual(saved().controls.joystickLinear.turn, 11, 'joystick linearity persists');
	el('set-mousefsindicator').checked = false;
	el('set-mousefsindicator').listeners.input();
	assert.strictEqual(saved().controls.mouseFSIndicator, false);
	el('set-reticlealpha').value = '96';
	el('set-reticlealpha').listeners.input();
	assert.strictEqual(saved().graphics.reticleColor[3], 96);
	el('set-autoleveling').checked = false;
	el('set-autoleveling').listeners.input();
	assert.strictEqual(saved().gameplay.autoLeveling, false);
	el('set-joystickenabled').checked = true;
	el('set-joystickenabled').listeners.input();
	assert.strictEqual(saved().controls.joystickEnabled, true, 'the joystick enable flag persists');
	el('set-alphafx').checked = true;
	el('set-alphafx').listeners.input();
	el('set-dynlight').checked = true;
	el('set-dynlight').listeners.input();
	assert.strictEqual(saved().graphics.alphaEffects, true);
	assert.strictEqual(saved().graphics.dynLightColor, true);
	el('set-mouselook-sp').checked = true;
	el('set-mouselook-sp').listeners.input();
	el('set-pitchlock-coop').checked = true;
	el('set-pitchlock-coop').listeners.input();
	assert.strictEqual(saved().gameplay.mouseLook.sp, true, 'mouse look flags persist');
	assert.strictEqual(saved().gameplay.pitchLock.coop, true, 'pitch lock flags persist');
	el('set-automapfreeflight').checked = true;
	el('set-automapfreeflight').listeners.input();
	el('set-persistentdebris').checked = true;
	el('set-persistentdebris').listeners.input();
	el('set-prshot').checked = true;
	el('set-prshot').listeners.input();
	el('set-noredundancy').checked = true;
	el('set-noredundancy').listeners.input();
	el('set-multimessages').checked = true;
	el('set-multimessages').listeners.input();
	el('set-norankings').checked = true;
	el('set-norankings').listeners.input();
	el('set-cloakinvultimer').checked = true;
	el('set-cloakinvultimer').listeners.input();
	el('set-respawnany').checked = false;
	el('set-respawnany').listeners.input();
	assert.strictEqual(saved().gameplay.automapFreeFlight, true);
	assert.strictEqual(saved().gameplay.persistentDebris, true);
	assert.strictEqual(saved().gameplay.prShot, true);
	assert.strictEqual(saved().gameplay.noRedundancy, true);
	assert.strictEqual(saved().gameplay.multiMessages, true);
	assert.strictEqual(saved().gameplay.noRankings, true);
	assert.strictEqual(saved().gameplay.cloakInvulTimer, true);
	assert.strictEqual(saved().gameplay.respawnAnyKey, false);
	assert.strictEqual(el('set-bombgauge-row').hidden, false, 'D1 shows the always-on bomb counter');
	el('set-bombgauge').checked = false;
	el('set-bombgauge').listeners.input();
	assert.strictEqual(saved().gameplay.bombGauge, false);
	assert.strictEqual(el('set-guided-row').hidden, true, 'D2 guided-missile display is hidden on D1');
	assert.strictEqual(el('set-escort-row').hidden, true, 'D2 escort hot keys are hidden on D1');
	el('set-primaryorder').value = '4,3,2,1,0,255';
	el('set-primaryorder').listeners.input();
	assert.strictEqual(saved().gameplay.primaryOrder.d1[0], 4, 'the D1 primary weapon order persists');
	el('set-primaryorder').value = '0,0,1';
	el('set-primaryorder').listeners.input();
	assert.strictEqual(saved().gameplay.primaryOrder.d1[0], 4, 'an invalid order is ignored');
	el('set-mouseflightsim').checked = true;
	el('set-mouseflightsim').listeners.input();
	assert.strictEqual(saved().controls.mouseFlightSim, true);
	el('set-reticletype').value = '5';
	el('set-reticletype').listeners.input();
	el('set-reticlesize').value = '3';
	el('set-reticlesize').listeners.input();
	el('set-reticlecolor').value = '#123456';
	el('set-reticlecolor').listeners.input();
	el('set-texfilt').value = 'upscale';
	el('set-texfilt').listeners.input();
	el('set-texanis').checked = true;
	el('set-texanis').listeners.input();
	assert.strictEqual(saved().graphics.texFilter, 'upscale', 'the filter mode persists');
	assert.strictEqual(saved().graphics.texAnisotropy, true, 'anisotropy is independent of the filter mode');
	el('set-autoselect').value = '2';
	el('set-autoselect').listeners.input();
	el('set-cycleautoselect').checked = true;
	el('set-cycleautoselect').listeners.input();
	assert.strictEqual(saved().graphics.reticleType, 5);
	assert.strictEqual(saved().graphics.reticleSize, 3);
	assert.deepStrictEqual(saved().graphics.reticleColor.slice(0, 3), [18, 52, 86]);
	assert.strictEqual(saved().gameplay.autoSelect, 2);
	assert.strictEqual(saved().gameplay.cycleAutoSelect, true);
	assert.deepStrictEqual(el('set-reticletype').options.map((o) => o.value).slice(0, 4), ['0', '1', '2', '3']);
	assert.deepStrictEqual(el('set-autoselect').options.map((o) => o.text), ['Immediate', 'Never', 'Delayed']);

	// Import race: the destination game and callsign are captured before the
	// file is read; switching game, changing callsign or launching is blocked
	// until the write finishes.
	{
		const raceIdb = makeIdbfs();
		sandbox.indexedDB = raceIdb;
		sandbox.DxxShell.setGame('d2');
		await settle();
		const racePlr = makeD2Plr({levels: 0});
		const raceManifest = JSON.stringify({format: 'dxx-pilot-bundle', version: 2, game: 'd2', callsign: 'Bob',
			settings: sandbox.DxxShell.settings(), shell: {}});
		const raceZip = sandbox.DxxZip.createZip([
			{name: 'dxx-pilot.json', data: raceManifest},
			{name: 'bob.plr', data: racePlr},
		]);
		let finishRead;
		const read = new Promise((resolve) => { finishRead = resolve; });
		const pending = sandbox.DxxShell.importPilotFile({name: 'race.zip', size: raceZip.length,
			arrayBuffer: () => read});
		await settle();
		sandbox.DxxShell.setGame('d1');
		assert.strictEqual(el('sp-title').alt, 'Singleplayer Descent 2', 'game switching is blocked during import');
		el('set-callsign').value = 'Late';
		el('set-callsign').listeners.input();
		assert.strictEqual(storeMap.get('dxx.callsign'), 'Bob', 'callsign changes are blocked during import');
		const hadModule = sandbox.Module;
		sandbox.DxxShell.start(false, '');
		assert.strictEqual(sandbox.Module, hadModule, 'launching is blocked during import');
		finishRead(raceZip.buffer);
		const report = await pending;
		assert.ok(report, 'the deferred import completes: ' + el('pilot-status').text);
		assert.deepStrictEqual(Array.from(report.files), ['/home/web/.d2x-rebirth/bob.plr'], 'the captured callsign and game receive the pilot');
		assert.ok(raceIdb.has('/home/web/.d2x-rebirth/bob.plr'));
		assert.strictEqual(el('pilot-import').disabled, false, 'Import is usable again');
		sandbox.indexedDB = undefined;
		await settle();
	}

	// Import into an empty callsign resolves the destination from the file, and
	// the shell adopts it so the next launch loads the written pilot.  A raw
	// export then carries the settings edited after the import.
	{
		const shellIdb = makeIdbfs();
		sandbox.indexedDB = shellIdb;
		storeMap.delete('dxx.callsign');
		el('s-callsign').value = '';
		el('set-callsign').value = '';
		sandbox.DxxShell.setGame('d1');
		await settle();
		const acePlr = sandbox.DxxSettings.applySettingsToPlr(makeD1Plr({levels: 0}), sandbox.DxxShell.settings(), 'd1');
		const report = await sandbox.DxxShell.importPilotFile({name: 'Ace.plr', size: acePlr.length,
			arrayBuffer: async () => acePlr.buffer});
		assert.ok(report, 'the import completes: ' + el('pilot-status').text);
		assert.strictEqual(storeMap.get('dxx.callsign'), 'Ace', 'the resolved callsign is committed');
		assert.strictEqual(el('s-callsign').value, 'Ace');
		assert.strictEqual(sandbox.DxxShell.pilotName(), 'ace', 'the next launch resolves the written file');
		assert.ok(shellIdb.has('/home/web/.d1x-rebirth/ace.plr'));
		// An invalid stored callsign is treated like an empty one: the
		// destination comes from the file and is committed.
		storeMap.set('dxx.callsign', 'A');
		const betaPlr = sandbox.DxxSettings.applySettingsToPlr(makeD1Plr({levels: 0}), sandbox.DxxShell.settings(), 'd1');
		const beta = await sandbox.DxxShell.importPilotFile({name: 'Beta.plr', size: betaPlr.length,
			arrayBuffer: async () => betaPlr.buffer});
		assert.ok(beta, 'the second import completes: ' + el('pilot-status').text);
		assert.strictEqual(storeMap.get('dxx.callsign'), 'Beta', 'an invalid callsign is replaced by the resolved one');
		assert.strictEqual(sandbox.DxxShell.pilotName(), 'beta');
		assert.ok(shellIdb.has('/home/web/.d1x-rebirth/beta.plr'));
		shellIdb.seed('/home/web/.d1x-rebirth/beta.plx', new Uint8Array(Buffer.from(makePlx('d1', {sens: [3, 3, 3, 3, 3]}), 'latin1')));
		el('set-kbturn').value = '12';
		el('set-kbturn').listeners.input();
		const exported = await sandbox.DxxShell.exportPilot('raw');
		assert.ok(exported, 'the raw export succeeds: ' + el('pilot-status').text);
		assert.ok(/sensitivity0=12\n/.test(Buffer.from(exported.bytes).toString('latin1')),
			'the raw export reflects the settings edited after the last launch');
		// A bundle imported into an empty-callsign shell adopts the manifest
		// callsign, so the launch path resolves to the files just written.
		storeMap.delete('dxx.callsign');
		el('s-callsign').value = '';
		el('set-callsign').value = '';
		const gammaPlr = sandbox.DxxSettings.applySettingsToPlr(makeD1Plr({levels: 0}), sandbox.DxxShell.settings(), 'd1');
		const gammaZip = sandbox.DxxZip.createZip([
			{name: 'dxx-pilot.json', data: JSON.stringify({format: 'dxx-pilot-bundle', version: 2, game: 'd1',
				callsign: 'Gamma', shell: {launchFullscreen: false, smoothMs: 30}})},
			{name: 'gamma.plr', data: gammaPlr},
		]);
		const gamma = await sandbox.DxxShell.importPilotFile({name: 'bundle.zip', size: gammaZip.length,
			arrayBuffer: async () => gammaZip.buffer});
		assert.ok(gamma, 'the bundle import completes: ' + el('pilot-status').text);
		assert.strictEqual(storeMap.get('dxx.callsign'), 'Gamma', 'a bundle manifest supplies the callsign');
		assert.strictEqual(sandbox.DxxShell.pilotName(), 'gamma');
		assert.ok(shellIdb.has('/home/web/.d1x-rebirth/gamma.plr'));
		assert.strictEqual(storeMap.get('dxx.joinFullscreen'), '0', 'the bundle launch preference is applied');
		assert.strictEqual(storeMap.get('dxx.smooth'), '30', 'the bundle smoothing preference is applied');
		// Restore the shared shell preferences the later launch checks expect.
		storeMap.set('dxx.joinFullscreen', '1');
		storeMap.set('dxx.smooth', '120');
		sandbox.indexedDB = undefined;
		el('set-callsign').value = 'Bob';
		el('set-callsign').listeners.input();
		await settle();
	}

	// Pilot-owned settings: importing into one game/callsign profile must not
	// change the values another profile exports.
	{
		const isoIdb = makeIdbfs();
		sandbox.indexedDB = isoIdb;
		sandbox.DxxShell.setGame('d1');
		await settle();
		el('set-callsign').value = 'Iso One';
		el('set-callsign').listeners.input();
		await settle();
		el('set-kbturn').value = '2';
		el('set-kbturn').listeners.input();
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-callsign').value = 'Iso Two';
		el('set-callsign').listeners.input();
		await settle();
		el('set-kbturn').value = '16';
		el('set-kbturn').listeners.input();
		isoIdb.seed('/home/web/.d2x-rebirth/iso_two.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [16, 16, 16, 16, 16]}), 'latin1')));
		// Import a D1 .plx with a different sensitivity into the D1 profile.
		sandbox.DxxShell.setGame('d1');
		await settle();
		el('set-callsign').value = 'Iso One';
		el('set-callsign').listeners.input();
		await settle();
		const d1Plx = new Uint8Array(Buffer.from(makePlx('d1', {sens: [2, 2, 2, 2, 2]}), 'latin1'));
		const isoReport = await sandbox.DxxShell.importPilotFile({name: 'Iso One.plx', size: d1Plx.length,
			arrayBuffer: async () => d1Plx.buffer});
		assert.ok(isoReport, 'the D1 profile import completes: ' + el('pilot-status').text);
		assert.strictEqual(String(el('set-kbturn').value), '2');
		// The D2 profile keeps 16 and exports it.
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-callsign').value = 'Iso Two';
		el('set-callsign').listeners.input();
		await settle();
		assert.strictEqual(String(el('set-kbturn').value), '16', 'a D1 import does not change the D2 profile');
		const isoExport = await sandbox.DxxShell.exportPilot('raw');
		assert.ok(isoExport, 'the D2 profile export succeeds: ' + el('pilot-status').text);
		assert.ok(/sensitivity0=16\n/.test(Buffer.from(isoExport.bytes).toString('latin1')),
			'the D2 export uses the D2 profile, not the D1 import');
		sandbox.indexedDB = undefined;
		// Restore the game, callsign and shared preferences later launch tests use.
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-callsign').value = 'Bob';
		el('set-callsign').listeners.input();
		await settle();
	}

	// Per-profile storage: a save writes only that game/callsign profile, not
	// the legacy shared key, so an unsaved pilot starts from the defaults.
	{
		storeMap.delete('dxx.settings');
		sandbox.DxxShell.setGame('d1');
		await settle();
		el('set-callsign').value = 'Saved Pilot';
		el('set-callsign').listeners.input();
		await settle();
		el('set-kbturn').value = '5';
		el('set-kbturn').listeners.input();
		assert.strictEqual(saved().controls.keyboardSens.turn, 5);
		assert.ok(!storeMap.has('dxx.settings'), 'editing a pilot does not rewrite the legacy key');
		el('set-callsign').value = 'Fresh Pilot';
		el('set-callsign').listeners.input();
		await settle();
		assert.strictEqual(String(el('set-kbturn').value), '16', 'a never-saved pilot keeps the native keyboard sensitivity default');
		assert.ok(!storeMap.has('dxx.settings'), 'switching pilots still leaves the legacy key alone');
		el('set-callsign').value = 'Saved Pilot';
		el('set-callsign').listeners.input();
		await settle();
		assert.strictEqual(String(el('set-kbturn').value), '5', 'the saved pilot restores its own value');
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-callsign').value = 'Bob';
		el('set-callsign').listeners.input();
		await settle();
	}
	// A pilot the shell has never saved keeps its native engine values: the
	// profile is seeded from IDBFS, an export carries those values instead of
	// shell defaults, and later in-game changes are reconciled on exit.
	{
		const seedIdb = makeIdbfs();
		sandbox.indexedDB = seedIdb;
		seedIdb.seed('/home/web/.d2x-rebirth/seed_pilot.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [13, 4, 5, 6, 7]}), 'latin1')));
		seedIdb.seed('/home/web/.d2x-rebirth/descent.cfg',
			new Uint8Array(Buffer.from('DigiVolume=2\nMusicVolume=6\nGammaLevel=6\nAutoResolution=1\n', 'latin1')));
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Seed Pilot');
		storeMap.delete('dxx.settings:d2:seed_pilot');
		sandbox.DxxShell.setGame('d2');
		await settle();
		assert.strictEqual(sandbox.DxxShell.settings().audio.sfxVolume, 2,
			'a profile with no saved shell values keeps the stored SFX volume');
		assert.strictEqual(sandbox.DxxShell.settings().controls.keyboardSens.turn, 13,
			'and the stored turn sensitivity');
		const seedBundle = await sandbox.DxxShell.exportPilot('bundle');
		assert.ok(seedBundle, 'the seeded profile exports: ' + el('pilot-status').text);
		const seedEntries = await sandbox.DxxZip.extractFiles(seedBundle.bytes, () => true,
			{inflate: async () => { throw new Error('stored entries only expected'); }});
		const seedCfgOut = Buffer.from(seedEntries.find((e) => e.basename === 'descent.cfg').bytes).toString('latin1');
		assert.ok(/DigiVolume=2\n/.test(seedCfgOut), 'the export keeps the native volume, not the default 8');
		const seedPlxOut = Buffer.from(seedEntries.find((e) => e.basename === 'seed_pilot.plx').bytes).toString('latin1');
		assert.ok(/sensitivity0=13\n/.test(seedPlxOut), 'the export keeps the native sensitivity');
		// A shell edit still wins over the stored native value.
		el('set-kbturn').value = '15';
		el('set-kbturn').listeners.input();
		const editedExport = await sandbox.DxxShell.exportPilot('raw');
		assert.ok(/sensitivity0=15\n/.test(Buffer.from(editedExport.bytes).toString('latin1')),
			'an explicit shell edit is exported after the seed');
		// In-game menu changes reach the profile when the engine flushes and exits.
		seedIdb.seed('/home/web/.d2x-rebirth/seed_pilot.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [9, 4, 5, 6, 7]}), 'latin1')));
		seedIdb.seed('/home/web/.d2x-rebirth/descent.cfg',
			new Uint8Array(Buffer.from('DigiVolume=6\nMusicVolume=6\nGammaLevel=6\nAutoResolution=1\n', 'latin1')));
		calls.length = 0;
		sandbox.DxxShell.reloadToBrowser();
		await new Promise((r) => setTimeout(r, 20));
		assert.strictEqual(sandbox.DxxShell.settings().controls.keyboardSens.turn, 9,
			'an in-game change is reconciled on exit');
		assert.strictEqual(sandbox.DxxShell.settings().audio.sfxVolume, 6);
		assert.ok(calls.includes('reload'), 'the page still reloads after reconciliation');
		sandbox.indexedDB = undefined;
		storeMap.set('dxx.callsign', 'Bob');
	}

	// A first settings edit must not discard the still-pending native seed; the
	// edited field is replayed over the native values the read returns.
	{
		const delayedIdb = makeIdbfs();
		delayedIdb.seed('/home/web/.d2x-rebirth/delay_pilot.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [13, 4, 5, 6, 7]}), 'latin1')));
		sandbox.indexedDB = delayedIdb;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Delay Pilot');
		storeMap.delete('dxx.settings:d2:delay_pilot');
		const realSeed = sandbox.DxxSettings.settingsFromPilotFiles;
		let releaseSeed;
		sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise((resolve) => { releaseSeed = resolve; });
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-music').value = '1';
		el('set-music').listeners.input();
		assert.strictEqual(storeMap.has('dxx.settings:d2:delay_pilot'), false,
			'the first edit does not save defaults while the native seed is pending');
		releaseSeed({controls: {keyboardSens: {turn: 13}}});
		await settle();
		sandbox.DxxSettings.settingsFromPilotFiles = realSeed;
		assert.strictEqual(sandbox.DxxShell.settings().controls.keyboardSens.turn, 13,
			'untouched fields keep the native value after a first edit');
		assert.strictEqual(sandbox.DxxShell.settings().audio.musicVolume, 1,
			'the edited field is replayed over the native seed');
		assert.strictEqual(saved().controls.keyboardSens.turn, 13, 'the merged seed is persisted');
		assert.strictEqual(saved().audio.musicVolume, 1);
		const delayExport = await sandbox.DxxShell.exportPilot('raw');
		assert.ok(delayExport, 'a profile seeded after a pending edit exports: ' + el('pilot-status').text);
		assert.ok(/sensitivity0=13\n/.test(Buffer.from(delayExport.bytes).toString('latin1')),
			'the export keeps the untouched native sensitivity');
		sandbox.indexedDB = undefined;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Bob');
		await settle();
	}

	// A pending native read and the edits made during it belong to the profile
	// they started on.  Switching games must not drop the edit or apply it to
	// the other pilot.
	{
		const switchIdb = makeIdbfs();
		switchIdb.seed('/home/web/.d2x-rebirth/switch_pilot.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [13, 4, 5, 6, 7]}), 'latin1')));
		sandbox.indexedDB = switchIdb;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Switch Pilot');
		storeMap.delete('dxx.settings:d2:switch_pilot');
		storeMap.delete('dxx.settings:d1:switch_pilot');
		const realSeed = sandbox.DxxSettings.settingsFromPilotFiles;
		let releaseD2;
		sandbox.DxxSettings.settingsFromPilotFiles = (deps, g) => (g === 'd2'
			? new Promise((resolve) => { releaseD2 = resolve; })
			: Promise.resolve(null));
		sandbox.DxxShell.setGame('d2');
		await settle();
		el('set-music').value = '1';
		el('set-music').listeners.input();
		// Switch while the D2 read is still running, then let it finish.
		sandbox.DxxShell.setGame('d1');
		await settle();
		releaseD2({controls: {keyboardSens: {turn: 13}}});
		await settle();
		const d2Saved = JSON.parse(storeMap.get('dxx.settings:d2:switch_pilot'));
		assert.strictEqual(d2Saved.audio.musicVolume, 1,
			'an edit made while the native read was pending survives a game switch');
		assert.strictEqual(d2Saved.controls.keyboardSens.turn, 13, 'and the native values are merged into that profile');
		const d1Saved = storeMap.get('dxx.settings:d1:switch_pilot');
		assert.ok(!d1Saved || JSON.parse(d1Saved).controls.keyboardSens.turn !== 13,
			'the native D2 values are not written to the D1 profile');
		sandbox.DxxSettings.settingsFromPilotFiles = realSeed;
		sandbox.DxxShell.setGame('d2');
		await settle();
		assert.strictEqual(String(el('set-music').value), '1', 'the profile shows its deferred edit on return');
		assert.strictEqual(String(el('set-kbturn').value), '13', 'and the merged native sensitivity');
		sandbox.indexedDB = undefined;
		storeMap.set('dxx.callsign', 'Bob');
		await settle();
	}

	// Export waits for the selected profile's native read.  A stalled read is
	// reported and no defaults are written or exported over the stored pilot.
	{
		const stalledIdb = makeIdbfs();
		stalledIdb.seed('/home/web/.d2x-rebirth/stalled_pilot.plx',
			new Uint8Array(Buffer.from(makePlx('d2', {sens: [13, 4, 5, 6, 7]}), 'latin1')));
		sandbox.indexedDB = stalledIdb;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Stalled Pilot');
		storeMap.delete('dxx.settings:d2:stalled_pilot');
		const realSeed = sandbox.DxxSettings.settingsFromPilotFiles;
		sandbox.DxxSettings.settingsFromPilotFiles = () => new Promise(() => {});
		sandbox.DxxShell.setGame('d2');
		await settle();
		const stalledExport = await sandbox.DxxShell.exportPilot('raw');
		assert.strictEqual(stalledExport, null, 'a stalled native read blocks the export');
		assert.match(el('pilot-status').text, /could not be read/i, 'the storage timeout is reported');
		assert.strictEqual(storeMap.has('dxx.settings:d2:stalled_pilot'), false,
			'no defaults profile is written while the read is stalled');
		sandbox.DxxSettings.settingsFromPilotFiles = realSeed;
		sandbox.indexedDB = undefined;
		storeMap.set('dxx.callsign', 'Bob');
		await settle();
	}

	// A genuine IndexedDB failure (not just a missing database) rejects, so the
	// profile keeps its unread native values: no defaults are written, and both
	// export and launch report the storage error instead of starting over.
	{
		const failingIdb = {open: () => {
			const req = {};
			setImmediate(() => {
				req.error = new Error('storage unavailable');
				if (req.onerror) req.onerror();
			});
			return req;
		}};
		sandbox.indexedDB = failingIdb;
		cacheState.files = RETAIL_D2;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Fail Pilot');
		storeMap.delete('dxx.settings:d2:fail_pilot');
		sandbox.DxxShell.setGame('d2');
		await settle();
		await sandbox.DxxShell.refreshData();
		assert.strictEqual(storeMap.has('dxx.settings:d2:fail_pilot'), false,
			'a real storage failure does not persist shell defaults over the pilot');
		const failedExport = await sandbox.DxxShell.exportPilot('raw');
		assert.strictEqual(failedExport, null, 'a failed native read blocks the export');
		assert.match(el('pilot-status').text, /could not be read/i, 'the storage error is reported');
		const hadModule = sandbox.Module;
		sandbox.DxxShell.start(false, '');
		await settle();
		assert.strictEqual(sandbox.Module, hadModule, 'a failed native read blocks the launch');
		assert.match(el('pilot-status').text, /could not be read/i, 'and reports the same storage error');
		sandbox.indexedDB = undefined;
		cacheState.files = SHAREWARE_D1.concat(SHAREWARE_D2);
		await sandbox.DxxShell.refreshData();
		storeMap.set('dxx.callsign', 'Bob');
		await settle();
	}

	// An export is bound to the profile selected when it starts: switching game
	// or callsign while the native read is pending aborts it rather than
	// exporting a different pilot with this profile's settings.
	{
		const raceIdb = makeIdbfs();
		sandbox.indexedDB = raceIdb;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Race Pilot');
		for (const key of ['dxx.settings:d2:race_pilot', 'dxx.settings:d1:race_pilot',
			'dxx.settings:d2:race_two', 'dxx.settings:d2:race_three'])
			storeMap.delete(key);
		const realSeed = sandbox.DxxSettings.settingsFromPilotFiles;
		const releases = {};
		sandbox.DxxSettings.settingsFromPilotFiles = (deps, g, cs) =>
			new Promise((resolve) => { releases[g + ':' + cs] = resolve; });
		sandbox.DxxShell.setGame('d2');
		await settle();
		const gameSwitchExport = sandbox.DxxShell.exportPilot('raw');
		await settle();
		sandbox.DxxShell.setGame('d1');
		await settle();
		releases['d2:Race Pilot'](null);
		assert.strictEqual(await gameSwitchExport, null, 'a game switch during the pending read aborts the export');
		assert.match(el('pilot-status').text, /changed/i, 'the cancelled export explains why');
		releases['d1:Race Pilot'](null);
		await settle();
		// Callsign change on the same game.
		sandbox.DxxShell.setGame('d2');
		await settle();
		releases['d2:Race Pilot'](null);
		await settle();
		el('set-callsign').value = 'Race Two';
		el('set-callsign').listeners.input();
		await settle();
		const callsignSwitchExport = sandbox.DxxShell.exportPilot('raw');
		await settle();
		el('set-callsign').value = 'Race Three';
		el('set-callsign').listeners.input();
		await settle();
		releases['d2:Race Two'](null);
		assert.strictEqual(await callsignSwitchExport, null, 'a callsign change during the pending read aborts the export');
		assert.match(el('pilot-status').text, /changed/i);
		releases['d2:Race Three'](null);
		await settle();
		// A callsign change while a launch is waiting for its native read must
		// not start the engine on the newly selected pilot.
		cacheState.files = RETAIL_D2;
		await sandbox.DxxShell.refreshData();
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Launch One');
		storeMap.delete('dxx.settings:d2:launch_one');
		storeMap.delete('dxx.settings:d2:launch_two');
		sandbox.DxxShell.setGame('d2');
		await settle();
		const hadModule = sandbox.Module;
		sandbox.DxxShell.start(false, '');
		await settle();
		el('set-callsign').value = 'Launch Two';
		el('set-callsign').listeners.input();
		await settle();
		releases['d2:Launch One'](null);
		await settle();
		assert.strictEqual(sandbox.Module, hadModule, 'a callsign change during the pending launch aborts the boot');
		assert.match(el('pilot-status').text, /changed/i, 'the cancelled launch explains why');
		releases['d2:Launch Two'](null);
		await settle();
		cacheState.files = SHAREWARE_D1.concat(SHAREWARE_D2);
		await sandbox.DxxShell.refreshData();
		sandbox.DxxSettings.settingsFromPilotFiles = realSeed;
		sandbox.indexedDB = undefined;
		storeMap.set('dxx.game', 'd2');
		storeMap.set('dxx.callsign', 'Bob');
		await settle();
	}


	// The launch checks below run on the D2 profile.  Settings are owned per
	// game and callsign, so seed the D2/Bob profile with the values the engine
	// payload assertions inspect, then exercise the D2-only controls.
	const d2Profile = sandbox.DxxSettings.defaults();
	d2Profile.graphics.resMode = '1024x768';
	d2Profile.graphics.hudMode = 2;
	d2Profile.graphics.cockpit = 3;
	d2Profile.graphics.multiPing = true;
	d2Profile.graphics.reticleType = 5;
	d2Profile.graphics.reticleSize = 3;
	d2Profile.graphics.reticleColor = [0, 0, 0, 96];
	d2Profile.audio.sfxVolume = 5;
	d2Profile.audio.reverseStereo = true;
	d2Profile.audio.musicType = 0;
	d2Profile.graphics.movieSmoothing = true;
	d2Profile.gameplay.missileView = 2;
	d2Profile.gameplay.headlightDefault = false;
	d2Profile.gameplay.autoSelect = 2;
	d2Profile.gameplay.cycleAutoSelect = true;
	d2Profile.gameplay.autosaveInterval = 900;
	d2Profile.gameplay.autoLeveling = false;
	d2Profile.controls.mouseInvert.pitch = true;
	d2Profile.controls.mouseDead = 4;
	d2Profile.controls.keyboardSens.turn = 12;
	d2Profile.controls.mouseSens.pitch = 7;
	d2Profile.controls.mouseAxes.pitch = 2;
	d2Profile.controls.mouseButtons.fire_primary = 2;
	d2Profile.controls.mouseOverrun.pitch = 6;
	d2Profile.controls.mouseWeapons.weapon_1 = 3;
	d2Profile.controls.joystickButtons.fire_primary = 4;
	d2Profile.controls.joystickWeapons.weapon_2 = 9;
	d2Profile.controls.joystickAxes.turn = 2;
	d2Profile.controls.joystickInvert.turn = true;
	d2Profile.controls.joystickSens.turn = 5;
	d2Profile.controls.joystickLinear.turn = 11;
	d2Profile.controls.mouseFlightSim = true;
	d2Profile.controls.mouseFSIndicator = false;
	storeMap.set('dxx.settings:d2:' + sandbox.DxxSettings.pilotFileBase('Bob'),
		JSON.stringify(sandbox.DxxSettings.sanitize(d2Profile)));
	sandbox.DxxShell.setGame('d2');
	await settle();
	assert.strictEqual(keyButton('afterburner').text, 'ShiftLeft');
	assert.strictEqual(keyButton('headlight').text, 'H');
	assert.strictEqual(keyButton('energy_to_shield').text, 'T');
	assert.strictEqual(keyButton('toggle_bomb').text, 'Unbound');
	assert.strictEqual(findKeyAlt('toggle_bomb'), undefined, 'Toggle Bomb has no alternate slot');
	assert.strictEqual(keyButton('marker').text, 'F4');
	assert.strictEqual(findKeyAlt('marker'), undefined, 'the marker key has no alternate slot');
	// F4 stays reserved while the marker uses it, then becomes bindable once
	// the marker moves (the engine releases F4 in that state).
	keyButton('fire_primary').listeners.click();
	press('F4');
	assert.strictEqual(saved().controls.keys.fire_primary, null, 'F4 is refused while the marker still uses it');
	keyButton('marker').listeners.click();
	press('KeyM');
	assert.strictEqual(saved().controls.keys.marker, 'KeyM', 'the marker moved off F4');
	keyButton('fire_primary').listeners.click();
	press('F4');
	assert.strictEqual(saved().controls.keys.fire_primary, 'F4', 'F4 binds an ordinary action after the marker moved');
	el('keys-reset').listeners.click();
	assert.strictEqual(el('key-body').children.length, 30 + 10, 'D2 shows all 30 controls (including marker) plus the 10 weapon keys');
	assert.strictEqual(el('set-missileview-row').hidden, false, 'D2 offers missile view');
	assert.strictEqual(el('set-headlight-row').hidden, false, 'D2 offers headlight by default');
	assert.strictEqual(el('set-moviesmooth-row').hidden, false, 'D2 offers cutscene smoothing');
	assert.strictEqual(el('set-bombgauge-row').hidden, true, 'the D1 bomb counter is hidden on D2');
	for (const id of ['set-escort-row', 'set-thief-absent-row', 'set-thief-energy-row', 'set-moviesubtitles-row', 'set-guided-row'])
		assert.strictEqual(el(id).hidden, false, 'D2 shows ' + id);
	el('set-guidedbig').checked = true;
	el('set-guidedbig').listeners.input();
	el('set-escorthotkeys').checked = false;
	el('set-escorthotkeys').listeners.input();
	el('set-thiefabsent').checked = true;
	el('set-thiefabsent').listeners.input();
	el('set-thiefnoenergy').checked = true;
	el('set-thiefnoenergy').listeners.input();
	el('set-moviesubtitles').checked = true;
	el('set-moviesubtitles').listeners.input();
	assert.strictEqual(saved().gameplay.guidedInBigWindow, true);
	assert.strictEqual(saved().gameplay.escortHotKeys, false);
	assert.strictEqual(saved().gameplay.thiefAbsent, true);
	assert.strictEqual(saved().gameplay.thiefNoEnergyWeapons, true);
	assert.strictEqual(saved().gameplay.movieSubtitles, true);
	el('set-primaryorder').value = '0,1,2,3,4,5,6,7,8,9,255';
	el('set-primaryorder').listeners.input();
	assert.strictEqual(saved().gameplay.primaryOrder.d2[0], 0, 'the D2 primary weapon order persists');
	el('set-primaryorder').value = '0,0,1';
	el('set-primaryorder').listeners.input();
	assert.strictEqual(saved().gameplay.primaryOrder.d2[0], 0, 'an invalid order is ignored');
	assert.deepStrictEqual(el('set-cockpit').options.map((o) => o.value), ['0', '2', '3'], 'both games offer the three view styles');
	assert.strictEqual(el('set-missileview').value, '2');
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
	el('play-surface').requestFullscreen = () => { fullscreenRequests++; return Promise.resolve(); };
	sandbox.navigator = {keyboard: {lock: () => { keyboardLocks++; return Promise.resolve(); }}};
	const scripts = [];
	doc.body.appendChild = (s) => scripts.push(s);
	sandbox.Module = undefined;
	// Rebinding Digit1 to Flare in the modal displaces weapon 1; the clear must survive boot.
	keyButton('flare').listeners.click();
	press('Digit1');
	assert.strictEqual(saved().controls.keys.weapon_1, null, 'Digit1 moved off weapon 1');

	// Join and boot need retail data cached (a demo-only cache opens Game Data instead, see below).
	cacheState.files = RETAIL_D2;
	await sandbox.DxxShell.refreshData();
	// Create and Edit send the room-rule checkboxes to the gateway.
	{
		const {createRoom, lobbyHostCall} = sandbox.DxxBrowser;
		const WebSocket = sandbox.WebSocket;
		const requests = [], edits = [];
		const room = {id: 'team-damage-test', lobby: true, ws_url: '/ws/lobby/team-damage-test', host_token: 'host-secret'};
		let socket;
		sandbox.WebSocket = class {
			constructor() { socket = this; this.readyState = 1; }
			close() {}
		};
		sandbox.DxxBrowser.createRoom = async (_deps, _base, body) => {
			requests.push(body);
			return room;
		};
		try {
			storeMap.set('dxx.callsign', 'Ace');
			el('btn-create').listeners.click();
			assert.strictEqual(el('create-modal').hidden, false);
			assert.strictEqual(el('cg-teamdamage').checked, true);
			assert.strictEqual(el('cg-teamdamage-row').hidden, true);
			assert.strictEqual(el('cg-reactorinvul').checked, false);
			const mode = el('cg-mode');
			for (const [value, teamDamageHidden, reactorHidden] of [
				['team_anarchy', false, false], ['anarchy', true, false], ['coop', true, true], ['hoard', true, true], ['capture_flag', false, false],
			]) {
				mode.value = value;
				mode.listeners.change();
				assert.strictEqual(el('cg-teamdamage-row').hidden, teamDamageHidden, value);
				assert.strictEqual(el('cg-reactorinvul-row').hidden, reactorHidden, value);
			}
			el('cg-teamdamage').checked = false;
			el('cg-reactorinvul').checked = true;
			await el('create-form').listeners.submit({preventDefault() {}});
			assert.strictEqual(requests.length, 1);
			assert.strictEqual(requests[0].mode, 'capture_flag');
			assert.strictEqual(requests[0].team_damage, false);
			assert.strictEqual(requests[0].reactor_invincible, true);
			const state = {type: 'state', state: 'lobby', game: 'd2x', name: 'Test', mode: 'capture_flag',
				level: 1, max_players: 8, kill_goal: 0, time_limit: 0, host: 'Ace', team_damage: false, reactor_invincible: true,
				players: [{slot: 1, name: 'Ace', host: true, team: 'blue'}]};
			socket.onmessage({data: JSON.stringify(state)});
			assert.match(el('lb-rules').textContent, /, invincible reactor$/);
			el('lb-edit').listeners.click();
			assert.strictEqual(el('cg-teamdamage').checked, false);
			assert.strictEqual(el('cg-reactorinvul-row').hidden, false);
			assert.strictEqual(el('cg-reactorinvul').checked, true);
			sandbox.DxxBrowser.lobbyHostCall = async (_deps, _base, _id, _token, method, _suffix, body) => {
				edits.push({method, body});
				return {ok: true, status: 200, body: {...state, team_damage: body.team_damage, reactor_invincible: body.reactor_invincible}};
			};
			el('cg-teamdamage').checked = true;
			el('cg-reactorinvul').checked = false;
			await el('create-form').listeners.submit({preventDefault() {}});
			assert.strictEqual(edits.length, 1);
			assert.strictEqual(edits[0].method, 'PATCH');
			assert.strictEqual(edits[0].body.team_damage, true);
			assert.strictEqual(edits[0].body.reactor_invincible, false);
			assert.match(el('lb-rules').textContent, /, team damage on$/);
			assert.doesNotMatch(el('lb-rules').textContent, /invincible reactor/);
			socket.onmessage({data: JSON.stringify({...state, mode: 'hoard'})});
			assert.doesNotMatch(el('lb-rules').textContent, /invincible reactor/);
			el('lb-leave').listeners.click();
			el('btn-create').listeners.click();
			assert.strictEqual(el('cg-teamdamage').checked, true, 'reopening Create restores the default');
			el('cg-cancel').listeners.click();
		} finally {
			sandbox.WebSocket = WebSocket;
			sandbox.DxxBrowser.createRoom = createRoom;
			sandbox.DxxBrowser.lobbyHostCall = lobbyHostCall;
			sessionMap.delete('dxx.hostToken.' + room.id);
		}
	}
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
	assert.strictEqual(sandbox.Module.dxxWebSettings.hudMode, 2);
	assert.strictEqual(sandbox.Module.dxxWebSettings.cockpit, 3);
	assert.strictEqual(sandbox.Module.dxxWebSettings.hudPing, 1);
	assert.strictEqual(sandbox.Module.dxxWebSettings.reverseStereo, 1);
	assert.strictEqual(sandbox.Module.dxxWebSettings.mouseX, 8, 'the mouse turn sensitivity reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.mouseY, 7, 'the mouse pitch sensitivity reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.missileView, 2);
	assert.strictEqual(sandbox.Module.dxxWebSettings.headlightDefault, 0);
	assert.strictEqual(sandbox.Module.dxxWebSettings.reticleType, 5, 'reticle type reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.reticleSize, 3);
	assert.strictEqual(sandbox.Module.dxxWebSettings.autoSelect, 2, 'weapon autoselect reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.cycleAutoSelect, 1);
	// P7-10: the native control envelope stays with the pilot's .plr/.plx, so a
	// saved shell profile cannot widen or narrow how the ship feels to fly.
	for (const gone of ['mouseDead', 'kbSensTurn', 'mouseFlightSim', 'mouseFSIndicator', 'autoLeveling',
		'mouseSensPitch', 'ma13', 'mi14', 'mb0', 'mo1', 'jb0', 'ja15', 'ji16', 'jsSens0', 'jsLinear0', 'wsj1', 'wsm2'])
		assert.strictEqual(sandbox.Module.dxxWebSettings[gone], undefined, 'boot payload leaves ' + gone + ' to the pilot file');
	for (let slot = 0; slot < 30; slot += 3) {
		const v = sandbox.Module.dxxWebSettings['wsb' + slot];
		assert.ok(Number.isInteger(v) && v >= 0 && v <= 0xff, 'boot payload carries wsb' + slot);
		assert.strictEqual(sandbox.Module.dxxWebSettings['wsj' + (slot + 1)], undefined, 'no wsj in boot payload');
		assert.strictEqual(sandbox.Module.dxxWebSettings['wsm' + (slot + 2)], undefined, 'no wsm in boot payload');
	}
	assert.strictEqual(sandbox.Module.dxxWebSettings.wsb0, 0xff, 'Digit1 rebound to Flare clears native weapon 1 at boot');
	assert.strictEqual(sandbox.Module.dxxWebSettings.musicType, 0, 'the music type reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.movieSmoothing, 1, 'cutscene smoothing reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.autosaveInterval, 900, 'the autosave interval reaches the engine');
	assert.strictEqual(sandbox.Module.dxxWebSettings.reticleA, 12, 'reticle alpha converts 96/255 to native 12');
	assert.strictEqual(sandbox.Module.dxxWebSettings.markerKey, 0x3e, 'D2 marker placement is bindable');
	assert.strictEqual(sandbox.Module.dxxWebSettings.kb52, 0x23, 'D2 headlight is still H');
	assert.strictEqual(el('settings-modal').hidden, true, 'modals close on boot');
	assert.strictEqual(scripts.length, 1);
	assert.strictEqual(scripts[0].src, '/game/d2x-rebirth/d2x-rebirth.js');
	const M = sandbox.Module;
	assert.strictEqual(M.dxxTouchMode, false, 'desktop boots with mouse mode');
	docListeners.pointerdown({pointerType: 'touch'});
	assert.strictEqual(M.dxxTouchMode, true);
	assert.ok(bodyClasses.has('touch-mode'));
	assert.ok(!bodyClasses.has('portrait-play'));
	docListeners.pointerdown({pointerType: 'mouse'});
	assert.strictEqual(M.dxxTouchMode, false);
	assert.ok(!bodyClasses.has('touch-mode'));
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
	const reportDesktopContext = (context) => {
		M.dxxTouchContext = context;
		M.dxxOnTouchContext(context);
	};
	reportDesktopContext('flight');
	M.dxxOnTransport({transport: 'WebRTC', rtt: 31.6, jitter: 3.4});
	assert.strictEqual(transportHUD.hidden, true, 'the readout is hidden in flight');
	assert.strictEqual(transportHUD.textContent, 'WebRTC · RTT 32 ms · Jitter 3 ms');
	reportDesktopContext('menu');
	assert.strictEqual(transportHUD.hidden, false, 'opening the menu shows the readout');
	reportDesktopContext('automap');
	assert.strictEqual(transportHUD.hidden, true, 'the automap hides the readout');
	M.dxxOnTransport({transport: 'WebRTC', rtt: 45, jitter: 6});
	assert.strictEqual(transportHUD.hidden, true, 'new timings leave the automap readout hidden');
	reportDesktopContext('menu');
	assert.strictEqual(transportHUD.hidden, false);
	assert.strictEqual(transportHUD.textContent, 'WebRTC · RTT 45 ms · Jitter 6 ms', 'the menu shows the latest timings');
	bodyClasses.delete('in-game');
	M.dxxOnTransport({transport: 'WSS', rtt: null, jitter: null});
	assert.strictEqual(transportHUD.textContent, 'WSS · RTT — · Jitter —');
	assert.strictEqual(transportHUD.hidden, true, 'the readout stays hidden outside the game in menu context');
	bodyClasses.add('in-game');
	M.dxxOnTransport(null);
	reportDesktopContext('menu');
	assert.strictEqual(transportHUD.hidden, true, 'a menu without transport info has no readout');
	// Boot overlay: Loading, Connecting, Waiting for pilots, hidden at gameplay and on fatal.
	{
		const overlay = el('boot-overlay'), status = el('boot-status');
		assert.strictEqual(overlay.hidden, false, 'the overlay shows once a join starts');
		assert.strictEqual(status.text, 'Connecting…', 'postRun opened the transport');
		M.dxxOnStartHeld();
		assert.strictEqual(status.text, 'Waiting for other pilots…');
		assert.strictEqual(overlay.hidden, false);
		M.dxxGameplayActive = true;
		assert.strictEqual(overlay.hidden, true, 'gameplay hides the overlay');
		M.dxxOnStartHeld();
		assert.strictEqual(overlay.hidden, true, 'a late start hold does not bring it back');
		M.dxxGameplayActive = false;
		overlay.hidden = false;
		M.onAbort('boom');
		assert.strictEqual(overlay.hidden, true, 'a fatal abort uncovers the error');
		overlay.hidden = false;
		M.dxxOnDataError(new Error('x'));
		assert.strictEqual(overlay.hidden, true, 'a data error uncovers the error');
		// A second boot in the same tab (after a failed engine load) shows it again.
		scripts[0].onerror();
		assert.strictEqual(overlay.hidden, true, 'a load error hides it');
		sandbox.matchMedia = () => ({matches: true});
		sandbox.screen = {width: 390, height: 844};
		sandbox.getComputedStyle = () => ({getPropertyValue: () => '34px'});
		sandbox.innerWidth = 390;
		sandbox.innerHeight = 844;
		winListeners.resize();
		assert.ok(bodyClasses.has('phone'));
		assert.ok(!bodyClasses.has('portrait-play'), 'portrait launcher stays available');
		sandbox.DxxShell.joinServer({id: 's', game: 'd2x', online: true, ws_url: '/ws/game/s'});
		assert.strictEqual(scripts.length, 2);
		assert.strictEqual(sandbox.Module.dxxWebSettings.cockpit, 2, 'phone boots in status bar mode');
		assert.strictEqual(sandbox.Module.dxxTouchMode, true);
		assert.ok(bodyClasses.has('portrait-play'));
		assert.equal(el('play-surface').style['--portrait-game-height'], '292.5px');
		assert.equal(el('play-surface').style['--portrait-offset'], '80.75px');
		docListeners.pointerdown({pointerType: 'mouse'});
		assert.strictEqual(sandbox.Module.dxxTouchMode, true, 'a phone stays in touch mode after mouse input');
		sandbox.screen = {width: 844, height: 390};
		sandbox.innerWidth = 844;
		sandbox.innerHeight = 390;
		winListeners.orientationchange();
		assert.ok(bodyClasses.has('phone'));
		assert.ok(!bodyClasses.has('portrait-play'));
		const controls = el('touch-controls'), phoneModule = sandbox.Module;
		const menuPad = el('touch-menu-pad');
		const burnerTemplate = {
			content: {firstElementChild: {cloneNode: () => new El('burner')}},
			after: button => controls.appendChild(button),
		};
		controls.querySelector = selector => selector === '#touch-burner-template' ? burnerTemplate : null;
		const reportContext = (context) => {
			phoneModule.dxxTouchContext = context;
			phoneModule.dxxOnTouchContext(context);
		};
		let resets = 0;
		phoneModule.dxxTouch = {reset: () => resets++};
		assert.strictEqual(controls.hidden, true, 'boot and title menus leave controls hidden');
		assert.strictEqual(menuPad.hidden, true, 'the pad stays hidden before runtime initialization');
		phoneModule.dxxTouchContext = 'menu';
		phoneModule.onRuntimeInitialized();
		assert.strictEqual(menuPad.hidden, false, 'the pad is available in the initial menu context');
		reportContext('flight');
		phoneModule.dxxOnTransport({transport: 'WebRTC', rtt: 32, jitter: 3});
		assert.strictEqual(controls.hidden, false, 'landscape flight shows the controls');
		assert.strictEqual(transportHUD.hidden, true, 'the readout stays hidden with the flight controls');
		assert.strictEqual(menuPad.hidden, true);
		assert.deepEqual(controls.children.map(button => button.id), ['burner']);
		reportContext('automap');
		assert.strictEqual(controls.hidden, true);
		assert.strictEqual(menuPad.hidden, true);
		assert.equal(controls.children.length, 0);
		assert.strictEqual(resets, 1);
		reportContext('flight');
		reportContext('menu');
		assert.strictEqual(controls.hidden, true);
		assert.strictEqual(menuPad.hidden, false);
		assert.strictEqual(transportHUD.hidden, false, 'the phone shows the readout with the menu pad');
		assert.strictEqual(resets, 2);
		reportContext('flight');
		sandbox.matchMedia = () => ({matches: false});
		winListeners.resize();
		assert.ok(!bodyClasses.has('phone'));
		assert.strictEqual(sandbox.Module.dxxTouchMode, false);
		assert.strictEqual(controls.hidden, true, 'desktop hides controls even in flight');
		reportContext('menu');
		assert.strictEqual(menuPad.hidden, true, 'desktop hides the pad in menus');
		assert.strictEqual(resets, 3);
		assert.strictEqual(overlay.hidden, false, 'the next match shows it again');
		assert.strictEqual(status.text, 'Loading…');
		sandbox.Module.dxxGameplayActive = true;
		assert.strictEqual(overlay.hidden, true);
		sandbox.Module.dxxGameplayActive = false;
		assert.ok(/id="boot-overlay"[\s\S]*<img id="boot-art"[^>]*alt=""[\s\S]*id="boot-status"/.test(html), 'overlay holds a decorative image above the status');
		assert.ok(!/<svg/.test(html.slice(html.indexOf('id="boot-overlay"'), html.indexOf('id="boot-status"'))), 'no SVG missile');
		assert.ok(!/boot-missile|boot-spin|boot-pulse/.test(css), 'the SVG missile CSS is gone');
		assert.strictEqual(el('boot-art').src, '/assets/d2-earthshaker.gif', 'a D2 join shows the Earthshaker GIF');
		assert.ok(/#boot-overlay\s*\{[^}]*pointer-events:\s*none/.test(css), 'the overlay never takes the pointer');
		M.dxxGameplayActive = false;
		// Singleplayer: the title screens and menu come before any level, so the overlay hides once the engine runs.
		sandbox.Module.onAbort('x');
		scripts[scripts.length - 1].onerror();
		const spBefore = scripts.length;
		sandbox.DxxShell.start(false, '');
		await settle();
		assert.strictEqual(scripts.length, spBefore + 1, 'singleplayer boots the engine');
		const SP = sandbox.Module;
		assert.ok(!SP.arguments.includes('-notitles'), 'singleplayer keeps the title screens');
		assert.strictEqual(overlay.hidden, false, 'Loading shows while the engine downloads');
		assert.strictEqual(status.text, 'Loading…');
		SP.postRun[0]();
		assert.strictEqual(SP.dxxGameplayActive, false);
		assert.strictEqual(overlay.hidden, true, 'a running singleplayer engine uncovers the menus');
		sandbox.Module = M;
	}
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

	// A gateway room's engine exit opens its lobby window at once. Timers run on a fake clock.
	{
		const M = sandbox.Module;
		const realSetTimeout = sandbox.setTimeout, realClearTimeout = sandbox.clearTimeout;
		const realFetch = sandbox.fetch, realIdb = sandbox.indexedDB, realFlush = M.dxxFlushFS;
		const turn = () => new Promise((r) => setImmediate(r));
		const WINDOW_MS = 10000;
		let now = 0, seq = 0;
		const timers = new Map();
		sandbox.setTimeout = (fn, ms) => { const id = ++seq; timers.set(id, {fn, due: now + (ms || 0), id}); return id; };
		sandbox.clearTimeout = (id) => { timers.delete(id); };
		// Runs every timer due within ms, earliest first and in the order they were set.
		const advance = async (ms) => {
			const until = now + ms;
			for (;;) {
				let next = null;
				for (const t of timers.values())
					if (t.due <= until && (!next || t.due < next.due || (t.due === next.due && t.id < next.id)))
						next = t;
				if (!next)
					break;
				timers.delete(next.id);
				now = next.due;
				next.fn();
				await turn();
			}
			now = until;
		};
		// Each room check takes the next scripted answer: a room state, 404, a network error, or a stall the test
		// answers by hand.
		const polls = [], stalls = [];
		let pollCount = 0;
		sandbox.indexedDB = undefined;
		sandbox.fetch = async (u, init) => {
			if (!u.startsWith('/api/servers/'))
				return realFetch(u, init);
			pollCount++;
			const answer = polls.length > 1 ? polls.shift() : polls[0];
			if (answer === 'error')
				throw new Error('offline');
			if (answer === 404)
				return {ok: false, status: 404};
			if (answer === 'stall')
				return new Promise((resolve) => stalls.push(resolve));
			return {ok: true, status: 200, json: async () => (typeof answer === 'object' ? Object.assign({id: 's'}, answer) : {id: 's', state: answer})};
		};
		const hostKey = 'dxx.hostToken.s';
		const reset = () => { calls.length = 0; polls.length = 0; stalls.length = 0; pollCount = 0; };
		// Lobby sockets: each records what the page sends.  enterLobby opens a lobby window for room id with the
		// listing fields given; lobbyState tells that socket who the host is, as the gateway roster does.
		const sockets = [], hostCalls = [];
		const realWebSocket = sandbox.WebSocket;
		sandbox.WebSocket = class { constructor(u) { this.url = u; this.sent = []; sockets.push(this); } send(m) { this.sent.push(JSON.parse(m)); } close() {} };
		const me = () => storeMap.get('dxx.callsign');
		const enterLobby = async (id, extra) => {
			sandbox.DxxShell.joinServer(Object.assign({id: id, name: 'Lobby', game: 'd2x', online: true, state: 'lobby', ws_url: '/ws/lobby/' + id,
				players: 1, max_players: 8, player_list: []}, extra));
			for (let i = 0; i < 4; i++)
				await turn();
			return sockets[sockets.length - 1];
		};
		const lobbyState = (ws, host) => ws.onmessage({data: JSON.stringify({type: 'state', name: 'Lobby', game: 'd2x', mode: 'anarchy', level: 1,
			kill_goal: 0, time_limit: 0, max_players: 8, host: host, players: [{slot: 0, name: me(), host: host === me()}]})});
		const startLobbyMatch = async (ws) => {
			ws.onmessage({data: JSON.stringify({type: 'starting', ws_url: '/ws/game/x', token: 'tok'})});
			for (let i = 0; i < 4; i++)
				await turn();
		};
		// The lobby seats this browser as host, so the room it starts is a confirmed host's.
		const bootAsHost = async (id) => {
			const ws = await enterLobby(id);
			lobbyState(ws, me());
			await startLobbyMatch(ws);
		};
		try {
			// A lobby state event as the gateway sends it for a room in the given phase.
			const phaseState = (ws, host, phase, extra) => ws.onmessage({data: JSON.stringify(Object.assign({type: 'state', name: 'Match', game: 'd2x', mode: 'anarchy',
				level: 1, kill_goal: 0, time_limit: 0, max_players: 8, host: host, state: phase,
				players: [{slot: 1, name: me(), host: host === me()}, {slot: 2, name: 'Rival', host: false}]}, extra || {}))});
			const kickButtons = () => el('lb-roster').children.filter((li) => li.children.some((c) => c.className === 'lb-kick')).length;
			const liveListing = {state: 'playing', players: 2, name: 'Match', ws_url: '/ws/game/s', player_list: [{slot: 1, name: 'Rival'}]};
			const settle = async () => { for (let i = 0; i < 6; i++) await turn(); };
			const toastTexts = () => (el('notice-modal').hidden ? '' : el('notice-text').textContent);
			sessionMap.set(hostKey, 'host-secret');
			await bootAsHost('s');
			// Host leaves while the room is live: the engine's files flush, pointer lock and fullscreen are released, and the page
			// reloads into the room's lobby link (view=lobby).  No wait, no polling, no server browser: the fresh page opens the
			// lobby window (see play_join_test.js), so the next engine boots in a fresh JavaScript context.
			sessionMap.set(hostKey, 'host-secret');
			let flushed = 0;
			M.dxxFlushFS = (cb) => { flushed++; cb(); };
			M.dxxGameplayActive = true;
			doc.pointerLockElement = {};
			doc.exitPointerLock = () => calls.push('unlock');
			doc.fullscreenElement = {};
			doc.exitFullscreen = () => { calls.push('unfullscreen'); return Promise.resolve(); };
			reset();
			sockets.length = 0;
			polls.push(liveListing);
			M.onExit(0);
			doc.pointerLockElement = null;
			doc.fullscreenElement = null;
			assert.strictEqual(M.dxxGameplayActive, false, 'the host exit clears the gameplay guard');
			assert.strictEqual(M.dxxAllowUnload, true, 'the host exit allows unload');
			assert.strictEqual(flushed, 1, 'the host exit flushes the engine files');
			const toLobby = ['unlock', 'unfullscreen', 'assign:/?lobby=s&view=lobby'];
			assert.deepStrictEqual(calls, toLobby, 'the host exit releases pointer lock and fullscreen, then opens the lobby link of the room');
			await settle();
			await advance(30000);
			assert.deepStrictEqual(calls, toLobby, 'a live room neither waits, polls nor goes to the server browser');
			assert.strictEqual(pollCount, 0, 'nothing is polled');
			assert.strictEqual(sockets.length, 0, 'the lobby window belongs to the fresh page');


			// A pending Start from the pre-game window does not leave Start Next Match disabled after the transition.
			{
				const realCall = sandbox.DxxBrowser.lobbyHostCall;
				sandbox.DxxBrowser.lobbyHostCall = async () => ({ok: true, status: 200, body: {}});
				sockets.length = 0;
				const pre = await enterLobby('s');
				phaseState(pre, me(), 'lobby', {mode: 'team_anarchy', kill_goal: 30, team_damage: false});
				assert.match(el('lb-rules').textContent, /, team damage off$/);
				el('lb-edit').listeners.click();
				assert.strictEqual(el('cg-teamdamage-row').hidden, false);
				assert.strictEqual(el('cg-teamdamage').checked, false, 'Edit Game preserves team damage off');
				const mode = el('cg-mode'), kills = el('cg-kills');
				const selectMode = (value) => { mode.value = value; mode.listeners.change(); };
				assert.strictEqual(mode.value, 'team_anarchy', 'Edit Game opens in the saved mode');
				assert.strictEqual(kills.value, '30', 'Edit Game preserves the saved Team Anarchy goal');
				selectMode('anarchy');
				assert.strictEqual(kills.value, '30', 'leaving the saved mode preserves its goal');
				selectMode('team_anarchy');
				assert.strictEqual(kills.value, '40', 'selecting Team Anarchy applies its default goal');
				selectMode('anarchy');
				assert.strictEqual(kills.value, '20', 'leaving Team Anarchy restores the Anarchy default');
				selectMode('team_anarchy');
				kills.value = '39';
				kills.listeners.input();
				kills.value = '40';
				kills.listeners.input();
				selectMode('anarchy');
				assert.strictEqual(kills.value, '40', 'a manually entered 40 survives a mode change');
				selectMode('team_anarchy');
				el('cg-cancel').listeners.click();
				phaseState(pre, me(), 'lobby', {mode: 'capture_flag'});
				assert.match(el('lb-rules').textContent, /, team damage on$/);
				phaseState(pre, me(), 'lobby', {mode: 'anarchy', team_damage: false});
				assert.doesNotMatch(el('lb-rules').textContent, /team damage/);
				phaseState(pre, me(), 'lobby', {mode: 'team_anarchy', kill_goal: 40});
				el('lb-edit').listeners.click();
				selectMode('anarchy');
				assert.strictEqual(kills.value, '40', 'a saved 40 survives reopening and changing mode');
				selectMode('capture_flag');
				assert.strictEqual(el('cg-teamdamage').checked, true, 'Edit Game defaults to on when the field is missing');
				el('cg-cancel').listeners.click();
				el('lb-start').listeners.click();
				await settle();
				assert.strictEqual(el('lb-start').disabled, true, 'Start is pending until the match boots');
				phaseState(pre, me(), 'postgame', {post_game: true});
				assert.strictEqual(el('lb-start').disabled, false, 'Start Next Match is enabled after the phase change');
				const colors = ['team-blue', 'team-red', 'ship-0', 'ship-1', 'ship-2',
					'ship-3', 'ship-4', 'ship-5', 'ship-6', 'ship-7'];
				const invalid = ['ship-8', 'team-blue injected-class', 'constructor', ['team-blue']];
				const spans = colors.concat(invalid).map((color, i) => ({t: 'Name ' + i, hl: true, color}));
				pre.onmessage({data: JSON.stringify({type: 'chat_history', messages: [{ts: 0, cue: 'summary', spans}]})});
				const line = el('lb-chat-log').children[0];
				const names = line.children[line.children.length - 1].children;
				assert.deepStrictEqual(names.map((name) => name.textContent), spans.map((span) => span.t));
				assert.deepStrictEqual(names.map((name) => name.className),
					colors.map((color) => 'lb-chat-hl lb-chat-c-' + color).concat(invalid.map(() => 'lb-chat-hl')));
				sandbox.DxxBrowser.lobbyHostCall = realCall;
			}

			// A second engine notification during navigation does not start another lobby return.
			sessionMap.delete(hostKey);
			reset();
			M.onExit(0);
			assert.deepStrictEqual(calls, [], 'the room exit navigates only once');

			// A host promoted in the lobby holds the room's token, so the exit from the room's game opens the match lobby too.
			try {
				const ws = await enterLobby('L');
				ws.onmessage({data: JSON.stringify({type: 'host_token', token: 'promo'})});
				assert.strictEqual(sessionMap.get('dxx.hostToken.L'), 'promo', 'a promoted host keeps the room host token');
				lobbyState(ws, me());
				await startLobbyMatch(ws);
				reset();
				M.onExit(0);
				await settle();
				assert.deepStrictEqual(calls, ['assign:/?lobby=L&view=lobby'], 'a promoted host is sent to the match lobby');
			} finally {
				sessionMap.delete('dxx.hostToken.L');
			}


			// A former host: the gateway rejects their stale token when they rejoin as a guest.  The token is
			// forgotten, and the exit from the match they then start returns them to the lobby as a guest.
			sessionMap.set('dxx.hostToken.F', 'stale-token');
			let ws = await enterLobby('F');
			ws.onopen();
			assert.deepStrictEqual(ws.sent, [{type: 'auth', host_token: 'stale-token'}], 'the rejoin offers the stored host token');
			lobbyState(ws, 'Someone Else');
			ws.onmessage({data: JSON.stringify({type: 'error', code: 'bad_host_token', message: 'that is not the host token for this lobby'})});
			assert.ok(!sessionMap.has('dxx.hostToken.F'), 'a rejected host token is forgotten');
			await startLobbyMatch(ws);
			reset();
			const queuedFormer = timers.size;
			M.onExit(0);
			assert.deepStrictEqual(calls, ['assign:/?lobby=F&view=lobby'], 'a former host exits to the match lobby at once');
			assert.strictEqual(timers.size, queuedFormer, 'a former host waits for nothing');
			assert.strictEqual(pollCount, 0, 'a former host does not poll the room');

			// A stored token alone does not confer ownership. The guest still returns to the match lobby.
			sessionMap.set('dxx.hostToken.G', 'unconfirmed');
			ws = await enterLobby('G');
			lobbyState(ws, 'Someone Else');
			assert.strictEqual(sandbox.DxxShell.lobby().isHost, false);
			await startLobbyMatch(ws);
			reset();
			M.onExit(0);
			assert.deepStrictEqual(calls, ['assign:/?lobby=G&view=lobby'], 'the unconfirmed guest returns to the match lobby');
			assert.strictEqual(pollCount, 0);
			sessionMap.delete('dxx.hostToken.G');

			// A returning host enters a password-protected post-game lobby with the host token, not the password.
			const roomPath = '/api/rooms/P/host-token';
			const pwModal = el('password-modal');
			const protectedRoom = {id: 'P', state: 'postgame', password_required: true};
			const hostTokenAnswer = {value: {ok: true, status: 200, body: {token: 'join-tok'}}};
			sandbox.fetch = ((inner) => async (u, init) => {
				if (u === roomPath) {
					hostCalls.push({u: u, token: init.headers['X-Host-Token'], method: init.method});
					return {ok: hostTokenAnswer.value.ok, status: hostTokenAnswer.value.status, json: async () => hostTokenAnswer.value.body};
				}
				return inner(u, init);
			})(sandbox.fetch);
			sessionMap.set('dxx.hostToken.P', 'host-secret');
			pwModal.hidden = true;
			sockets.length = 0;
			ws = await enterLobby('P', protectedRoom);
			assert.deepStrictEqual(hostCalls, [{u: roomPath, token: 'host-secret', method: 'POST'}], 'the host trades its token for a join token');
			assert.strictEqual(pwModal.hidden, true, 'the returning host is not asked for the password');
			assert.ok(ws && /[?&]token=join-tok/.test(ws.url), 'the lobby socket carries the host-issued join token: ' + (ws && ws.url));
			ws.onopen();
			assert.deepStrictEqual(ws.sent, [{type: 'auth', host_token: 'host-secret'}], 'the socket claims the host role');

			// The gateway refuses the stored token (stale): it is discarded and the password prompt takes over.
			hostCalls.length = 0;
			sockets.length = 0;
			hostTokenAnswer.value = {ok: false, status: 403, body: {error: 'only the lobby host can do that'}};
			await enterLobby('P', protectedRoom);
			assert.strictEqual(hostCalls.length, 1);
			assert.ok(!sessionMap.has('dxx.hostToken.P'), 'a refused host token is discarded');
			assert.strictEqual(pwModal.hidden, false, 'a refused host token falls back to the password prompt');
			assert.strictEqual(sockets.length, 0, 'no lobby socket opens before the password');

			// A guest with no host token is asked for the password and never offers a host token.
			pwModal.hidden = true;
			hostCalls.length = 0;
			await enterLobby('P', protectedRoom);
			assert.strictEqual(hostCalls.length, 0, 'a guest does not call the host-token endpoint');
			assert.strictEqual(pwModal.hidden, false, 'a guest is asked for the password');
			pwModal.hidden = true;

			// A host with no gateway room (no boot room) gets the server browser at once.
			sessionMap.set(hostKey, 'host-secret');
			sandbox.DxxShell.start(false, '');
			reset();
			const queuedNoRoom = timers.size;
			M.onExit(0);
			assert.deepStrictEqual(calls, ['reload'], 'an exit with no gateway room reloads to the server browser at once');
			assert.strictEqual(timers.size, queuedNoRoom, 'an exit with no gateway room waits for nothing');
			assert.strictEqual(pollCount, 0, 'an exit with no gateway room does not poll');
		} finally {
			sandbox.DxxShell.closeModals();
			sandbox.WebSocket = realWebSocket;
			sandbox.setTimeout = realSetTimeout;
			sandbox.clearTimeout = realClearTimeout;
			sandbox.fetch = realFetch;
			sandbox.indexedDB = realIdb;
			sandbox.location.search = '?game=d2';
			sessionMap.clear();
			M.dxxFlushFS = realFlush;
			M.dxxGameplayActive = false;
			doc.pointerLockElement = null;
			doc.fullscreenElement = null;
			calls.length = 0;
		}
	}

	// Top-bar tab filters the server table; no Game column.
	sandbox.DxxShell.setGame('d1');
	assert.strictEqual(el('server-body').children.length, 1, 'D1 tab shows only D1 servers');
	assert.strictEqual(el('server-body').children[0].children.length, 5, 'server row has 5 cells: no spectator column');
	assert.ok(!el('server-body').children[0].children.some((td) => td.children.some((c) => /spec/i.test(c.textContent))), 'no Spectate button in the server row');
	assert.strictEqual(el('server-body').children[0].children[0].text, 'Y');
	assert.ok(/^1 of 1 servers shown$/.test(el('server-status').text), el('server-status').text);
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

	await replayShellChecks();
	await mapParserChecks();
	await mapPreviewChecks();
	await mapShellChecks();
	await lobbyHelperChecks();
	await settingsModelChecks();
	await require('./play_join_test.js').run();
	console.log('play_shell_test.js ok');
	process.exit(0);
});
