/* Mutable Descent mine and edit history. Coordinates and UVLs are in game
 * units. Segment staticLight uses the parser's raw 16.16 representation. */
(function (root) {
	'use strict';

	const SIDE_VERTS = Object.freeze([
		[7, 6, 2, 3], [0, 4, 7, 3], [0, 1, 5, 4],
		[2, 6, 5, 1], [4, 5, 6, 7], [3, 2, 1, 0],
	].map(Object.freeze));
	const OPPOSITE = [2, 3, 0, 1, 5, 4];
	// Local vertex partners across each pair of opposite faces.
	const ACROSS = [
		[3, 2, 1, 0, 7, 6, 5, 4],
		[1, 0, 3, 2, 5, 4, 7, 6],
		[4, 5, 6, 7, 0, 1, 2, 3],
	];
	const SEGMENT_NONE = 0xffff;
	const SEGMENT_EXIT = 0xfffe;
	const WALL_NONE = 0xffff;
	const WALL_BLASTABLE = 1;
	const WALL_DOOR = 2;
	const WALL_ILLUSION = 3;
	const WALL_OPEN = 4;
	const WALL_CLOSED = 5;
	const WALL_OVERLAY = 6;
	const WALL_CLOAKED = 7;
	const WALL_KEYS = Object.freeze({none: 1, blue: 2, red: 4, gold: 8});
	const WALL_FLAGS = Object.freeze({blasted: 1, door_opened: 2, door_locked: 8, door_auto: 16, illusion_off: 32});
	const WALL_HPS = 100 * 65536;
	const FORCEFIELD_TEXTURE = 432;
	// Retail wall clip 1 is the standard door and clip 6 is the blastable wall.
	// Each entry records clip frame 0 and whether the clip uses the base texture.
	const WALL_CLIPS = Object.freeze({
		d1: Object.freeze({
			door: Object.freeze({clip: 1, frame: 376, tmap1: false}),
			blastable: Object.freeze({clip: 6, frame: 419, tmap1: true}),
		}),
		d2: Object.freeze({
			door: Object.freeze({clip: 1, frame: 440, tmap1: false}),
			blastable: Object.freeze({clip: 6, frame: 483, tmap1: true}),
		}),
	});
	const WALL_OPTIONS = Object.freeze([
		Object.freeze({id: 'none', label: 'No wall'}),
		Object.freeze({id: 'door', label: 'Door'}),
		Object.freeze({id: 'blastable', label: 'Blastable wall'}),
		Object.freeze({id: 'illusion', label: 'Illusion wall'}),
		Object.freeze({id: 'grate', label: 'Grate / Transparent wall'}),
		Object.freeze({id: 'forcefield', label: 'Forcefield (D2)', games: Object.freeze(['d2'])}),
	]);
	const WALL_KIND_LABELS = Object.freeze({
		blastable: 'Blastable wall', illusion: 'Illusion wall', grate: 'Grate / transparent wall',
		forcefield: 'Forcefield', open: 'Open wall', overlay: 'Overlay wall', cloaked: 'Cloaked wall',
	});
	const WALL_KEY_LABELS = Object.freeze({none: '', blue: 'Blue Key', red: 'Red Key', gold: 'Gold Key'});
	const EMPTY_TEXTURES = Object.freeze({d1: 289, d2: 302});
	function emptyTextureIndex(game) {
		checkGame(game);
		return EMPTY_TEXTURES[game];
	}
	const TRIGGER_KINDS = Object.freeze([
		Object.freeze({id: 'open_door', label: 'Open Door', d1: true, d2: true, d1Flag: 1, d2Type: 0}),
		Object.freeze({id: 'close_door', label: 'Close Door', d1: false, d2: true, d2Type: 1}),
		Object.freeze({id: 'matcen', label: 'Activate Matcen', d1: true, d2: true, d1Flag: 64, d2Type: 2}),
		Object.freeze({id: 'normal_exit', label: 'Normal Exit', d1: true, d2: true, d1Flag: 8, d2Type: 3}),
		Object.freeze({id: 'secret_exit', label: 'Secret Exit', d1: true, d2: true, d1Flag: 256, d2Type: 4}),
		Object.freeze({id: 'illusion_off', label: 'Illusion Off', d1: true, d2: true, d1Flag: 128, d2Type: 5}),
		Object.freeze({id: 'illusion_on', label: 'Illusion On', d1: true, d2: true, d1Flag: 512, d2Type: 6}),
		Object.freeze({id: 'unlock_door', label: 'Unlock Door', d1: false, d2: true, d2Type: 7}),
		Object.freeze({id: 'lock_door', label: 'Lock Door', d1: false, d2: true, d2Type: 8}),
		Object.freeze({id: 'open_wall', label: 'Open Wall / Forcefield', d1: false, d2: true, d2Type: 9}),
		Object.freeze({id: 'close_wall', label: 'Close Wall / Forcefield', d1: false, d2: true, d2Type: 10}),
		Object.freeze({id: 'illusory_wall', label: 'Make Wall Illusory', d1: false, d2: true, d2Type: 11}),
		Object.freeze({id: 'light_off', label: 'Light Off', d1: false, d2: true, d2Type: 12}),
		Object.freeze({id: 'light_on', label: 'Light On', d1: false, d2: true, d2Type: 13}),
	]);
	const TRIGGER_KIND_BY_ID = new Map(TRIGGER_KINDS.map(kind => [kind.id, kind]));
	const TRIGGER_NO_ACTION = 0xff;
	const SLOT_REFLECTIONS = Object.freeze({
		x: Object.freeze([3, 2, 1, 0, 7, 6, 5, 4]),
		y: Object.freeze([1, 0, 3, 2, 5, 4, 7, 6]),
		z: Object.freeze([4, 5, 6, 7, 0, 1, 2, 3]),
	});
	const PREFAB_OPTIONS = Object.freeze([
		Object.freeze({id: 'arena', label: 'Arena'}),
		Object.freeze({id: 'energy', label: 'Energy Room'}),
		Object.freeze({id: 'ctfBlue', label: 'Blue CTF Base'}),
		Object.freeze({id: 'ctfRed', label: 'Red CTF Base'}),
	]);
	const HISTORY_LIMIT = 100;
	const FIX = 65536;
	const AXES = ['x', 'y', 'z'];
	const POSITIVE_SIDE = [2, 1, 4];
	const SPECIALS = [
		[0, 'None'], [1, 'Energy Center (Fuelcen)', [1, .75, .19]],
		[2, 'Repair Center', [.28, .89, .52]], [3, 'Reactor (Controlcen)', [.95, .28, .25]],
		[4, 'Robot Maker (Matcen)', [.55, .42, .95]],
		[5, 'Goal Blue', [.23, .53, 1]], [6, 'Goal Red', [1, .29, .62]],
	];
	const isStart = object => object.type === 4 || object.type === 14;
	const FIELDS = ['game', 'name', 'anarchyOnly', 'version', 'gameVersion', 'vertices', 'segments',
		'objects', 'walls', 'triggers', 'reactorLinks', 'matcens', 'lightIndices', 'deltaLights',
		'flickeringLights', 'palette', 'reactorTime', 'reactorStrength', 'secretReturn', 'pofNames'];

	function clone(value) {
		return JSON.parse(JSON.stringify(value));
	}

	function vector(x, y, z) { return {x, y, z}; }
	function sub(a, b) { return vector(a.x - b.x, a.y - b.y, a.z - b.z); }
	function cross(a, b) { return vector(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x); }
	function dot(a, b) { return a.x * b.x + a.y * b.y + a.z * b.z; }
	const fixed = value => {
		const rounded = Math.round(value * FIX) / FIX;
		return rounded === 0 ? 0 : rounded;
	};
	const midpoint = (a, b) => (a + b) / 2;

	function selectionIndices(mine, selection, kind = selection?.mode) {
		if (kind === 'cubes') {
			if (!Array.isArray(selection?.segments))
				return [];
			const verts = new Set();
			for (const segIdx of selection.segments) {
				const segment = mine.segments[segIdx];
				if (!segment)
					continue;
				for (const index of segment.verts)
					verts.add(index);
			}
			return [...verts];
		}
		const segment = mine.segments[selection?.segment];
		if (!segment || !['cube', 'side', 'edge', 'vertex'].includes(kind))
			return [];
		const indices = kind === 'cube' ? segment.verts
			: kind === 'side' ? SIDE_VERTS[selection.side]?.map(slot => segment.verts[slot])
			: kind === 'edge' ? selection.edge : [selection.vertex];
		return indices?.every(index => segment.verts.includes(index)) ? [...new Set(indices)] : [];
	}

	function identity() {
		return {rvec: vector(1, 0, 0), uvec: vector(0, 1, 0), fvec: vector(0, 0, 1)};
	}

	function center(points) {
		return vector(...AXES.map(axis => points.reduce((sum, point) => sum + point[axis], 0) / points.length));
	}

	function unit(point) {
		const length = Math.hypot(point.x, point.y, point.z);
		return vector(point.x / length, point.y / length, point.z / length);
	}

	function defaultSide() {
		return {tmap: 1, tmap2: 0xffff, wall: WALL_NONE, portal: false,
			uvls: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => ({u, v, l: 0.75}))};
	}

	function newSegment(verts) {
		return {verts, children: Array(6).fill(SEGMENT_NONE), sides: Array.from({length: 6}, defaultSide),
			special: 0, matcen: 0xff, value: -1, staticLight: FIX / 2, flags: 0};
	}

	function checkGame(game) {
		if (game !== 'd1' && game !== 'd2')
			throw new RangeError('Expected game d1 or d2');
	}

	function missingSegment(index) {
		return index === SEGMENT_NONE || index === SEGMENT_EXIT;
	}

	function checkedIndex(index, length) {
		return Number.isInteger(index) && index >= 0 && index < length;
	}

	function isForcefieldSide(mine, side) {
		if (!side || mine.game !== 'd2')
			return false;
		const base = side.tmap & 0x3fff;
		const overlay = side.tmap2 !== undefined && side.tmap2 !== 0xffff ? side.tmap2 & 0x3fff : 0xffff;
		return base === FORCEFIELD_TEXTURE || overlay === FORCEFIELD_TEXTURE;
	}

	function wallKind(mine, wall, side) {
		if (!wall)
			return 'none';
		switch (wall.type) {
		case WALL_DOOR: return 'door';
		case WALL_BLASTABLE: return 'blastable';
		case WALL_ILLUSION: return 'illusion';
		case WALL_CLOSED: return isForcefieldSide(mine, side) ? 'forcefield' : 'grate';
		case WALL_OPEN: return 'open';
		case WALL_OVERLAY: return 'overlay';
		case WALL_CLOAKED: return 'cloaked';
		default: return 'type' + wall.type;
		}
	}

	function wallLabel(mine, wall, side) {
		if (!wall)
			return 'No wall';
		const kind = wallKind(mine, wall, side);
		if (kind === 'door') {
			const key = Object.keys(WALL_KEYS).find(name => WALL_KEYS[name] === wall.keys);
			let label = key && key !== 'none' ? 'Door (' + WALL_KEY_LABELS[key] + ')' : 'Door';
			const notes = [];
			if (wall.flags & WALL_FLAGS.door_locked)
				notes.push('Locked');
			if (!(wall.flags & WALL_FLAGS.door_auto))
				notes.push('Manual');
			return notes.length ? label + ' · ' + notes.join(' · ') : label;
		}
		return WALL_KIND_LABELS[kind] || WALL_OPTIONS.find(option => option.id === kind)?.label ||
			'Wall type ' + wall.type;
	}

	function wallInfo(mine, wall, side) {
		const kind = wallKind(mine, wall, side);
		const key = wall ? Object.keys(WALL_KEYS).find(name => WALL_KEYS[name] === wall.keys) || 'none' : 'none';
		return {kind, label: wallLabel(mine, wall, side), key,
			auto: !!wall && !!(wall.flags & WALL_FLAGS.door_auto),
			locked: !!wall && !!(wall.flags & WALL_FLAGS.door_locked),
			wall: wall || null};
	}

	function triggerKindOf(game, trigger) {
		if (game === 'd2')
			return TRIGGER_KINDS.find(entry => entry.d2 && entry.d2Type === trigger.type)?.id || 'open_door';
		const flags = trigger.flags || 0;
		const kind = TRIGGER_KINDS.find(entry => entry.d1 && entry.d1Flag && (flags & entry.d1Flag));
		return kind?.id || 'open_door';
	}

	function triggerLabel(game, trigger) {
		const kind = triggerKindOf(game, trigger);
		return TRIGGER_KIND_BY_ID.get(kind)?.label || kind;
	}

	function sideCenterPoint(mine, segIdx, sideIdx) {
		const segment = mine.segments[segIdx];
		if (!segment || !checkedIndex(sideIdx, 6))
			return null;
		const points = SIDE_VERTS[sideIdx].map(slot => mine.vertices[segment.verts[slot]]);
		return vector(
			points.reduce((sum, point) => sum + point.x, 0) / 4,
			points.reduce((sum, point) => sum + point.y, 0) / 4,
			points.reduce((sum, point) => sum + point.z, 0) / 4);
	}

	const CUBE_SIDE_REMAPS = new Map();
	function cubeSideRemap(axis) {
		if (CUBE_SIDE_REMAPS.has(axis))
			return CUBE_SIDE_REMAPS.get(axis);
		const permutation = SLOT_REFLECTIONS[axis];
		const remap = SIDE_VERTS.map((slots, oldSide) => {
			const mapped = slots.map(slot => permutation[slot]);
			const newSide = SIDE_VERTS.findIndex(candidate =>
				candidate.length === 4 && candidate.every(slot => mapped.includes(slot)));
			if (newSide < 0)
				throw new Error('Invalid mirror symmetry.');
			return {newSide, cornerOrder: mapped.map(slot => SIDE_VERTS[newSide].indexOf(slot))};
		});
		CUBE_SIDE_REMAPS.set(axis, remap);
		return remap;
	}

	function cleanUV(value) {
		return Math.abs(value) < 1e-9 ? 0 : Math.round(value * 1e6) / 1e6;
	}

	function ensureSideUvls(side) {
		if (side.uvls.length !== 4)
			side.uvls = defaultSide().uvls;
	}

	// Fit an affine UV mapping over a face's plane.  This is exact for planar parallelograms (including the
	// default 0..1 face mapping) and a least-squares fit for slightly non-planar quads.
	function planeUVFit(points, uvls) {
		const origin = points[0];
		const edgeX = sub(points[1], origin);
		const edgeZ = sub(points[3], origin);
		const lengthX = Math.hypot(edgeX.x, edgeX.y, edgeX.z);
		if (lengthX < 1e-9)
			throw new Error('Face has no usable UV mapping.');
		const axisX = vector(edgeX.x / lengthX, edgeX.y / lengthX, edgeX.z / lengthX);
		const normalRaw = cross(edgeX, edgeZ);
		const normalLength = Math.hypot(normalRaw.x, normalRaw.y, normalRaw.z);
		if (normalLength < 1e-9)
			throw new Error('Face has no usable UV mapping.');
		const normal = vector(normalRaw.x / normalLength, normalRaw.y / normalLength, normalRaw.z / normalLength);
		const axisY = unit(cross(normal, axisX));
		const coords = points.map(point => {
			const offset = sub(point, origin);
			return {x: dot(offset, axisX), y: dot(offset, axisY)};
		});
		let sxx = 0, sxy = 0, sx = 0, syy = 0, sy = 0, su = 0, sv = 0, sxu = 0, syu = 0, sxv = 0, syv = 0;
		for (let i = 0; i < coords.length; i++) {
			const {x, y} = coords[i];
			sxx += x * x;
			sxy += x * y;
			sx += x;
			syy += y * y;
			sy += y;
			su += uvls[i].u;
			sv += uvls[i].v;
			sxu += x * uvls[i].u;
			syu += y * uvls[i].u;
			sxv += x * uvls[i].v;
			syv += y * uvls[i].v;
		}
		const matrix = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, coords.length]];
		const solve = values => {
			const rows = matrix.map((row, index) => [...row, values[index]]);
			for (let column = 0; column < 3; column++) {
				let pivot = column;
				for (let row = column + 1; row < 3; row++)
					if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column]))
						pivot = row;
				if (Math.abs(rows[pivot][column]) < 1e-12)
					throw new Error('Face has no usable UV mapping.');
				[rows[column], rows[pivot]] = [rows[pivot], rows[column]];
				const divisor = rows[column][column];
				for (let k = column; k < 4; k++)
					rows[column][k] /= divisor;
				for (let row = 0; row < 3; row++) {
					if (row === column)
						continue;
					const factor = rows[row][column];
					for (let k = column; k < 4; k++)
						rows[row][k] -= factor * rows[column][k];
				}
			}
			return rows.map(row => row[3]);
		};
		const [a, b, c] = solve([sxu, syu, su]);
		const [d, e, f] = solve([sxv, syv, sv]);
		return {
			normal,
			project(point) {
				const offset = sub(point, origin);
				return {x: dot(offset, axisX), y: dot(offset, axisY)};
			},
			evaluate(coord) {
				return {u: a * coord.x + b * coord.y + c, v: d * coord.x + e * coord.y + f};
			},
		};
	}

	// Engine quads wind inward. For a convex, nonplanar quad, only one
	// diagonal gives two supporting triangles for the whole segment.
	function convex(points, probe) {
		if (points.some(p => !p || ![p.x, p.y, p.z].every(Number.isFinite)))
			return false;
		const origin = points[0];
		let volume = 0;
		for (const quad of SIDE_VERTS) {
			function triangle(a, b, c) {
				const normal = cross(sub(points[c], points[a]), sub(points[b], points[a]));
				const area = Math.hypot(normal.x, normal.y, normal.z);
				if (area === 0 || points.some(p => dot(normal, sub(p, points[a])) > 1e-8 * area))
					return null;
				return {volume: dot(sub(points[a], origin), normal),
					contains: !probe || dot(normal, sub(probe, points[a])) <= 1e-8 * area};
			}
			const [a, b, c, d] = quad;
			const splits = [[triangle(a, b, c), triangle(a, c, d)],
				[triangle(a, b, d), triangle(b, c, d)]];
			const valid = splits.find(pair => pair.every(value => value !== null));
			if (!valid || !valid.every(triangle => triangle.contains))
				return false;
			volume += valid[0].volume + valid[1].volume;
		}
		return volume > 0;
	}

	class Mine {
		constructor(game) {
			checkGame(game);
			this.game = game;
			this.name = 'New Mine';
			this.anarchyOnly = true;
			this.version = game === 'd1' ? 1 : 8;
			this.gameVersion = game === 'd1' ? 25 : 32;
			this.palette = 'groupa.256';
			this.reactorTime = 30;
			this.reactorStrength = -1;
			this.secretReturn = {segnum: 0, ...identity()};
			for (const field of ['vertices', 'segments', 'objects', 'walls', 'triggers', 'reactorLinks',
				'matcens', 'lightIndices', 'deltaLights', 'flickeringLights', 'pofNames'])
				this[field] = [];
			this._undo = [];
			this._redo = [];
			this._revision = 0;
			this._savedRevision = 0;
			this._nextRevision = 1;
		}

		get dirty() { return this._revision !== this._savedRevision; }
		set dirty(value) {
			if (!value)
				this._savedRevision = this._revision;
			else if (!this.dirty)
				this._revision = this._nextRevision++;
		}

		sessionState() {
			return {...Object.fromEntries(FIELDS.map(field => [field, this[field]])), dirty: this.dirty};
		}

		static fromSession(state) {
			const mine = new Mine(state.game);
			for (const field of FIELDS) {
				const value = state[field];
				const initial = mine[field];
				if (Array.isArray(initial) ? !Array.isArray(value)
					: typeof value !== typeof initial || value === null ||
						(typeof value === 'number' && !Number.isFinite(value)))
					throw new Error('Invalid saved mine field: ' + field);
				mine[field] = value;
			}
			const validPoint = point => point && AXES.every(axis => Number.isFinite(point[axis]));
			if (typeof state.dirty !== 'boolean' || !mine.vertices.every(validPoint) ||
				!mine.segments.every(segment => segment && Array.isArray(segment.verts) &&
					segment.verts.length === 8 && segment.verts.every(index => Number.isInteger(index) && mine.vertices[index]) &&
					Array.isArray(segment.children) && segment.children.length === 6 &&
					Array.isArray(segment.sides) && segment.sides.length === 6 && segment.sides.every(side => side &&
						Array.isArray(side.uvls) && (side.uvls.length === 4 || (side.portal && !side.uvls.length)) &&
						side.uvls.every(uvl => uvl && ['u', 'v', 'l'].every(key => Number.isFinite(uvl[key]))))) ||
				!mine.objects.every(object => object && validPoint(object.pos) &&
					['rvec', 'uvec', 'fvec'].every(axis => validPoint(object.orient?.[axis]))))
				throw new Error('Invalid saved mine geometry.');
			mine.dirty = state.dirty;
			return mine;
		}

		_snapshot() {
			const state = {};
			for (const field of FIELDS)
				state[field] = this[field];
			return {state: clone(state), revision: this._revision};
		}

		// Call before editing public fields directly. Topology methods record
		// their own snapshots only once they have validated the operation.
		pushSnapshot() {
			this._undo.push(this._snapshot());
			if (this._undo.length > HISTORY_LIMIT)
				this._undo.shift();
			this._redo.length = 0;
			this._revision = this._nextRevision++;
		}

		_restore(from, to) {
			if (!from.length)
				return false;
			to.push(this._snapshot());
			const {state, revision} = from.pop();
			Object.assign(this, state);
			this._revision = revision;
			return true;
		}

		undo() { return this._restore(this._undo, this._redo); }
		redo() { return this._restore(this._redo, this._undo); }

		checkConvexity(segIdx) {
			const segment = this.segments[segIdx];
			return !!segment && new Set(segment.verts).size === 8
				&& convex(segment.verts.map(index => this.vertices[index]));
		}

		validateGeometry() {
			return this.segments.flatMap((_, index) => this.checkConvexity(index) ? [] : [index]);
		}

		checklist(inverted = this.validateGeometry()) {
			return {starts: this.objects.filter(isStart).length,
				reactors: this.objects.filter(object => object.type === 9).length, inverted,
				name: this.name, anarchyOnly: this.anarchyOnly};
		}

		setSegmentSpecial(segnum, special) {
			const segment = this.segments[segnum];
			if (!segment || !SPECIALS.some(([id]) => id === special) || (this.game === 'd1' && special > 4))
				throw new Error('Choose a special segment type supported by this game.');
			if (segment.special === special)
				return;
			this.pushSnapshot();
			if (segment.special === 4) {
				const indices = new Map();
				this.matcens = this.matcens.filter((record, index) => {
					if (record.segnum === segnum)
						return false;
					indices.set(index, indices.size);
					return true;
				});
				for (const cube of this.segments)
					cube.matcen = indices.get(cube.matcen) ?? 0xff;
			}
			Object.assign(segment, {special, value: -1, matcen: 0xff});
			if (special === 4) {
				segment.matcen = this.matcens.length;
				this.matcens.push({robots: this.game === 'd1' ? [0] : [0, 0], segnum, station: 0xff});
			}
		}

		_wallPair(segIdx, sideIdx) {
			const source = this._side(segIdx, sideIdx);
			const neighbor = source.children[sideIdx];
			if (!checkedIndex(neighbor, this.segments.length))
				throw new Error('Walls can only be placed on a connected face between two cubes.');
			let opposite;
			try {
				opposite = this._reciprocal(segIdx, sideIdx);
			} catch {
				throw new Error('The connected face has no matching reciprocal side.');
			}
			return {neighbor, opposite};
		}

		_wallFields(kind, options, existing) {
			const clips = WALL_CLIPS[this.game];
			if (kind === 'door') {
				const currentKey = existing ? Object.keys(WALL_KEYS).find(name => WALL_KEYS[name] === existing.keys) : null;
				const keyOption = options.key ?? currentKey ?? 'none';
				const keys = typeof keyOption === 'number' ? keyOption : WALL_KEYS[keyOption];
				if (!Object.values(WALL_KEYS).includes(keys))
					throw new RangeError('Choose a valid door key: none, blue, red or gold.');
				const auto = options.auto ?? (existing ? !!(existing.flags & WALL_FLAGS.door_auto) : true);
				const locked = options.locked ?? (existing ? !!(existing.flags & WALL_FLAGS.door_locked) : false);
				return {type: WALL_DOOR, clip: clips.door.clip, hps: 0,
					flags: (auto ? WALL_FLAGS.door_auto : 0) | (locked ? WALL_FLAGS.door_locked : 0),
					keys, texture: {tmap1: clips.door.tmap1, frame: clips.door.frame}};
			}
			if (kind === 'blastable')
				return {type: WALL_BLASTABLE, clip: clips.blastable.clip, hps: WALL_HPS, flags: 0, keys: WALL_KEYS.none,
					texture: {tmap1: clips.blastable.tmap1, frame: clips.blastable.frame}};
			if (kind === 'illusion')
				return {type: WALL_ILLUSION, clip: 0xff, hps: 0, flags: 0, keys: WALL_KEYS.none, texture: {clearOverlay: true}};
			if (kind === 'grate')
				return {type: WALL_CLOSED, clip: 0xff, hps: 0, flags: 0, keys: WALL_KEYS.none, texture: {clearOverlay: true}};
			if (kind === 'forcefield') {
				if (this.game !== 'd2')
					throw new Error('Forcefields are only available in Descent 2.');
				return {type: WALL_CLOSED, clip: 0xff, hps: 0, flags: 0, keys: WALL_KEYS.none,
					texture: {tmap: FORCEFIELD_TEXTURE}};
			}
			throw new RangeError('Choose a supported wall type.');
		}

		wallInfo(segIdx, sideIdx) {
			const segment = this._side(segIdx, sideIdx);
			const side = segment.sides[sideIdx];
			const wall = checkedIndex(side.wall, this.walls.length) ? this.walls[side.wall] : null;
			return wallInfo(this, wall, side);
		}

		setWall(segIdx, sideIdx, kind, options = {}) {
			if (kind === 'none')
				return this.removeWall(segIdx, sideIdx);
			const {neighbor, opposite} = this._wallPair(segIdx, sideIdx);
			const targets = [
				{segnum: segIdx, sidenum: sideIdx, segment: this.segments[segIdx]},
				{segnum: neighbor, sidenum: opposite, segment: this.segments[neighbor]},
			];
			const existing = targets.map(target => {
				const ref = target.segment.sides[target.sidenum].wall;
				return checkedIndex(ref, this.walls.length) ? this.walls[ref] : null;
			});
			const fields = this._wallFields(kind, options, existing[0]?.type === WALL_DOOR ? existing[0] : null);
			const wasForcefield = existing.some((wall, index) =>
				wall && wallKind(this, wall, targets[index].segment.sides[targets[index].sidenum]) === 'forcefield');
			const reuse = [null, null];
			const used = new Set();
			existing.forEach((wall, index) => {
				if (!wall)
					return;
				const ref = targets[index].segment.sides[targets[index].sidenum].wall;
				if (!used.has(ref)) {
					reuse[index] = ref;
					used.add(ref);
				}
			});
			const newCount = reuse.filter(index => index === null).length;
			if (this.walls.length + newCount > 255)
				throw new Error('The mine is at the 255-wall limit.');
			const records = targets.map((target, index) => {
				const previous = existing[index] || {};
				return {
					index: reuse[index], segnum: target.segnum, sidenum: target.sidenum,
					type: fields.type, flags: fields.flags, state: 0, hps: fields.hps,
					linkedWall: previous.linkedWall ?? WALL_NONE, trigger: previous.trigger ?? 0xff,
					clip: fields.clip, keys: fields.keys,
					controllingTrigger: previous.controllingTrigger ?? 0xff, cloak: previous.cloak ?? 0,
				};
			});
			const textureMatches = target => {
				const side = target.segment.sides[target.sidenum];
				const texture = fields.texture;
				if (texture.tmap !== undefined)
					return side.tmap === texture.tmap && side.tmap2 === 0xffff;
				if (texture.clearOverlay)
					return side.tmap2 === 0xffff && !(this.game === 'd2' && side.tmap === FORCEFIELD_TEXTURE);
				if (texture.tmap1)
					return side.tmap === texture.frame && side.tmap2 === 0xffff;
				return side.tmap2 === texture.frame;
			};
			const recordKeys = ['segnum', 'sidenum', 'type', 'flags', 'state', 'hps', 'linkedWall', 'trigger',
				'clip', 'keys', 'controllingTrigger', 'cloak'];
			const recordMatches = (index, record) => {
				const previous = this.walls[index];
				return previous && recordKeys.every(key => previous[key] === record[key]);
			};
			const unchanged = targets.every((target, index) =>
				reuse[index] !== null && recordMatches(reuse[index], records[index]) &&
				target.segment.sides[target.sidenum].wall === reuse[index] && textureMatches(target) &&
				target.segment.sides[target.sidenum].uvls.length === 4);
			if (unchanged)
				return false;
			this.pushSnapshot();
			targets.forEach((target, index) => {
				let wallIndex = reuse[index];
				if (wallIndex === null) {
					wallIndex = this.walls.length;
					this.walls.push({...records[index], index: wallIndex});
				} else {
					this.walls[wallIndex] = {...records[index], index: wallIndex};
				}
				target.segment.sides[target.sidenum].wall = wallIndex;
				const side = target.segment.sides[target.sidenum];
				ensureSideUvls(side);
				const texture = fields.texture;
				if (wasForcefield && kind !== 'forcefield' && texture.tmap === undefined &&
					!texture.tmap1 && side.tmap === FORCEFIELD_TEXTURE)
					side.tmap = 1;
				if (texture.tmap !== undefined) {
					side.tmap = texture.tmap;
					side.tmap2 = 0xffff;
				} else if (texture.tmap1) {
					side.tmap = texture.frame;
					side.tmap2 = 0xffff;
				} else if (texture.frame !== undefined) {
					side.tmap2 = texture.frame;
				} else if (texture.clearOverlay) {
					side.tmap2 = 0xffff;
				}
			});
			return true;
		}

		removeWall(segIdx, sideIdx) {
			const {neighbor, opposite} = this._wallPair(segIdx, sideIdx);
			const targets = [
				{segnum: segIdx, sidenum: sideIdx, segment: this.segments[segIdx]},
				{segnum: neighbor, sidenum: opposite, segment: this.segments[neighbor]},
			];
			const removed = new Set();
			const resetTextures = [];
			for (const target of targets) {
				const side = target.segment.sides[target.sidenum];
				const ref = side.wall;
				if (!checkedIndex(ref, this.walls.length))
					continue;
				removed.add(ref);
				if (wallKind(this, this.walls[ref], side) === 'forcefield')
					resetTextures.push({side, tmap: side.tmap === FORCEFIELD_TEXTURE,
						tmap2: side.tmap2 !== undefined && side.tmap2 !== 0xffff &&
							(side.tmap2 & 0x3fff) === FORCEFIELD_TEXTURE});
			}
			if (!removed.size) {
				if (!targets.some(target => target.segment.sides[target.sidenum].wall !== WALL_NONE))
					return false;
				this.pushSnapshot();
				targets.forEach(target => { target.segment.sides[target.sidenum].wall = WALL_NONE; });
				return true;
			}
			const remap = new Map();
			const walls = [];
			this.walls.forEach((wall, index) => {
				if (removed.has(index))
					return;
				remap.set(index, walls.length);
				walls.push({...wall, index: walls.length});
			});
			for (const wall of walls) {
				if (wall.linkedWall !== undefined && wall.linkedWall !== WALL_NONE)
					wall.linkedWall = remap.get(wall.linkedWall) ?? WALL_NONE;
			}
			const removedSides = new Set(targets.map(target => target.segnum + ':' + target.sidenum));
			const keepsLink = link => !link || !removedSides.has(link.segnum + ':' + link.sidenum);
			const triggers = this.triggers.map(trigger => ({
				...trigger, links: (trigger.links || []).filter(keepsLink),
			}));
			const reactorLinks = this.reactorLinks.filter(keepsLink);
			this.pushSnapshot();
			this.walls = walls;
			this.triggers = triggers;
			this.reactorLinks = reactorLinks;
			for (const segment of this.segments)
				segment.sides.forEach(side => {
					if (side.wall !== WALL_NONE)
						side.wall = remap.get(side.wall) ?? WALL_NONE;
				});
			for (const {side, tmap, tmap2} of resetTextures) {
				if (tmap)
					side.tmap = 1;
				if (tmap2)
					side.tmap2 = 0xffff;
			}
			return true;
		}

		_texturedSide(segIdx, sideIdx) {
			const segment = this._side(segIdx, sideIdx);
			const side = segment.sides[sideIdx];
			if (!missingSegment(segment.children[sideIdx]) && side.wall === WALL_NONE)
				throw new Error('Open portals have no visible texture; add a wall or choose an outer side.');
			return {segment, side};
		}

		_paintTextureValue(layer, texture) {
			if (layer !== 'primary' && layer !== 'secondary')
				throw new RangeError('Choose the primary or secondary texture layer.');
			let value = texture;
			if (layer === 'secondary' && (value === null || value === 0xffff))
				value = null;
			if (value !== null && (!Number.isInteger(value) || value < 0 || value > 0x3fff))
				throw new RangeError('Texture numbers must be integers from 0 to 16383.');
			if (layer === 'primary' && value === null)
				throw new RangeError('Choose a texture number for the primary layer.');
			return value;
		}

		_textureAssignment(side, layer, value) {
			const rotation = layer === 'secondary' && side.tmap2 !== undefined && side.tmap2 !== 0xffff
				? side.tmap2 & 0xc000 : 0;
			const next = layer === 'primary' ? value : value === null ? 0xffff : rotation | value;
			const current = layer === 'primary' ? side.tmap : side.tmap2;
			return {next, current};
		}

		clearTexture(segIdx, sideIdx, layer) {
			if (layer !== 'primary' && layer !== 'secondary')
				throw new RangeError('Choose the primary or secondary texture layer.');
			const {side} = this._texturedSide(segIdx, sideIdx);
			if (layer === 'secondary')
				return this.paintTexture(segIdx, sideIdx, 'secondary', null);
			const empty = EMPTY_TEXTURES[this.game];
			const missingUvls = side.uvls.length !== 4;
			if (!missingUvls && side.tmap === empty)
				return false;
			this.pushSnapshot();
			if (missingUvls)
				side.uvls = defaultSide().uvls;
			side.tmap = empty;
			return true;
		}

		paintTexture(segIdx, sideIdx, layer, texture) {
			const value = this._paintTextureValue(layer, texture);
			const {side} = this._texturedSide(segIdx, sideIdx);
			const {next, current} = this._textureAssignment(side, layer, value);
			const missingUvls = side.uvls.length !== 4;
			if (!missingUvls && current === next)
				return false;
			this.pushSnapshot();
			if (missingUvls)
				side.uvls = defaultSide().uvls;
			if (layer === 'primary')
				side.tmap = next;
			else
				side.tmap2 = next;
			return true;
		}

		paintTextureAll(segIdx, layer, texture) {
			const value = this._paintTextureValue(layer, texture);
			const segment = this._side(segIdx, 0);
			const targets = [];
			segment.sides.forEach((side, sideIdx) => {
				if (!missingSegment(segment.children[sideIdx]) && side.wall === WALL_NONE)
					return;
				const {next, current} = this._textureAssignment(side, layer, value);
				if (side.uvls.length === 4 && current === next)
					return;
				targets.push({side, next});
			});
			if (!targets.length)
				return 0;
			this.pushSnapshot();
			for (const {side, next} of targets) {
				if (side.uvls.length !== 4)
					side.uvls = defaultSide().uvls;
				if (layer === 'primary')
					side.tmap = next;
				else
					side.tmap2 = next;
			}
			return targets.length;
		}

		_transformUV(segIdx, sideIdx, transform) {
			const {side} = this._texturedSide(segIdx, sideIdx);
			const source = side.uvls.length === 4 ? side.uvls : defaultSide().uvls;
			const center = {
				u: source.reduce((sum, uvl) => sum + uvl.u, 0) / source.length,
				v: source.reduce((sum, uvl) => sum + uvl.v, 0) / source.length,
			};
			const next = source.map(uvl => {
				const [u, v] = transform(uvl.u - center.u, uvl.v - center.v);
				return {u: cleanUV(center.u + u), v: cleanUV(center.v + v), l: uvl.l};
			});
			const changed = side.uvls.length !== 4 || next.some((uvl, index) =>
				uvl.u !== side.uvls[index].u || uvl.v !== side.uvls[index].v);
			if (!changed)
				return false;
			this.pushSnapshot();
			side.uvls = next;
			return true;
		}

		rotateUV(segIdx, sideIdx, quarterTurns = 1) {
			if (!Number.isInteger(quarterTurns))
				throw new RangeError('UV rotation must be a whole number of quarter turns.');
			const turns = ((quarterTurns % 4) + 4) % 4;
			if (!turns)
				return false;
			return this._transformUV(segIdx, sideIdx, (u, v) => {
				let x = u, y = v;
				for (let i = 0; i < turns; i++)
					[x, y] = [-y, x];
				return [x, y];
			});
		}

		flipUV(segIdx, sideIdx, axis = 'u') {
			if (axis !== 'u' && axis !== 'v')
				throw new RangeError('UV flips must be along U or V.');
			return this._transformUV(segIdx, sideIdx, (u, v) => axis === 'u' ? [-u, v] : [u, -v]);
		}

		shiftUV(segIdx, sideIdx, du = 0, dv = 0) {
			if (!Number.isFinite(du) || !Number.isFinite(dv))
				throw new RangeError('UV shift values must be finite.');
			if (!du && !dv)
				return false;
			return this._transformUV(segIdx, sideIdx, (u, v) => [u + du, v + dv]);
		}

		adjustUV(segIdx, sideIdx, {shiftU = 0, shiftV = 0, scaleU = 1, scaleV = 1} = {}) {
			if (![shiftU, shiftV, scaleU, scaleV].every(Number.isFinite) || scaleU === 0 || scaleV === 0)
				throw new RangeError('UV shift and scale values must be finite, with non-zero scale.');
			if (!shiftU && !shiftV && scaleU === 1 && scaleV === 1)
				return false;
			return this._transformUV(segIdx, sideIdx, (u, v) => [u * scaleU + shiftU, v * scaleV + shiftV]);
		}

		autoAlignUV(segIdx, sideIdx) {
			this._texturedSide(segIdx, sideIdx);
			const descriptors = [];
			for (let segnum = 0; segnum < this.segments.length; segnum++) {
				const segment = this.segments[segnum];
				for (let sidenum = 0; sidenum < 6; sidenum++) {
					const surface = segment.sides[sidenum];
					if (surface.uvls.length !== 4 || (!missingSegment(segment.children[sidenum]) &&
						surface.wall === WALL_NONE))
						continue;
					const verts = SIDE_VERTS[sidenum].map(slot => segment.verts[slot]);
					descriptors.push({
						segnum, sidenum, verts,
						points: verts.map(index => this.vertices[index]),
						uvls: surface.uvls.map(uvl => ({u: uvl.u, v: uvl.v, l: uvl.l})),
						original: surface.uvls,
					});
				}
			}
			const start = descriptors.find(entry => entry.segnum === segIdx && entry.sidenum === sideIdx);
			if (!start)
				throw new Error('Select a visible side to align.');
			const edgeGroups = new Map();
			for (const descriptor of descriptors) {
				for (let edge = 0; edge < 4; edge++) {
					const a = descriptor.verts[edge];
					const b = descriptor.verts[(edge + 1) % 4];
					if (a === b)
						continue;
					const key = a < b ? a + ':' + b : b + ':' + a;
					if (!edgeGroups.has(key))
						edgeGroups.set(key, []);
					edgeGroups.get(key).push(descriptor);
				}
			}
			const visited = new Set([start]);
			const queue = [start];
			while (queue.length) {
				const current = queue.shift();
				const fit = planeUVFit(current.points, current.uvls);
				for (let edge = 0; edge < 4; edge++) {
					const a = current.verts[edge];
					const b = current.verts[(edge + 1) % 4];
					if (a === b)
						continue;
					const key = a < b ? a + ':' + b : b + ':' + a;
					for (const neighbor of edgeGroups.get(key) || []) {
						if (visited.has(neighbor))
							continue;
						const shared = neighbor.verts.filter(vertex => current.verts.includes(vertex));
						if (shared.length !== 2)
							continue;
						const neighborNormalRaw = cross(sub(neighbor.points[1], neighbor.points[0]),
							sub(neighbor.points[3], neighbor.points[0]));
						const neighborNormalLength = Math.hypot(neighborNormalRaw.x, neighborNormalRaw.y, neighborNormalRaw.z);
						if (neighborNormalLength < 1e-9 || dot(fit.normal, neighborNormalRaw) <= 0.999 * neighborNormalLength ||
							neighbor.points.some(point => Math.abs(dot(sub(point, current.points[0]), fit.normal)) > 1e-4))
							continue;
						visited.add(neighbor);
						const byVertex = new Map(current.verts.map((vertex, index) =>
							[vertex, {point: current.points[index], uv: current.uvls[index]}]));
						const pointA = byVertex.get(a).point;
						const pointB = byVertex.get(b).point;
						const coordA = fit.project(pointA);
						const coordB = fit.project(pointB);
						const edgeX = coordB.x - coordA.x;
						const edgeY = coordB.y - coordA.y;
						const edge2Length = Math.hypot(edgeX, edgeY);
						if (edge2Length < 1e-9)
							throw new Error('Face has no usable UV mapping.');
						const edge2 = {x: edgeX / edge2Length, y: edgeY / edge2Length};
						let cx = 0, cy = 0, cz = 0;
						for (const point of current.points) {
							cx += point.x;
							cy += point.y;
							cz += point.z;
						}
						const centroid = vector(cx / current.points.length, cy / current.points.length, cz / current.points.length);
						const center2 = fit.project(centroid);
						const mid2 = {x: (coordA.x + coordB.x) / 2, y: (coordA.y + coordB.y) / 2};
						let insideX = center2.x - mid2.x;
						let insideY = center2.y - mid2.y;
						const parallel = insideX * edge2.x + insideY * edge2.y;
						insideX -= parallel * edge2.x;
						insideY -= parallel * edge2.y;
						const insideLength = Math.hypot(insideX, insideY);
						if (insideLength < 1e-9)
							throw new Error('Face has no usable UV mapping.');
						insideX /= insideLength;
						insideY /= insideLength;
						const edge3Raw = sub(pointB, pointA);
						const edge3Length = Math.hypot(edge3Raw.x, edge3Raw.y, edge3Raw.z);
						if (edge3Length < 1e-9)
							throw new Error('Face has no usable UV mapping.');
						const edge3 = vector(edge3Raw.x / edge3Length, edge3Raw.y / edge3Length, edge3Raw.z / edge3Length);
						neighbor.uvls = neighbor.verts.map((vertex, index) => {
							const known = byVertex.get(vertex);
							if (known)
								return {u: known.uv.u, v: known.uv.v, l: neighbor.uvls[index].l};
							const offset = sub(neighbor.points[index], pointA);
							const along = dot(offset, edge3);
							const perpendicular = sub(offset, vector(edge3.x * along, edge3.y * along, edge3.z * along));
							const height = Math.hypot(perpendicular.x, perpendicular.y, perpendicular.z);
							const mapped = fit.evaluate({
								x: coordA.x + edge2.x * along - insideX * height,
								y: coordA.y + edge2.y * along - insideY * height,
							});
							return {u: cleanUV(mapped.u), v: cleanUV(mapped.v), l: neighbor.uvls[index].l};
						});
						queue.push(neighbor);
					}
				}
			}
			const differs = descriptor => descriptor.uvls.some((uvl, index) =>
				uvl.u !== descriptor.original[index].u || uvl.v !== descriptor.original[index].v);
			const changedCount = descriptors.filter(differs).length;
			if (!changedCount)
				return 0;
			this.pushSnapshot();
			for (const descriptor of descriptors) {
				if (differs(descriptor))
					this.segments[descriptor.segnum].sides[descriptor.sidenum].uvls = descriptor.uvls;
			}
			return changedCount;
		}

		setCornerLight(segIdx, sideIdx, corner, value) {
			const segment = this._side(segIdx, sideIdx);
			const side = segment.sides[sideIdx];
			if (!Number.isInteger(corner) || corner < 0 || corner > 3)
				throw new RangeError('Choose a side corner from 0 to 3.');
			if (!Number.isFinite(value) || value < 0 || value > 2)
				throw new RangeError('Corner light values must be between 0 and 2.');
			const next = Math.round(value * 10000) / 10000;
			const missingUvls = side.uvls.length !== 4;
			if (!missingUvls && side.uvls[corner].l === next)
				return false;
			this.pushSnapshot();
			ensureSideUvls(side);
			side.uvls[corner].l = next;
			return true;
		}

		setFlickeringLight(segIdx, sideIdx, settings = null) {
			this._side(segIdx, sideIdx);
			if (this.game !== 'd2')
				throw new Error('Flickering light links are only supported in Descent 2.');
			const index = this.flickeringLights.findIndex(record =>
				record.segnum === segIdx && record.sidenum === sideIdx);
			if (settings === false) {
				if (index < 0)
					return false;
				this.pushSnapshot();
				this.flickeringLights.splice(index, 1);
				return true;
			}
			const mask = settings?.mask ?? 0xaaaaaaaa;
			const timer = settings?.timer ?? 39322;
			const delay = settings?.delay ?? timer;
			for (const value of [mask, timer, delay]) {
				if (!Number.isInteger(value) || value < -2147483648 || value > 4294967295)
					throw new RangeError('Invalid flickering light settings.');
			}
			if (index >= 0 && this.flickeringLights[index].mask === mask &&
				this.flickeringLights[index].timer === timer && this.flickeringLights[index].delay === delay)
				return false;
			this.pushSnapshot();
			const record = {segnum: segIdx, sidenum: sideIdx, mask: mask >>> 0, timer, delay};
			if (index >= 0)
				this.flickeringLights[index] = record;
			else
				this.flickeringLights.push(record);
			return true;
		}

		addTrigger(kind, options = {}) {
			if (this.triggers.length >= 100)
				throw new Error('The mine is at the 100-trigger limit.');
			const info = TRIGGER_KIND_BY_ID.get(kind);
			if (!info || (this.game === 'd1' ? !info.d1 : !info.d2))
				throw new Error('Choose a trigger action supported by this game.');
			const value = options.value ?? 5 * FIX;
			if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647)
				throw new RangeError('Trigger value is out of range.');
			const time = options.time ?? -1;
			if (!Number.isInteger(time) || time < -2147483648 || time > 2147483647)
				throw new RangeError('Trigger time is out of range.');
			const oneShot = Boolean(options.oneShot);
			const trigger = this.game === 'd2'
				? {type: info.d2Type, flags: (oneShot ? 2 : 0) | (options.noMessage ? 1 : 0), value, time, links: []}
				: {type: 0, flags: (info.d1Flag || 1) | (oneShot ? 32 : 0), value, time, links: []};
			this.pushSnapshot();
			const index = this.triggers.length;
			this.triggers.push(trigger);
			return index;
		}

		setTriggerOption(index, options = {}) {
			if (!checkedIndex(index, this.triggers.length))
				throw new RangeError('Invalid trigger');
			const trigger = this.triggers[index];
			const next = {...trigger, links: trigger.links || []};
			if ('oneShot' in options) {
				if (this.game === 'd2')
					next.flags = options.oneShot ? next.flags | 2 : next.flags & ~2;
				else
					next.flags = options.oneShot ? next.flags | 32 : next.flags & ~32;
			}
			if ('noMessage' in options) {
				if (this.game !== 'd2')
					throw new Error('Trigger message options are only available in Descent 2.');
				next.flags = options.noMessage ? next.flags | 1 : next.flags & ~1;
			}
			if ('value' in options) {
				if (!Number.isInteger(options.value) || options.value < -2147483648 || options.value > 2147483647)
					throw new RangeError('Trigger value is out of range.');
				next.value = options.value;
			}
			if ('time' in options) {
				if (!Number.isInteger(options.time) || options.time < -2147483648 || options.time > 2147483647)
					throw new RangeError('Trigger time is out of range.');
				next.time = options.time;
			}
			if (next.flags === trigger.flags && next.value === trigger.value && next.time === trigger.time)
				return false;
			this.pushSnapshot();
			this.triggers[index] = next;
			return true;
		}

		removeTrigger(index) {
			if (!checkedIndex(index, this.triggers.length))
				throw new RangeError('Invalid trigger');
			const remap = value => value === TRIGGER_NO_ACTION ? value : value === index ? TRIGGER_NO_ACTION : value > index ? value - 1 : value;
			this.pushSnapshot();
			this.triggers.splice(index, 1);
			for (const wall of this.walls) {
				if (wall.trigger !== undefined)
					wall.trigger = remap(wall.trigger);
				if (wall.controllingTrigger !== undefined)
					wall.controllingTrigger = remap(wall.controllingTrigger);
			}
			return true;
		}

		addTriggerLink(index, segnum, sidenum) {
			if (!checkedIndex(index, this.triggers.length))
				throw new RangeError('Invalid trigger');
			this._side(segnum, sidenum);
			const trigger = this.triggers[index];
			const links = trigger.links || [];
			if (links.length >= 10)
				throw new Error('Triggers can link to at most 10 targets.');
			if (links.some(link => link.segnum === segnum && link.sidenum === sidenum))
				return false;
			this.pushSnapshot();
			trigger.links = [...links, {segnum, sidenum}];
			return true;
		}

		removeTriggerLink(index, linkIndex) {
			if (!checkedIndex(index, this.triggers.length))
				throw new RangeError('Invalid trigger');
			const trigger = this.triggers[index];
			const links = trigger.links || [];
			if (!checkedIndex(linkIndex, links.length))
				throw new RangeError('Invalid trigger link');
			this.pushSnapshot();
			trigger.links = links.filter((_, position) => position !== linkIndex);
			return true;
		}

		bindWallTrigger(segIdx, sideIdx, triggerIndex = null) {
			const segment = this._side(segIdx, sideIdx);
			const side = segment.sides[sideIdx];
			const wall = side.wall !== WALL_NONE && checkedIndex(side.wall, this.walls.length) ? this.walls[side.wall] : null;
			if (!wall)
				throw new Error('Select a wall side to bind a switch trigger.');
			let target = TRIGGER_NO_ACTION;
			if (triggerIndex !== null && triggerIndex !== undefined) {
				if (!checkedIndex(triggerIndex, this.triggers.length))
					throw new RangeError('Invalid trigger');
				target = triggerIndex;
			}
			if ((wall.trigger ?? TRIGGER_NO_ACTION) === target)
				return false;
			this.pushSnapshot();
			wall.trigger = target;
			return true;
		}

		setExitSide(segIdx, sideIdx, enabled = true) {
			const segment = this._side(segIdx, sideIdx);
			const side = segment.sides[sideIdx];
			if (enabled) {
				if (side.wall !== WALL_NONE)
					throw new Error('Remove the wall before making an exit tunnel.');
				if (segment.children[sideIdx] === SEGMENT_EXIT)
					return false;
				const child = segment.children[sideIdx];
				let opposite = -1;
				if (child !== SEGMENT_NONE && child !== SEGMENT_EXIT) {
					if (!checkedIndex(child, this.segments.length))
						throw new Error('The side is not connected to a cube.');
					opposite = this._reciprocal(segIdx, sideIdx);
				}
				this.pushSnapshot();
				if (opposite >= 0) {
					const neighbor = this.segments[child];
					neighbor.children[opposite] = SEGMENT_NONE;
					neighbor.sides[opposite].portal = false;
					if (neighbor.sides[opposite].tmap === 0xffff)
						Object.assign(neighbor.sides[opposite], defaultSide(), {wall: neighbor.sides[opposite].wall});
				}
				segment.children[sideIdx] = SEGMENT_EXIT;
				side.portal = true;
				return true;
			}
			if (segment.children[sideIdx] !== SEGMENT_EXIT)
				return false;
			this.pushSnapshot();
			segment.children[sideIdx] = SEGMENT_NONE;
			side.portal = false;
			return true;
		}

		addReactorLink(segIdx, sideIdx) {
			this._side(segIdx, sideIdx);
			if (this.reactorLinks.some(link => link.segnum === segIdx && link.sidenum === sideIdx))
				return false;
			if (this.reactorLinks.length >= 10)
				throw new Error('Reactor links are limited to 10 sides.');
			this.pushSnapshot();
			this.reactorLinks.push({segnum: segIdx, sidenum: sideIdx});
			return true;
		}

		removeReactorLink(segIdx, sideIdx) {
			const index = this.reactorLinks.findIndex(link => link.segnum === segIdx && link.sidenum === sideIdx);
			if (index < 0)
				return false;
			this.pushSnapshot();
			this.reactorLinks.splice(index, 1);
			return true;
		}

		_roomIndices(indices) {
			if (!Array.isArray(indices) || !indices.length)
				throw new RangeError('Select one or more cubes.');
			const unique = [...new Set(indices)].sort((a, b) => a - b);
			if (unique.some(index => !checkedIndex(index, this.segments.length)))
				throw new RangeError('Select one or more cubes.');
			return unique;
		}

		rotateSegments(indices, quarterTurns = 1) {
			const unique = this._roomIndices(indices);
			if (!Number.isInteger(quarterTurns))
				throw new RangeError('Rotation must be a whole number of quarter turns.');
			const turns = ((quarterTurns % 4) + 4) % 4;
			if (!turns)
				return false;
			const vertices = new Set();
			const objectIndices = new Set();
			for (const segIdx of unique) {
				for (const vertex of this.segments[segIdx].verts)
					vertices.add(vertex);
				this.objects.forEach((object, index) => {
					if (object.segnum === segIdx)
						objectIndices.add(index);
				});
			}
			const points = [...vertices].map(index => this.vertices[index]);
			const center = vector(
				points.reduce((sum, point) => sum + point.x, 0) / points.length, 0,
				points.reduce((sum, point) => sum + point.z, 0) / points.length);
			const angle = turns * Math.PI / 2;
			const cosine = Math.round(Math.cos(angle) * 1e6) / 1e6;
			const sine = Math.round(Math.sin(angle) * 1e6) / 1e6;
			const rotatePoint = point => {
				const dx = point.x - center.x;
				const dz = point.z - center.z;
				return vector(fixed(center.x + dx * cosine + dz * sine), point.y,
					fixed(center.z - dx * sine + dz * cosine));
			};
			const rotateVector = value => vector(
				Math.round((value.x * cosine + value.z * sine) * 1e6) / 1e6, value.y,
				Math.round((-value.x * sine + value.z * cosine) * 1e6) / 1e6);
			this.pushSnapshot();
			for (const index of vertices)
				this.vertices[index] = rotatePoint(this.vertices[index]);
			for (const index of objectIndices) {
				const object = this.objects[index];
				object.pos = rotatePoint(object.pos);
				object.lastPos = rotatePoint(object.lastPos || object.pos);
				if (object.orient)
					object.orient = {rvec: rotateVector(object.orient.rvec), uvec: rotateVector(object.orient.uvec),
						fvec: rotateVector(object.orient.fvec)};
			}
			return true;
		}

		mirrorSegments(indices, axis = 'x') {
			const unique = this._roomIndices(indices);
			axis = String(axis).toLowerCase();
			if (!(axis in SLOT_REFLECTIONS))
				throw new RangeError('Mirror axis must be X, Y or Z.');
			const permutation = SLOT_REFLECTIONS[axis];
			const remap = cubeSideRemap(axis);
			const vertices = new Set();
			const objectIndices = new Set();
			const updates = [];
			for (const segIdx of unique) {
				const segment = this.segments[segIdx];
				for (const vertex of segment.verts)
					vertices.add(vertex);
				const oldVerts = segment.verts.slice();
				const oldChildren = segment.children.slice();
				const oldSides = segment.sides;
				const newVerts = new Array(8);
				for (let slot = 0; slot < 8; slot++)
					newVerts[permutation[slot]] = oldVerts[slot];
				const newChildren = new Array(6);
				const newSides = new Array(6);
				const wallUpdates = [];
				oldSides.forEach((oldSide, oldSideIdx) => {
					const {newSide, cornerOrder} = remap[oldSideIdx];
					newChildren[newSide] = oldChildren[oldSideIdx];
					let uvls = [];
					if (oldSide.uvls.length === 4) {
						uvls = new Array(4);
						oldSide.uvls.forEach((uvl, corner) => {
							uvls[cornerOrder[corner]] = {...uvl};
						});
					}
					newSides[newSide] = {...oldSide, uvls, portal: newChildren[newSide] !== SEGMENT_NONE};
					if (oldSide.wall !== WALL_NONE && checkedIndex(oldSide.wall, this.walls.length) &&
						this.walls[oldSide.wall].segnum === segIdx)
						wallUpdates.push({index: oldSide.wall, sidenum: newSide});
				});
				updates.push({segIdx, newVerts, newChildren, newSides, wallUpdates});
				this.objects.forEach((object, index) => {
					if (object.segnum === segIdx)
						objectIndices.add(index);
				});
			}
			const points = [...vertices].map(index => this.vertices[index]);
			const center = points.reduce((sum, point) => sum + point[axis], 0) / points.length;
			const reflectCoord = value => fixed(2 * center - value);
			const reflectVector = value => {
				const next = {...value};
				next[axis] = -next[axis];
				return next;
			};
			this.pushSnapshot();
			for (const index of vertices) {
				const point = this.vertices[index];
				this.vertices[index] = {...point, [axis]: reflectCoord(point[axis])};
			}
			for (const update of updates) {
				const segment = this.segments[update.segIdx];
				segment.verts = update.newVerts;
				segment.children = update.newChildren;
				segment.sides = update.newSides;
				// Symmetrical arenas swap the Blue and Red goal rooms when mirrored.
				if (segment.special === 5)
					segment.special = 6;
				else if (segment.special === 6)
					segment.special = 5;
				for (const wall of update.wallUpdates)
					this.walls[wall.index].sidenum = wall.sidenum;
			}
			for (const index of objectIndices) {
				const object = this.objects[index];
				object.pos = {...object.pos, [axis]: reflectCoord(object.pos[axis])};
				object.lastPos = {...(object.lastPos || object.pos), [axis]: reflectCoord((object.lastPos || object.pos)[axis])};
				if (object.orient) {
					const rvec = reflectVector(object.orient.rvec);
					object.orient = {
						rvec: {x: -rvec.x, y: -rvec.y, z: -rvec.z},
						uvec: reflectVector(object.orient.uvec),
						fvec: reflectVector(object.orient.fvec),
					};
				}
			}
			return true;
		}

		extractSegments(indices) {
			const selected = this._roomIndices(indices);
			const segMap = new Map(selected.map((segIdx, index) => [segIdx, index]));
			const vertexSet = new Set();
			for (const segIdx of selected)
				for (const vertex of this.segments[segIdx].verts)
					vertexSet.add(vertex);
			const vertexList = [...vertexSet].sort((a, b) => a - b);
			const vertexMap = new Map(vertexList.map((vertex, index) => [vertex, index]));
			const wallList = [];
			for (let index = 0; index < this.walls.length; index++)
				if (segMap.has(this.walls[index].segnum))
					wallList.push(index);
			const wallMap = new Map(wallList.map((wall, index) => [wall, index]));
			const matcenList = [];
			for (const segIdx of selected) {
				const matcen = this.segments[segIdx].matcen;
				if (checkedIndex(matcen, this.matcens.length) && !matcenList.includes(matcen))
					matcenList.push(matcen);
			}
			const matcenMap = new Map(matcenList.map((matcen, index) => [matcen, index]));
			const segments = selected.map(segIdx => {
				const segment = this.segments[segIdx];
				const children = segment.children.map(child =>
					child === SEGMENT_NONE || child === SEGMENT_EXIT ? child : segMap.get(child) ?? SEGMENT_NONE);
				const sides = segment.sides.map((side, sideIdx) => ({
					...clone(side),
					wall: side.wall !== WALL_NONE && wallMap.has(side.wall) ? wallMap.get(side.wall) : WALL_NONE,
					portal: children[sideIdx] !== SEGMENT_NONE,
				}));
				return {
					verts: segment.verts.map(vertex => vertexMap.get(vertex)),
					children, sides,
					special: segment.special ?? 0,
					matcen: matcenMap.get(segment.matcen) ?? 0xff,
					value: segment.value ?? -1,
					staticLight: segment.staticLight,
					flags: segment.flags ?? 0,
				};
			});
			const walls = wallList.map((wallIndex, index) => {
				const wall = clone(this.walls[wallIndex]);
				return {
					...wall,
					index,
					segnum: segMap.get(wall.segnum),
					linkedWall: wallMap.has(wall.linkedWall) ? wallMap.get(wall.linkedWall) : WALL_NONE,
					trigger: TRIGGER_NO_ACTION,
					controllingTrigger: TRIGGER_NO_ACTION,
				};
			});
			const objects = [];
			this.objects.forEach(object => {
				if (!segMap.has(object.segnum))
					return;
				objects.push({...clone(object), index: objects.length, segnum: segMap.get(object.segnum)});
			});
			const matcens = matcenList.map(matcenIndex => {
				const record = clone(this.matcens[matcenIndex]);
				return {...record, segnum: segMap.get(record.segnum)};
			});
			return {
				game: this.game,
				vertices: vertexList.map(vertex => {
					const point = this.vertices[vertex];
					return {x: point.x, y: point.y, z: point.z};
				}),
				segments, walls, objects, matcens,
			};
		}

		pasteTemplate(template, offset = {}) {
			if (!template || !Array.isArray(template.segments) || !template.segments.length ||
				!Array.isArray(template.vertices) || !Array.isArray(template.walls) ||
				!Array.isArray(template.objects) || !Array.isArray(template.matcens))
				throw new Error('Invalid room template.');
			const dx = offset.x ?? 0, dy = offset.y ?? 0, dz = offset.z ?? 0;
			if (![dx, dy, dz].every(Number.isFinite))
				throw new RangeError('Paste offset must be finite.');
			if (this.vertices.length + template.vertices.length > 32767)
				throw new Error('The paste exceeds the level vertex limit.');
			if (this.segments.length + template.segments.length > 900)
				throw new Error('The paste exceeds the 900-cube limit.');
			if (this.walls.length + template.walls.length > 255)
				throw new Error('The paste exceeds the 255-wall limit.');
			if (this.objects.length + template.objects.length > 350)
				throw new Error('The paste exceeds the 350-object limit.');
			const vertexOffset = this.vertices.length;
			const segmentOffset = this.segments.length;
			const wallOffset = this.walls.length;
			const objectOffset = this.objects.length;
			const matcenOffset = this.matcens.length;
			const vertices = template.vertices.map(vertex => {
				const x = fixed(vertex.x + dx), y = fixed(vertex.y + dy), z = fixed(vertex.z + dz);
				if ([x, y, z].some(value => !Number.isFinite(value) || value < -32768 || value >= 32768))
					throw new RangeError('Pasted cubes exceed the level coordinate range.');
				return vector(x, y, z);
			});
			const segments = template.segments.map((source, localIndex) => {
				const children = source.children.map(child =>
					child === SEGMENT_NONE || child === SEGMENT_EXIT ? child :
						checkedIndex(child, template.segments.length) ? child + segmentOffset : SEGMENT_NONE);
				const sides = source.sides.map((side, sideIdx) => ({
					...clone(side),
					wall: side.wall !== WALL_NONE && checkedIndex(side.wall, template.walls.length) ?
						side.wall + wallOffset : WALL_NONE,
					portal: children[sideIdx] !== SEGMENT_NONE,
				}));
				return {
					...clone(source),
					index: segmentOffset + localIndex,
					verts: source.verts.map(vertex => vertex + vertexOffset),
					children, sides,
					matcen: source.matcen !== 0xff && checkedIndex(source.matcen, template.matcens.length) ?
						source.matcen + matcenOffset : 0xff,
				};
			});
			const walls = template.walls.map((source, localIndex) => ({
				...clone(source),
				index: wallOffset + localIndex,
				segnum: source.segnum + segmentOffset,
				linkedWall: source.linkedWall !== undefined && source.linkedWall !== WALL_NONE &&
					checkedIndex(source.linkedWall, template.walls.length) ?
					source.linkedWall + wallOffset : WALL_NONE,
			}));
			const objects = template.objects.map((source, localIndex) => ({
				...clone(source),
				index: objectOffset + localIndex,
				segnum: source.segnum + segmentOffset,
			}));
			const matcens = template.matcens.map((source, localIndex) => ({
				...clone(source),
				segnum: source.segnum + segmentOffset,
			}));
			this.pushSnapshot();
			this.vertices.push(...vertices);
			this.segments.push(...segments);
			this.walls.push(...walls);
			this.objects.push(...objects);
			this.matcens.push(...matcens);
			return segments.map(segment => segment.index);
		}

		addObject(segnum, type, id = 0) {
			const segment = this.segments[segnum];
			if (!segment || ![4, 7, 9].includes(type) || this.objects.length >= 350)
				throw new Error('Choose a cube and keep the mine within the 350-object limit.');
			if (type === 4) {
				const starts = this.objects.filter(isStart);
				id = Array.from({length: 8}, (_, slot) => slot).find(slot => !starts.some(start => start.id === slot));
				if (starts.length >= 8 || id === undefined)
					throw new Error('All eight player starts are in use.');
			} else if (type === 9) {
				if (this.objects.some(object => object.type === 9))
					throw new Error('The mine already has a reactor.');
				id = this.game === 'd1' ? 25 : 2;
			}
			const points = segment.verts.map(index => this.vertices[index]);
			const pos = center(points);
			const occupied = this.objects.filter(object => object.segnum === segnum);
			const candidates = [pos, ...points.map(point =>
				vector(...AXES.map(axis => fixed((point[axis] + pos[axis]) / 2))))];
			const position = candidates.find(candidate => occupied.every(object =>
				Math.hypot(...AXES.map(axis => candidate[axis] - object.pos[axis])) > 1)) || pos;
			this.pushSnapshot();
			const index = this.objects.length;
			this.objects.push({index, type, id, segnum, pos: position, orient: identity()});
			return index;
		}

		moveObject(index, pos, commit = true) {
			const object = this.objects[index];
			if (!object)
				throw new Error('Select an object to move.');
			const next = vector(...AXES.map(axis => fixed(pos[axis])));
			if (AXES.some(axis => !Number.isFinite(next[axis]) || next[axis] < -32768 || next[axis] >= 32768))
				throw new Error('Transform exceeds the level coordinate range.');
			const contains = segment => convex(segment.verts.map(vertex => this.vertices[vertex]), next);
			const segnum = contains(this.segments[object.segnum]) ? object.segnum : this.segments.findIndex(contains);
			if (segnum < 0)
				throw new Error('Keep the object inside a cube.');
			if (segnum === object.segnum && AXES.every(axis => next[axis] === object.pos[axis]))
				return object;
			if (commit)
				this.pushSnapshot();
			return Object.assign(object, {pos: next, lastPos: next, segnum});
		}

		orientObject(index, orient, commit = true) {
			if (!this.objects[index])
				throw new Error('Select an object to rotate.');
			if (commit)
				this.pushSnapshot();
			this.objects[index].orient = orient;
		}

		faceOpenSpace(index) {
			const {segnum, pos} = this.objects[index];
			const segment = this.segments[segnum];
			const points = segment.verts.map(vertex => this.vertices[vertex]);
			const portals = SIDE_VERTS.filter((_, side) => !missingSegment(segment.children[side]) &&
				segment.sides[side].wall === WALL_NONE);
			const targets = (portals.length ? portals : SIDE_VERTS).map(side => sub(center(side.map(slot => points[slot])), pos));
			targets.sort((a, b) => dot(b, b) - dot(a, a));
			const fvec = unit(targets[0]);
			const rvec = unit(cross(Math.abs(fvec.y) > .99 ? vector(0, 0, 1) : vector(0, 1, 0), fvec));
			this.orientObject(index, {rvec, uvec: cross(fvec, rvec), fvec});
		}

		setObjectId(index, id) {
			const object = this.objects[index];
			if (!object || object.type !== 7 || !Number.isInteger(id) || id < 0 || id > 255)
				throw new Error('Choose a powerup to change.');
			if (object.id === id)
				return;
			this.pushSnapshot();
			object.id = id;
			// Imported powerups carry the old id's video clip; drop it so the writer uses the new id's clip.
			delete object.renderData;
			delete object.vclip;
		}

		deleteObject(index) {
			if (!this.objects[index])
				throw new Error('Select an object to delete.');
			this.pushSnapshot();
			this.objects.splice(index, 1);
			this.objects.forEach((object, slot) => { object.index = slot; });
		}

		// Move uses world units, rotate uses degrees (X, then Y, then Z),
		// and scale uses factors. Snap steps for scale are percentage points.
		transformedVertices(mode, kind, target, delta, snap = 0, exactMove = false) {
			if (!['move', 'rotate', 'scale'].includes(mode) || !Number.isFinite(snap) || snap < 0)
				throw new RangeError('Invalid transform or grid step');
			const indices = selectionIndices(this, target, kind);
			if (!indices.length)
				throw new RangeError('Select a cube, side, edge or vertex');
			const points = indices.map(index => this.vertices[index]);
			const center = AXES.map(axis => points.reduce((sum, point) => sum + point[axis], 0) / points.length);
			const base = mode === 'scale' ? 1 : 0;
			const step = mode === 'scale' ? snap / 100 : snap;
			const values = AXES.map(axis => {
				const value = delta[axis] ?? base;
				return step ? base + Math.round((value - base) / step) * step : value;
			});
			if (!values.every(Number.isFinite))
				throw new RangeError('Transform values must be finite');
			const angles = values.map(degrees => degrees * Math.PI / 180);
			const changed = new Map();
			points.forEach((point, index) => {
				const offset = AXES.map((axis, i) => point[axis] - center[i]);
				if (mode === 'rotate') {
					angles.forEach((angle, i) => {
						const a = (i + 1) % 3;
						const b = (i + 2) % 3;
						const [u, v] = [offset[a], offset[b]];
						offset[a] = u * Math.cos(angle) - v * Math.sin(angle);
						offset[b] = u * Math.sin(angle) + v * Math.cos(angle);
					});
				}
				const next = AXES.map((axis, i) => {
					const value = mode === 'move' ? point[axis] + values[i]
						: center[i] + offset[i] * (mode === 'scale' ? values[i] : 1);
					if (Math.abs(value - point[axis]) < 1e-10)
						return point[axis];
					// Keep angle-snapped moves exact in the editor. The level writer
					// converts coordinates to 16.16 when exporting.
					return mode === 'move' && exactMove ? value : fixed(value);
				});
				if (next.some(value => !Number.isFinite(value) || value < -32768 || fixed(value) >= 32768))
					throw new RangeError('Transform exceeds the level coordinate range');
				if (next.some((value, i) => value !== point[AXES[i]]))
					changed.set(indices[index], vector(...next));
			});
			return changed;
		}

		transformSelection(mode, kind, target, delta, snap = 0, exactMove = false) {
			const changed = this.transformedVertices(mode, kind, target, delta, snap, exactMove);
			if (!changed.size)
				return false;
			this.pushSnapshot();
			for (const [index, point] of changed)
				this.vertices[index] = point;
			return true;
		}

		snapEdgeMove(target, axis, distance, step) {
			const indices = selectionIndices(this, target, 'edge');
			if (indices.length !== 2 || ![15, 30, 45].includes(step) || !AXES.includes(axis))
				return null;
			const points = indices.map(index => this.vertices[index]);
			const edge = sub(points[1], points[0]);
			const direction = vector(...AXES.map(key => Number(key === axis)));
			const across = cross(edge, direction);
			if (Math.hypot(across.x, across.y, across.z) <= 1e-9 * Math.hypot(edge.x, edge.y, edge.z))
				return null;
			// Measure tilt in the plane perpendicular to the dragged edge.
			const lateral = unit(across);
			const rise = unit(cross(lateral, edge));
			const verts = this.segments[target.segment].verts;
			const edgeCenter = center(points);
			let span = 0;
			let height = 0;
			for (const side of SIDE_VERTS) {
				const corners = side.map(slot => verts[slot]);
				const first = corners.indexOf(indices[0]);
				const second = corners.indexOf(indices[1]);
				if (first < 0 || second < 0 || Math.abs(first - second) % 2 !== 1)
					continue;
				const opposite = corners.filter(index => !indices.includes(index));
				const offset = sub(edgeCenter, center(opposite.map(index => this.vertices[index])));
				const width = Math.abs(dot(offset, lateral));
				// A face spanning only the drag axis has no adjustable tilt.
				if (width > span) {
					span = width;
					height = dot(offset, rise);
				}
			}
			if (span <= 1e-9)
				return null;
			const risePerUnit = dot(direction, rise);
			const tilt = Math.atan2(height + distance * risePerUnit, span) * 180 / Math.PI;
			const magnitude = Math.min(90 - step, Math.round(Math.abs(tilt) / step) * step);
			const angle = tilt < 0 && magnitude ? -magnitude : magnitude;
			return {angle, distance: (span * Math.tan(angle * Math.PI / 180) - height) / risePerUnit};
		}

		_weld(replacements, commit = true) {
			const remap = new Map();
			const vertices = this.vertices.filter((_, index) => {
				if (replacements.has(index))
					return false;
				remap.set(index, remap.size);
				return true;
			});
			const segments = this.segments.map(segment =>
				segment.verts.map(index => remap.get(replacements.get(index) ?? index)));
			if (segments.some(indices => new Set(indices).size !== 8))
				throw new Error('Welding would collapse vertices within a cube');
			if (commit)
				this.pushSnapshot();
			this.vertices = vertices;
			this.segments.forEach((segment, index) => { segment.verts = segments[index]; });
			return remap;
		}

		_side(segIdx, sideIdx) {
			if (!checkedIndex(segIdx, this.segments.length) || !checkedIndex(sideIdx, 6))
				throw new RangeError('Invalid segment or side');
			return this.segments[segIdx];
		}

		_link(segA, sideA, segB, sideB) {
			this.segments[segA].children[sideA] = segB;
			this.segments[segA].sides[sideA].portal = true;
			this.segments[segB].children[sideB] = segA;
			this.segments[segB].sides[sideB].portal = true;
		}

		_reciprocal(segIdx, sideIdx) {
			const source = this.segments[segIdx];
			const child = source.children[sideIdx];
			const vertices = SIDE_VERTS[sideIdx].map(slot => source.verts[slot]);
			const side = this.segments[child]?.children.findIndex((parent, index) => parent === segIdx &&
				SIDE_VERTS[index].every(slot => vertices.includes(this.segments[child].verts[slot])));
			if (side === undefined || side < 0)
				throw new Error('Portal has no matching reciprocal side');
			return side;
		}

		_joinSidesReplacements(segA, sideA, segB, sideB) {
			const a = this._side(segA, sideA);
			const b = this._side(segB, sideB);
			if (segA === segB || a.children[sideA] !== SEGMENT_NONE || b.children[sideB] !== SEGMENT_NONE ||
				a.sides[sideA].wall !== WALL_NONE || b.sides[sideB].wall !== WALL_NONE)
				throw new Error('Choose two open sides on different cubes');
			const first = SIDE_VERTS[sideA].map(slot => a.verts[slot]);
			const second = SIDE_VERTS[sideB].map(slot => b.verts[slot]);
			let best;
			let distance = Infinity;
			// The two outward-facing quads must have opposite winding at the portal.
			for (let shift = 0; shift < 4; shift++) {
				const aligned = first.map((_, i) => second[(shift - i + 4) % 4]);
				if (aligned.some((index, i) => first[i] !== index &&
					(first.includes(index) || second.includes(first[i]))))
					continue;
				const error = aligned.reduce((sum, index, i) => {
					const difference = sub(this.vertices[first[i]], this.vertices[index]);
					return sum + dot(difference, difference);
				}, 0);
				if (error < distance) {
					best = aligned;
					distance = error;
				}
			}
			if (!best)
				throw new Error('Shared corners do not line up across the portal');
			return new Map(best.flatMap((index, i) => index === first[i] ? [] : [[index, first[i]]]));
		}

		_clearJoinedPortalSide(segIdx, sideIdx) {
			const side = this.segments[segIdx].sides[sideIdx];
			side.tmap = 0xffff;
			side.tmap2 = 0xffff;
			side.uvls = [];
		}

		joinSides(segA, sideA, segB, sideB) {
			const replacements = this._joinSidesReplacements(segA, sideA, segB, sideB);
			this._weld(replacements);
			this._link(segA, sideA, segB, sideB);
			this._clearJoinedPortalSide(segA, sideA);
			this._clearJoinedPortalSide(segB, sideB);
			return true;
		}

		// Join the selected side's outward direction across all selected cubes to the nearest opposing
		// parallel open face on an unselected cube.  The side must be selected explicitly by the user.
		// All pairs are validated on a staged copy first so the whole operation is one undo step.
		joinParallelSides(segmentIndices, directionSegIdx, directionSideIdx) {
			const baseSelected = this._roomIndices(segmentIndices);
			if (!checkedIndex(directionSegIdx, this.segments.length) || !checkedIndex(directionSideIdx, 6))
				throw new RangeError('Invalid segment or side');
			const selected = baseSelected.includes(directionSegIdx)
				? baseSelected : [...baseSelected, directionSegIdx].sort((a, b) => a - b);
			const selectedSet = new Set(selected);
			const staged = Object.create(this);
			staged.vertices = clone(this.vertices);
			staged.segments = clone(this.segments);
			const faceFrame = (segIdx, sideIdx) => {
				const segment = staged.segments[segIdx];
				if (!segment)
					return null;
				const indices = SIDE_VERTS[sideIdx].map(slot => segment.verts[slot]);
				if (!indices.every(index => checkedIndex(index, staged.vertices.length)))
					return null;
				const points = indices.map(index => staged.vertices[index]);
				const [a, b, c, d] = points;
				const normal = cross(sub(c, a), sub(b, d));
				const length = Math.hypot(normal.x, normal.y, normal.z);
				if (length <= 1e-9)
					return null;
				const centerPoint = vector(
					points.reduce((sum, point) => sum + point.x, 0) / 4,
					points.reduce((sum, point) => sum + point.y, 0) / 4,
					points.reduce((sum, point) => sum + point.z, 0) / 4);
				return {
					segIdx, sideIdx, points, center: centerPoint,
					normal: vector(normal.x / length, normal.y / length, normal.z / length),
				};
			};
			const reference = faceFrame(directionSegIdx, directionSideIdx);
			if (!reference)
				throw new Error('The selected side has no usable geometry');
			const direction = staged.segments[directionSegIdx];
			if (direction.children[directionSideIdx] !== SEGMENT_NONE ||
				direction.sides[directionSideIdx].wall !== WALL_NONE)
				throw new Error('Select an open side with no wall to join parallel sides.');
			const referenceNormal = reference.normal;
			const skipped = [];
			let joined = 0;
			for (const segIdx of selected) {
				const segment = staged.segments[segIdx];
				let source = null;
				for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
					if (segment.children[sideIdx] !== SEGMENT_NONE || segment.sides[sideIdx].wall !== WALL_NONE)
						continue;
					const frame = faceFrame(segIdx, sideIdx);
					if (frame && dot(frame.normal, referenceNormal) > 0.999) {
						source = frame;
						break;
					}
				}
				if (!source) {
					skipped.push({segment: segIdx, reason: 'No open face parallel to the selected side'});
					continue;
				}
				const edge = sub(source.points[1], source.points[0]);
				const edgeLength = Math.hypot(edge.x, edge.y, edge.z);
				if (edgeLength <= 1e-9) {
					skipped.push({segment: segIdx, reason: 'Selected face has no usable UV plane'});
					continue;
				}
				const uAxis = vector(edge.x / edgeLength, edge.y / edgeLength, edge.z / edgeLength);
				const vAxis = cross(source.normal, uAxis);
				const project = points => {
					let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
					for (const point of points) {
						const offset = sub(point, source.center);
						const u = dot(offset, uAxis);
						const v = dot(offset, vAxis);
						minU = Math.min(minU, u);
						maxU = Math.max(maxU, u);
						minV = Math.min(minV, v);
						maxV = Math.max(maxV, v);
					}
					return {minU, maxU, minV, maxV};
				};
				const sourceBounds = project(source.points);
				let best = null;
				let bestScore = null;
				for (let targetSegIdx = 0; targetSegIdx < staged.segments.length; targetSegIdx++) {
					if (selectedSet.has(targetSegIdx))
						continue;
					const targetSegment = staged.segments[targetSegIdx];
					for (let targetSideIdx = 0; targetSideIdx < 6; targetSideIdx++) {
						if (targetSegment.children[targetSideIdx] !== SEGMENT_NONE ||
							targetSegment.sides[targetSideIdx].wall !== WALL_NONE)
							continue;
						const target = faceFrame(targetSegIdx, targetSideIdx);
						if (!target || dot(source.normal, target.normal) > -0.999)
							continue;
						const offset = sub(target.center, source.center);
						const gap = dot(offset, source.normal);
						if (gap < -0.05)
							continue;
						const targetBounds = project(target.points);
						const overlapU = Math.min(sourceBounds.maxU, targetBounds.maxU) -
							Math.max(sourceBounds.minU, targetBounds.minU);
						const overlapV = Math.min(sourceBounds.maxV, targetBounds.maxV) -
							Math.max(sourceBounds.minV, targetBounds.minV);
						if (overlapU <= 1e-4 || overlapV <= 1e-4)
							continue;
						const tangentDistance = Math.hypot(dot(offset, uAxis), dot(offset, vAxis));
						const score = [Math.max(0, gap), tangentDistance];
						const better = !bestScore || score[0] < bestScore[0] - 1e-6 ||
							(Math.abs(score[0] - bestScore[0]) <= 1e-6 &&
								(score[1] < bestScore[1] - 1e-6 ||
									(Math.abs(score[1] - bestScore[1]) <= 1e-6 &&
										(targetSegIdx < best.segIdx ||
											(targetSegIdx === best.segIdx && targetSideIdx < best.sideIdx)))));
						if (better) {
							best = target;
							bestScore = score;
						}
					}
				}
				if (!best) {
					skipped.push({segment: segIdx, reason: 'No opposing parallel open face found'});
					continue;
				}
				try {
					const replacements = staged._joinSidesReplacements(segIdx, source.sideIdx, best.segIdx, best.sideIdx);
					staged._weld(replacements, false);
					staged._link(segIdx, source.sideIdx, best.segIdx, best.sideIdx);
					staged._clearJoinedPortalSide(segIdx, source.sideIdx);
					staged._clearJoinedPortalSide(best.segIdx, best.sideIdx);
					joined++;
				} catch (error) {
					skipped.push({segment: segIdx, reason: error.message});
				}
			}
			if (!joined)
				return {joined: 0, skipped};
			this.pushSnapshot();
			this.vertices = staged.vertices;
			this.segments = staged.segments;
			return {joined, skipped};
		}

		joinPoints(vertA, vertB) {
			if (![vertA, vertB].every(index => checkedIndex(index, this.vertices.length)))
				throw new RangeError('Invalid vertex');
			if (vertA === vertB)
				return vertA;
			return this._weld(new Map([[vertB, vertA]])).get(vertA);
		}

		disconnectSide(segIdx, sideIdx) {
			const source = this._side(segIdx, sideIdx);
			const neighbor = source.children[sideIdx];
			if (missingSegment(neighbor))
				throw new Error('Choose a connected side');
			const opposite = this._reciprocal(segIdx, sideIdx);
			this.pushSnapshot();
			for (const [segment, side] of [[source, sideIdx], [this.segments[neighbor], opposite]]) {
				segment.children[side] = SEGMENT_NONE;
				if (segment.sides[side].tmap === 0xffff)
					Object.assign(segment.sides[side], defaultSide(), {wall: segment.sides[side].wall});
				segment.sides[side].portal = false;
			}
			return true;
		}

		splitSegment(segIdx, axis) {
			const direction = AXES.indexOf(String(axis).toLowerCase());
			if (!checkedIndex(segIdx, this.segments.length) || direction < 0)
				throw new RangeError('Choose a cube and an X, Y or Z split axis');
			const highSides = new Map([[segIdx, POSITIVE_SIDE[direction]]]);
			const sideVertices = (segment, side) => SIDE_VERTS[side].map(slot => segment.verts[slot]);
			const isEnd = (side, high) => side === high || side === OPPOSITE[high];

			// Propagate a cut across lateral portals. Each portal must still
			// pair one whole quad with one whole quad after the split.
			for (const [index, high] of highSides) {
				const cube = this.segments[index];
				if (!this.checkConvexity(index))
					throw new Error('Repair invalid cubes before splitting');
				const highVertices = sideVertices(cube, high);
				cube.children.forEach((child, side) => {
					if (isEnd(side, high))
						return;
					if (child === SEGMENT_EXIT || cube.sides[side].wall !== WALL_NONE)
						throw new Error('The cut crosses an exit or a wall');
					if (child === SEGMENT_NONE)
						return;
					const neighbor = this.segments[child];
					const back = this._reciprocal(index, side);
					const portal = sideVertices(cube, side);
					const edge = portal.filter(vertex => highVertices.includes(vertex));
					const next = SIDE_VERTS.findIndex((_, candidate) => !isEnd(candidate, back) &&
						sideVertices(neighbor, candidate).filter(vertex => portal.includes(vertex))
							.every(vertex => edge.includes(vertex)));
					if (next < 0 || (highSides.has(child) && !isEnd(next, highSides.get(child))))
						throw new Error('The cut meets a conflicting portal orientation');
					if (!highSides.has(child))
						highSides.set(child, next);
				});
			}
			if (this.segments.length + highSides.size > 900)
				throw new Error('The split exceeds the 900-cube limit');

			const crosses = record => highSides.has(record.segnum) && !isEnd(record.sidenum, highSides.get(record.segnum));
			if ([...this.lightIndices, ...this.deltaLights, ...this.flickeringLights].some(crosses))
				throw new Error('The cut crosses a side with dynamic lighting');
			const vertices = this.vertices.slice();
			const midpoints = new Map();
			const halves = new Map();
			const segments = this.segments.slice();
			for (const [index, high] of highSides) {
				const cube = this.segments[index];
				const low = OPPOSITE[high];
				const across = ACROSS[high < 4 ? high % 2 : 2];
				const lower = clone(cube);
				const upper = clone(cube);
				const next = segments.length;
				for (const slot of SIDE_VERTS[high]) {
					const a = cube.verts[slot];
					const b = cube.verts[across[slot]];
					const key = a < b ? a + ':' + b : b + ':' + a;
					if (!midpoints.has(key)) {
						midpoints.set(key, vertices.length);
						vertices.push(vector(...AXES.map(axis => fixed(midpoint(vertices[a][axis], vertices[b][axis])))));
					}
					lower.verts[slot] = upper.verts[across[slot]] = midpoints.get(key);
				}
				for (const [side, slots] of SIDE_VERTS.entries()) {
					if (isEnd(side, high))
						continue;
					slots.forEach((slot, i) => {
						const uvls = cube.sides[side].uvls;
						const partner = uvls[slots.indexOf(across[slot])];
						const half = SIDE_VERTS[high].includes(slot) ? lower : upper;
						half.sides[side].uvls[i] = Object.fromEntries(['u', 'v', 'l']
							.map(key => [key, midpoint(uvls[i][key], partner[key])]));
					});
				}
				lower.sides[high] = {...defaultSide(), portal: true};
				upper.sides[low] = {...defaultSide(), portal: true};
				lower.children[high] = next;
				upper.children[low] = index;
				const lowerPoints = lower.verts.map(vertex => vertices[vertex]);
				const upperPoints = upper.verts.map(vertex => vertices[vertex]);
				if (!convex(lowerPoints) || !convex(upperPoints))
					throw new Error('The cut would produce an invalid cube');
				lower.index = index;
				upper.index = next;
				Object.assign(upper, {special: 0, matcen: 0xff, value: -1, flags: 0});
				halves.set(index, {next, high, low, lowerPoints, upperPoints});
				segments[index] = lower;
				segments.push(upper);
			}
			if (vertices.length > 32767)
				throw new Error('The split exceeds the level vertex limit');

			function sideOwners(index, side) {
				const split = halves.get(index);
				if (!split || side === split.low)
					return [index];
				return side === split.high ? [split.next] : [index, split.next];
			}
			const external = [];
			for (const [index] of halves) {
				this.segments[index].children.forEach((child, side) => {
					if (missingSegment(child))
						return;
					const back = this._reciprocal(index, side);
					for (const owner of sideOwners(index, side)) {
						const face = sideVertices(segments[owner], side);
						const neighbor = sideOwners(child, back).find(candidate =>
							sideVertices(segments[candidate], back).every(vertex => face.includes(vertex)));
						if (neighbor === undefined)
							throw new Error('The cut would break an existing portal');
						segments[owner].children[side] = neighbor;
						if (!halves.has(child))
							external.push([neighbor, back, owner]);
					}
				});
			}

			const remapLink = record => sideOwners(record.segnum, record.sidenum)
				.map(segnum => ({...record, segnum}));
			const triggers = this.triggers.map(trigger => ({...trigger, links: (trigger.links || []).flatMap(remapLink)}));
			const reactorLinks = this.reactorLinks.flatMap(remapLink);
			if (reactorLinks.length > 10 || triggers.some(trigger => trigger.links.length > 10))
				throw new Error('The cut exceeds the trigger link limit');
			const objects = this.objects.map(object => {
				const split = halves.get(object.segnum);
				if (!split || convex(split.lowerPoints, object.pos) || !convex(split.upperPoints, object.pos))
					return object;
				if (object.type === 9 && segments[object.segnum].special === 3) {
					segments[split.next].special = 3;
					segments[split.next].value = segments[object.segnum].value;
					segments[object.segnum].special = 0;
					segments[object.segnum].value = -1;
				}
				return {...object, segnum: split.next};
			});
			this.pushSnapshot();
			for (const [index, side, child] of external)
				segments[index].children[side] = child;
			Object.assign(this, {segments, vertices, objects, triggers, reactorLinks});
			for (const field of ['walls', 'lightIndices', 'deltaLights', 'flickeringLights'])
				this[field] = this[field].flatMap(remapLink);
			return halves.get(segIdx).next;
		}

		extrudeSide(segIdx, sideIdx, length) {
			if (!checkedIndex(segIdx, this.segments.length) || !checkedIndex(sideIdx, 6))
				throw new RangeError('Invalid segment or side');
			if (!Number.isFinite(length) || length <= 0)
				throw new RangeError('Extrusion length must be positive');
			const source = this.segments[segIdx];
			if (source.children[sideIdx] !== SEGMENT_NONE || source.sides[sideIdx].wall !== WALL_NONE)
				throw new Error('The side already has a connection or wall');
			if (!this.checkConvexity(segIdx))
				throw new Error('The source segment is not convex');

			const quad = SIDE_VERTS[sideIdx];
			const [a, b, c, d] = quad.map(slot => this.vertices[source.verts[slot]]);
			const normal = cross(sub(c, a), sub(b, d));
			const scale = length / Math.hypot(normal.x, normal.y, normal.z);
			const across = ACROSS[sideIdx < 4 ? sideIdx % 2 : 2];
			const added = [];
			const verts = new Array(8);
			const firstVertex = this.vertices.length;
			for (const slot of quad) {
				const oldIndex = source.verts[slot];
				const point = this.vertices[oldIndex];
				const translated = ['x', 'y', 'z'].map(axis => Math.round((point[axis] + normal[axis] * scale) * FIX) / FIX);
				if (translated.some(component => !Number.isFinite(component) || component < -32768 || component >= 32768))
					throw new RangeError('Extruded vertex exceeds the level coordinate range');
				verts[across[slot]] = oldIndex;
				verts[slot] = firstVertex + added.length;
				added.push(vector(...translated));
			}
			if (!convex(verts.map(index => index < firstVertex ? this.vertices[index] : added[index - firstVertex])))
				throw new Error('Extrusion does not form a convex segment');

			const next = newSegment(verts);
			next.staticLight = source.staticLight;
			next.sides = source.sides.map(side => side.tmap === 0xffff ? defaultSide()
				: {...clone(side), wall: WALL_NONE, portal: false});
			const opposite = OPPOSITE[sideIdx];
			next.children[opposite] = segIdx;
			next.sides[opposite].portal = true;
			const index = this.segments.length;
			this.pushSnapshot();
			this.vertices.push(...added);
			this.segments.push(next);
			source.children[sideIdx] = index;
			source.sides[sideIdx].portal = true;
			return index;
		}

		deleteSegment(segIdx) {
			if (!checkedIndex(segIdx, this.segments.length))
				throw new RangeError('Invalid segment');
			const droppedWalls = new Set();
			const droppedSides = new Set();
			this.walls.forEach((wall, index) => {
				if (wall.segnum !== segIdx)
					return;
				droppedWalls.add(index);
				const segment = this.segments[segIdx];
				if (!segment || !checkedIndex(wall.sidenum, 6))
					return;
				const child = segment.children[wall.sidenum];
				if (!checkedIndex(child, this.segments.length))
					return;
				let back;
				try {
					back = this._reciprocal(segIdx, wall.sidenum);
				} catch {
					return;
				}
				const otherWall = this.segments[child].sides[back].wall;
				if (checkedIndex(otherWall, this.walls.length))
					droppedWalls.add(otherWall);
				droppedSides.add(segIdx + ':' + wall.sidenum);
				droppedSides.add(child + ':' + back);
			});
			this.pushSnapshot();
			this.segments.splice(segIdx, 1);
			const remap = index => missingSegment(index) || index < segIdx ? index : index === segIdx ? SEGMENT_NONE : index - 1;
			const remapRecords = records => records.filter(record => record.segnum !== segIdx)
				.map(record => ({...record, segnum: remap(record.segnum)}));
			const remapLink = record => record.segnum === segIdx || droppedSides.has(record.segnum + ':' + record.sidenum)
				? [] : [{...record, segnum: remap(record.segnum)}];

			const wallIndices = this.walls.map((_, index) => droppedWalls.has(index) ? WALL_NONE : 0);
			let wallCount = 0;
			for (let i = 0; i < wallIndices.length; i++) {
				if (wallIndices[i] !== WALL_NONE)
					wallIndices[i] = wallCount++;
			}
			const walls = [];
			this.walls.forEach((wall, index) => {
				if (droppedWalls.has(index))
					return;
				walls.push({...wall, segnum: remap(wall.segnum),
					linkedWall: wallIndices[wall.linkedWall] ?? WALL_NONE});
			});
			this.walls = walls.map((wall, index) => ({...wall, index}));

			const matcenIndices = new Map();
			this.matcens = this.matcens.filter((record, index) => {
				if (record.segnum === segIdx)
					return false;
				matcenIndices.set(index, matcenIndices.size);
				return true;
			});
			this.matcens = remapRecords(this.matcens);
			this.segments.forEach((segment, index) => {
				segment.index = index;
				segment.matcen = matcenIndices.get(segment.matcen) ?? 0xff;
				segment.children = segment.children.map(remap);
				segment.sides.forEach((side, sideIdx) => {
					side.wall = wallIndices[side.wall] ?? WALL_NONE;
					side.portal = segment.children[sideIdx] !== SEGMENT_NONE;
					if (!side.portal && side.tmap === 0xffff)
						Object.assign(side, defaultSide(), {wall: side.wall});
				});
			});

			const usedVertices = new Set(this.segments.flatMap(segment => segment.verts));
			const vertexIndices = new Map();
			this.vertices = this.vertices.filter((_, index) => {
				if (!usedVertices.has(index))
					return false;
				vertexIndices.set(index, vertexIndices.size);
				return true;
			});
			for (const segment of this.segments)
				segment.verts = segment.verts.map(index => vertexIndices.get(index));

			this.objects = remapRecords(this.objects).map((object, index) => {
				if (object.control === 1 && object.controlData && object.controlData.length >= 14) {
					const data = object.controlData;
					const hideSegment = remap(data[12] | data[13] << 8);
					data[12] = hideSegment & 0xff;
					data[13] = hideSegment >>> 8;
				}
				return {...object, index};
			});
			this.triggers = this.triggers.map(trigger => ({...trigger, links: (trigger.links || []).flatMap(remapLink)}));
			this.reactorLinks = this.reactorLinks.flatMap(remapLink);
			this.flickeringLights = remapRecords(this.flickeringLights);
			this.secretReturn.segnum = this.secretReturn.segnum === segIdx ? 0 : remap(this.secretReturn.segnum);

			const oldDeltas = this.deltaLights;
			const deltaStarts = [0];
			this.deltaLights = remapRecords(oldDeltas);
			for (const delta of oldDeltas)
				deltaStarts.push(deltaStarts[deltaStarts.length - 1] + Number(delta.segnum !== segIdx));
			this.lightIndices = remapRecords(this.lightIndices).map(record => {
				const index = deltaStarts[record.index];
				return {...record, index, count: deltaStarts[record.index + record.count] - index};
			}).filter(record => record.count > 0);
			return true;
		}
	}

	function createPrefab(kind, game) {
		checkGame(game);
		const temp = createStarterMine(game);
		temp.objects = [];
		if (kind === 'arena') {
			const east = temp.extrudeSide(0, 2, 20);
			temp.extrudeSide(0, 4, 20);
			temp.extrudeSide(east, 4, 20);
			temp.setSegmentSpecial(0, 0);
		} else if (kind === 'energy') {
			temp.setSegmentSpecial(0, 1);
		} else if (kind === 'ctfBlue' || kind === 'ctfRed' || kind === 'ctf') {
			if (game !== 'd2')
				throw new Error('CTF base prefabs are only available in Descent 2.');
			temp.setSegmentSpecial(0, kind === 'ctfRed' ? 6 : 5);
		} else {
			throw new RangeError('Unknown prefab: ' + kind);
		}
		return temp.extractSegments(temp.segments.map((_, index) => index));
	}

	function createStarterMine(game) {
		const mine = new Mine(game);
		mine.vertices = [
			[10, 10, -10], [10, -10, -10], [-10, -10, -10], [-10, 10, -10],
			[10, 10, 10], [10, -10, 10], [-10, -10, 10], [-10, 10, 10],
		].map(point => vector(...point));
		const segment = newSegment([0, 1, 2, 3, 4, 5, 6, 7]);
		segment.special = 3;
		segment.value = 0;
		mine.segments.push(segment);
		mine.objects.push(
			{type: 4, id: 0, segnum: 0, pos: vector(0, 0, -5), orient: identity()},
			{type: 9, id: game === 'd1' ? 25 : 2, segnum: 0, pos: vector(0, 0, 5), orient: identity()},
		);
		return mine;
	}

	function fromParsedLevel(parsed, game = parsed.game) {
		const mine = new Mine(game);
		for (const field of FIELDS) {
			if (field !== 'game' && parsed[field] !== undefined)
				mine[field] = clone(parsed[field]);
		}
		mine.name = parsed.title || parsed.levelName || parsed.name || mine.name;
		mine.anarchyOnly = Boolean(parsed.anarchyOnly);
		for (const segment of mine.segments) {
			segment.value = segment.value ?? (segment.station === 0xff ? -1 : segment.station) ?? -1;
			delete segment.station;
			segment.sides = segment.sides.map((side, index) => ({...defaultSide(), ...side,
				portal: segment.children[index] !== SEGMENT_NONE}));
		}
		mine.segments.forEach((segment, segnum) => {
			segment.sides.forEach((side, sidenum) => {
				const wall = mine.walls[side.wall];
				if (wall && wall.segnum === -1)
					Object.assign(wall, {segnum, sidenum});
			});
		});
		return mine;
	}

	const api = {Mine, createStarterMine, createPrefab, fromParsedLevel, selectionIndices, isStart, SPECIALS,
		SIDE_VERTS, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE,
		WALL_BLASTABLE, WALL_DOOR, WALL_ILLUSION, WALL_OPEN, WALL_CLOSED, WALL_OVERLAY, WALL_CLOAKED,
		WALL_KEYS, WALL_FLAGS, FORCEFIELD_TEXTURE, WALL_OPTIONS, wallKind, wallInfo, wallLabel,
		TRIGGER_KINDS, PREFAB_OPTIONS, SIDE_VERTS, emptyTextureIndex, triggerKindOf, triggerLabel, sideCenterPoint};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.RebwebMapModel = api;
}(typeof window !== 'undefined' ? window : globalThis));
