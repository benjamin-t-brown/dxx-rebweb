#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {main} from './verify_wasm_headless.mjs';

const d1 = process.env.DXX_D1_RETAIL_ZIP || 'd1x-rebirth-win.zip';
const d2 = process.env.DXX_D2_RETAIL_DIR || 'C:/Games/d2x-rebirth';
const d2Files = fs.existsSync(d2) ? new Map(fs.readdirSync(d2).map(name => [name.toLowerCase(), name])) : new Map();
const retailD2 = new Set(['descent2.hog', 'descent2.ham', 'descent2.s22', 'descent2.s11',
	'groupa.pig', 'water.pig', 'fire.pig', 'ice.pig', 'alien1.pig', 'alien2.pig']);

const shell = {
	serve(url, res) {
		if (url === '/api/web-config') {
			res.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({game_base: '/build-wasm'}));
			return true;
		}
		const name = url.startsWith('/test-retail/d2/') && url.slice('/test-retail/d2/'.length);
		const file = url === '/test-retail/d1.zip' ? d1 :
			retailD2.has(name) && d2Files.has(name) && path.join(d2, d2Files.get(name));
		if (!file)
			return false;
		if (fs.statSync(file, {throwIfNoEntry: false})?.isFile()) {
			res.writeHead(200, {'Content-Type': 'application/octet-stream'});
			fs.createReadStream(file).pipe(res);
		} else {
			res.writeHead(404).end();
		}
		return true;
	},
	async boot({ev, game}) {
		await ev(`(async () => {
			const game = ${JSON.stringify(game)};
			if (game === 'd1') {
				await DxxShareware.installFromZipUrl({fetch: fetch.bind(window), indexedDB}, game, location.origin + '/test-retail/d1.zip');
			} else {
				const names = [...DxxShareware.RETAIL.d2.required, ${JSON.stringify(d2Files.has('descent2.s22') ? 'descent2.s22' : 'descent2.s11')}];
				const files = await Promise.all(names.map(async name => {
					const response = await fetch('/test-retail/d2/' + name);
					if (!response.ok) throw new Error('Missing D2 retail file ' + name);
					return {path: '/data/' + name, bytes: new Uint8Array(await response.arrayBuffer())};
				}));
				await DxxShareware.storeFiles(indexedDB, files);
			}
			await DxxShell.refreshData();
			let engine;
			Object.defineProperty(window, 'Module', {
				configurable: true,
				get: () => engine,
				set(value) {
					if (!engine && value) {
						value.arguments.push('-notitles', '-nomovies', '-nosound', '-no-grab');
						const report = value.dxxOnStatusBarLayout;
						value.dxxOnStatusBarLayout = layout => {
							window.testWeaponBoxes = layout;
							report(layout);
						};
					}
					engine = value;
				},
			});
			DxxShell.start(false, '');
		})()`);
	},
};

async function run({cdp, ev, sendKey, assert, game}) {
	const until = async expression => {
		for (let i = 0; i < 80; ++i) {
			if (await ev(expression))
				return;
			await delay(50);
		}
		throw new Error('Timed out waiting for ' + expression);
	};
	const visible = 'getComputedStyle(document.getElementById("touch-controls")).display !== "none"';
	const context = name => until('Module.dxxTouchContext === ' + JSON.stringify(name));
	const control = name => ev(`(() => {
		const r = document.querySelector('[data-touch="${name}"]').getBoundingClientRect();
		return {x: r.x + r.width / 2, y: r.y + r.height / 2};
	})()`);
	const touch = (type, touchPoints = []) => cdp.send('Input.dispatchTouchEvent', {type, touchPoints});
	const tap = async point => {
		await touch('touchStart', [point]);
		await touch('touchEnd');
	};
	const debug = 'Module._dxx_web_touch_debug_state(); Module.dxxTouchDebugState';
	const resize = async (width, height, mobile) => {
		await cdp.send('Emulation.setDeviceMetricsOverride', {width, height, screenWidth: width, screenHeight: height,
			deviceScaleFactor: 2, mobile, screenOrientation: width > height ?
				{type: 'landscapePrimary', angle: 90} : {type: 'portraitPrimary', angle: 0}});
		await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: mobile, maxTouchPoints: mobile ? 5 : 1});
	};
	const screenshot = async (width, height) => {
		const {data} = await cdp.send('Page.captureScreenshot', {format: 'png', fromSurface: true,
			clip: {x: 0, y: 0, width, height, scale: .5}});
		fs.writeFileSync(`scratch/m09-touch-controls-${game}-portrait-${width}.png`, Buffer.from(data, 'base64'));
	};

	await context('flight');
	await until(visible + ' && !!window.testWeaponBoxes');
	await ev(`(() => {
		const send = Module.dxxTouch.buttons;
		window.testButtonMasks = [];
		Module.dxxTouch.buttons = mask => {
			window.testButtonMasks.push(mask);
			send(mask);
		};
	})()`);
	assert('landscape_flight', await ev('innerWidth === 844 && innerHeight === 390 && navigator.maxTouchPoints >= 5'));
	// Compare the overlay against the 844x390 reference in mobile_mockup/main.html.
	const reference = {
		'bank-left': [0, 0, 133, 85],
		'bank-right': [711, 0, 133, 85],
		move: [34, 136, 152, 152],
		'slide-up': [34, 300, 72, 50],
		'slide-down': [114, 300, 72, 50],
		look: [666, 126, 136, 136],
		primary: [646, 284, 84, 84],
		secondary: [744, 294, 70, 70],
		menu: [398, 10, 48, 36],
	};
	if (game === 'd2')
		reference.burner = [594, 196, 62, 62];
	const controlBounds = () => ev(`Object.fromEntries(Array.from(document.querySelectorAll('#touch-controls [data-touch]'),
		node => {
			const {x, y, width, height} = node.getBoundingClientRect();
			return [node.dataset.touch, [x, y, width, height]];
		}))`);
	const bounds = await controlBounds();
	assert('burner_present_only_in_d2', ('burner' in bounds) === (game === 'd2'));
	for (const [name, expected] of Object.entries(reference))
		assert('mockup_bounds_' + name, expected.every((value, i) => Math.abs(value - bounds[name]?.[i]) <= 1),
			JSON.stringify(bounds[name]));
	await until('document.getElementById("touch-controls").classList.contains("touch-idle")');
	await delay(300);
	assert('idle_opacity', Number(await ev('getComputedStyle(document.getElementById("touch-controls")).opacity')) === .35);
	await tap({x: 422, y: 195});
	await until('getComputedStyle(document.getElementById("touch-controls")).opacity === "1"');
	const neutral = debug + '; Module.dxxTouchDebugState.buttons === 0 && Module.dxxTouchDebugState.axes.every(axis => axis === 0)';
	const multiTouch = async name => {
		const names = ['move', 'look', 'primary', 'slide-up'];
		if (game === 'd2')
			names.push('burner');
		const points = await Promise.all(names.map(async (name, id) => ({...await control(name), id})));
		await touch('touchStart', points);
		await touch('touchMove', points.map((point, i) => ({
			...point, x: point.x + (i === 1 ? 52 : 0), y: point.y - ([52, 22][i] || 0),
		})));
		const mask = game === 'd1' ? 1 : 5;
		await until(debug + `; Math.abs(Module.dxxTouchDebugState.axes[0]) > .5 &&
			Module.dxxTouchDebugState.axes[4] > .5 && Module.dxxTouchDebugState.buttons === ${mask}`);
		const held = await ev(debug);
		assert(name + '_simultaneous_controls', held.axes[0] > .5 && held.axes[4] > .5 &&
			held.axes[3] < -.2 && held.axes[2] === 1 && held.buttons === mask, JSON.stringify(held));
		await touch('touchCancel');
		await until(debug + '; Module.dxxTouchDebugState.buttons === 0 && Module.dxxTouchDebugState.axes.every(axis => axis === 0)');
		assert(name + '_cancel_resets_engine', true);
	};
	await multiTouch('landscape');
	const bank = await control('bank-left'), slide = await control('slide-down'), secondary = await control('secondary');
	await touch('touchStart', [bank, slide, secondary].map((point, id) => ({...point, id})));
	await until(debug + '; Module.dxxTouchDebugState.axes[2] === -1 && Module.dxxTouchDebugState.axes[5] === -1 && Module.dxxTouchDebugState.buttons === 2');
	await touch('touchEnd');
	await until(debug + '; Module.dxxTouchDebugState.buttons === 0 && Module.dxxTouchDebugState.axes.every(axis => axis === 0)');
	await touch('touchStart', [await control('bank-right')]);
	await until(debug + '; Module.dxxTouchDebugState.axes[5] === 1');
	await ev('window.dispatchEvent(new Event("blur"))');
	await until(debug + '; Module.dxxTouchDebugState.axes.every(axis => axis === 0)');
	await touch('touchEnd');
	assert('slide_down_both_banks_secondary_and_blur', true);

	// Give the single-player pilot weapons to cycle through using the retail game's built-in cheat.
	const cheat = game === 'd1' ? 'gabbagabbaheyscourge' : 'honestbob';
	for (const ch of cheat)
		await sendKey('Key' + ch.toUpperCase(), ch, ch.toUpperCase().charCodeAt(0));
	for (const [index, which] of ['primary', 'secondary'].entries()) {
		const previous = (await ev(debug)).weapons[index];
		const rect = await ev('window.testWeaponBoxes.' + which);
		await tap({x: rect.x + rect.w / 2, y: rect.y + rect.h / 2});
		await until(debug + '; Module.dxxTouchDebugState.weapons[' + index + '] !== ' + previous);
		assert(which + '_box_cycles_weapon', true);
	}

	await tap(await control('menu'));
	await context('menu');
	assert('hidden_in_game_menu', !await ev(visible));
	await delay(300);
	await tap({x: 388, y: 167});
	await context('flight');
	assert('touch_resume_restores_controls', await ev(visible));
	await tap(await control('menu'));
	await context('menu');
	await delay(300);
	await tap({x: 388, y: 178});
	await context('automap');
	assert('hidden_in_automap', !await ev(visible));
	await sendKey('Escape', 'Escape', 27);
	await context('flight');
	assert('automap_exit_restores_controls', await ev(visible));

	for (const [width, height] of [[780, 360], [932, 430]]) {
		await resize(width, height, true);
		await until(visible);
		const size = await ev('document.querySelector(".touch-stick").getBoundingClientRect().width');
		assert('stick_scales_at_' + width, Math.abs(size - 152 * height / 390) <= 1, String(size));
	}
	const checkResize = async (width, height, portrait) => {
		await ev('window.testOriginalEngine ??= Module; window.testOldWeaponBoxes = window.testWeaponBoxes; true');
		await resize(width, height, true);
		const gameHeight = portrait ? width * 3 / 4 : height;
		await until(`Module.canvas.width === ${width} && Math.abs(Module.canvas.height - ${gameHeight}) <= 1 &&
			window.testWeaponBoxes && window.testWeaponBoxes !== window.testOldWeaponBoxes`);
		await until(neutral);
		const actual = await ev(`['viewport', 'canvas'].map(id => {
			const {x, y, width, height} = document.getElementById(id).getBoundingClientRect();
			return [x, y, width, height];
		})`);
		const expected = [0, 0, width, gameHeight];
		assert('resized_game_at_' + width, actual.every(rect =>
			expected.every((value, i) => Math.abs(value - rect[i]) <= 1)), JSON.stringify(actual));
		assert('same_engine_at_' + width, await ev('Module === window.testOriginalEngine') && await ev(visible));
	};

	// The portrait mockup's control bounds are relative to the bottom edge of the game.
	const portraitReference = {
		'bank-left': [12, 14, 122, 54],
		'bank-right': [256, 14, 122, 54],
		menu: [168, 20, 54, 42],
		move: [16, 132, 140, 140],
		look: [234, 132, 140, 140],
		'slide-up': [16, 300, 66, 54],
		'slide-down': [90, 300, 66, 54],
		primary: [224, 290, 80, 80],
		secondary: [310, 298, 64, 64],
	};
	if (game === 'd2')
		portraitReference.burner = [167, 174, 56, 56];
	for (const [width, height] of [[390, 844], [360, 780]]) {
		await touch('touchStart', [await control('primary')]);
		await until(debug + '; Module.dxxTouchDebugState.buttons === 1');
		await checkResize(width, height, true);
		await touch('touchEnd');
		assert('portrait_prompt_removed', await ev('!document.getElementById("rotate-overlay")'));
		const portraitBounds = await controlBounds();
		assert('portrait_burner_only_in_d2', ('burner' in portraitBounds) === (game === 'd2'));
		const scale = width / 390;
		for (const [name, rect] of Object.entries(portraitReference)) {
			const expected = rect.map((value, i) => value * scale + (i === 1 ? width * 3 / 4 : 0));
			assert('portrait_' + width + '_' + name,
				expected.every((value, i) => Math.abs(value - portraitBounds[name]?.[i]) <= 3),
				JSON.stringify(portraitBounds[name]));
		}
		await tap({x: width / 2, y: height - 20});
		await until('getComputedStyle(document.getElementById("touch-controls")).opacity === "1"');
		await screenshot(width, height);
		for (const [index, which] of ['primary', 'secondary'].entries()) {
			const previous = (await ev(debug)).weapons[index];
			const rect = await ev('window.testWeaponBoxes.' + which);
			assert('weapon_rect_in_portrait_game_' + which, rect.y > width / 2 && rect.y + rect.h <= width * 3 / 4 + 1);
			await tap({x: rect.x + rect.w / 2, y: rect.y + rect.h / 2});
			await until(debug + '; Module.dxxTouchDebugState.weapons[' + index + '] !== ' + previous);
			assert('portrait_' + width + '_cycles_' + which, true);
		}
		await multiTouch('portrait_' + width);

		await touch('touchStart', [await control('secondary')]);
		await until(debug + '; Module.dxxTouchDebugState.buttons === 2');
		await checkResize(844, 390, false);
		await touch('touchEnd');
		const landscapeBounds = await controlBounds();
		assert('rotation_restores_landscape_after_' + width, Object.entries(reference).every(([name, expected]) =>
			expected.every((value, i) => Math.abs(value - landscapeBounds[name]?.[i]) <= 1)));
	}
	await checkResize(390, 844, true);
	await checkResize(390, 932, true);
	assert('portrait_spare_height_offsets_controls',
		Math.abs((await controlBounds()).move[1] - (292.5 + 132 + 44)) <= 1);
	await checkResize(430, 640, true);
	const shortBounds = await controlBounds();
	assert('portrait_controls_fit_short_screen', Object.values(shortBounds).every(([x, y, w, h]) =>
		x >= 0 && x + w <= 430 && y >= 322.5 && y + h <= 640));
	await resize(1280, 800, false);
	await until('!document.body.classList.contains("phone") && !document.body.classList.contains("portrait-play")');
	assert('hidden_on_desktop', !await ev(visible));
	assert('afterburner_bit_sent_only_in_d2',
		await ev('window.testButtonMasks.some(mask => (mask & 4) !== 0)') === (game === 'd2'));
}

main(true, {name: 'touch controls', shell, run}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
