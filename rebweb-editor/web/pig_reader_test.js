'use strict';

// Decodes real game data, so it only runs where a local install is available.
// Point DXX_D1_DIR / DXX_D2_DIR at the install directories (defaults: C:/Games/d2x-rebirth for Descent 2).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pig = require('./pig_reader.js');

const read = (dir, name) => {
	const file = fs.readdirSync(dir).find(entry => entry.toLowerCase() === name);
	return file && new Uint8Array(fs.readFileSync(path.join(dir, file)));
};

for (const [game, dir, names, palette, textures, powerups] of [
	['d1', process.env.DXX_D1_DIR, {hog: 'descent.hog', pig: 'descent.pig'}, 'palette.256', 584, 22],
	['d2', process.env.DXX_D2_DIR || 'C:/Games/d2x-rebirth', {hog: 'descent2.hog', pig: 'groupa.pig', ham: 'descent2.ham'},
		'groupa.256', 910, 42],
]) {
	const files = dir && fs.existsSync(dir) ? Object.fromEntries(Object.entries(names).map(([key, name]) => [key, read(dir, name)])) : null;
	if (!files || Object.values(files).some(file => !file)) {
		console.log('Skipping ' + game + ' texture decoding: no game data found.');
		continue;
	}
	const wall = pig.wallTextures(game, files, palette);
	assert.equal(wall.count, textures);
	assert.equal(wall.rgba.length, textures * 64 * 64 * 4);
	assert.equal(wall.names.length, textures);
	assert.ok(wall.names.every(name => /^[a-z0-9_]+$/i.test(name)), game + ' texture names decoded');
	assert.ok(wall.names.some(name => /^rock/.test(name)) && wall.names.some(name => /^door/.test(name)));
	assert.equal(wall.frames.length, textures);
	assert.ok(wall.frames.some(frame => frame > 0));
	assert.equal(wall.flags.length, textures);
	assert.ok(Array.from(wall.flags).some(Boolean));
	assert.equal(wall.lighting.length, textures);
	assert.ok(Array.from(wall.lighting).some(value => value > 0));
	assert.ok(Array.from(wall.animated).some(Boolean) && Array.from(wall.transparent).some(Boolean));
	if (game === 'd2') {
		assert.equal(wall.names[0], 'rock021');
		assert.equal(wall.flags[420], 4);
		assert.equal(wall.flags[432], 4);
	}
	// An undecoded layer stays fully transparent.
	let drawn = 0;
	for (let layer = 0; layer < wall.count; layer++)
		drawn += wall.rgba.subarray(layer * 64 * 64 * 4, (layer + 1) * 64 * 64 * 4).some((value, i) => i % 4 === 3 && value) ? 1 : 0;
	assert.ok(drawn > wall.count * .97, game + ' decoded ' + drawn + ' of ' + wall.count + ' textures');
	assert.equal(Object.keys(pig.powerupIcons(game, files)).length, powerups);
}
console.log('Pig reader checks passed.');
