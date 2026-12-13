const assert = require('node:assert/strict');
const {stick, isTap, weaponAt, create} = require('./play/touch_controls');

assert.deepEqual(stick(0, 0, 50), {x: 0, y: 0, horizontal: 0, vertical: 0});
assert.equal(stick(6, 0, 50).horizontal, 0);
assert.ok(stick(6.01, 0, 50).horizontal > 0);
assert.ok(stick(25, 0, 50).horizontal < (0.5 - 0.12) / 0.88);
const diagonal = stick(100, -100, 50);
assert.ok(Math.abs(Math.hypot(diagonal.x, diagonal.y) - 50) < 1e-10);
assert.ok(Math.abs(Math.hypot(diagonal.horizontal, diagonal.vertical) - 1) < 1e-10);
assert.equal(stick(0, -100, 50).vertical, 1);

const rects = {primary: {x: 50, y: 50, w: 10, h: 10}, secondary: {x: 70, y: 50, w: 10, h: 10}};
assert.equal(weaponAt(rects, 50, 50), 0);
assert.equal(weaponAt(rects, 60, 50), null);
assert.equal(weaponAt(rects, 70, 59), 1);
assert.equal(weaponAt(rects, 70, 60), null);
assert.equal(weaponAt(null, 70, 59), null);
const down = {x: 1, y: 1, time: 5};
assert.equal(isTap(down, {clientX: 10, clientY: 1, timeStamp: 304}), true);
assert.equal(isTap(down, {clientX: 11, clientY: 1, timeStamp: 304}), false);
assert.equal(isTap(down, {clientX: 10, clientY: 1, timeStamp: 305}), false);
assert.equal(isTap({...down, dragged: true}, {clientX: 1, clientY: 1, timeStamp: 6}), false);

function target() {
	const listeners = {};
	const classes = new Set();
	return {
		hidden: true,
		classList: {add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name)},
		style: {setProperty() {}, removeProperty() {}},
		addEventListener(type, fn) { listeners[type] = fn; },
		dispatch(type, event) { listeners[type](event); },
	};
}

const win = target(), doc = target(), root = target();
const captured = new Set();
root.setPointerCapture = id => captured.add(id);
root.hasPointerCapture = id => captured.has(id);
root.releasePointerCapture = id => captured.delete(id);
win.innerHeight = 100;
let raf, timer;
win.requestAnimationFrame = callback => (raf = () => {
	raf = null;
	callback();
});
win.cancelAnimationFrame = () => { raf = null; };
win.setTimeout = (callback, ms) => {
	assert.equal(ms, 2500);
	return (timer = callback);
};
win.clearTimeout = () => { timer = null; };
const calls = [];
const controls = create(root, win, doc, () => ({
	axes: (...args) => calls.push(args), buttons: mask => calls.push(mask),
	reset: () => calls.push('reset'), cycle: weapon => calls.push('cycle ' + weapon),
	menu: () => calls.push('menu'),
}));
function pointer(type, pointerId, control, clientX, clientY, timeStamp = 10) {
	const element = control ? Object.assign(target(), {
		dataset: {touch: control}, getBoundingClientRect: () => ({x: 0, y: 0, width: 100, height: 100}),
	}) : null;
	root.dispatch('pointer' + type, {pointerId, pointerType: 'touch', clientX, clientY, timeStamp,
		target: {closest: () => element}, preventDefault() {}});
}

controls.setVisible(true);
timer();
assert.ok(root.classList.contains('touch-idle'));
pointer('down', 1, 'move', 50, 0);
pointer('down', 2, 'look', 100, 50);
pointer('down', 3, 'primary', 0, 0);
pointer('down', 4, 'burner', 0, 0);
pointer('down', 5, 'bank-left', 0, 0);
pointer('down', 6, 'slide-up', 0, 0);
pointer('down', 7, 'move', 0, 0);
assert.equal(captured.size, 6);
assert.equal(timer, null);
assert.ok(!root.classList.contains('touch-idle'));
raf();
assert.deepEqual(calls, [1, 5, [1, 0, 1, 0, 1, -1]]);
pointer('up', 3, null, 0, 0);
pointer('up', 2, null, 100, 50);
raf();
assert.deepEqual(calls.slice(-2), [4, [1, 0, 1, 0, 0, -1]]);
pointer('cancel', 1);
assert.equal(captured.size, 0);
assert.equal(raf, null);
assert.equal(calls.at(-1), 'reset');

controls.setLayout(rects);
pointer('down', 8, 'move', 54, 54);
pointer('move', 8, null, 67, 54);
pointer('up', 8, null, 54, 54);
assert.equal(calls.at(-1), 'reset');
pointer('down', 9, 'look', 75, 55);
pointer('up', 9, null, 75, 55, 100);
assert.equal(calls.at(-1), 'cycle 1');
raf();
assert.deepEqual(calls.at(-1), [0, 0, 0, 0, 0, 0]);
assert.equal(raf, null, 'RAF stops after the neutral frame');
pointer('down', 10, 'menu', 0, 0);
pointer('up', 10, null, 0, 0, 250);
assert.equal(calls.at(-1), 'menu');
doc.dispatch('visibilitychange');
assert.equal(calls.at(-1), 'reset');
controls.setVisible(false);
assert.equal(root.hidden, true);
assert.equal(timer, null);
console.log('Touch control tests passed');
