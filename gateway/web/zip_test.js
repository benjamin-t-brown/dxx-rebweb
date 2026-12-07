// Unit tests for the browser ZIP reader (play/zip.js): Stored and Deflate
// entries, nested folders, directory skipping, path-traversal rejection,
// encryption / unsupported-method / ZIP64 refusals, CRC-32 and size checks,
// the total size cap, and the default DecompressionStream inflate.  The
// archives are built here with zlib so the reader is checked against an
// independent writer.  Run: node zip_test.js
'use strict';
const assert = require('assert');
const zlib = require('zlib');
const Zip = require('./play/zip.js');
const {buildZip, crcOf} = require('./zip_fixture.js');

const hog = Buffer.from('HOG-DATA '.repeat(500));
const pig = Buffer.from('PIG-DATA '.repeat(300));
const inflateNode = async (data) => zlib.inflateRawSync(data);

async function rejects(promise, pattern) {
	await assert.rejects(promise, (e) => {
		assert.ok(pattern.test(e.message), 'message ' + JSON.stringify(e.message) + ' matches ' + pattern);
		return true;
	});
}

(async () => {
	// CRC-32 check value from the standard test vector.
	assert.strictEqual(Zip.crc32(Buffer.from('123456789')), 0xCBF43926);
	assert.strictEqual(crcOf(Buffer.from('123456789')), 0xCBF43926, 'zlib agrees on the vector');

	// Stored and Deflate entries, nested folders, mixed-case names, directory entries.
	const archive = buildZip([
		{name: 'Descent2 Retail/', dir: true},
		{name: 'Descent2 Retail/Data/DESCENT2.HOG', data: hog, method: 0},
		{name: 'Descent2 Retail/Data/groupa.PIG', data: pig, method: 8},
		{name: 'Descent2 Retail/readme.txt', data: 'not game data', method: 8},
	]);
	const listing = Zip.listEntries(archive);
	assert.deepStrictEqual(listing.map((e) => e.basename), ['descent2 retail', 'descent2.hog', 'groupa.pig', 'readme.txt']);
	assert.deepStrictEqual(listing.map((e) => e.isDirectory), [true, false, false, false]);
	assert.strictEqual(listing[1].name, 'Descent2 Retail/Data/DESCENT2.HOG', 'the full path is kept');

	// Extraction by basename, lower-cased, from nested folders; directories and other files skipped.
	const wanted = new Set(['descent2.hog', 'groupa.pig', 'descent2 retail']);
	const got = await Zip.extractFiles(archive, (n) => wanted.has(n), {inflate: inflateNode});
	assert.deepStrictEqual(got.map((f) => f.basename), ['descent2.hog', 'groupa.pig']);
	assert.ok(Buffer.from(got[0].bytes).equals(hog), 'stored entry bytes');
	assert.ok(Buffer.from(got[1].bytes).equals(pig), 'deflate entry bytes via the injected inflate');

	// The default inflate (DecompressionStream deflate-raw) reads the same archive.
	const viaStream = await Zip.extractFiles(archive, (n) => n === 'groupa.pig');
	assert.ok(Buffer.from(viaStream[0].bytes).equals(pig), 'deflate entry bytes via DecompressionStream');

	// ArrayBuffer input, progress callbacks, and a name that is not in the archive.
	const progress = [];
	const ab = archive.buffer.slice(archive.byteOffset, archive.byteOffset + archive.byteLength);
	const none = await Zip.extractFiles(ab, (n) => n === 'water.pig', {inflate: inflateNode, onProgress: (p) => progress.push(p)});
	assert.deepStrictEqual(none, []);
	await Zip.extractFiles(ab, (n) => n === 'descent2.hog', {onProgress: (p) => progress.push(p)});
	assert.deepStrictEqual(progress, [{index: 1, count: 1, name: 'descent2.hog'}]);

	// The first entry wins when two folders hold the same basename.
	const dupes = buildZip([
		{name: 'a/fire.pig', data: 'first'},
		{name: 'b/FIRE.PIG', data: 'second'},
	]);
	const dupeOut = await Zip.extractFiles(dupes, (n) => n === 'fire.pig');
	assert.strictEqual(Buffer.from(dupeOut[0].bytes).toString(), 'first');

	// Empty files are fine.
	const empty = await Zip.extractFiles(buildZip([{name: 'ice.pig', data: ''}]), () => true);
	assert.strictEqual(empty[0].bytes.length, 0);

	// Path traversal and absolute paths are refused before anything is extracted.
	for (const bad of ['../descent2.hog', 'data/../../etc/passwd', '/etc/descent2.hog', 'C:/Games/descent2.hog', 'data\\..\\..\\x.hog']) {
		assert.throws(() => Zip.listEntries(buildZip([{name: bad, data: 'x'}])), /unsafe path/, bad);
	}
	// Backslash separators in ordinary folder names are normalized, not refused.
	assert.strictEqual(Zip.listEntries(buildZip([{name: 'folder\\descent.hog', data: 'x'}]))[0].basename, 'descent.hog');

	// Refusals with messages a player can act on.
	assert.throws(() => Zip.listEntries(Buffer.from('this is not a zip file at all')), /not a ZIP archive/);
	assert.throws(() => Zip.listEntries(buildZip([{name: 'secret.hog', data: 'x', flags: 1}])), /Encrypted ZIP entries are not supported \(secret\.hog\)/);
	assert.throws(() => Zip.listEntries(buildZip([{name: 'x.hog', data: 'x', method: 12}])), /Unsupported ZIP compression method 12/);
	{
		// ZIP64 marks the entry count as 0xFFFF in the End of Central Directory record.
		const z = buildZip([{name: 'x.hog', data: 'x'}]);
		z.writeUInt16LE(0xFFFF, z.length - 22 + 10);
		assert.throws(() => Zip.listEntries(z), /ZIP64 archives are not supported/);
	}

	// Damaged data: a wrong CRC, a declared size that does not match, and a deflate stream longer than declared.
	await rejects(Zip.extractFiles(buildZip([{name: 'descent2.hog', data: hog, crc: 1234}]), () => true), /CRC-32 mismatch for descent2\.hog/);
	await rejects(Zip.extractFiles(buildZip([{name: 'descent2.hog', data: 'abcd', size: 9}]), () => true), /Size mismatch for descent2\.hog/);
	// A malformed Stored entry is refused before its payload is copied: no TypedArray.set call runs for it.
	{
		const realSet = Uint8Array.prototype.set;
		let copies = 0;
		Uint8Array.prototype.set = function (...args) {
			copies++;
			return realSet.apply(this, args);
		};
		try {
			await rejects(
				Zip.extractFiles(buildZip([{name: 'descent2.hog', data: 'abcd', size: 9}]), () => true, {inflate: inflateNode}),
				/Size mismatch for descent2\.hog: stored data is 4 bytes, header says 9/
			);
		} finally {
			Uint8Array.prototype.set = realSet;
		}
		assert.strictEqual(copies, 0, 'no bytes copied for the rejected Stored entry');
	}
	await rejects(
		Zip.extractFiles(buildZip([{name: 'groupa.pig', data: pig, method: 8, size: 10}]), () => true),
		/larger than its ZIP header says/
	);

	// Size cap: the total of the selected files, not each file on its own, is limited.
	await rejects(Zip.extractFiles(buildZip([{name: 'a.hog', data: 'x'.repeat(20)}]), () => true, {maxBytes: 10}), /over the 1 KB limit/);
	await rejects(
		Zip.extractFiles(buildZip([{name: 'a.hog', data: 'x'.repeat(600)}, {name: 'b.pig', data: 'y'.repeat(600)}]), () => true, {maxBytes: 1000}),
		/unpack to 2 KB, over the 1 KB limit/
	);
	assert.ok(Zip.MAX_EXTRACT_BYTES === 512 * 1048576, '512 MB default cap');

	// A Stored entry owns a buffer of its own size, so storing it does not keep the whole archive alive.
	{
		const big = buildZip([{name: 'descent2.hog', data: hog}, {name: 'groupa.pig', data: pig}]);
		const [stored] = await Zip.extractFiles(big, (n) => n === 'descent2.hog', {inflate: inflateNode});
		assert.strictEqual(stored.bytes.byteOffset, 0, 'a copy, not a view into the archive');
		assert.strictEqual(stored.bytes.buffer.byteLength, hog.length, 'the backing buffer is the file alone');
	}

	// An End of Central Directory signature inside the archive comment is not taken for the record.
	{
		const base = buildZip([{name: 'descent.hog', data: 'HOG'}]);
		const comment = Buffer.concat([Buffer.from('see PK'), Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.from(' in a comment')]);
		const eocd = Buffer.from(base.subarray(base.length - 22));
		eocd.writeUInt16LE(comment.length, 20);
		const commented = Buffer.concat([base.subarray(0, base.length - 22), eocd, comment]);
		const entries = Zip.listEntries(commented);
		assert.deepStrictEqual(entries.map((e) => e.basename), ['descent.hog'], 'the real record is found');
		const out = await Zip.extractFiles(commented, () => true);
		assert.strictEqual(Buffer.from(out[0].bytes).toString(), 'HOG');
	}

	// Central-directory records must lie inside the declared directory: a zero-byte directory holds no records.
	{
		const z = buildZip([{name: 'descent.hog', data: 'HOG'}]);
		z.writeUInt32LE(0, z.length - 22 + 12);
		assert.throws(() => Zip.listEntries(z), /central directory entry 1 of 1 runs past its directory|bad central directory entry 1 of 1/);
	}

	console.log('zip_test: ok');
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
