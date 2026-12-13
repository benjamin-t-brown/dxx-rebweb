// Verify the real web shell and pre.js with a rendering test canvas in silent headless Chrome.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAY = path.join(ROOT, 'gateway', 'web', 'play');
const TYPES = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
	'.png': 'image/png', '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.wav': 'audio/wav', '.json': 'application/json'};

async function withHeadlessPlay(run, routes) {
	const executable = [
		process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe',
		'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
		'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
		'/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
	].filter(Boolean).find((file) => fs.existsSync(file));
	if (!executable)
		throw new Error('No Chrome/Chromium found (set CHROME_PATH)');

	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dxx-headless-play-'));
	const server = http.createServer((req, res) => {
		const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
		const route = routes[pathname];
		if (typeof route === 'function')
			return route(res);
		const file = path.resolve(PLAY, '.' + (pathname === '/' ? '/index.html' : pathname));
		if (!file.startsWith(PLAY + path.sep) || !fs.statSync(file, {throwIfNoEntry: false})?.isFile()) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, {'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream'});
		fs.createReadStream(file).pipe(res);
	});

	let chrome, ws, timeout;
	const interrupt = new AbortController();
	const stop = () => interrupt.abort(new Error('Headless check interrupted'));
	process.once('SIGINT', stop);
	process.once('SIGTERM', stop);
	try {
		server.listen(0, '127.0.0.1');
		await once(server, 'listening');
		const base = 'http://127.0.0.1:' + server.address().port + '/';
		chrome = spawn(executable, ['--headless=new', '--mute-audio', '-no-grab', '--no-first-run', '--disable-gpu',
			'--disable-background-networking', '--no-proxy-server', '--remote-debugging-address=127.0.0.1',
			'--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], {stdio: 'ignore', windowsHide: true});
		chrome.on('error', (error) => interrupt.abort(error));
		timeout = setTimeout(() => interrupt.abort(new Error('Headless check timed out')), 120000);
		const check = async () => {
			let target, lastError;
			for (let i = 0; i < 80 && !target; i++) {
				interrupt.signal.throwIfAborted();
				try {
					const port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
					if (!Number.isInteger(port) || port <= 0)
						throw new Error('Chrome has not published its DevTools port');
					const response = await fetch('http://127.0.0.1:' + port + '/json',
						{signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(1000)])});
					target = (await response.json()).find((entry) => entry.type === 'page');
				} catch (error) {
					lastError = error;
					await delay(150, undefined, {signal: interrupt.signal});
				}
			}
			if (!target)
				throw new Error('Could not reach headless Chrome DevTools', {cause: lastError});
			ws = new WebSocket(target.webSocketDebuggerUrl);
			await new Promise((resolve, reject) => {
				ws.addEventListener('open', resolve, {once: true});
				ws.addEventListener('error', reject, {once: true});
			});
			let id = 0;
			const pending = new Map();
			ws.addEventListener('message', (event) => {
				const message = JSON.parse(event.data);
				const complete = pending.get(message.id);
				if (complete) {
					pending.delete(message.id);
					complete(message);
				}
			});
			const send = (method, params = {}) => {
				interrupt.signal.throwIfAborted();
				return new Promise((resolve, reject) => {
					const request = ++id;
					pending.set(request, (message) => message.error ?
						reject(new Error(method + ': ' + message.error.message)) : resolve(message.result));
					ws.send(JSON.stringify({id: request, method, params}));
				});
			};
			const evaluate = async (expression) => {
				const result = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
				if (result.exceptionDetails)
					throw new Error(JSON.stringify(result.exceptionDetails));
				return result.result.value;
			};
			await send('Page.enable');
			await send('Page.addScriptToEvaluateOnNewDocument', {source: `
				window.testBrowserCalls = {pointerLock: 0, orientation: []};
				let fullscreen = null;
				Object.defineProperty(document, 'fullscreenElement', {get: () => fullscreen});
				Element.prototype.requestPointerLock = function () { testBrowserCalls.pointerLock++; };
				Document.prototype.exitPointerLock = function () {};
				Element.prototype.requestFullscreen = async function () {
					fullscreen = this;
					document.dispatchEvent(new Event('fullscreenchange'));
				};
				Document.prototype.exitFullscreen = async function () {
					fullscreen = null;
					document.dispatchEvent(new Event('fullscreenchange'));
				};
				try { navigator.keyboard.lock = async function () {}; } catch (e) {}
				if (screen.orientation) screen.orientation.lock = async function (orientation) {
					testBrowserCalls.orientation.push(orientation);
					throw new Error('Orientation lock refused');
				};
				window.WebSocket = function () { return { send() {}, close() {}, addEventListener() {} }; };
				window.EventSource = undefined;
				localStorage.setItem('dxx.callsign', 'Tester');
			`});
			return run({base, send, evaluate});
		};
		return await Promise.race([
			check(),
			new Promise((_, reject) => interrupt.signal.addEventListener('abort', () => reject(interrupt.signal.reason), {once: true})),
		]);
	} finally {
		clearTimeout(timeout);
		process.removeListener('SIGINT', stop);
		process.removeListener('SIGTERM', stop);
		if (ws?.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({id: 0, method: 'Browser.close'}));
			await delay(250);
		}
		if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
			if (process.platform === 'win32')
				spawnSync('taskkill.exe', ['/PID', String(chrome.pid), '/T', '/F'], {stdio: 'ignore', windowsHide: true, timeout: 5000});
			chrome.kill();
		}
		ws?.close();
		server.close();
		server.closeAllConnections();
		if (path.dirname(profile) === path.resolve(os.tmpdir())) {
			try { fs.rmSync(profile, {recursive: true, force: true, maxRetries: 3}); } catch {}
		}
	}
}

const shareware = fs.readFileSync(path.join(PLAY, 'shareware.js'), 'utf8') + `
	DxxShareware.cachedFiles = async (_, game) => {
		const names = DxxShareware.RETAIL[game].required.concat(game === 'd2' ? ['descent2.s22'] : []);
		return new Map(names.map(name => [name, {size: 9 * 1048576, problem: null}]));
	};
`;
const engine = fs.readFileSync(path.join(ROOT, 'contrib', 'emscripten', 'pre.js'), 'utf8') + `
	Module.dxxSetPointerLockWanted(true);
	Module.dxxOnFocusChange(true);
	for (const hook of Module.postRun) hook();
	const testCanvas = Module.canvas;
	testCanvas.style.width = '100%';
	testCanvas.style.height = '100%';
	window.testViewportSizes = [];
	Module._dxx_web_viewport_resized = (width, height) => testViewportSizes.push([width, height]);
	window.testFrames = 0;
	window.testCanvasTouches = 0;
	testCanvas.addEventListener('touchstart', () => testCanvasTouches++);
	const context = testCanvas.getContext('2d');
	requestAnimationFrame(function draw() {
		testFrames++;
		context.fillStyle = testFrames % 2 ? '#268a80' : '#267a80';
		context.fillRect(0, 0, testCanvas.width, testCanvas.height);
		requestAnimationFrame(draw);
	});
`;
const js = (code) => (res) => res.writeHead(200, {'Content-Type': 'text/javascript'}).end(code);
const routes = {
	'/shareware.js': js(shareware),
	'/game/d1x-rebirth/d1x-rebirth.js': js(engine),
	'/game/d2x-rebirth/d2x-rebirth.js': js(engine),
};

await withHeadlessPlay(async ({base, send, evaluate}) => {
	const until = async (expression) => {
		for (let attempt = 0; attempt < 60; attempt++) {
			if (await evaluate(expression))
				return;
			await delay(50);
		}
		throw new Error('Timed out waiting for ' + expression);
	};
	const resize = async (width, height, mobile) => {
		await send('Emulation.setDeviceMetricsOverride', {width, height, screenWidth: width, screenHeight: height,
			deviceScaleFactor: 1, mobile, screenOrientation: width > height ?
				{type: 'landscapePrimary', angle: 90} : {type: 'portraitPrimary', angle: 0}});
		await send('Emulation.setTouchEmulationEnabled', {enabled: mobile, maxTouchPoints: mobile ? 5 : 1});
	};
	const touch = async (x, y) => {
		for (const [type, touchPoints] of [
			['touchStart', [{x, y, id: 1}, {x: x + 20, y, id: 2}]],
			['touchEnd', []],
		])
			await send('Input.dispatchTouchEvent', {type, touchPoints});
	};
	const state = () => evaluate(`(() => {
		const style = (id) => getComputedStyle(document.getElementById(id));
		return {
			phone: document.body.classList.contains('phone'),
			touch: document.body.classList.contains('touch-mode'),
			portraitPlay: document.body.classList.contains('portrait-play'),
			suspended: window.Module?.dxxTouchSuspended ?? false,
			canvas: style('canvas').display,
			hint: style('capture-hint').display,
		};
	})()`);
	const open = async (game) => {
		await send('Page.navigate', {url: base + '?mode=singleplayer&game=' + game});
		await until('!!window.DxxShell && new URLSearchParams(location.search).get("game") === ' + JSON.stringify(game));
	};
	const portrait = {phone: true, touch: true, portraitPlay: false, suspended: false, canvas: 'block', hint: 'none'};

	await resize(390, 844, true);
	await open('d2');
	assert.deepEqual(await state(), portrait, 'portrait launcher is available');
	assert.equal(await evaluate('document.getElementById("set-cockpit").value'), '2');
	await evaluate('DxxShell.start(true, "")');
	await until('window.testFrames > 0');
	assert.deepEqual(await state(), {...portrait, portraitPlay: true});
	assert.equal(await evaluate('Module.dxxWebSettings.cockpit'), 2);
	assert.equal(await evaluate('document.fullscreenElement.id'), 'play-surface');
	assert.equal(await evaluate('document.getElementById("rotate-overlay")'), null);
	assert.deepEqual(await evaluate('testBrowserCalls.orientation'), []);
	assert.equal(await evaluate('Module.canvas.getBoundingClientRect().height'), 292.5);
	const frames = await evaluate('testFrames');
	await touch(40, 90);
	assert.ok(await evaluate('testCanvasTouches > 0'), 'portrait touches reach the engine menu canvas');
	await until('testFrames > ' + frames);

	const resizedTo = (width, height) => until(`testViewportSizes.at(-1)?.join(",") === "${width},${height}"`);
	await resize(844, 390, true);
	await resizedTo(844, 390);
	assert.deepEqual(await state(), portrait);
	assert.equal(await evaluate('Module.canvas.getBoundingClientRect().height'), 390);
	await evaluate('Module.canvas.click()');
	assert.equal(await evaluate('testBrowserCalls.pointerLock'), 0);

	await resize(390, 844, true);
	await resizedTo(390, 293);
	assert.deepEqual(await state(), {...portrait, portraitPlay: true});
	assert.equal(await evaluate('document.fullscreenElement.id'), 'play-surface');
	await open('d1');
	await evaluate(`(() => {
		const cockpit = document.getElementById('set-cockpit');
		cockpit.value = '0';
		cockpit.dispatchEvent(new Event('input', {bubbles: true}));
	})()`);
	await send('Page.reload');
	await until('!!window.DxxShell && document.getElementById("set-cockpit").value === "0"');
	await evaluate('DxxShell.start(false, "")');
	await until('window.testFrames > 0');
	assert.equal(await evaluate('Module.dxxWebSettings.cockpit'), 0, 'D1 keeps an explicit cockpit choice after reload');

	await resize(1280, 800, false);
	await open('d2');
	await evaluate('DxxShell.start(false, "")');
	await until('window.testFrames > 0');
	assert.deepEqual(await state(), {...portrait, phone: false, touch: false, hint: 'block'});
	assert.equal(await evaluate('Module.dxxWebSettings.cockpit'), 0, 'desktop keeps its cockpit default');
	await evaluate('Module.canvas.click()');
	assert.equal(await evaluate('testBrowserCalls.pointerLock'), 1);
	console.log('phone mode verified at 390x844, 844x390 and 1280x800');
}, routes);
