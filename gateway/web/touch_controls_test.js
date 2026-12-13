const assert = require('node:assert/strict');
const {stick, isTap, weaponAt, create, createMenuPad, portraitLayout} = require('./play/touch_controls');

assert.deepEqual(portraitLayout(390, 844), {gameHeight: 292.5, unit: 1, offset: 97.75});
assert.deepEqual(portraitLayout(360, 780), {gameHeight: 270, unit: 360 / 390, offset: (510 - 356 * (360 / 390)) / 2});
assert.deepEqual(portraitLayout(430, 932), {gameHeight: 322.5, unit: 430 / 390, offset: (609.5 - 356 * (430 / 390)) / 2});
assert.equal(portraitLayout(390, 844, 34).offset, 80.75);
assert.equal(portraitLayout(430, 640, 34).unit, (640 - 322.5 - 34 - 16) / 370);
for (const width of [360, 390, 430]) {
	for (const height of [640, 780, 844, 932]) {
		const {gameHeight, unit, offset} = portraitLayout(width, height);
		assert.ok(unit > 0 && unit <= width / 390);
		const bottomGap = height - (gameHeight + offset + 356 * unit);
		assert.ok(offset >= 8 && Math.abs(offset - bottomGap) < 1e-9);
	}
}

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
let burner;
const burnerTemplate = {
	content: {firstElementChild: {cloneNode: () => Object.assign(target(), {
		dataset: {touch: 'burner'}, remove() { burner = undefined; },
	})}},
	after(element) { burner = element; },
};
root.querySelector = selector => {
	assert.equal(selector, '#touch-burner-template');
	return burnerTemplate;
};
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
	const element = (control === 'burner' && burner) || (control ? Object.assign(target(), {
		dataset: {touch: control}, getBoundingClientRect: () => ({x: 0, y: 0, width: 100, height: 100}),
	}) : null);
	root.dispatch('pointer' + type, {pointerId, pointerType: 'touch', clientX, clientY, timeStamp,
		target: {closest: () => element}, preventDefault() {}});
}

controls.setVisible(true, 'd2');
assert.equal(burner?.dataset.touch, 'burner');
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
assert.deepEqual(calls, [1, 5, [1, 0, 1, 0, 1, 1]]);
pointer('up', 3, null, 0, 0);
pointer('up', 2, null, 100, 50);
raf();
assert.deepEqual(calls.slice(-2), [4, [1, 0, 1, 0, 0, 1]]);
pointer('cancel', 1);
assert.equal(captured.size, 0);
assert.equal(raf, null);
assert.equal(calls.at(-1), 'reset');
// BANK R sends the opposite bank axis sign to BANK L (engine bank_time > 0 is Bank Left).
pointer('down', 20, 'bank-right', 0, 0);
raf();
assert.equal(calls.at(-1)[5], -1);
pointer('cancel', 20);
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
pointer('down', 13, 'primary', 0, 0);
pointer('down', 14, null, 54, 54);
controls.resetLayout();
assert.equal(captured.size, 0);
assert.equal(raf, null);
pointer('up', 14, null, 54, 54);
pointer('down', 15, null, 54, 54);
pointer('up', 15, null, 54, 54);
assert.equal(calls.at(-1), 'reset', 'a layout reset clears held input and stale weapon rectangles');
controls.setLayout(rects);
pointer('down', 16, null, 54, 54);
pointer('up', 16, null, 54, 54);
assert.equal(calls.at(-1), 'cycle 0', 'weapon taps use the next reported layout');
pointer('down', 10, 'menu', 0, 0);
pointer('up', 10, null, 0, 0, 250);
assert.equal(calls.at(-1), 'menu');
doc.dispatch('visibilitychange');
assert.equal(calls.at(-1), 'reset');
controls.setVisible(false);
assert.equal(root.hidden, true);
assert.equal(timer, null);
assert.equal(burner, undefined);

controls.setVisible(true, 'd1');
assert.equal(burner, undefined);
calls.length = 0;
pointer('down', 11, 'primary', 0, 0);
pointer('down', 12, 'burner', 0, 0);
assert.deepEqual([...captured], [11]);
pointer('up', 11, null, 0, 0);
assert.deepEqual(calls, [1, 0], 'D1 never sends the afterburner bit, even for a synthetic Burner target');
controls.setVisible(false);

{
	const win = target(), doc = target(), root = target();
	const timers = new Map(), sent = [];
	let capture, now = 0, nextTimer = 0;
	root.setPointerCapture = id => { capture = id; };
	root.hasPointerCapture = id => capture === id;
	root.releasePointerCapture = () => { capture = undefined; };
	win.setTimeout = (run, ms) => {
		timers.set(++nextTimer, {run, due: now + ms});
		return nextTimer;
	};
	win.clearTimeout = id => timers.delete(id);
	function advance(ms) {
		const end = now + ms;
		for (;;) {
			const [id, timer] = [...timers].sort((a, b) => a[1].due - b[1].due)[0] || [];
			if (!timer || timer.due > end)
				break;
			timers.delete(id);
			now = timer.due;
			timer.run();
		}
		now = end;
	}
	const pad = createMenuPad(root, win, doc, () => ({menuKey: key => sent.push(key)}));
	const pointer = (type, key, pointerType = 'touch', clientX = 22) => {
		const button = Object.assign(target(), {dataset: {menuKey: key},
			getBoundingClientRect: () => ({x: 0, y: 0, width: 44, height: 44})});
		root.dispatch('pointer' + type, {pointerId: 1, pointerType, clientX, clientY: 22,
			target: {closest: () => button}, preventDefault() {}});
	};
	for (const touch of [false, true]) {
		for (const context of ['flight', 'automap', 'menu'])
		{
			pad.update(touch, context);
			assert.equal(root.hidden, !touch || context !== 'menu');
		}
	}
	advance(2500);
	assert.ok(root.classList.contains('touch-idle'));
	pointer('down', 'up', 'mouse');
	assert.deepEqual(sent, []);
	pointer('down', 'down');
	assert.ok(!root.classList.contains('touch-idle'));
	advance(399);
	assert.deepEqual(sent, ['down']);
	advance(1);
	assert.deepEqual(sent, ['down', 'down']);
	advance(89);
	assert.equal(sent.length, 2);
	advance(1);
	assert.equal(sent.length, 3);
	pointer('up');
	advance(500);
	assert.equal(sent.length, 3);
	assert.equal(capture, undefined);
	for (const cancel of [() => pointer('cancel'), () => win.dispatch('blur'),
		() => doc.dispatch('visibilitychange'), () => root.dispatch('lostpointercapture', {pointerId: 1}),
		() => pad.update(true, 'automap'), () => pad.update(false, 'menu')]) {
		pad.update(true, 'menu');
		pointer('down', 'left');
		const count = sent.length;
		cancel();
		advance(500);
		assert.equal(sent.length, count);
		assert.equal(capture, undefined);
	}
	pad.update(true, 'menu');
	for (const key of ['enter', 'back']) {
		const count = sent.length;
		pointer('down', key);
		advance(800);
		assert.equal(sent.length, count);
		pointer('up');
		assert.deepEqual(sent.slice(count), [key]);
	}
	pointer('down', 'enter');
	pointer('up', undefined, 'touch', 60);
	assert.equal(sent.at(-1), 'back');
}
console.log('Touch control tests passed');
