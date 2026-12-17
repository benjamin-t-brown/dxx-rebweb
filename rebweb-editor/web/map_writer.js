/* Descent compiled level and mission writer. Returns Uint8Array files. */
(function (root) {
	'use strict';

	const model = typeof module !== 'undefined' && module.exports
		? require('./map_model.js') : root.RebwebMapModel;
	const {isStart, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE} = model;
	const FIX = 65536;
	const HOG_LIMIT = 64 * 1024 * 1024;
	const IDENTITY = {rvec: {x: 1, y: 0, z: 0}, uvec: {x: 0, y: 1, z: 0}, fvec: {x: 0, y: 0, z: 1}};
	// Retail VCLIP indices. Imported records and custom data can supply their
	// own render payload or vclip.
	const POWERUP_CLIPS = {
		0: 36, 1: 18, 2: 19, 3: 20, 4: 24, 5: 26, 6: 25, 10: 34, 11: 35, 12: 51,
		13: 37, 14: 38, 15: 39, 16: 40, 17: 41, 18: 42, 19: 43, 20: 44, 21: 45,
		22: 46, 23: 47, 25: 49, 28: 69, 29: 70, 30: 71, 31: 72, 32: 77, 33: 73,
		34: 74, 35: 75, 36: 76, 37: 83, 38: 78, 39: 89, 40: 79, 41: 90, 42: 91,
		43: 81, 44: 102, 45: 82, 46: 100, 47: 101,
	};

	function integer(value, min, max, field) {
		if (!Number.isInteger(value) || value < min || value > max)
			throw new RangeError(field + ' is out of range: ' + value);
		return value;
	}

	function encodedText(value, maxLength) {
		// Descent names are single-byte strings. Replace characters outside
		// that range and line/comment delimiters before writing a name.
		return String(value).replace(/[\x00-\x1f\x7f;]|[^\x00-\xff]/g, ' ').trim().slice(0, maxLength);
	}

	class ByteWriter {
		constructor() {
			this.bytes = new Uint8Array(256);
			this.view = new DataView(this.bytes.buffer);
			this.length = 0;
		}

		reserve(count) {
			const start = this.length;
			this.length += count;
			if (this.length > this.bytes.length) {
				const grown = new Uint8Array(Math.max(this.length, this.bytes.length * 2));
				grown.set(this.bytes);
				this.bytes = grown;
				this.view = new DataView(grown.buffer);
			}
			return start;
		}

		u8(n) {
			const offset = this.reserve(1);
			this.view.setUint8(offset, integer(n, 0, 255, 'uint8'));
		}
		u16(n) {
			const offset = this.reserve(2);
			this.view.setUint16(offset, integer(n, 0, 65535, 'uint16'), true);
		}
		i16(n) {
			const offset = this.reserve(2);
			this.view.setInt16(offset, integer(n, -32768, 32767, 'int16'), true);
		}
		i32(n) {
			const offset = this.reserve(4);
			this.view.setInt32(offset, integer(n, -2147483648, 2147483647, 'int32'), true);
		}
		u32(n) {
			const offset = this.reserve(4);
			this.view.setUint32(offset, integer(n, 0, 0xffffffff, 'uint32'), true);
		}

		pad(n) { this.reserve(n); }
		raw(bytes) {
			const offset = this.reserve(bytes.length);
			this.bytes.set(bytes, offset);
		}
		text(value) { this.raw(Array.from(value, character => character.charCodeAt(0))); }
		fixed(value) { this.i32(Math.round(value * FIX)); }
		vector(value) { this.fixed(value.x); this.fixed(value.y); this.fixed(value.z); }
		patch(offset, value) { this.view.setInt32(offset, value, true); }
		finish() { return this.bytes.slice(0, this.length); }
	}

	function writeGeometry(w, mine) {
		w.u8(0);
		w.u16(mine.vertices.length);
		w.u16(mine.segments.length);
		for (const vertex of mine.vertices)
			w.vector(vertex);
		for (const segment of mine.segments) {
			const {children, verts, sides, special, matcen, staticLight} = segment;
			if (children.length !== 6 || sides.length !== 6 || verts.length !== 8)
				throw new Error('Each segment needs six sides and eight vertices');
			const value = segment.value ?? -1;
			const hasSpecial = mine.game === 'd1' && (special !== 0 || matcen !== 0xff || (value !== -1 && value !== 0xff));
			let mask = hasSpecial ? 0x40 : 0;
			children.forEach((child, i) => {
				if (child !== SEGMENT_NONE)
					mask |= 1 << i;
			});
			w.u8(mask);
			for (const child of children) {
				if (child !== SEGMENT_NONE)
					w.u16(child === SEGMENT_EXIT ? child : integer(child, 0, mine.segments.length - 1, 'child segment'));
			}
			for (const vertex of verts)
				w.u16(integer(vertex, 0, mine.vertices.length - 1, 'segment vertex'));
			if (hasSpecial) {
				w.u8(special);
				w.u8(matcen);
				w.u16(value === -1 ? 0xff : value);
			}
			if (mine.game === 'd1')
				w.u16(Math.floor(staticLight / 16));

			const wallMask = sides.reduce((bits, side, i) => side.wall === WALL_NONE ? bits : bits | 1 << i, 0);
			w.u8(wallMask);
			for (const side of sides) {
				if (side.wall !== WALL_NONE)
					w.u8(integer(side.wall, 0, mine.walls.length - 1, 'wall index'));
			}
			sides.forEach((side, i) => {
				if (children[i] !== SEGMENT_NONE && side.wall === WALL_NONE)
					return;
				const overlay = side.tmap2 !== 0xffff && side.tmap2 !== undefined;
				w.u16(integer(side.tmap, 0, 0x7fff, 'base texture') | (overlay ? 0x8000 : 0));
				if (overlay)
					w.u16(side.tmap2); // includes the two texture rotation bits
				if (side.uvls.length !== 4)
					throw new Error('A textured side needs four UVL records');
				for (const uvl of side.uvls) {
					w.i16(Math.round(uvl.u * (FIX >> 5)));
					w.i16(Math.round(uvl.v * (FIX >> 5)));
					w.u16(Math.round(uvl.l * (FIX >> 1)));
				}
			});
		}
		if (mine.game === 'd2') {
			for (const segment of mine.segments) {
				w.u8(segment.special);
				w.u8(segment.matcen);
				w.u8(segment.value === undefined || segment.value === -1 ? 0xff : segment.value);
				w.u8(segment.flags ?? 0);
				w.i32(segment.staticLight);
			}
		}
	}

	function objectDefaults(object, d1) {
		switch (object.type) {
			case 4: // player start, saved as CT_SLEW for the console player
			case 14: // co-op start
				return {control: object.id === 0 ? 5 : 0, movement: 1, render: 1, size: 4.735,
					model: d1 ? 43 : 108, shields: 100};
			case 7:
				return {control: 13, movement: 0, render: 5, size: 2.5, shields: 20};
			case 9:
				return {control: 16, movement: 0, render: 1, size: 4,
					model: d1 ? 39 : [93, 95, 97, 99, 101, 103, 105][object.id], shields: 200};
			default:
				return {control: 0, movement: 0, render: 0, size: 1, shields: 0};
		}
	}

	function writePayload(w, data, size, label) {
		if (data && data.length !== size)
			throw new Error('Invalid ' + label + ' payload size');
		if (data)
			w.raw(data);
		else
			w.pad(size);
	}

	function writeObject(w, mine, object) {
		const d1 = mine.game === 'd1';
		const defaults = objectDefaults(object, d1);
		const control = object.control ?? defaults.control;
		const movement = object.movement ?? defaults.movement;
		const render = object.render ?? defaults.render;
		const orient = object.orient || IDENTITY;
		for (const value of [object.type, object.id, control, movement, render, object.flags ?? 0])
			w.u8(value);
		w.u16(integer(object.segnum, 0, mine.segments.length - 1, 'object segment'));
		w.vector(object.pos);
		w.vector(orient.rvec);
		w.vector(orient.uvec);
		w.vector(orient.fvec);
		w.fixed(object.size ?? defaults.size);
		w.fixed(object.shields ?? defaults.shields);
		w.vector(object.lastPos || object.pos);
		const contains = object.contains || {type: 0xff, id: 0xff, count: 0};
		w.u8(contains.type);
		w.u8(contains.id);
		w.u8(contains.count);

		if (movement === 1 && !object.movementData) {
			w.pad(24); // starting velocity and thrust
			w.fixed(4); // player ship mass
			w.fixed(1 / 32); // drag
			w.pad(32); // brakes, rotational vectors, turn roll and flags
		} else {
			writePayload(w, object.movementData, ({1: 64, 3: 12})[movement] || 0, 'movement');
		}

		const controlSize = ({1: d1 ? 24 : 20, 2: 10, 9: 8, 13: 4, 14: 4})[control] || 0;
		let controlData = object.controlData;
		if (control === 1 && controlData) {
			if (controlData.length === 24 && !d1)
				controlData = controlData.slice(0, 20);
			else if (controlData.length === 20 && d1)
				controlData = [...controlData, 255, 255, 255, 255];
		}
		if (control === 13 && (!controlData || controlData.length === 0))
			w.i32(object.count ?? 1);
		else
			writePayload(w, controlData, controlSize, 'control');

		if (!object.renderData && (render === 1 || render === 6)) {
			w.i32(object.model ?? defaults.model ?? 0);
			w.pad(64); // animation angles and submodel flags
			w.i32(object.textureOverride ?? -1);
		} else if (!object.renderData && render === 5) {
			w.i32(object.vclip ?? POWERUP_CLIPS[object.id] ?? 19);
			w.fixed(object.frameTime ?? 0.1);
			w.u8(0);
		} else {
			writePayload(w, object.renderData, ({1: 72, 2: 9, 4: 9, 5: 9, 6: 72, 7: 9})[render] || 0, 'render');
		}
	}

	function writeWall(w, wall, d1) {
		w.i32(integer(wall.segnum, -1, 0x7fffffff, 'wall segment'));
		w.u8(integer(wall.sidenum, 0, 5, 'wall side'));
		w.pad(3);
		w.i32(integer(wall.hps ?? 0, -2147483648, 2147483647, 'wall hit points'));
		w.u16(integer(wall.linkedWall ?? WALL_NONE, 0, 0xffff, 'linked wall'));
		w.pad(2);
		for (const n of [wall.type, wall.flags ?? 0, wall.state ?? 0, wall.trigger ?? 0xff,
			wall.clip ?? 0xff, wall.keys ?? 1])
			w.u8(n);
		if (d1)
			w.pad(2);
		else {
			w.u8(wall.controllingTrigger ?? 0xff);
			w.u8(wall.cloak ?? 0);
		}
	}

	function writeLinks(w, links) {
		for (let i = 0; i < 10; i++)
			w.u16(links[i]?.segnum ?? 0);
		for (let i = 0; i < 10; i++)
			w.u16(links[i]?.sidenum ?? 0);
	}

	function writeTrigger(w, trigger, d1) {
		const links = trigger.links || [];
		const count = integer(links.length, 0, 10, 'trigger link count');
		const type = trigger.type ?? 0;
		w.u8(type);
		if (d1) {
			w.u16(trigger.flags ?? 1);
			w.i32(trigger.value ?? 0);
			w.i32(trigger.time ?? 0);
			w.u8(0xff);
			w.u16(count);
		} else {
			w.u8(trigger.flags ?? 0);
			w.u8(count);
			w.pad(1);
			w.i32(trigger.value ?? 0);
			w.i32(trigger.time ?? 0);
		}
		writeLinks(w, links);
	}

	function writeGameData(w, mine, title) {
		const d1 = mine.game === 'd1';
		w.u16(0x6705);
		w.u16(d1 ? 25 : 32);
		w.i32(0);
		w.text(title.slice(0, 14));
		w.pad(15 - Math.min(14, title.length));
		w.i32(1);
		const playerOffset = w.length;
		w.i32(-1);
		w.i32(0); // the level format no longer stores a player_info payload

		function entry(count, size) {
			const offset = w.length;
			w.i32(-1);
			w.i32(count);
			w.i32(size);
			return offset;
		}

		const objects = entry(mine.objects.length, 264);
		const walls = entry(mine.walls.length, 24);
		const doors = entry(0, 16);
		const triggers = entry(mine.triggers.length, d1 ? 54 : 52);
		entry(0, 0); // obsolete links
		const control = entry(1, 42);
		const matcens = entry(mine.matcens.length, d1 ? 16 : 20);
		const indices = d1 ? -1 : entry(mine.lightIndices.length, 6);
		const deltas = d1 ? -1 : entry(mine.deltaLights.length, 8);

		w.text(title + '\n');
		w.u16(integer(mine.pofNames.length / 13, 0, 0xffff, 'model name count'));
		w.raw(mine.pofNames);
		w.patch(playerOffset, w.length);
		w.patch(objects, w.length);
		// The engine assigns spawn slots in file order. Keep the file order of
		// imported starts with ambiguous IDs and leave non-start records in place.
		const starts = mine.objects.filter(isStart);
		const numbered = starts.every(({id}) => Number.isInteger(id) && id >= 0 && id < 8) &&
			new Set(starts.map(({id}) => id)).size === starts.length;
		if (numbered)
			starts.sort((a, b) => a.id - b.id);
		let start = 0;
		for (const object of mine.objects)
			writeObject(w, mine, isStart(object) ? starts[start++] : object);
		w.patch(walls, w.length);
		for (const wall of mine.walls)
			writeWall(w, wall, d1);
		w.patch(doors, w.length);
		w.patch(triggers, w.length);
		for (const trigger of mine.triggers)
			writeTrigger(w, trigger, d1);
		w.patch(control, w.length);
		w.u16(integer(mine.reactorLinks.length, 0, 10, 'reactor link count'));
		writeLinks(w, mine.reactorLinks);
		w.patch(matcens, w.length);
		for (const matcen of mine.matcens) {
			w.u32(matcen.robots[0] ?? 0);
			if (!d1)
				w.u32(matcen.robots[1] ?? 0);
			w.pad(8);
			w.u16(matcen.segnum);
			w.u8(matcen.station ?? 0xff);
			w.pad(1);
		}
		if (!d1) {
			w.patch(indices, w.length);
			for (const record of mine.lightIndices) {
				w.u16(record.segnum);
				w.u8(record.sidenum);
				w.u8(record.count);
				w.u16(record.index);
			}
			w.patch(deltas, w.length);
			for (const record of mine.deltaLights) {
				w.u16(record.segnum);
				w.u8(record.sidenum);
				w.pad(1);
				writePayload(w, record.light, 4, 'delta light');
			}
		}
	}

	function validateLightingTables(mine, d1) {
		if (d1)
			return;
		const segments = mine.segments.length;
		for (const record of mine.flickeringLights) {
			integer(record.segnum, 0, segments - 1, 'flickering light segment');
			integer(record.sidenum, 0, 5, 'flickering light side');
			integer(record.mask, 0, 0xffffffff, 'flickering light mask');
			integer(record.timer, -2147483648, 2147483647, 'flickering light timer');
			integer(record.delay, -2147483648, 2147483647, 'flickering light delay');
		}
		for (const record of mine.lightIndices) {
			integer(record.segnum, 0, segments - 1, 'light index segment');
			integer(record.sidenum, 0, 5, 'light index side');
			integer(record.count, 0, 255, 'light index count');
			integer(record.index, 0, 65535, 'light index offset');
			if (record.index + record.count > mine.deltaLights.length)
				throw new RangeError('light index exceeds delta light count');
		}
		for (const record of mine.deltaLights) {
			integer(record.segnum, 0, segments - 1, 'delta light segment');
			integer(record.sidenum, 0, 5, 'delta light side');
			checkDeltaLight(record.light);
		}
	}

	function checkDeltaLight(light) {
		if ((!Array.isArray(light) && !(light instanceof Uint8Array)) || light.length !== 4)
			throw new RangeError('delta light needs four payload bytes');
		for (const value of light)
			integer(value, 0, 255, 'delta light byte');
	}

	function writeLevel(mine, options = {}) {
		const d1 = mine.game === 'd1';
		if (!d1 && mine.game !== 'd2')
			throw new RangeError('Expected game d1 or d2');
		const version = options.version ?? (d1 ? 1 : mine.version === 7 ? 7 : 8);
		if (d1 ? version !== 1 : version !== 7 && version !== 8)
			throw new RangeError('Unsupported output level version');

		integer(mine.vertices.length, 8, 32767, 'vertex count');
		integer(mine.segments.length, 1, 9000, 'segment count');
		integer(mine.objects.length, 0, 350, 'object count');
		integer(mine.walls.length, 0, 255, 'wall count');
		integer(mine.triggers.length, 0, 100, 'trigger count');
		validateLightingTables(mine, d1);

		const w = new ByteWriter();
		w.text('LVLP');
		w.i32(version);
		w.pad(8); // absolute geometry and game-data offsets
		if (d1) {
			w.pad(4); // obsolete hostage text offset
		} else {
			if (version === 8)
				w.pad(7); // time, tick and frame placeholders
			w.text((encodedText(mine.palette || '', 12) || 'groupa.256') + '\n');
			w.i32(mine.reactorTime);
			w.i32(mine.reactorStrength);
			w.i32(mine.flickeringLights.length);
			for (const record of mine.flickeringLights) {
				w.u16(record.segnum);
				w.u16(record.sidenum);
				w.u32(record.mask);
				w.i32(record.timer);
				w.i32(record.delay);
			}
			const secret = mine.secretReturn;
			w.i32(secret.segnum);
			w.vector(secret.rvec);
			w.vector(secret.fvec); // secret return is stored in right/forward/up order
			w.vector(secret.uvec);
		}
		w.patch(8, w.length);
		writeGeometry(w, mine);
		w.patch(12, w.length);
		writeGameData(w, mine, encodedText(mine.name, 34) || 'New Mine');
		if (d1)
			w.patch(16, w.length);
		return w.finish();
	}

	function writeHog(entries) {
		integer(entries.length, 0, 4096, 'HOG entry count');
		const w = new ByteWriter();
		w.text('DHF');
		const names = new Set();
		for (const {name, data} of entries) {
			if (typeof name !== 'string' || !/^[\x21-\x7e]{1,12}$/.test(name) || /[/\\:]/.test(name))
				throw new Error('HOG entries need a local ASCII filename of at most 12 bytes');
			const key = name.toLowerCase();
			if (names.has(key))
				throw new Error('Duplicate HOG entry: ' + name);
			names.add(key);
			if (!(data instanceof Uint8Array))
				throw new TypeError('HOG entry data must be a Uint8Array');
			if (w.length + 17 + data.length > HOG_LIMIT)
				throw new RangeError('HOG exceeds the supported file size');
			w.text(name);
			w.pad(13 - name.length);
			w.u32(data.length);
			w.raw(data);
		}
		return w.finish();
	}

	function writeMissionDescriptor(mine, levelFilename) {
		const extension = mine.game === 'd1' ? 'rdl' : 'rl2';
		if (!new RegExp('^[a-z0-9_-]{1,8}\\.' + extension + '$', 'i').test(levelFilename))
			throw new Error('Mission level needs an 8.3 ' + extension + ' filename');
		const title = encodedText(mine.name, 25) || 'New Mine';
		const type = mine.anarchyOnly ? 'anarchy' : 'normal';
		return 'name = ' + title + '\ntype = ' + type + '\nnum_levels = 1\n' + levelFilename + '\n';
	}

	function writeMission(mine, basename = 'newmine', options) {
		const d1 = mine.game === 'd1';
		const levelName = basename + (d1 ? '.rdl' : '.rl2');
		const descriptor = writeMissionDescriptor(mine, levelName);
		const level = writeLevel(mine, options);
		const hog = writeHog([{name: levelName, data: level}]);
		return {levelName, level, hogName: basename + '.hog', hog,
			descriptorName: basename + (d1 ? '.msn' : '.mn2'), descriptor};
	}

	const api = {writeLevel, writeHog, writeMissionDescriptor, writeMission};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.RebwebMapWriter = api;
}(typeof window !== 'undefined' ? window : globalThis));
