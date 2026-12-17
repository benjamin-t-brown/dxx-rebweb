'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const parser = require('../../gateway/web/play/map_parser.js');
const model = require('./map_model.js');
const {createStarterMine, createPrefab, fromParsedLevel, SIDE_VERTS, SEGMENT_NONE, SEGMENT_EXIT, WALL_NONE} = model;
const {writeLevel, writeHog, writeMission} = require('./map_writer.js');
const mapLight = require('./map_light.js');

assert.equal(require('./map_parser.js'), parser);
const point = (x, y, z) => ({x, y, z});
const axisAndSign = [['x', -1], ['y', 1], ['x', 1], ['y', -1], ['z', 1], ['z', -1]];
const opposite = [2, 3, 0, 1, 5, 4];

function starterAndExtrusion(game) {
	const starter = createStarterMine(game);
	assert.equal(starter.game, game);
	assert.equal(starter.dirty, false);
	assert.equal(starter.anarchyOnly, true);
	assert.equal(starter.segments.length, 1);
	assert.equal(starter.vertices.length, 8);
	assert.equal(starter.segments[0].special, 3);
	assert.ok(starter.segments[0].sides.every(side => side.tmap !== 0xffff && side.uvls.every(uvl => uvl.l > 0)));
	assert.deepEqual(starter.objects.map(obj => obj.type), [4, 9]);
	assert.equal(starter.objects[0].id, 0);
	assert.equal(starter.undo(), false);

	for (const [side, [axis, sign]] of axisAndSign.entries()) {
		const mine = createStarterMine(game);
		assert.ok(mine.checkConvexity(0));
		for (const coordinate of ['x', 'y', 'z']) {
			assert.equal(Math.min(...mine.vertices.map(v => v[coordinate])), -10);
			assert.equal(Math.max(...mine.vertices.map(v => v[coordinate])), 10);
		}
		assert.equal(mine.extrudeSide(0, side, 12.5), 1);
		assert.equal(mine.dirty, true);
		assert.equal(mine.vertices.length, 12);
		assert.ok(mine.checkConvexity(1));
		const source = mine.segments[0];
		const added = mine.segments[1];
		assert.equal(source.children[side], 1);
		assert.equal(added.children[opposite[side]], 0);
		assert.equal(added.staticLight, source.staticLight);
		assert.deepEqual(new Set(SIDE_VERTS[side].map(slot => source.verts[slot])),
			new Set(SIDE_VERTS[opposite[side]].map(slot => added.verts[slot])));
		assert.ok(mine.vertices.slice(8).every(vertex => vertex[axis] === sign * 22.5));
		assert.throws(() => mine.extrudeSide(0, side, 10), /connection/);
		assert.throws(() => mine.extrudeSide(0, (side + 1) % 6, 0), /positive/);
		assert.equal(mine.undo(), true);
		assert.equal(mine.dirty, false);
		assert.equal(mine.segments[0].children[side], SEGMENT_NONE);
		assert.equal(mine.vertices.length, 8);
		assert.equal(mine.redo(), true);
		assert.ok(mine.dirty);
		assert.equal(mine.segments[0].children[side], 1);
	}
}

function topologyAndHistory() {
	const mine = createStarterMine('d2');
	mine.extrudeSide(0, 4, 20);
	mine.extrudeSide(1, 4, 20);
	mine.objects.push({type: 7, id: 1, pos: point(0, 0, 20), segnum: 1},
		{type: 7, id: 2, pos: point(0, 0, 40), segnum: 2});
	mine.segments[2].children[4] = SEGMENT_EXIT;
	mine.segments[1].sides[0].wall = 0;
	mine.segments[2].sides[0].wall = 1;
	mine.walls.push({segnum: 1, sidenum: 0, type: 2, linkedWall: 1},
		{segnum: 2, sidenum: 0, type: 2, linkedWall: 0});
	mine.triggers = [{type: 0, links: [{segnum: 1, sidenum: 0}, {segnum: 2, sidenum: 0}]}];
	mine.reactorLinks = [{segnum: 2, sidenum: 0}];
	mine.deltaLights = [{segnum: 1, sidenum: 0}, {segnum: 2, sidenum: 0}];
	mine.lightIndices = [{segnum: 0, sidenum: 1, index: 0, count: 2}];
	mine.dirty = false;
	assert.equal(mine.deleteSegment(1), true);
	assert.equal(mine.segments.length, 2);
	assert.equal(mine.vertices.length, 16);
	assert.equal(mine.segments[0].children[4], SEGMENT_NONE);
	assert.equal(mine.segments[1].children[5], SEGMENT_NONE);
	assert.equal(mine.segments[1].children[4], SEGMENT_EXIT);
	assert.equal(mine.segments[1].sides[0].wall, 0);
	assert.equal(mine.walls[0].linkedWall, WALL_NONE);
	assert.deepEqual(mine.objects.map(o => [o.id, o.segnum]), [[0, 0], [2, 0], [2, 1]]);
	assert.deepEqual(mine.triggers[0].links, [{segnum: 1, sidenum: 0}]);
	assert.deepEqual(mine.reactorLinks, [{segnum: 1, sidenum: 0}]);
	assert.deepEqual(mine.lightIndices, [{segnum: 0, sidenum: 1, index: 0, count: 1}]);
	assert.ok(mine.checkConvexity(0) && mine.checkConvexity(1));

	assert.equal(mine.undo(), true);
	assert.equal(mine.dirty, false);
	assert.equal(mine.objects.length, 4);
	assert.equal(mine.redo(), true);
	assert.equal(mine.dirty, true);
	assert.equal(mine.undo(), true);
	mine.pushSnapshot();
	mine.name = 'Branch';
	assert.equal(mine.redo(), false);
	assert.throws(() => mine.deleteSegment(9), /segment/);

	for (let i = 0; i < 105; i++) {
		mine.pushSnapshot();
		mine.name = String(i);
	}
	for (let i = 0; i < 100; i++)
		assert.equal(mine.undo(), true);
	assert.equal(mine.undo(), false);
	assert.equal(mine.name, '4');
	for (let i = 0; i < 100; i++)
		assert.equal(mine.redo(), true);
	assert.equal(mine.redo(), false);
}

function convexity() {
	const mine = createStarterMine('d1');
	assert.equal(mine.checkConvexity(2), false);
	mine.vertices[4].z = 12;
	assert.equal(mine.checkConvexity(0), true);
	mine.vertices[4] = point(0, 0, 0);
	assert.equal(mine.checkConvexity(0), false);
	assert.throws(() => mine.extrudeSide(0, 4, 10), /not convex/);
	assert.equal(mine.dirty, false);
	for (const vertex of mine.vertices)
		vertex.z = 0;
	assert.equal(mine.checkConvexity(0), false);
	const inverted = createStarterMine('d1');
	inverted.vertices.forEach(vertex => { vertex.x *= -1; });
	assert.equal(inverted.checkConvexity(0), false);
}

function binaryRoundTrip(game, version) {
	const mine = createStarterMine(game);
	const d1 = game === 'd1';
	mine.name = 'Editor Arena';
	mine.anarchyOnly = version !== 7;
	mine.extrudeSide(0, 4, 20);
	mine.extrudeSide(1, 4, 20);
	mine.vertices[0].x += 0.000021;
	mine.segments[1].special = 1;
	mine.segments[1].value = 1;
	mine.segments[1].staticLight = 0x90000;
	mine.segments[2].special = 4;
	mine.segments[2].matcen = 0;
	mine.segments[2].value = 2;
	mine.segments[2].children[4] = SEGMENT_EXIT;
	mine.segments[2].sides[4].portal = true;
	mine.segments[2].sides[0].wall = 0;
	const surface = mine.segments[2].sides[0];
	surface.tmap = 9;
	surface.tmap2 = 0x8006;
	surface.uvls[0] = {u: -0.75, v: 1.125, l: 1.75};
	mine.walls.push({segnum: 2, sidenum: 0, type: 2, hps: 3 * 65536, trigger: 0, clip: 1});
	const link = {segnum: 2, sidenum: 0};
	mine.triggers.push({type: 0, flags: d1 ? 33 : 2, value: 12345, time: 0, links: [link]});
	mine.reactorLinks.push(link);
	mine.matcens.push({robots: d1 ? [7] : [7, 0x80000000], segnum: 2, station: 2});
	if (!d1) {
		mine.flickeringLights.push({segnum: 1, sidenum: 0, mask: 0xaabbccdd, timer: -1, delay: 4096});
		mine.lightIndices.push({segnum: 1, sidenum: 0, count: 1, index: 0});
		mine.deltaLights.push({segnum: 2, sidenum: 0, light: [1, 2, 3, 4]});
		mine.secretReturn.segnum = 2;
	}
	for (let id = 1; id <= 7; id++)
		mine.objects.push({type: 4, id, segnum: 1, pos: point(id - 4, 0, 20)});
	const orient = {rvec: point(0, 0, -1), uvec: point(0, 1, 0), fvec: point(1, 0, 0)};
	mine.objects.push({type: 7, id: 13, segnum: 2, pos: point(0, 1, 41), orient, count: 196});

	const files = writeMission(mine, 'arena', {version});
	assert.equal(files.descriptorName, 'arena.' + (d1 ? 'msn' : 'mn2'));
	const mission = parser.parseDescriptor(files.descriptor);
	assert.deepEqual(mission, {title: mine.name, levels: [files.levelName], anarchyOnly: mine.anarchyOnly});
	assert.equal(Buffer.from(files.hog).subarray(0, 3).toString(), 'DHF');
	const hog = parser.parseHog(files.hog);
	const level = parser.hogEntry(hog, files.levelName.toUpperCase());
	assert.deepEqual(level, files.level);
	assert.equal(Buffer.from(level).subarray(0, 4).toString(), 'LVLP');
	const bytes = new DataView(level.buffer, level.byteOffset, level.byteLength);
	const gameOffset = bytes.getInt32(12, true);
	assert.equal(bytes.getUint16(gameOffset, true), 0x6705);
	assert.equal(bytes.getUint16(gameOffset + 2, true), d1 ? 25 : 32);
	assert.equal(bytes.getInt32(gameOffset + 103, true), 42);
	assert.equal(bytes.getInt32(gameOffset + 111, true), 1);
	if (d1)
		assert.equal(bytes.getInt32(16, true), level.length);
	else
		assert.equal(bytes.getInt32(gameOffset + 135, true), 1);

	const parsed = parser.parseLevel(level, {name: files.levelName});
	assert.deepEqual(parsed.warnings, []);
	assert.equal(parsed.game, game);
	assert.equal(parsed.version, version);
	assert.equal(parsed.levelName, mine.name);
	assert.equal(parsed.segments.length, mine.segments.length);
	assert.equal(parsed.vertices.length, mine.vertices.length);
	for (let i = 0; i < parsed.vertices.length; i++) {
		for (const axis of ['x', 'y', 'z'])
			assert.ok(Math.abs(parsed.vertices[i][axis] - mine.vertices[i][axis]) <= 0.5 / 65536);
	}
	parsed.segments.forEach((seg, i) => {
		for (const key of ['verts', 'children', 'special', 'matcen', 'staticLight'])
			assert.deepEqual(seg[key], mine.segments[i][key]);
	});
	assert.equal(parsed.exit.segnum, 2);
	assert.equal(parsed.segments[2].sides[0].tmap2, surface.tmap2);
	assert.deepEqual(parsed.segments[2].sides[0].uvls, surface.uvls);
	assert.deepEqual(parsed.playerStarts.map(o => o.id), [0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(parsed.objects[0].movementData.length, 64);
	assert.equal(parsed.objects[1].control, 16);
	assert.equal(parsed.objects[9].control, 13);
	assert.deepEqual(parsed.objects[9].orient, orient);
	assert.deepEqual(parsed.objects[9].controlData, [196, 0, 0, 0]);
	assert.deepEqual(parsed.triggers, mine.triggers);
	assert.deepEqual(parsed.reactorLinks, mine.reactorLinks);
	assert.deepEqual(parsed.matcens, mine.matcens);
	assert.deepEqual(parsed.lightIndices, mine.lightIndices);
	assert.deepEqual(parsed.deltaLights, mine.deltaLights);

	const imported = fromParsedLevel({...parsed, ...mission});
	assert.equal(imported.dirty, false);
	assert.equal(imported.anarchyOnly, mine.anarchyOnly);
	assert.equal(imported.name, mine.name);
	assert.equal(imported.segments[2].value, 2);
	assert.deepEqual(imported.walls, parsed.walls);
	assert.deepEqual(writeLevel(imported), level);
	imported.segments[2].sides[0].uvls[0].u = 0;
	assert.equal(parsed.segments[2].sides[0].uvls[0].u, -0.75);
}

function browserModules() {
	const browser = vm.createContext({});
	vm.runInContext('window = globalThis', browser);
	for (const script of ['../../gateway/web/play/map_parser.js', 'map_parser.js', 'map_model.js', 'map_writer.js'])
		vm.runInContext(fs.readFileSync(path.join(__dirname, script), 'utf8'), browser);
	const result = vm.runInContext(`
		const starter = RebwebMapModel.createStarterMine('d2');
		RebwebMapParser.parseLevel(RebwebMapWriter.writeLevel(starter)).stats.segments;
	`, browser);
	assert.equal(result, 1);
}

function sculpting(game) {
	const mine = createStarterMine(game);
	const cube = {segment: 0};
	assert.equal(mine.transformSelection('move', 'cube', cube, {x: 3.1}, 2), true);
	assert.deepEqual(mine.vertices[0], point(14, 10, -10));
	mine.transformSelection('rotate', 'cube', cube, {z: 88}, 15);
	assert.deepEqual(mine.vertices[0], point(-6, 10, -10));
	mine.transformSelection('scale', 'cube', cube, {x: 1.47}, 10);
	assert.deepEqual(mine.vertices[0], point(-11, 10, -10));
	assert.deepEqual(mine.validateGeometry(), []);
	assert.ok(mine.undo());
	assert.deepEqual(mine.vertices[0], point(-6, 10, -10));
	assert.ok(mine.redo());
	assert.deepEqual(mine.vertices[0], point(-11, 10, -10));
	mine.transformSelection('scale', 'cube', cube, {x: -1});
	assert.deepEqual(mine.validateGeometry(), [0]);
	mine.undo();
	mine.transformSelection('scale', 'cube', cube, {z: 0});
	assert.deepEqual(mine.validateGeometry(), [0]);

	const details = createStarterMine(game);
	details.transformSelection('move', 'side', {segment: 0, side: 4}, {z: 5});
	assert.equal(details.vertices[7].z, 15);
	assert.equal(details.vertices[0].z, -10);
	details.transformSelection('rotate', 'edge', {segment: 0, edge: [4, 5]}, {z: 90});
	assert.deepEqual(details.vertices[5], point(20, 0, 15));
	details.undo();
	details.transformSelection('move', 'vertex', {segment: 0, vertex: 4}, {x: -16, y: -16, z: -18});
	assert.deepEqual(details.validateGeometry(), [0]);
	const undoCount = details._undo.length;
	assert.equal(details.transformSelection('rotate', 'vertex', {segment: 0, vertex: 4}, {x: 45}), false);
	assert.equal(details._undo.length, undoCount);

	const slopes = createStarterMine(game);
	const edge = {segment: 0, side: 4, edge: [4, 5]};
	assert.equal(slopes.snapEdgeMove(edge, 'y', 10, 15), null); // Along the edge.
	for (const [step, angles] of [[15, [75, 60, 45, 30, 15, 0, -15]], [30, [60, 30]], [45, [45, 0]]]) {
		for (const expected of angles) {
			const current = slopes.vertices[4].x - slopes.vertices[0].x;
			const rawTilt = expected === 90 - step ? 89 : expected + 2;
			const rawDistance = 20 * Math.tan(rawTilt * Math.PI / 180) - current;
			const {angle, distance} = slopes.snapEdgeMove(edge, 'x', rawDistance, step);
			assert.equal(angle, expected);
			assert.equal(slopes.transformSelection('move', 'edge', edge, {x: distance}, 0, true), true);
			for (const [moved, stationary] of [[4, 0], [5, 1]]) {
				const h = slopes.vertices[moved].x - slopes.vertices[stationary].x;
				const d = slopes.vertices[moved].z - slopes.vertices[stationary].z;
				assert.ok(Math.abs(Math.atan2(h, d) * 180 / Math.PI - expected) < 1e-10);
				assert.equal(slopes.vertices[stationary].x, 10);
			}
		}
	}
	assert.ok(slopes.undo());
	assert.ok(Math.abs(slopes.vertices[4].x - 30) < 1e-10);
	assert.ok(slopes.redo());
	assert.equal(slopes.vertices[4].x, 10);

	const loop = createStarterMine(game);
	loop.extrudeSide(0, 2, 20);
	loop.extrudeSide(1, 1, 20);
	loop.extrudeSide(2, 0, 20);
	const beforeJoin = loop.vertices.length;
	assert.throws(() => loop.joinPoints(0, 1), /collapse/);
	loop.joinSides(0, 1, 3, 3);
	assert.equal(loop.vertices.length, beforeJoin - 2);
	assert.deepEqual(loop.validateGeometry(), []);
	assert.equal(loop.segments[0].children[1], 3);
	assert.equal(loop.segments[3].children[3], 0);
	const parsed = parser.parseLevel(writeLevel(loop));
	assert.deepEqual(parsed.warnings, []);
	assert.equal(parsed.segments[3].children[3], 0);
	assert.deepEqual(new Set(SIDE_VERTS[1].map(slot => parsed.segments[0].verts[slot])),
		new Set(SIDE_VERTS[3].map(slot => parsed.segments[3].verts[slot])));
	loop.disconnectSide(3, 3);
	assert.equal(loop.segments[0].children[1], SEGMENT_NONE);
	assert.equal(loop.segments[3].sides[3].portal, false);
	assert.ok(loop.undo() && loop.undo() && loop.redo());
	assert.equal(loop.segments[0].children[1], 3);
	loop.undo();
	const faceA = SIDE_VERTS[1].map(slot => loop.segments[0].verts[slot]);
	const faceB = SIDE_VERTS[3].map(slot => loop.segments[3].verts[slot]);
	const key = point => JSON.stringify(point);
	const b = faceB.find(index => !faceA.includes(index));
	const a = faceA.find(index => key(loop.vertices[index]) === key(loop.vertices[b]));
	const retained = loop.joinPoints(a, b);
	assert.ok(loop.segments[3].verts.includes(retained));
	assert.equal(loop.vertices.length, beforeJoin - 1);
	assert.deepEqual(loop.validateGeometry(), []);
}

function splitting(game) {
	for (const [axis, end] of [['x', 2], ['y', 1], ['z', 4]]) {
		const mine = createStarterMine(game);
		const far = mine.extrudeSide(0, end, 20);
		const cross = end === 4 ? 2 : 4;
		const neighbor = mine.extrudeSide(0, cross, 20);
		const lateral = [0, 1, 2, 3, 4, 5].find(side => ![end, opposite[end], cross, opposite[cross]].includes(side));
		const original = mine.segments[0].sides[lateral].uvls = [0, 1, 2, 3].map(n => ({u: n, v: n / 2, l: n / 4}));
		const upper = mine.splitSegment(0, axis);
		assert.equal(upper, 3);
		assert.equal(mine.segments.length, 5);
		assert.equal(mine.vertices.length, 22);
		assert.deepEqual(mine.validateGeometry(), []);
		assert.equal(mine.segments[0].children[end], upper);
		assert.equal(mine.segments[upper].children[end], far);
		assert.equal(mine.segments[far].children[opposite[end]], upper);
		assert.equal(mine.segments[neighbor].children[opposite[cross]], 0);
		assert.equal(mine.segments[4].children[opposite[cross]], upper);
		for (const [index, uvl] of mine.segments[0].sides[lateral].uvls.entries()) {
			const other = mine.segments[upper].sides[lateral].uvls[index];
			assert.equal([uvl, other].filter(value => JSON.stringify(value) === JSON.stringify(original[index])).length, 1);
			const middle = uvl.u === original[index].u ? other : uvl;
			assert.equal(middle.v, middle.u / 2);
			assert.equal(middle.l, middle.u / 4);
		}
		if (axis === 'z') {
			assert.deepEqual(mine.objects.map(object => object.segnum), [0, upper]);
			assert.equal(mine.segments[upper].special, 3);
		}
		assert.deepEqual(parser.parseLevel(writeLevel(mine)).warnings, []);
		assert.ok(mine.undo());
		assert.equal(mine.segments.length, 3);
		assert.equal(mine.segments[far].children[opposite[end]], 0);
		assert.ok(mine.redo());
		assert.equal(mine.segments[far].children[opposite[end]], upper);
	}
}

function objectEditing(game) {
	const mine = createStarterMine(game);
	const segment = mine.extrudeSide(0, 4, 20);
	mine.setSegmentSpecial(segment, 1);
	const repair = mine.extrudeSide(segment, 4, 20);
	mine.setSegmentSpecial(repair, 2);
	const special = [3, 1, 2];
	if (game === 'd2') {
		for (const tag of [5, 6]) {
			const goal = mine.extrudeSide(mine.segments.length - 1, 4, 20);
			mine.setSegmentSpecial(goal, tag);
			special.push(tag);
		}
	} else {
		assert.throws(() => mine.setSegmentSpecial(segment, 5), /supported/);
	}
	{
		const powerup = mine.addObject(0, 7, 3);
		Object.assign(mine.objects[powerup], {renderData: new Uint8Array(9), vclip: 20});
		mine.setObjectId(powerup, 23);
		assert.equal(mine.objects[powerup].id, 23);
		assert.ok(!('renderData' in mine.objects[powerup]) && !('vclip' in mine.objects[powerup]));
		mine.undo();
		assert.equal(mine.objects[powerup].id, 3);
		assert.equal(mine.objects[powerup].vclip, 20);
		mine.deleteObject(powerup);
	}
	mine.deleteObject(1);
	assert.equal(mine.checklist().reactors, 0);
	mine.addObject(0, 9);
	assert.throws(() => mine.addObject(0, 9), /already/);
	for (let id = 1; id < 8; id++) {
		const index = mine.addObject(0, 4);
		assert.equal(mine.objects[index].id, id);
	}
	assert.throws(() => mine.addObject(0, 4), /eight/);
	mine.deleteObject(4);
	assert.equal(mine.objects[mine.addObject(0, 4)].id, 3);
	const powerups = game === 'd1' ? [1, 13, 18, 23] : [2, 28, 38, 46, 47];
	for (const id of powerups)
		mine.addObject(segment, 7, id);
	const first = mine.moveObject(0, point(0, 0, 20));
	assert.equal(first.segnum, segment);
	assert.throws(() => mine.moveObject(0, point(100, 0, 20)), /inside/);
	mine.orientObject(0, {rvec: point(0, 1, 0), uvec: point(-1, 0, 0), fvec: point(0, 0, 1)});
	assert.deepEqual(mine.objects[0].orient.rvec, point(0, 1, 0));
	assert.ok(mine.undo());
	assert.deepEqual(mine.objects[0].orient.rvec, point(1, 0, 0));
	assert.ok(mine.redo());
	mine.faceOpenSpace(0);
	assert.equal(Math.abs(mine.objects[0].orient.fvec.z), 1);
	mine.name = 'Test Circuit';
	assert.deepEqual(mine.checklist(), {starts: 8, reactors: 1, inverted: [], name: mine.name, anarchyOnly: true});
	const project = writeMission(mine, 'editorpt');
	const level = parser.parseLevel(parser.hogEntry(parser.parseHog(project.hog), project.levelName));
	assert.deepEqual(level.warnings, []);
	assert.deepEqual(level.segments.map(cube => cube.special), special);
	assert.deepEqual(level.objects.filter(object => object.type === 4).map(object => object.id), [0, 1, 2, 3, 4, 5, 6, 7]);
	assert.equal(level.objects.find(object => object.type === 9).segnum, 0);
	assert.deepEqual(level.powerups.map(object => object.id), powerups);
	assert.equal(level.objects[0].segnum, segment);
	assert.equal(Math.abs(level.objects[0].orient.fvec.z), 1);
	assert.match(project.descriptor, /name = Test Circuit\ntype = anarchy/);
}

function wallEditing(game) {
	const mine = createStarterMine(game);
	const neighbor = mine.extrudeSide(0, 4, 20);
	const doorFrame = game === 'd1' ? 376 : 440;
	const blastFrame = game === 'd1' ? 419 : 483;
	const wallKeys = ['segnum', 'sidenum', 'type', 'flags', 'state', 'hps', 'linkedWall', 'trigger',
		'clip', 'keys', 'controllingTrigger', 'cloak'];
	const checkPair = (firstSeg, firstSide, secondSeg, secondSide, expected) => {
		const first = mine.walls[mine.segments[firstSeg].sides[firstSide].wall];
		const second = mine.walls[mine.segments[secondSeg].sides[secondSide].wall];
		assert.ok(first && second && first !== second);
		for (const [wall, segnum, sidenum] of [[first, firstSeg, firstSide], [second, secondSeg, secondSide]])
			assert.deepEqual(Object.fromEntries(wallKeys.map(key => [key, wall[key]])),
				{...expected, segnum, sidenum});
	};
	const initialSide = mine.segments[0].sides[4];
	const initialBase = initialSide.tmap;
	const initialUndo = mine._undo.length;
	assert.throws(() => mine.setWall(0, 0, 'door'), /connected/);
	assert.throws(() => mine.setWall(0, 4, 'portal'), /supported/);
	assert.throws(() => mine.setWall(0, 4, 'door', {key: 'green'}), /door key/);
	assert.equal(mine._undo.length, initialUndo);

	assert.equal(mine.setWall(0, 4, 'door'), true);
	assert.equal(mine.walls.length, 2);
	assert.equal(mine.segments[0].sides[4].wall, 0);
	assert.equal(mine.segments[neighbor].sides[5].wall, 1);
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 2, flags: 16, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 1, keys: 1, controllingTrigger: 0xff, cloak: 0});
	checkPair(neighbor, 5, 0, 4, {segnum: neighbor, sidenum: 5, type: 2, flags: 16, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 1, keys: 1, controllingTrigger: 0xff, cloak: 0});
	assert.equal(initialSide.tmap, initialBase);
	assert.equal(initialSide.tmap2, doorFrame);
	assert.equal(mine.segments[neighbor].sides[5].tmap2, doorFrame);
	assert.deepEqual(mine.wallInfo(0, 4), {kind: 'door', label: 'Door', key: 'none', auto: true, locked: false,
		wall: mine.walls[0]});
	const undoCount = mine._undo.length;
	assert.equal(mine.setWall(0, 4, 'door', {key: 'none', auto: true, locked: false}), false);
	assert.equal(mine._undo.length, undoCount);

	mine.setWall(0, 4, 'door', {key: 'blue'});
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 2, flags: 16, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 1, keys: 2, controllingTrigger: 0xff, cloak: 0});
	assert.equal(mine.wallInfo(neighbor, 5).label, 'Door (Blue Key)');
	mine.setWall(0, 4, 'door', {key: 'gold', auto: false, locked: true});
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 2, flags: 8, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 1, keys: 8, controllingTrigger: 0xff, cloak: 0});
	assert.equal(mine.wallInfo(0, 4).label, 'Door (Gold Key) · Locked · Manual');
	mine.setWall(0, 4, 'door', {key: 'red'});
	assert.equal(mine.walls[0].keys, 4);
	assert.equal(mine.wallInfo(0, 4).label, 'Door (Red Key) · Locked · Manual');

	assert.equal(mine.setWall(0, 4, 'blastable'), true);
	assert.equal(mine.walls.length, 2);
	assert.equal(initialSide.tmap, blastFrame);
	assert.equal(initialSide.tmap2, 0xffff);
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 1, flags: 0, state: 0, hps: 100 * 65536,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 6, keys: 1, controllingTrigger: 0xff, cloak: 0});
	assert.equal(mine.segments[neighbor].sides[5].tmap, blastFrame);
	assert.equal(mine.wallInfo(0, 4).kind, 'blastable');
	mine.setWall(0, 4, 'illusion');
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 3, flags: 0, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 0xff, keys: 1, controllingTrigger: 0xff, cloak: 0});
	assert.equal(initialSide.tmap2, 0xffff);
	assert.equal(mine.wallInfo(0, 4).kind, 'illusion');
	mine.setWall(0, 4, 'grate');
	checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 5, flags: 0, state: 0, hps: 0,
		linkedWall: WALL_NONE, trigger: 0xff, clip: 0xff, keys: 1, controllingTrigger: 0xff, cloak: 0});
	assert.equal(mine.wallInfo(0, 4).kind, 'grate');
	if (game === 'd2') {
		mine.setWall(0, 4, 'forcefield');
		checkPair(0, 4, neighbor, 5, {segnum: 0, sidenum: 4, type: 5, flags: 0, state: 0, hps: 0,
			linkedWall: WALL_NONE, trigger: 0xff, clip: 0xff, keys: 1, controllingTrigger: 0xff, cloak: 0});
		assert.equal(initialSide.tmap, 432);
		assert.equal(initialSide.tmap2, 0xffff);
		assert.equal(mine.segments[neighbor].sides[5].tmap, 432);
		assert.equal(mine.wallInfo(0, 4).kind, 'forcefield');
		assert.throws(() => mine.setWall(0, 4, 'door', {key: 99}), /door key/);
		assert.ok(mine.walls.length === 2 && mine.wallInfo(0, 4).kind === 'forcefield');
		mine.setWall(0, 4, 'grate');
		assert.equal(mine.wallInfo(0, 4).kind, 'grate');
		assert.equal(initialSide.tmap, 1);
		assert.equal(mine.segments[neighbor].sides[5].tmap, 1);
		const forcefieldMine = createStarterMine('d2');
		const forcefieldNeighbor = forcefieldMine.extrudeSide(0, 4, 20);
		forcefieldMine.setWall(0, 4, 'forcefield');
		assert.equal(forcefieldMine.removeWall(0, 4), true);
		assert.equal(forcefieldMine.segments[0].sides[4].tmap, 1);
		assert.equal(forcefieldMine.segments[forcefieldNeighbor].sides[5].tmap, 1);
	} else {
		assert.throws(() => mine.setWall(0, 4, 'forcefield'), /Descent 2/);
		assert.equal(mine.wallInfo(0, 4).kind, 'grate');
	}

	// Export a chain with a door, blastable wall, illusion, and (D2) forcefield.
	const chain = createStarterMine(game);
	const second = chain.extrudeSide(0, 4, 20);
	const third = chain.extrudeSide(second, 4, 20);
	const fourth = chain.extrudeSide(third, 4, 20);
	chain.setWall(0, 4, 'door', {key: 'red'});
	chain.setWall(second, 4, 'blastable');
	chain.setWall(third, 4, 'illusion');
	if (game === 'd2') {
		chain.extrudeSide(fourth, 4, 20);
		chain.setWall(fourth, 4, 'forcefield');
	}
	const project = writeMission(chain, 'wall' + game);
	const mission = parser.parseDescriptor(project.descriptor);
	const parsed = parser.parseLevel(parser.hogEntry(parser.parseHog(project.hog), project.levelName));
	assert.deepEqual(parsed.warnings, []);
	assert.equal(parsed.walls.length, chain.walls.length);
	// D1 stores two padding bytes after a wall record where D2 stores the controlling trigger.
	const parsedWallKeys = game === 'd1' ? wallKeys.filter(key => !['controllingTrigger', 'cloak'].includes(key))
		: wallKeys;
	parsed.walls.forEach((wall, index) => {
		assert.deepEqual(Object.fromEntries(parsedWallKeys.map(key => [key, wall[key]])),
			Object.fromEntries(parsedWallKeys.map(key => [key, chain.walls[index][key]])));
	});
	parsed.segments.forEach((segment, segIdx) => segment.sides.forEach((side, sideIdx) => {
		const expected = chain.segments[segIdx].sides[sideIdx];
		assert.equal(side.wall, expected.wall);
		if (expected.wall !== WALL_NONE) {
			assert.equal(side.tmap, expected.tmap);
			assert.equal(side.tmap2, expected.tmap2);
		}
	}));
	const imported = fromParsedLevel({...parsed, ...mission});
	assert.deepEqual(writeLevel(imported), project.level);

	// Removing a wall pair clears trigger links and reindexes remaining walls.
	const linked = createStarterMine('d2');
	const linkedNeighbor = linked.extrudeSide(0, 4, 20);
	linked.setWall(0, 4, 'door');
	const keep = {segnum: 0, sidenum: 1};
	linked.triggers = [{type: 0, links: [{segnum: 0, sidenum: 4}, {segnum: linkedNeighbor, sidenum: 5}, keep]}];
	linked.reactorLinks = [{segnum: linkedNeighbor, sidenum: 5}, keep];
	assert.equal(linked.removeWall(0, 4), true);
	assert.equal(linked.walls.length, 0);
	assert.equal(linked.segments[0].sides[4].wall, WALL_NONE);
	assert.equal(linked.segments[linkedNeighbor].sides[5].wall, WALL_NONE);
	assert.deepEqual(linked.triggers[0].links, [keep]);
	assert.deepEqual(linked.reactorLinks, [keep]);
	assert.equal(linked.removeWall(0, 4), false);
	assert.equal(linked.undo(), true);
	assert.equal(linked.walls.length, 2);
	assert.equal(linked.segments[0].sides[4].wall, 0);
	assert.equal(linked.triggers[0].links.length, 3);
	assert.equal(linked.undo(), true);
	assert.equal(linked.walls.length, 0);

	const remapMine = createStarterMine('d2');
	const remapSecond = remapMine.extrudeSide(0, 4, 20);
	const remapThird = remapMine.extrudeSide(remapSecond, 4, 20);
	remapMine.setWall(0, 4, 'door');
	remapMine.setWall(remapSecond, 4, 'door');
	remapMine.walls[2].linkedWall = 3;
	assert.equal(remapMine.removeWall(0, 4), true);
	assert.equal(remapMine.walls.length, 2);
	assert.equal(remapMine.walls[0].linkedWall, 1);
	assert.equal(remapMine.segments[remapSecond].sides[4].wall, 0);
	assert.equal(remapMine.segments[remapSecond].sides[5].wall, WALL_NONE);
	assert.equal(remapMine.segments[remapThird].sides[5].wall, 1);

	// Deleting a cube removes the door pair spanning its portal, not one orphan side.
	const deleted = createStarterMine('d1');
	const deletedNeighbor = deleted.extrudeSide(0, 4, 20);
	deleted.setWall(0, 4, 'blastable');
	deleted.triggers = [{type: 0, links: [{segnum: 0, sidenum: 4}, {segnum: 0, sidenum: 1}]}];
	assert.equal(deleted.deleteSegment(deletedNeighbor), true);
	assert.equal(deleted.walls.length, 0);
	assert.equal(deleted.segments[0].sides[4].wall, WALL_NONE);
	assert.deepEqual(deleted.triggers[0].links, [{segnum: 0, sidenum: 1}]);

	const full = createStarterMine('d2');
	full.extrudeSide(0, 4, 20);
	full.walls = Array.from({length: 254}, () => ({segnum: 0, sidenum: 0, type: 0}));
	assert.throws(() => full.setWall(0, 4, 'door'), /255-wall/);
}

function textureEditing(game) {
	const close = (actual, expected, message) =>
		assert.ok(Math.abs(actual - expected) < 1e-6, (message || '') + ': ' + actual + ' != ' + expected);
	const sub = (a, b) => point(a.x - b.x, a.y - b.y, a.z - b.z);
	const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
	const cross = (a, b) => point(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x);
	const mine = createStarterMine(game);
	const uvls = () => mine.segments[0].sides[4].uvls;
	const pairs = () => uvls().map(({u, v}) => [u, v]);
	assert.throws(() => mine.paintTexture(0, 4, 'overlay', 2), /layer/);
	assert.throws(() => mine.paintTexture(0, 4, 'primary', -1), /Texture numbers/);
	assert.throws(() => mine.paintTexture(0, 4, 'primary', null), /primary layer/);
	assert.equal(mine.paintTexture(0, 4, 'primary', 42), true);
	assert.equal(mine.segments[0].sides[4].tmap, 42);
	assert.equal(mine.paintTexture(0, 4, 'primary', 42), false);
	assert.equal(mine.paintTexture(0, 4, 'secondary', 123), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 123);
	mine.pushSnapshot();
	mine.segments[0].sides[4].tmap2 = 0x8006;
	assert.equal(mine.paintTexture(0, 4, 'secondary', 55), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 0x8000 | 55);
	assert.equal(mine.paintTexture(0, 4, 'secondary', null), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 0xffff);
	assert.equal(mine.undo(), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 0x8000 | 55);
	assert.equal(mine.paintTexture(0, 4, 'secondary', 0xffff), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 0xffff);
	assert.equal(mine.clearTexture(0, 4, 'secondary'), false);
	mine.paintTexture(0, 4, 'secondary', 44);
	assert.equal(mine.clearTexture(0, 4, 'secondary'), true);
	assert.equal(mine.segments[0].sides[4].tmap2, 0xffff);
	assert.throws(() => mine.clearTexture(0, 4, 'overlay'), /layer/);
	const clearedMine = createStarterMine(game);
	assert.equal(clearedMine.clearTexture(0, 4, 'primary'), true);
	assert.equal(clearedMine.segments[0].sides[4].tmap, model.emptyTextureIndex(game));
	assert.equal(clearedMine.clearTexture(0, 4, 'primary'), false);
	assert.equal(clearedMine.undo(), true);
	assert.equal(clearedMine.segments[0].sides[4].tmap, 1);
	clearedMine.clearTexture(0, 4, 'primary');
	const clearedProject = writeMission(clearedMine, 'clr' + game);
	const clearedParsed = parser.parseLevel(parser.hogEntry(parser.parseHog(clearedProject.hog), clearedProject.levelName));
	assert.deepEqual(clearedParsed.warnings, []);
	assert.equal(clearedParsed.segments[0].sides[4].tmap, model.emptyTextureIndex(game));

	const downMine = new model.Mine(game);
	const downTemplate = createPrefab('arena', game);
	downMine.pasteTemplate(downTemplate, {x: 0, y: -20, z: 0});
	const downSelected = downMine.pasteTemplate(downTemplate, {x: 0, y: 0, z: 0});
	const downVertexCount = downMine.vertices.length;
	const downUndo = downMine._undo.length;
	const downResult = downMine.joinParallelSides(downSelected, downSelected[0], 3);
	assert.equal(downResult.joined, 4);
	assert.deepEqual(downResult.skipped, []);
	assert.equal(downMine._undo.length, downUndo + 1);
	assert.ok(downMine.vertices.length < downVertexCount);
	assert.deepEqual(downMine.validateGeometry(), []);
	for (const segIdx of downSelected) {
		const bottomSide = 3;
		const targetSegIdx = downMine.segments[segIdx].children[bottomSide];
		assert.ok(targetSegIdx >= 0 && targetSegIdx < downSelected.length);
		assert.equal(downMine.segments[segIdx].sides[bottomSide].tmap, 0xffff);
		assert.deepEqual(downMine.segments[segIdx].sides[bottomSide].uvls, []);
		const reciprocal = downMine.segments[targetSegIdx].children.indexOf(segIdx);
		assert.ok(reciprocal >= 0);
		assert.equal(downMine.segments[targetSegIdx].sides[reciprocal].tmap, 0xffff);
		assert.deepEqual(downMine.segments[targetSegIdx].sides[reciprocal].uvls, []);
	}
	const downParsed = parser.parseLevel(writeLevel(downMine));
	assert.deepEqual(downParsed.warnings, []);
	assert.equal(downMine.undo(), true);
	assert.equal(downMine.vertices.length, downVertexCount);
	assert.equal(downMine.segments[downSelected[0]].children[3], SEGMENT_NONE);
	assert.equal(createStarterMine(game).joinParallelSides([0], 0, 0).joined, 0);

	const sideMine = new model.Mine(game);
	const sideTemplate = createPrefab('energy', game);
	sideMine.pasteTemplate(sideTemplate, {x: 0, y: 0, z: 0});
	const sideSelected = sideMine.pasteTemplate(sideTemplate, {x: 20, y: 0, z: 0});
	const sideUndo = sideMine._undo.length;
	const sideResult = sideMine.joinParallelSides(sideSelected, sideSelected[0], 0);
	assert.equal(sideResult.joined, 1);
	assert.deepEqual(sideResult.skipped, []);
	assert.equal(sideMine._undo.length, sideUndo + 1);
	assert.equal(sideMine.segments[0].children[2], 1);
	assert.equal(sideMine.segments[1].children[0], 0);
	assert.equal(sideMine.segments[0].sides[2].tmap, 0xffff);
	assert.deepEqual(sideMine.segments[1].sides[0].uvls, []);
	assert.deepEqual(sideMine.validateGeometry(), []);

	const portalMine = createStarterMine('d2');
	portalMine.extrudeSide(0, 4, 20);
	assert.throws(() => portalMine.paintTexture(0, 4, 'primary', 7), /Open portals/);
	portalMine.setWall(0, 4, 'illusion');
	assert.equal(portalMine.paintTexture(0, 4, 'primary', 7), true);
	assert.equal(portalMine.segments[0].sides[4].tmap, 7);

	const bulkMine = createStarterMine(game);
	bulkMine.extrudeSide(0, 4, 20);
	const bulkBefore = bulkMine.segments[0].sides.map(side => ({tmap: side.tmap, tmap2: side.tmap2}));
	assert.equal(bulkMine.paintTextureAll(0, 'primary', 77), 5);
	for (let sideIdx = 0; sideIdx < 6; sideIdx++)
		assert.equal(bulkMine.segments[0].sides[sideIdx].tmap, sideIdx === 4 ? bulkBefore[4].tmap : 77);
	assert.equal(bulkMine.paintTextureAll(0, 'primary', 77), 0);
	assert.equal(bulkMine.undo(), true);
	assert.deepEqual(bulkMine.segments[0].sides.map(side => ({tmap: side.tmap, tmap2: side.tmap2})), bulkBefore);
	bulkMine.segments[0].sides[0].tmap2 = 0x8006;
	assert.equal(bulkMine.paintTextureAll(0, 'secondary', 66), 5);
	assert.equal(bulkMine.segments[0].sides[0].tmap2, 0x8000 | 66);
	assert.equal(bulkMine.segments[0].sides[1].tmap2, 66);
	assert.equal(bulkMine.paintTextureAll(0, 'secondary', 0xffff), 5);
	assert.ok(bulkMine.segments[0].sides.every((side, sideIdx) => sideIdx === 4 || side.tmap2 === 0xffff));
	assert.throws(() => bulkMine.paintTextureAll(0, 'primary', null), /primary layer/);
	assert.throws(() => bulkMine.paintTextureAll(0, 'overlay', 2), /layer/);

	assert.equal(mine.rotateUV(0, 4, 1), true);
	for (const [i, [u, v]] of [[1, 0], [1, 1], [0, 1], [0, 0]].entries()) {
		close(pairs()[i][0], u);
		close(pairs()[i][1], v);
	}
	assert.equal(mine.undo(), true);
	assert.deepEqual(pairs(), [[0, 0], [1, 0], [1, 1], [0, 1]]);
	assert.equal(mine.rotateUV(0, 4, 0), false);
	assert.throws(() => mine.rotateUV(0, 4, 1.5), /quarter turns/);
	for (let i = 0; i < 4; i++)
		mine.rotateUV(0, 4, 1);
	assert.deepEqual(pairs(), [[0, 0], [1, 0], [1, 1], [0, 1]]);

	assert.equal(mine.flipUV(0, 4, 'u'), true);
	assert.deepEqual(pairs(), [[1, 0], [0, 0], [0, 1], [1, 1]]);
	assert.equal(mine.undo(), true);
	assert.equal(mine.flipUV(0, 4, 'v'), true);
	assert.deepEqual(pairs(), [[0, 1], [1, 1], [1, 0], [0, 0]]);
	assert.throws(() => mine.flipUV(0, 4, 'w'), /U or V/);
	assert.equal(mine.undo(), true);

	uvls()[0].l = 0.25;
	assert.equal(mine.shiftUV(0, 4, 0.25, -0.5), true);
	assert.deepEqual(pairs(), [[0.25, -0.5], [1.25, -0.5], [1.25, 0.5], [0.25, 0.5]]);
	assert.equal(uvls()[0].l, 0.25);
	assert.equal(mine.shiftUV(0, 4, 0, 0), false);
	assert.equal(mine.undo(), true);
	assert.deepEqual(pairs(), [[0, 0], [1, 0], [1, 1], [0, 1]]);

	assert.equal(mine.adjustUV(0, 4, {shiftU: 0.25, scaleU: 2, scaleV: 0.5}), true);
	for (const [i, [u, v]] of [[-0.25, 0.25], [1.75, 0.25], [1.75, 0.75], [-0.25, 0.75]].entries()) {
		close(pairs()[i][0], u);
		close(pairs()[i][1], v);
	}
	assert.equal(mine.adjustUV(0, 4, {}), false);
	assert.throws(() => mine.adjustUV(0, 4, {scaleU: 0}), /non-zero scale/);
	assert.equal(mine.undo(), true);
	assert.deepEqual(pairs(), [[0, 0], [1, 0], [1, 1], [0, 1]]);

	const roundTrip = writeMission(mine, 'tex' + game);
	const parsed = parser.parseLevel(parser.hogEntry(parser.parseHog(roundTrip.hog), roundTrip.levelName));
	assert.deepEqual(parsed.warnings, []);
	assert.equal(parsed.segments[0].sides[4].tmap, 42);
	assert.equal(parsed.segments[0].sides[4].tmap2, 0xffff);
	const imported = fromParsedLevel({...parsed, ...parser.parseDescriptor(roundTrip.descriptor)});
	assert.deepEqual(writeLevel(imported), roundTrip.level);

	const aligned = createStarterMine(game);
	const neighbor = aligned.extrudeSide(0, 4, 20);
	const exposed = [];
	for (let segnum = 0; segnum < aligned.segments.length; segnum++) {
		for (let sidenum = 0; sidenum < 6; sidenum++) {
			const segment = aligned.segments[segnum];
			const side = segment.sides[sidenum];
			if (segment.children[sidenum] < SEGMENT_EXIT && side.wall === WALL_NONE)
				continue;
			exposed.push({segnum, sidenum, verts: SIDE_VERTS[sidenum].map(slot => segment.verts[slot])});
		}
	}
	const before = JSON.stringify(aligned.segments.map(segment => segment.sides.map(side => side.uvls)));
	const changedFaces = aligned.autoAlignUV(0, 1);
	assert.ok(changedFaces > 0);
	const uvAt = (entry, vertex) => entry.side.uvls[entry.verts.indexOf(vertex)];
	for (const entry of exposed) {
		const segment = aligned.segments[entry.segnum];
		entry.side = segment.sides[entry.sidenum];
		const uvs = entry.side.uvls;
		for (let i = 0; i < 4; i++) {
			const a = uvs[i], b = uvs[(i + 1) % 4];
			close(Math.hypot(a.u - b.u, a.v - b.v), 1, 'tile scale on cube ' + entry.segnum + ' side ' + entry.sidenum);
		}
	}
	const faceData = entry => {
		const segment = aligned.segments[entry.segnum];
		const points = entry.verts.map(index => aligned.vertices[index]);
		const normal = cross(sub(points[1], points[0]), sub(points[3], points[0]));
		const length = Math.hypot(normal.x, normal.y, normal.z);
		return {side: segment.sides[entry.sidenum], points, normal: point(normal.x / length, normal.y / length, normal.z / length)};
	};
	const coplanar = (a, b) => Math.abs(dot(sub(b.points[0], a.points[0]), a.normal)) < 1e-6 &&
		dot(a.normal, b.normal) > 0.999;
	const details = new Map(exposed.map(entry => [entry, faceData(entry)]));
	const sourceEntry = exposed.find(entry => entry.segnum === 0 && entry.sidenum === 1);
	const component = new Set([sourceEntry]);
	const componentQueue = [sourceEntry];
	while (componentQueue.length) {
		const current = componentQueue.shift();
		for (const other of exposed) {
			if (component.has(other) || !coplanar(details.get(current), details.get(other)))
				continue;
			if (current.verts.filter(vertex => other.verts.includes(vertex)).length !== 2)
				continue;
			component.add(other);
			componentQueue.push(other);
		}
	}
	assert.ok(component.size > 1);
	let coplanarSeams = 0;
	for (const first of component) {
		for (const second of component) {
			if (first === second)
				continue;
			const shared = first.verts.filter(vertex => second.verts.includes(vertex));
			if (shared.length !== 2)
				continue;
			coplanarSeams++;
			for (const vertex of shared) {
				const a = uvAt(first, vertex), b = uvAt(second, vertex);
				close(a.u, b.u, 'aligned seam U');
				close(a.v, b.v, 'aligned seam V');
			}
		}
	}
	assert.ok(coplanarSeams > 0);
	assert.equal(aligned.undo(), true);
	assert.equal(JSON.stringify(aligned.segments.map(segment => segment.sides.map(side => side.uvls))), before);
	assert.equal(aligned.segments[neighbor].children.includes(0), true);

	const single = createStarterMine(game);
	assert.equal(single.autoAlignUV(0, 4), 0);
}

function lightingEditing(game) {
	const mine = createStarterMine(game);
	mine.segments[0].sides[4].tmap = 10;
	const light = index => index === 10 ? 1 : 0;
	const result = mapLight.bakeLighting(mine, {textureLighting: light, ambient: .1, radius: 40, maxDistance: 120});
	assert.equal(result.changed, true);
	const near = mine.segments[0].sides[4].uvls[0].l;
	const far = mine.segments[0].sides[0].uvls[2].l;
	assert.ok(near > far && far >= .1 - 1e-9, JSON.stringify({near, far}));
	if (game === 'd2') {
		assert.ok(mine.deltaLights.length > 0 && mine.lightIndices.some(record => record.segnum === 0 && record.sidenum === 4));
		const project = writeMission(mine, 'litd2');
		const parsed = parser.parseLevel(parser.hogEntry(parser.parseHog(project.hog), project.levelName));
		assert.deepEqual(parsed.warnings, []);
		assert.deepEqual(parsed.deltaLights, mine.deltaLights);
		assert.deepEqual(parsed.lightIndices, mine.lightIndices);
		const parsedNear = parsed.segments[0].sides[4].uvls[0].l;
		assert.ok(Math.abs(parsedNear - near) < 1e-4);
		const manual = mapLight.setDeltaLight(mine, 0, 4, 0, 2, [4, 5, 6, 7]);
		assert.ok(manual.some(record => record.segnum === 0 && record.sidenum === 2 &&
			JSON.stringify(record.light) === JSON.stringify([4, 5, 6, 7])));
		const invalidDelta = createStarterMine('d2');
		invalidDelta.deltaLights = [{segnum: 0, sidenum: 2, light: [0, 1, 2, 300]}];
		assert.throws(() => writeLevel(invalidDelta), /delta light byte/);
		const invalidIndex = createStarterMine('d2');
		invalidIndex.lightIndices = [{segnum: 0, sidenum: 0, count: 2, index: 0}];
		assert.throws(() => writeLevel(invalidIndex), /exceeds delta light count/);
	} else {
		assert.equal(mine.deltaLights.length, 0);
	}

	const linked = createStarterMine(game);
	const second = linked.extrudeSide(0, 4, 20);
	linked.setSegmentSpecial(0, 0);
	linked.segments[0].sides[2].tmap = 10;
	linked.segments[0].sides[2].tmap2 = 0xffff;
	linked.segments[second].sides[2].tmap = 1;
	linked.segments[second].sides[2].tmap2 = 0xffff;
	mapLight.bakeLighting(linked, {textureLighting: light, ambient: .05, radius: 80, portalAttenuation: .5});
	const litCorner = linked.segments[second].sides[2].uvls[0].l;
	assert.ok(litCorner > .05);
	linked.setWall(0, 4, 'door');
	mapLight.bakeLighting(linked, {textureLighting: light, ambient: .05, radius: 80, portalAttenuation: .5});
	const blockedCorner = linked.segments[second].sides[2].uvls[0].l;
	assert.ok(blockedCorner < litCorner && Math.abs(blockedCorner - .05) < 1e-4,
		JSON.stringify({litCorner, blockedCorner}));

	const manual = createStarterMine(game);
	const oldLight = manual.segments[0].sides[4].uvls[2].l;
	assert.equal(manual.setCornerLight(0, 4, 2, .42), true);
	assert.equal(manual.segments[0].sides[4].uvls[2].l, .42);
	assert.equal(manual.setCornerLight(0, 4, 2, .42), false);
	assert.equal(manual.undo(), true);
	assert.equal(manual.segments[0].sides[4].uvls[2].l, oldLight);
	assert.throws(() => manual.setCornerLight(0, 4, 4, .5), /corner/);
	assert.throws(() => manual.setCornerLight(0, 4, 0, 3), /between 0 and 2/);
	if (game === 'd2') {
		assert.equal(manual.setFlickeringLight(0, 4), true);
		assert.equal(manual.flickeringLights.length, 1);
		const flickerProject = writeMission(manual, 'flick' + game);
		const flickerParsed = parser.parseLevel(parser.hogEntry(parser.parseHog(flickerProject.hog), flickerProject.levelName));
		assert.deepEqual(flickerParsed.warnings, []);
		assert.deepEqual(flickerParsed.flickeringLights, manual.flickeringLights);
		assert.deepEqual(manual.setFlickeringLight(0, 4, false), true);
		assert.equal(manual.flickeringLights.length, 0);
	} else {
		assert.throws(() => manual.setFlickeringLight(0, 4), /Descent 2/);
	}
}

function triggerEditing(game) {
	const kinds = game === 'd2' ? ['open_door', 'open_wall', 'matcen', 'normal_exit', 'secret_exit'] : ['open_door', 'matcen', 'normal_exit', 'secret_exit'];
	const mine = createStarterMine(game);
	mine.extrudeSide(0, 4, 20);
	mine.setWall(0, 4, 'grate');
	const triggerIndex = mine.addTrigger('open_door', {oneShot: true});
	assert.equal(triggerIndex, 0);
	assert.equal(model.triggerKindOf(game, mine.triggers[0]), 'open_door');
	if (game === 'd2') {
		assert.equal(mine.triggers[0].type, 0);
		assert.equal(mine.triggers[0].flags & 2, 2);
	} else {
		assert.equal(mine.triggers[0].flags & 1, 1);
		assert.equal(mine.triggers[0].flags & 32, 32);
	}
	assert.equal(mine.addTriggerLink(0, 0, 4), true);
	assert.equal(mine.addTriggerLink(0, 0, 4), false);
	assert.equal(mine.bindWallTrigger(0, 4, 0), true);
	assert.equal(mine.walls[mine.segments[0].sides[4].wall].trigger, 0);
	const secondTrigger = mine.addTrigger(kinds[kinds.length - 1]);
	assert.equal(mine.bindWallTrigger(0, 4, secondTrigger), true);
	mine.removeTrigger(0);
	assert.equal(mine.walls[mine.segments[0].sides[4].wall].trigger, 0);
	assert.equal(mine.triggers.length, 1);
	mine.addTriggerLink(0, 0, 2);
	const project = writeMission(mine, 'trig' + game);
	const parsed = parser.parseLevel(parser.hogEntry(parser.parseHog(project.hog), project.levelName));
	assert.deepEqual(parsed.warnings, []);
	assert.equal(parsed.triggers.length, 1);
	assert.deepEqual(parsed.triggers[0].links, [{segnum: 0, sidenum: 2}]);
	assert.equal(parsed.walls.find(wall => wall.segnum === 0 && wall.sidenum === 4).trigger, 0);
	const imported = fromParsedLevel({...parsed, ...parser.parseDescriptor(project.descriptor)});
	assert.deepEqual(writeLevel(imported), project.level);
	if (game === 'd1')
		assert.throws(() => mine.addTrigger('open_wall'), /supported/);
	else {
		assert.equal(mine.addTrigger('open_wall'), 1);
		assert.equal(mine.triggers[1].type, 9);
	}

	const exitMine = createStarterMine(game);
	assert.equal(exitMine.setExitSide(0, 4, true), true);
	assert.equal(exitMine.segments[0].children[4], SEGMENT_EXIT);
	assert.equal(exitMine.setExitSide(0, 4, false), true);
	assert.equal(exitMine.segments[0].children[4], SEGMENT_NONE);
	exitMine.setSegmentSpecial(0, 4);
	assert.equal(exitMine.matcens.length, 1);
	const matcenTrigger = exitMine.addTrigger('matcen');
	exitMine.addTriggerLink(matcenTrigger, 0, 0);
	const exitLink = exitMine.addTrigger('secret_exit');
	exitMine.setExitSide(0, 4, true);
	assert.equal(exitMine.reactorLinks.length, 0);
	exitMine.addReactorLink(0, 2);
	assert.equal(exitMine.reactorLinks.length, 1);
	assert.equal(exitMine.removeReactorLink(0, 2), true);
	assert.equal(exitMine.reactorLinks.length, 0);
	const exitProject = writeMission(exitMine, 'exit' + game);
	const exitParsed = parser.parseLevel(parser.hogEntry(parser.parseHog(exitProject.hog), exitProject.levelName));
	assert.deepEqual(exitParsed.warnings, []);
	assert.equal(exitParsed.segments[0].children[4], SEGMENT_EXIT);
	assert.equal(exitParsed.matcens.length, 1);
	assert.equal(exitParsed.triggers[exitLink].type === 0 && game === 'd1' ?
		Boolean(exitParsed.triggers[exitLink].flags & 256) : exitParsed.triggers[exitLink].type === 4 || exitParsed.triggers[exitLink].flags & 256, true);
}

function roomEditing(game) {
	const mine = createStarterMine(game);
	const second = mine.extrudeSide(0, 4, 20);
	mine.setWall(0, 4, 'door');
	const template = mine.extractSegments([0, second]);
	assert.equal(template.segments.length, 2);
	assert.equal(template.walls.length, 2);
	assert.equal(template.segments[0].children[4], 1);
	assert.equal(template.segments[1].children[5], 0);
	const pasted = mine.pasteTemplate(template, {x: 60});
	assert.equal(pasted.length, 2);
	assert.equal(mine.segments.length, 4);
	assert.equal(mine.segments[pasted[0]].children[4], pasted[1]);
	assert.equal(mine.segments[pasted[1]].children[5], pasted[0]);
	assert.ok(mine.checkConvexity(pasted[0]) && mine.checkConvexity(pasted[1]));
	assert.equal(mine.segments[pasted[0]].sides[4].wall !== WALL_NONE, true);
	assert.equal(mine.walls[mine.segments[pasted[0]].sides[4].wall].segnum, pasted[0]);
	const pastedProject = writeMission(mine, 'paste' + game);
	assert.deepEqual(parser.parseLevel(parser.hogEntry(parser.parseHog(pastedProject.hog), pastedProject.levelName)).warnings, []);

	const rotateMine = createStarterMine(game);
	const neighbor = rotateMine.extrudeSide(0, 4, 20);
	rotateMine.setSegmentSpecial(0, 0);
	rotateMine.setWall(0, 4, 'door');
	const beforeVertex = {...rotateMine.vertices[0]};
	assert.equal(rotateMine.rotateSegments([0, neighbor], 1), true);
	assert.deepEqual(rotateMine.validateGeometry(), []);
	assert.notDeepEqual(rotateMine.vertices[0], beforeVertex);
	assert.equal(rotateMine.undo(), true);
	assert.deepEqual(rotateMine.vertices[0], beforeVertex);
	assert.equal(rotateMine.rotateSegments([0, neighbor], 1), true);

	const groupMine = createStarterMine(game);
	const groupNeighbor = groupMine.extrudeSide(0, 4, 20);
	const groupIndices = model.selectionIndices(groupMine, {mode: 'cubes', segments: [0, groupNeighbor]});
	assert.ok(groupIndices.length > 8);
	const groupBefore = groupMine.vertices.map(vertex => ({...vertex}));
	assert.equal(groupMine.transformSelection('move', 'cubes', {segments: [0, groupNeighbor]},
		{x: 20, y: 0, z: 0}), true);
	for (let i = 0; i < groupBefore.length; i++)
		assert.equal(groupMine.vertices[i].x, groupBefore[i].x + (groupIndices.includes(i) ? 20 : 0));
	assert.equal(groupMine.undo(), true);
	assert.deepEqual(groupMine.vertices, groupBefore);

	const mirrorMine = createStarterMine(game);
	const mirrorNeighbor = mirrorMine.extrudeSide(0, 4, 20);
	mirrorMine.setSegmentSpecial(0, 0);
	if (game === 'd2')
		mirrorMine.setSegmentSpecial(mirrorNeighbor, 5);
	mirrorMine.setWall(0, 4, 'door');
	const mirrorBefore = mirrorMine.vertices.map(vertex => ({...vertex}));
	assert.equal(mirrorMine.mirrorSegments([0, mirrorNeighbor], 'x'), true);
	if (game === 'd2')
		assert.equal(mirrorMine.segments[mirrorNeighbor].special, 6);
	assert.deepEqual(mirrorMine.validateGeometry(), []);
	for (let i = 0; i < mirrorBefore.length; i++)
		assert.equal(mirrorMine.vertices[i].x, -mirrorBefore[i].x);
	for (const segIdx of [0, mirrorNeighbor]) {
		const segment = mirrorMine.segments[segIdx];
		for (let sideIdx = 0; sideIdx < 6; sideIdx++) {
			if (segment.sides[sideIdx].wall === WALL_NONE)
				continue;
			const wall = mirrorMine.walls[segment.sides[sideIdx].wall];
			assert.equal(wall.segnum, segIdx);
			assert.equal(wall.sidenum, sideIdx);
		}
	}
	const mirroredProject = writeMission(mirrorMine, 'mirror' + game);
	assert.deepEqual(parser.parseLevel(parser.hogEntry(parser.parseHog(mirroredProject.hog), mirroredProject.levelName)).warnings, []);

	for (const prefab of model.PREFAB_OPTIONS) {
		if (game === 'd1' && prefab.id.startsWith('ctf'))
			continue;
		const prefabTemplate = createPrefab(prefab.id, game);
		const expected = prefab.id === 'arena' ? 4 : 1;
		assert.equal(prefabTemplate.segments.length, expected);
		const target = createStarterMine(game);
		const inserted = target.pasteTemplate(prefabTemplate, {x: 80});
		assert.equal(inserted.length, expected);
		assert.ok(inserted.every(index => target.checkConvexity(index)));
		if (prefab.id === 'energy')
			assert.equal(target.segments[inserted[0]].special, 1);
		if (prefab.id === 'ctfBlue')
			assert.equal(target.segments[inserted[0]].special, 5);
		if (prefab.id === 'ctfRed')
			assert.equal(target.segments[inserted[0]].special, 6);
		const prefabProject = writeMission(target, 'pref' + game);
		assert.deepEqual(parser.parseLevel(parser.hogEntry(parser.parseHog(prefabProject.hog), prefabProject.levelName)).warnings, []);
	}
}

for (const game of ['d1', 'd2']) {
	sculpting(game);
	splitting(game);
	objectEditing(game);
	wallEditing(game);
	textureEditing(game);
	lightingEditing(game);
	triggerEditing(game);
	roomEditing(game);
}
starterAndExtrusion('d1');
starterAndExtrusion('d2');
topologyAndHistory();
convexity();
binaryRoundTrip('d1', 1);
binaryRoundTrip('d2', 7);
binaryRoundTrip('d2', 8);
const objectless = createStarterMine('d1');
objectless.objects = [];
objectless.segments[0].sides[0].wall = 0;
objectless.walls = [{segnum: 0, sidenum: 0, type: 1}];
const parsedObjectless = parser.parseLevel(writeLevel(objectless));
assert.equal(parsedObjectless.objects.length, 0);
assert.equal(parsedObjectless.walls[0].sidenum, 0);
browserModules();
assert.throws(() => writeHog([{name: 'long-level.rdl', data: new Uint8Array()}]), /filename/);
assert.throws(() => writeHog(['a.rdl', 'A.rdl'].map(name => ({name, data: new Uint8Array()}))), /Duplicate/);
console.log('Editor model and D1/D2 mission round-trip tests passed.');
