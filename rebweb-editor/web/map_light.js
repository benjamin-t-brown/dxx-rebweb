/* Baked corner lighting and D2 delta-light links for the mine editor. */
(function (root) {
	'use strict';

	const node = typeof module !== 'undefined' && module.exports;
	const model = node ? require('./map_model.js') : root.RebwebMapModel;
	const {SIDE_VERTS, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE} = model;
	const FIX = 65536;
	const DELTA_SCALE = 32;

	const vector = (x, y, z) => ({x, y, z});
	const sub = (a, b) => vector(a.x - b.x, a.y - b.y, a.z - b.z);
	const add = (a, b) => vector(a.x + b.x, a.y + b.y, a.z + b.z);
	const cross = (a, b) => vector(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
	const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;

	function sideVisible(segment, sideIdx) {
		const child = segment.children[sideIdx];
		return child === SEGMENT_NONE || child === SEGMENT_EXIT || segment.sides[sideIdx].wall !== WALL_NONE;
	}

	function sideCenter(mine, segIdx, sideIdx) {
		const segment = mine.segments[segIdx];
		if (!segment || !Number.isInteger(sideIdx) || sideIdx < 0 || sideIdx > 5)
			return null;
		const points = SIDE_VERTS[sideIdx].map(slot => mine.vertices[segment.verts[slot]]);
		return vector(points.reduce((sum, p) => sum + p.x, 0) / 4,
			points.reduce((sum, p) => sum + p.y, 0) / 4,
			points.reduce((sum, p) => sum + p.z, 0) / 4);
	}

	function sideCorner(mine, segment, sideIdx, corner) {
		return mine.vertices[segment.verts[SIDE_VERTS[sideIdx][corner]]];
	}

	function textureLightingFromData(textures) {
		if (!textures)
			return () => 0;
		if (textures.lighting && textures.lighting.length)
			return index => textures.lighting[index] || 0;
		const fallback = new Float32Array(textures.count || 0);
		const size = textures.size || 64;
		const rgba = textures.rgba;
		if (rgba) {
			for (let index = 0; index < fallback.length; index++) {
				let sum = 0, count = 0;
				const base = index * size * size * 4;
				for (let p = 0; p < size * size; p++) {
					const o = base + p * 4;
					if (!rgba[o + 3])
						continue;
					sum += (rgba[o] * .2126 + rgba[o + 1] * .7152 + rgba[o + 2] * .0722) / 255;
					count++;
				}
				const average = count ? sum / count : 0;
				fallback[index] = average > .62 ? (average - .62) * 2.5 : 0;
			}
		}
		return index => fallback[index] || 0;
	}

	function lightFunction(option, textures) {
		if (typeof option === 'function')
			return option;
		if (option && Number.isFinite(option.length))
			return index => option[index] || 0;
		return textureLightingFromData(textures);
	}

	function paintedLight(mine, seg, side, corner) {
		const surface = mine.segments[seg]?.sides[side];
		return surface?.uvls?.[corner]?.l ?? .75;
	}

	// DLE-style bake: every visible, light-emitting face casts light to all visible face corners reachable
	// through open portals, with distance falloff, per-portal attenuation and an ambient floor.  For D2 it
	// also writes the destructible-light delta tables for each emitter.
	function bakeLighting(mine, options = {}) {
		if (!mine || !Array.isArray(mine.segments))
			throw new TypeError('Expected a mine');
		const lighting = lightFunction(options.textureLighting ?? options.lighting, options.textures);
		const ambient = options.ambient ?? .15;
		const radius = Math.max(1, options.radius ?? 160);
		const portalAttenuation = Math.max(0, Math.min(1, options.portalAttenuation ?? .82));
		const maxDistance = options.maxDistance ?? radius * 4;
		const maxLight = options.maxLight ?? 1.5;
		const generateDeltas = options.generateDeltas ?? mine.game === 'd2';
		if (![ambient, radius, portalAttenuation, maxDistance, maxLight].every(Number.isFinite) || ambient < 0 || maxLight < ambient)
			throw new RangeError('Lighting options are out of range.');

		const emitters = [];
		for (let segIdx = 0; segIdx < mine.segments.length; segIdx++) {
			const segment = mine.segments[segIdx];
			for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
				if (!sideVisible(segment, sideIdx))
					continue;
				const side = segment.sides[sideIdx];
				const primary = Number.isInteger(side.tmap) && side.tmap >= 0 ? lighting(side.tmap) : 0;
				const overlay = side.tmap2 !== undefined && side.tmap2 !== 0xffff ? lighting(side.tmap2 & 0x3fff) : 0;
				const intensity = Math.max(0, primary) + Math.max(0, overlay);
				if (intensity > 1e-6)
					emitters.push({segnum: segIdx, sidenum: sideIdx, pos: sideCenter(mine, segIdx, sideIdx), intensity});
			}
		}

		const portalCache = new Map();
		function propagation(segIdx) {
			if (portalCache.has(segIdx))
				return portalCache.get(segIdx);
			const levels = new Map([[segIdx, 1]]);
			const queue = [segIdx];
			for (let at = 0; at < queue.length; at++) {
				const current = queue[at];
				const segment = mine.segments[current];
				const currentLevel = levels.get(current);
				if (currentLevel < 1e-4)
					continue;
				for (let side = 0; side < 6; side++) {
					const child = segment.children[side];
					if (child === SEGMENT_NONE || child === SEGMENT_EXIT || child >= mine.segments.length)
						continue;
					const wall = segment.sides[side].wall !== WALL_NONE ? mine.walls[segment.sides[side].wall] : null;
					if (wall && wall.type !== 4)
						continue;
					if (levels.has(child))
						continue;
					levels.set(child, currentLevel * portalAttenuation);
					queue.push(child);
				}
			}
			portalCache.set(segIdx, levels);
			return levels;
		}

		const totals = new Map();
		const emitterDeltas = [];
		for (const emitter of emitters) {
			const levels = propagation(emitter.segnum);
			const deltas = new Map();
			for (const [segIdx, attenuation] of levels) {
				const segment = mine.segments[segIdx];
				for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
					if (!sideVisible(segment, sideIdx))
						continue;
					const side = segment.sides[sideIdx];
					if (side.uvls.length !== 4)
						continue;
					const key = segIdx + ':' + sideIdx;
					let target = totals.get(key);
					const bytes = [0, 0, 0, 0];
					let hasDelta = false;
					for (let corner = 0; corner < 4; corner++) {
						const point = sideCorner(mine, segment, sideIdx, corner);
						const distance = Math.hypot(point.x - emitter.pos.x, point.y - emitter.pos.y, point.z - emitter.pos.z);
						if (distance > maxDistance)
							continue;
						const falloff = 1 / (1 + (distance / radius) ** 2);
						const contribution = emitter.intensity * attenuation * falloff;
						if (contribution <= 1e-6)
							continue;
						if (!target) {
							target = [0, 0, 0, 0];
							totals.set(key, target);
						}
						target[corner] += contribution;
						const byte = Math.max(0, Math.min(255, Math.round(contribution * DELTA_SCALE)));
						bytes[corner] = byte;
						if (byte)
							hasDelta = true;
					}
					if (generateDeltas && hasDelta)
						deltas.set(key, {segnum: segIdx, sidenum: sideIdx, light: bytes});
				}
			}
			if (deltas.size)
				emitterDeltas.push({segnum: emitter.segnum, sidenum: emitter.sidenum, records: [...deltas.values()]});
		}

		const snapshots = [];
		let changedFaces = 0;
		for (let segIdx = 0; segIdx < mine.segments.length; segIdx++) {
			const segment = mine.segments[segIdx];
			let segmentChanged = false;
			for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
				if (!sideVisible(segment, sideIdx))
					continue;
				const side = segment.sides[sideIdx];
				if (side.uvls.length !== 4)
					continue;
				const total = totals.get(segIdx + ':' + sideIdx);
				let sideChanged = false;
				const values = side.uvls.map((uvl, corner) => {
					const value = Math.max(.02, Math.min(maxLight, ambient + (total ? total[corner] : 0)));
					const rounded = Math.round(value * 10000) / 10000;
					if (Math.abs(rounded - uvl.l) > 1e-9)
						sideChanged = true;
					return rounded;
				});
				if (sideChanged) {
					segmentChanged = true;
					snapshots.push({segIdx, sideIdx, values});
				}
			}
			if (segmentChanged)
				changedFaces++;
		}

		let deltaLights = [];
		let lightIndices = [];
		if (generateDeltas && mine.game === 'd2') {
			emitterDeltas.sort((a, b) => a.segnum - b.segnum || a.sidenum - b.sidenum);
			outer: for (const emitter of emitterDeltas) {
				emitter.records.sort((a, b) => a.segnum - b.segnum || a.sidenum - b.sidenum);
				for (let offset = 0; offset < emitter.records.length; offset += 255) {
					const chunk = emitter.records.slice(offset, offset + 255);
					if (deltaLights.length + chunk.length > 32000)
						break outer;
					lightIndices.push({segnum: emitter.segnum, sidenum: emitter.sidenum,
						count: chunk.length, index: deltaLights.length});
					for (const record of chunk)
						deltaLights.push({segnum: record.segnum, sidenum: record.sidenum, light: record.light.slice()});
				}
			}
			lightIndices.sort((a, b) => a.segnum - b.segnum || a.sidenum - b.sidenum);
		}
		const deltasChanged = generateDeltas && mine.game === 'd2' &&
			(JSON.stringify(deltaLights) !== JSON.stringify(mine.deltaLights) ||
			 JSON.stringify(lightIndices) !== JSON.stringify(mine.lightIndices));

		if (!snapshots.length && !deltasChanged)
			return {changed: false, faces: 0, emitters: emitters.length,
				deltaLights: mine.deltaLights.length, lightIndices: mine.lightIndices.length};

		mine.pushSnapshot();
		for (const {segIdx, sideIdx, values} of snapshots) {
			const uvl = mine.segments[segIdx].sides[sideIdx].uvls;
			values.forEach((value, corner) => { uvl[corner].l = value; });
		}
		if (generateDeltas && mine.game === 'd2') {
			mine.deltaLights = deltaLights;
			mine.lightIndices = lightIndices;
		}
		for (const segment of mine.segments) {
			let sum = 0, count = 0;
			for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
				if (!sideVisible(segment, sideIdx) || segment.sides[sideIdx].uvls.length !== 4)
					continue;
				for (const uvl of segment.sides[sideIdx].uvls) {
					sum += uvl.l;
					count++;
				}
			}
			if (count)
				segment.staticLight = Math.max(0, Math.min(0x7fffffff, Math.round(sum / count * FIX)));
		}
		return {changed: true, faces: changedFaces, emitters: emitters.length,
			deltaLights: generateDeltas && mine.game === 'd2' ? deltaLights.length : mine.deltaLights.length,
			lightIndices: generateDeltas && mine.game === 'd2' ? lightIndices.length : mine.lightIndices.length};
	}

	// Add or replace one manual D2 delta-light link: a light source side casts a per-corner subtraction on a
	// target side.  `values` are the four 0..255 delta bytes stored in the level.
	function setDeltaLight(mine, sourceSeg, sourceSide, targetSeg, targetSide, values) {
		if (mine.game !== 'd2')
			throw new Error('Delta lights are only supported in Descent 2.');
		if (!mine.segments[sourceSeg] || !mine.segments[targetSeg] ||
			![sourceSide, targetSide].every(side => Number.isInteger(side) && side >= 0 && side < 6))
			throw new RangeError('Invalid delta light segment or side.');
		const light = Array.from(values || [], value => Math.max(0, Math.min(255, Math.round(value)))).slice(0, 4);
		while (light.length < 4)
			light.push(0);
		const groups = mine.lightIndices.map(record => ({segnum: record.segnum, sidenum: record.sidenum,
			records: mine.deltaLights.slice(record.index, record.index + record.count).map(record => ({...record, light: record.light.slice()}))}))
			.filter(group => group.segnum !== sourceSeg || group.sidenum !== sourceSide);
		const sourceGroup = {segnum: sourceSeg, sidenum: sourceSide, records: []};
		const existing = mine.lightIndices.find(record => record.segnum === sourceSeg && record.sidenum === sourceSide);
		if (existing)
			sourceGroup.records = mine.deltaLights.slice(existing.index, existing.index + existing.count)
				.map(record => ({...record, light: record.light.slice()}));
		const target = sourceGroup.records.find(record => record.segnum === targetSeg && record.sidenum === targetSide);
		if (target)
			target.light = light;
		else
			sourceGroup.records.push({segnum: targetSeg, sidenum: targetSide, light});
		groups.push(sourceGroup);
		groups.sort((a, b) => a.segnum - b.segnum || a.sidenum - b.sidenum);
		const deltaLights = [];
		const lightIndices = [];
		for (const group of groups) {
			for (let offset = 0; offset < group.records.length; offset += 255) {
				const chunk = group.records.slice(offset, offset + 255);
				lightIndices.push({segnum: group.segnum, sidenum: group.sidenum, count: chunk.length, index: deltaLights.length});
				deltaLights.push(...chunk);
			}
		}
		mine.pushSnapshot();
		mine.deltaLights = deltaLights;
		mine.lightIndices = lightIndices;
		return summaryOf(mine);
	}

	function summaryOf(mine) {
		return mine.deltaLights.map((record, index) => ({index, segnum: record.segnum, sidenum: record.sidenum, light: record.light.slice()}));
	}

	const api = {bakeLighting, textureLightingFromData, sideCenter, sideVisible, paintedLight, setDeltaLight, DELTA_SCALE};
	if (node)
		module.exports = api;
	else
		root.RebwebLight = api;
}(typeof window !== 'undefined' ? window : globalThis));
