/*
 * Zero-dependency ZIP reader (and a small Stored-only writer) for the browser
 * shell's game-data installer (gateway/web/play/shareware.js) and pilot-data
 * exporter (gateway/web/play/settings.js).  It reads the End of Central Directory,
 * the Central Directory and each Local File Header, and inflates Stored
 * (method 0), Deflate (method 8) and LZMA (method 14, as written by 7-Zip and
 * Python's zipfile) entries.  Deflate uses the browser's
 * DecompressionStream('deflate-raw') unless the caller supplies an inflate hook
 * (the Node tests do).  LZMA uses the built-in decoder below unless the caller
 * supplies an lzma hook.  ZIP64, encryption and other methods are refused with a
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
	const METHOD_LZMA = 14;
	// The LZMA decoder hands the event loop back after this much output so a large entry never freezes the page.
	const LZMA_SLICE_BYTES = 4 * MIB;

	function yieldToEventLoop() {
		return new Promise(function (resolve) { setTimeout(resolve, 0); });
	}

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
			if (!isDirectory && method !== 0 && method !== 8 && method !== METHOD_LZMA)
				throw new Error('Unsupported ZIP compression method ' + method + ' for ' + name + '. Use Stored, Deflate or LZMA.');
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

	/*
	 * LZMA1 ("LZMA alone" range coder) decoder for ZIP method 14.  Written from the
	 * public LZMA specification and the public-domain LZMA SDK algorithm (Igor
	 * Pavlov); no third-party code is copied.  The output buffer doubles as the
	 * dictionary because every entry is decoded whole.
	 */
	const LZ_PROB_INIT = 1024;
	const LZ_IS_MATCH = 0;				// [12 states][16 posStates]
	const LZ_IS_REP = 192;				// [12]
	const LZ_IS_REP_G0 = 204;
	const LZ_IS_REP_G1 = 216;
	const LZ_IS_REP_G2 = 228;
	const LZ_IS_REP0_LONG = 240;		// [12][16]
	const LZ_POS_SLOT = 432;			// [4 lenStates][64]
	const LZ_SPEC_POS = 688;			// 115 reverse-tree probabilities for slots 4..13
	const LZ_ALIGN = 803;				// [16]
	const LZ_LEN = 819;					// length coder: choice, choice2, low[16][8], mid[16][8], high[256]
	const LZ_REP_LEN = LZ_LEN + 514;
	const LZ_LITERAL = LZ_REP_LEN + 514;	// 0x300 << (lc + lp)

	function lzmaError(message) {
		return new Error('Damaged LZMA data: ' + message);
	}

	// Parses the ZIP method-14 header and returns a decoder whose run(limit) decodes until the
	// output reaches `limit` bytes (returns false) or the entry is complete (returns true).
	function createLzmaDecoder(data, size, hasEosMarker) {
		if (data.length < 4)
			throw lzmaError('the entry is too short.');
		if ((data[2] | (data[3] << 8)) !== 5)
			throw lzmaError('unexpected properties size ' + (data[2] | (data[3] << 8)) + ' (must be 5).');
		if (data.length < 9 + 5)
			throw lzmaError('the entry is too short.');
		let props = data[4];
		if (props >= 9 * 5 * 5)
			throw lzmaError('lc/lp/pb properties are out of range.');
		const lc = props % 9;
		props = (props - lc) / 9;
		const lp = props % 5;
		const pb = (props - lp) / 5;
		const lpMask = (1 << lp) - 1;
		const pbMask = (1 << pb) - 1;
		const probs = new Uint16Array(LZ_LITERAL + (0x300 << (lc + lp))).fill(LZ_PROB_INIT);
		const out = new Uint8Array(size);
		const end = data.length;
		let inPos = 9;
		if (data[inPos++] !== 0)
			throw lzmaError('the range coder start byte is not zero.');
		let range = 0xFFFFFFFF;
		let code = 0;
		for (let i = 0; i < 4; i++)
			code = ((code << 8) | data[inPos++]) >>> 0;
		let outPos = 0;
		let state = 0;
		let rep0 = 0, rep1 = 0, rep2 = 0, rep3 = 0;

		function nextByte() {
			if (inPos >= end)
				throw lzmaError('the stream ends before the data is complete.');
			return data[inPos++];
		}

		function decodeBit(index) {
			const p = probs[index];
			const bound = (range >>> 11) * p;
			let bit;
			if (code < bound) {
				range = bound;
				probs[index] = p + ((2048 - p) >>> 5);
				bit = 0;
			} else {
				range -= bound;
				code -= bound;
				probs[index] = p - (p >>> 5);
				bit = 1;
			}
			if (range < 0x1000000) {
				range = (range << 8) >>> 0;
				code = ((code << 8) | nextByte()) >>> 0;
			}
			return bit;
		}

		function decodeDirect(count) {
			let result = 0;
			while (count-- > 0) {
				range >>>= 1;
				let bit = 0;
				if (code >= range) {
					code -= range;
					bit = 1;
				}
				result = (result << 1) | bit;
				if (range < 0x1000000) {
					range = (range << 8) >>> 0;
					code = ((code << 8) | nextByte()) >>> 0;
				}
			}
			return result >>> 0;
		}

		function bitTree(base, numBits) {
			let m = 1;
			for (let i = 0; i < numBits; i++)
				m = (m << 1) | decodeBit(base + m);
			return m - (1 << numBits);
		}

		function bitTreeReverse(base, numBits) {
			let m = 1, sym = 0;
			for (let i = 0; i < numBits; i++) {
				const bit = decodeBit(base + m);
				m = (m << 1) | bit;
				sym |= bit << i;
			}
			return sym;
		}

		function decodeLength(base, posState) {
			if (decodeBit(base) === 0)
				return bitTree(base + 2 + (posState << 3), 3);
			if (decodeBit(base + 1) === 0)
				return 8 + bitTree(base + 130 + (posState << 3), 3);
			return 16 + bitTree(base + 258, 8);
		}

		function decodeDistance(len) {
			const lenState = len < 3 ? len : 3;
			const slot = bitTree(LZ_POS_SLOT + (lenState << 6), 6);
			if (slot < 4)
				return slot;
			const numDirect = (slot >>> 1) - 1;
			let dist = ((2 | (slot & 1)) << numDirect) >>> 0;
			if (slot < 14)
				return dist + bitTreeReverse(LZ_SPEC_POS + dist - slot, numDirect);
			dist += decodeDirect(numDirect - 4) * 16;
			return (dist + bitTreeReverse(LZ_ALIGN, 4)) >>> 0;
		}

		function run(limit) {
			for (;;) {
				const atEnd = outPos >= size;
				if (atEnd && !hasEosMarker)
					return true;
				if (!atEnd && outPos >= limit)
					return false;
				const posState = outPos & pbMask;
				if (decodeBit(LZ_IS_MATCH + (state << 4) + posState) === 0) {
					if (atEnd)
						throw lzmaError('the data is larger than its ZIP header says.');
					const prev = outPos > 0 ? out[outPos - 1] : 0;
					const base = LZ_LITERAL + 0x300 * (((outPos & lpMask) << lc) + (prev >>> (8 - lc)));
					let sym = 1;
					if (state >= 7) {
						let matchByte = out[outPos - rep0 - 1];
						while (sym < 0x100) {
							const matchBit = (matchByte >>> 7) & 1;
							matchByte <<= 1;
							const bit = decodeBit(base + ((1 + matchBit) << 8) + sym);
							sym = (sym << 1) | bit;
							if (matchBit !== bit)
								break;
						}
					}
					while (sym < 0x100)
						sym = (sym << 1) | decodeBit(base + sym);
					out[outPos++] = sym & 0xFF;
					state = state < 4 ? 0 : (state < 10 ? state - 3 : state - 6);
					continue;
				}
				let len;
				if (decodeBit(LZ_IS_REP + state) === 0) {
					rep3 = rep2;
					rep2 = rep1;
					rep1 = rep0;
					len = decodeLength(LZ_LEN, posState);
					state = state < 7 ? 7 : 10;
					rep0 = decodeDistance(len);
					if (rep0 === 0xFFFFFFFF) {
						if (outPos < size)
							throw lzmaError('the stream ends early (' + outPos + ' of ' + size + ' bytes).');
						return true;
					}
				} else {
					if (outPos === 0)
						throw lzmaError('a repeat match appears before any data.');
					if (decodeBit(LZ_IS_REP_G0 + state) === 0) {
						if (decodeBit(LZ_IS_REP0_LONG + (state << 4) + posState) === 0) {
							if (atEnd)
								throw lzmaError('the data is larger than its ZIP header says.');
							if (rep0 >= outPos)
								throw lzmaError('a match points before the start of the data.');
							state = state < 7 ? 9 : 11;
							out[outPos] = out[outPos - rep0 - 1];
							outPos++;
							continue;
						}
					} else {
						let dist;
						if (decodeBit(LZ_IS_REP_G1 + state) === 0) {
							dist = rep1;
						} else {
							if (decodeBit(LZ_IS_REP_G2 + state) === 0) {
								dist = rep2;
							} else {
								dist = rep3;
								rep3 = rep2;
							}
							rep2 = rep1;
						}
						rep1 = rep0;
						rep0 = dist;
					}
					len = decodeLength(LZ_REP_LEN, posState);
					state = state < 7 ? 8 : 11;
				}
				len += 2;
				if (atEnd || outPos + len > size)
					throw lzmaError('the data is larger than its ZIP header says.');
				if (rep0 >= outPos)
					throw lzmaError('a match points before the start of the data.');
				let from = outPos - rep0 - 1;
				const stop = outPos + len;
				while (outPos < stop)
					out[outPos++] = out[from++];
			}
		}

		return {out: out, run: run};
	}

	// Default LZMA hook: decodes in slices and yields to the event loop between them.
	async function lzmaDefault(data, expectedSize, entry) {
		const decoder = createLzmaDecoder(data, expectedSize, !!(entry && (entry.flags & 2)));
		let limit = 0;
		for (;;) {
			limit += LZMA_SLICE_BYTES;
			if (decoder.run(limit))
				return decoder.out;
			await yieldToEventLoop();
		}
	}

	// Reads one entry's bytes and verifies its size and CRC-32.
	async function readEntry(bytes, entry, inflate, lzma) {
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
		} else if (entry.method === METHOD_LZMA) {
			try {
				out = await lzma(data, entry.size, entry);
			} catch (e) {
				throw new Error(entry.name + ': ' + e.message);
			}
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
	 * from anywhere in the archive.  By default, when a basename occurs more than
	 * once the first entry in central-directory order wins; pass `unique: false` to
	 * receive every match so a caller can reject ambiguous bundles itself.
	 * Resolves to [{name, basename, bytes}].  Options: maxBytes (default 512 MB
	 * total), unique (default true), inflate(data, expectedSize) ->
	 * Promise<Uint8Array> and lzma(data, expectedSize, entry) -> Promise<Uint8Array>
	 * (both overridable for Node), onProgress({index, count, name}).
	 */
	async function extractFiles(input, wanted, options) {
		const opts = options || {};
		const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
		const maxBytes = opts.maxBytes || MAX_EXTRACT_BYTES;
		const inflate = opts.inflate || inflateRawDefault;
		const lzma = opts.lzma || lzmaDefault;
		const unique = opts.unique !== false;
		const picked = [];
		const seen = new Set();
		for (const e of listEntries(bytes)) {
			if (e.isDirectory || !wanted(e.basename))
				continue;
			if (unique && seen.has(e.basename))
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
			if (i > 0)
				await yieldToEventLoop();
			out.push({name: e.name, basename: e.basename, bytes: await readEntry(bytes, e, inflate, lzma)});
		}
		return out;
	}

	const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
	function encodeName(name) {
		if (utf8Encoder)
			return utf8Encoder.encode(name);
		const out = new Uint8Array(name.length);
		for (let i = 0; i < name.length; i++)
			out[i] = name.charCodeAt(i) & 0xFF;
		return out;
	}

	function entryBytes(data) {
		if (data instanceof Uint8Array)
			return data;
		if (ArrayBuffer.isView(data))
			return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		if (Object.prototype.toString.call(data) === '[object ArrayBuffer]')
			return new Uint8Array(data);
		if (typeof data === 'string')
			return encodeName(data);
		throw new Error('Cannot write a ZIP entry from ' + typeof data + ' data.');
	}

	// DOS timestamp for 1980-01-01 00:00, the earliest date a ZIP can carry, keeps
	// exported bundles byte-for-byte reproducible.
	const DOS_DATE_1980 = (1 << 5) | 1;
	const DOS_TIME_1980 = 0;

	/*
	 * Builds a Stored (uncompressed) ZIP from [{name, data}] and returns its bytes.
	 * The entries are written in the order given; paths are validated the same way
	 * the reader validates them, so a bundle cannot carry an unsafe name.  This is
	 * deliberately a small writer: the browser shell only needs to hand the player
	 * a portable archive of a few files.  Options: date (a Date, or the fixed
	 * 1980-01-01 stamp when omitted).
	 */
	function createZip(entries, options) {
		const opts = options || {};
		const list = entries || [];
		if (!list.length)
			throw new Error('A ZIP needs at least one file.');
		let when = null;
		if (opts.date instanceof Date && isFinite(opts.date.getTime()))
			when = opts.date;
		const dosTime = when ? ((when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1)) & 0xFFFF : DOS_TIME_1980;
		const dosDate = when ? (((Math.max(1980, when.getFullYear()) - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate()) & 0xFFFF : DOS_DATE_1980;
		const prepared = list.map(function (e) {
			if (!e || typeof e.name !== 'string' || !e.name.length)
				throw new Error('Each ZIP entry needs a name.');
			const nameBytes = encodeName(safeName(e.name));
			const data = entryBytes(e.data);
			return {nameBytes: nameBytes, data: data, crc: crc32(data)};
		});
		let localSize = 0;
		const centralSize = prepared.reduce(function (n, e) { return n + 46 + e.nameBytes.length; }, 0);
		for (const e of prepared)
			localSize += 30 + e.nameBytes.length + e.data.length;
		const eocd = 22;
		const out = new Uint8Array(localSize + centralSize + eocd);
		const dv = new DataView(out.buffer);
		let p = 0;
		const offsets = [];
		for (const e of prepared) {
			offsets.push(p);
			dv.setUint32(p, SIG_LOCAL, true);
			dv.setUint16(p + 4, 20, true);
			dv.setUint16(p + 6, 0x0800, true);	// names are UTF-8
			dv.setUint16(p + 8, 0, true);		// Stored
			dv.setUint16(p + 10, dosTime, true);
			dv.setUint16(p + 12, dosDate, true);
			dv.setUint32(p + 14, e.crc, true);
			dv.setUint32(p + 18, e.data.length, true);
			dv.setUint32(p + 22, e.data.length, true);
			dv.setUint16(p + 26, e.nameBytes.length, true);
			dv.setUint16(p + 28, 0, true);
			out.set(e.nameBytes, p + 30);
			out.set(e.data, p + 30 + e.nameBytes.length);
			p += 30 + e.nameBytes.length + e.data.length;
		}
		const centralOffset = p;
		for (let i = 0; i < prepared.length; i++) {
			const e = prepared[i];
			dv.setUint32(p, SIG_CENTRAL, true);
			dv.setUint16(p + 4, 20, true);		// version made by
			dv.setUint16(p + 6, 20, true);		// version needed
			dv.setUint16(p + 8, 0x0800, true);
			dv.setUint16(p + 10, 0, true);
			dv.setUint16(p + 12, dosTime, true);
			dv.setUint16(p + 14, dosDate, true);
			dv.setUint32(p + 16, e.crc, true);
			dv.setUint32(p + 20, e.data.length, true);
			dv.setUint32(p + 24, e.data.length, true);
			dv.setUint16(p + 28, e.nameBytes.length, true);
			dv.setUint16(p + 30, 0, true);		// extra
			dv.setUint16(p + 32, 0, true);		// comment
			dv.setUint16(p + 34, 0, true);		// disk start
			dv.setUint16(p + 36, 0, true);		// internal attributes
			dv.setUint32(p + 38, 0, true);		// external attributes
			dv.setUint32(p + 42, offsets[i], true);
			out.set(e.nameBytes, p + 46);
			p += 46 + e.nameBytes.length;
		}
		dv.setUint32(p, SIG_EOCD, true);
		dv.setUint16(p + 4, 0, true);
		dv.setUint16(p + 6, 0, true);
		dv.setUint16(p + 8, prepared.length, true);
		dv.setUint16(p + 10, prepared.length, true);
		dv.setUint32(p + 12, centralSize, true);
		dv.setUint32(p + 16, centralOffset, true);
		dv.setUint16(p + 20, 0, true);
		return out;
	}

	const api = {crc32: crc32, listEntries: listEntries, extractFiles: extractFiles, createZip: createZip,
		MAX_EXTRACT_BYTES: MAX_EXTRACT_BYTES};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxZip = api;
}(typeof window !== 'undefined' ? window : globalThis));
