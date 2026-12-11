/*
 * Interactive Descent Automap-style map preview (P7-06).
 *
 * Draws the parsed mine from map_parser.js as a depth-cued 3D wireframe in a
 * plain 2D canvas: orbit (drag), pan (right/shift-drag or middle-drag), zoom
 * (wheel or +/-), and reset (double-click, the Reset View button, or 0).
 * Multiplayer landmarks are colour coded and listed in a toggleable legend:
 * weapon/powerup spawns, player start points, the reactor/control center, the
 * energy centers and the exit tunnel.
 *
 * The module never requires a canvas: in a DOM without a 2D context it keeps
 * its state, updates the status text and the legend, and simply draws nothing.
 * That keeps the shell usable (and testable) everywhere.
 */
(function (root) {
	'use strict';

	// The engine's segment vertex quads (common/main/cglobal.cpp Side_to_verts):
	// WLEFT, WTOP, WRIGHT, WBOTTOM, WBACK, WFRONT.
	const SIDE_VERTS = [
		[7, 6, 2, 3],
		[0, 4, 7, 3],
		[0, 1, 5, 4],
		[2, 6, 5, 1],
		[4, 5, 6, 7],
		[3, 2, 1, 0],
	];
	// The 12 unique cube edges of that vertex layout.
	const EDGES = [
		[0, 1], [1, 2], [2, 3], [3, 0], [1, 5], [5, 4],
		[4, 0], [7, 6], [6, 2], [3, 7], [6, 5], [7, 4],
	];

	const DEFAULT_VIEW = {yaw: -0.62, pitch: 0.52, zoom: 1, panX: 0, panY: 0};

	const GROUPS = [
		{key: 'primary', label: 'Primary weapons', color: '#ffb020'},
		{key: 'secondary', label: 'Secondary weapons', color: '#ff5a5a'},
		{key: 'defensive', label: 'Shields, energy & ammo', color: '#4aa3ff'},
		{key: 'special', label: 'Cloak, invulnerability & specials', color: '#c07bff'},
		{key: 'key', label: 'Keys, flags & orbs', color: '#7fffd4'},
		{key: 'other', label: 'Other powerups', color: '#dddddd'},
		{key: 'players', label: 'Player start points', color: '#39e6a0'},
		{key: 'reactor', label: 'Reactor / Control Center', color: '#ff3030'},
		{key: 'energy', label: 'Energy centers', color: '#62ff8a'},
		{key: 'exit', label: 'Exit tunnel', color: '#ffe066'},
	];
	const GROUP_BY_KEY = new Map(GROUPS.map(function (g) { return [g.key, g]; }));

	// The 8 vertices of a segment are addressed through their shared vertex
	// table, so shared cube edges collapse to a single line.
	function buildScene(level) {
		const verts = level.vertices;
		const vertices = function (seg) {
			const out = new Array(8);
			for (let i = 0; i < 8; i++) {
				const id = seg.verts[i];
				if (!(id >= 0 && id < verts.length))
					return null;
				out[i] = verts[id];
			}
			return out;
		};
		const seen = new Set();
		const edges = [];
		const wallQuads = [];
		let doorSides = level.doorSides instanceof Map ? level.doorSides : new Map();
		for (const seg of level.segments) {
			const v = vertices(seg);
			if (!v)
				continue;
			for (const [a, b] of EDGES) {
				const ga = seg.verts[a];
				const gb = seg.verts[b];
				const key = ga < gb ? ga + ':' + gb : gb + ':' + ga;
				if (seen.has(key))
					continue;
				seen.add(key);
				edges.push([v[a], v[b]]);
			}
			for (let side = 0; side < 6; side++) {
				const info = seg.sides[side];
				if (!info || info.wall === 0xffff)
					continue;
				const quad = SIDE_VERTS[side].map(function (i) { return v[i]; });
				wallQuads.push({quad: quad, door: doorSides.get(seg.index + ':' + side) === true, segnum: seg.index, side: side});
			}
		}
		return {edges: edges, wallQuads: wallQuads, level: level};
	}

	function clamp(n, lo, hi) { return n < lo ? lo : n > hi ? hi : n; }

	function project(point, frame) {
		const dx = point.x - frame.center.x;
		const dy = point.y - frame.center.y;
		const dz = point.z - frame.center.z;
		const cy = Math.cos(frame.view.yaw);
		const sy = Math.sin(frame.view.yaw);
		const cp = Math.cos(frame.view.pitch);
		const sp = Math.sin(frame.view.pitch);
		const x1 = dx * cy - dz * sy;
		const z1 = dx * sy + dz * cy;
		const y2 = dy * cp - z1 * sp;
		const depth = dy * sp + z1 * cp;
		const scale = frame.scale * frame.view.zoom;
		const perspective = 1 / (1 + depth / (frame.radius * 4));
		const zoomScale = scale * perspective;
		return {
			x: frame.width / 2 + x1 * zoomScale + frame.view.panX,
			y: frame.height / 2 - y2 * zoomScale + frame.view.panY,
			depth: depth,
			scale: zoomScale,
		};
	}

	function frameFor(level, view, width, height) {
		const radius = Math.max(1, level.radius || 1);
		return {
			center: level.center || {x: 0, y: 0, z: 0},
			view: view,
			radius: radius,
			scale: Math.min(width, height) * 0.42 / radius,
			width: width,
			height: height,
		};
	}

	function depthAlpha(depth, radius) {
		const t = clamp((depth + radius) / (radius * 2), 0, 1);
		return 0.18 + (1 - t) * 0.7;
	}

	function create(options) {
		const opts = options || {};
		const canvas = opts.canvas || null;
		const status = opts.status || null;
		const legend = opts.legend || null;
		const resetButton = opts.reset || null;
		const legendToggle = opts.legendToggle || null;
		const title = opts.title || null;
		const doc = opts.document || (typeof document !== 'undefined' ? document : null);
		const keepView = !!opts.keepView;
		// A still image: the view is never changed by the mouse, wheel or keyboard.
		const still = !!opts.still;
		const view = Object.assign({}, DEFAULT_VIEW, opts.view || {});
		const state = {
			level: null,
			scene: null,
			view: view,
			message: 'No map selected.',
			busy: false,
			legendVisible: false,
			groupsOff: new Set(),
			markers: [],
			counts: {},
			width: opts.width || 560,
			height: opts.height || 300,
			dragging: null,
			hover: null,
			hoverKey: '',
			context: undefined,
		};
		let disposed = false;

		function width() { return Math.max(1, Number(canvas && canvas.width) || state.width); }
		function height() { return Math.max(1, Number(canvas && canvas.height) || state.height); }

		// The authored 560x300 buffer is a fallback: the Create Game preview is
		// stretched to fill its column, so the buffer follows the displayed CSS
		// size times the device pixel ratio and stays sharp.
		function pixelRatio() {
			const explicit = Number(opts.devicePixelRatio);
			if (explicit > 0)
				return explicit;
			const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
			const dpr = win ? Number(win.devicePixelRatio) : 1;
			return dpr > 0 ? dpr : 1;
		}

		function displayedSize() {
			if (!canvas)
				return null;
			let w = 0, h = 0;
			if (typeof canvas.getBoundingClientRect === 'function') {
				const rect = canvas.getBoundingClientRect();
				if (rect) {
					w = Number(rect.width) || 0;
					h = Number(rect.height) || 0;
				}
			}
			if (!w)
				w = Number(canvas.clientWidth) || 0;
			if (!h)
				h = Number(canvas.clientHeight) || 0;
			return w > 1 && h > 1 ? {width: w, height: h} : null;
		}

		// Returns true when the backing store changed, so a resize can redraw.
		function syncCanvasSize() {
			if (!canvas)
				return false;
			const size = displayedSize();
			if (!size)
				return false;
			const ratio = pixelRatio();
			const w = Math.max(1, Math.round(size.width * ratio));
			const h = Math.max(1, Math.round(size.height * ratio));
			if (w === Number(canvas.width) && h === Number(canvas.height))
				return false;
			canvas.width = w;
			canvas.height = h;
			return true;
		}

		// Pointer events arrive in CSS pixels; markers live in buffer pixels, so
		// hit-testing and panning convert through the canvas's displayed rect.
		function pointerMetrics() {
			const rect = canvas && typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
			const w = width(), h = height();
			if (!rect || !(Number(rect.width) > 0) || !(Number(rect.height) > 0))
				return {left: 0, top: 0, scaleX: 1, scaleY: 1};
			return {left: Number(rect.left) || 0, top: Number(rect.top) || 0,
				scaleX: w / Number(rect.width), scaleY: h / Number(rect.height)};
		}

		function pointerPosition(e) {
			const m = pointerMetrics();
			return {x: ((e.clientX || 0) - m.left) * m.scaleX,
				y: ((e.clientY || 0) - m.top) * m.scaleY,
				scaleX: m.scaleX, scaleY: m.scaleY};
		}

		function context() {
			if (state.context !== undefined)
				return state.context;
			state.context = null;
			if (canvas && typeof canvas.getContext === 'function') {
				try {
					state.context = canvas.getContext('2d') || null;
				} catch (e) {
					state.context = null;
				}
			}
			return state.context;
		}

		function setTitle(text) {
			if (title)
				title.textContent = text || 'Map Preview';
		}

		function setStatus(text, kind) {
			state.message = String(text || '');
			state.busy = kind === 'busy';
			if (status) {
				status.textContent = state.message;
				status.hidden = !state.message;
				if (status.classList) {
					status.classList.toggle('busy', !!state.busy);
					status.classList.toggle('err', kind === 'error');
				}
			}
		}

		function countsFor(level) {
			const counts = {};
			const add = function (key, n) { counts[key] = (counts[key] || 0) + (n === undefined ? 1 : n); };
			for (const p of level.powerups || [])
				add(p.key && GROUP_BY_KEY.has(p.key) ? p.key : 'other');
			if ((level.playerStarts || []).length)
				add('players', (level.playerStarts || []).length);
			if (level.reactor)
				add('reactor');
			if ((level.energyCenters || []).length)
				add('energy', (level.energyCenters || []).length);
			if (level.exit)
				add('exit');
			return counts;
		}

		function buildLegend() {
			state.counts = state.level ? countsFor(state.level) : {};
			if (!legend)
				return;
			legend.textContent = '';
			if (!state.level) {
				legend.hidden = true;
				return;
			}
			if (!doc || typeof doc.createElement !== 'function') {
				legend.hidden = !state.legendVisible;
				return;
			}
			legend.hidden = !state.legendVisible;
			for (const group of GROUPS) {
				const count = state.counts[group.key] || 0;
				if (!count)
					continue;
				const item = doc.createElement('li');
				item.className = 'map-preview-legend-item';
				item.dataset.key = group.key;
				item.dataset.color = group.color;
				item.textContent = group.label + ' ' + count;
				item.title = count + ' ' + group.label.toLowerCase() + (state.groupsOff.has(group.key) ? ' (hidden)' : ' (shown)');
				if (state.groupsOff.has(group.key)) {
					item.dataset.off = '1';
					if (item.classList)
						item.classList.add('off');
				}
				item.addEventListener('click', function () {
					toggleGroup(group.key);
				});
				item.tabIndex = 0;
				item.setAttribute('role', 'button');
				item.addEventListener('keydown', function (e) {
					if (e.key === 'Enter' || e.key === ' ') {
						if (typeof e.preventDefault === 'function')
							e.preventDefault();
						toggleGroup(group.key);
					}
				});
				legend.appendChild(item);
			}
			if (!legend.children.length) {
				const item = doc.createElement('li');
				item.className = 'map-preview-legend-empty';
				item.textContent = 'No landmarks found in this level.';
				legend.appendChild(item);
			}
		}

		function toggleGroup(key) {
			if (!GROUP_BY_KEY.has(key))
				return false;
			if (state.groupsOff.has(key))
				state.groupsOff.delete(key);
			else
				state.groupsOff.add(key);
			const off = state.groupsOff.has(key);
			if (legend && legend.children) {
				for (const item of legend.children) {
					if (!item.dataset || item.dataset.key !== key)
						continue;
					item.dataset.off = off ? '1' : '';
					if (item.classList)
						item.classList.toggle('off', off);
					item.setAttribute('aria-pressed', off ? 'false' : 'true');
					item.title = (state.counts[key] || 0) + ' ' + GROUP_BY_KEY.get(key).label.toLowerCase() + (off ? ' (hidden)' : ' (shown)');
				}
			}
			render();
			return !off;
		}

		function setLegendVisible(on) {
			state.legendVisible = on !== false;
			if (legendToggle)
				legendToggle.checked = state.legendVisible;
			buildLegend();
		}

		function markersFor(level) {
			const list = [];
			const visible = function (key) { return !state.groupsOff.has(key); };
			for (const p of level.powerups || []) {
				const key = p.key && GROUP_BY_KEY.has(p.key) ? p.key : 'other';
				if (!visible(key))
					continue;
				list.push({kind: 'powerup', key: key, color: GROUP_BY_KEY.get(key).color,
					label: p.label + ' (segment ' + p.segnum + ')', short: p.label, point: p.pos});
			}
			(level.playerStarts || []).forEach(function (p, i) {
				if (!visible('players'))
					return;
				list.push({kind: 'player', key: 'players', color: '#39e6a0',
					label: 'Player ' + (i + 1) + ' start (segment ' + p.segnum + ')', short: 'P' + (i + 1), point: p.pos});
			});
			if (level.reactor && visible('reactor'))
				list.push({kind: 'reactor', key: 'reactor', color: '#ff3030', label: 'Reactor / Control Center (segment ' + level.reactor.segnum + ')', short: 'REACTOR', point: level.reactor.pos});
			if (visible('energy')) {
				for (const segnum of level.energyCenters || []) {
					const seg = level.segments[segnum];
					if (!seg)
						continue;
					list.push({kind: 'energy', key: 'energy', color: '#62ff8a',
						label: 'Energy center (segment ' + segnum + ')', short: 'ENERGY', point: segmentCenter(level, seg)});
				}
			}
			if (level.exit && visible('exit')) {
				const seg = level.segments[level.exit.segnum];
				if (seg)
					list.push({kind: 'exit', key: 'exit', color: '#ffe066',
						label: 'Exit tunnel (segment ' + level.exit.segnum + ')', short: 'EXIT', point: segmentCenter(level, seg)});
			}
			return list;
		}

		function segmentCenter(level, seg) {
			let x = 0, y = 0, z = 0, n = 0;
			for (let i = 0; i < 8; i++) {
				const v = level.vertices[seg.verts[i]];
				if (!v)
					continue;
				x += v.x; y += v.y; z += v.z; n++;
			}
			return n ? {x: x / n, y: y / n, z: z / n} : {x: 0, y: 0, z: 0};
		}

		function drawBackground(ctx, w, h) {
			if (typeof ctx.createLinearGradient === 'function') {
				const gradient = ctx.createLinearGradient(0, 0, 0, h);
				gradient.addColorStop(0, '#08131c');
				gradient.addColorStop(1, '#020407');
				ctx.fillStyle = gradient;
			} else
				ctx.fillStyle = '#050a10';
			ctx.fillRect(0, 0, w, h);
		}

		function drawWalls(ctx, scene, frame, radius) {
			const quads = scene.wallQuads.slice().sort(function (a, b) {
				return averageDepth(a.quad, frame) - averageDepth(b.quad, frame);
			});
			for (const info of quads) {
				const pts = info.quad.map(function (p) { return project(p, frame); });
				ctx.beginPath();
				ctx.moveTo(pts[0].x, pts[0].y);
				for (let i = 1; i < pts.length; i++)
					ctx.lineTo(pts[i].x, pts[i].y);
				ctx.closePath();
				const depth = averageDepth(info.quad, frame);
				const alpha = clamp(0.05 + (1 - clamp((depth + radius) / (radius * 2), 0, 1)) * 0.18, 0.04, 0.3);
				ctx.fillStyle = info.door ? 'rgba(255, 176, 32, ' + (alpha * 2.1).toFixed(3) + ')'
					: 'rgba(120, 165, 205, ' + alpha.toFixed(3) + ')';
				ctx.fill();
			}
		}

		function averageDepth(points, frame) {
			let sum = 0;
			for (const p of points)
				sum += project(p, frame).depth;
			return sum / points.length;
		}

		function drawEdges(ctx, scene, frame, radius) {
			const lines = [];
			for (const [a, b] of scene.edges) {
				const pa = project(a, frame);
				const pb = project(b, frame);
				lines.push({a: pa, b: pb, depth: (pa.depth + pb.depth) / 2});
			}
			lines.sort(function (x, y) { return y.depth - x.depth; });
			for (const line of lines) {
				const alpha = depthAlpha(line.depth, radius);
				ctx.strokeStyle = 'rgba(126, 208, 255, ' + alpha.toFixed(3) + ')';
				ctx.lineWidth = alpha > 0.55 ? 1.25 : 0.7;
				ctx.beginPath();
				ctx.moveTo(line.a.x, line.a.y);
				ctx.lineTo(line.b.x, line.b.y);
				ctx.stroke();
			}
		}

		function drawMarker(ctx, marker, frame, hovered) {
			const p = project(marker.point, frame);
			const r = Math.max(3.5, Math.min(9, p.scale * 1.4));
			marker.x = p.x;
			marker.y = p.y;
			marker.depth = p.depth;
			ctx.save();
			ctx.strokeStyle = marker.color;
			ctx.fillStyle = marker.color;
			ctx.lineWidth = hovered ? 2.2 : 1.4;
			if (marker.kind === 'player') {
				ctx.beginPath();
				ctx.moveTo(p.x, p.y - r);
				ctx.lineTo(p.x + r, p.y + r * 0.8);
				ctx.lineTo(p.x - r, p.y + r * 0.8);
				ctx.closePath();
				ctx.stroke();
				ctx.globalAlpha = 0.32;
				ctx.fill();
				ctx.globalAlpha = 1;
			} else if (marker.kind === 'reactor') {
				ctx.beginPath();
				for (let i = 0; i < 6; i++) {
					const angle = Math.PI / 3 * i - Math.PI / 6;
					const px = p.x + Math.cos(angle) * r;
					const py = p.y + Math.sin(angle) * r;
					if (i)
						ctx.lineTo(px, py);
					else
						ctx.moveTo(px, py);
				}
				ctx.closePath();
				ctx.globalAlpha = 0.4;
				ctx.fill();
				ctx.globalAlpha = 1;
				ctx.stroke();
			} else if (marker.kind === 'energy') {
				ctx.beginPath();
				ctx.arc(p.x, p.y, r * 0.8, 0, Math.PI * 2);
				ctx.stroke();
				ctx.beginPath();
				ctx.moveTo(p.x - r, p.y);
				ctx.lineTo(p.x + r, p.y);
				ctx.moveTo(p.x, p.y - r);
				ctx.lineTo(p.x, p.y + r);
				ctx.stroke();
			} else if (marker.kind === 'exit') {
				ctx.beginPath();
				ctx.moveTo(p.x - r, p.y + r);
				ctx.lineTo(p.x, p.y - r);
				ctx.lineTo(p.x + r, p.y + r);
				ctx.stroke();
			} else {
				ctx.beginPath();
				ctx.moveTo(p.x, p.y - r);
				ctx.lineTo(p.x + r, p.y);
				ctx.lineTo(p.x, p.y + r);
				ctx.lineTo(p.x - r, p.y);
				ctx.closePath();
				ctx.fill();
				ctx.strokeStyle = '#000';
				ctx.lineWidth = 0.8;
				ctx.stroke();
			}
			if (marker.short && (marker.kind !== 'powerup' || hovered)) {
				if (typeof ctx.fillText === 'function') {
					ctx.font = (marker.kind === 'reactor' ? 'bold 11px' : '10px') + " 'NotoSans', sans-serif";
					ctx.textAlign = 'center';
					ctx.fillStyle = marker.color;
					ctx.fillText(marker.short, p.x, p.y - r - 4);
				}
			}
			ctx.restore();
		}

		function drawTooltip(ctx, marker, w, h) {
			if (!marker || typeof ctx.fillText !== 'function')
				return;
			ctx.save();
			ctx.font = "12px 'NotoSans', sans-serif";
			const text = marker.label;
			const metrics = typeof ctx.measureText === 'function' ? ctx.measureText(text) : null;
			const tw = (metrics && metrics.width) || text.length * 6.4;
			let x = clamp(marker.x + 10, 4, Math.max(4, w - tw - 14));
			let y = clamp(marker.y - 12, 16, h - 6);
			ctx.fillStyle = 'rgba(0, 0, 0, 0.82)';
			ctx.fillRect(x - 4, y - 13, tw + 10, 18);
			ctx.strokeStyle = marker.color;
			ctx.lineWidth = 1;
			ctx.strokeRect(x - 4, y - 13, tw + 10, 18);
			ctx.fillStyle = '#f0f4f8';
			ctx.textAlign = 'left';
			ctx.fillText(text, x + 1, y);
			ctx.restore();
		}

		function drawEmpty(ctx, w, h) {
			if (typeof ctx.fillText !== 'function')
				return;
			ctx.save();
			ctx.fillStyle = '#8aa0b4';
			ctx.font = "13px 'NotoSans', sans-serif";
			ctx.textAlign = 'center';
			const lines = String(state.message || 'No map selected.').split('\n').slice(0, 3);
			lines.forEach(function (line, i) {
				ctx.fillText(line, w / 2, h / 2 - (lines.length - 1) * 9 + i * 18);
			});
			ctx.restore();
		}

		function render() {
			if (disposed)
				return;
			syncCanvasSize();
			const ctx = context();
			const w = width();
			const h = height();
			state.markers = [];
			if (!ctx) {
				updateStatusLine();
				return;
			}
			ctx.save();
			drawBackground(ctx, w, h);
			if (!state.level || !state.scene) {
				drawEmpty(ctx, w, h);
				ctx.restore();
				return;
			}
			const frame = frameFor(state.level, state.view, w, h);
			drawWalls(ctx, state.scene, frame, frame.radius);
			drawEdges(ctx, state.scene, frame, frame.radius);
			const markers = markersFor(state.level);
			markers.sort(function (a, b) {
				return project(b.point, frame).depth - project(a.point, frame).depth;
			});
			state.markers = markers;
			let hovered = null;
			if (state.hoverKey)
				hovered = markers.find(function (m) { return markerKey(m) === state.hoverKey; }) || null;
			state.hover = hovered;
			for (const marker of markers)
				drawMarker(ctx, marker, frame, hovered === marker);
			if (hovered)
				drawTooltip(ctx, hovered, w, h);
			ctx.restore();
			updateStatusLine();
		}

		function updateStatusLine() {
			if (state.busy)
				return;
			if (!state.level) {
				setStatus(state.message || 'No map selected.');
				return;
			}
			const level = state.level;
			const s = level.stats || {};
			const parts = [];
			if (s.segments)
				parts.push(s.segments + ' segments');
			if (s.powerups)
				parts.push(s.powerups + ' spawns');
			if (s.players)
				parts.push(s.players + ' player starts');
			if (level.reactor)
				parts.push('reactor');
			if (s.energyCenters)
				parts.push(s.energyCenters + ' energy');
			setStatus((level.name || 'Level') + ' - ' + parts.join(', '));
		}

		function setLevel(level) {
			if (!level || !Array.isArray(level.segments) || !Array.isArray(level.vertices)) {
				setMessage('This level could not be read.');
				return null;
			}
			let scene;
			try {
				scene = buildScene(level);
			} catch (e) {
				setMessage('This level could not be displayed.');
				return null;
			}
			state.level = level;
			state.scene = scene;
			state.busy = false;
			state.hover = null;
			state.hoverKey = '';
			if (!keepView) {
				state.view.zoom = 1;
				state.view.panX = 0;
				state.view.panY = 0;
			}
			if (title)
				setTitle(level.name || 'Level');
			buildLegend();
			render();
			return level;
		}

		function setMessage(text, kind) {
			state.level = null;
			state.scene = null;
			state.markers = [];
			state.counts = {};
			state.hover = null;
			state.hoverKey = '';
			if (legend) {
				legend.textContent = '';
				legend.hidden = true;
			}
			setTitle('Map Preview');
			setStatus(text || 'No map selected.', kind || 'empty');
			render();
		}

		function setBusy(text) {
			setStatus(text || 'Loading map...', 'busy');
			if (state.level)
				render();
		}

		function resetView() {
			state.view.yaw = DEFAULT_VIEW.yaw;
			state.view.pitch = DEFAULT_VIEW.pitch;
			state.view.zoom = 1;
			state.view.panX = 0;
			state.view.panY = 0;
			render();
			return state.view;
		}

		function setView(next) {
			if (!next)
				return state.view;
			if (Number.isFinite(next.yaw))
				state.view.yaw = next.yaw;
			if (Number.isFinite(next.pitch))
				state.view.pitch = clamp(next.pitch, -1.45, 1.45);
			if (Number.isFinite(next.zoom))
				state.view.zoom = clamp(next.zoom, 0.2, 8);
			if (Number.isFinite(next.panX))
				state.view.panX = next.panX;
			if (Number.isFinite(next.panY))
				state.view.panY = next.panY;
			render();
			return state.view;
		}

		function hitTest(x, y, tolerance) {
			let best = null;
			let bestDistance = Number(tolerance) > 0 ? Number(tolerance) : 14;
			for (const marker of state.markers) {
				if (marker.x === undefined)
					continue;
				const d = Math.hypot(marker.x - x, marker.y - y);
				if (d <= bestDistance) {
					best = marker;
					bestDistance = d;
				}
			}
			return best;
		}

		function markerKey(marker) {
			return marker ? marker.kind + '|' + marker.label : '';
		}

		function onMouseDown(e) {
			const metrics = pointerMetrics();
			const drag = {mode: 'orbit', x: e.clientX || 0, y: e.clientY || 0,
				scaleX: metrics.scaleX, scaleY: metrics.scaleY};
			if (e.button === 2 || e.button === 1 || e.shiftKey)
				drag.mode = 'pan';
			state.dragging = drag;
			if (canvas && canvas.setAttribute)
				canvas.setAttribute('data-dragging', state.dragging.mode);
			if (typeof e.preventDefault === 'function')
				e.preventDefault();
		}

		function onMouseMove(e) {
			const x = e.clientX || 0;
			const y = e.clientY || 0;
			if (state.dragging) {
				// Rotation follows CSS pixels (a drag feels the same at any DPR); panning moves the projected
				// mine, which lives in buffer pixels, so it scales.
				const dx = x - state.dragging.x;
				const dy = y - state.dragging.y;
				state.dragging.x = x;
				state.dragging.y = y;
				if (state.dragging.mode === 'pan') {
					state.view.panX += dx * (state.dragging.scaleX || 1);
					state.view.panY += dy * (state.dragging.scaleY || 1);
				} else {
					state.view.yaw += dx * 0.01;
					state.view.pitch = clamp(state.view.pitch + dy * 0.01, -1.45, 1.45);
				}
				render();
				return;
			}
			const pointer = pointerPosition(e);
			const found = hitTest(pointer.x, pointer.y, 14 * Math.max(pointer.scaleX, pointer.scaleY));
			const key = markerKey(found);
			if (key !== state.hoverKey) {
				state.hoverKey = key;
				state.hover = found;
				if (canvas) {
					canvas.title = found ? found.label : '';
					if (typeof canvas.setAttribute === 'function')
						canvas.setAttribute('aria-label', found ? found.label : 'Interactive 3D automap preview. Drag to orbit, right-drag to pan, wheel to zoom, double-click to reset.');
				}
				render();
			}
		}

		function onMouseUp() {
			state.dragging = null;
			if (canvas && canvas.setAttribute)
				canvas.removeAttribute && canvas.removeAttribute('data-dragging');
		}

		function onWheel(e) {
			const delta = Number(e.deltaY) || (Number(e.wheelDelta) ? -Number(e.wheelDelta) : 0);
			state.view.zoom = clamp(state.view.zoom * Math.exp(-delta * 0.0015), 0.2, 8);
			if (typeof e.preventDefault === 'function')
				e.preventDefault();
			render();
		}

		function onKeyDown(e) {
			const key = e.key;
			if (key === 'ArrowLeft') state.view.yaw -= 0.12;
			else if (key === 'ArrowRight') state.view.yaw += 0.12;
			else if (key === 'ArrowUp') state.view.pitch = clamp(state.view.pitch - 0.1, -1.45, 1.45);
			else if (key === 'ArrowDown') state.view.pitch = clamp(state.view.pitch + 0.1, -1.45, 1.45);
			else if (key === '+' || key === '=') state.view.zoom = clamp(state.view.zoom * 1.15, 0.2, 8);
			else if (key === '-' || key === '_') state.view.zoom = clamp(state.view.zoom / 1.15, 0.2, 8);
			else if (key === '0' || key === 'Home') {
				resetView();
				if (typeof e.preventDefault === 'function')
					e.preventDefault();
				return;
			} else
				return;
			if (typeof e.preventDefault === 'function')
				e.preventDefault();
			render();
		}

		// The buffer tracks the displayed size: a ResizeObserver redraws when the
		// Create Game column grows or the window changes, with a plain window
		// resize listener as the fallback.  Observation is idempotent and removed
		// on dispose, so repeated modal opens never stack observers.
		let resizeObserver = null;
		let resizeWindow = null;

		function onResize() {
			if (disposed)
				return;
			render();
		}

		function observeSize() {
			if (!canvas || resizeObserver || resizeWindow || disposed)
				return;
			const Ctor = opts.ResizeObserver ||
				(doc && doc.defaultView && doc.defaultView.ResizeObserver) ||
				(typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
			if (typeof Ctor === 'function') {
				try {
					resizeObserver = new Ctor(onResize);
					if (typeof resizeObserver.observe === 'function')
						resizeObserver.observe(canvas);
					return;
				} catch (e) {
					resizeObserver = null;
				}
			}
			const win = (doc && doc.defaultView) || (typeof window !== 'undefined' ? window : null);
			if (win && typeof win.addEventListener === 'function') {
				resizeWindow = win;
				win.addEventListener('resize', onResize);
			}
		}

		function stopObserving() {
			if (resizeObserver) {
				if (typeof resizeObserver.disconnect === 'function')
					resizeObserver.disconnect();
				resizeObserver = null;
			}
			if (resizeWindow) {
				if (typeof resizeWindow.removeEventListener === 'function')
					resizeWindow.removeEventListener('resize', onResize);
				resizeWindow = null;
			}
		}

		observeSize();

		if (canvas && !still && typeof canvas.addEventListener === 'function') {
			canvas.addEventListener('mousedown', onMouseDown);
			canvas.addEventListener('mousemove', onMouseMove);
			canvas.addEventListener('mouseup', onMouseUp);
			canvas.addEventListener('mouseleave', function () {
				onMouseUp();
				state.hoverKey = '';
				state.hover = null;
				if (canvas)
					canvas.title = '';
				render();
			});
			canvas.addEventListener('wheel', onWheel);
			canvas.addEventListener('dblclick', function () { resetView(); });
			canvas.addEventListener('keydown', onKeyDown);
			canvas.addEventListener('contextmenu', function (e) { if (typeof e.preventDefault === 'function') e.preventDefault(); });
		}
		if (resetButton && typeof resetButton.addEventListener === 'function')
			resetButton.addEventListener('click', function () { resetView(); });
		if (legendToggle) {
			legendToggle.checked = state.legendVisible;
			if (typeof legendToggle.addEventListener === 'function')
				legendToggle.addEventListener('click', function () { setLegendVisible(!!legendToggle.checked); });
			if (typeof legendToggle.addEventListener === 'function')
				legendToggle.addEventListener('change', function () { setLegendVisible(!!legendToggle.checked); });
		}

		setStatus('No map selected.');
		render();

		return {
			setLevel: setLevel,
			setMessage: setMessage,
			setBusy: setBusy,
			setTitle: setTitle,
			render: render,
			resetView: resetView,
			getView: function () { return Object.assign({}, state.view); },
			setView: setView,
			hitTest: hitTest,
			toggleGroup: toggleGroup,
			setLegendVisible: setLegendVisible,
			markers: function () { return state.markers.slice(); },
			counts: function () { return Object.assign({}, state.counts); },
			legendItems: function () { return legend ? Array.from(legend.children || []) : []; },
			level: function () { return state.level; },
			scene: function () { return state.scene; },
			hover: function () { return state.hover; },
			message: function () { return state.message; },
			dispose: function () {
				disposed = true;
				stopObserving();
				state.level = null;
				state.scene = null;
				state.markers = [];
				if (legend)
					legend.textContent = '';
			},
			// Test hooks.
			_project: function (point) { return project(point, frameFor(state.level || {center: {x: 0, y: 0, z: 0}, radius: 1}, state.view, width(), height())); },
			context: context,
		};
	}

	const api = {
		create: create,
		buildScene: buildScene,
		project: project,
		frameFor: frameFor,
		EDGES: EDGES,
		SIDE_VERTS: SIDE_VERTS,
		GROUPS: GROUPS,
		DEFAULT_VIEW: DEFAULT_VIEW,
	};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxMapPreview = api;
}(typeof window !== 'undefined' ? window : globalThis));
