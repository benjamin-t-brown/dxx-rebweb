(function () {
	'use strict';

	// In shell.css the fire button ends 356 units below the top of the bank row.
	const portraitBlockHeight = 356;
	function portraitLayout(width, height, bottomInset = 0) {
		const gameHeight = width * 3 / 4;
		const panelHeight = height - gameHeight - bottomInset;
		const unit = Math.min(width / 390, Math.max(0, panelHeight - 16) / 370);
		const offset = Math.max(0, (panelHeight - portraitBlockHeight * unit) / 2);
		return {gameHeight, unit, offset};
	}

	function stick(dx, dy, radius) {
		const distance = Math.hypot(dx, dy);
		if (!distance || radius <= 0)
			return {x: 0, y: 0, horizontal: 0, vertical: 0};
		const clamped = Math.min(distance, radius);
		const live = Math.max(0, (clamped / radius - .12) / .88);
		const response = live ** 1.4;
		return {x: dx / distance * clamped, y: dy / distance * clamped,
			horizontal: dx / distance * response, vertical: -dy / distance * response};
	}

	function contains(rect, x, y) {
		return !!rect && x >= rect.x && y >= rect.y && x < rect.x + rect.w && y < rect.y + rect.h;
	}

	function weaponAt(layout, x, y) {
		if (contains(layout?.primary, x, y))
			return 0;
		if (contains(layout?.secondary, x, y))
			return 1;
		return null;
	}

	function withinTapDistance(pointer, event) {
		return Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 10;
	}

	function isTap(pointer, event) {
		return !pointer.dragged && event.timeStamp - pointer.time < 300 && withinTapDistance(pointer, event);
	}

	function inputState(pointers) {
		let move, look, slide = 0, bank = 0, buttons = 0;
		for (const {control, value} of pointers.values()) {
			switch (control) {
				case 'move': move = value; break;
				case 'look': look = value; break;
				case 'slide-up': slide++; break;
				case 'slide-down': slide--; break;
				// Engine bank_time > 0 is Bank Left (key_bank_left, kconfig.cpp).
				case 'bank-left': bank++; break;
				case 'bank-right': bank--; break;
				case 'primary': buttons |= 1; break;
				case 'secondary': buttons |= 2; break;
				case 'burner': buttons |= 4; break;
			}
		}
		// The engine's positive pitch rotates the nose down.
		const pitch = look?.vertical ? -look.vertical : 0;
		return {axes: [move?.vertical || 0, move?.horizontal || 0, Math.sign(slide),
			pitch, look?.horizontal || 0, Math.sign(bank)], buttons};
	}

	function create(root, win, doc, bridge) {
		const pointers = new Map();
		let layout, burner, frame = null, idleTimer = null, buttons = 0;

		function idle() {
			win.clearTimeout(idleTimer);
			if (!root.hidden && !pointers.size)
				idleTimer = win.setTimeout(() => root.classList.add('touch-idle'), 2500);
		}

		function wake() {
			root.classList.remove('touch-idle');
			idle();
		}

		function updateButtons() {
			const next = inputState(pointers).buttons;
			if (next !== buttons) {
				buttons = next;
				bridge()?.buttons(buttons);
			}
		}

		function sendAxes() {
			frame = null;
			bridge()?.axes(...inputState(pointers).axes);
			if (pointers.size)
				scheduleAxes();
		}

		function scheduleAxes() {
			if (frame === null)
				frame = win.requestAnimationFrame(sendAxes);
		}

		function updateStick(pointer, event) {
			const {x, y, width, height} = pointer.element.getBoundingClientRect();
			const value = stick(event.clientX - (x + width / 2),
				event.clientY - (y + height / 2), Math.min(width, height) / 2);
			pointer.value = value;
			pointer.element.style.setProperty('--stick-x', value.x + 'px');
			pointer.element.style.setProperty('--stick-y', value.y + 'px');
		}

		function release(id, pointer) {
			pointers.delete(id);
			if (root.hasPointerCapture(id))
				root.releasePointerCapture(id);
			if (pointer.element) {
				pointer.element.classList.remove('touch-held');
				pointer.element.style.removeProperty('--stick-x');
				pointer.element.style.removeProperty('--stick-y');
			}
		}

		function reset() {
			for (const [id, pointer] of pointers)
				release(id, pointer);
			if (frame !== null) {
				win.cancelAnimationFrame(frame);
				frame = null;
			}
			buttons = 0;
			bridge()?.reset();
			idle();
		}

		root.addEventListener('pointerdown', event => {
			if (root.hidden || event.pointerType !== 'touch')
				return;
			event.preventDefault();
			wake();
			const {pointerId, clientX: x, clientY: y, timeStamp: time} = event;
			const weapon = weaponAt(layout, x, y);
			const element = weapon === null ? event.target.closest('[data-touch]') : null;
			const control = element?.dataset.touch;
			if ((weapon === null && !control) || pointers.has(pointerId) ||
				(control === 'burner' && element !== burner) ||
				(control && [...pointers.values()].some(pointer => pointer.control === control)))
				return;
			const pointer = {control, element, weapon, x, y, time, dragged: false};
			pointers.set(pointerId, pointer);
			root.setPointerCapture(pointerId);
			element?.classList.add('touch-held');
			if (control === 'move' || control === 'look')
				updateStick(pointer, event);
			updateButtons();
			scheduleAxes();
			idle();
		});

		root.addEventListener('pointermove', event => {
			const pointer = pointers.get(event.pointerId);
			if (!pointer)
				return;
			if (pointer.value)
				updateStick(pointer, event);
			if (!withinTapDistance(pointer, event))
				pointer.dragged = true;
		});

		root.addEventListener('pointerup', event => {
			const pointer = pointers.get(event.pointerId);
			if (!pointer)
				return;
			release(event.pointerId, pointer);
			updateButtons();
			scheduleAxes();
			idle();
			if (isTap(pointer, event)) {
				if (pointer.control === 'menu')
					bridge()?.menu();
				else if (pointer.weapon !== null && pointer.weapon === weaponAt(layout, event.clientX, event.clientY))
					bridge()?.cycle(pointer.weapon);
			}
		});

		root.addEventListener('pointercancel', reset);
		root.addEventListener('lostpointercapture', event => {
			if (pointers.has(event.pointerId))
				reset();
		});
		root.addEventListener('contextmenu', event => event.preventDefault());
		win.addEventListener('blur', reset);
		doc.addEventListener('visibilitychange', reset);

		return {
			setVisible(visible, game) {
				if (root.hidden === !visible)
					return;
				root.hidden = !visible;
				if (visible) {
					if (game === 'd2') {
						const template = root.querySelector('#touch-burner-template');
						burner = template.content.firstElementChild.cloneNode(true);
						template.after(burner);
					}
					wake();
				} else {
					reset();
					burner?.remove();
					burner = undefined;
				}
			},
			resetLayout() {
				layout = null;
				if (!root.hidden) {
					root.classList.remove('touch-idle');
					reset();
				}
			},
			setLayout(next) {
				layout = next;
			},
		};
	}

	function createMenuPad(root, win, doc, bridge) {
		let held, repeatTimer, idleTimer;

		function idle() {
			win.clearTimeout(idleTimer);
			if (!root.hidden && !held)
				idleTimer = win.setTimeout(() => root.classList.add('touch-idle'), 2500);
		}

		function release() {
			if (!held)
				return;
			const {id, button} = held;
			held = undefined;
			win.clearTimeout(repeatTimer);
			button.classList.remove('touch-held');
			if (root.hasPointerCapture(id))
				root.releasePointerCapture(id);
			idle();
		}

		function send(key) {
			bridge()?.menuKey(key);
		}

		function repeat() {
			send(held.key);
			if (held)
				repeatTimer = win.setTimeout(repeat, 90);
		}

		root.addEventListener('pointerdown', event => {
			const button = event.target.closest('[data-menu-key]');
			if (root.hidden || held || event.pointerType !== 'touch' || !button)
				return;
			event.preventDefault();
			const key = button.dataset.menuKey;
			held = {id: event.pointerId, button, key, arrow: key !== 'enter' && key !== 'back'};
			root.setPointerCapture(event.pointerId);
			button.classList.add('touch-held');
			root.classList.remove('touch-idle');
			idle();
			if (held.arrow) {
				send(key);
				if (held)
					repeatTimer = win.setTimeout(repeat, 400);
			}
		});
		root.addEventListener('pointerup', event => {
			if (held?.id !== event.pointerId)
				return;
			const {arrow, button, key} = held;
			release();
			if (!arrow) {
				const bounds = button.getBoundingClientRect();
				if (contains({x: bounds.x, y: bounds.y, w: bounds.width, h: bounds.height}, event.clientX, event.clientY))
					send(key);
			}
		});
		for (const type of ['pointercancel', 'lostpointercapture']) {
			root.addEventListener(type, event => {
				if (held?.id === event.pointerId)
					release();
			});
		}
		root.addEventListener('contextmenu', event => event.preventDefault());
		win.addEventListener('blur', release);
		doc.addEventListener('visibilitychange', release);

		return {
			update(touchMode, context) {
				const visible = !!touchMode && context === 'menu';
				if (root.hidden === !visible)
					return;
				root.hidden = !visible;
				release();
				root.classList.remove('touch-idle');
				idle();
			},
		};
	}

	const api = {create, createMenuPad, portraitLayout, stick, weaponAt, isTap};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		window.DxxTouchControls = api;
}());
