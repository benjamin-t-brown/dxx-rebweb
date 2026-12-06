/*
 * Out-of-game Settings & Controls model for the browser shell: defaults,
 * validation, localStorage persistence, DOM KeyboardEvent.code -> Descent
 * KEY_* scancode mapping and the flat Module.dxxWebSettings payload that the
 * engine applies to CGameCfg / PlayerCfg on boot (see dxx_web_setting_int in
 * similar/main/config.cpp).  The DOM-free parts are unit tested in Node.
 */
(function (root) {
	'use strict';

	const STORAGE_KEY = 'dxx.settings';

	const RESOLUTIONS = [
		{id: 'fill', label: 'Auto (Fill Window)'},
		{id: '43', label: 'Auto (Original 4:3)'},
		{id: '1280x720', label: '1280x720'},
		{id: '1024x768', label: '1024x768'},
		{id: '800x600', label: '800x600'},
		{id: '640x480', label: '640x480'},
	];
	const TEXTURE_FILTERS = [
		{id: 'classic', label: 'Classic'},
		{id: 'anisotropic', label: 'Anisotropic'},
		{id: 'linear', label: 'Linear'},
	];
	const SMOOTHING = [
		{value: '0', label: 'Off'},
		{value: '30', label: 'Low 30ms'},
		{value: '60', label: 'Default 60ms'},
		{value: '120', label: 'High 120ms'},
	];

	/*
	 * DOM KeyboardEvent.code -> Descent KEY_* scancode (common/include/key.h).
	 * Descent names the backslash key KEY_SLASH and the forward slash KEY_DIVIDE.
	 */
	const SCANCODES = {
		Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07,
		Digit7: 0x08, Digit8: 0x09, Digit9: 0x0A, Digit0: 0x0B, Minus: 0x0C, Equal: 0x0D, Backspace: 0x0E,
		Tab: 0x0F, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13, KeyT: 0x14, KeyY: 0x15, KeyU: 0x16,
		KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1A, BracketRight: 0x1B, Enter: 0x1C,
		ControlLeft: 0x1D, KeyA: 0x1E, KeyS: 0x1F, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23,
		KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26, Semicolon: 0x27, Quote: 0x28, Backquote: 0x29,
		ShiftLeft: 0x2A, Backslash: 0x2B, KeyZ: 0x2C, KeyX: 0x2D, KeyC: 0x2E, KeyV: 0x2F, KeyB: 0x30,
		KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36,
		NumpadMultiply: 0x37, AltLeft: 0x38, Space: 0x39, CapsLock: 0x3A,
		F1: 0x3B, F2: 0x3C, F3: 0x3D, F4: 0x3E, F5: 0x3F, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
		NumLock: 0x45, ScrollLock: 0x46, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4A,
		Numpad4: 0x4B, Numpad5: 0x4C, Numpad6: 0x4D, NumpadAdd: 0x4E, Numpad1: 0x4F, Numpad2: 0x50,
		Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53, F11: 0x57, F12: 0x58, Pause: 0x61,
		NumpadEnter: 0x9C, ControlRight: 0x9D, MetaLeft: 0x9E, MetaRight: 0x9F, NumpadDivide: 0xB5,
		PrintScreen: 0xB7, AltRight: 0xB8, Home: 0xC7, ArrowUp: 0xC8, PageUp: 0xC9, ArrowLeft: 0xCB,
		ArrowRight: 0xCD, End: 0xCF, ArrowDown: 0xD0, PageDown: 0xD1, Insert: 0xD2, Delete: 0xD3,
	};
	const UNBOUND = 0xff;

	// Backtick/tilde is the browser-safe Esc replacement; F12 is the dev-tools key.
	const RESERVED_CODES = ['Backquote', 'F12'];

	/*
	 * Core controls.  `index` is the slot in PlayerCfg.KeySettings.Keyboard
	 * (two slots per action, see DefaultKeySettings in similar/main/kconfig.cpp);
	 * `def` is the DOM code whose scancode that slot holds in the repo's PLAYER
	 * profile defaults.  `game` limits an action to one game.
	 */
	const KEY_ACTIONS = [
		{id: 'forward', label: 'Forward', index: 30, def: 'KeyW'},
		{id: 'reverse', label: 'Reverse', index: 32, def: 'KeyS'},
		{id: 'slide_left', label: 'Slide Left', index: 10, def: 'KeyA'},
		{id: 'slide_right', label: 'Slide Right', index: 12, def: 'KeyD'},
		{id: 'slide_up', label: 'Slide Up', index: 14, def: 'ControlLeft'},
		{id: 'slide_down', label: 'Slide Down', index: 16, def: 'AltLeft'},
		{id: 'bank_left', label: 'Bank Left', index: 20, def: 'KeyQ'},
		{id: 'bank_right', label: 'Bank Right', index: 22, def: 'KeyE'},
		{id: 'turn_left', label: 'Turn Left', index: 4, def: 'ArrowLeft'},
		{id: 'turn_right', label: 'Turn Right', index: 6, def: 'ArrowRight'},
		{id: 'pitch_up', label: 'Pitch Up', index: 0, def: 'ArrowUp'},
		{id: 'pitch_down', label: 'Pitch Down', index: 2, def: 'ArrowDown'},
		{id: 'fire_primary', label: 'Fire Primary', index: 25, def: 'ControlRight'},
		{id: 'fire_secondary', label: 'Fire Secondary', index: 26, def: 'Space'},
		{id: 'flare', label: 'Flare', index: 28, def: 'KeyF'},
		{id: 'afterburner', label: 'Afterburner', index: 46, def: 'ShiftLeft', game: 'd2'},
		{id: 'automap', label: 'Automap', index: 44, def: 'Tab'},
		{id: 'rear_view', label: 'Rear View', index: 36, def: 'KeyR'},
	];

	function actionsFor(game) {
		return KEY_ACTIONS.filter(function (a) { return !a.game || a.game === game; });
	}

	function defaultKeys() {
		const keys = {};
		for (const a of KEY_ACTIONS)
			keys[a.id] = a.def;
		return keys;
	}

	function defaults() {
		return {
			graphics: {resMode: 'fill', texFilter: 'classic', vsync: false, fps: false, gamma: 0},
			audio: {sfxVolume: 8, musicVolume: 8, adlmidi: true},
			controls: {mouseEnabled: true, mouseX: 8, mouseY: 8, invertY: false, grab: true, keys: defaultKeys()},
		};
	}

	function isBindable(code) {
		return Object.prototype.hasOwnProperty.call(SCANCODES, code) && RESERVED_CODES.indexOf(code) < 0;
	}

	function pick(list, value, fallback) {
		return list.some(function (e) { return e.id === value; }) ? value : fallback;
	}

	function num(v, lo, hi, fallback) {
		const n = Number(v);
		return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
	}

	function bool(v, fallback) {
		return typeof v === 'boolean' ? v : fallback;
	}

	// Coerce arbitrary (possibly hand-edited or stale) data into a valid settings object.
	function sanitize(raw) {
		const d = defaults();
		const r = raw && typeof raw === 'object' ? raw : {};
		const g = r.graphics || {}, a = r.audio || {}, c = r.controls || {};
		const keys = defaultKeys();
		if (c.keys && typeof c.keys === 'object') {
			const used = new Set();
			for (const act of KEY_ACTIONS) {
				if (!Object.prototype.hasOwnProperty.call(c.keys, act.id))
					continue;
				const v = c.keys[act.id];
				if (v === null)
					keys[act.id] = null;
				else if (isBindable(v) && !used.has(v)) {
					keys[act.id] = v;
					used.add(v);
				}
			}
			// A default code another action has rebound away from must not stay doubled.
			for (const act of KEY_ACTIONS) {
				const v = keys[act.id];
				if (v && !Object.prototype.hasOwnProperty.call(c.keys, act.id) && used.has(v))
					keys[act.id] = null;
			}
		}
		return {
			graphics: {
				resMode: pick(RESOLUTIONS, g.resMode, d.graphics.resMode),
				texFilter: pick(TEXTURE_FILTERS, g.texFilter, d.graphics.texFilter),
				vsync: bool(g.vsync, d.graphics.vsync),
				fps: bool(g.fps, d.graphics.fps),
				gamma: num(g.gamma, 0, 8, d.graphics.gamma),
			},
			audio: {
				sfxVolume: num(a.sfxVolume, 0, 8, d.audio.sfxVolume),
				musicVolume: num(a.musicVolume, 0, 8, d.audio.musicVolume),
				adlmidi: bool(a.adlmidi, d.audio.adlmidi),
			},
			controls: {
				mouseEnabled: bool(c.mouseEnabled, d.controls.mouseEnabled),
				mouseX: num(c.mouseX, 0, 16, d.controls.mouseX),
				mouseY: num(c.mouseY, 0, 16, d.controls.mouseY),
				invertY: bool(c.invertY, d.controls.invertY),
				grab: bool(c.grab, d.controls.grab),
				keys: keys,
			},
		};
	}

	function load(store) {
		try {
			return sanitize(JSON.parse(store.getItem(STORAGE_KEY)));
		} catch (e) {
			return defaults();
		}
	}

	function save(store, settings) {
		const clean = sanitize(settings);
		store.setItem(STORAGE_KEY, JSON.stringify(clean));
		return clean;
	}

	/*
	 * Bind `code` to action `id`.  Rejects reserved/unknown codes and unbinds
	 * the code from whichever other action held it so a key never drives two
	 * controls.  Returns the code that was displaced from, or null.
	 */
	function rebind(settings, id, code) {
		if (!KEY_ACTIONS.some(function (a) { return a.id === id; }) || !isBindable(code))
			return {ok: false, displaced: null};
		const keys = settings.controls.keys;
		let displaced = null;
		for (const a of KEY_ACTIONS) {
			if (a.id !== id && keys[a.id] === code) {
				keys[a.id] = null;
				displaced = a.id;
			}
		}
		keys[id] = code;
		return {ok: true, displaced: displaced};
	}

	function resetKeys(settings) {
		settings.controls.keys = defaultKeys();
		return settings;
	}

	function resetAll(store) {
		return save(store, defaults());
	}

	function resolution(mode) {
		const m = /^(\d+)x(\d+)$/.exec(mode);
		return m ? {w: Number(m[1]), h: Number(m[2])} : null;
	}

	/*
	 * Flat numeric payload read by dxx_web_setting_int().  `kb<index>` holds the
	 * Descent scancode for a Keyboard slot (0xff = unbound).
	 */
	function toEngine(settings, game) {
		const s = sanitize(settings);
		const res = resolution(s.graphics.resMode);
		const out = {
			resMode: res ? 2 : (s.graphics.resMode === '43' ? 1 : 0),
			resX: res ? res.w : 1024,
			resY: res ? res.h : 768,
			texFilter: {classic: 0, linear: 1, anisotropic: 2}[s.graphics.texFilter],
			vsync: s.graphics.vsync ? 1 : 0,
			fps: s.graphics.fps ? 1 : 0,
			gamma: s.graphics.gamma,
			sfxVolume: s.audio.sfxVolume,
			musicVolume: s.audio.musicVolume,
			adlmidi: s.audio.adlmidi ? 1 : 0,
			grab: s.controls.grab ? 1 : 0,
			mouseEnabled: s.controls.mouseEnabled ? 1 : 0,
			mouseX: s.controls.mouseX,
			mouseY: s.controls.mouseY,
			invertY: s.controls.invertY ? 1 : 0,
		};
		for (const a of actionsFor(game)) {
			const code = s.controls.keys[a.id];
			out['kb' + a.index] = code ? SCANCODES[code] : UNBOUND;
		}
		return out;
	}

	const api = {
		STORAGE_KEY: STORAGE_KEY, RESOLUTIONS: RESOLUTIONS, TEXTURE_FILTERS: TEXTURE_FILTERS, SMOOTHING: SMOOTHING,
		SCANCODES: SCANCODES, UNBOUND: UNBOUND, RESERVED_CODES: RESERVED_CODES, KEY_ACTIONS: KEY_ACTIONS,
		actionsFor: actionsFor, defaults: defaults, sanitize: sanitize, load: load, save: save, isBindable: isBindable,
		rebind: rebind, resetKeys: resetKeys, resetAll: resetAll, toEngine: toEngine,
	};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxSettings = api;
}(typeof window !== 'undefined' ? window : globalThis));
