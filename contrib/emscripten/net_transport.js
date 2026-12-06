/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * Linked into d1x-rebirth.js and d2x-rebirth.js with --js-library.
 *
 * JS side of EmscriptenWebTransport (similar/main/net_transport_web.cpp).  The
 * browser has no UDP, so each v17 datagram travels as one binary WebSocket
 * message to dxx-gateway.  Messages are handed to C++ through the function
 * pointers given to dxx_js_ws_open, which copy them into a lock-free ring that
 * net_udp_listen polls.
 *
 * Channels are looked up by name in DxxNetChannels.  Only 'websocket' exists
 * now.  A 'webrtc' channel (RTCDataChannel with ordered: false and
 * maxRetransmits: 0) registers itself under that name and is tried first when
 * Module.dxxNetPreferWebRTC is set, falling back to 'websocket' if it fails to
 * open.
 *
 * State values reported to C++: 1 connecting, 2 open, 3 closed, 4 failed.
 */

mergeInto(LibraryManager.library, {
	$DxxNetChannels: {
		active: null,
		// Buffer in the wasm heap used to hand one incoming message to C++.
		scratch: 0,
		scratchSize: 0,

		websocket: {
			open: function (url, handlers) {
				const ws = new WebSocket(url);
				ws.binaryType = 'arraybuffer';
				// Datagrams sent before the socket opens are held briefly
				// rather than lost; the protocol retransmits anything that
				// matters, so a small bound is enough.
				const queue = [];
				const maxQueued = 64;
				ws.onopen = function () {
					handlers.state(2);
					for (const m of queue.splice(0))
						ws.send(m);
				};
				ws.onmessage = function (event) {
					if (event.data instanceof ArrayBuffer)
						handlers.message(new Uint8Array(event.data));
				};
				ws.onerror = function () {
					handlers.state(4);
				};
				ws.onclose = function () {
					handlers.state(3);
				};
				handlers.state(1);
				return {
					send: function (bytes) {
						if (ws.readyState === 1) {
							ws.send(bytes);
							return true;
						}
						if (ws.readyState === 0 && queue.length < maxQueued) {
							queue.push(bytes);
							return true;
						}
						return false;
					},
					close: function () {
						ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
						try {
							ws.close();
						} catch (e) {
						}
					},
				};
			},
		},
	},

	dxx_js_ws_open__deps: ['$DxxNetChannels', 'malloc', 'free'],
	dxx_js_ws_open: function (urlPtr, onMessagePtr, onStatePtr) {
		const url = UTF8ToString(urlPtr);
		const onMessage = {{{ makeDynCall('vpi', 'onMessagePtr') }}};
		const onState = {{{ makeDynCall('vi', 'onStatePtr') }}};
		if (DxxNetChannels.active) {
			DxxNetChannels.active.close();
			DxxNetChannels.active = null;
		}
		const handlers = {
			state: function (s) {
				onState(s);
			},
			message: function (bytes) {
				const c = DxxNetChannels;
				if (bytes.length > c.scratchSize) {
					if (c.scratch)
						_free(c.scratch);
					c.scratchSize = Math.max(bytes.length, 2048);
					c.scratch = _malloc(c.scratchSize);
				}
				HEAPU8.set(bytes, c.scratch);
				onMessage(c.scratch, bytes.length);
			},
		};
		const names = [];
		if (Module.dxxNetPreferWebRTC && DxxNetChannels.webrtc)
			names.push('webrtc');
		names.push('websocket');
		for (const name of names) {
			try {
				const channel = DxxNetChannels[name].open(url, handlers);
				if (channel) {
					DxxNetChannels.active = channel;
					return 1;
				}
			} catch (e) {
				console.error('net_transport: ' + name + ' open failed:', e);
			}
		}
		return 0;
	},

	dxx_js_ws_send__deps: ['$DxxNetChannels'],
	dxx_js_ws_send: function (dataPtr, length) {
		const channel = DxxNetChannels.active;
		if (!channel || length <= 0)
			return 0;
		// Copy: the view into the wasm heap is not stable across a send.
		return channel.send(HEAPU8.slice(dataPtr, dataPtr + length)) ? 1 : 0;
	},

	dxx_js_ws_close__deps: ['$DxxNetChannels'],
	dxx_js_ws_close: function () {
		if (DxxNetChannels.active) {
			DxxNetChannels.active.close();
			DxxNetChannels.active = null;
		}
	},
});
