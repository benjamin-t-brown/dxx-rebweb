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

function load(extraModule) {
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
	};
	vm.runInNewContext(source, context);
	const url = 'wss://play.example.test/game';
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
	assert.strictEqual(ws.url, t.url);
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

test('large datagrams grow the scratch buffer', () => {
	const t = load();
	t.lib.dxx_js_ws_open(t.urlPtr, 1, 2);
	const ws = MockWebSocket.instances[0];
	ws.open();
	const big = new Uint8Array(3000).map((_, i) => i & 0xff);
	ws.onmessage({data: big.buffer});
	assert.strictEqual(t.calls.messages[0].length, 3000);
	assert.strictEqual(t.calls.messages[0][255], 255);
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

test('a webrtc channel is preferred when enabled and falls back to websocket', () => {
	const t = load({dxxNetPreferWebRTC: true});
	t.channels.webrtc = {open: () => { throw new Error('no ice'); }};
	assert.strictEqual(t.lib.dxx_js_ws_open(t.urlPtr, 1, 2), 1);
	assert.strictEqual(MockWebSocket.instances.length, 1);
	const t2 = load({dxxNetPreferWebRTC: true});
	let used = false;
	t2.channels.webrtc = {open: () => { used = true; return {send: () => true, close: () => {}}; }};
	assert.strictEqual(t2.lib.dxx_js_ws_open(t2.urlPtr, 1, 2), 1);
	assert.ok(used);
	assert.strictEqual(MockWebSocket.instances.length, 1);	// still the first test's socket
});

test('open fails cleanly when the WebSocket constructor throws', () => {
	const t = load();
	t.channels.websocket.open = () => { throw new Error('SecurityError'); };
	assert.strictEqual(t.lib.dxx_js_ws_open(t.urlPtr, 1, 2), 0);
	assert.strictEqual(t.lib.dxx_js_ws_send(5000, 1), 0);
});

console.log('all net_transport.js tests passed');
