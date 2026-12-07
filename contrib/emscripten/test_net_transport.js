/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * Headless test of the JS side of EmscriptenWebTransport.  Loads
 * net_transport.js with a mocked Emscripten runtime and a mocked WebSocket, so
 * it needs only Node: no browser, no display, no audio, no network.
 *
 *   node contrib/emscripten/test_net_transport.js
 */

'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let source = fs.readFileSync(path.join(__dirname, 'net_transport.js'), 'utf8');
// Emulate the {{{ makeDynCall(sig, ptr) }}} macro: a function table lookup.
source = source.replace(/\{\{\{\s*makeDynCall\('[a-z]+',\s*'([A-Za-z]+)'\)\s*\}\}\}/g, 'dynCall($1)');

class MockWebSocket {
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.sent = [];
		this.closed = false;
		MockWebSocket.instances.push(this);
	}
	send(data) {
		this.sent.push(data);
	}
	close() {
		this.closed = true;
		this.readyState = 3;
	}
	open() {
		this.readyState = 1;
		this.onopen();
	}
}
MockWebSocket.instances = [];

function load(extraModule, globals) {
	const library = {};
	const heap = new Uint8Array(1 << 16);
	const table = new Map();
	let nextPtr = 1024;
	const calls = {messages: [], states: []};
	const context = {
		LibraryManager: {library},
		// A `$name` library entry becomes the global variable `name`.
		mergeInto: (dest, src) => {
			Object.assign(dest, src);
			for (const k of Object.keys(src))
				if (k[0] === '$')
					context[k.slice(1)] = src[k];
		},
		Module: Object.assign({}, extraModule),
		WebSocket: MockWebSocket,
		URL,
		clearTimeout,
		clearInterval,
		// Buffers made by this test belong to the outer realm; make the
		// instanceof check in the library see them as ArrayBuffers.
		ArrayBuffer,
		HEAPU8: heap,
		UTF8ToString: (p) => {
			let s = '';
			while (heap[p])
				s += String.fromCharCode(heap[p++]);
			return s;
		},
		_malloc: (n) => {
			const p = nextPtr;
			nextPtr += n;
			return p;
		},
		_free: () => {},
		dynCall: (ptr) => table.get(ptr),
		console: {error: () => {}},
		...globals,
	};
	vm.runInNewContext(source, context);
	const url = 'wss://play.example.test/game?token=one-use';
	const urlPtr = 100;
	for (let i = 0; i < url.length; ++i)
		heap[urlPtr + i] = url.charCodeAt(i);
	table.set(1, (ptr, len) => calls.messages.push(Array.from(heap.slice(ptr, ptr + len))));
	table.set(2, (s) => calls.states.push(s));
	// DxxNetChannels is a `$` library symbol: it is defined as a plain object.
	return {lib: library, heap, calls, urlPtr, url, channels: library.$DxxNetChannels};
}

function test(name, fn) {
	MockWebSocket.instances.length = 0;
	fn();
	console.log('ok - ' + name);
}

test('open reports connecting, then open, and binary type is arraybuffer', () => {
	const t = load();
	assert.strictEqual(t.lib.dxx_js_ws_open(t.urlPtr, 1, 2), 1);
	const ws = MockWebSocket.instances[0];
	assert.strictEqual(ws.url, t.url + '&dxx_transport=1');
	assert.strictEqual(ws.binaryType, 'arraybuffer');
	assert.deepStrictEqual(t.calls.states, [1]);
	ws.open();
	assert.deepStrictEqual(t.calls.states, [1, 2]);
});

test('incoming binary messages reach C++ as datagrams in order', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	ws.onmessage({data: new Uint8Array([1, 2, 3]).buffer});
	ws.onmessage({data: new Uint8Array([9]).buffer});
	ws.onmessage({data: new ArrayBuffer(0)});
	assert.deepStrictEqual(t.calls.messages, [[1, 2, 3], [9], []]);
});

test('datagrams have a 1024-byte bound in both directions', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	const max = new Uint8Array(1024).map((_, i) => i & 0xff);
	ws.onmessage({data: max.buffer});
	ws.onmessage({data: new ArrayBuffer(1025)});
	assert.strictEqual(t.calls.messages.length, 1);
	assert.strictEqual(t.calls.messages[0].length, 1024);
	assert.strictEqual(t.calls.messages[0][255], 255);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1024), 1);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1025), 0);
});

test('text messages are not datagrams', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	ws.onmessage({data: 'hello'});
	assert.deepStrictEqual(t.calls.messages, []);
});

test('send copies the bytes out of the wasm heap', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	t.heap.set([7, 8, 9], 5000);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 3), 1);
	t.heap.set([0, 0, 0], 5000);	// the heap is reused by C++ immediately
	assert.deepStrictEqual(Array.from(ws.sent[0]), [7, 8, 9]);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 0), 0);
});

test('datagrams sent while connecting are held, bounded, and flushed on open', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	let accepted = 0;
	for (let i = 0; i < 100; ++i) {
		t.heap[5000] = i;
		accepted += t.lib.dxx_js_ws_send(5000, 1);
	}
	assert.strictEqual(accepted, 64);
	assert.strictEqual(ws.sent.length, 0);
	ws.open();
	assert.strictEqual(ws.sent.length, 64);
	assert.strictEqual(ws.sent[0][0], 0);
	assert.strictEqual(ws.sent[63][0], 63);
});

test('send fails once the socket is closing or closed', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	ws.readyState = 2;
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 0);
	ws.readyState = 3;
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 0);
	assert.strictEqual(load().lib.dxx_js_ws_send(5000, 1), 0);	// never opened
});

test('error and close are reported', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.onerror();
	ws.onclose();
	assert.deepStrictEqual(t.calls.states, [1, 4, 3]);
});

test('close shuts the socket and silences late events', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	t.lib.dxx_js_ws_close();
	assert.ok(ws.closed);
	assert.strictEqual(ws.onmessage, null);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 0);
	t.lib.dxx_js_ws_close();	// closing twice is harmless
});

test('opening again replaces the previous connection', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	assert.strictEqual(MockWebSocket.instances.length, 2);
	assert.ok(MockWebSocket.instances[0].closed);
	assert.ok(!MockWebSocket.instances[1].closed);
});

test('open fails cleanly when the WebSocket constructor throws', () => {
	const t = load();
	t.channels.websocket.open = () => { throw new Error('SecurityError'); };
	assert.strictEqual(t.lib.dxx_js_ws_open(t.urlPtr, 1, 2), 0);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 0);
});

test('WSS RTT sampling recovers from an unanswered ping', () => {
	const hud = [];
	let now = 0, measure;
	const t = load({dxxOnTransport: (info) => hud.push(info)}, {
		performance: {now: () => now},
		setInterval: (fn) => { measure = fn; return 1; },
	});
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	ws.onmessage({data: '{"type":"transport-ready"}'});
	now = 2000;
	measure();
	assert.strictEqual(ws.sent.length, 1);
	now = 6000;
	measure();
	assert.deepStrictEqual(ws.sent.map(JSON.parse), [{type: 'ping'}, {type: 'ping'}]);
	now = 6020;
	ws.onmessage({data: '{"type":"pong"}'});
	assert.strictEqual(hud.at(-1).rtt, 20);
	t.lib.dxx_js_ws_close();
});

async function exerciseUpgrade(failure) {
	const hud = [], sent = [];
	let now = 0, timeout, measure, current;
	const dc = {
		readyState: 'connecting', bufferedAmount: 0,
		send: (pkt) => sent.push(Array.from(pkt)),
	};
	class Peer {
		constructor() { current = this; }
		createDataChannel(label, options) {
			assert.strictEqual(label, 'dxx-unreliable');
			assert.deepStrictEqual({...options}, {negotiated: true, id: 0, ordered: false, maxRetransmits: 0});
			return dc;
		}
		async createOffer() { return {type: 'offer', sdp: 'local'}; }
		async setLocalDescription() {
			this.onicecandidate({candidate: {toJSON: () => ({candidate: 'local ICE'})}});
		}
		async setRemoteDescription(answer) { this.answer = answer; }
		async getStats() {
			return new Map([
				['transport', {type: 'transport', selectedCandidatePairId: 'pair'}],
				['pair', {currentRoundTripTime: now / 1000}],
			]);
		}
		close() { this.closed = true; dc.onclose(); }
	}
	const t = load({dxxOnTransport: (info) => hud.push(info && {...info})}, {
		RTCPeerConnection: Peer,
		performance: {now: () => now},
		setTimeout: (fn, ms) => { assert.strictEqual(ms, 3000); timeout = fn; return 1; },
		clearTimeout: () => { timeout = null; },
		setInterval: (fn) => { measure = fn; return 2; },
		clearInterval: () => { measure = null; },
	});
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances.at(-1);
	const signal = (type, fields) => ws.onmessage({data: JSON.stringify({type, ...fields})});
	const send = (id) => {
		t.heap[5000] = id;
		assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 1);
	};
	ws.open();
	assert.deepStrictEqual(hud.at(-1), {transport: 'WSS', rtt: null, jitter: null});
	send(16);
	assert.deepStrictEqual(Array.from(ws.sent.pop()), [16]);
	signal('webrtc-ready');
	await new Promise(setImmediate);
	assert.deepStrictEqual(ws.sent.splice(0).map(JSON.parse), [
		{type: 'ping'},
		{type: 'webrtc-offer', sdp: 'local'},
		{type: 'webrtc-candidate', candidate: {candidate: 'local ICE'}},
	]);
	now = 50;
	signal('pong');
	assert.deepStrictEqual(hud.at(-1), {transport: 'WSS', rtt: 50, jitter: null});
	signal('webrtc-answer', {sdp: 'remote'});
	assert.strictEqual(current.answer.sdp, 'remote');
	if (failure === 'timeout') {
		timeout();
	} else {
		dc.readyState = 'open';
		dc.onopen();
		assert.strictEqual(JSON.parse(ws.sent.pop()).type, 'webrtc-active');
		send(16);
		assert.deepStrictEqual(Array.from(ws.sent.pop()), [16], 'waits for activation acknowledgment');
		signal('webrtc-active');
		assert.strictEqual(timeout, null);
		await new Promise(setImmediate);
		assert.deepStrictEqual(hud.at(-1), {transport: 'WebRTC', rtt: 50, jitter: null});
		now = 64;
		await measure();
		assert.deepStrictEqual(hud.at(-1), {transport: 'WebRTC', rtt: 64, jitter: 14});
		send(16);
		send(17);
		send(18);
		assert.deepStrictEqual(sent, [[16], [17]]);
		assert.deepStrictEqual(Array.from(ws.sent.pop()), [18], 'reliable datagrams stay on WSS');
		dc.onmessage({data: new Uint8Array([16, 22]).buffer});
		dc.onmessage({data: new Uint8Array([18, 22]).buffer});
		const oversize = new Uint8Array(1025);
		oversize[0] = 16;
		dc.onmessage({data: oversize.buffer});
		assert.deepStrictEqual(t.calls.messages, [[16, 22]]);
		if (failure === 'ICE failed') {
			current.iceConnectionState = 'failed';
			current.oniceconnectionstatechange();
		} else {
			dc.onclose();
		}
	}
	assert.ok(current.closed);
	assert.strictEqual(JSON.parse(ws.sent.pop()).type, 'webrtc-stop');
	assert.deepStrictEqual(hud.at(-1), {transport: 'WSS', rtt: null, jitter: null});
	send(16);
	assert.deepStrictEqual(Array.from(ws.sent.pop()), [16]);
	assert.deepStrictEqual(t.calls.states, [1, 2], 'fallback leaves WASM connected');
	t.lib.dxx_js_ws_close();
	assert.strictEqual(hud.at(-1), null);
	assert.strictEqual(measure, null);
	console.log('ok - WebRTC signaling and WSS fallback on ' + failure);
}

(async () => {
	for (const failure of ['timeout', 'ICE failed', 'channel close'])
		await exerciseUpgrade(failure);
	console.log('all net_transport.js tests passed');
})().catch((err) => {
	console.error(err);
	process.exitCode = 1;
});
