'use strict';
// Test fixtures for Descent game files.  Each file starts with the header its format has, and its table of contents
// and offsets are laid out the way the engine reads them (see LAYOUT in play/shareware.js), so fixtures pass the
// installer's checks as real retail files would.  The demo lengths are the shareware files' exact sizes.

const DEMO_SIZE = {'descent.hog': 2339773, 'descent.pig': 5092871, 'd2demo.hog': 2292566, 'd2demo.ham': 1961015, 'd2demo.pig': 2800295};

// The header a retail file of this name starts with, or '' when the format has none (Descent 1's PIG).
function headerFor(name) {
	const n = String(name).toLowerCase();
	if (/\.hog$/.test(n))
		return 'DHF';
	if (/\.ham$/.test(n))
		return 'HAM!';
	if (/\.s(11|22)$/.test(n))
		return 'DSND';
	if (/^(groupa|water|fire|ice|alien1|alien2|d2demo)\.pig$/.test(n))
		return 'PPIG';
	return '';
}

// A Buffer of the given length that is laid out as the file's format is: a HOG holds one entry whose data fills the
// rest, a HAM is retail (version 3), a PIG has one bitmap at offset 0 and a sound file has one sound.  Bytes after the
// layout are filled with fill (a byte value).  A file too short for its layout is left short, so it fails the checks.
function fileBytes(name, size, fill) {
	const b = Buffer.alloc(size, fill === undefined ? 0x78 : fill);
	const kind = headerFor(name);
	if (kind === 'DHF' && size >= 20) {
		b.fill(0, 3, 20);
		b.write('fixture', 3, 'latin1');
		b.writeUInt32LE(size - 20, 16);
	} else if (kind === 'HAM!' && size >= 32) {
		// Version 3, then zero textures, sounds, vclips, effects and wall anims, and one robot type.
		b.fill(0, 4, 32);
		b.writeUInt32LE(3, 4);
		b.writeUInt32LE(1, 28);
	} else if (kind === 'PPIG' && size >= 30) {
		b.fill(0, 4, 30);
		b.writeUInt32LE(2, 4);
		b.writeUInt32LE(1, 8);
	} else if (String(name).toLowerCase() === 'descent.pig' && size >= 21) {
		// Descent 1's PIG has no header: a bitmap count of one, then that bitmap's 17-byte header at offset 0 of its data.
		b.fill(0, 0, 21);
		b.writeUInt32LE(1, 0);
	} else if (kind === 'DSND' && size >= 32) {
		b.fill(0, 4, 32);
		b.writeUInt32LE(1, 4);
		b.writeUInt32LE(1, 8);
	}
	if (kind)
		b.write(kind, 0, 'latin1');
	return b;
}

// The same bytes with no header at all, to model a file that is not what its name says.
function noHeader(size) {
	return Buffer.alloc(size, 0);
}

module.exports = {DEMO_SIZE, headerFor, fileBytes, noHeader};
