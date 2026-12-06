#!/usr/bin/env node
/* Mocked-DOM regression checks for contrib/emscripten/pre.js. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

class Target {
	constructor() { this.listeners = new Map(); }
	addEventListener(type, fn, capture = false) {
		const list = this.listeners.get(type) || [];
		list.push({ fn, capture });
		this.listeners.set(type, list);
	}
	dispatchEvent(event) {
		event.target ||= this;
		event.defaultPrevented = false;
		event.preventDefault = () => { if (event.cancelable) event.defaultPrevented = true; };
		event.stopImmediatePropagation = () => { event.immediateStopped = true; };
		event.stopPropagation = () => { event.propagationStopped = true; };
		for (const { fn } of this.listeners.get(event.type) || []) {
			fn(event);
			if (event.immediateStopped) break;
		}
		return !event.defaultPrevented;
	}
}

const canvas = {
	tagName: 'CANVAS', style: { setProperty(name, value) { this[name] = value; } },
	contains: el => el === canvas, dispatchEvent(event) {
		event.target = this;
		this.lastEvent = event;
		this.dispatchCount = (this.dispatchCount || 0) + 1;
		inputProxy?.dispatchEvent(event);
	},
};
const document = new Target();
Object.assign(document, {
	pointerLockElement: null,
	fullscreenElement: null,
	activeElement: canvas,
	body: {},
	documentElement: {},
	visibilityState: 'visible',
	getElementById: id => id === 'canvas' ? canvas : null,
});
const window = new Target();
window.innerWidth = 800;
window.innerHeight = 600;
window.dxxAllowUnload = false;
const lockCalls = [];
let unlockCalls = 0;
let nextLockResult;
const navigator = { keyboard: {
	lock(codes) {
		lockCalls.push(codes);
		const result = nextLockResult || Promise.resolve();
		nextLockResult = undefined;
		return result;
	},
	unlock() { unlockCalls++; },
} };
let now = 1000;
let nextTimer = 0;
const timers = new Map();
function advanceTime(ms) {
	now += ms;
	for (const [id, { due, callback }] of timers) {
		if (due <= now) {
			timers.delete(id);
			callback();
		}
	}
}
const Module = { canvas, dxxGameplayActive: true };
const context = {
	Module, window, document, navigator,
	Element: function Element() {},
	KeyboardEvent: class KeyboardEvent {
		constructor(type, init) { Object.assign(this, { type }, init); }
	},
	performance: { now: () => now },
	setTimeout(callback, delay) {
		timers.set(++nextTimer, { due: now + delay, callback });
		return nextTimer;
	},
	clearTimeout(id) { timers.delete(id); },
	console, fetch: async () => ({ ok: true }),
	FS: {}, addRunDependency() {}, removeRunDependency() {},
	IDBFS: undefined, indexedDB: undefined,
};
vm.runInNewContext(fs.readFileSync('contrib/emscripten/pre.js', 'utf8'), context);

const inputProxy = new Target();
inputProxy.listeners = window.listeners;

function key(target, type, key, code = key, mods = {}) {
	const event = { type, key, code, target, cancelable: true, ...mods };
	inputProxy.dispatchEvent(event);
	return event;
}

for (const [k, code, mods] of [
	['Tab', 'Tab', {}], [' ', 'Space', {}], ['ArrowLeft', 'ArrowLeft', {}],
	['Home', 'Home', {}], ['Backspace', 'Backspace', {}], ['F1', 'F1', {}],
	['F11', 'F11', {}], ['w', 'KeyW', { ctrlKey: true }],
	['x', 'KeyX', { altKey: true }], ['x', 'KeyX', { metaKey: true }],
]) {
	assert.equal(key(canvas, 'keydown', k, code, mods).defaultPrevented, true, `${k} is prevented`);
	key(canvas, 'keyup', k, code, mods);
}
const f12 = key(canvas, 'keydown', 'F12', 'F12');
assert.equal(f12.defaultPrevented, false, 'F12 default remains available');
assert.equal(f12.immediateStopped, true, 'F12 does not reach SDL listeners');

const input = { tagName: 'INPUT', type: 'text' };
const button = { tagName: 'BUTTON', type: 'button' };
for (const [k, code, mods] of [['Enter', 'Enter', {}], ['w', 'KeyW', { ctrlKey: true }]]) {
	const exempt = { type: 'keydown', key: k, code, target: input, cancelable: true, ...mods };
	inputProxy.dispatchEvent(exempt);
	assert.equal(exempt.defaultPrevented, false, `text input ${k} retains browser and DOM events`);
	assert.equal(exempt.immediateStopped, undefined, `text input ${k} keeps its DOM event propagation`);
}
const textarea = { tagName: 'TEXTAREA' };
const textareaEvent = { type: 'keydown', key: 'Enter', code: 'Enter', target: textarea, cancelable: true };
inputProxy.dispatchEvent(textareaEvent);
assert.equal(textareaEvent.defaultPrevented, false, 'textarea Enter remains a DOM event');
document.activeElement = canvas;
const heldW = { type: 'keydown', key: 'w', code: 'KeyW', target: canvas, cancelable: true };
inputProxy.dispatchEvent(heldW);
document.activeElement = input;
const inputShortcut = { type: 'keydown', key: ' ', code: 'Space', target: input, cancelable: true };
inputProxy.dispatchEvent(inputShortcut);
assert.equal(inputShortcut.defaultPrevented, false, 'page controls do not inherit gameplay shortcut suppression');
const wRelease = { type: 'keyup', key: 'w', code: 'KeyW', target: input, cancelable: true };
const forwardedBeforeW = canvas.dispatchCount || 0;
inputProxy.dispatchEvent(wRelease);
assert.equal(canvas.lastEvent?.key, 'w', 'non-modifier key release is forwarded after focus moves to text input');
assert.equal(canvas.dispatchCount - forwardedBeforeW, 1, 'non-modifier key release is forwarded exactly once');
assert.equal(wRelease.defaultPrevented, false, 'original text-input key release remains available to DOM listeners');
document.activeElement = canvas;
const heldAltInput = { type: 'keydown', key: 'Alt', code: 'AltLeft', target: canvas, cancelable: true };
inputProxy.dispatchEvent(heldAltInput);
document.activeElement = input;
const altRelease = { type: 'keyup', key: 'Alt', code: 'AltLeft', target: input, cancelable: true };
inputProxy.dispatchEvent(altRelease);
assert.equal(canvas.lastEvent?.key, 'Alt', 'modifier release is forwarded to SDL canvas after focus moves');
document.activeElement = canvas;

document.activeElement = button;
const heldAltButton = { type: 'keydown', key: 'Alt', code: 'AltLeft', target: canvas, cancelable: true };
document.activeElement = canvas;
inputProxy.dispatchEvent(heldAltButton);
document.activeElement = button;
const buttonShortcut = { type: 'keydown', key: ' ', code: 'Space', target: button, cancelable: true };
inputProxy.dispatchEvent(buttonShortcut);
assert.equal(buttonShortcut.defaultPrevented, false, 'buttons do not inherit gameplay shortcut suppression');
const buttonAltRelease = { type: 'keyup', key: 'Alt', code: 'AltLeft', target: button, cancelable: true };
const forwardedBefore = canvas.dispatchCount || 0;
inputProxy.dispatchEvent(buttonAltRelease);
assert.equal(canvas.lastEvent?.key, 'Alt', 'modifier release on a button is forwarded to SDL canvas');
assert.equal(canvas.dispatchCount - forwardedBefore, 1, 'off-canvas modifier release is forwarded exactly once');
assert.equal(buttonAltRelease.defaultPrevented, false, 'original page modifier release remains available to DOM listeners');
document.activeElement = canvas;

assert.ok(Module.dxxKeyboardLockCodes.includes('Escape'));
assert.ok(Module.dxxKeyboardLockCodes.includes('ControlLeft'));
assert.ok(Module.dxxKeyboardLockCodes.includes('ControlRight'));
assert.ok(Module.dxxKeyboardLockCodes.includes('AltLeft'));
assert.ok(Module.dxxKeyboardLockCodes.includes('AltRight'));
assert.ok(Module.dxxKeyboardLockCodes.includes('KeyW'));
assert.ok(Module.dxxKeyboardLockCodes.includes('F11'));
assert.ok(!Module.dxxKeyboardLockCodes.includes('F12'));
document.fullscreenElement = canvas;
document.dispatchEvent({ type: 'fullscreenchange' });
assert.equal(lockCalls.length, 1, 'fullscreen requests keyboard lock');
assert.ok(lockCalls[0].includes('Escape') && lockCalls[0].includes('ControlLeft') && lockCalls[0].includes('KeyW'));
document.fullscreenElement = null;
document.dispatchEvent({ type: 'fullscreenchange' });
assert.equal(unlockCalls, 1, 'leaving fullscreen unlocks keyboard');

function setFullscreen(target) {
	document.fullscreenElement = target;
	document.dispatchEvent({ type: 'fullscreenchange' });
}
let rejectPreviousLock;
nextLockResult = new Promise((resolve, reject) => { rejectPreviousLock = reject; });
setFullscreen(canvas);
setFullscreen(null);
assert.equal(unlockCalls, 2, 'leaving fullscreen releases a pending keyboard lock');
setFullscreen(canvas);
rejectPreviousLock(new Error('previous fullscreen lock rejected'));
await Promise.resolve();
document.dispatchEvent({ type: 'click' });
assert.equal(lockCalls.length, 3, 'stale rejection cannot trigger a retry in the new fullscreen session');
setFullscreen(null);
assert.equal(unlockCalls, 3, 'stale rejection cannot prevent unlocking the new session');

nextLockResult = Promise.reject(new Error('current fullscreen lock rejected'));
setFullscreen(canvas);
await Promise.resolve();
document.dispatchEvent({ type: 'click' });
assert.equal(lockCalls.length, 5, 'a click retries a rejected request in the current fullscreen session');
setFullscreen(null);
assert.equal(unlockCalls, 4);

const pointerChanges = [];
let fallbackEscapes = 0;
Module._dxx_web_pointer_lock_changed = locked => pointerChanges.push(locked);
Module._dxx_web_pointer_lock_fallback_escape = () => fallbackEscapes++;
function setPointerLock(target) {
	document.pointerLockElement = target;
	document.dispatchEvent({ type: 'pointerlockchange' });
}

function move(target) {
	const event = { type: 'mousemove', target };
	document.dispatchEvent(event);
	return !event.propagationStopped;
}
assert.equal(move(canvas), true, 'unlocked menus receive mouse motion');
Module.dxxSetPointerLockWanted(true);
assert.equal(move(canvas), false, 'unlocked gameplay motion never reaches the SDL canvas');
assert.equal(move(document.body), true, 'the embedding page keeps its mouse motion');
setPointerLock(canvas);
assert.equal(move(canvas), true, 'locked gameplay receives mouse motion');
setPointerLock(null);
Module.dxxSetPointerLockWanted(false);
pointerChanges.length = 0;

// A real Escape before unlock suppresses the fallback.
Module.dxxSetPointerLockWanted(true);
setPointerLock(canvas);
key(canvas, 'keydown', 'Escape');
advanceTime(100);
setPointerLock(null);
assert.deepEqual(pointerChanges, [1, 0], 'SDL observes the unlock immediately');
assert.equal(canvas.style.cursor, 'default', 'cursor remains visible when pointer lock is absent');
advanceTime(250);
assert.equal(fallbackEscapes, 0, 'canvas Escape before unlock suppresses the fallback');

// The browser may notify the unlock before SDL sees the same keydown.
setPointerLock(canvas);
setPointerLock(null);
advanceTime(100);
assert.equal(fallbackEscapes, 0, 'unlock allows time for canvas Escape to arrive');
key(canvas, 'keydown', 'Escape');
advanceTime(250);
assert.equal(fallbackEscapes, 0, 'canvas Escape after unlock suppresses the fallback');

// Escape directed at BODY or a page control does not count as SDL receiving Escape.
setPointerLock(canvas);
const heldAltBody = { type: 'keydown', key: 'Alt', code: 'AltLeft', target: canvas, cancelable: true };
inputProxy.dispatchEvent(heldAltBody);
document.activeElement = document.body;
const bodyAltRelease = { type: 'keyup', key: 'Alt', code: 'AltLeft', target: document.body, cancelable: true };
const forwardedBeforeBody = canvas.dispatchCount;
inputProxy.dispatchEvent(bodyAltRelease);
assert.equal(canvas.dispatchCount - forwardedBeforeBody, 1, 'BODY release during pointer lock reaches SDL exactly once');
assert.equal(bodyAltRelease.defaultPrevented, false, 'BODY keeps its original keyup');
key(document.body, 'keyup', 'Alt', 'AltLeft');
assert.equal(canvas.dispatchCount - forwardedBeforeBody, 1, 'a second BODY release has no held key to forward');
const bodyShortcut = { type: 'keydown', key: 'w', code: 'KeyW', ctrlKey: true, target: document.body, cancelable: true };
inputProxy.dispatchEvent(bodyShortcut);
assert.equal(bodyShortcut.defaultPrevented, false, 'pointer lock alone does not give the canvas keyboard ownership');
key(document.body, 'keyup', 'w', 'KeyW');
assert.equal(canvas.dispatchCount - forwardedBeforeBody, 1, 'keys pressed only on BODY are not forwarded to SDL');
setPointerLock(null);
key(document.body, 'keydown', 'Escape');
advanceTime(250);
assert.equal(fallbackEscapes, 1, 'off-canvas Escape does not suppress the fallback');
document.activeElement = canvas;

// A deliberate release (Automap transition) remains marked programmatic.
setPointerLock(canvas);
document.exitPointerLock = () => { document.pointerLockElement = null; };
Module.dxxSetPointerLockWanted(false);
assert.equal(document.pointerLockElement, null, 'capture release requests browser unlock');
Module.dxxSetPointerLockWanted(true);
setPointerLock(null);
advanceTime(250);
assert.equal(fallbackEscapes, 1, 'programmatic unlock cannot synthesize Escape even when capture is wanted again');
assert.equal(canvas.style.cursor, 'default', 'Automap unlock restores visible cursor');

setPointerLock(canvas);
setPointerLock(null);
setPointerLock(null);
advanceTime(250);
assert.equal(fallbackEscapes, 2, 'unexpected unlock with no keydown requests exactly one fallback');

setPointerLock(canvas);
setPointerLock(null);
setPointerLock(canvas);
advanceTime(250);
assert.equal(fallbackEscapes, 2, 'reacquiring capture cancels an outstanding fallback');

setPointerLock(null);
Module.dxxSetPointerLockWanted(false);
Module.dxxSetPointerLockWanted(true);
advanceTime(250);
assert.equal(fallbackEscapes, 2, 'a game focus transition cancels an outstanding fallback');

const unload = { type: 'beforeunload', cancelable: true };
window.dispatchEvent(unload);
assert.equal(unload.defaultPrevented, true, 'active gameplay guards windowed unload');
Module.dxxAllowUnload = true;
const allowedUnload = { type: 'beforeunload', cancelable: true };
window.dispatchEvent(allowedUnload);
assert.equal(allowedUnload.defaultPrevented, false, 'explicit reset/quit bypasses unload guard');

console.log('PASS mocked-DOM pre.js keyboard, lock, Escape, and unload checks');
