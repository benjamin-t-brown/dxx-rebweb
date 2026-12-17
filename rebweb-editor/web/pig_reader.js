'use strict';
// Decodes Descent bitmaps from the player's own game data (never bundled): the HOG holds the 256-colour palettes,
// the PIG holds the bitmaps, and the game tables (HAM for Descent 2, the head of descent.pig for Descent 1) say
// which bitmap each wall texture and powerup video clip uses.
(function (root) {
	const RLE = 8, RLE_BIG = 0x20, TRANSPARENT = 255;
	const D1_TABLES = 4; // descent.pig: a data offset, then the tables at their maximum sizes
	const D1_VCLIP_BASE = 22912;
	const D1_XLAT_BYTES = 3600;
	const VCLIP = 82, POWERUP = 16;
	const TEXTURE_SIZE = 64;

	function view(bytes) {
		return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}

	function text(bytes, start, end) {
		let s = '';
		for (let i = start; i < end && bytes[i]; i++)
			s += String.fromCharCode(bytes[i]);
		return s;
	}

	// The 256 palette entries (6-bit components) of a named .256 file inside a HOG.
	function findPalette(hog, wanted) {
		const v = view(hog);
		for (let pos = 3; pos + 17 <= hog.length;) {
			const length = v.getInt32(pos + 13, true);
			if (text(hog, pos, pos + 13).toLowerCase() === wanted.toLowerCase())
				return hog.subarray(pos + 17, pos + 17 + 768);
			pos += 17 + length;
		}
		return null;
	}

	// Texture and powerup-clip tables.  `source` is the HAM (Descent 2) or descent.pig (Descent 1).  Both hold
	// bitmap numbers, 1-based into the PIG.  Returns {textures, powerups} or null when the layout is not recognised.
	function readTables(game, source) {
		const v = view(source);
		let base, count, textures = [];
		if (game === 'd2') {
			if (text(source, 0, 4) !== 'HAM!')
				return null;
			let p = 8;
			const n = v.getInt32(p, true);
			if (n < 0 || n > 3000 || p + 4 + n * 22 > source.length)
				return null;
			for (let i = 0; i < n; i++)
				textures.push(v.getUint16(p + 4 + i * 2, true));
			p += 4 + n * 22;
			p += 4 + v.getInt32(p, true) * 2;
			count = v.getInt32(p, true);
			base = p + 4;
		} else {
			const n = v.getInt32(D1_TABLES, true);
			if (n < 0 || n > 800)
				return null;
			for (let i = 0; i < n; i++)
				textures.push(v.getUint16(D1_TABLES + 4 + i * 2, true));
			base = D1_VCLIP_BASE;
			count = 70;
		}
		const end = game === 'd2' ? source.length : v.getInt32(0, true) - D1_XLAT_BYTES;
		const result = {textures, powerups: []};
		if (!(count > 0 && count < 200) || base + count * VCLIP > end)
			return result;
		// The powerup table follows the robot and weapon tables, whose sizes vary; find it by its shape.
		for (let q = base + count * VCLIP; q + 4 <= end; q++) {
			const n = v.getInt32(q, true);
			if (n < 20 || n > 60 || q + 4 + n * POWERUP > end)
				continue;
			let good = 0;
			for (let i = 0; i < n; i++) {
				const o = q + 4 + i * POWERUP, clip = v.getInt32(o, true), size = v.getInt32(o + 8, true);
				if (clip >= -1 && clip < count && size >= 0 && size < 0x200000)
					good++;
			}
			const first = q + 4, size0 = v.getInt32(first + 8, true);
			if (good >= n - 2 && size0 >= 0x8000 && size0 < 0x100000 && v.getInt32(first, true) > 0) {
				for (let i = 0; i < n; i++) {
					const clip = v.getInt32(q + 4 + i * POWERUP, true);
					result.powerups.push(clip > 0 ? v.getUint16(base + clip * VCLIP + 18, true) : 0);
				}
				break;
			}
		}
		return result;
	}

	function readBitmaps(game, pig) {
		const v = view(pig);
		const d2 = game === 'd2';
		let first, count, size, data;
		if (d2) {
			if (text(pig, 0, 4) !== 'PPIG')
				return null;
			count = v.getInt32(8, true);
			first = 12;
			size = 18;
			data = first + count * size;
		} else {
			const start = v.getInt32(0, true);
			if (start < 8 || start > pig.length - 8)
				return null;
			count = v.getInt32(start, true);
			first = start + 8;
			size = 17;
			data = first + count * size + v.getInt32(start + 4, true) * 20;
		}
		if (!(count > 0 && count < 5000) || first + count * size > pig.length)
			return null;
		return {v, d2, count, first, size, data};
	}

	// One bitmap (1-based index) as palette indices; 255 is transparent.
	function decode(pig, bitmaps, index) {
		const {v, d2, first, size, data} = bitmaps;
		const o = first + (index - 1) * size;
		const dflags = pig[o + 8];
		let width = pig[o + 9], height = pig[o + 10], flags, offset;
		if (d2) {
			width |= (pig[o + 11] & 15) << 8;
			height |= (pig[o + 11] >> 4) << 8;
			flags = pig[o + 12];
			offset = v.getInt32(o + 14, true);
		} else {
			if (dflags & 0x80)
				width += 256;
			flags = pig[o + 11];
			offset = v.getInt32(o + 13, true);
		}
		let src = data + offset;
		if (!width || !height || src < 0 || width > 512 || height > 512)
			return null;
		const pixels = new Uint8Array(width * height).fill(TRANSPARENT);
		if (flags & RLE) {
			const wide = flags & RLE_BIG ? 2 : 1;
			const lines = src + 4;
			src = lines + height * wide;
			for (let y = 0; y < height; y++) {
				const length = wide === 2 ? v.getUint16(lines + y * 2, true) : pig[lines + y];
				const rowEnd = Math.min(src + length, pig.length);
				let x = 0;
				while (src < rowEnd && x < width) {
					const b = pig[src++];
					if ((b & 0xE0) !== 0xE0) {
						pixels[y * width + x++] = b;
					} else {
						const run = b & 0x1F;
						if (!run)
							break;
						const color = pig[src++];
						for (let i = 0; i < run && x < width; i++)
							pixels[y * width + x++] = color;
					}
				}
				src = rowEnd;
			}
		} else if (src + width * height <= pig.length) {
			pixels.set(pig.subarray(src, src + width * height));
		} else {
			return null;
		}
		return {width, height, pixels};
	}

	function toRGBA(image, palette, width = image.width, height = image.height) {
		const rgba = new Uint8ClampedArray(width * height * 4);
		for (let y = 0; y < height; y++) {
			const sy = Math.min(image.height - 1, Math.floor(y * image.height / height));
			for (let x = 0; x < width; x++) {
				const color = image.pixels[sy * image.width + Math.min(image.width - 1, Math.floor(x * image.width / width))];
				if (color === TRANSPARENT)
					continue;
				const o = (y * width + x) * 4;
				for (let c = 0; c < 3; c++)
					rgba[o + c] = Math.min(255, palette[color * 3 + c] * 4);
				rgba[o + 3] = 255;
			}
		}
		return {width, height, rgba};
	}

	// {powerup id: {width, height, rgba}} for every powerup with a clip.
	function powerupIcons(game, {hog, pig, ham}) {
		const result = {};
		try {
			const palette = findPalette(hog, game === 'd2' ? 'groupa.256' : 'palette.256');
			const tables = readTables(game, game === 'd2' ? ham : pig);
			const bitmaps = readBitmaps(game, pig);
			if (!palette || !tables || !bitmaps)
				return result;
			tables.powerups.forEach((frame, id) => {
				if (frame < 1 || frame > bitmaps.count)
					return;
				const image = decode(pig, bitmaps, frame);
				if (image)
					result[id] = toRGBA(image, palette);
			});
		} catch (error) {
			return {};
		}
		return result;
	}

	// The PIG bitmap header stores an 8-byte base name and a frame number; HAM/D1 wall-texture slots map onto
	// those bitmaps.  These give the texture browser readable labels (rock021, door01 #3, ...).
	function bitmapName(pig, bitmaps, index) {
		if (index < 1 || index > bitmaps.count)
			return {name: '', frame: 0};
		const o = bitmaps.first + (index - 1) * bitmaps.size;
		return {name: text(pig, o, o + 8), frame: pig[o + 8] & 63};
	}

	// tmap_info flag byte for each wall-texture slot (lava/water/force-field/goal bits).
	function textureFlags(game, source, count) {
		const flags = new Uint8Array(count);
		const v = view(source);
		const base = game === 'd2' ? 12 + v.getInt32(8, true) * 2 : 8 + 800 * 2;
		const stride = game === 'd2' ? 20 : 26;
		const offset = game === 'd2' ? 0 : 13;
		if (base < 0)
			return flags;
		for (let i = 0; i < count; i++) {
			const p = base + i * stride + offset;
			if (p < source.length)
				flags[i] = source[p];
		}
		return flags;
	}

	// Engine lighting value (16.16 fixed, converted to a float multiplier) for each wall-texture slot.
	function textureLighting(game, source, count) {
		const lighting = new Float32Array(count);
		const v = view(source);
		const base = game === 'd2' ? 12 + v.getInt32(8, true) * 2 : 8 + 800 * 2;
		const stride = game === 'd2' ? 20 : 26;
		const offset = game === 'd2' ? 4 : 14;
		if (base < 0)
			return lighting;
		for (let i = 0; i < count; i++) {
			const p = base + i * stride + offset;
			if (p + 4 <= source.length)
				lighting[i] = Math.max(0, v.getInt32(p, true) / 65536);
		}
		return lighting;
	}

	// Which wall-texture slots are replaced by an animated effect clip (lights, monitors, lava, frames).
	function animatedTextures(game, source, count) {
		const animated = new Uint8Array(count);
		const v = view(source);
		let effectsBase, effectsCount;
		if (game === 'd2') {
			let p = 8;
			const n = v.getInt32(p, true);
			if (n < 0 || n > 3000 || p + 4 + n * 22 > source.length)
				return animated;
			p += 4 + n * 22;
			const sounds = v.getInt32(p, true);
			if (sounds < 0 || sounds > 4000)
				return animated;
			p += 4 + sounds * 2;
			const clips = v.getInt32(p, true);
			if (clips < 0 || clips > 500 || p + 4 + clips * 82 > source.length)
				return animated;
			p += 4 + clips * 82;
			effectsCount = v.getInt32(p, true);
			effectsBase = p + 4;
			if (effectsCount < 0 || effectsCount > 200)
				return animated;
		} else {
			// descent.pig compiled tables: fixed-size arrays, vclips at D1_VCLIP_BASE, then effects.
			const countOffset = D1_VCLIP_BASE + 70 * VCLIP;
			effectsCount = v.getInt32(countOffset, true);
			effectsBase = countOffset + 4;
			if (effectsCount < 0 || effectsCount > 200)
				return animated;
		}
		if (effectsBase + effectsCount * 130 > source.length)
			return animated;
		for (let i = 0; i < effectsCount; i++) {
			const texture = v.getUint16(effectsBase + i * 130 + 90, true);
			if (texture !== 0xffff && texture < count)
				animated[texture] = 1;
		}
		return animated;
	}

	// 64x64 RGBA for every wall texture, in texture-number order.  `rgba` stores the layers back to back, while
	// names/frames/flags/transparent/animated describe each slot for the editor's texture browser.  Textures that
	// cannot be decoded stay transparent.  `paletteName` picks the level's palette and, for Descent 2, the
	// matching PIG (the PIGs share one bitmap numbering).
	function wallTextures(game, {hog, pig, ham}, paletteName = '') {
		try {
			const palette = findPalette(hog, game === 'd2' ? paletteName || 'groupa.256' : 'palette.256') ||
				findPalette(hog, game === 'd2' ? 'groupa.256' : 'palette.256');
			const source = game === 'd2' ? ham : pig;
			const tables = readTables(game, source);
			const bitmaps = readBitmaps(game, pig);
			if (!palette || !tables || !bitmaps || !tables.textures.length)
				return null;
			const count = tables.textures.length;
			const layer = TEXTURE_SIZE * TEXTURE_SIZE * 4;
			const rgba = new Uint8ClampedArray(count * layer);
			const names = new Array(count).fill('');
			const frames = new Uint8Array(count);
			const transparent = new Uint8Array(count);
			const flags = textureFlags(game, source, count);
			const lighting = textureLighting(game, source, count);
			const animated = animatedTextures(game, source, count);
			tables.textures.forEach((frame, index) => {
				if (frame < 1 || frame > bitmaps.count)
					return;
				const info = bitmapName(pig, bitmaps, frame);
				names[index] = info.name;
				frames[index] = info.frame;
				const image = decode(pig, bitmaps, frame);
				if (!image)
					return;
				const converted = toRGBA(image, palette, TEXTURE_SIZE, TEXTURE_SIZE).rgba;
				rgba.set(converted, index * layer);
				for (let p = 3; p < converted.length; p += 4) {
					if (converted[p] === 0) {
						transparent[index] = 1;
						break;
					}
				}
			});
			return {count, size: TEXTURE_SIZE, rgba, names, frames, flags, lighting, transparent, animated};
		} catch (error) {
			return null;
		}
	}

	// Powerup sprites as 64x64 layers indexed by powerup id, each scaled to fit with its aspect ratio kept:
	// {count, size, rgba, present} where `present` lists the ids that have a sprite.
	function powerupSprites(game, files, size = TEXTURE_SIZE) {
		const icons = powerupIcons(game, files);
		const count = 48;
		const rgba = new Uint8ClampedArray(count * size * size * 4);
		const present = [];
		for (const [id, {width, height, rgba: source}] of Object.entries(icons)) {
			if (id >= count)
				continue;
			const fit = Math.min(size / width, size / height);
			const w = Math.max(1, Math.round(width * fit)), h = Math.max(1, Math.round(height * fit));
			const left = Math.floor((size - w) / 2), top = Math.floor((size - h) / 2);
			for (let y = 0; y < h; y++)
				for (let x = 0; x < w; x++) {
					const from = (Math.min(height - 1, Math.floor(y / fit)) * width + Math.min(width - 1, Math.floor(x / fit))) * 4;
					rgba.set(source.subarray(from, from + 4), (Number(id) * size * size + (top + y) * size + left + x) * 4);
				}
			present.push(Number(id));
		}
		return {count, size, rgba, present};
	}

	const GAME_FILES = {
		d1: {hog: ['descent.hog'], pig: ['descent.pig']},
		d2: {hog: ['descent2.hog', 'd2demo.hog'], ham: ['descent2.ham', 'd2demo.ham'],
			pig: group => [group + '.pig', 'd2demo.pig']},
	};

	async function fetchFirst(urls, fetchFn) {
		for (const url of urls) {
			try {
				const response = await fetchFn(url);
				if (response.ok)
					return new Uint8Array(await response.arrayBuffer());
			} catch (error) {
				// try the next source
			}
		}
		return null;
	}

	// Fetches a game's files from the local server: retail first, then shareware.  `group` is the Descent 2 PIG
	// stem ('groupa', 'water', ...).  Returns null when the files are not available.
	const loads = new Map();

	function loadGameFiles(game, group = 'groupa', fetchFn = fetch) {
		const key = game + ':' + group;
		if (fetchFn !== root.fetch)
			return fetchGameFiles(game, group, fetchFn);
		if (!loads.has(key))
			loads.set(key, fetchGameFiles(game, group, fetchFn));
		return loads.get(key);
	}

	async function fetchGameFiles(game, group, fetchFn) {
		const spec = GAME_FILES[game];
		const out = {};
		for (const key of Object.keys(spec)) {
			const names = typeof spec[key] === 'function' ? spec[key](group) : spec[key];
			const urls = names.flatMap(name => ['/retail/', '/shareware/'].map(prefix => prefix + game + '/' + name));
			const bytes = await fetchFirst(urls, fetchFn);
			if (!bytes)
				return null;
			out[key] = bytes;
		}
		return out;
	}

	const api = {findPalette, readTables, readBitmaps, decode, toRGBA, powerupIcons, powerupSprites, wallTextures, loadGameFiles,
		textureLighting};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.RebwebPig = api;
}(typeof window !== 'undefined' ? window : globalThis));
