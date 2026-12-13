#!/usr/bin/env node
import fs from 'node:fs';
import { main } from './verify_wasm_headless.mjs';

const setup = `
(() => {
	let module;
	const layouts = window.statusBarLayouts = [];
	Object.defineProperty(window, 'Module', {
		configurable: true,
		get: () => module,
		set(value) {
			if (!module && value) {
				value.dxxWebSettings = {cockpit: 2, statusBarCompact: true};
				value.dxxOnStatusBarLayout = layout => layouts.push(layout);
			}
			module = value;
		},
	});
	const observer = new MutationObserver(() => {
		if (!document.head) return;
		const meta = document.createElement('meta');
		meta.name = 'viewport';
		meta.content = 'width=device-width, initial-scale=1';
		document.head.appendChild(meta);
		observer.disconnect();
	});
	observer.observe(document, {childList: true, subtree: true});
})();
`;

async function run({cdp, ev, sendKey, assert, game}) {
	const getState = () => ev(`(() => {
		Module._dxx_web_report_game_layout();
		const {left, top, width, height} = Module.canvas.getBoundingClientRect();
		return {box: {left, top, width, height}, view: Module.dxxGameLayout,
			rects: statusBarLayouts.at(-1), callbacks: statusBarLayouts.length, dpr: devicePixelRatio};
	})()`);
	const capture = async () => (await cdp.send('Page.captureScreenshot', {format: 'png', fromSurface: true})).data;
	const checkLayout = (state, width, height) => {
		const {box, view, rects} = state;
		assert('phone_css_size', Math.abs(box.width - width) <= 1 && Math.abs(box.height - height) <= 1 && state.dpr === 2, JSON.stringify(state));
		assert('full_3d_view', view.cockpit_mode === 2 && view.viewport_x === 0 && view.viewport_y === 0 &&
			view.viewport_width === view.screen_width && view.viewport_height === view.screen_height, JSON.stringify(view));
		assert('weapon_boxes', rects?.primary?.x < rects?.secondary?.x &&
			Object.values(rects).every(r => r.w > 0 && r.h > 0 && r.x >= box.left && r.y >= box.top &&
				r.x + r.w <= box.left + box.width && r.y + r.h <= box.top + box.height), JSON.stringify(rects));
	};

	// Let the level spawn flash finish before sampling the artwork edges.
	await new Promise(resolve => setTimeout(resolve, 2000));
	const compact = await getState();
	checkLayout(compact, 844, 390);
	const compactShot = await capture();
	fs.writeFileSync(`scratch/m03-compact-statusbar-${game}.png`, Buffer.from(compactShot, 'base64'));

	await sendKey('F3', 'F3', 114);
	const full = await getState();
	assert('cleared_on_full_screen', full.view.cockpit_mode === 3 && full.rects === null && full.callbacks === compact.callbacks + 1, JSON.stringify(full));
	const pixels = await ev(`(async () => {
		const {left, top, width, height} = ${JSON.stringify(compact.box)};
		const primary = ${JSON.stringify(compact.rects.primary)};
		const image = new Image();
		image.src = 'data:image/png;base64,' + ${JSON.stringify(compactShot)};
		await image.decode();
		const canvas = document.createElement('canvas');
		canvas.width = image.width;
		canvas.height = image.height;
		const ctx = canvas.getContext('2d');
		ctx.drawImage(image, 0, 0);
		const a = ctx.getImageData(Math.round(left * 2), Math.round(top * 2),
			Math.round(width * 2), Math.round(height * 2));
		const visible = (x, y) => {
			const i = 4 * (y * a.width + x);
			return a.data[i] + a.data[i + 1] + a.data[i + 2] > 20;
		};
		// Locate the two vertical frame edges in the captured pixels. The
		// primary box occupies columns 34 through 89 in the source bitmap.
		const findEdge = expected => {
			let edge = {x: null, strength: 0};
			for (let x = Math.round(expected * 2) - 12; x <= Math.round(expected * 2) + 12; x++) {
				let strength = 0;
				for (let y = a.height - 80; y < a.height - 4; y++) {
					const i = 4 * (y * a.width + x);
					for (let c = 0; c < 3; c++)
						strength += Math.abs(a.data[i + c] - a.data[i + c - 4]);
				}
				if (strength > edge.strength)
					edge = {x: x / 2, strength};
			}
			return edge;
		};
		const scale = primary.w / 56;
		const artLeft = primary.x - left - 34 * scale;
		return {left: findEdge(artLeft), right: findEdge(artLeft + 320 * scale),
			topVisible: [0.10, 0.26, 0.46, 0.63, 0.83].filter(x =>
				visible(Math.floor(x * a.width), 10)).length,
			lowerVisible: [0.10, 0.15, 0.85, 0.90].filter(x =>
				visible(Math.floor(x * a.width), a.height - 22)).length};
	})()`);
	const {left, right} = pixels;
	assert('bar_center_and_width', left.strength >= 1200 && right.strength >= 1200 &&
		Math.abs((left.x + right.x) / 2 - compact.box.width / 2) <= 2 &&
		right.x - left.x <= compact.box.width * 0.6 &&
		right.x - left.x > compact.rects.secondary.x - compact.rects.primary.x, JSON.stringify(pixels));
	assert('scene_pixels_at_top_and_alongside_bar', pixels.topVisible >= 3 && pixels.lowerVisible >= 2, JSON.stringify(pixels));

	const points = [{x: 50, y: 270, id: 1}, {x: 794, y: 270, id: 2}];
	await cdp.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: points});
	await cdp.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []});
	await sendKey('F3', 'F3', 114);
	await sendKey('F3', 'F3', 114);
	const restored = await getState();
	checkLayout(restored, 844, 390);
	await cdp.send('Emulation.setDeviceMetricsOverride', {
		width: 932, height: 430, deviceScaleFactor: 2, mobile: true,
		screenOrientation: {type: 'landscapePrimary', angle: 90},
	});
	await new Promise(resolve => setTimeout(resolve, 750));
	const resized = await getState();
	checkLayout(resized, 932, 430);
	assert('callback_on_resize', resized.callbacks > restored.callbacks &&
		resized.rects.primary.y > restored.rects.primary.y, JSON.stringify(resized));

	await ev('Module.canvas.style.transform = "scale(0.75)"');
	await new Promise(resolve => setTimeout(resolve, 250));
	const scaled = await getState();
	const originalRect = resized.rects.primary;
	const scaledRect = scaled.rects.primary;
	assert('css_scale_and_offset', scaled.callbacks > resized.callbacks &&
		scaled.view.screen_width === resized.view.screen_width &&
		scaledRect.x === scaled.box.left + (originalRect.x - resized.box.left) * 0.75 &&
		scaledRect.y === scaled.box.top + (originalRect.y - resized.box.top) * 0.75 &&
		scaledRect.w === originalRect.w * 0.75 && scaledRect.h === originalRect.h * 0.75,
		JSON.stringify(scaled));

	await sendKey('Tab', 'Tab', 9);
	const automap = await getState();
	assert('cleared_on_automap', automap.view.automap && automap.rects === null, JSON.stringify(automap));
	await sendKey('Tab', 'Tab', 9);
	const resumed = await getState();
	assert('restored_after_automap', !resumed.view.automap &&
		resumed.rects?.primary?.x === scaledRect.x, JSON.stringify(resumed));
}

main(true, {name: 'compact status bar', setup, run}).catch(error => {
	console.error(error);
	process.exitCode = 1;
});
