#!/usr/bin/env node
/**
 * Silent, mouse-safe headless Chrome verification harness for D1X & D2X WASM builds.
 *
 * CRITICAL on Windows:
 *   Chromium --headless=new still calls real Win32 SetCursorPos/ClipCursor if a
 *   page invokes real requestPointerLock() or requestFullscreen().  This harness
 *   always launches with --headless=new --mute-audio and stubs
 *   requestPointerLock / exitPointerLock / requestFullscreen via
 *   Page.addScriptToEvaluateOnNewDocument so OS-level pointer lock/fullscreen is
 *   NEVER invoked. Each game also runs with -no-grab.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = process.cwd();
const CHROME_CANDIDATES = [
	process.env.CHROME_PATH,
	'C:/Program Files/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
	'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
	'/usr/bin/google-chrome',
	'/usr/bin/chromium',
	'/usr/bin/chromium-browser',
].filter(Boolean);

const CHROME_BIN = CHROME_CANDIDATES.find(p => fs.existsSync(p));
if (!CHROME_BIN) {
	console.error('ERROR: No Chrome/Chromium binary found.');
	process.exit(2);
}

const HARD_TIMEOUT_MS = 150_000;
const wait = ms => new Promise(r => setTimeout(r, ms));

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.wasm': 'application/wasm',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.png': 'image/png',
	'.ico': 'image/x-icon',
	'.gif': 'image/gif',
};

function startStaticServer(shellCheck) {
	const server = http.createServer((req, res) => {
		const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
		if (shellCheck?.serve(pathname, res))
			return;
		const asset = shellCheck && !pathname.startsWith('/build-wasm/') ?
			'/gateway/web/play' + (pathname === '/' ? '/index.html' : pathname) : pathname;
		const fullPath = path.resolve(REPO_ROOT, '.' + asset);
		if (!fullPath.startsWith(REPO_ROOT + path.sep) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
			res.writeHead(404).end('Not found');
			return;
		}
		res.setHeader('Content-Type', MIME[path.extname(fullPath).toLowerCase()] || 'application/octet-stream');
		fs.createReadStream(fullPath).pipe(res);
	});
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
		});
	});
}

function connectCdp(wsUrl) {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(wsUrl);
		const pending = new Map();
		const dialogs = [];
		let seq = 0;
		ws.onopen = () => resolve({
			dialogs,
			send(method, params = {}) {
				return new Promise((res, rej) => {
					const id = ++seq;
					pending.set(id, { res, rej });
					ws.send(JSON.stringify({ id, method, params }));
				});
			},
			close() {
				try { ws.close(); } catch {}
			},
		});
		ws.onerror = reject;
		ws.onclose = () => {
			const error = new Error('Chrome DevTools connection closed');
			reject(error);
			for (const { rej } of pending.values()) rej(error);
			pending.clear();
		};
		ws.onmessage = ({ data }) => {
			const msg = JSON.parse(String(data));
			if (msg.id && pending.has(msg.id)) {
				const { res, rej } = pending.get(msg.id);
				pending.delete(msg.id);
				if (msg.error) rej(new Error(JSON.stringify(msg.error)));
				else res(msg.result);
			}
			if (msg.method === 'Page.javascriptDialogOpening') {
				dialogs.push(msg.params);
				ws.send(JSON.stringify({
					id: ++seq,
					method: 'Page.handleJavaScriptDialog',
					params: { accept: false },
				}));
			}
		};
	});
}

async function waitUntil(fn, timeoutMs = 25_000, stepMs = 150) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const val = await fn();
		if (val) return val;
		await wait(stepMs);
	}
	throw new Error('Timed out waiting for condition');
}

// Injected before any page script runs: replaces OS-level pointer lock and
// fullscreen APIs with a pure-JS virtual implementation so Windows Chromium
// NEVER touches Win32 SetCursorPos / ClipCursor or display mode.
const STUB_SCRIPT = `(() => {
	let virtualLockEl = null;
	let virtualFsEl = null;
	let denyPointerLock = false;
	let pointerLockRequests = 0;
	const kbdLocks = [];
	let kbdUnlocks = 0;

	Object.defineProperty(document, 'pointerLockElement', {
		configurable: true,
		get() { return virtualLockEl; },
	});
	Object.defineProperty(document, 'fullscreenElement', {
		configurable: true,
		get() { return virtualFsEl; },
	});
	Element.prototype.requestPointerLock = function () {
		pointerLockRequests++;
		if (denyPointerLock)
			return Promise.reject(new Error('test pointer-lock denial'));
		virtualLockEl = this;
		document.dispatchEvent(new Event('pointerlockchange'));
		return Promise.resolve();
	};
	Document.prototype.exitPointerLock = function () {
		if (virtualLockEl !== null) {
			virtualLockEl = null;
			document.dispatchEvent(new Event('pointerlockchange'));
		}
	};
	Element.prototype.requestFullscreen = function () {
		virtualFsEl = this;
		document.dispatchEvent(new Event('fullscreenchange'));
		return Promise.resolve();
	};
	Document.prototype.exitFullscreen = function () {
		if (virtualFsEl !== null) {
			virtualFsEl = null;
			document.dispatchEvent(new Event('fullscreenchange'));
		}
		return Promise.resolve();
	};
	if (!navigator.keyboard) {
		Object.defineProperty(navigator, 'keyboard', {
			configurable: true,
			value: {},
		});
	}
	navigator.keyboard.lock = function (codes) {
		kbdLocks.push(Array.isArray(codes) ? codes.slice() : null);
		return Promise.resolve();
	};
	navigator.keyboard.unlock = function () {
		kbdUnlocks++;
	};
	/* Pure-JS AudioContext so the beforeunload suspension check never needs
	 * a real audio device.  pre.js wraps this constructor and tracks the
	 * resulting instances.
	 */
	class TestAudioContext {
		constructor() {
			this.state = 'suspended';
			this.dxxSuspendCount = 0;
			this.dxxResumeCount = 0;
		}
		suspend() {
			this.state = 'suspended';
			this.dxxSuspendCount++;
			return Promise.resolve();
		}
		resume() {
			this.state = 'running';
			this.dxxResumeCount++;
			return Promise.resolve();
		}
	}
	window.AudioContext = TestAudioContext;
	window.__dxxStub = {
		get kbdLocks() { return kbdLocks; },
		get kbdUnlocks() { return kbdUnlocks; },
		get pointerLockRequests() { return pointerLockRequests; },
		set denyPointerLock(value) { denyPointerLock = !!value; },
		setVirtualLock(el) {
			virtualLockEl = el;
			document.dispatchEvent(new Event('pointerlockchange'));
		},
	};
})();`;

async function enterLevel(ev, sendKey, createPilot = true) {
	// The dev page needs a pilot name. The gateway shell passes -pilot itself.
	if (createPilot) {
		for (const ch of 'smoke') {
			const code = ch.toUpperCase();
			await sendKey('Key' + code, ch, code.charCodeAt(0));
		}
		await sendKey('Enter', 'Enter', 13);
	} else {
		await wait(500);
		await sendKey('Home', 'Home', 36);
	}
	for (let i = 0; i < 24; ++i) {
		if (await ev('!!Module.dxxGameplayActive')) break;
		if (i === 5 || i === 6 || i === 12)
			await sendKey('Escape', 'Escape', 27);
		else
			await sendKey('Enter', 'Enter', 13);
		await wait(140);
	}
}

async function verifyTouch(cdp, ev, sendKey, assert) {
	await enterLevel(ev, sendKey);
	await waitUntil(() => ev('Module.dxxTouchContext === "flight"'), 10_000);
	await ev(`(() => {
		const viewport = document.createElement('meta');
		viewport.name = 'viewport';
		viewport.content = 'width=device-width, initial-scale=1';
		document.head.appendChild(viewport);
		const pad = document.createElement('div');
		pad.style.cssText = 'position:fixed; inset:0; z-index:9999; touch-action:none';
		document.body.appendChild(pad);
		window.touchContexts = [];
		Module.dxxOnTouchContext = state => window.touchContexts.push(state);
		for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
			pad.addEventListener(type, event => {
				event.preventDefault();
				const xs = Array.from(event.touches, t => t.clientX);
				Module.dxxTouch.axes(Number(xs.some(x => x < 120)), 0, 0, 0,
					xs.some(x => x > 240 && x < 400) ? 0.35 : 0, 0);
				Module.dxxTouch.buttons(xs.some(x => x > 480) ? 1 : 0);
			}, { passive: false });
		}
	})()`);
	const read = () => ev(`(() => {
		Module.dxxTouchDebugState = null;
		Module._dxx_web_touch_debug_state();
		return Module.dxxTouchDebugState;
	})()`);
	const touch = (type, ...xs) => cdp.send('Input.dispatchTouchEvent', {
		type, touchPoints: xs.map((x, id) => ({x, y: 110, id})),
	});
	const distance = (a, b) => Math.hypot(...b.map((v, i) => v - a[i])) / 65536;

	const start = await read();
	await touch('touchStart', 80);
	await wait(1000);
	const moved = await read();
	await touch('touchEnd');
	const forwardDistance = moved.pos.reduce((sum, v, i) => sum + (v - start.pos[i]) * start.forward[i], 0) / 65536 ** 2;
	assert('forward_movement', forwardDistance > 2, String(forwardDistance));

	const before = await read();
	await touch('touchStart', 310, 560);
	await wait(400);
	const mid = await read();
	await wait(400);
	const end = await read();
	await touch('touchEnd');
	const atRelease = await read();
	assert('held_heading', distance(before.forward, mid.forward) > 0.03 && distance(mid.forward, end.forward) > 0.03,
		JSON.stringify([before.forward, mid.forward, end.forward]));
	assert('held_primary_fires', mid.energy < before.energy && end.energy < mid.energy,
		JSON.stringify([before.energy, mid.energy, end.energy]));
	await wait(900); // Let the ship's rotational drag settle after release.
	const settled = await read();
	await wait(400);
	const released = await read();
	assert('released_heading_stops', distance(settled.forward, released.forward) < 0.02,
		JSON.stringify([settled.forward, released.forward]));
	assert('released_primary_stops', atRelease.energy === released.energy, JSON.stringify([atRelease.energy, released.energy]));

	await ev('Module.dxxTouchMode = true; Module.dxxTouch.menu()');
	await waitUntil(() => ev('Module.dxxTouchContext === "menu"'));
	await sendKey('ArrowDown', 'ArrowDown', 40);
	await sendKey('Enter', 'Enter', 13);
	await waitUntil(() => ev('Module.dxxTouchContext === "automap"'));
	await sendKey('Escape', 'Escape', 27);
	await waitUntil(() => ev('Module.dxxTouchContext === "flight"'));
	const contexts = await ev('window.touchContexts');
	assert('context_transitions', contexts[0] === 'menu' && contexts.includes('automap') && contexts.at(-1) === 'flight',
		JSON.stringify(contexts));
}

const phoneMenuCheck = {
	name: 'phone menus',
	setup: `document.addEventListener('DOMContentLoaded', () => {
		const viewport = document.createElement('meta');
		viewport.name = 'viewport';
		viewport.content = 'width=device-width, initial-scale=1';
		document.head.append(viewport);
	});`,
	async run({cdp, ev, sendKey, assert, game, mouseMenu, screenshotDigest}) {
		const context = name => waitUntil(() => ev(`Module.dxxTouchContext === "${name}"`), 5000);
		const escape = () => sendKey('Escape', 'Escape', 27);
		const tap = async (x, y) => {
			if (mouseMenu) {
				await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
				await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', clickCount: 1});
				await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', clickCount: 1});
			} else {
				await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [{x, y}]});
				await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
			}
			await wait(300);
		};
		const openMenu = async () => {
			await ev('Module.dxxTouch.menu()');
			await context('menu');
			await wait(300);
		};
		const position = () => ev('Module._dxx_web_touch_debug_state(); Module.dxxTouchDebugState.pos');
		const distance = (a, b) => Math.hypot(...a.map((v, i) => (v - b[i]) / 65536));
		const saveFiles = () => ev(`(() => {
			const dir = '/home/web/.${game}x-rebirth';
			return Module.FS.readdir(dir).filter(f => /\\.sg[0-9a-z]$/i.test(f)).map(f => Array.from(Module.FS.readFile(dir + '/' + f).subarray(0, 40)));
		})()`);
		const field = '.dxx-text-entry input';
		const hasNameField = () => ev(`!!document.querySelector('${field}')`);
		const tapElement = async selector => {
			const [x, y] = await ev(`(() => {
				const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
				return [r.x + r.width / 2, r.y + r.height / 2];
			})()`);
			await tap(x, y);
		};
		await waitUntil(() => ev('!!document.querySelector("#launch-fullscreen")'), 10_000);
		await ev(`(() => {
			Module.dxxTouchMode = ${!mouseMenu};
			Module.arguments.push('-pilot', 'smoke', '-no-grab', '-notitles', '-nomovies', '-nosound');
			// Give the built-in mission a second entry so the mission list opens.
			Module.preRun = [() => Module.FS.mkdirTree('/data/missions')];
			Module.dxxDataFiles.push({
				url: 'data:text/plain,' + encodeURIComponent('name = Test Mission\\ntype = normal\\nnum_levels = 1\\nunused.rdl\\n'),
				path: '/data/missions/test.' + ${JSON.stringify(game === 'd1' ? 'msn' : 'mn2')},
			});
		})()`);
		await tapElement('#launch-fullscreen');
		await waitUntil(() => ev('!!(window.dxxRunning || window.dxxFatal)'), 30_000);
		assert('boot', !await ev('window.dxxFatal'), String(await ev('window.dxxFatal')));
		await waitUntil(() => ev('(window.dxxFrames || 0) >= 5'), 10_000);
		assert('phone_fullscreen_launch', await ev('document.fullscreenElement?.id === "play-surface"'));
		await tap(380, 166); // New Game
		await tap(380, 178); // First mission, the built-in demo
		const sliderX = game === 'd1' ? 480 : 534;
		const start = {x: 360, y: 245};
		if (mouseMenu) {
			await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', ...start});
			await wait(300);
			const levelMenu = await screenshotDigest();
			await tap(start.x, start.y);
			assert('mouse_level_menu_has_no_start_game', await screenshotDigest() === levelMenu);
			await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: sliderX, y: 240});
			await wait(300);
			const beforeSlider = await screenshotDigest();
			await tap(sliderX, 240);
			const afterSlider = await screenshotDigest();
			assert('mouse_level_slider_still_changes', afterSlider !== beforeSlider);
			await sendKey('Enter', 'Enter', 13);
			assert('mouse_level_menu_enter_still_confirms', await screenshotDigest() !== afterSlider);
			return;
		}
		await tap(sliderX, 235); // Level 2 slider mark
		await tap(start.x, start.y);
		await tap(390, 184); // Difficulty
		if (game === 'd1') {
			assert('phone_briefing_waits_for_tap', !await ev('!!Module.dxxGameplayActive'));
			for (let i = 0; i < 12 && !await ev('!!Module.dxxGameplayActive'); ++i)
				await tap(420, 190);
		}
		assert('phone_tap_only_gameplay', await waitUntil(() => ev('!!Module.dxxGameplayActive'), 5000));
		await context('flight');
		assert('phone_menu_viewport', await ev('innerWidth === 844 && innerHeight === 390 && navigator.maxTouchPoints > 0'));

		// Menu row centers in the unscaled 844×390 dev viewport.
		const gameMenu = {x: 388, resume: 167, automap: 178, options: 190, save: 201, load: 212, fullscreen: 223};
		const slot = {x: 365, save: 179, load: 173};
		await openMenu();
		await tap(gameMenu.x, gameMenu.resume);
		await context('flight');
		assert('phone_menu_resume', true);
		await openMenu();
		await tap(gameMenu.x, gameMenu.automap);
		await context('automap');
		await escape();
		await context('flight');
		assert('phone_menu_automap', true);

		await openMenu();
		await tap(gameMenu.x, gameMenu.options);
		assert('phone_menu_options', await ev('Module.dxxTouchContext === "menu"'));
		await escape();
		await context('flight');
		await openMenu();
		await tap(gameMenu.x, gameMenu.fullscreen);
		await context('flight');
		assert('phone_menu_exit_fullscreen', await ev('!document.fullscreenElement'));
		await openMenu();
		await tap(gameMenu.x, gameMenu.fullscreen);
		await context('flight');
		assert('phone_menu_fullscreen', await ev('document.fullscreenElement?.id === "play-surface"'));

		const savedPosition = await position();
		await openMenu();
		await tap(gameMenu.x, gameMenu.save);
		await tap(slot.x, slot.save);
		const input = await ev(`(() => {
			const f = document.querySelector('${field}');
			return f && {value: f.value, max: f.maxLength, focused: document.activeElement === f};
		})()`);
		assert('phone_save_name_prefilled_and_focused', input?.value === 'Level 2' && input.focused && input.max === 19, JSON.stringify(input));
		await tapElement('.dxx-text-entry button[type=button]');
		assert('phone_save_cancel', !await hasNameField() && (await saveFiles()).length === 0);
		await tap(slot.x, slot.save);
		const name = 'Phone checkpointXYZ';
		await cdp.send('Input.insertText', {text: name + 'overflow'});
		assert('phone_save_name_max_length', await ev(`document.querySelector('${field}').value`) === name);
		await tapElement('.dxx-text-entry button[type=submit]');
		await context('flight');
		const saves = await saveFiles();
		assert('phone_save_named_slot', !await hasNameField() && saves.length === 1 && Buffer.from(saves[0]).includes(name), JSON.stringify(saves));

		await ev('Module.dxxTouch.axes(1, 0, 0, 0, 0, 0)');
		await wait(700);
		await ev('Module.dxxTouch.reset()');
		assert('phone_load_position_changed', distance(await position(), savedPosition) > 2);
		await openMenu();
		await tap(gameMenu.x, gameMenu.load);
		await escape();
		await context('flight');
		assert('phone_load_back', distance(await position(), savedPosition) > 2);
		await openMenu();
		await tap(gameMenu.x, gameMenu.load);
		await tap(slot.x, slot.load);
		await tap(421, 195); // Yes in the Restore Game? confirmation.
		await context('flight');
		const restoredPosition = await position();
		assert('phone_load_restores_slot', distance(restoredPosition, savedPosition) < 0.5,
			JSON.stringify({savedPosition, restoredPosition}));
	},
};

async function runGameCheck(browser, port, origin, game, noGrab = false, touchOnly = false, phoneCheck, mouseMenu = false) {
	/* Each game/flag combination gets a private origin storage context.  This
	 * prevents the prior Alt+F2 pass from leaving a save that invalidates the
	 * next pass's empty-save Alt+F3 assertion.
	 */
	const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
	const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
	const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
	const target = targets.find(t => t.id === targetId);
	const cdp = await connectCdp(target.webSocketDebuggerUrl);
	const results = { game, checks: [] };
	const assert = (name, ok, detail = '') => {
		results.checks.push({ name, ok: !!ok, detail });
		if (!ok) throw new Error(`[${game}] FAILED ${name}: ${detail}`);
	};
	const ev = async expr => {
		const res = await cdp.send('Runtime.evaluate', {
			expression: expr,
			returnByValue: true,
			awaitPromise: true,
			userGesture: true,
		});
		if (res.exceptionDetails) {
			throw new Error(`[${game}] Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
		}
		return res.result.value;
	};
	const sendKey = async (code, key, vk, modifiers = 0) => {
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyDown',
			code,
			key,
			windowsVirtualKeyCode: vk,
			modifiers,
			text: key.length === 1 ? key : undefined,
		});
		await wait(60);
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp',
			code,
			key,
			windowsVirtualKeyCode: vk,
			modifiers,
		});
		await wait(160);
	};
	const sendAltCombo = async (code, key, vk) => {
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'rawKeyDown',
			code: 'AltLeft',
			key: 'Alt',
			windowsVirtualKeyCode: 18,
			modifiers: 1,
			isSystemKey: true,
		});
		await wait(40);
		await sendKey(code, key, vk, 1);
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp',
			code: 'AltLeft',
			key: 'Alt',
			windowsVirtualKeyCode: 18,
			modifiers: 0,
			isSystemKey: true,
		});
		await wait(200);
	};
	const screenshotDigest = async () => {
		const shot = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
		return crypto.createHash('sha256').update(Buffer.from(shot.data, 'base64')).digest('hex');
	};
	const setViewport = async (width, height) => {
		await cdp.send('Emulation.setDeviceMetricsOverride', {
			width, height, deviceScaleFactor: 1, mobile: false,
		});
		/* pre.js coalesces resize events for 50ms; leave several frames for
		 * the game to apply the new screen mode and cockpit layout.
		 */
		await wait(350);
	};
	const getGameLayout = async () => {
		await ev('Module._dxx_web_report_game_layout && Module._dxx_web_report_game_layout()');
		return ev('Module.dxxGameLayout || null');
	};

	try {
		await cdp.send('Page.enable');
		await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT + (phoneCheck?.setup || '') });
		if (touchOnly) {
			await cdp.send('Emulation.setDeviceMetricsOverride', {
				width: 844, height: 390, deviceScaleFactor: phoneCheck ? 2 : 1, mobile: true,
				screenWidth: 844, screenHeight: 390,
				screenOrientation: {type: 'landscapePrimary', angle: 90},
			});
			if (!mouseMenu)
				await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
		}
		const args = `-notitles,-nomovies,-nosound${noGrab ? ',-no-grab' : ''}`;
		const url = phoneCheck?.shell ?
			`${origin}/?mode=singleplayer&game=${game}` :
			phoneCheck === phoneMenuCheck ?
			`${origin}/contrib/emscripten/dev.html?game=${game}` :
			`${origin}/contrib/emscripten/dev.html?game=${game}&dev=1&args=${args}`;
		await cdp.send('Page.navigate', { url });

		if (phoneCheck === phoneMenuCheck) {
			await phoneCheck.run({cdp, ev, sendKey, assert, game, mouseMenu, screenshotDigest});
			return results;
		}
		if (phoneCheck?.shell) {
			await waitUntil(() => ev('!!window.DxxShell'), 10_000);
			await phoneCheck.shell.boot({ev, game});
		}
		await waitUntil(() => ev('!!(window.dxxRunning || window.dxxFatal)'), 30_000);
		if (touchOnly) {
			assert('boot', !await ev('window.dxxFatal'), String(await ev('window.dxxFatal')));
			if (!phoneCheck?.shell)
				await waitUntil(() => ev('(window.dxxFrames || 0) >= 5'), 10_000);
			if (phoneCheck) {
				const startLevel = () => enterLevel(ev, sendKey, !phoneCheck.shell);
				if (!phoneCheck.startInMenu)
					await startLevel();
				await phoneCheck.run({cdp, ev, sendKey, assert, game, startLevel});
			} else {
				await verifyTouch(cdp, ev, sendKey, assert);
			}
			return results;
		}
		// Favicon + title for this game: URLs must resolve with HTTP 200 and valid image bytes
		{
			const icons = await ev(`(async () => {
				const out = {title: document.title, links: []};
				for (const l of document.querySelectorAll('link[rel~="icon"]')) {
					const r = await fetch(l.href);
					const b = new Uint8Array(await r.arrayBuffer());
					out.links.push({href: l.href, status: r.status, head: Array.from(b.slice(0, 4))});
				}
				return out;
			})()`);
			const id = game === 'd2' ? 'd2x-rebirth' : 'd1x-rebirth';
			assert('favicon-title', icons.title.startsWith(game === 'd2' ? 'D2X-Rebirth' : 'D1X-Rebirth'), icons.title);
			const okIcons = icons.links.length === 2 && icons.links.every(l => l.status === 200 && l.href.includes(id) &&
				(l.href.endsWith('.png') ? l.head.join() === '137,80,78,71' : l.head.join() === '0,0,1,0'));
			assert('favicon-urls', okIcons, JSON.stringify(icons.links));
		}
		const fatal0 = await ev('window.dxxFatal || null');
		assert('boot', !fatal0, String(fatal0 || 'ok'));
		// No floating corner chrome: the old HTML buttons are gone and the
		// launch screen is not covering the game during automated starts.
		const chrome = await ev(`(() => ({
			fullscreenBtn: !!document.getElementById('dev-fullscreen'),
			fullscreenHint: !!document.getElementById('dev-fullscreen-hint'),
			resetBtn: !!document.getElementById('dev-reset'),
			launchVisible: getComputedStyle(document.getElementById('launch')).display !== 'none',
		}))()`);
		assert('no_floating_corner_buttons', !chrome.fullscreenBtn && !chrome.fullscreenHint && !chrome.resetBtn && !chrome.launchVisible, JSON.stringify(chrome));

		// Wait a few frames so SDL keyboard handlers are registered
		await waitUntil(() => ev('(window.dxxFrames || 0) >= 5'), 10_000);
		// 1. F12 exemption vs Tab prevention on canvas
		const keyCheck = await ev(`(() => {
			const c = document.getElementById('canvas');
			c.focus();
			const out = {};
			for (const [key, code] of [['F12', 'F12'], ['Tab', 'Tab']]) {
				const e = new KeyboardEvent('keydown', { key, code, bubbles: true, cancelable: true });
				c.dispatchEvent(e);
				out[key] = e.defaultPrevented;
				c.dispatchEvent(new KeyboardEvent('keyup', { key, code, bubbles: true, cancelable: true }));
			}
			return out;
		})()`);
		assert('F12_not_prevented', keyCheck.F12 === false, JSON.stringify(keyCheck));
		assert('Tab_prevented', keyCheck.Tab === true, JSON.stringify(keyCheck));

		await enterLevel(ev, sendKey);
		const inGame = await ev('!!Module.dxxGameplayActive');
		assert('entered_gameplay', inGame, `frames=${await ev('window.dxxFrames')} log=${JSON.stringify(await ev('(window.dxxLog||[]).slice(-6)'))}`);
		if (noGrab) {
			const before = await ev('window.__dxxStub.pointerLockRequests');
			await ev(`document.getElementById('canvas').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
			assert('no_grab_suppresses_capture', await ev(`window.__dxxStub.pointerLockRequests === ${before}`), 'canvas click does not request pointer lock with -no-grab');
		}

		// 2b. The beforeunload leave-site guard must mute WebAudio while the
		// browser modal freezes the page, then resume when the user cancels.
		// The test dispatches the event directly (no real navigation/dialog)
		// so it stays silent and headless.
		const audioCheck = await ev(`(async () => {
			const ctx = new AudioContext();
			window.__dxxTestAudio = ctx;
			await ctx.resume();
			const before = { state: ctx.state, suspend: ctx.dxxSuspendCount };
			const unload = new Event('beforeunload', { cancelable: true });
			window.dispatchEvent(unload);
			const during = {
				state: ctx.state,
				suspend: ctx.dxxSuspendCount,
				prevented: unload.defaultPrevented,
			};
			await new Promise(resolve => setTimeout(resolve, 60));
			const after = { state: ctx.state, resume: ctx.dxxResumeCount };
			return { before, during, after };
		})()`);
		assert('beforeunload_suspends_audio', audioCheck.before.state === 'running' && audioCheck.during.state === 'suspended' && audioCheck.during.suspend === audioCheck.before.suspend + 1 && audioCheck.during.prevented, JSON.stringify(audioCheck));
		assert('beforeunload_resumes_after_cancel', audioCheck.after.state === 'running' && audioCheck.after.resume > 0, JSON.stringify(audioCheck));

		// 2c. Holding Ctrl when the leave-site prompt appears: the browser
		// swallows the keyup after Cancel, so the key must be released by the
		// beforeunload/blur flush in both JS (held map) and C++ keyd_pressed.
		await ev(`document.getElementById('canvas').focus()`);
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'rawKeyDown', code: 'ControlLeft', key: 'Control',
			windowsVirtualKeyCode: 17, modifiers: 2,
		});
		await waitUntil(() => ev('Module._dxx_web_key_held(0x1D) === 1'), 3_000, 50).catch(() => null);
		const ctrlHeld = await ev(`({ js: Module.dxxHeldGameKeys(), cpp: Module._dxx_web_key_held(0x1D) })`);
		assert('ctrl_held_before_unload', ctrlHeld.js.includes('ControlLeft') && ctrlHeld.cpp === 1, JSON.stringify(ctrlHeld));
		const ctrlAfterUnload = await ev(`(async () => {
			window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
			const out = { js: Module.dxxHeldGameKeys(), cpp: Module._dxx_web_key_held(0x1D) };
			await new Promise(resolve => setTimeout(resolve, 150));
			out.cppLater = Module._dxx_web_key_held(0x1D);
			return out;
		})()`);
		assert('ctrl_released_on_beforeunload', ctrlAfterUnload.js.length === 0 && ctrlAfterUnload.cpp === 0 && ctrlAfterUnload.cppLater === 0, JSON.stringify(ctrlAfterUnload));
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp', code: 'ControlLeft', key: 'Control',
			windowsVirtualKeyCode: 17, modifiers: 0,
		});
		// Window blur releases held keys as well.
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'rawKeyDown', code: 'ControlLeft', key: 'Control',
			windowsVirtualKeyCode: 17, modifiers: 2,
		});
		const ctrlAfterBlur = await ev(`(async () => {
			await new Promise(resolve => setTimeout(resolve, 100));
			const before = Module.dxxHeldGameKeys().length;
			window.dispatchEvent(new Event('blur'));
			return { before, js: Module.dxxHeldGameKeys(), cpp: Module._dxx_web_key_held(0x1D) };
		})()`);
		assert('ctrl_released_on_blur', ctrlAfterBlur.before === 1 && ctrlAfterBlur.js.length === 0 && ctrlAfterBlur.cpp === 0, JSON.stringify(ctrlAfterBlur));
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp', code: 'ControlLeft', key: 'Control',
			windowsVirtualKeyCode: 17, modifiers: 0,
		});
		await wait(100);

		// A page control must not inherit game shortcut suppression. Release
		// Alt there after pressing it on the canvas, then make sure plain F3
		// remains a plain key when canvas focus is restored.
		await ev(`document.getElementById('canvas').focus()`);
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'rawKeyDown', code: 'AltLeft', key: 'Alt',
			windowsVirtualKeyCode: 18, modifiers: 1, isSystemKey: true,
		});
		await ev(`document.getElementById('dev-toggle').focus()`);
		await cdp.send('Input.dispatchKeyEvent', {
			type: 'keyUp', code: 'AltLeft', key: 'Alt',
			windowsVirtualKeyCode: 18, modifiers: 0, isSystemKey: true,
		});
		await ev(`document.getElementById('canvas').focus()`);
		await sendKey('F3', 'F3', 114);
		assert('modifier_release_on_page_button', await ev('!!Module.dxxGameplayActive'), 'plain F3 does not inherit Alt after release off canvas');

		// 3. Gameplay Alt+Enter must use the web fullscreen path and lock keys.
		await sendAltCombo('Enter', 'Enter', 13);
		const fsCheck = await ev(`(() => {
			const locks = window.__dxxStub.kbdLocks;
			const last = locks[locks.length - 1] || [];
			return {
				fullscreen: document.fullscreenElement?.id || null,
				lockCount: locks.length,
				hasEscape: last.includes('Escape'),
				hasCtrlL: last.includes('ControlLeft'),
				hasKeyW: last.includes('KeyW'),
				hasF11: last.includes('F11'),
				hasF12: last.includes('F12'),
				unlocked: window.__dxxStub.kbdUnlocks >= 1,
			};
		})()`);
		assert(
			'fullscreen_keyboard_lock',
			fsCheck.fullscreen === 'play-surface' && fsCheck.lockCount >= 1 && fsCheck.hasEscape && fsCheck.hasCtrlL && fsCheck.hasKeyW && fsCheck.hasF11 && !fsCheck.hasF12,
			JSON.stringify(fsCheck),
		);
		if (!noGrab) {
			assert('capture_hint_inside_fullscreen', await ev(`(() => {
				const hint = document.getElementById('capture-hint');
				return document.fullscreenElement?.contains(hint) && getComputedStyle(hint).display !== 'none';
			})()`), 'the unlocked capture hint is visible inside the fullscreen element');
		}
		await sendAltCombo('Enter', 'Enter', 13);
		assert('fullscreen_keyboard_unlock', await ev('window.__dxxStub.kbdUnlocks >= 1'), 'Alt+Enter exits fullscreen and unlocks keys');

		// 3b. Plain F11 toggles JS fullscreen (default prevented); Shift+F11 does not.
		const f11 = async (init = {}) => ev(`(() => {
			const t = document.getElementById('canvas');
			const e = new KeyboardEvent('keydown', Object.assign({ key: 'F11', code: 'F11', bubbles: true, cancelable: true }, ${JSON.stringify(init)}));
			t.dispatchEvent(e);
			t.dispatchEvent(new KeyboardEvent('keyup', Object.assign({ key: 'F11', code: 'F11', bubbles: true, cancelable: true }, ${JSON.stringify(init)})));
			return { prevented: e.defaultPrevented, fs: document.fullscreenElement?.id || null, locks: window.__dxxStub.kbdLocks.slice() };
		})()`);
		await ev(`document.getElementById('canvas').focus()`);
		const f11On = await f11();
		const f11Last = f11On.locks.filter(l => l && l.length).pop() || [];
		assert('f11_enters_js_fullscreen', f11On.prevented && f11On.fs === 'play-surface' && f11Last.includes('Escape') && f11Last.includes('KeyW') && !f11Last.includes('F12'), JSON.stringify(f11On));
		const f11Shift = await f11({ shiftKey: true });
		assert('shift_f11_does_not_toggle', f11Shift.fs === 'play-surface', JSON.stringify(f11Shift));
		const f11Off = await f11();
		assert('f11_exits_js_fullscreen', f11Off.prevented && f11Off.fs === null, JSON.stringify(f11Off));
		const f11Shift2 = await f11({ shiftKey: true });
		assert('shift_f11_does_not_enter_fullscreen', f11Shift2.fs === null, JSON.stringify(f11Shift2));

		// 4. Verify denied capture leaves the real cursor visible, then Tab
		// opens/closes Automap and returns to an unlocked visible cursor.
		if (!noGrab) {
			await ev(`window.__dxxStub.denyPointerLock = true`);
			const requestsBeforeDeniedClick = await ev('window.__dxxStub.pointerLockRequests');
			await ev(`document.getElementById('canvas').dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
			await wait(100);
			const deniedCapture = await ev(`({
				locked: document.pointerLockElement === document.getElementById('canvas'),
				cursor: getComputedStyle(document.getElementById('canvas')).cursor,
				requested: window.__dxxStub.pointerLockRequests > ${requestsBeforeDeniedClick},
			})`);
			assert('denied_capture_cursor_visible', !deniedCapture.locked && deniedCapture.cursor !== 'none' && deniedCapture.requested, JSON.stringify(deniedCapture));
			await ev(`window.__dxxStub.denyPointerLock = false`);
			// Acquire the virtual lock, then prove game-driven focus changes
			// (Automap) explicitly release it rather than relying on SDL's
			// relative-mouse-mode side effects.
			const pointer = await ev(`(() => {
				const canvas = Module.canvas;
				const delivered = { moves: [], buttons: [], wheel: 0 };
				const observeMove = event => delivered.moves.push(event.movementX);
				const observeDown = event => delivered.buttons.push('down:' + event.button);
				const observeUp = event => delivered.buttons.push('up:' + event.button);
				const observeWheel = () => { delivered.wheel++; };
				const move = movementX => canvas.dispatchEvent(new MouseEvent('mousemove', {
					bubbles: true, clientX: 200 + movementX, clientY: 200, movementX,
				}));
				canvas.addEventListener('mousemove', observeMove);
				canvas.addEventListener('mousedown', observeDown);
				document.addEventListener('mouseup', observeUp);
				canvas.addEventListener('wheel', observeWheel);
				// Keep uncaptured input and acquisition in one browser task so SDL
				// cannot poll between the uncaptured events and acquisition.
				move(31);
				move(53);
				canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
				canvas.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
				canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
				canvas.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				move(17);
				canvas.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
				canvas.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
				canvas.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }));
				canvas.removeEventListener('mousemove', observeMove);
				canvas.removeEventListener('mousedown', observeDown);
				document.removeEventListener('mouseup', observeUp);
				canvas.removeEventListener('wheel', observeWheel);
				return delivered;
			})()`);
			assert('only_captured_motion_reaches_sdl_canvas', pointer.moves.length === 1 && pointer.moves[0] === 17, JSON.stringify(pointer.moves));
			assert('only_captured_clicks_reach_sdl_canvas', JSON.stringify(pointer.buttons) === '["down:0","up:0"]' && pointer.wheel === 1, JSON.stringify(pointer));
			assert('capture_acquired', await ev('document.pointerLockElement === document.getElementById("canvas")'), 'canvas click acquires virtual pointer lock');
			assert('capture_hides_hint', await ev('getComputedStyle(document.getElementById("capture-hint")).display === "none"'), 'capturing the canvas hides the hint');
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'rawKeyDown', code: 'AltLeft', key: 'Alt',
				windowsVirtualKeyCode: 18, modifiers: 1, isSystemKey: true,
			});
			assert('body_focus_during_capture', await ev(`(() => {
				const canvas = document.getElementById('canvas');
				window.__bodyAltReleases = { canvas: 0, body: 0 };
				canvas.addEventListener('keyup', event => {
					if (event.code === 'AltLeft') ++window.__bodyAltReleases.canvas;
				}, { once: true });
				document.body.addEventListener('keyup', event => {
					if (event.target === document.body && event.code === 'AltLeft') ++window.__bodyAltReleases.body;
				}, { once: true });
				canvas.blur();
				return document.activeElement === document.body && document.pointerLockElement === canvas;
			})()`), 'BODY receives keyboard input while pointer lock remains held');
			await cdp.send('Input.dispatchKeyEvent', {
				type: 'keyUp', code: 'AltLeft', key: 'Alt',
				windowsVirtualKeyCode: 18, modifiers: 0, isSystemKey: true,
			});
			const releases = await ev('window.__bodyAltReleases');
			assert('body_alt_keyup_forwarded_once', releases.canvas === 1 && releases.body === 1, JSON.stringify(releases));
			await ev(`document.getElementById('canvas').focus()`);
			await sendKey('F3', 'F3', 114);
			assert('body_alt_release_clears_modifier', await ev('document.pointerLockElement === Module.canvas && Module.dxxPointerLockWanted'), 'plain F3 leaves gameplay capture intact');
		}
		// 3. Tab toggles the Automap without dropping pointer lock: the
		// focus handoff defers document.exitPointerLock() to a microtask and
		// cancels it when the Automap window immediately asks for capture.
		const gameplayImage = await screenshotDigest();
		const framesBeforeTab = await ev('window.dxxFrames');
		const lockBeforeTab = await ev('document.pointerLockElement === Module.canvas');
		await sendKey('Tab', 'Tab', 9);
		await wait(250);
		const automapImage = await screenshotDigest();
		const automapOpen = await ev(`({
			locked: document.pointerLockElement === Module.canvas,
			cursor: getComputedStyle(document.getElementById('canvas')).cursor,
			wanted: !!Module.dxxPointerLockWanted,
			active: !!Module.dxxGameplayActive,
			fatal: window.dxxFatal || null,
			frames: window.dxxFrames,
			focus: document.activeElement?.id,
		})`);
		const automapLayout = await ev('Module.dxxAutomapLayout || null');
		await sendKey('Tab', 'Tab', 9);
		await wait(250);
		const gameplayAfterAutomapImage = await screenshotDigest();
		const afterTab = await ev(`({
			locked: document.pointerLockElement === Module.canvas,
			cursor: getComputedStyle(document.getElementById('canvas')).cursor,
			wanted: !!Module.dxxPointerLockWanted,
			active: !!Module.dxxGameplayActive,
			fatal: window.dxxFatal || null,
			frames: window.dxxFrames,
			focus: document.activeElement?.id,
		})`);
		const tabVisual = gameplayImage !== automapImage && automapImage !== gameplayAfterAutomapImage;
		assert('tab_automap_seamless', !automapOpen.fatal && !afterTab.fatal && automapOpen.active && afterTab.active
			&& afterTab.frames > framesBeforeTab && automapOpen.frames > framesBeforeTab
			&& automapOpen.focus === 'canvas' && afterTab.focus === 'canvas'
			&& automapOpen.wanted === !noGrab && afterTab.wanted === !noGrab
			&& (!noGrab ? (lockBeforeTab && automapOpen.locked && afterTab.locked && automapOpen.cursor === 'none' && afterTab.cursor === 'none') : true)
			&& tabVisual && !!automapLayout && automapLayout.width > 0 && automapLayout.height > 0,
			JSON.stringify({ lockBeforeTab, automapOpen, afterTab, automapLayout, tabVisual }));
		assert('tab_automap_keeps_capture', noGrab || await ev('document.pointerLockElement === Module.canvas && getComputedStyle(document.getElementById("canvas")).cursor === "none"'), 'Automap focus handoff keeps pointer lock and hides the cursor');

		if (!noGrab) {
			// Resizing while the automap is open must update the screen mode
			// and rebuild the automap's private subcanvas.
			await sendKey('Tab', 'Tab', 9);
			await wait(250);
			const automapLayoutBeforeResize = await ev('Module.dxxAutomapLayout || null');
			await setViewport(600, 1000);
			const automapLayoutAfterResize = await ev('Module.dxxAutomapLayout || null');
			const automapResizeLayout = await getGameLayout();
			assert('automap_resize_updates_layout',
				automapResizeLayout && automapResizeLayout.automap && automapResizeLayout.screen_width === 600 && automapResizeLayout.screen_height === 1000
				&& automapLayoutAfterResize && automapLayoutAfterResize.width > 0 && automapLayoutAfterResize.height > 0
				&& automapLayoutBeforeResize && (automapLayoutAfterResize.width !== automapLayoutBeforeResize.width || automapLayoutAfterResize.height !== automapLayoutBeforeResize.height),
				JSON.stringify({ automapLayoutBeforeResize, automapLayoutAfterResize, layout: automapResizeLayout }));
			await setViewport(900, 720);
			await sendKey('Tab', 'Tab', 9);
			await wait(250);
		}

		// 4. Escape semantics.  Windowed Chrome swallows the keydown that
		// exits pointer lock, so pre.js synthesizes it immediately instead of
		// waiting ~200ms; a browser that delivers the keydown too must not
		// produce a second Escape.
		if (!noGrab) {
			for (const order of ['keydown_first', 'unlock_first', 'body_keydown']) {
				const state = await ev(`(async () => {
					const canvas = Module.canvas;
					const unlock = () => window.__dxxStub.setVirtualLock(null);
					const escape = target => {
						for (const type of ['keydown', 'keyup'])
							target.dispatchEvent(new KeyboardEvent(type, {
								key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
							}));
					};
					canvas.dispatchEvent(new MouseEvent('click', { bubbles: true }));
					const acquired = document.pointerLockElement === canvas && Module.dxxPointerLockWanted;
					let latency = null;
					if ('${order}' === 'keydown_first') escape(canvas);
					if ('${order}' === 'body_keydown') {
						canvas.blur();
						escape(document.activeElement);
					}
					const started = performance.now();
					unlock();
					if ('${order}' === 'unlock_first') {
						/* Simulate a browser that also delivers the trailing
						 * keydown from the same physical press. */
						escape(canvas);
						while (performance.now() - started < 500) {
							if (!Module.dxxPointerLockWanted)
								break;
							await new Promise(resolve => setTimeout(resolve, 5));
						}
						latency = performance.now() - started;
					}
					const result = {
						acquired,
						latency,
						unlocked: !document.pointerLockElement,
						cursor: getComputedStyle(canvas).cursor,
						bodyFocused: document.activeElement === document.body,
					};
					canvas.focus();
					return result;
				})()`);
				await wait(350);
				const paused = await ev('Module.dxxGameplayActive && !Module.dxxPointerLockWanted && !window.dxxFatal');
				assert(`escape_${order}_pauses_once`, state.acquired && state.unlocked && state.cursor !== 'none'
					&& (order !== 'body_keydown' || state.bodyFocused) && paused, JSON.stringify({ ...state, paused }));
				if (order === 'unlock_first') {
					assert('escape_unlock_first_immediate', state.latency !== null && state.latency < 120, JSON.stringify(state));
					assert('pause_menu_hides_hint', await ev('getComputedStyle(document.getElementById("capture-hint")).display === "none"'), 'the pause menu hides the hint');
					await sendAltCombo('Enter', 'Enter', 13);
					assert('pause_menu_fullscreen', await ev('document.fullscreenElement?.id === "play-surface"'), 'Alt+Enter requests fullscreen from the pause menu');
					await sendAltCombo('Enter', 'Enter', 13);
					assert('pause_menu_fullscreen_exit', await ev('!document.fullscreenElement'), 'Alt+Enter exits fullscreen from the pause menu');
				}
				await sendKey('Escape', 'Escape', 27);
				assert(`escape_${order}_resumes`, await ev('Module.dxxPointerLockWanted'), 'a separate Escape resumes gameplay');
			}

			// Esc during the Automap closes it; in windowed mode the browser
			// has already released capture and the cursor must be visible.
			await sendKey('Tab', 'Tab', 9);
			await wait(250);
			const automapBeforeEsc = await screenshotDigest();
			const escDuringAutomap = await ev(`(async () => {
				const canvas = Module.canvas;
				const started = performance.now();
				window.__dxxStub.setVirtualLock(null);
				canvas.dispatchEvent(new KeyboardEvent('keydown', {
					key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
				}));
				canvas.dispatchEvent(new KeyboardEvent('keyup', {
					key: 'Escape', code: 'Escape', bubbles: true, cancelable: true,
				}));
				while (performance.now() - started < 500) {
					if (!document.pointerLockElement)
						break;
					await new Promise(resolve => setTimeout(resolve, 5));
				}
				return { locked: !!document.pointerLockElement, wanted: !!Module.dxxPointerLockWanted };
			})()`);
			await wait(350);
			const afterAutomapEsc = await screenshotDigest();
			const automapEscState = await ev(`({
				active: !!Module.dxxGameplayActive,
				wanted: !!Module.dxxPointerLockWanted,
				locked: !!document.pointerLockElement,
				cursor: getComputedStyle(document.getElementById('canvas')).cursor,
				fatal: window.dxxFatal || null,
			})`);
			assert('escape_closes_automap', !automapEscState.fatal && automapEscState.active && afterAutomapEsc !== automapBeforeEsc
				&& automapEscState.wanted && !automapEscState.locked && automapEscState.cursor !== 'none' && !escDuringAutomap.locked,
				JSON.stringify({ escDuringAutomap, automapEscState, changed: afterAutomapEsc !== automapBeforeEsc }));
		}

		// 4b. Resizing while paused in the Escape menu must immediately
		// rebuild the full_cockpit viewport (2/3 of the screen height) instead
		// of clobbering Screen_3d_window with the full height and shoving the
		// crosshair toward the bottom until Esc resumes.
		// Earlier modifier tests press plain F3, which cycles the cockpit
		// style; return to full_cockpit so the 2/3-height expectation is
		// meaningful.
		for (let i = 0; i < 3; ++i) {
			const layout = await getGameLayout();
			if (layout && layout.cockpit_mode === 0) break;
			await sendKey('F3', 'F3', 114);
			await wait(250);
		}
		const cockpitLayout = await getGameLayout();
		await sendKey('Escape', 'Escape', 27);
		await wait(250);
		const pausedBeforeResize = await ev('Module.dxxGameplayActive && !Module.dxxPointerLockWanted');
		await setViewport(600, 1000);
		const pausedLayout = await getGameLayout();
		assert('resize_while_paused_keeps_cockpit', cockpitLayout && cockpitLayout.cockpit_mode === 0
			&& pausedBeforeResize && pausedLayout && pausedLayout.game_window
			&& pausedLayout.screen_width === 600 && pausedLayout.screen_height === 1000
			&& pausedLayout.viewport_width === 600 && pausedLayout.viewport_height === Math.floor(1000 * 2 / 3)
			&& pausedLayout.viewport_y === 0, JSON.stringify({ cockpitLayout, pausedBeforeResize, pausedLayout }));
		await setViewport(900, 720);
		await sendKey('Escape', 'Escape', 27);
		await wait(250);
		const afterResizeResume = await ev(`({
			active: !!Module.dxxGameplayActive,
			wanted: !!Module.dxxPointerLockWanted,
			fatal: window.dxxFatal || null,
		})`);
		assert('resize_while_paused_resumes', !afterResizeResume.fatal && afterResizeResume.active && afterResizeResume.wanted === !noGrab, JSON.stringify(afterResizeResume));


		// 4c. The Escape Game Menu has Resume at the top (index 0), Abort Game at the
		// bottom (index 5 with Save/Load available), and the diegetic Fullscreen toggle
		// just above it (index 4).
		const arrowDown = () => sendKey('ArrowDown', 'ArrowDown', 40);
		await sendKey('Escape', 'Escape', 27);
		await wait(250);
		const pausedBeforeResume = await ev('({ wanted: !!Module.dxxPointerLockWanted, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		await sendKey('Enter', 'Enter', 13);
		await wait(300);
		const afterMenuResume = await ev('({ wanted: !!Module.dxxPointerLockWanted, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		assert('escape_menu_resume', !pausedBeforeResume.wanted && afterMenuResume.wanted === !noGrab && afterMenuResume.active && !afterMenuResume.fatal, JSON.stringify({ pausedBeforeResume, afterMenuResume }));

		// 4c'. Backtick (`) is reserved as a browser-safe alternative to Esc: it opens
		// the Game Menu, closes it again (resuming play), and exits the Automap.
		await sendKey('Backquote', '`', 192);
		await wait(250);
		const backquoteMenuOpen = await ev('({ wanted: !!Module.dxxPointerLockWanted, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		await sendKey('Backquote', '`', 192);
		await wait(300);
		const backquoteMenuClosed = await ev('({ wanted: !!Module.dxxPointerLockWanted, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		assert('backquote_opens_and_closes_menu', !backquoteMenuOpen.wanted && backquoteMenuOpen.active && !backquoteMenuOpen.fatal
			&& backquoteMenuClosed.wanted === !noGrab && backquoteMenuClosed.active && !backquoteMenuClosed.fatal, JSON.stringify({ backquoteMenuOpen, backquoteMenuClosed }));
		await sendKey('Tab', 'Tab', 9);
		await wait(250);
		const automapBeforeBackquote = await screenshotDigest();
		await sendKey('Backquote', '`', 192);
		await wait(350);
		const automapAfterBackquote = await screenshotDigest();
		const backquoteAutomapState = await ev('({ active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		assert('backquote_exits_automap', backquoteAutomapState.active && !backquoteAutomapState.fatal && automapAfterBackquote !== automapBeforeBackquote, JSON.stringify({ backquoteAutomapState, changed: automapAfterBackquote !== automapBeforeBackquote }));

		const escapeMenuToggleFullscreen = async () => {
			await sendKey('Escape', 'Escape', 27);
			await wait(250);
			for (let i = 0; i < 4; ++i)
				await arrowDown();
			await sendKey('Enter', 'Enter', 13);
			await wait(300);
		};
		await escapeMenuToggleFullscreen();
		assert('escape_menu_fullscreen_enter', await ev('document.fullscreenElement?.id === "play-surface" && Module.dxxGameplayActive && !window.dxxFatal'), 'Escape menu Fullscreen item requests fullscreen');
		await escapeMenuToggleFullscreen();
		assert('escape_menu_fullscreen_exit', await ev('!document.fullscreenElement && Module.dxxGameplayActive && !window.dxxFatal'), 'Escape menu Exit Fullscreen item leaves fullscreen');
		// Options (index 1) -> Reset Web Data... asks inside the game, then calls the
		// page's reset hook (stubbed here so the test never reloads).
		await ev(`window.__resetCalls = []; window.dxxResetGameData = function (c) { window.__resetCalls.push(c); }`);
		await sendKey('Escape', 'Escape', 27);
		await wait(250);
		await arrowDown();
		await sendKey('Enter', 'Enter', 13);
		await wait(250);
		for (let i = 0; i < 4; ++i)
			await arrowDown();
		await sendKey('Enter', 'Enter', 13);
		await wait(250);
		assert('reset_web_data_needs_confirm', (await ev('window.__resetCalls.length')) === 0, 'no reset before the in-game confirmation is accepted');
		await sendKey('Enter', 'Enter', 13);
		await wait(250);
		assert('reset_web_data_confirmed', JSON.stringify(await ev('window.__resetCalls')) === '[true]', 'in-game confirmation triggers window.dxxResetGameData(true)');
		// Leave Options, then resume gameplay from the Game Menu.
		await sendKey('Escape', 'Escape', 27);
		await wait(300);
		assert('options_reset_menu_returns', await ev('Module.dxxGameplayActive && !window.dxxFatal'), 'game still active after the Options menu closes');

		// 5. Alt+F3 with zero saved games -> should NOT freeze/abort, Enter dismisses dialog and resumes
		const savesBeforeF3 = await ev(`(() => {
			const dir = '/home/web/.' + '${game}x-rebirth';
			return Module.FS.readdir(dir).filter(f => /\\.sg[0-9a-z]$/i.test(f));
		})()`);
		assert('alt_f3_starts_with_zero_saves', savesBeforeF3.length === 0, JSON.stringify(savesBeforeF3));
		const framesBeforeF3 = await ev('window.dxxFrames');
		const beforeF3Image = await screenshotDigest();
		await sendAltCombo('F3', 'F3', 114);
		await wait(300);
		const restoreDialogImage = await screenshotDigest();
		assert('alt_f3_empty_restore_dialog', beforeF3Image !== restoreDialogImage && !await ev('Module.dxxPointerLockWanted'), 'empty-save dialog changes the rendered view and suspends capture intent');
		await sendKey('Enter', 'Enter', 13);
		await wait(300);
		const afterF3 = await ev('({ frames: window.dxxFrames, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		assert('alt_f3_zero_saves', !afterF3.fatal && afterF3.frames > framesBeforeF3 && afterF3.active && await ev('Module.dxxPointerLockWanted') === !noGrab, JSON.stringify(afterF3));

		// 6. Alt+F2 save game -> Enter -> Enter -> verify save file written in /home/web
		await sendAltCombo('F2', 'F2', 113);
		await wait(300);
		await sendKey('Enter', 'Enter', 13);
		await wait(250);
		assert('desktop_save_uses_canvas_input', await ev('!Module.dxxTouchMode && !document.querySelector(".dxx-text-entry")'));
		await sendKey('Enter', 'Enter', 13);
		await wait(400);
		const afterF2 = await ev(`(() => {
			const dir = '/home/web/.' + '${game}x-rebirth';
			let files = [];
			try { files = Module.FS.readdir(dir); } catch {}
			return {
				frames: window.dxxFrames,
				active: !!Module.dxxGameplayActive,
				fatal: window.dxxFatal || null,
				saves: files.filter(f => /\\.sg[0-9a-z]$/i.test(f)),
			};
		})()`);
		assert('alt_f2_save', !afterF2.fatal && afterF2.active && afterF2.saves.length >= 1, JSON.stringify(afterF2));
		await sendKey('Escape', 'Escape', 27);
		await sendKey('End', 'End', 35);
		await sendKey('Enter', 'Enter', 13);
		await waitUntil(() => ev('!Module.dxxGameplayActive'), 5000);
		assert('desktop_menu_ends_with_abort', await ev('Module.dxxTouchContext !== "automap"'));
	} finally {
		cdp.close();
		try { await browser.send('Target.closeTarget', { targetId }); } catch {}
		try { await browser.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
	}
	return results;
}

async function runLaunchGateCheck(browser, port, origin, game) {
	const { browserContextId } = await browser.send('Target.createBrowserContext', { disposeOnDetach: true });
	const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
	const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
	const cdp = await connectCdp(targets.find(t => t.id === targetId).webSocketDebuggerUrl);
	const results = { game: `${game} launch-gate`, checks: [] };
	const assert = (name, ok, detail = '') => {
		results.checks.push({ name, ok: !!ok, detail });
		if (!ok) throw new Error(`[${game} launch-gate] FAILED ${name}: ${detail}`);
	};
	const ev = async expr => {
		const res = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture: true });
		if (res.exceptionDetails)
			throw new Error(`[${game}] Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
		return res.result.value;
	};
	try {
		await cdp.send('Page.enable');
		// SDL audio needs the browser's real (headless --mute-audio) AudioContext here.
		await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT.replace('window.AudioContext = TestAudioContext;', '') });
		await cdp.send('Page.navigate', { url: `${origin}/contrib/emscripten/dev.html?game=${game}` });
		await waitUntil(() => ev(`!!document.getElementById('launch-fullscreen')`), 10_000);
		await waitUntil(() => ev(`(() => { const i = document.getElementById('launch-icon'); return i.complete && i.naturalWidth > 0; })()`), 10_000);
		const gate = await ev(`(() => {
			const vis = id => { const e = document.getElementById(id); return !!e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0; };
			const id = '${game}x-rebirth';
			return {
				launch: vis('launch'),
				fullscreenText: document.getElementById('launch-fullscreen').textContent,
				windowedText: document.getElementById('launch-windowed').textContent,
				note: document.getElementById('launch-note').textContent,
				icon: document.getElementById('launch-icon').src.endsWith('/assets/${game === 'd2' ? 'd2-earthshaker.gif' : 'd1-mega-missile.gif'}'),
				title: document.getElementById('launch-title').textContent,
				devToggleVisible: vis('dev-toggle'),
				oldButtons: ['dev-fullscreen', 'dev-fullscreen-hint', 'dev-reset'].some(i => !!document.getElementById(i)),
				booted: !!document.querySelector('script[src$="-rebirth.js"]'),
			};
		})()`);
		assert('launch_gate_renders', gate.launch && gate.fullscreenText === 'Start Fullscreen' && gate.windowedText === 'Start Windowed' && /Ctrl\+W/i.test(gate.note) && /Alt\+F1-F11/i.test(gate.note) && /Press F11 to enter fullscreen or select it from the in-game menu\./.test(gate.note) && gate.icon && gate.title.startsWith(game === 'd2' ? 'D2X' : 'D1X'), JSON.stringify(gate));
		{
			const li = await ev(`(async () => {
				const el = document.getElementById('launch-icon');
				const r = await fetch(el.src);
				const b = new Uint8Array(await r.arrayBuffer());
				const rect = el.getBoundingClientRect();
				return {src: el.src, status: r.status, head: String.fromCharCode(...b.slice(0, 6)), nw: el.naturalWidth,
					rw: rect.width, rh: rect.height, ir: getComputedStyle(el).imageRendering};
			})()`);
			assert('launch_icon_gif', li.status === 200 && li.head === 'GIF89a' && li.nw > 0 && li.rw > 0 && li.rh > 0 && li.ir === 'pixelated', JSON.stringify(li));
		}
		assert('launch_note_reserves_backtick', /`\/~/.test(gate.note) && /reserved/i.test(gate.note) && /ESC/i.test(gate.note), gate.note);
		const btnStyle = await ev(`['launch-fullscreen', 'launch-windowed'].map(id => {
			const cs = getComputedStyle(document.getElementById(id));
			return { id, bg: cs.backgroundColor, bgImage: cs.backgroundImage, border: cs.borderTopStyle, borderWidth: cs.borderTopWidth };
		})`);
		assert('launch_buttons_borderless_transparent', btnStyle.every(b => (b.bg === 'rgba(0, 0, 0, 0)' || b.bg === 'transparent') && b.bgImage === 'none' && (b.border === 'none' || b.borderWidth === '0px')), JSON.stringify(btnStyle));
		// The Descent bitmap font is read from the shareware HOG; once it loads the
		// accessible label text must stay intact.
		await waitUntil(() => ev('window.dxxLaunchFont !== undefined'), 20_000);
		const fontState = await ev(`({ loaded: window.dxxLaunchFont, canvases: document.querySelectorAll('#launch button canvas').length, text: document.getElementById('launch-fullscreen').textContent })`);
		assert('launch_descent_font_loaded', fontState.loaded === true && fontState.canvases === 4 && fontState.text === 'Start Fullscreen', JSON.stringify(fontState));
		assert('launch_gate_waits_for_click', !gate.booted && !gate.devToggleVisible && !gate.oldButtons, JSON.stringify(gate));
		// Plain F11 on the launch screen toggles JS fullscreen before WASM boots.
		const launchF11 = init => ev(`(() => {
			const e = new KeyboardEvent('keydown', Object.assign({ key: 'F11', code: 'F11', bubbles: true, cancelable: true }, ${JSON.stringify(init)}));
			document.body.dispatchEvent(e);
			return { prevented: e.defaultPrevented, fs: document.fullscreenElement?.id || null };
		})()`);
		const lf1 = await launchF11({});
		assert('launch_f11_enters_fullscreen', lf1.prevented && lf1.fs === 'play-surface', JSON.stringify(lf1));
		const lf2 = await launchF11({ shiftKey: true });
		assert('launch_shift_f11_ignored', !lf2.prevented && lf2.fs === 'play-surface', JSON.stringify(lf2));
		const lf3 = await launchF11({});
		assert('launch_f11_exits_fullscreen', lf3.prevented && lf3.fs === null, JSON.stringify(lf3));
		await ev(`document.getElementById('launch-fullscreen').click()`);
		await waitUntil(() => ev('!!(window.dxxRunning || window.dxxFatal)'), 30_000);
		const after = await ev(`({
			fatal: window.dxxFatal || null,
			fullscreen: document.fullscreenElement?.id || null,
			kbdLocks: window.__dxxStub.kbdLocks.length,
			launchHidden: getComputedStyle(document.getElementById('launch')).display === 'none',
			devToggleVisible: getComputedStyle(document.getElementById('dev-toggle')).display !== 'none',
			oldButtons: ['dev-fullscreen', 'dev-fullscreen-hint', 'dev-reset'].some(i => !!document.getElementById(i)),
		})`);
		assert('launch_fullscreen_boots', !after.fatal && after.fullscreen === 'play-surface' && after.kbdLocks >= 1 && after.launchHidden, JSON.stringify(after));
		assert('launch_no_corner_buttons_in_play', !after.devToggleVisible && !after.oldButtons, JSON.stringify(after));
	} finally {
		cdp.close();
		try { await browser.send('Target.closeTarget', { targetId }); } catch {}
		try { await browser.send('Target.disposeBrowserContext', { browserContextId }); } catch {}
	}
	return results;
}

export async function main(touchOnly = false, phoneCheck) {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-headless-'));
	let server, chrome, browser, watchdog, chromeError;
	let stop;
	const interrupted = new Promise((_, reject) => {
		stop = () => reject(new Error('Headless check interrupted'));
		watchdog = setTimeout(() => reject(new Error(`Headless check timed out after ${HARD_TIMEOUT_MS}ms`)), HARD_TIMEOUT_MS);
	});
	process.once('SIGINT', stop);
	process.once('SIGTERM', stop);
	const run = async () => {
		const local = await startStaticServer(phoneCheck?.shell);
		server = local.server;
		const { origin } = local;
		chrome = spawn(CHROME_BIN, [
			'--headless=new',
			'--mute-audio',
			'-no-grab',
			'--remote-debugging-address=127.0.0.1',
			'--remote-debugging-port=0',
			`--user-data-dir=${userDataDir}`,
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			'--no-proxy-server',
			'--window-size=900,720',
			'--use-angle=swiftshader',
			'--enable-unsafe-swiftshader',
			'about:blank',
		], { windowsHide: true, stdio: 'ignore' });
		chrome.on('error', error => { chromeError = error; });

		const port = await waitUntil(() => {
			if (chromeError) throw chromeError;
			try {
				const txt = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8');
				const first = txt.split(/\r?\n/)[0].trim();
				return /^\d+$/.test(first) ? first : null;
			} catch {
				return null;
			}
		}, 15_000, 100);

		const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
		browser = await connectCdp(ver.webSocketDebuggerUrl);

		const games = process.argv.slice(2).filter(g => g === 'd1' || g === 'd2');
		const toRun = games.length ? games : ['d1', 'd2'];
		const all = [];
		for (const g of toRun) {
			if (touchOnly) {
				const res = await runGameCheck(browser, port, origin, g, true, true, phoneCheck);
				all.push(res);
				console.log(`PASS [${g} ${phoneCheck?.name || 'touch'}]:`, res.checks.map(c => c.name).join(', '));
				continue;
			}
			const gate = await runLaunchGateCheck(browser, port, origin, g);
			all.push(gate);
			console.log(`PASS [${g} launch-gate]:`, gate.checks.map(c => c.name).join(', '));
			const res = await runGameCheck(browser, port, origin, g);
			all.push(res);
			console.log(`PASS [${g}]:`, res.checks.map(c => c.name).join(', '));
			const noGrab = await runGameCheck(browser, port, origin, g, true);
			all.push(noGrab);
			console.log(`PASS [${g} -no-grab]:`, noGrab.checks.map(c => c.name).join(', '));
			const mouse = await runGameCheck(browser, port, origin, g, true, true, phoneMenuCheck, true);
			all.push(mouse);
			console.log(`PASS [${g} mouse level menu]:`, mouse.checks.map(c => c.name).join(', '));
			const phone = await runGameCheck(browser, port, origin, g, true, true, phoneMenuCheck);
			all.push(phone);
			console.log(`PASS [${g} phone menus]:`, phone.checks.map(c => c.name).join(', '));
		}
		console.log('ALL HEADLESS CHECKS PASSED:', JSON.stringify(all, null, 2));
	};
	try {
		await Promise.race([run(), interrupted]);
	} finally {
		clearTimeout(watchdog);
		process.removeListener('SIGINT', stop);
		process.removeListener('SIGTERM', stop);
		server?.close();
		server?.closeAllConnections();
		if (browser)
			await Promise.race([browser.send('Browser.close').catch(() => {}), wait(500)]);
		if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
			if (process.platform === 'win32')
				spawnSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true, timeout: 5000});
			chrome.kill();
		}
		browser?.close();
		if (path.dirname(userDataDir) === path.resolve(os.tmpdir())) {
			try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch(err => {
		console.error(err);
		process.exit(1);
	});
}
