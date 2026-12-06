#!/usr/bin/env node
/**
 * Silent, mouse-safe headless Chrome verification harness for D1X & D2X WASM builds.
 *
 * CRITICAL on Windows:
 *   Chromium --headless=new still calls real Win32 SetCursorPos/ClipCursor if a
 *   page invokes real requestPointerLock() or requestFullscreen().  This harness
 *   always launches with --headless=new --mute-audio, passes -no-grab, and stubs
 *   requestPointerLock / exitPointerLock / requestFullscreen via
 *   Page.addScriptToEvaluateOnNewDocument so OS-level pointer lock/fullscreen is
 *   NEVER invoked.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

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

const HARD_TIMEOUT_MS = 120_000;
const wait = ms => new Promise(r => setTimeout(r, ms));

const MIME = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'application/javascript; charset=utf-8',
	'.mjs': 'application/javascript; charset=utf-8',
	'.wasm': 'application/wasm',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
};

function startStaticServer() {
	const server = http.createServer((req, res) => {
		const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
		const fullPath = path.resolve(REPO_ROOT, '.' + pathname);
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
	window.__dxxStub = {
		get kbdLocks() { return kbdLocks; },
		get kbdUnlocks() { return kbdUnlocks; },
		setVirtualLock(el) {
			virtualLockEl = el;
			document.dispatchEvent(new Event('pointerlockchange'));
		},
	};
})();`;

async function runGameCheck(browser, port, origin, game) {
	const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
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

	try {
		await cdp.send('Page.enable');
		await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: STUB_SCRIPT });
		const url = `${origin}/contrib/emscripten/dev.html?game=${game}&args=-notitles,-nomovies,-nosound,-no-grab`;
		await cdp.send('Page.navigate', { url });

		await waitUntil(() => ev('!!(window.dxxRunning || window.dxxFatal)'), 30_000);
		const fatal0 = await ev('window.dxxFatal || null');
		assert('boot', !fatal0, String(fatal0 || 'ok'));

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

		// 2. Navigate pilot creation + New Game -> enter active gameplay
		// (Shareware D1/D2 flow: create pilot -> Enter -> Main Menu New Game ->
		// Difficulty -> Briefing screen where Esc/Enter advances into gameplay.)
		for (const ch of 'smoke') {
			await sendKey('Key' + ch.toUpperCase(), ch, ch.toUpperCase().charCodeAt(0));
		}
		await sendKey('Enter', 'Enter', 13);
		for (let i = 0; i < 24; ++i) {
			if (await ev('!!Module.dxxGameplayActive')) break;
			if (i === 5 || i === 6 || i === 12)
				await sendKey('Escape', 'Escape', 27);
			else
				await sendKey('Enter', 'Enter', 13);
			await wait(140);
		}
		const inGame = await ev('!!Module.dxxGameplayActive');
		assert('entered_gameplay', inGame, `frames=${await ev('window.dxxFrames')} log=${JSON.stringify(await ev('(window.dxxLog||[]).slice(-6)'))}`);

		// 3. Fullscreen Keyboard Lock check (virtual stubbed fullscreen!)
		const fsCheck = await ev(`(async () => {
			await document.getElementById('viewport').requestFullscreen();
			const locks = window.__dxxStub.kbdLocks;
			const last = locks[locks.length - 1] || [];
			await document.exitFullscreen();
			return {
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
			fsCheck.lockCount >= 1 && fsCheck.hasEscape && fsCheck.hasCtrlL && fsCheck.hasKeyW && fsCheck.hasF11 && !fsCheck.hasF12 && fsCheck.unlocked,
			JSON.stringify(fsCheck),
		);

		// 4. Tab Automap open + close without losing canvas focus or fatal error
		const framesBeforeTab = await ev('window.dxxFrames');
		await sendKey('Tab', 'Tab', 9);
		await wait(250);
		await sendKey('Tab', 'Tab', 9);
		await wait(250);
		const afterTab = await ev('({ frames: window.dxxFrames, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null, focus: document.activeElement?.id })');
		assert('tab_automap', !afterTab.fatal && afterTab.frames > framesBeforeTab && afterTab.active && afterTab.focus === 'canvas', JSON.stringify(afterTab));

		// 5. Alt+F3 with zero saved games -> should NOT freeze/abort, Enter dismisses dialog and resumes
		const framesBeforeF3 = await ev('window.dxxFrames');
		await sendAltCombo('F3', 'F3', 114);
		await wait(300);
		await sendKey('Enter', 'Enter', 13);
		await wait(300);
		const afterF3 = await ev('({ frames: window.dxxFrames, active: !!Module.dxxGameplayActive, fatal: window.dxxFatal || null })');
		assert('alt_f3_zero_saves', !afterF3.fatal && afterF3.frames > framesBeforeF3 && afterF3.active, JSON.stringify(afterF3));

		// 6. Alt+F2 save game -> Enter -> Enter -> verify save file written in /home/web
		await sendAltCombo('F2', 'F2', 113);
		await wait(300);
		await sendKey('Enter', 'Enter', 13);
		await wait(250);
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
	} finally {
		cdp.close();
		try { await browser.send('Target.closeTarget', { targetId }); } catch {}
	}
	return results;
}

async function main() {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-headless-'));
	const { server, origin } = await startStaticServer();
	let chrome = null;
	let browser = null;

	const watchdog = setTimeout(() => {
		console.error(`ERROR: Hard timeout (${HARD_TIMEOUT_MS}ms) exceeded.`);
		try { chrome?.kill(); } catch {}
		process.exit(124);
	}, HARD_TIMEOUT_MS);
	watchdog.unref();

	try {
		chrome = spawn(CHROME_BIN, [
			'--headless=new',
			'--mute-audio',
			'--remote-debugging-port=0',
			`--user-data-dir=${userDataDir}`,
			'--no-first-run',
			'--no-default-browser-check',
			'--disable-background-networking',
			'--window-size=900,720',
			'--use-angle=swiftshader',
			'--enable-unsafe-swiftshader',
			'about:blank',
		], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });

		const port = await waitUntil(() => {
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
			const res = await runGameCheck(browser, port, origin, g);
			all.push(res);
			console.log(`PASS [${g}]:`, res.checks.map(c => c.name).join(', '));
		}
		console.log('ALL HEADLESS CHECKS PASSED:', JSON.stringify(all, null, 2));
	} finally {
		clearTimeout(watchdog);
		try { browser?.close(); } catch {}
		try { chrome?.kill(); } catch {}
		server.close();
		await wait(300);
		try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
	}
}

main().catch(err => {
	console.error(err);
	process.exit(1);
});
