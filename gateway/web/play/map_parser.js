/*
 * Shared browser level parser for the Web Shell map preview (P7-06) and, later,
 * the browser level editor (P10-01).
 *
 * It reads the compiled level format the engine itself loads
 * (similar/main/gamemine.cpp, similar/main/gamesave.cpp): a "PLVL"/"LVLP"
 * header pointing at the mine geometry and at the game-data section, which
 * holds the object and wall tables.  Both Descent 1 (.rdl, version 1) and
 * Descent 2 (.rl2/.sl2, versions 5-8) files are supported, either as loose
 * files or inside a "DHF" HOG container.
 *
 * Every read is bounds checked.  A malformed level raises an Error with a
 * short reason (never a raw RangeError, and never an unbounded loop), so the
 * UI can show "this map could not be read" and keep working.
 *
 * Nothing here touches the DOM; the module is also a CommonJS module so the
 * Node tests can exercise it directly.
 */
(function (root) {
	'use strict';

	const FIX = 65536;
	const HOG_MAGIC = 'DHF';
	const HOG_NAME = 13;
	const HOG_ENTRY = HOG_NAME + 4;
	const SIGNATURE = 'LVLP';	// MAKE_SIG('P','L','V','L') in little-endian byte order

	// Engine limits.  These bound the loops even before the buffer bounds do.
	const LIMITS = {
		vertices: 65535,
		segments: 65535,
		objects: 0x8000,
		walls: 0x4000,
		hogEntries: 4096,
		fileBytes: 64 * 1024 * 1024,
	};

	// object_type (common/main/object.h)
	const OBJECT_TYPE_NAMES = {
		0: 'wall', 1: 'fireball', 2: 'robot', 3: 'hostage', 4: 'player', 5: 'weapon',
		6: 'camera', 7: 'powerup', 8: 'debris', 9: 'control center', 11: 'clutter',
		12: 'ghost', 13: 'light', 14: 'coop player', 15: 'marker',
	};
	const OBJ_PLAYER = 4;
	const OBJ_POWERUP = 7;
	const OBJ_CNTRLCEN = 9;

	// segment_special (common/main/segment.h)
	const SEGMENT_SPECIAL = {nothing: 0, fuelcen: 1, repaircen: 2, controlcen: 3, robotmaker: 4, goalBlue: 5, goalRed: 6};

	// segment_special numbers used by the preview legend.
	const ENERGY_CENTER = SEGMENT_SPECIAL.fuelcen;
	const REPAIR_CENTER = SEGMENT_SPECIAL.repaircen;

	const SEGMENT_NONE = 0xffff;
	const SEGMENT_EXIT = 0xfffe;
	const WALL_NONE = 0xffff;
	const WALL_DOOR = 2;

	// Powerup categories, keyed by powerup_type_t (common/main/powerup.h).  A
	// numeric id outside a table is "other" rather than an error: missions add
	// their own powerups through .tbl files.
	const POWERUP_LABELS = {
		d1: {
			0: ['defensive', 'Extra Life'], 1: ['defensive', 'Energy'], 2: ['defensive', 'Shield Boost'],
			3: ['primary', 'Laser'], 4: ['key', 'Blue Key'], 5: ['key', 'Red Key'], 6: ['key', 'Gold Key'],
			10: ['secondary', 'Missile'], 11: ['secondary', 'Missile x4'], 12: ['special', 'Quad Fire'],
			13: ['primary', 'Vulcan Cannon'], 14: ['primary', 'Spreadfire'], 15: ['primary', 'Plasma'],
			16: ['primary', 'Fusion'], 17: ['secondary', 'Proximity Bomb'], 18: ['secondary', 'Homing Missile'],
			19: ['secondary', 'Homing Missile x4'], 20: ['secondary', 'Smart Bomb'], 21: ['secondary', 'Mega Missile'],
			22: ['defensive', 'Vulcan Ammo'], 23: ['special', 'Cloak'], 24: ['special', 'Turbo'],
			25: ['special', 'Invulnerability'], 27: ['special', 'Megawow'],
		},
		d2: {
			0: ['defensive', 'Extra Life'], 1: ['defensive', 'Energy'], 2: ['defensive', 'Shield Boost'],
			3: ['primary', 'Laser'], 4: ['key', 'Blue Key'], 5: ['key', 'Red Key'], 6: ['key', 'Gold Key'],
			7: ['special', 'Hoard Orb'],
			10: ['secondary', 'Concussion Missile'], 11: ['secondary', 'Concussion x4'], 12: ['special', 'Quad Fire'],
			13: ['primary', 'Vulcan Cannon'], 14: ['primary', 'Spreadfire'], 15: ['primary', 'Plasma'],
			16: ['primary', 'Fusion'], 17: ['secondary', 'Proximity Bomb'], 18: ['secondary', 'Homing Missile'],
			19: ['secondary', 'Homing Missile x4'], 20: ['secondary', 'Smart Bomb'], 21: ['secondary', 'Mega Missile'],
			22: ['defensive', 'Vulcan Ammo'], 23: ['special', 'Cloak'], 24: ['special', 'Turbo'],
			25: ['special', 'Invulnerability'], 27: ['special', 'Megawow'],
			28: ['primary', 'Gauss Cannon'], 29: ['primary', 'Helix'], 30: ['primary', 'Phoenix'],
			31: ['primary', 'Omega'], 32: ['primary', 'Super Laser'], 33: ['special', 'Full Map'],
			34: ['defensive', 'Converter'], 35: ['defensive', 'Ammo Rack'], 36: ['special', 'Afterburner'],
			37: ['special', 'Headlight'], 38: ['secondary', 'Flash Missile'], 39: ['secondary', 'Flash x4'],
			40: ['secondary', 'Guided Missile'], 41: ['secondary', 'Guided x4'],
			42: ['secondary', 'Smart Mine'], 43: ['secondary', 'Mercury Missile'],
			44: ['secondary', 'Mercury x4'], 45: ['secondary', 'Earthshaker'], 46: ['key', 'Blue Flag'],
			47: ['key', 'Red Flag'],
		},
	};

	function powerupInfo(game, id) {
		const table = POWERUP_LABELS[game] || POWERUP_LABELS.d2;
		const found = table[id];
		return {key: found ? found[0] : 'other', label: found ? found[1] : 'Powerup ' + id};
	}

	// Powerup placements of a parsed level as one row per label, grouped by category in the Level Viewer's order and
	// sorted by label within a group.  Counts are the level file's placements (level.powerups), nothing more.
	const POWERUP_GROUP_ORDER = ['secondary', 'primary', 'special', 'defensive', 'key', 'other'];

	// Most powerful first (the game's weapon-slot order reversed), each 4-pack right after its single.  Keyed by
	// powerup id per game; ids outside a list follow it, alphabetically.
	const POWERUP_RANK = {
		d1: {
			secondary: [21, 20, 17, 18, 19, 10, 11],
			primary: [16, 15, 14, 13, 3],
		},
		d2: {
			secondary: [45, 21, 43, 44, 42, 40, 41, 20, 38, 39, 17, 18, 19, 10, 11],
			primary: [31, 30, 29, 28, 32, 16, 15, 14, 13, 3],
		},
	};

	function summarizePowerups(level) {
		const byKey = new Map(POWERUP_GROUP_ORDER.map(function (key) { return [key, new Map()]; }));
		const game = level && level.game === 'd1' ? 'd1' : 'd2';
		let total = 0;
		for (const p of (level && level.powerups) || []) {
			const key = p && byKey.has(p.key) ? p.key : 'other';
			const label = p && p.label ? String(p.label) : 'Powerup ' + (p && p.id);
			const rows = byKey.get(key);
			const row = rows.get(label) || {label: label, count: 0, id: p && p.id};
			row.count++;
			rows.set(label, row);
			total++;
		}
		const groups = [];
		for (const key of POWERUP_GROUP_ORDER) {
			const ranks = POWERUP_RANK[game][key] || [];
			const rankOf = function (row) {
				const i = ranks.indexOf(row.id);
				return i < 0 ? ranks.length : i;
			};
			const rows = Array.from(byKey.get(key).values())
				.sort(function (a, b) {
					return rankOf(a) - rankOf(b) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
				})
				.map(function (r) { return {label: r.label, count: r.count}; });
			if (rows.length)
				groups.push({key: key, count: rows.reduce(function (n, r) { return n + r.count; }, 0), rows: rows});
		}
		return {total: total, groups: groups};
	}

	function warn(level, message) {
		if (level.warnings.length < 32)
			level.warnings.push(message);
	}

	function fail(message) {
		const error = new Error(message);
		error.name = 'MapParseError';
		return error;
	}

	// ---- byte reader with strict bounds checks ----
	class Reader {
		constructor(bytes, start, end) {
			if (!bytes || typeof bytes.length !== 'number')
				throw fail('no level data');
			this.bytes = bytes;
			this.data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			this.pos = start | 0;
			this.end = end === undefined ? bytes.length : end;
			if (this.pos < 0 || this.end > bytes.length || this.pos > this.end)
				throw fail('level section is outside the file');
		}
		need(n, what) {
			if (n < 0 || this.pos + n > this.end)
				throw fail('level is truncated while reading ' + what + ' (offset ' + this.pos + ')');
		}
		u8(what) { this.need(1, what); return this.data.getUint8(this.pos++); }
		i8(what) { this.need(1, what); return this.data.getInt8(this.pos++); }
		u16(what) { this.need(2, what); const v = this.data.getUint16(this.pos, true); this.pos += 2; return v; }
		i16(what) { this.need(2, what); const v = this.data.getInt16(this.pos, true); this.pos += 2; return v; }
		u32(what) { this.need(4, what); const v = this.data.getUint32(this.pos, true); this.pos += 4; return v; }
		i32(what) { this.need(4, what); const v = this.data.getInt32(this.pos, true); this.pos += 4; return v; }
		skip(n, what) { this.need(n, what); this.pos += n; }
		raw(n, what) {
			this.need(n, what);
			const result = Array.from(this.bytes.subarray(this.pos, this.pos + n));
			this.pos += n;
			return result;
		}
		remaining() { return this.end - this.pos; }
		seek(pos, what) {
			if (pos < 0 || pos > this.end)
				throw fail('level ' + what + ' offset is outside the file');
			this.pos = pos;
		}
	}

	function fix(v) { return v / FIX; }

	function vector(r, label) {
		return {x: fix(r.i32(label)), y: fix(r.i32(label)), z: fix(r.i32(label))};
	}

	function line(r, label) {
		const start = r.pos;
		while (r.remaining()) {
			const byte = r.u8(label);
			if (!byte || byte === 10)
				return decodeText(r.bytes.subarray(start, r.pos - 1)).replace(/\r$/, '');
		}
		throw fail('unterminated ' + label);
	}

	// ---- HOG container ----
	function parseHog(bytes) {
		if (!bytes || bytes.length < 3)
			throw fail('HOG file is too small');
		if (String.fromCharCode(bytes[0], bytes[1], bytes[2]) !== HOG_MAGIC)
			throw fail('not a DHF HOG file');
		if (bytes.length > LIMITS.fileBytes)
			throw fail('HOG file is too large');
		const entries = new Map();
		const order = [];
		let off = 3;
		while (off < bytes.length) {
			if (entries.size >= LIMITS.hogEntries)
				throw fail('HOG file has too many entries');
			if (off + HOG_ENTRY > bytes.length)
				throw fail('HOG directory is truncated');
			let name = '';
			for (let i = 0; i < HOG_NAME && bytes[off + i]; i++)
				name += String.fromCharCode(bytes[off + i]);
			const size = new Reader(bytes, off + HOG_NAME, off + HOG_ENTRY).u32('HOG entry size');
			const start = off + HOG_ENTRY;
			if (!name)
				throw fail('HOG entry has an empty name');
			if (start + size > bytes.length)
				throw fail('HOG entry "' + name + '" runs past the end of the file');
			const entry = {name: name, offset: start, size: size, data: bytes.subarray(start, start + size)};
			const key = name.toLowerCase();
			if (entries.has(key))
				throw fail('HOG has a duplicate entry "' + name + '"');
			entries.set(key, entry);
			order.push(entry);
			off = start + size;
		}
		return {entries: entries, order: order};
	}

	function hogEntry(hog, name) {
		if (!hog || !hog.entries || typeof name !== 'string')
			return null;
		const entry = hog.entries.get(name.toLowerCase());
		return entry ? entry.data : null;
	}

	function hogNames(hog) {
		return hog && hog.order ? hog.order.map(function (e) { return e.name; }) : [];
	}

	// ---- mission descriptor (.msn / .mn2) ----
	function decodeText(bytes) {
		if (!bytes)
			return '';
		let start = 0;
		if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
			start = 3;
		let text = '';
		const limit = Math.min(bytes.length, 1024 * 1024);
		for (let i = start; i < limit; i++)
			text += String.fromCharCode(bytes[i]);
		return text;
	}

	function parseDescriptor(bytes) {
		const text = typeof bytes === 'string' ? bytes : decodeText(bytes);
		const lines = text.replace(/\r\n?/g, '\n').split('\n');
		let title = '';
		let levels = [];
		let anarchyOnly = false;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (!title) {
				const name = /^\s*(?:name|xname|zname|!name)\s*=\s*(.*)$/i.exec(line);
				if (name) {
					title = name[1].trim();
					continue;
				}
			}
			if (i === 1 && /^\s*type\s*=\s*anarchy\b/i.test(line))
				anarchyOnly = true;
			const counted = /^\s*num_levels\s*=\s*(\d+)\b/i.exec(line);
			if (counted) {
				const count = Math.min(Number(counted[1]) || 0, 255);
				const names = [];
				for (let n = 0; n < count && i + n + 1 < lines.length; n++) {
					const token = lines[i + n + 1].trim().split(/[ \t;]/)[0];
					if (!token || token.indexOf('/') >= 0 || token.indexOf('\\') >= 0)
						break;
					names.push(token);
				}
				levels = names;
				i += names.length;
			}
		}
		return {title: title, levels: levels, anarchyOnly: anarchyOnly};
	}

	// The engine's built-in level file names (similar/main/mission.cpp).
	function stockLevelName(game, level) {
		const n = Math.max(1, Math.min(255, Number(level) || 1));
		if (game === 'd1') {
			if (n <= 27)
				return 'level' + (n < 10 ? '0' + n : String(n)) + '.rdl';
			return 'levels' + (n - 27) + '.rdl';
		}
		if (n <= 24) {
			const group = String.fromCharCode(97 + Math.floor((n - 1) / 4));
			return 'd2lev' + group + '-' + (((n - 1) % 4) + 1) + '.rl2';
		}
		// Descent 2 has up to six secret levels, d2leva-S .. d2levf-S.
		const secret = String.fromCharCode(97 + Math.min(5, n - 25));
		return 'd2lev' + secret + '-S.rl2';
	}

	function stockGameHog(game) {
		return game === 'd1' ? 'descent.hog' : 'descent2.hog';
	}

	// ---- level geometry ----
	function parseLevel(bytes, options) {
		const opts = options || {};
		const name = String(opts.name || '');
		if (!bytes || !bytes.length)
			throw fail('level is empty');
		if (bytes.length > LIMITS.fileBytes)
			throw fail('level is too large');

		let r = new Reader(bytes, 0);
		const signature = String.fromCharCode(r.u8('signature'), r.u8('signature'), r.u8('signature'), r.u8('signature'));
		if (signature !== SIGNATURE)
			throw fail('not a Descent level file');
		const version = r.i32('header version');
		if (version < 1 || version > 8)
			throw fail('unsupported level version ' + version);
		const game = opts.game === 'd1' || opts.game === 'd2' ? opts.game : (version <= 1 ? 'd1' : 'd2');
		const mineOffset = r.i32('geometry offset');
		const gameOffset = r.i32('game data offset');
		if (mineOffset < 16 || mineOffset >= bytes.length)
			throw fail('geometry offset is outside the file');
		if (gameOffset < mineOffset || gameOffset > bytes.length)
			throw fail('game data offset is outside the file');

		const level = {
			game: game,
			name: name,
			version: version,
			format: /\.rdl$/i.test(name) ? 'rdl' : /\.sdl$/i.test(name) ? 'sdl' : /\.sl2$/i.test(name) ? 'sl2' : 'rl2',
			signature: signature,
			vertices: [],
			segments: [],
			walls: [],
			triggers: [],
			objects: [],
			playerStarts: [],
			powerups: [],
			reactor: null,
			energyCenters: [],
			repairCenters: [],
			exit: null,
			warnings: [],
		};

		readGeometry(level, bytes, mineOffset, gameOffset, version, !/\.sdl$/i.test(name));
		const table = readGameData(level, bytes, gameOffset);
		readObjects(level, bytes, table);
		readWalls(level, bytes, table);
		readGameTables(level, bytes, table);
		if (version > 1 && mineOffset > 20)
			readLevelSettings(level, bytes, mineOffset);
		finalizeLevel(level);
		return level;
	}

	function readGeometry(level, bytes, mineOffset, gameOffset, version, newFormat) {
		const r = new Reader(bytes, mineOffset, gameOffset);
		r.u8('compiled version');
		// Descent 1 shareware .sdl files predate the compact short counts and
		// the per-segment masks: they store 32-bit counts and always write all
		// six children and all six walls (similar/main/gamemine.cpp).
		const numVertices = newFormat ? r.u16('vertex count') : r.i32('vertex count');
		const numSegments = newFormat ? r.u16('segment count') : r.i32('segment count');
		if (numVertices < 0 || numSegments < 0)
			throw fail('level has a negative geometry count');
		if (numVertices > LIMITS.vertices)
			throw fail('level has too many vertices');
		if (numSegments > LIMITS.segments)
			throw fail('level has too many segments');
		// One vertex is 12 bytes and one segment cannot be smaller than ~20.
		if (numVertices * 12 > r.remaining())
			throw fail('level vertex table is truncated');
		const vertices = new Array(numVertices);
		for (let i = 0; i < numVertices; i++) {
			vertices[i] = {x: fix(r.i32('vertex')), y: fix(r.i32('vertex')), z: fix(r.i32('vertex'))};
		}
		const segments = new Array(numSegments);
		const d2Shareware = version === 5;
		for (let s = 0; s < numSegments; s++) {
			const mask = newFormat ? r.u8('segment flags') : 0x7f;
			let special = SEGMENT_SPECIAL.nothing;
			let matcen = 0xff;
			let station = -1;
			const children = [SEGMENT_NONE, SEGMENT_NONE, SEGMENT_NONE, SEGMENT_NONE, SEGMENT_NONE, SEGMENT_NONE];
			const verts = new Array(8);
			const readSpecial = function () {
				if (!newFormat || (mask & 0x40)) {
					special = r.u8('segment special');
					matcen = r.u8('segment matcen');
					station = r.i16('segment station');
				}
			};
			if (d2Shareware)
				readSpecial();
			const readChildren = function () {
				for (let side = 0; side < 6; side++) {
					if (!newFormat || (mask & (1 << side))) {
						const child = r.u16('segment child');
						children[side] = child === SEGMENT_EXIT ? SEGMENT_EXIT : (child < numSegments ? child : SEGMENT_NONE);
						if (child !== SEGMENT_NONE && child !== SEGMENT_EXIT && child >= numSegments)
							warn(level, 'segment ' + s + ' points at missing segment ' + child);
					}
				}
			};
			const readVerts = function () {
				for (let v = 0; v < 8; v++) {
					const id = r.u16('segment vertex');
					verts[v] = id < numVertices ? id : SEGMENT_NONE;
					if (id >= numVertices)
						warn(level, 'segment ' + s + ' points at missing vertex ' + id);
				}
			};
			if (d2Shareware) {
				// Version 5 stores the special before the vertices.
				readVerts();
				readChildren();
			} else {
				readChildren();
				readVerts();
				if (version <= 1)
					readSpecial();
			}
			let staticLight = 0;
			if (version <= 5)
				staticLight = r.u16('segment light') << 4;
			const wallMask = newFormat ? r.u8('segment walls') : 0x3f;
			const sideWalls = [WALL_NONE, WALL_NONE, WALL_NONE, WALL_NONE, WALL_NONE, WALL_NONE];
			for (let side = 0; side < 6; side++) {
				if (wallMask & (1 << side)) {
					const wallNum = r.u8('wall number');
					// The file stores 0xff for "no wall"; the in-memory
					// sentinel used everywhere else in this module is 0xffff.
					sideWalls[side] = wallNum === 0xff ? WALL_NONE : wallNum;
				}
			}
			const sides = new Array(6);
			for (let side = 0; side < 6; side++) {
				let tmap = 0xffff;
				let tmap2 = 0xffff;
				const uvls = [];
				if (children[side] === SEGMENT_NONE || sideWalls[side] !== WALL_NONE) {
					const raw = r.u16('texture');
					tmap = raw & 0x7fff;
					if (newFormat && (raw & 0x8000) || !newFormat)
						tmap2 = r.u16('texture 2');
					for (let v = 0; v < 4; v++) {
						uvls.push({u: fix(r.i16('side U') << 5), v: fix(r.i16('side V') << 5),
							l: fix(r.u16('side light') << 1)});
					}
				}
				sides[side] = {tmap: tmap, tmap2: tmap2, uvls: uvls, wall: sideWalls[side], portal: children[side] !== SEGMENT_NONE};
			}
			segments[s] = {index: s, verts: verts, children: children, sides: sides,
				special: special, matcen: matcen, station: station, staticLight: staticLight};
		}
		// Descent 2 keeps the segment2 table after the geometry: special, matcen,
		// station, flags, then the static light.  Version 5 keeps it inline.
		if (version > 5) {
			if (numSegments * 8 > r.remaining())
				warn(level, 'segment special table is truncated');
			for (let s = 0; s < numSegments && r.remaining() >= 8; s++) {
				const seg = segments[s];
				seg.special = r.u8('segment special');
				seg.matcen = r.u8('segment matcen');
				seg.station = r.u8('segment station');
				seg.flags = r.u8('segment flags 2');
				seg.staticLight = r.i32('segment static light');
			}
		}
		level.vertices = vertices;
		level.segments = segments;
	}

	function readLevelSettings(level, bytes, mineOffset) {
		const r = new Reader(bytes, level.version >= 8 ? 23 : 16, mineOffset);
		if (level.version < 5)
			r.skip(4, 'hostage text offset');
		level.palette = line(r, 'level palette');
		level.reactorTime = level.version >= 3 ? r.i32('reactor time') : 30;
		level.reactorStrength = level.version >= 4 ? r.i32('reactor strength') : -1;
		level.flickeringLights = [];
		if (level.version >= 7) {
			const count = r.i32('flickering light count');
			if (count < 0 || count > Math.floor(r.remaining() / 16))
				throw fail('invalid flickering light count');
			for (let i = 0; i < count; i++) {
				level.flickeringLights.push({segnum: r.u16('flickering light segment'),
					sidenum: r.u16('flickering light side'), mask: r.u32('flickering light mask'),
					timer: r.i32('flickering light timer'), delay: r.i32('flickering light delay')});
			}
		}
		if (level.version >= 6) {
			level.secretReturn = {segnum: r.i32('secret return segment'), rvec: vector(r, 'secret right'),
				fvec: vector(r, 'secret forward'), uvec: vector(r, 'secret up')};
		}
	}

	function readGameData(level, bytes, gameOffset) {
		const r = new Reader(bytes, gameOffset);
		if (r.u16('game signature') !== 0x6705)
			throw fail('level game data is missing');
		const topVersion = r.u16('game version');
		level.gameVersion = topVersion;
		r.skip(31, 'game header');
		const entry = function (label) {
			return {offset: r.i32(label + ' offset'), count: r.i32(label + ' count'), size: r.i32(label + ' size')};
		};
		const objects = entry('objects');
		const walls = entry('walls');
		r.skip(12, 'active doors');
		const triggers = entry('triggers');
		r.skip(12, 'obsolete links');
		const reactorLinks = entry('reactor links');
		const matcens = entry('robot centers');
		const hasMetadata = objects.offset > r.pos;
		const lightIndices = hasMetadata && level.game === 'd2' && topVersion >= 29 ? entry('light indices') : {count: 0};
		const deltaLights = hasMetadata && level.game === 'd2' && topVersion >= 29 ? entry('delta lights') : {count: 0};
		if (objects.count < 0 || objects.count > LIMITS.objects)
			throw fail('level object count is out of range');
		if (walls.count < 0 || walls.count > LIMITS.walls)
			throw fail('level wall count is out of range');
		if (objects.count > 0 && (objects.offset <= 0 || objects.offset >= bytes.length))
			throw fail('level object table offset is outside the file');
		if (r.pos < objects.offset && topVersion >= 14) {
			const metadata = new Reader(bytes, r.pos, objects.offset);
			level.levelName = line(metadata, 'level name');
			if (topVersion >= 19 && metadata.remaining() >= 2) {
				const nameCount = metadata.u16('model name count');
				// Some legacy editors put a marker here instead of a model list.
				if (nameCount * 13 <= metadata.remaining())
					level.pofNames = metadata.raw(nameCount * 13, 'model names');
			}
		}
		return {topVersion, objects, walls, triggers, reactorLinks, matcens, lightIndices, deltaLights};
	}

	// Variable-length movement, control and render records are kept separately
	// so the editor can rewrite common object fields without losing custom data.
	function readObjects(level, bytes, table) {
		const r = new Reader(bytes, Math.max(0, table.objects.offset));
		for (let i = 0; i < table.objects.count; i++) {
			const type = r.u8('object type');
			const id = r.u8('object id');
			const control = r.u8('object control');
			const movement = r.u8('object movement');
			const render = r.u8('object render');
			const flags = r.u8('object flags');
			const segnum = r.u16('object segment');
			const pos = vector(r, 'object position');
			const orient = {rvec: vector(r, 'object right'), uvec: vector(r, 'object up'),
				fvec: vector(r, 'object forward')};
			const size = fix(r.i32('object size'));
			const shields = fix(r.i32('object shields'));
			const lastPos = vector(r, 'object last position');
			const contains = {type: r.u8('contained type'), id: r.u8('contained id'), count: r.u8('contained count')};
			const movementData = r.raw(({1: 64, 3: 12})[movement] || 0, 'object movement data');
			const controlData = r.raw(({1: table.topVersion <= 25 ? 24 : 20, 2: 10, 9: 8,
				13: table.topVersion >= 25 ? 4 : 0, 14: 4})[control] || 0, 'object control data');
			const renderData = r.raw(({1: 72, 2: 9, 4: 9, 5: 9, 6: 72, 7: 9})[render] || 0, 'object render data');
			const obj = {index: i, type, id, control, movement, render, flags, segnum, pos, orient,
				size, shields, lastPos, contains, movementData, controlData, renderData,
				typeName: OBJECT_TYPE_NAMES[type] || 'object ' + type};
			level.objects.push(obj);
			if (type === OBJ_PLAYER) {
				level.playerStarts.push({index: level.playerStarts.length, id: id, segnum: segnum, pos: pos,
					label: 'P' + (level.playerStarts.length + 1)});
			} else if (type === OBJ_POWERUP) {
				const info = powerupInfo(level.game, id);
				level.powerups.push({id: id, segnum: segnum, pos: pos, key: info.key, label: info.label});
			} else if (type === OBJ_CNTRLCEN && !level.reactor) {
				level.reactor = {id: id, segnum: segnum, pos: pos, label: 'Reactor'};
			}
		}
		table.objectEnd = table.objects.offset >= 0 ? r.pos : table.walls.offset;
	}

	// ---- walls ----
	// The wall table follows the objects with no stored offset.  Its record
	// layout depends on the game-data version (similar/main/wall.cpp):
	// v20+ is 24 bytes: the segment is sign-extended to 32 bits, the side is a
	// byte at 4, and the type sits at offset 16.  v17..v19 is 21 bytes with the
	// type at offset 5, and older levels are 9 bytes with no segment.
	function wallLayout(topVersion) {
		if (topVersion >= 20)
			return {size: 24};
		if (topVersion >= 17)
			return {size: 21};
		return {size: 9};
	}

	function readWalls(level, bytes, table) {
		const start = table.objectEnd;
		const layout = wallLayout(table.topVersion);
		if (!table.walls.count)
			return;
		if (start < 0 || start + layout.size * table.walls.count > bytes.length) {
			warn(level, 'wall table is truncated');
			return;
		}
		const r = new Reader(bytes, start);
		for (let i = 0; i < table.walls.count; i++) {
			let segnum = -1, sidenum = -1, linkedWall = 0xffff, state = 0;
			let hps, type, flags;
			if (layout.size === 24) {
				segnum = r.i32('wall segment');
				sidenum = r.u8('wall side');
				r.skip(3, 'wall padding');
				hps = r.i32('wall hit points');
				linkedWall = r.u16('linked wall');
				r.skip(2, 'wall padding');
				type = r.u8('wall type');
				flags = r.u8('wall flags');
				state = r.u8('wall state');
			} else {
				if (layout.size === 21) {
					segnum = r.u16('wall segment');
					r.skip(2, 'wall padding');
					sidenum = r.u8('wall side');
				}
				type = r.u8('wall type');
				flags = r.u8('wall flags');
				hps = r.i32('wall hit points');
			}
			const trigger = r.u8('wall trigger');
			const clip = r.u8('wall clip');
			const keys = r.u8('wall keys');
			let controllingTrigger = 0xff, cloak = 0;
			if (layout.size === 24) {
				controllingTrigger = r.u8('wall controlling trigger');
				cloak = r.u8('wall cloak');
			} else if (layout.size === 21) {
				linkedWall = r.u16('linked wall');
				r.skip(2, 'wall padding');
			}
			const valid = segnum >= 0 && segnum < level.segments.length && sidenum >= 0 && sidenum < 6;
			level.walls.push({index: i, segnum: valid ? segnum : -1, sidenum: valid ? sidenum : -1,
				type, door: type === WALL_DOOR, flags, hps, linkedWall, state, trigger, clip, keys,
				controllingTrigger, cloak});
		}
	}

	function readLinks(r, count) {
		const segments = Array.from({length: 10}, () => r.u16('link segment'));
		const sides = Array.from({length: 10}, () => r.u16('link side'));
		return segments.slice(0, Math.min(count, 10)).map((segnum, i) => ({segnum, sidenum: sides[i]}));
	}

	function readGameTables(level, bytes, table) {
		const d1 = level.game === 'd1';
		const version = table.topVersion;
		const oldTrigger = d1 ? version <= 25 : version < 30;
		const d1Actions = [1, 0, 64, 8, 256, 128, 512];
		const legacyActions = [[1, 0], [8, 3], [64, 2], [128, 5], [256, 4], [512, 6],
			[1024, 7], [2048, 9], [4096, 10], [8192, 11]];
		const triggerSize = oldTrigger ? 54 : 52;
		const wallSize = wallLayout(version).size;
		const start = table.objectEnd + table.walls.count * wallSize;
		const r = new Reader(bytes, Math.max(0, Math.min(start, bytes.length)));
		function records(count, size, label, read) {
			if (count < 0 || count > Math.floor(r.remaining() / size)) {
				warn(level, label + ' table is truncated');
				r.pos = r.end;
				return [];
			}
			return Array.from({length: count}, read);
		}
		level.triggers = records(table.triggers.count, triggerSize, 'trigger', () => {
			let type = 0, flags, count, value, time;
			if (oldTrigger) {
				type = r.u8('trigger type');
				flags = r.u16('trigger flags');
				value = r.i32('trigger value');
				time = r.i32('trigger time');
				r.skip(1, 'trigger link number');
				count = r.u16('trigger link count');
			} else {
				if (d1 || version >= 31) {
					type = r.u8('trigger type');
					flags = r.u8('trigger flags');
				} else {
					flags = r.u16('trigger flags');
				}
				count = d1 ? r.u16('trigger link count') : r.u8('trigger link count');
				if (!d1)
					r.skip(1, 'trigger padding');
				value = r.i32('trigger value');
				time = r.i32('trigger time');
			}
			if (d1 && !oldTrigger)
				flags = (d1Actions[type] || 0) | (flags & 2 ? 32 : 0);
			if (!d1 && version < 31) {
				const action = legacyActions.find(([bit]) => flags & bit);
				type = action ? action[1] : 0;
				flags = flags & 32 ? 2 : 0;
			}
			return {type, flags, value, time, links: readLinks(r, count)};
		});
		level.reactorLinks = records(table.reactorLinks.count, 42, 'reactor link',
			() => readLinks(r, r.u16('reactor link count')))[0] || [];
		const wideMatcen = d1 ? version > 25 : version >= 27;
		level.matcens = records(table.matcens.count, wideMatcen ? 20 : 16, 'robot center', () => {
			const robots = [r.u32('robot flags')];
			if (wideMatcen)
				robots.push(r.u32('high robot flags'));
			r.skip(8, 'robot center padding');
			const segnum = r.u16('robot center segment');
			const station = r.u8('robot center station');
			r.skip(1, 'robot center padding');
			return {robots, segnum, station};
		});
		level.lightIndices = records(table.lightIndices.count, 6, 'light index', () => ({
			segnum: r.u16('light index segment'), sidenum: r.u8('light index side'),
			count: r.u8('light index count'), index: r.u16('light index start'),
		}));
		level.deltaLights = records(table.deltaLights.count, 8, 'delta light', () => {
			const segnum = r.u16('delta light segment');
			const sidenum = r.u8('delta light side');
			r.skip(1, 'delta light padding');
			return {segnum, sidenum, light: r.raw(4, 'delta light values')};
		});
	}

	function finalizeLevel(level) {
		const segments = level.segments;
		for (const seg of segments) {
			if (seg.special === ENERGY_CENTER && level.energyCenters.indexOf(seg.index) < 0)
				level.energyCenters.push(seg.index);
			if (seg.special === REPAIR_CENTER && level.repairCenters.indexOf(seg.index) < 0)
				level.repairCenters.push(seg.index);
			for (let side = 0; side < 6; side++) {
				if (seg.children[side] === SEGMENT_EXIT && !level.exit)
					level.exit = {segnum: seg.index, sidenum: side};
			}
		}
		const doorSides = new Map();
		for (const wall of level.walls) {
			if (wall.segnum >= 0 && wall.door)
				doorSides.set(wall.segnum + ':' + wall.sidenum, true);
		}
		level.doorSides = doorSides;
		// Bounds and a radius for framing the view.
		let minX = Infinity, minY = Infinity, minZ = Infinity;
		let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
		for (const v of level.vertices) {
			if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z))
				continue;
			if (v.x < minX) minX = v.x;
			if (v.y < minY) minY = v.y;
			if (v.z < minZ) minZ = v.z;
			if (v.x > maxX) maxX = v.x;
			if (v.y > maxY) maxY = v.y;
			if (v.z > maxZ) maxZ = v.z;
		}
		if (!Number.isFinite(minX)) {
			minX = minY = minZ = -1;
			maxX = maxY = maxZ = 1;
		}
		level.bounds = {min: {x: minX, y: minY, z: minZ}, max: {x: maxX, y: maxY, z: maxZ}};
		level.center = {x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2};
		let radius = 0;
		for (const v of level.vertices) {
			const dx = v.x - level.center.x, dy = v.y - level.center.y, dz = v.z - level.center.z;
			const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
			if (d > radius)
				radius = d;
		}
		level.radius = radius > 1 ? radius : 1;
		level.stats = {
			vertices: level.vertices.length,
			segments: level.segments.length,
			walls: level.walls.length,
			objects: level.objects.length,
			powerups: level.powerups.length,
			players: level.playerStarts.length,
			portals: level.segments.reduce(function (n, s) { return n + s.sides.filter(function (x) { return x.portal; }).length; }, 0),
			energyCenters: level.energyCenters.length,
			hasReactor: !!level.reactor,
			hasExit: !!level.exit,
		};
	}

	// ---- local IDBFS access ----
	function asBytes(value) {
		if (!value)
			return null;
		if (ArrayBuffer.isView(value))
			return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		if (Object.prototype.toString.call(value) === '[object ArrayBuffer]')
			return new Uint8Array(value);
		return null;
	}

	/*
	 * Reads a file the Web Shell has installed in the engine's IDBFS `/data`
	 * mount: resolves the bytes, or null when it is not there.  Never rejects.
	 */
	function readDataFile(indexedDBImpl, path) {
		return new Promise(function (resolve) {
			if (!indexedDBImpl)
				return resolve(null);
			let request;
			try {
				request = indexedDBImpl.open('/data', 21);
			} catch (e) {
				try {
					request = indexedDBImpl.open('/data');
				} catch (e2) {
					return resolve(null);
				}
			}
			if (!request) {
				return resolve(null);
			}
			let settled = false;
			const finish = function (value) {
				if (settled)
					return;
				settled = true;
				try { request.result && request.result.close && request.result.close(); } catch (e) { /* closed */ }
				resolve(value);
			};
			request.onupgradeneeded = function () {
				try { request.transaction.abort(); } catch (e) { /* no transaction */ }
			};
			request.onerror = function () { finish(null); };
			request.onsuccess = function () {
				const db = request.result;
				try {
					if (!db || !db.objectStoreNames || !db.objectStoreNames.contains('FILE_DATA'))
						return finish(null);
					const tx = db.transaction('FILE_DATA', 'readonly');
					const store = tx.objectStore('FILE_DATA');
					const got = store.get(path);
					got.onsuccess = function () {
						const record = got.result;
						finish(asBytes(record && record.contents));
					};
					got.onerror = function () { finish(null); };
					tx.oncomplete = function () { finish(null); };
					tx.onabort = tx.onerror = function () { finish(null); };
				} catch (e) {
					finish(null);
				}
			};
		});
	}

	// ---- level sources ----
	function trimBase(base) { return String(base || '').replace(/\/+$/, ''); }

	function createLevelLoader(deps) {
		const base = trimBase(deps.base);
		const fetchFn = deps.fetch;
		const indexedDBFn = deps.indexedDB;
		const levels = new Map();
		const hogs = new Map();
		const fileCache = new Map();
		const dataCache = new Map();

		function idb() {
			return typeof indexedDBFn === 'function' ? indexedDBFn() : indexedDBFn;
		}

		async function fetchBytes(url, limit) {
			if (typeof fetchFn !== 'function')
				throw fail('network access is unavailable');
			const response = await fetchFn(url, {cache: 'no-store'});
			if (!response || !response.ok)
				throw fail('HTTP ' + (response && response.status) + ' for ' + url);
			const buffer = await response.arrayBuffer();
			const bytes = new Uint8Array(buffer);
			if (bytes.length > limit)
				throw fail('map file is too large');
			return bytes;
		}

		async function localFile(name) {
			const key = 'local:' + name;
			if (!dataCache.has(key))
				dataCache.set(key, readDataFile(idb(), '/data/' + name));
			return dataCache.get(key);
		}

		async function fetchFile(url) {
			if (!fileCache.has(url)) {
				const absolute = /^https?:\/\//i.test(url);
				fileCache.set(url, fetchBytes(absolute ? url : base + url, LIMITS.fileBytes));
			}
			return fileCache.get(url);
		}

		async function missionManifest(slug) {
			const key = 'manifest:' + slug;
			if (!hogs.has(key)) {
				hogs.set(key, (async function () {
					if (typeof fetchFn !== 'function')
						throw fail('network access is unavailable');
					const response = await fetchFn(base + '/api/missions/' + encodeURIComponent(slug) + '/manifest.json', {cache: 'no-store'});
					if (!response || !response.ok)
						throw fail('map catalog entry is unavailable');
					const body = await response.json();
					if (!body || !Array.isArray(body.files))
						throw fail('map catalog entry is malformed');
					return body;
				}()));
			}
			return hogs.get(key);
		}

		async function missionHog(manifest, file) {
			const key = 'mission-hog:' + manifest.slug + ':' + file.name;
			if (!hogs.has(key))
				hogs.set(key, fetchFile(file.url).then(parseHog));
			return hogs.get(key);
		}

		function levelFiles(files) {
			return (files || []).filter(function (f) { return f && typeof f.name === 'string' && /\.(rdl|rl2|sl2|sdl)$/i.test(f.name); });
		}

		async function loadMission(slug, level, game) {
			const manifest = await missionManifest(slug);
			const files = Array.isArray(manifest.files) ? manifest.files : [];
			const descEntry = files.find(function (f) { return new RegExp('^' + slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.(mn2|msn)$', 'i').test(f.name); }) ||
				files.find(function (f) { return /\.(mn2|msn)$/i.test(f.name); });
			let names = [];
			if (descEntry) {
				try {
					const text = await fetchFile(descEntry.url);
					names = parseDescriptor(text).levels;
				} catch (e) { /* fall back to the level files */ }
			}
			const wanted = names[level - 1] || '';
			const lowers = levelFiles(files);
			let chosen = wanted && lowers.find(function (f) { return f.name.toLowerCase() === wanted.toLowerCase(); });
			if (!chosen && !wanted && lowers.length)
				chosen = lowers.sort(function (a, b) { return a.name.localeCompare(b.name); })[level - 1] || lowers[0];
			if (chosen)
				return {bytes: await fetchFile(chosen.url), name: chosen.name, source: 'catalog'};
			const hogsInMission = files.filter(function (f) { return /\.hog$/i.test(f.name); });
			const hogNames = wanted ? [wanted] : [];
			for (const file of hogsInMission) {
				const hog = await missionHog(manifest, file);
				const candidates = hogNames.concat(hogNames.length ? [] : hog.order.filter(function (e) {
					return /\.(rdl|rl2|sl2|sdl)$/i.test(e.name);
				}).map(function (e) { return e.name; }));
				for (const candidate of candidates) {
					const bytes = hogEntry(hog, candidate);
					if (bytes)
						return {bytes: bytes, name: candidate, source: 'mission hog'};
				}
				if (!wanted && !lowers.length) {
					const first = hog.order.find(function (e) { return /\.(rdl|rl2|sl2|sdl)$/i.test(e.name); });
					if (first)
						return {bytes: first.data, name: first.name, source: 'mission hog'};
				}
			}
			throw fail('this mission has no level data for level ' + level);
		}

		async function loadStock(game, level) {
			const hogName = stockGameHog(game);
			const bytes = await localFile(hogName);
			if (!bytes)
				throw fail('Load your retail ' + (game === 'd1' ? 'Descent 1' : 'Descent 2') + ' game data to preview the built-in campaign.');
			let hog;
			try {
				hog = parseHog(bytes);
			} catch (e) {
				throw fail('Your installed ' + hogName + ' is not a valid HOG file.');
			}
			let candidate = stockLevelName(game, level);
			let levelBytes = hogEntry(hog, candidate);
			if (!levelBytes && game === 'd2') {
				const descriptor = hogEntry(hog, 'd2.mn2') || hogEntry(hog, 'descent2.mn2');
				if (descriptor) {
					const names = parseDescriptor(descriptor).levels;
					candidate = names[level - 1] || candidate;
					levelBytes = hogEntry(hog, candidate);
				}
			}
			if (!levelBytes) {
				// Some installs name levels differently; pick the level files in
				// directory order as a last resort.
				const all = hog.order.filter(function (e) { return /\.(rdl|rl2|sl2|sdl)$/i.test(e.name); });
				const other = all[level - 1];
				if (other) {
					candidate = other.name;
					levelBytes = other.data;
				}
			}
			if (!levelBytes)
				throw fail('level ' + level + ' is not in your installed game data.');
			return {bytes: levelBytes, name: candidate, source: 'installed game data'};
		}

		async function load(request) {
			const game = request.game === 'd1' ? 'd1' : 'd2';
			const level = Math.max(1, Math.min(255, Number(request.level) || 1));
			const mission = String(request.mission || '');
			const key = game + '|' + mission + '|' + level;
			if (levels.has(key))
				return levels.get(key);
			const promise = (async function () {
				const found = mission ? await loadMission(mission, level, game) : await loadStock(game, level);
				const parsed = parseLevel(found.bytes, {game: game, name: found.name});
				parsed.source = found.source;
				return parsed;
			})();
			levels.set(key, promise);
			if (levels.size > 16)
				levels.delete(levels.keys().next().value);
			try {
				return await promise;
			} catch (e) {
				levels.delete(key);
				throw e;
			}
		}

		return {
			load: load,
			manifest: missionManifest,
			invalidate: function () {
				levels.clear();
				hogs.clear();
				fileCache.clear();
				dataCache.clear();
			},
			cacheSizes: function () {
				return {levels: levels.size, downloads: fileCache.size};
			},
		};
	}

	const api = {
		LIMITS: LIMITS,
		parseHog: parseHog,
		hogEntry: hogEntry,
		hogNames: hogNames,
		parseDescriptor: parseDescriptor,
		decodeText: decodeText,
		parseLevel: parseLevel,
		stockLevelName: stockLevelName,
		stockGameHog: stockGameHog,
		powerupInfo: powerupInfo,
		summarizePowerups: summarizePowerups,
		readDataFile: readDataFile,
		createLevelLoader: createLevelLoader,
		OBJECT_TYPE_NAMES: OBJECT_TYPE_NAMES,
		SEGMENT_EXIT: SEGMENT_EXIT,
		SEGMENT_NONE: SEGMENT_NONE,
		WALL_NONE: WALL_NONE,
	};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxMapParser = api;
}(typeof window !== 'undefined' ? window : globalThis));
