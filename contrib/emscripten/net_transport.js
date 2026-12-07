/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * Linked into d1x-rebirth.js and d2x-rebirth.js with --js-library.
 *
 * WSS carries reliable datagrams, signaling and fallback traffic. Once both
 * peers activate the unordered WebRTC channel it carries v17 pdata and
 * mdata_pnorm. Both paths feed the same C++ receive ring.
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
				const endpoint = new URL(url);
				endpoint.searchParams.set('dxx_transport', '1');
				const ws = new WebSocket(endpoint.href);
				ws.binaryType = 'arraybuffer';
				const queue = [];
				const maxQueued = 64;
				// The wire values of upid::pdata and upid::mdata_pnorm in v17.
				const unreliable = (bytes) => bytes[0] === 16 || bytes[0] === 17;
				let peer = null, dc = null, attempted = false, active = false;
				let upgradeTimer = null, statsTimer = null, pingSent = null, sampling = false;
				let rtt = null, jitter = null;

				function report(transport) {
					if (Module.dxxOnTransport)
						Module.dxxOnTransport(transport && {transport, rtt, jitter});
				}

				function sample(ms) {
					if (!Number.isFinite(ms) || ms < 0)
						return;
					if (rtt !== null) {
						const delta = Math.abs(ms - rtt);
						jitter = jitter === null ? delta : jitter + (delta - jitter) / 16;
					}
					rtt = ms;
					report(active ? 'WebRTC' : 'WSS');
				}

				function signal(type, fields) {
					if (ws.readyState === 1)
						ws.send(JSON.stringify(Object.assign({type}, fields)));
				}

				async function measure() {
					if (ws.readyState !== 1)
						return;
					if (!active) {
						const now = performance.now();
						if (pingSent === null || now - pingSent >= 6000) {
							pingSent = now;
							signal('ping');
						}
						return;
					}
					if (sampling)
						return;
					sampling = true;
					const current = peer;
					try {
						const stats = await current.getStats();
						if (peer !== current || !active)
							return;
						let pair;
						for (const entry of stats.values()) {
							if (entry.type === 'transport' && entry.selectedCandidatePairId) {
								pair = stats.get(entry.selectedCandidatePairId);
								break;
							}
							if (entry.type === 'candidate-pair' && entry.nominated && entry.state === 'succeeded')
								pair = entry;
						}
						if (pair)
							sample(pair.currentRoundTripTime * 1000);
					} catch (e) {
						// Some implementations do not expose ICE RTT stats.
					} finally {
						sampling = false;
					}
				}

				function fallback(notify, showWSS) {
					clearTimeout(upgradeTimer);
					const old = peer;
					peer = dc = null;
					active = false;
					if (old) {
						old.onicecandidate = old.oniceconnectionstatechange = old.onconnectionstatechange = null;
						old.close();
						if (notify)
							signal('webrtc-stop');
					}
					pingSent = rtt = jitter = null;
					if (showWSS)
						report('WSS');
				}

				async function upgrade() {
					if (attempted || typeof RTCPeerConnection !== 'function')
						return;
					attempted = true;
					let current;
					try {
						current = new RTCPeerConnection();
						peer = current;
						const channel = current.createDataChannel('dxx-unreliable', {
							negotiated: true, id: 0, ordered: false, maxRetransmits: 0,
						});
						dc = channel;
						channel.binaryType = 'arraybuffer';
						const fail = () => { if (peer === current) fallback(true, true); };
						channel.onclose = channel.onerror = fail;
						channel.onopen = () => { if (peer === current) signal('webrtc-active'); };
						channel.onmessage = (event) => {
							if (peer === current && event.data instanceof ArrayBuffer) {
								const bytes = new Uint8Array(event.data);
								if (bytes.length <= 1024 && unreliable(bytes))
									handlers.message(bytes);
							}
						};
						const checkState = () => {
							for (const state of [current.iceConnectionState, current.connectionState]) {
								if (state === 'failed' || state === 'disconnected' || state === 'closed')
									fail();
							}
						};
						current.oniceconnectionstatechange = current.onconnectionstatechange = checkState;
						const candidates = [];
						let offerSent = false;
						current.onicecandidate = (event) => {
							if (peer !== current || !event.candidate)
								return;
							const candidate = event.candidate.toJSON();
							if (offerSent)
								signal('webrtc-candidate', {candidate});
							else
								candidates.push(candidate);
						};
						upgradeTimer = setTimeout(fail, 3000);
						const offer = await current.createOffer();
						if (peer !== current)
							return;
						await current.setLocalDescription(offer);
						if (peer !== current)
							return;
						signal('webrtc-offer', {sdp: offer.sdp});
						offerSent = true;
						for (const candidate of candidates)
							signal('webrtc-candidate', {candidate});
					} catch (e) {
						if (peer === current)
							fallback(true, true);
					}
				}

				function onSignal(text) {
					let msg;
					try { msg = JSON.parse(text); } catch (e) { return; }
					if (!msg || typeof msg.type !== 'string')
						return;
					switch (msg.type) {
						case 'transport-ready':
						case 'webrtc-ready':
							if (statsTimer === null) {
								measure();
								statsTimer = setInterval(measure, 2000);
							}
							if (msg.type === 'webrtc-ready')
								upgrade();
							break;
						case 'webrtc-answer': {
							const current = peer;
							if (current) {
								current.setRemoteDescription({type: 'answer', sdp: msg.sdp}).catch(() => {
									if (peer === current)
										fallback(true, true);
								});
							}
							break;
						}
						case 'webrtc-active':
							if (dc && dc.readyState === 'open' && !active) {
								clearTimeout(upgradeTimer);
								active = true;
								rtt = jitter = null;
								report('WebRTC');
								measure();
							}
							break;
						case 'webrtc-stop':
							if (peer)
								fallback(false, true);
							break;
						case 'pong':
							if (pingSent !== null && !active)
								sample(performance.now() - pingSent);
							pingSent = null;
							break;
					}
				}

				function stop() {
					clearInterval(statsTimer);
					fallback(false, false);
					report(null);
				}

				ws.onopen = function () {
					handlers.state(2);
					report('WSS');
					for (const m of queue.splice(0))
						ws.send(m);
				};
				ws.onmessage = function (event) {
					if (event.data instanceof ArrayBuffer) {
						if (event.data.byteLength <= 1024)
							handlers.message(new Uint8Array(event.data));
					} else if (typeof event.data === 'string') {
						onSignal(event.data);
					}
				};
				ws.onerror = function () {
					stop();
					handlers.state(4);
				};
				ws.onclose = function () {
					stop();
					handlers.state(3);
				};
				handlers.state(1);
				return {
					send: function (bytes) {
						if (ws.readyState === 1) {
							if (active && unreliable(bytes)) {
								if (dc.readyState === 'open') {
									try {
										if (dc.bufferedAmount <= 64 * 1024)
											dc.send(bytes);
										return true;
									} catch (e) {}
								}
								fallback(true, true);
							}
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
						stop();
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
		try {
			DxxNetChannels.active = DxxNetChannels.websocket.open(url, handlers);
			return 1;
		} catch (e) {
			console.error('net_transport: WebSocket open failed:', e);
		}
		return 0;
	},

	dxx_js_ws_send__deps: ['$DxxNetChannels'],
	dxx_js_ws_send: function (dataPtr, length) {
		const channel = DxxNetChannels.active;
		if (!channel || length <= 0 || length > 1024)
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
