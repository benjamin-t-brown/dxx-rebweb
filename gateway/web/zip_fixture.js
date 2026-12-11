// Test helper: writes ZIP archives with zlib (an independent writer for play/zip.js).
'use strict';
const zlib = require('zlib');

// zlib's own CRC-32, so the writer does not share code with the reader.
const crcOf = (b) => zlib.crc32(b);

// Builds a ZIP archive from [{name, data, method, dir, flags, crc, size, packed}].
// crc/size override the true values so tests can plant bad headers.
function buildZip(entries) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const e of entries) {
		const name = Buffer.from(e.name, 'utf8');
		const raw = e.dir ? Buffer.alloc(0) : Buffer.from(e.data || '');
		const method = e.method === undefined ? 0 : e.method;
		// e.packed plants already-compressed bytes (e.g. an LZMA stream) for method 14.
		const packed = e.packed ? Buffer.from(e.packed) : (method === 8 ? zlib.deflateRawSync(raw) : raw);
		const crc = e.crc !== undefined ? e.crc : crcOf(raw);
		const size = e.size !== undefined ? e.size : raw.length;
		const flags = e.flags || 0;
		const lh = Buffer.alloc(30);
		lh.writeUInt32LE(0x04034b50, 0);
		lh.writeUInt16LE(20, 4);
		lh.writeUInt16LE(flags, 6);
		lh.writeUInt16LE(method, 8);
		lh.writeUInt32LE(crc, 14);
		lh.writeUInt32LE(packed.length, 18);
		lh.writeUInt32LE(size, 22);
		lh.writeUInt16LE(name.length, 26);
		locals.push(lh, name, packed);
		const ch = Buffer.alloc(46);
		ch.writeUInt32LE(0x02014b50, 0);
		ch.writeUInt16LE(20, 4);
		ch.writeUInt16LE(20, 6);
		ch.writeUInt16LE(flags, 8);
		ch.writeUInt16LE(method, 10);
		ch.writeUInt32LE(crc, 16);
		ch.writeUInt32LE(packed.length, 20);
		ch.writeUInt32LE(size, 24);
		ch.writeUInt16LE(name.length, 28);
		ch.writeUInt32LE(offset, 42);
		centrals.push(ch, name);
		offset += lh.length + name.length + packed.length;
	}
	const cen = Buffer.concat(centrals);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(cen.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, cen, eocd]);
}

module.exports = {buildZip, crcOf};
