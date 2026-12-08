/*
 * In-browser match replay player.
 *
 * The dedicated server records a self-contained binary replay (see
 * common/main/replay.h): level geometry, timestamped player snapshots and
 * weapon/kill/door/powerup/chat events.  This module parses that file and
 * drives a canvas viewer with Follow-Cam, Free-Fly, Automap, variable speed,
 * pause/resume, timeline seeking and kill bookmarks.  It is deliberately
 * separate from the WASM engine: a replay can be watched without booting or
 * locking the mouse.
 */
(function (root) {
	'use strict';

	const MAGIC = 'DXRPLY01';
	const VERSION = 1;
	const MAX_METADATA = 64 * 1024;
	const MAX_PLAYERS = 16;
	const MAX_EVENT_TEXT = 192;
	const FIX = 65536;

	const EVENT = {
		weapon_fire: 1, kill: 2, suicide: 3, door: 4, powerup: 5,
		chat: 6, join: 7, leave: 8, level_end: 9,
	};

	function fail(message) {
		const err = new Error('Invalid replay: ' + message);
		err.code = 'EREPLAY';
		throw err;
	}

	function crc32(bytes, end) {
		let crc = 0xffffffff;
		for (let i = 0; i < end; i++) {
			crc ^= bytes[i];
			for (let bit = 0; bit < 8; bit++)
				crc = (crc >>> 1) ^ (0xedb88320 & (0 - (crc & 1)));
		}
		return (~crc) >>> 0;
	}

	function readText(bytes, start, length) {
		if (typeof TextDecoder === 'function')
			return new TextDecoder().decode(bytes.subarray(start, start + length));
		let out = '';
		for (let i = 0; i < length; i++)
			out += String.fromCharCode(bytes[start + i]);
		return out;
	}

	function toFix(value) {
		return value / FIX;
	}

	function decodePlayer(bytes, view, at) {
		const flags = bytes[at + 1], team = bytes[at + 2];
		const p = {
			id: bytes[at], flags: flags, team: team,
			shields: view.getInt16(at + 3, true), energy: view.getInt16(at + 5, true),
			score: view.getInt32(at + 7, true), kills: view.getUint16(at + 11, true),
			deaths: view.getUint16(at + 13, true),
			pos: [toFix(view.getInt32(at + 15, true)), toFix(view.getInt32(at + 19, true)), toFix(view.getInt32(at + 23, true))],
			fwd: [toFix(view.getInt32(at + 27, true)), toFix(view.getInt32(at + 31, true)), toFix(view.getInt32(at + 35, true))],
			up: [toFix(view.getInt32(at + 39, true)), toFix(view.getInt32(at + 43, true)), toFix(view.getInt32(at + 47, true))],
			primary: bytes[at + 51], secondary: bytes[at + 52], laser: bytes[at + 53],
		};
		normalize(p.fwd);
		normalize(p.up);
		return p;
	}

	function normalize(v) {
		const n = Math.hypot(v[0], v[1], v[2]);
		if (n > 1e-6) {
			v[0] /= n;
			v[1] /= n;
			v[2] /= n;
		} else {
			v[0] = 0; v[1] = 0; v[2] = 1;
		}
	}

	function cross(a, b) {
		return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
	}

	/*
	 * Project a world point into viewport pixels.  Descent uses a left-handed
	 * basis whose identity orientation is rvec=(1,0,0), uvec=(0,1,0),
	 * fvec=(0,0,1), so the right vector is uvec x fvec (not fvec x uvec) and
	 * the view up is fvec x right.  Keeping this here, outside the canvas
	 * viewer, lets the Node tests assert the handedness without a DOM.
	 */
	function projectWorldPoint(pos, pose, width, height) {
		let f = pose.fwd;
		const fn = Math.hypot(f[0], f[1], f[2]);
		f = fn > 1e-6 ? [f[0] / fn, f[1] / fn, f[2] / fn] : [0, 0, 1];
		const u = pose.up;
		let r = cross(u, f);
		const rn = Math.hypot(r[0], r[1], r[2]);
		if (rn > 1e-6)
			r = [r[0] / rn, r[1] / rn, r[2] / rn];
		else
			r = [1, 0, 0];
		const up = cross(f, r);
		const rel = [pos[0] - pose.pos[0], pos[1] - pose.pos[1], pos[2] - pose.pos[2]];
		const x = rel[0] * r[0] + rel[1] * r[1] + rel[2] * r[2];
		const y = rel[0] * up[0] + rel[1] * up[1] + rel[2] * up[2];
		const z = rel[0] * f[0] + rel[1] * f[1] + rel[2] * f[2];
		if (z <= 1) return null;
		const focal = Math.min(width, height) * 1.15;
		return [width / 2 + x * focal / z, height / 2 - y * focal / z, z];
	}

	function parse(buffer) {
		const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
		if (bytes.length < 16)
			fail('file is too short');
		for (let i = 0; i < MAGIC.length; i++)
			if (bytes[i] !== MAGIC.charCodeAt(i))
				fail('bad magic');
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (view.getUint16(8, true) !== VERSION)
			fail('unsupported version');
		const game = bytes[10];
		if (game !== 1 && game !== 2)
			fail('unknown game');
		const metadataLength = view.getUint32(12, true);
		if (metadataLength > MAX_METADATA || 16 + metadataLength > bytes.length)
			fail('bad metadata length');
		let metadata = {};
		try {
			metadata = JSON.parse(readText(bytes, 16, metadataLength));
		} catch (e) {
			fail('metadata is not JSON');
		}
		let at = 16 + metadataLength;
		const result = {
			game: game === 1 ? 'd1' : 'd2',
			metadata: metadata,
			map: {vertices: [], segments: [], edges: []},
			snapshots: [], events: [], duration: 0, recordCount: 0,
			names: new Map(),
		};
		const metadataPlayers = metadata.players || metadata.scoreboard || [];
		for (const p of metadataPlayers)
			if (p && p.callsign != null)
				result.names.set(Number(p.pnum != null ? p.pnum : p.id), String(p.callsign));
		let records = 0, lastTime = 0, haveMap = false, haveEnd = false;
		while (at < bytes.length) {
			if (bytes.length - at < 9)
				fail('truncated record header');
			const type = bytes[at];
			const time = view.getUint32(at + 1, true);
			const length = view.getUint32(at + 5, true);
			at += 9;
			if (length > bytes.length - at)
				fail('truncated record');
			if (type === 0x7f) {
				if (length !== 4 || bytes.length - at !== 8)
					fail('trailing data after end record');
				if (view.getUint32(at, true) !== records)
					fail('record count mismatch');
				if (view.getUint32(at + 4, true) !== crc32(bytes, at + 4))
					fail('checksum mismatch');
				result.duration = time;
				result.recordCount = records;
				at += 8;
				haveEnd = true;
				break;
			}
			if (records && time < lastTime)
				fail('records are out of order');
			lastTime = time;
			if (type === 1) {
				if (haveMap || records !== 0 || length < 8)
					fail('bad map record');
				const vertices = view.getUint32(at, true);
				const segments = view.getUint32(at + 4, true);
				if (vertices > 200000 || segments > 100000 || length !== 8 + vertices * 12 + segments * 40)
					fail('map size mismatch');
				let p = at + 8;
				for (let i = 0; i < vertices; i++, p += 12)
					result.map.vertices.push([toFix(view.getInt32(p, true)), toFix(view.getInt32(p + 4, true)), toFix(view.getInt32(p + 8, true))]);
				for (let i = 0; i < segments; i++, p += 40) {
					const verts = [], children = [], walls = [];
					for (let j = 0; j < 8; j++) verts.push(view.getUint16(p + j * 2, true));
					for (let j = 0; j < 6; j++) children.push(view.getInt16(p + 16 + j * 2, true));
					for (let j = 0; j < 6; j++) walls.push(view.getUint16(p + 28 + j * 2, true));
					result.map.segments.push({verts: verts, children: children, walls: walls});
				}
				haveMap = true;
				result.map.edges = buildEdges(result.map.segments, result.map.vertices.length);
			} else if (type === 2) {
				if (!haveMap || length < 1)
					fail('bad snapshot record');
				const count = bytes[at];
				if (count > MAX_PLAYERS || length !== 1 + count * 54)
					fail('snapshot size mismatch');
				const players = [];
				let p = at + 1;
				for (let i = 0; i < count; i++, p += 54)
					players.push(decodePlayer(bytes, view, p));
				result.snapshots.push({t: time, players: players});
			} else if (type === 3) {
				if (!haveMap || length < 6)
					fail('bad event record');
				const textLength = bytes[at + 5];
				if (textLength > MAX_EVENT_TEXT || length !== 6 + textLength)
					fail('event text size mismatch');
				const kind = bytes[at];
				if (kind < EVENT.weapon_fire || kind > EVENT.level_end)
					fail('unknown event type');
				const event = {
					t: time, type: kind, player: bytes[at + 1], other: bytes[at + 2],
					detail: view.getInt16(at + 3, true),
					text: textLength ? readText(bytes, at + 6, textLength) : '',
				};
				result.events.push(event);
				if (kind === EVENT.join && event.text)
					result.names.set(event.player, event.text);
			} else {
				fail('unknown record type ' + type);
			}
			at += length;
			records++;
		}
		if (!haveEnd)
			fail('missing end record');
		if (!haveMap)
			fail('missing map record');
		if (at !== bytes.length)
			fail('trailing data');
		if (!result.snapshots.length)
			fail('no snapshots');
		for (const [id, name] of result.names)
			if (!result.names.has(id))
				result.names.set(id, name);
		return result;
	}

	function buildEdges(segments, vertexCount) {
		const seen = new Set();
		const edges = [];
		const add = function (a, b) {
			if (a >= vertexCount || b >= vertexCount || a === b)
				return;
			const key = a < b ? a * 100000 + b : b * 100000 + a;
			if (seen.has(key))
				return;
			seen.add(key);
			edges.push([a, b]);
		};
		const cycle = [0, 1, 2, 3, 0, 4, 5, 6, 7, 4];
		for (const s of segments) {
			for (let i = 0; i < 4; i++) {
				add(s.verts[cycle[i]], s.verts[cycle[i + 1]]);
				add(s.verts[cycle[i + 5]], s.verts[cycle[i + 6]]);
				add(s.verts[i], s.verts[i + 4]);
			}
		}
		return edges;
	}

	function playerColor(id) {
		const palette = ['#56d6ff', '#ff6b6b', '#ffd166', '#8affc1', '#c792ff', '#ff9f43', '#5eead4', '#f472b6',
			'#a3e635', '#60a5fa', '#fca5a5', '#fde68a'];
		return palette[Math.abs(Number(id) || 0) % palette.length];
	}

	function playerName(replay, id) {
		const name = replay && replay.names ? replay.names.get(Number(id)) : '';
		return name || ('P' + (Number(id) + 1));
	}

	function formatTime(ms) {
		const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
		const m = Math.floor(total / 60), s = total % 60;
		return m + ':' + String(s).padStart(2, '0');
	}

	function lerp(a, b, f) {
		return a + (b - a) * f;
	}

	function lerpVector(a, b, f) {
		return [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f)];
	}

	/*
	 * Pure playback state machine.  The DOM viewer and the shell both mutate
	 * this object, and the Node tests exercise it without a canvas.
	 */
	function createPlayer(replay) {
		if (!replay || !replay.snapshots || !replay.snapshots.length)
			throw new Error('replay has no snapshots');
		const snapshots = replay.snapshots;
		const state = {
			replay: replay,
			duration: replay.duration || snapshots[snapshots.length - 1].t,
			time: 0,
			playing: true,
			speed: 1,
			follow: null,
			freeFly: false,
			automap: false,
			free: {center: [0, 0, 0], yaw: 0.6, pitch: -0.35, distance: 150},
			pose: null,
		};

		function snapshotIndex(t) {
			let lo = 0, hi = snapshots.length - 1;
			if (t <= snapshots[0].t) return 0;
			while (lo < hi) {
				const mid = (lo + hi + 1) >> 1;
				if (snapshots[mid].t <= t) lo = mid; else hi = mid - 1;
			}
			return lo;
		}

		let idsCache = null;
		function activeIds() {
			if (idsCache)
				return idsCache;
			const ids = [];
			for (const s of snapshots)
				for (const p of s.players)
					if (ids.indexOf(p.id) < 0)
						ids.push(p.id);
			ids.sort(function (a, b) { return a - b; });
			idsCache = ids;
			return ids;
		}

		function pickFollow() {
			const ids = activeIds();
			if (!ids.length) return null;
			if (state.follow == null || ids.indexOf(state.follow) < 0)
				state.follow = ids[0];
			return state.follow;
		}

		function sample(t) {
			const i = snapshotIndex(t);
			const a = snapshots[i];
			const b = snapshots[Math.min(i + 1, snapshots.length - 1)];
			const dt = b.t - a.t;
			const f = dt > 0 ? Math.min(1, Math.max(0, (t - a.t) / dt)) : 0;
			const byId = new Map();
			for (const p of a.players) {
				const next = b.players.find(function (q) { return q.id === p.id; });
				const out = Object.assign({}, p);
				if (next) {
					out.pos = lerpVector(p.pos, next.pos, f);
					out.fwd = lerpVector(p.fwd, next.fwd, f);
					out.up = lerpVector(p.up, next.up, f);
				}
				byId.set(p.id, out);
			}
			return {t: t, index: i, players: Array.from(byId.values())};
		}

		function currentPose() {
			const frame = sample(state.time);
			const id = pickFollow();
			const followed = id == null ? null : frame.players.find(function (p) { return p.id === id; });
			if (state.freeFly) {
				const cp = Math.cos(state.free.pitch), sp = Math.sin(state.free.pitch);
				const dir = [Math.sin(state.free.yaw) * cp, sp, Math.cos(state.free.yaw) * cp];
				const pos = [
					state.free.center[0] - dir[0] * state.free.distance,
					state.free.center[1] - dir[1] * state.free.distance,
					state.free.center[2] - dir[2] * state.free.distance,
				];
				const fwd = [dir[0], dir[1], dir[2]];
				normalize(fwd);
				return {pos: pos, fwd: fwd, up: [0, 1, 0], followed: id, frame: frame, mode: 'free'};
			}
			if (followed) {
				normalize(followed.fwd);
				normalize(followed.up);
				return {pos: followed.pos.slice(), fwd: followed.fwd.slice(), up: followed.up.slice(), followed: id, frame: frame, mode: 'follow'};
			}
			return {pos: [0, 0, 0], fwd: [0, 0, 1], up: [0, 1, 0], followed: null, frame: frame, mode: 'follow'};
		}

		const api = {
			get state() { return state; },
			get replay() { return state.replay; },
			get time() { return state.time; },
			get duration() { return state.duration; },
			get speed() { return state.speed; },
			get playing() { return state.playing; },
			get freeFly() { return state.freeFly; },
			get automap() { return state.automap; },
			get follow() { pickFollow(); return state.follow; },
			ids: activeIds,
			names: function () { return replay.names; },
			name: function (id) { return playerName(replay, id); },
			color: playerColor,
			formatTime: formatTime,
			sample: sample,
			pose: currentPose,
			play: function () { if (state.time >= state.duration) state.time = 0; state.playing = true; },
			pause: function () { state.playing = false; },
			toggle: function () { if (state.playing) api.pause(); else api.play(); },
			setSpeed: function (value) {
				const speeds = [0.25, 0.5, 1, 2, 4];
				value = Number(value);
				state.speed = speeds.indexOf(value) >= 0 ? value : 1;
			},
			seek: function (ms) {
				state.time = Math.min(state.duration, Math.max(0, Number(ms) || 0));
			},
			update: function (dtMs) {
				if (!state.playing) return false;
				state.time += Math.max(0, Number(dtMs) || 0) * state.speed;
				if (state.time >= state.duration) {
					state.time = state.duration;
					state.playing = false;
				}
				return true;
			},
			cycleFollow: function (direction) {
				const ids = activeIds();
				if (!ids.length) return;
				let i = ids.indexOf(pickFollow());
				i = (i + (direction < 0 ? -1 : 1) + ids.length) % ids.length;
				state.follow = ids[i];
			},
			setFollow: function (id) {
				const ids = activeIds();
				if (ids.indexOf(Number(id)) >= 0) {
					state.follow = Number(id);
					return true;
				}
				return false;
			},
			toggleFreeFly: function () {
				if (state.freeFly) {
					state.freeFly = false;
					return;
				}
				/* Capture the follow pose before switching modes; currentPose()
				 * would otherwise return the stale free-fly camera. */
				const p = currentPose();
				state.freeFly = true;
				/* Start at the followed player's eye, looking where they look.
				 * The orbit target sits one view-distance ahead. */
				state.free.center = [p.pos[0] + p.fwd[0] * state.free.distance,
					p.pos[1] + p.fwd[1] * state.free.distance,
					p.pos[2] + p.fwd[2] * state.free.distance];
				state.free.yaw = Math.atan2(p.fwd[0], p.fwd[2]);
				state.free.pitch = Math.asin(Math.max(-1, Math.min(1, p.fwd[1])));
			},
			toggleAutomap: function () { state.automap = !state.automap; },
			orbit: function (dx, dy) {
				if (!state.freeFly) return;
				state.free.yaw -= dx * 0.005;
				state.free.pitch = Math.max(-1.45, Math.min(1.45, state.free.pitch - dy * 0.005));
			},
			pan: function (dx, dy) {
				if (!state.freeFly) return;
				const scale = state.free.distance * 0.002;
				/* Screen-relative pan: dragging right moves the scene right,
				 * dragging down moves it down. */
				const right = [Math.cos(state.free.yaw), 0, -Math.sin(state.free.yaw)];
				const forward = [Math.sin(state.free.yaw), 0, Math.cos(state.free.yaw)];
				state.free.center[0] -= (right[0] * dx - forward[0] * dy) * scale;
				state.free.center[2] -= (right[2] * dx - forward[2] * dy) * scale;
			},
			zoom: function (delta) {
				state.free.distance = Math.max(12, Math.min(1200, state.free.distance * (delta > 0 ? 1.12 : 0.89)));
			},
			bookmarks: function () {
				const out = [];
				for (const e of replay.events) {
					if (e.type !== EVENT.kill && e.type !== EVENT.suicide) continue;
					const killer = e.player === 0xff ? 'Environment' : playerName(replay, e.player);
					const victim = e.other === 0xff ? '?' : playerName(replay, e.other);
					out.push({
						t: e.t, label: e.type === EVENT.suicide ? (killer + ' self-destructed') : (killer + ' killed ' + victim),
						type: e.type, player: e.player, other: e.other,
					});
				}
				return out;
			},
			chat: function () {
				return replay.events.filter(function (e) { return e.type === EVENT.chat && e.text; })
					.map(function (e) { return {t: e.t, player: e.player, name: playerName(replay, e.player), text: e.text}; });
			},
		};
		pickFollow();
		return api;
	}

	/* ---------- canvas viewer ---------- */

	function createViewer(canvas, player, options) {
		options = options || {};
		const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
		const view = {
			canvas: canvas,
			ctx: ctx,
			running: false,
			last: 0,
			raf: 0,
			onFrame: options.onFrame || null,
			width: 0,
			height: 0,
			dragging: null,
			lastMouse: null,
		};

		function resize() {
			const w = Math.max(1, Number(canvas.width) || Number(canvas.clientWidth) || 960);
			const h = Math.max(1, Number(canvas.height) || Number(canvas.clientHeight) || 540);
			view.width = w;
			view.height = h;
		}

		function projectWorld(pos, pose, width, height) {
			return projectWorldPoint(pos, pose, width, height);
		}

		function drawWorld(replay, pose) {
			const vertices = replay.map.vertices;
			const projected = new Array(vertices.length);
			for (let i = 0; i < vertices.length; i++)
				projected[i] = projectWorld(vertices[i], pose, view.width, view.height);
			const near = recentDoors(player);
			ctx.lineWidth = 1;
			ctx.strokeStyle = 'rgba(74, 180, 190, 0.45)';
			ctx.beginPath();
			for (const edge of replay.map.edges) {
				const a = projected[edge[0]], b = projected[edge[1]];
				if (!a || !b) continue;
				ctx.moveTo(a[0], a[1]);
				ctx.lineTo(b[0], b[1]);
			}
			ctx.stroke();
			if (near.length) {
				ctx.strokeStyle = 'rgba(255, 196, 92, 0.9)';
				ctx.lineWidth = 2;
				ctx.beginPath();
				for (const seg of near) {
					const s = replay.map.segments[seg];
					if (!s) continue;
					for (let i = 0; i < 4; i++) {
						const a = projected[s.verts[i]], b = projected[s.verts[(i + 1) % 4]];
						if (!a || !b) continue;
						ctx.moveTo(a[0], a[1]);
						ctx.lineTo(b[0], b[1]);
					}
				}
				ctx.stroke();
			}
			drawPlayers3D(replay, pose, projected);
		}

		function drawPlayers3D(replay, pose, projected) {
			const frame = pose.frame || player.sample(player.time);
			for (const p of frame.players) {
				if (p.id === pose.followed && pose.mode === 'follow') continue;
				const at = projectWorld(p.pos, pose, view.width, view.height);
				if (!at) continue;
				const color = playerColor(p.id);
				ctx.fillStyle = color;
				ctx.beginPath();
				ctx.arc(at[0], at[1], Math.max(3, 140 / at[2]), 0, Math.PI * 2);
				ctx.fill();
				ctx.font = '12px monospace';
				ctx.fillStyle = 'rgba(230, 250, 255, 0.9)';
				ctx.fillText(playerName(replay, p.id), at[0] + 8, at[1] - 6);
			}
		}

		function drawAutomap(replay, pose) {
			const width = view.width, height = view.height;
			const frame = pose.frame || player.sample(player.time);
			const followed = frame.players.find(function (p) { return p.id === pose.followed; });
			const center = followed ? followed.pos : (pose.mode === 'free' ? player.state.free.center : [0, 0, 0]);
			const scale = Math.max(0.3, Math.min(3, (Math.min(width, height) / 260) * (player.state.freeFly ? 120 / player.state.free.distance : 1)));
			const sx = function (x) { return width / 2 + (x - center[0]) * scale; };
			/* A top-down view of Descent's left-handed world keeps +x to the
			 * right and +z up, matching the 3D projection (not a mirrored map). */
			const sz = function (z) { return height / 2 - (z - center[2]) * scale; };
			ctx.lineWidth = 1;
			ctx.strokeStyle = 'rgba(74, 180, 190, 0.5)';
			ctx.beginPath();
			for (const edge of replay.map.edges) {
				const a = replay.map.vertices[edge[0]], b = replay.map.vertices[edge[1]];
				ctx.moveTo(sx(a[0]), sz(a[2]));
				ctx.lineTo(sx(b[0]), sz(b[2]));
			}
			ctx.stroke();
			for (const p of frame.players) {
				const color = playerColor(p.id);
				const x = sx(p.pos[0]), y = sz(p.pos[2]);
				const heading = Math.atan2(-p.fwd[2], p.fwd[0]);
				ctx.fillStyle = color;
				ctx.beginPath();
				ctx.moveTo(x + Math.cos(heading) * 10, y + Math.sin(heading) * 10);
				ctx.lineTo(x + Math.cos(heading + 2.5) * 7, y + Math.sin(heading + 2.5) * 7);
				ctx.lineTo(x + Math.cos(heading - 2.5) * 7, y + Math.sin(heading - 2.5) * 7);
				ctx.closePath();
				ctx.fill();
				ctx.font = '12px monospace';
				ctx.fillStyle = 'rgba(230, 250, 255, 0.9)';
				ctx.fillText(playerName(replay, p.id), x + 10, y - 8);
			}
		}

		function recentDoors() {
			const out = [];
			const t = player.time;
			for (const e of player.replay.events) {
				if (e.type !== EVENT.door) continue;
				if (e.t <= t && t - e.t < 3000) out.push(e.detail);
			}
			return out;
		}

		function draw() {
			if (!ctx) return;
			resize();
			ctx.fillStyle = '#04090d';
			ctx.fillRect(0, 0, view.width, view.height);
			const pose = player.pose();
			view.pose = pose;
			if (player.automap)
				drawAutomap(player.replay, pose);
			else
				drawWorld(player.replay, pose);
			ctx.font = '13px monospace';
			ctx.fillStyle = 'rgba(180, 235, 245, 0.85)';
			ctx.fillText((player.automap ? 'AUTOMAP' : (player.freeFly ? 'FREE-FLY' : 'FOLLOW-CAM')) + '  ' +
				formatTime(player.time) + ' / ' + formatTime(player.duration) + '  ' + player.speed + 'x' +
				(player.playing ? '' : '  PAUSED'), 12, 22);
			if (view.onFrame) view.onFrame(player, view);
		}

		function frame(now) {
			if (!view.running) return;
			const dt = view.last ? Math.min(100, now - view.last) : 16;
			view.last = now;
			player.update(dt);
			draw();
			view.raf = root.requestAnimationFrame ? root.requestAnimationFrame(frame) : 0;
		}

		view.start = function () {
			if (view.running) return;
			view.running = true;
			view.last = 0;
			if (root.requestAnimationFrame)
				view.raf = root.requestAnimationFrame(frame);
			else
				draw();
		};
		view.stop = function () {
			view.running = false;
			if (view.raf && root.cancelAnimationFrame) root.cancelAnimationFrame(view.raf);
			view.raf = 0;
		};
		view.draw = draw;
		view.resize = resize;

		if (canvas && typeof canvas.addEventListener === 'function') {
			canvas.addEventListener('mousedown', function (e) {
				view.dragging = e.button === 2 || e.shiftKey ? 'pan' : 'orbit';
				view.lastMouse = [e.clientX, e.clientY];
				if (e.preventDefault) e.preventDefault();
			});
			canvas.addEventListener('mousemove', function (e) {
				if (!view.dragging || !view.lastMouse) return;
				const dx = e.clientX - view.lastMouse[0], dy = e.clientY - view.lastMouse[1];
				view.lastMouse = [e.clientX, e.clientY];
				if (!player.freeFly && !player.automap) player.toggleFreeFly();
				if (view.dragging === 'pan' || player.automap) player.pan(dx, dy);
				else player.orbit(dx, dy);
				if (e.preventDefault) e.preventDefault();
			});
			const end = function () { view.dragging = null; view.lastMouse = null; };
			canvas.addEventListener('mouseup', end);
			canvas.addEventListener('mouseleave', end);
			canvas.addEventListener('wheel', function (e) {
				player.zoom(e.deltaY);
				if (e.preventDefault) e.preventDefault();
			});
			canvas.addEventListener('contextmenu', function (e) { if (e.preventDefault) e.preventDefault(); });
		}
		return view;
	}

	const api = {
		parse: parse,
		createPlayer: createPlayer,
		createViewer: createViewer,
		projectWorld: projectWorldPoint,
		formatTime: formatTime,
		playerName: playerName,
		playerColor: playerColor,
		EVENT: EVENT,
		MAGIC: MAGIC,
	};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxReplay = api;
})(typeof window !== 'undefined' ? window : globalThis);
