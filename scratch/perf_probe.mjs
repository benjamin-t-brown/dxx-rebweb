#!/usr/bin/env node
/**
 * Verify WebGL vertex streaming in a level using the silent headless phone
 * harness. SwiftShader is used for call counts, not performance timing.
 *
 * Usage: node scratch/perf_probe.mjs [d1|d2]
 */
import { main } from './verify_wasm_headless.mjs';

const SETUP = `(() => {
	const counts = {};
	const P = WebGLRenderingContext.prototype;
	let tracking = false;
	let arrayBuffer, currentBuffers = new Set(), previousBuffers = new Set();
	let reusedBuffers = 0, nonzeroPositionOffsets = 0;
	counts.arrayBufferData = counts.arrayBufferSubData = 0;
	for (const name of ['drawArrays', 'drawElements', 'bufferData', 'bufferSubData', 'texImage2D', 'texSubImage2D',
		'bindTexture', 'useProgram', 'uniform1i', 'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f', 'uniform4fv',
		'uniformMatrix4fv', 'vertexAttribPointer', 'enableVertexAttribArray', 'bindBuffer', 'enable', 'disable',
		'blendFunc', 'depthMask', 'getError', 'readPixels']) {
		const orig = P[name];
		if (!orig) continue;
		counts[name] = 0;
		P[name] = function (...a) {
			if (!tracking) return orig.apply(this, a);
			counts[name]++;
			if (a[0] === this.ARRAY_BUFFER) {
				if (name === 'bindBuffer') arrayBuffer = a[1];
				if (name === 'bufferSubData') counts.arrayBufferSubData++;
				if (name === 'bufferData') {
					counts.arrayBufferData++;
					if (!arrayBuffer || currentBuffers.has(arrayBuffer) || previousBuffers.has(arrayBuffer))
						reusedBuffers++;
					currentBuffers.add(arrayBuffer);
				}
			}
			if (name === 'vertexAttribPointer' && a[0] === 0 && a[5] !== 0) nonzeroPositionOffsets++;
			return orig.apply(this, a);
		};
	}
	window.__measureWebGL = (duration) => new Promise(resolve => {
		const frameHook = Module.dxxFrameHook;
		const deadline = performance.now() + duration;
		const totals = {};
		let frames = 0, uploadMismatches = 0;
		Module.dxxFrameHook = () => {
			frameHook?.();
			if (tracking) {
				if (Math.abs(counts.arrayBufferData - counts.drawArrays) > Math.max(1, counts.drawArrays * 0.05))
					uploadMismatches++;
				if (counts.drawArrays) frames++;
				for (const key of Object.keys(counts)) totals[key] = (totals[key] || 0) + counts[key];
				totals.reusedBuffers = (totals.reusedBuffers || 0) + reusedBuffers;
				totals.nonzeroPositionOffsets = (totals.nonzeroPositionOffsets || 0) + nonzeroPositionOffsets;
			}
			for (const key of Object.keys(counts)) counts[key] = 0;
			reusedBuffers = nonzeroPositionOffsets = 0;
			previousBuffers = currentBuffers;
			currentBuffers = new Set();
			tracking = true;
			if (performance.now() >= deadline) {
				tracking = false;
				Module.dxxFrameHook = frameHook;
				resolve({ frames, totals, uploadMismatches });
			}
		};
	});
})();`;

async function sampleCanvas(cdp, ev) {
	// Sample the presented frame because WebGL can clear its back buffer after presentation.
	const clip = await ev(`(() => {
		for (const id of ['capture-hint', 'dev-toggle']) document.getElementById(id).style.visibility = 'hidden';
		const {x, y, width, height} = Module.canvas.getBoundingClientRect();
		return {x: x + width / 10, y: y + height / 10, width: width * 0.8, height: height * 0.8, scale: 1};
	})()`);
	const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true, clip });
	return ev(`(async () => {
		const image = new Image();
		image.src = 'data:image/png;base64,' + ${JSON.stringify(data)};
		await image.decode();
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 16;
		const ctx = canvas.getContext('2d');
		ctx.drawImage(image, 0, 0, 16, 16);
		const {data: pixels} = ctx.getImageData(0, 0, 16, 16);
		let visible = 0;
		for (let i = 0; i < pixels.length; i += 4) {
			if (pixels[i] + pixels[i + 1] + pixels[i + 2] > 20) visible++;
		}
		return visible;
	})()`);
}

await main(true, {
	name: 'perf probe',
	setup: SETUP,
	run: async ({ cdp, ev, game, assert }) => {
		assert('in_level', await ev('Module.dxxTouchContext === "flight"'));
		const { frames, totals, uploadMismatches } = await ev('window.__measureWebGL(5000)');
		assert('rendered_level_frames', frames >= 2, String(frames));
		const perFrame = Object.fromEntries(Object.entries(totals).map(([name, count]) => [name, +(count / frames).toFixed(1)]));
		console.log(`[${game}] ${frames} rendered frames. WebGL calls per frame:`, JSON.stringify(perFrame));
		assert('no_array_buffer_sub_data', totals.arrayBufferSubData === 0, String(totals.arrayBufferSubData));
		assert('array_buffer_upload_per_draw', uploadMismatches === 0, `${uploadMismatches} mismatched frames`);
		assert('no_buffer_reuse_within_two_frames', totals.reusedBuffers === 0, String(totals.reusedBuffers));
		assert('zero_position_offset', totals.nonzeroPositionOffsets === 0, String(totals.nonzeroPositionOffsets));
		const visible = await sampleCanvas(cdp, ev);
		assert('non_black_frame', visible >= 8, `${visible} of 256 sampled pixels above black`);
	},
});
