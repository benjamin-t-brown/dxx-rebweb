/*
 * Zero-dependency ZIP reader for the browser shell's game-data installer
 * (gateway/web/play/shareware.js).  It reads the End of Central Directory,
 * the Central Directory and each Local File Header, and inflates Stored
 * (method 0) and Deflate (method 8) entries.  Deflate uses the browser's
 * DecompressionStream('deflate-raw') unless the caller injects an inflate hook
 * (the Node tests do).  ZIP64, encryption and other methods are refused with a
 * message the player can act on.
 *
 * Safety: entry paths must be relative and free of ".." segments (both '/' and
 * '\' separators are accepted); directories are skipped; extraction is limited to
 * the total size cap; every extracted entry's CRC-32 must match its header.
 */
(function (root) {
	'use strict';

	const MIB = 1048576;
	const SIG_EOCD = 0x06054b50;
	const SIG_CENTRAL = 0x02014b50;
	const SIG_LOCAL = 0x04034b50;
	const MAX_EXTRACT_BYTES = 512 * MIB;

	function sizeText(n) {
		return n >= MIB ? Math.ceil(n / MIB) + ' MB' : Math.ceil(n / 1024) + ' KB';
	}

	const CRC_TABLE = (function () {
		const table = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++)
				c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
			table[n] = c >>> 0;
		}
		return table;
	}());

	function crc32(bytes) {
		let c = 0xFFFFFFFF;
		for (let i = 0; i < bytes.length; i++)
			c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
		return (c ^ 0xFFFFFFFF) >>> 0;
	}

	// Entry names are UTF-8 (general purpose flag bit 11) or, for old tools, the
	// same bytes read as ASCII; both decode the same for the game file names.
	const utf8 = typeof TextDecoder !== 'undefined' ? new TextDecoder('utf-8') : null;
	function decodeName(bytes) {
		if (utf8)
			return utf8.decode(bytes);
		let s = '';
		for (const b of bytes)
			s += String.fromCharCode(b);
		return s;
	}

	// Rejects absolute paths, drive letters and any ".." segment; returns the normalized name.
	function safeName(raw) {
		const name = raw.replace(/\\/g, '/');
		if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').some(function (seg) { return seg === '..'; }))
			throw new Error('Refusing ZIP entry with an unsafe path: ' + raw);
		return name;
	}

	// Scans backwards for the End of Central Directory record (the comment can be up to 64 KB).  A signature
	// counts only when its comment length runs exactly to the end of the archive, so a signature inside a comment
	// is not mistaken for the record.
	function findEocd(dv) {
		const floor = Math.max(0, dv.byteLength - 22 - 0xFFFF);
		for (let i = dv.byteLength - 22; i >= floor; i--) {
			if (dv.getUint32(i, true) === SIG_EOCD && i + 22 + dv.getUint16(i + 20, true) === dv.byteLength)
				return i;
		}
		return -1;
	}

	// Lists the archive's entries without reading any file data.  Throws an Error
	// with a player-readable message when the bytes are not a ZIP this reader can use.
	function listEntries(input) {
		const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const eocd = findEocd(dv);
		if (eocd < 0)
			throw new Error('This file is not a ZIP archive (no end-of-central-directory record).');
		const count = dv.getUint16(eocd + 10, true);
		const cenSize = dv.getUint32(eocd + 12, true);
		const cenOffset = dv.getUint32(eocd + 16, true);
		if (count === 0xFFFF || cenOffset === 0xFFFFFFFF || cenSize === 0xFFFFFFFF)
			throw new Error('ZIP64 archives are not supported; re-zip the game files with a standard tool.');
		if (cenOffset + cenSize > eocd)
			throw new Error('Corrupt ZIP: the central directory runs past the end-of-archive record.');
		// Each record must lie inside the declared directory, not merely inside the archive.
		const cenEnd = cenOffset + cenSize;
		const entries = [];
		let p = cenOffset;
		for (let i = 0; i < count; i++) {
			if (p + 46 > cenEnd || dv.getUint32(p, true) !== SIG_CENTRAL)
				throw new Error('Corrupt ZIP: bad central directory entry ' + (i + 1) + ' of ' + count + '.');
			const flags = dv.getUint16(p + 8, true);
			const method = dv.getUint16(p + 10, true);
			const crc = dv.getUint32(p + 16, true);
			const compressedSize = dv.getUint32(p + 20, true);
			const size = dv.getUint32(p + 24, true);
			const nameLen = dv.getUint16(p + 28, true);
			const extraLen = dv.getUint16(p + 30, true);
			const commentLen = dv.getUint16(p + 32, true);
			const localOffset = dv.getUint32(p + 42, true);
			if (p + 46 + nameLen + extraLen + commentLen > cenEnd)
				throw new Error('Corrupt ZIP: central directory entry ' + (i + 1) + ' of ' + count + ' runs past its directory.');
			const rawName = decodeName(bytes.subarray(p + 46, p + 46 + nameLen));
			p += 46 + nameLen + extraLen + commentLen;
			const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
			const name = safeName(rawName);
			if (!isDirectory && (flags & 1))
				throw new Error('Encrypted ZIP entries are not supported (' + name + '). Re-zip the files without a password.');
			if (!isDirectory && method !== 0 && method !== 8)
				throw new Error('Unsupported ZIP compression method ' + method + ' for ' + name + '. Use Stored or Deflate.');
			entries.push({
				name: name, basename: name.replace(/\/+$/, '').split('/').pop().toLowerCase(), isDirectory: isDirectory, flags: flags,
				method: method, crc: crc, compressedSize: compressedSize, size: size, localOffset: localOffset,
			});
		}
		return entries;
	}

	// The data bytes of one entry, located through its Local File Header.
	function entryData(bytes, entry) {
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const lp = entry.localOffset;
		if (lp + 30 > bytes.length || dv.getUint32(lp, true) !== SIG_LOCAL)
			throw new Error('Corrupt ZIP: bad local header for ' + entry.name + '.');
		const start = lp + 30 + dv.getUint16(lp + 26, true) + dv.getUint16(lp + 28, true);
		if (start + entry.compressedSize > bytes.length)
			throw new Error('Corrupt ZIP: ' + entry.name + ' runs past the end of the archive.');
		return bytes.subarray(start, start + entry.compressedSize);
	}

	// Default inflate: DecompressionStream('deflate-raw'), stopped once the output
	// would exceed the size the central directory declared.
	async function inflateRawDefault(data, expectedSize) {
		if (typeof DecompressionStream === 'undefined')
			throw new Error('This browser cannot unpack .zip files (DecompressionStream is missing). Try a current Chrome, Edge or Firefox.');
		const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
		const reader = stream.getReader();
		const chunks = [];
		let total = 0;
		for (;;) {
			const {done, value} = await reader.read();
			if (done)
				break;
			total += value.length;
			if (total > expectedSize) {
				await reader.cancel();
				throw new Error('Deflated data is larger than its ZIP header says.');
			}
			chunks.push(value);
		}
		const out = new Uint8Array(total);
		let off = 0;
		for (const c of chunks) {
			out.set(c, off);
			off += c.length;
		}
		return out;
	}

	// Reads one entry's bytes and verifies its size and CRC-32.
	async function readEntry(bytes, entry, inflate) {
		// A Stored entry is its own bytes, so a header whose two sizes disagree is refused before anything is allocated or copied.
		if (entry.method === 0 && entry.compressedSize !== entry.size)
			throw new Error('Size mismatch for ' + entry.name + ': stored data is ' + entry.compressedSize + ' bytes, header says ' + entry.size + '.');
		const data = entryData(bytes, entry);
		let out;
		if (entry.method === 0) {
			// A copy, not a view: a view would keep the whole archive buffer alive for as long as the file is stored.
			// (Not slice(): Node's Buffer.slice returns a view.)
			out = new Uint8Array(data.length);
			out.set(data);
		} else {
			out = await inflate(data, entry.size);
		}
		if (out.length !== entry.size)
			throw new Error('Size mismatch for ' + entry.name + ': got ' + out.length + ' bytes, expected ' + entry.size + '.');
		if (crc32(out) !== entry.crc)
			throw new Error('CRC-32 mismatch for ' + entry.name + ' (the archive is damaged).');
		return out;
	}

	/*
	 * Extracts every file entry whose lower-case basename satisfies wanted(basename)
	 * from anywhere in the archive.  When a basename occurs more than once the first
	 * entry in central-directory order wins.  Resolves to
	 * [{name, basename, bytes}].  Options: maxBytes (default 512 MB total),
	 * inflate(data, expectedSize) -> Promise<Uint8Array> (injectable for Node),
	 * onProgress({index, count, name}).
	 */
	async function extractFiles(input, wanted, options) {
		const opts = options || {};
		const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
		const maxBytes = opts.maxBytes || MAX_EXTRACT_BYTES;
		const inflate = opts.inflate || inflateRawDefault;
		const picked = [];
		const seen = new Set();
		for (const e of listEntries(bytes)) {
			if (e.isDirectory || seen.has(e.basename) || !wanted(e.basename))
				continue;
			seen.add(e.basename);
			picked.push(e);
		}
		const total = picked.reduce(function (n, e) { return n + e.size; }, 0);
		if (total > maxBytes)
			throw new Error('The selected files unpack to ' + sizeText(total) + ', over the ' + sizeText(maxBytes) + ' limit.');
		const out = [];
		for (let i = 0; i < picked.length; i++) {
			const e = picked[i];
			if (opts.onProgress)
				opts.onProgress({index: i + 1, count: picked.length, name: e.basename});
			out.push({name: e.name, basename: e.basename, bytes: await readEntry(bytes, e, inflate)});
		}
		return out;
	}

	const api = {crc32: crc32, listEntries: listEntries, extractFiles: extractFiles, MAX_EXTRACT_BYTES: MAX_EXTRACT_BYTES};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxZip = api;
}(typeof window !== 'undefined' ? window : globalThis));
