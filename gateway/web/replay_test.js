// Node tests for the in-browser replay codec and playback state machine.
// No browser, canvas, pointer lock, fullscreen or audio is used.
'use strict';
const assert = require('assert');
const Replay = require('./play/replay.js');

function u16(out, v) { out.push(v & 0xff, (v >>> 8) & 0xff); }
function u32(out, v) { out.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff); }
function i32(out, v) { u32(out, v >>> 0); }
function crc32(bytes, end) {
	let crc = 0xffffffff;
	for (let i = 0; i < end; i++) {
		crc ^= bytes[i];
		for (let bit = 0; bit < 8; bit++)
			crc = (crc >>> 1) ^ (0xedb88320 & (0 - (crc & 1)));
	}
	return (~crc) >>> 0;
}
function player(out, p) {
	out.push(p.id == null ? 0 : p.id, p.flags == null ? 1 : p.flags, p.team == null ? 0 : p.team);
	u16(out, p.shields == null ? 100 : p.shields);
	u16(out, p.energy == null ? 90 : p.energy);
	i32(out, p.score == null ? 0 : p.score);
	u16(out, p.kills || 0);
	u16(out, p.deaths || 0);
	for (const v of p.pos || [0, 0, 0]) i32(out, Math.round(v * 65536));
	for (const v of p.fwd || [0, 0, 1]) i32(out, Math.round(v * 65536));
	for (const v of p.up || [0, 1, 0]) i32(out, Math.round(v * 65536));
	out.push(p.primary || 0, p.secondary || 0, p.laser || 0);
}
function record(out, type, time, payload) {
	out.push(type);
	u32(out, time);
	u32(out, payload.length);
	for (const b of payload) out.push(b);
}
function makeReplay(options) {
	options = options || {};
	const metadata = JSON.stringify({
		id: 'test-replay', game: 'd2', mission: 'd2', mission_title: 'Test Mine', level: 1,
		mode: 'anarchy', started_at: '2026-12-08T12:00:00Z',
		players: [{pnum: 1, callsign: 'Alpha'}, {pnum: 2, callsign: 'Beta'}],
	});
	const out = [];
	for (const c of 'DXRPLY01') out.push(c.charCodeAt(0));
	u16(out, 1);
	out.push(2, 0);
	u32(out, metadata.length);
	for (const c of metadata) out.push(c.charCodeAt(0));

	const verts = [[0, 0, 0], [10, 0, 0], [10, 0, 10], [0, 0, 10], [0, 10, 0], [10, 10, 0], [10, 10, 10], [0, 10, 10]];
	const map = [];
	u32(map, verts.length);
	u32(map, 1);
	for (const v of verts) for (const n of v) i32(map, n * 65536);
	for (let i = 0; i < 8; i++) u16(map, i);
	for (let i = 0; i < 6; i++) u16(map, 0xffff);
	for (let i = 0; i < 6; i++) u16(map, 0xffff);
	record(out, 1, 0, map);

	const snap1 = [2];
	player(snap1, {id: 1, pos: [1, 2, 3], score: 0, shields: 100});
	player(snap1, {id: 2, pos: [4, 5, 6], score: 0, shields: 100});
	record(out, 2, 0, snap1);
	const event = [7, 1, 0, 0, 0, 5];
	for (const c of 'Alpha') event.push(c.charCodeAt(0));
	record(out, 3, 0, event);
	const snap2 = [2];
	player(snap2, {id: 1, pos: [2, 2, 3], score: 5, kills: 1, shields: 80});
	player(snap2, {id: 2, pos: [5, 5, 6], score: 0, deaths: 1, shields: 60});
	record(out, 2, 1000, snap2);

	const kill = [2, 1, 2, 0, 0, 0];
	record(out, 3, 1100, kill);
	const chat = [6, 2, 0, 0, 0, 2].concat([...'gg'].map((c) => c.charCodeAt(0)));
	record(out, 3, 1200, chat);
	const door = [4, 0, 0, 0, 0, 0];
	record(out, 3, 1300, door);

	let records = 7;
	if (options.outOfOrder) {
		const late = [1];
		player(late, {id: 1, pos: [0, 0, 0]});
		record(out, 2, 500, late);
		records++;
	}
	if (options.badCount) {
		out.push(0x7f); u32(out, 2000); u32(out, 4); u32(out, records + 99);
	} else {
		out.push(0x7f); u32(out, 2000); u32(out, 4); u32(out, records);
	}
	if (options.badCrc) {
		u32(out, 0);
	} else {
		u32(out, crc32(out, out.length));
	}
	return new Uint8Array(out);
}

function fakeCanvas() {
	const ctx = {
		fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {},
		fillText() {}, closePath() {}, lineWidth: 1, strokeStyle: '', fillStyle: '', font: '',
	};
	return {width: 800, height: 450, clientWidth: 800, clientHeight: 450, getContext: () => ctx, addEventListener() {}};
}

function run() {
	const bytes = makeReplay();
	const replay = Replay.parse(bytes);
	assert.strictEqual(replay.game, 'd2');
	assert.strictEqual(replay.metadata.mission, 'd2');
	assert.strictEqual(replay.snapshots.length, 2);
	assert.strictEqual(replay.duration, 2000);
	assert.strictEqual(replay.map.vertices.length, 8);
	assert.ok(replay.map.edges.length >= 12);
	assert.strictEqual(replay.names.get(1), 'Alpha');
	assert.strictEqual(replay.names.get(2), 'Beta');
	assert.strictEqual(replay.events.filter((e) => e.type === 2).length, 1);

	const players = Replay.createPlayer(replay);
	assert.strictEqual(players.follow, 1);
	assert.strictEqual(players.playing, true);
	players.update(500);
	assert.strictEqual(Math.round(players.time), 500);
	players.setSpeed(4);
	players.update(100);
	assert.strictEqual(Math.round(players.time), 900);
	players.setSpeed(99);
	assert.strictEqual(players.speed, 1);
	players.pause();
	players.update(1000);
	assert.strictEqual(Math.round(players.time), 900);
	players.seek(100000);
	assert.strictEqual(players.time, 2000);
	assert.strictEqual(players.playing, false);
	players.seek(0);
	players.play();
	assert.strictEqual(players.playing, true);
	players.cycleFollow(1);
	assert.strictEqual(players.follow, 2);
	players.cycleFollow(-1);
	assert.strictEqual(players.follow, 1);
	assert.strictEqual(players.setFollow(2), true);
	assert.strictEqual(players.setFollow(99), false);
	assert.strictEqual(players.freeFly, false);
	players.setFollow(1);
	players.toggleFreeFly();
	assert.strictEqual(players.freeFly, true);
	const pose = players.pose();
	assert.strictEqual(pose.mode, 'free');
	/* Free-fly starts at the followed player's eye, looking forward. */
	assert.ok(Math.abs(pose.pos[0] - 1) < 1e-6 && Math.abs(pose.pos[1] - 2) < 1e-6 && Math.abs(pose.pos[2] - 3) < 1e-6);
	assert.ok(Math.abs(pose.fwd[2] - 1) < 1e-6);
	players.orbit(10, 5);
	players.zoom(1);
	players.pan(5, 5);
	players.toggleAutomap();
	assert.strictEqual(players.automap, true);
	assert.strictEqual(players.toggleFreeFly(), undefined);
	assert.strictEqual(players.freeFly, false);

	/* Descent's left-handed basis: +x from an identity-oriented camera is to
	 * the player's right, +y is up, +z is ahead. */
	const identity = {pos: [0, 0, 0], fwd: [0, 0, 1], up: [0, 1, 0]};
	const rightOf = Replay.projectWorld([100, 0, 100], identity, 800, 450);
	const leftOf = Replay.projectWorld([-100, 0, 100], identity, 800, 450);
	const above = Replay.projectWorld([0, 100, 100], identity, 800, 450);
	assert.ok(rightOf && rightOf[0] > 400, 'world +x projects to the right of centre');
	assert.ok(leftOf && leftOf[0] < 400, 'world -x projects to the left of centre');
	assert.ok(above && above[1] < 225, 'world +y projects above centre');
	assert.strictEqual(Replay.projectWorld([0, 0, -10], identity, 800, 450), null);

	/* The automap uses the same handedness: looking straight down with +z up,
	 * world +x stays right and world +z projects upward. */
	const topDown = {pos: [0, 0, 0], fwd: [0, -1, 0], up: [0, 0, 1]};
	const mapNorth = Replay.projectWorld([0, -100, 100], topDown, 800, 450);
	const mapEast = Replay.projectWorld([100, -100, 0], topDown, 800, 450);
	assert.ok(mapNorth && mapNorth[1] < 225, 'top-down +z points up');
	assert.ok(mapEast && mapEast[0] > 400, 'top-down +x points right');

	const bookmarks = players.bookmarks();
	assert.strictEqual(bookmarks.length, 1);
	assert.ok(/killed Beta/.test(bookmarks[0].label));
	assert.strictEqual(players.chat().length, 1);
	assert.strictEqual(players.chat()[0].text, 'gg');
	assert.strictEqual(players.name(2), 'Beta');

	const canvas = fakeCanvas();
	const viewer = Replay.createViewer(canvas, players, {});
	viewer.draw();
	assert.ok(viewer.width >= 1 && viewer.height >= 1);

	for (const [label, bytes2, pattern] of [
		['bad magic', (() => { const b = makeReplay(); b[0] = 0; return b; })(), /magic/],
		['bad version', (() => { const b = makeReplay(); b[8] = 9; return b; })(), /version/],
		['truncated', makeReplay().slice(0, 20), /metadata|short/],
		['bad crc', makeReplay({badCrc: true}), /checksum/],
		['bad count', makeReplay({badCount: true}), /count/],
		['out of order', makeReplay({outOfOrder: true}), /order/],
	]) {
		assert.throws(() => Replay.parse(bytes2), pattern, label);
	}

	// The parser must reject a snapshot with an impossible player count.
	const impossible = makeReplay();
	const view = new DataView(impossible.buffer, impossible.byteOffset, impossible.byteLength);
	let at = 16 + view.getUint32(12, true);
	at += 9 + 8 + 8 * 12 + 40; // metadata? no: skip map record header + payload
	// Recompute from the start: the map record is the first record.
	const mapLen = view.getUint32(16 + view.getUint32(12, true) + 5, true);
	const snapAt = 16 + view.getUint32(12, true) + 9 + mapLen + 9;
	impossible[snapAt] = 17;
	assert.throws(() => Replay.parse(impossible), /snapshot/i);

	console.log('replay_test.js: all replay tests passed');
}

if (require.main === module)
	run();
module.exports = {makeReplay: makeReplay, crc32: crc32};
