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

	// LZMA (method 14).  The fixtures are rebuilt by testdata/make_lzma_fixtures.py: lzma_py.zip comes from Python's
	// zipfile (end-of-stream marker, flag bit 1) and lzma_7z.zip from 7-Zip with a 4 KB dictionary.
	{
		const fs = require('fs');
		const path = require('path');
		const crypto = require('crypto');
		const dir = path.join(__dirname, 'testdata');
		const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'lzma_manifest.json'), 'utf8'));
		const names = Object.keys(manifest).sort();
		const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

		for (const file of ['lzma_py.zip', 'lzma_7z.zip']) {
			const zip = fs.readFileSync(path.join(dir, file));
			const methods = Zip.listEntries(zip).map((e) => e.method);
			assert.ok(methods.includes(14), file + ' holds LZMA entries');
			const out = await Zip.extractFiles(zip, () => true);
			assert.deepStrictEqual(out.map((f) => f.name).sort(), names, file + ' entries');
			for (const f of out) {
				const m = manifest[f.name];
				assert.strictEqual(f.bytes.length, m.size, file + ' ' + f.name + ' size');
				assert.strictEqual(Zip.crc32(f.bytes), m.crc32, file + ' ' + f.name + ' crc');
				assert.strictEqual(sha(f.bytes), m.sha256, file + ' ' + f.name + ' content');
			}
		}
		const pyZip = fs.readFileSync(path.join(dir, 'lzma_py.zip'));
		const sevenZip = fs.readFileSync(path.join(dir, 'lzma_7z.zip'));
		assert.ok(Zip.listEntries(sevenZip).some((e) => e.method === 14 && e.name === 'big.txt'), 'the 7-Zip archive LZMA-codes the large file');

		// Rebuilds one entry of lzma_py.zip as a method-14 archive with a planted payload / header.
		const raw = (name) => {
			const e = Zip.listEntries(pyZip).find((x) => x.name === name);
			const lp = e.localOffset;
			const start = lp + 30 + pyZip.readUInt16LE(lp + 26) + pyZip.readUInt16LE(lp + 28);
			return {entry: e, packed: Buffer.from(pyZip.subarray(start, start + e.compressedSize))};
		};
		const lzmaArchive = (name, over) => {
			const {entry, packed} = raw(name);
			return buildZip([Object.assign({name: name, method: 14, flags: 2, packed: packed, crc: entry.crc, size: entry.size}, over)]);
		};
		const extract = (zip, options) => Zip.extractFiles(zip, () => true, options);
		const text = raw('text.txt');
		const big = raw('big.txt');

		// Without the end-of-stream flag the decoder stops at the declared size and still verifies the CRC.
		for (const name of names) {
			const out = await extract(lzmaArchive(name, {flags: 0}));
			assert.strictEqual(sha(out[0].bytes), manifest[name].sha256, name + ' without the EOS flag');
		}

		// Hook: an injected lzma replaces the built-in decoder.
		{
			let seen = null;
			const out = await extract(lzmaArchive('text.txt'), {lzma: async (data, size, entry) => {
				seen = {len: data.length, size: size, method: entry.method};
				return Buffer.alloc(size);
			}}).catch((e) => e);
			assert.deepStrictEqual(seen, {len: text.packed.length, size: text.entry.size, method: 14});
			assert.ok(out instanceof Error && /CRC-32 mismatch for text\.txt/.test(out.message), 'the hook output is still CRC-checked');
		}

		// The event loop gets control between entries.
		{
			const realSetTimeout = global.setTimeout;
			let ticks = 0;
			global.setTimeout = (fn, ms) => { ticks++; return realSetTimeout(fn, ms); };
			try {
				await extract(pyZip);
			} finally {
				global.setTimeout = realSetTimeout;
			}
			assert.ok(ticks >= names.length - 1, 'yielded between entries (' + ticks + ')');
		}

		// Truncated streams (with and without the EOS flag) are refused, never hang.
		for (const cut of [text.packed.length - 3, Math.floor(text.packed.length / 2), 12]) {
			for (const flags of [2, 0]) {
				// Without the EOS flag the final marker bytes are not needed, so only a deeper cut fails.
				if (flags === 0 && cut === text.packed.length - 3)
					continue;
				await rejects(extract(lzmaArchive('text.txt', {flags: flags, packed: text.packed.subarray(0, cut)})), /text\.txt: Damaged LZMA data/);
			}
		}
		await rejects(extract(lzmaArchive('text.txt', {packed: text.packed.subarray(0, 3)})), /Damaged LZMA data: the entry is too short/);

		// Corrupted bytes: a decoder error or a CRC mismatch, whichever the damage produces, for every position tried.
		for (let at = 9; at < big.packed.length; at += 37) {
			const bad = Buffer.from(big.packed);
			bad[at] ^= 0x55;
			await rejects(extract(lzmaArchive('big.txt', {packed: bad})), /Damaged LZMA data|CRC-32 mismatch|Size mismatch/);
		}

		// Bad properties header.
		const withByte = (i, v) => { const b = Buffer.from(text.packed); b[i] = v; return b; };
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(2, 4)})), /unexpected properties size 4 \(must be 5\)/);
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(2, 6)})), /unexpected properties size 6/);
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(4, 225)})), /lc\/lp\/pb properties are out of range/);
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(4, 255)})), /lc\/lp\/pb properties are out of range/);
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(9, 1)})), /range coder start byte/);
		// The largest legal values (lc=8, lp=4, pb=4) are accepted by the header check; the stream then just fails to decode.
		await rejects(extract(lzmaArchive('text.txt', {packed: withByte(4, 224)})), /Damaged LZMA data|CRC-32 mismatch/);

		// Declared size smaller than the stream's output: refused (a match running past it, or a CRC mismatch when the cut lands on a boundary).
		await rejects(extract(lzmaArchive('text.txt', {size: text.entry.size - 5})), /larger than its ZIP header says/);
		await rejects(extract(lzmaArchive('text.txt', {size: 3})), /larger than its ZIP header says/);
		await rejects(extract(lzmaArchive('text.txt', {size: text.entry.size - 5, flags: 0})), /larger than its ZIP header says|CRC-32 mismatch/);
		// Declared size larger than the stream's output: a premature end-of-stream marker.
		await rejects(extract(lzmaArchive('text.txt', {size: text.entry.size + 5})), /ends early/);
		// A size over the cap never reaches the decoder.
		await rejects(extract(lzmaArchive('text.txt'), {maxBytes: 100}), /over the 1 KB limit/);
	}

	console.log('zip_test: ok');
})().catch((e) => {
	console.error(e);
	process.exit(1);
});
