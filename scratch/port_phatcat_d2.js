'use strict';

const fs = require('fs');
const path = require('path');
const parser = require('../gateway/web/play/map_parser.js');
const {fromParsedLevel} = require('../rebweb-editor/web/map_model.js');
const {writeMission} = require('../rebweb-editor/web/map_writer.js');

// Exact port of convert_d1_tmap_num_unrotated() from similar/main/gamemine.cpp
// with d1_pig_present = 0 and New_file_format_load = 1.
function convertD1TmapUnrotated(n) {
	const map = {
		0: 43, 2: 43, 4: 43, 5: 43,
		1: 0, 3: 1, 6: 270, 7: 271, 8: 2, 9: 62, 10: 272, 11: 117, 12: 12,
		13: 3, 14: 4, 15: 5, 16: 6, 17: 52, 18: 129, 19: 7, 20: 22, 21: 9,
		22: 8, 23: 9, 24: 10, 25: 12, 26: 11, 27: 12, 28: 11,
		38: 163, 39: 147, 40: 22, 41: 266, 42: 23, 43: 24, 44: 136, 45: 25,
		46: 26, 47: 27, 48: 28, 49: 43, 50: 131, 51: 29, 52: 30, 53: 31,
		54: 32, 55: 165, 56: 33, 57: 132,
		88: 197, 132: 167,
		141: 110, 142: 115, 143: 116, 144: 117, 145: 118, 146: 119, 147: 93,
		148: 120, 149: 121, 150: 122, 151: 123, 152: 124, 153: 125, 154: 27,
		155: 126, 156: 200, 157: 201, 158: 186, 159: 190, 160: 206, 161: 114,
		162: 202, 163: 203, 164: 204, 165: 205, 166: 206, 167: 206, 168: 206,
		169: 206, 170: 227, 171: 206, 172: 207, 173: 208, 174: 202, 175: 206,
		185: 217, 193: 206, 194: 203, 195: 234, 196: 225, 197: 226, 198: 225,
		199: 206, 200: 206, 201: 227, 202: 206, 210: 234, 211: 206, 220: 242,
		221: 243, 222: 244, 223: 313, 224: 245, 225: 246, 226: 164, 227: 179,
		228: 196, 229: 15, 230: 15, 240: 6, 241: 130, 242: 78, 243: 33,
		244: 258, 245: 259, 246: 321, 247: 260, 248: 261, 249: 262, 250: 340,
		251: 412, 252: 410, 253: 411, 254: 263, 255: 264, 256: 265, 257: 249,
		258: 251, 259: 252, 260: 256, 261: 273, 262: 274, 263: 281, 264: 275,
		265: 276, 266: 279, 282: 293, 283: 295, 284: 295, 285: 296, 286: 298,
		298: 364, 315: 361, 327: 352, 328: 353, 329: 354, 330: 380, 331: 379,
		332: 355, 333: 409, 334: 356, 335: 357, 336: 358, 337: 359, 338: 360,
		339: 361, 340: 362, 341: 364, 342: 363, 343: 366, 344: 365, 345: 368,
		346: 376, 347: 370, 348: 367, 349: 372, 350: 369, 351: 374, 352: 375,
		353: 371, 354: 377, 355: 408, 356: 378, 357: 383, 358: 384, 359: 385,
		360: 386, 361: 387, 362: 388, 363: 388, 364: 391, 365: 392, 366: 393,
		367: 394, 368: 395, 369: 396, 370: 392, 570: 635,
	};
	if (n in map) return map[n];
	if (n >= 29 && n <= 37) return n - 16;
	if (n >= 58 && n <= 87) return n - 24;
	if (n >= 89 && n <= 131) return n - 25;
	if (n >= 133 && n <= 140) return n - 26;
	if (n >= 176 && n <= 184) return n + 33;
	if (n >= 186 && n <= 192) return n + 32;
	if (n >= 203 && n <= 209) return n + 25;
	if (n >= 212 && n <= 219) return n + 23;
	if (n >= 231 && n <= 239) return n + 18;
	if (n >= 267 && n <= 281) return n + 10;
	if (n >= 287 && n <= 297) return n + 13;
	if (n >= 299 && n <= 314) return n + 12;
	if (n >= 316 && n <= 326) return n + 11;
	if (n > 370 && n < 584) return n + 64;
	return n;
}

function convertD1Tmap(raw) {
	if (raw === undefined || raw === 0xffff) return raw;
	const rot = raw & 0xc000;
	const base = raw & 0x3fff;
	return convertD1TmapUnrotated(base) | rot;
}

const hogPath = path.join(__dirname, '..', 'data', 'missions', 'default', 'phatcat.hog');
const parsedHog = parser.parseHog(fs.readFileSync(hogPath));
const parsedLevel = parser.parseLevel(parsedHog.order[0].data, 'd1');
const mine = fromParsedLevel(parsedLevel, 'd1');

mine.game = 'd2';
mine.name = 'PhatCat2';
mine.palette = 'groupa.256';
mine.anarchyOnly = false;
mine.levelFile = 'phatcat2.rl2';
mine.reactorTime = mine.reactorTime ?? 30;
mine.reactorStrength = mine.reactorStrength ?? -1;

// Convert textures from D1 indices to D2 retail indices.
for (const seg of mine.segments) {
	seg.flags = seg.flags ?? 0;
	for (const side of seg.sides) {
		if (side.tmap !== undefined && side.tmap !== 0xffff)
			side.tmap = convertD1TmapUnrotated(side.tmap);
		if (side.tmap2 !== undefined && side.tmap2 !== 0xffff)
			side.tmap2 = convertD1Tmap(side.tmap2);
	}
}

// Clear D1-specific renderData so map_writer emits native D2 polygon models & vclips.
for (const obj of mine.objects) {
	delete obj.renderData;
	delete obj.model;
	delete obj.vclip;
}

// Fix D2 wall controllingTrigger (0xff = none; D1 had 2 padding bytes read as 0).
for (const wall of mine.walls) {
	wall.controllingTrigger = 0xff;
	wall.cloak = 0;
}

// Convert D1 trigger flags (8 = TRIGGER_CONTROL_DOORS) to D2 v31 open_door trigger.
for (const trig of mine.triggers) {
	trig.type = 0; // open_door
	trig.flags = 0;
}

const outDir = path.join(__dirname, '..', 'rebweb-editor', 'maps');
fs.mkdirSync(outDir, {recursive: true});
const {hog, hogName, descriptor, descriptorName} = writeMission(mine, 'phatcat2');
fs.writeFileSync(path.join(outDir, hogName), hog);
fs.writeFileSync(path.join(outDir, descriptorName), descriptor);

// Verify round-trip parse as D2!
const checkHog = parser.parseHog(hog);
const checkLvl = parser.parseLevel(checkHog.order[0].data, 'd2');
console.log('Ported successfully:', {
	hogPath: path.join(outDir, hogName),
	missionPath: path.join(outDir, descriptorName),
	hogBytes: hog.byteLength,
	levelEntry: checkHog.order[0].name,
	version: checkLvl.version,
	name: checkLvl.name,
	segments: checkLvl.segments.length,
	vertices: checkLvl.vertices.length,
	objects: checkLvl.objects.length,
	walls: checkLvl.walls.length,
	triggers: checkLvl.triggers.length,
});
