/*
 * Descent bitmap fonts for the launch screen buttons.  Fonts are read at
 * runtime from the shareware HOG (nothing copyrighted is checked in): a "DHF"
 * HOG directory holding "PSFN" fonts with an embedded 6-bit RGB palette (see
 * common/2d/font.cpp gr_internal_init_font).  Any failure leaves the CSS
 * metallic-silver fallback in place.
 */
(function (root) {
	'use strict';

	function parseHog(buf) {
		const u8 = new Uint8Array(buf);
		const dv = new DataView(buf);
		if (u8.length < 3 || u8[0] !== 0x44 || u8[1] !== 0x48 || u8[2] !== 0x46)
			throw new Error('not a DHF hog');
		const files = {};
		for (let off = 3; off + 17 <= u8.length;) {
			let name = '';
			for (let i = 0; i < 13 && u8[off + i]; i++)
				name += String.fromCharCode(u8[off + i]);
			const size = dv.getUint32(off + 13, true);
			files[name.toLowerCase()] = buf.slice(off + 17, off + 17 + size);
			off += 17 + size;
		}
		return files;
	}
	function parseFont(buf) {
		const u8 = new Uint8Array(buf);
		const dv = new DataView(buf);
		if (u8.length < 36 || String.fromCharCode(u8[0], u8[1], u8[2], u8[3]) !== 'PSFN')
			throw new Error('not a PSFN font');
		const datasize = dv.getUint32(4, true);
		const h = dv.getUint16(8 + 2, true);
		const flags = dv.getInt16(8 + 4, true);
		const minc = u8[8 + 8], maxc = u8[8 + 9];
		const dataOff = 8 + dv.getUint32(8 + 12, true);
		const widthsOff = 8 + dv.getUint32(8 + 20, true);
		const n = maxc - minc + 1;
		const glyphs = [];
		let p = dataOff;
		for (let i = 0; i < n; i++) {
			const w = (flags & 2) ? dv.getUint16(widthsOff + 2 * i, true) : dv.getUint16(8 + 0, true);
			glyphs.push({w: w, off: p});
			p += (flags & 1) ? h * w : h * ((w + 7) >> 3);
		}
		const palette = (flags & 1) ? new Uint8Array(buf, 8 + datasize, 768) : null;
		return {u8: u8, h: h, flags: flags, minc: minc, maxc: maxc, glyphs: glyphs, palette: palette};
	}
	function renderFont(font, text, scale) {
		const glyphFor = function (ch) {
			let c = ch.charCodeAt(0);
			if (c < font.minc || c > font.maxc)
				c = ch.toUpperCase().charCodeAt(0);
			return (c < font.minc || c > font.maxc) ? null : font.glyphs[c - font.minc];
		};
		const spaceW = Math.max(4, Math.floor(font.h / 2));
		let width = 0;
		for (const ch of text) {
			const g = glyphFor(ch);
			width += g && ch !== ' ' ? g.w + 1 : spaceW;
		}
		const cv = document.createElement('canvas');
		cv.width = Math.max(1, width);
		cv.height = font.h;
		const ctx = cv.getContext('2d');
		const img = ctx.createImageData(cv.width, cv.height);
		let x = 0;
		for (const ch of text) {
			const g = glyphFor(ch);
			if (!g || ch === ' ') {
				x += spaceW;
				continue;
			}
			const bw = (g.w + 7) >> 3;
			for (let y = 0; y < font.h; y++)
				for (let i = 0; i < g.w; i++) {
					let rgb = null;
					if (font.flags & 1) {
						const idx = font.u8[g.off + y * g.w + i];
						if (idx !== 255)
							rgb = [font.palette[idx * 3], font.palette[idx * 3 + 1], font.palette[idx * 3 + 2]].map(function (v) { return Math.min(255, v * 4 + (v >> 4)); });
					} else if (font.u8[g.off + y * bw + (i >> 3)] & (0x80 >> (i & 7)))
						rgb = [220, 220, 230];
					if (rgb) {
						const o = ((y * cv.width) + x + i) * 4;
						img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2]; img.data[o + 3] = 255;
					}
				}
			x += g.w + 1;
		}
		ctx.putImageData(img, 0, 0);
		cv.style.width = (cv.width * scale) + 'px';
		cv.style.height = (cv.height * scale) + 'px';
		return cv;
	}

	const api = {parseHog: parseHog, parseFont: parseFont, renderFont: renderFont};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxFont = api;
}(typeof window !== 'undefined' ? window : globalThis));
