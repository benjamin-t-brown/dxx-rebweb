/*
 * Out-of-game Settings & Controls model for the browser shell: defaults,
 * validation, localStorage persistence, DOM KeyboardEvent.code -> Descent
 * KEY_* scancode mapping and the flat Module.dxxWebSettings payload that the
 * engine applies to CGameCfg / PlayerCfg on boot (see dxx_web_setting_int in
 * similar/main/config.cpp and apply_web_player_settings in
 * similar/main/playsave.cpp).  It also owns pilot-data export/import: reading
 * the pilot's .plx / .plr / descent.cfg out of the browser's IDBFS database and
 * installing a desktop pilot or an exported bundle back into it.
 *
 * The DOM-free parts are unit tested in Node.
 */
(function (root) {
	'use strict';

	const STORAGE_KEY = 'dxx.settings';
	const MIB = 1048576;
	// The bundled libADLMIDI (1.6.2.1) ships banks 0..78.  A shell profile or
	// desktop config saved by an older build may hold a larger id, which the
	// synthesizer would silently refuse, so those values fall back to the
	// engine's default bank.
	const ADLMIDI_BANK_MAX = 78;
	const ADLMIDI_BANK_DEFAULT = 31;

	const RESOLUTIONS = [
		{id: 'fill', label: 'Auto (Fill Window)'},
		{id: '43', label: 'Auto (Original 4:3)'},
		{id: '1280x720', label: '1280x720'},
		{id: '1024x768', label: '1024x768'},
		{id: '800x600', label: '800x600'},
		{id: '640x480', label: '640x480'},
		// The native menu also accepts any <number>x<number> and a custom
		// aspect ratio.  The shell keeps the free-form pair beside the presets.
		{id: 'custom', label: 'Custom Resolution'},
	];
	// opengl_texture_filter: classic 0, upscale 1, trilinear 2.  Anisotropy is
	// a separate flag the native menu toggles independently of the filter, so
	// the shell models it separately too (graphics.texAnisotropy).
	const TEXTURE_FILTERS = [
		{id: 'classic', label: 'Classic'},
		{id: 'upscale', label: 'Blocky Filtered'},
		{id: 'linear', label: 'Smooth'},
	];
	const SMOOTHING = [
		{value: '0', label: 'Off'},
		{value: '30', label: 'Low 30ms'},
		{value: '60', label: 'Default 60ms'},
		{value: '120', label: 'High 120ms'},
	];
	// music_type in common/main/digi.h; the values are written to descent.cfg
	// as integers, so they must match the native enum exactly.  The Emscripten
	// build has neither Redbook (CD) nor external (Jukebox) music: its native
	// menu only offers No Music and Built-in/Addon music.  Keep the browser
	// selector in step so it never offers a type the runtime cannot play.
	const MUSIC_TYPES = [
		{value: '0', label: 'No Music'},
		{value: '1', label: 'Built-in / Addon Music'},
	];
	const NATIVE_MUSIC_TYPES = 1;	// music_type::Builtin
	// PlayerCfg.HudMode (HudType in common/main/playsave.h).
	const HUD_MODES = [
		{value: '0', label: 'Standard'},
		{value: '1', label: 'Alternate 1'},
		{value: '2', label: 'Alternate 2'},
		{value: '3', label: 'Hidden'},
	];
	// cockpit_mode_t (common/main/game.h); both games offer these three view styles.
	const COCKPIT_MODES = {
		d1: [{value: '0', label: 'Cockpit'}, {value: '2', label: 'Status Bar'}, {value: '3', label: 'Full Screen'}],
		d2: [{value: '0', label: 'Cockpit'}, {value: '2', label: 'Status Bar'}, {value: '3', label: 'Full Screen'}],
	};
	// MissileViewMode (common/main/playsave.h), Descent 2 only.
	const MISSILE_VIEW = [
		{value: '0', label: 'Off'},
		{value: '1', label: 'Own missiles'},
		{value: '2', label: 'Own and allied missiles'},
	];
	// reticle_type (common/main/gauges.h).
	const RETICLE_TYPES = [
		{value: '0', label: 'Classic'},
		{value: '1', label: 'Classic Reboot'},
		{value: '2', label: 'None'},
		{value: '3', label: 'X'},
		{value: '4', label: 'Dot'},
		{value: '5', label: 'Circle'},
		{value: '6', label: 'Cross V1'},
		{value: '7', label: 'Cross V2'},
		{value: '8', label: 'Angle'},
	];
	// FiringAutoselectMode (common/main/playsave.h).
	const AUTOSELECT_MODES = [
		{value: '0', label: 'Immediate'},
		{value: '1', label: 'Never'},
		{value: '2', label: 'Delayed'},
	];
	// Mouse buttons a browser can report (button index; 255 is unbound).
	const MOUSE_BUTTONS = [{value: 255, label: 'Unbound'}]
		.concat(['Left', 'Right', 'Middle'].map(function (label, i) { return {value: i, label: label}; }))
		.concat(Array.from({length: 13}, function (_, i) { return {value: i + 3, label: 'M' + (i + 4)}; }));
	// mouseaxis_text in similar/main/kconfig.cpp: 0 L/R, 1 F/B, 2 WHEEL.
	const MOUSE_AXIS_VALUES = [
		{value: 255, label: 'Unbound'},
		{value: 0, label: 'L/R'},
		{value: 1, label: 'F/B'},
		{value: 2, label: 'Wheel'},
	];
	// The engine accepts any joystick index or 0xff for unbound.  Inputs are
	// numbered across all devices (including hats and virtual axis buttons),
	// so offer the whole representable 0-254 range instead of a short one.
	const JOYSTICK_AXIS_VALUES = [{value: 255, label: 'Unbound'}]
		.concat(Array.from({length: 255}, function (_, i) { return {value: i, label: 'Axis ' + i}; }));
	// Raw joystick buttons (SDL gamecontroller buttons use their own numbering,
	// but the web shell binds the browser's standard gamepad mapping).
	const JOYSTICK_BUTTONS = [{value: 255, label: 'Unbound'}]
		.concat(Array.from({length: 255}, function (_, i) { return {value: i, label: 'Button ' + i}; }));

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
	 * Keys HandleSystemKey in similar/main/gamecntl.cpp consumes before
	 * kconfig_read_controls can see them.  Every ordinary action (and every
	 * direct weapon shortcut) must not offer them, because the engine would
	 * open a menu, take a screenshot or toggle fullscreen instead of running
	 * the binding.  F11 is the browser's fullscreen shortcut even though
	 * HandleSystemKey does not consume it.
	 */
	const SYSTEM_RESERVED_CODES = ['Escape', 'Backquote', 'F1', 'F2', 'F3', 'F5',
		'F6', 'F7', 'F8', 'F11', 'Pause', 'PrintScreen'];
	/*
	 * F4 is only unavailable while Descent 2's marker placement still uses it:
	 * gamecntl.cpp releases F4 to the normal binding handler once the marker
	 * moves or is cleared, and Descent 1 has no marker handler at all.
	 */
	/*
	 * Marker placement must not offer the same system keys, or a modifier key
	 * whose keydown carries its own modifier flag (the in-game marker handler
	 * ignores modified events, so it could never trigger placement).
	 */
	const MARKER_RESERVED_CODES = ['Escape', 'Backquote', 'F1', 'F2', 'F3', 'F5', 'F6',
		'F7', 'F8', 'F9', 'F10', 'F11', 'F12', 'Pause', 'PrintScreen',
		// A modifier key's keydown carries its own modifier flag, which the
		// in-game marker handler ignores, so it can never trigger placement.
		'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'];

	/*
	 * Every action in PlayerCfg.KeySettings.Keyboard.  `index` is the first of
	 * the action's two consecutive keyboard slots (see DefaultKeySettings and
	 * kconfig.ui-table.cpp); the alternate slot is `index + 1`.  `mouse` is the
	 * action's slot in PlayerCfg.KeySettings.Mouse, when the native mouse table
	 * binds it.  `def`/`defAlt` are the repo's native defaults, so an untouched
	 * pilot keeps the same bindings as a desktop player.
	 */
	const KEY_ACTIONS = [
		{id: 'pitch_up', label: 'Pitch Forward', index: 0, def: 'ArrowUp', defAlt: 'Numpad8'},
		{id: 'pitch_down', label: 'Pitch Backward', index: 2, def: 'ArrowDown', defAlt: 'Numpad2'},
		{id: 'turn_left', label: 'Turn Left', index: 4, def: 'ArrowLeft', defAlt: 'Numpad4'},
		{id: 'turn_right', label: 'Turn Right', index: 6, def: 'ArrowRight', defAlt: 'Numpad6'},
		{id: 'slide_on', label: 'Slide Modifier', index: 8, def: null, defAlt: null, mouse: 5},
		{id: 'slide_left', label: 'Slide Left', index: 10, def: 'KeyA', defAlt: 'Numpad1', mouse: 6},
		{id: 'slide_right', label: 'Slide Right', index: 12, def: 'KeyD', defAlt: 'Numpad3', mouse: 7},
		{id: 'slide_up', label: 'Slide Up', index: 14, def: 'ControlLeft', defAlt: 'NumpadSubtract', mouse: 8},
		{id: 'slide_down', label: 'Slide Down', index: 16, def: 'AltLeft', defAlt: 'NumpadAdd', mouse: 9},
		{id: 'bank_on', label: 'Bank Modifier', index: 18, def: null, defAlt: null, mouse: 10},
		{id: 'bank_left', label: 'Bank Left', index: 20, def: 'KeyQ', defAlt: 'Numpad7', mouse: 11},
		{id: 'bank_right', label: 'Bank Right', index: 22, def: 'KeyE', defAlt: 'Numpad9', mouse: 12},
		{id: 'fire_primary', label: 'Fire Primary', index: 24, def: null, defAlt: 'ControlRight', mouse: 0},
		{id: 'fire_secondary', label: 'Fire Secondary', index: 26, def: 'Space', defAlt: null, mouse: 1},
		{id: 'flare', label: 'Fire Flare', index: 28, def: 'KeyF', defAlt: null, mouse: 4},
		{id: 'forward', label: 'Accelerate / Forward', index: 30, def: 'KeyW', defAlt: null, mouse: 2},
		{id: 'reverse', label: 'Reverse', index: 32, def: 'KeyS', defAlt: null, mouse: 3},
		{id: 'drop_bomb', label: 'Drop Bomb / Proxy', index: 34, def: 'KeyB', defAlt: null, mouse: 26},
		{id: 'rear_view', label: 'Rear View', index: 36, def: 'KeyR', defAlt: null, mouse: 25},
		{id: 'cruise_plus', label: 'Cruise Faster', index: 38, def: null, defAlt: null},
		{id: 'cruise_minus', label: 'Cruise Slower', index: 40, def: null, defAlt: null},
		{id: 'cruise_off', label: 'Cruise Off', index: 42, def: null, defAlt: null},
		{id: 'automap', label: 'Automap', index: 44, def: 'Tab', defAlt: null},
		{id: 'cycle_primary', label: 'Cycle Primary', index: {d1: 46, d2: 48}, def: 'Comma', defAlt: null, mouse: {d1: 27, d2: 28}},
		{id: 'cycle_secondary', label: 'Cycle Secondary', index: {d1: 48, d2: 50}, def: 'Period', defAlt: null, mouse: {d1: 28, d2: 29}},
		// Descent 2 only: afterburner sits at the slot Descent 1 uses for Cycle Primary.
		{id: 'afterburner', label: 'Afterburner', index: 46, def: 'ShiftLeft', defAlt: null, mouse: 27, game: 'd2'},
		{id: 'headlight', label: 'Headlight', index: 52, def: 'KeyH', defAlt: null, game: 'd2'},
		{id: 'energy_to_shield', label: 'Energy to Shield', index: 54, def: 'KeyT', defAlt: null, game: 'd2'},
		{id: 'toggle_bomb', label: 'Toggle Bomb', index: 56, def: null, defAlt: null, singleSlot: true, game: 'd2'},
		// Descent 2 marker placement is a separate key handler (F4 in gamecntl.cpp).
		{id: 'marker', label: 'Place Marker', def: 'F4', defAlt: null, marker: true, game: 'd2'},
	];

	/*
	 * The ten direct weapon keys live in PlayerCfg.KeySettingsRebirth, whose
	 * keyboard entries sit every third slot (0, 3, 6 ... 27) in the engine's
	 * generated kconfig table (dxx_kconfig_ui_kc_rebirth).  They are bound like
	 * any other action in the modal and travel as `wsb<slot>`.
	 */
	const WEAPON_ACTIONS = [
		'1', '2', '3', '4', '5', '6', '7', '8', '9', '0',
	].map(function (digit, i) {
		return {id: 'weapon_' + (i + 1), label: 'Select Weapon ' + digit, slot: i * 3, def: 'Digit' + digit, defAlt: null, weapon: true};
	});

	const ALL_ACTIONS = KEY_ACTIONS.concat(WEAPON_ACTIONS);
	/*
	 * PlayerCfg.KeySettings.Joystick slots for each action, in
	 * kconfig.ui-table.cpp's kc_joystick array order.  Every action has a
	 * primary and an alternate ("second binding") slot; Descent 1 and Descent
	 * 2 lay the table out differently after the flight controls.  `0xff` is the
	 * engine's unbound value; the shell reports `null`.  `menu` is a
	 * joystick-only action (there is no keyboard slot for it).
	 */
	const JOYSTICK_SLOTS = {
		fire_primary: {d1: [0, 29], d2: [0, 31]},
		fire_secondary: {d1: [1, 30], d2: [1, 32]},
		forward: {d1: [2, 31], d2: [2, 33]},
		reverse: {d1: [3, 32], d2: [3, 34]},
		flare: {d1: [4, 33], d2: [4, 35]},
		slide_on: {d1: [5, 34], d2: [5, 36]},
		slide_left: {d1: [6, 35], d2: [6, 37]},
		slide_right: {d1: [7, 36], d2: [7, 38]},
		slide_up: {d1: [8, 37], d2: [8, 39]},
		slide_down: {d1: [9, 38], d2: [9, 40]},
		bank_on: {d1: [10, 39], d2: [10, 41]},
		bank_left: {d1: [11, 40], d2: [11, 42]},
		bank_right: {d1: [12, 41], d2: [12, 43]},
		rear_view: {d1: [25, 42], d2: [25, 44]},
		drop_bomb: {d1: [26, 43], d2: [26, 45]},
		automap: {d1: [27, 28], d2: [50, 51]},
		cycle_primary: {d1: [44, 46], d2: [28, 47]},
		cycle_secondary: {d1: [45, 47], d2: [29, 48]},
		afterburner: {d2: [27, 46]},
		headlight: {d2: [30, 49]},
		energy_to_shield: {d2: [52, 53]},
		toggle_bomb: {d2: [54, 55]},
		menu: {d1: [48, 49], d2: [56, 57]},
	};
	// The joystick-only Menu action, shown with the button bindings.
	const MENU_ACTION = {id: 'menu', label: 'Menu', joystickOnly: true};
	const CYCLE_MODES = [
		{id: 'sp', label: 'Singleplayer', flag: 1},
		{id: 'coop', label: 'Multi Coop', flag: 2},
		{id: 'anarchy', label: 'Multi Anarchy', flag: 4},
	];
	// Default PrimaryOrder / SecondaryOrder (weapon.cpp Default*Order), with
	// 255 as the "never autoselect below" sentinel.
	const DEFAULT_PRIMARY_ORDER = {
		d1: [4, 3, 2, 1, 0, 255],
		d2: [9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 255],
	};
	const DEFAULT_SECONDARY_ORDER = {
		d1: [3, 2, 1, 0, 255, 4],
		d2: [9, 8, 4, 3, 1, 5, 0, 255, 7, 6, 2],
	};
	// The primary/secondary order array length for each game, and the number of
	// real weapons (the remaining slot holds the sentinel).
	function orderSize(game) {
		return game === 'd1' ? 6 : 11;
	}
	// The six joystick axes (kconfig.ui-table.cpp) and the native
	// player_config_joystick_index order used by its sensitivity/deadzone menus.
	const JOYSTICK_AXES = [
		{id: 'pitch', label: 'Pitch U/D', slot: 13, def: 1},
		{id: 'turn', label: 'Turn L/R', slot: 15, def: 0},
		{id: 'slideLr', label: 'Slide L/R', slot: 17, def: 255},
		{id: 'slideUd', label: 'Slide U/D', slot: 19, def: 255},
		{id: 'bank', label: 'Bank L/R', slot: 21, def: 255},
		{id: 'throttle', label: 'Throttle', slot: 23, def: 255},
	];
	const JOYSTICK_TUNING = [
		{id: 'turn', label: 'Turn L/R', index: 0, sens: 8, dead: 4, linear: 0, speed: 16},
		{id: 'pitch', label: 'Pitch U/D', index: 1, sens: 8, dead: 4, linear: 0, speed: 16},
		{id: 'slideLr', label: 'Slide L/R', index: 2, sens: 8, dead: 4, linear: 0, speed: 16},
		{id: 'slideUd', label: 'Slide U/D', index: 3, sens: 8, dead: 4, linear: 0, speed: 16},
		{id: 'bank', label: 'Bank L/R', index: 4, sens: 8, dead: 4, linear: 0, speed: 16},
		{id: 'throttle', label: 'Throttle', index: 5, sens: 8, dead: 4, linear: 0, speed: 16},
	];
	const KEYBOARD_SENS_AXES = [
		{id: 'turn', label: 'Turn L/R', key: 'turn'},
		{id: 'pitch', label: 'Pitch U/D', key: 'pitch'},
		{id: 'slideLr', label: 'Slide L/R', key: 'slideLr'},
		{id: 'slideUd', label: 'Slide U/D', key: 'slideUd'},
		{id: 'bank', label: 'Bank L/R', key: 'bank'},
	];
	const MOUSE_SENS_AXES = [
		{id: 'turn', label: 'Turn L/R', slot: 15, def: 0},
		{id: 'pitch', label: 'Pitch U/D', slot: 13, def: 1},
		{id: 'slideLr', label: 'Slide L/R', slot: 17, def: 255},
		{id: 'slideUd', label: 'Slide U/D', slot: 19, def: 255},
		{id: 'bank', label: 'Bank L/R', slot: 21, def: 255},
		{id: 'throttle', label: 'Throttle', slot: 23, def: 255},
	];

	function has(object, key) {
		return Object.prototype.hasOwnProperty.call(object, key);
	}

	function indexFor(action, game) {
		const index = action.index;
		if (typeof index === 'number')
			return index;
		return index && typeof index === 'object' ? index[game] : undefined;
	}

	function mouseFor(action, game) {
		const index = action.mouse;
		if (!action.game || action.game === game)
			return typeof index === 'number' ? index : (index && typeof index === 'object' ? index[game] : undefined);
		return undefined;
	}

	// The KeySettings.Joystick slots for an action, or undefined when that game
	// has no joystick binding for it.
	function joystickSlotsFor(action, game) {
		if (!action)
			return undefined;
		const slots = JOYSTICK_SLOTS[action.id];
		if (!slots)
			return undefined;
		return slots[game];
	}

	function joystickFor(action, game) {
		const slots = joystickSlotsFor(action, game);
		return slots ? slots[0] : undefined;
	}

	function joystickAltFor(action, game) {
		const slots = joystickSlotsFor(action, game);
		return slots ? slots[1] : undefined;
	}

	// Every action that has a joystick binding in either game, including the
	// joystick-only Menu action.
	function joystickActions() {
		return KEY_ACTIONS.concat([MENU_ACTION]).filter(function (a) {
			return !!joystickSlotsFor(a, 'd1') || !!joystickSlotsFor(a, 'd2');
		});
	}

	function actionsFor(game) {
		return KEY_ACTIONS.filter(function (a) { return !a.game || a.game === game; });
	}

	function weaponActions() {
		return WEAPON_ACTIONS.slice();
	}

	function defaultKeys() {
		const keys = {};
		for (const a of ALL_ACTIONS)
			keys[a.id] = a.def || null;
		return keys;
	}

	function defaultAltKeys() {
		const keys = {};
		for (const a of ALL_ACTIONS)
			keys[a.id] = a.defAlt || null;
		return keys;
	}

	function defaultKeyboardSens() {
		const sens = {};
		for (const a of KEYBOARD_SENS_AXES)
			sens[a.key] = 8;
		return sens;
	}

	function defaultMouseSens() {
		const sens = {};
		for (const a of MOUSE_SENS_AXES)
			sens[a.id] = 8;
		return sens;
	}

	function defaultMouseAxes() {
		const axes = {};
		for (const a of MOUSE_SENS_AXES)
			axes[a.id] = a.def;
		return axes;
	}

	function defaultMouseInvert() {
		const invert = {};
		for (const a of MOUSE_SENS_AXES)
			invert[a.id] = false;
		return invert;
	}

	function defaultMouseButtons(game) {
		const buttons = {};
		for (const a of KEY_ACTIONS) {
			if (mouseFor(a, game) === undefined)
				continue;
			// DefaultKeySettings.Mouse binds only the two fire buttons; every
			// other mouse slot (accelerate, slide, bank, rear view, drop bomb,
			// cycles ...) starts unbound like the native table.
			buttons[a.id] = a.id === 'fire_primary' ? 0 : a.id === 'fire_secondary' ? 1 : null;
		}
		return buttons;
	}

	function defaultMouseWeapons() {
		const buttons = {};
		for (const a of WEAPON_ACTIONS)
			buttons[a.id] = null;
		return buttons;
	}

	function defaultJoystickButtons(game) {
		const buttons = {};
		for (const a of joystickActions()) {
			const index = joystickFor(a, game);
			if (index === undefined)
				continue;
			// DefaultKeySettings.Joystick binds buttons 0/1 to the two fire
			// buttons and leaves every other action unbound.
			buttons[a.id] = a.id === 'fire_primary' ? 0 : a.id === 'fire_secondary' ? 1 : null;
		}
		return buttons;
	}

	function defaultJoystickAltButtons(game) {
		const buttons = {};
		for (const a of joystickActions()) {
			if (joystickAltFor(a, game) === undefined)
				continue;
			buttons[a.id] = null;
		}
		return buttons;
	}

	function defaultCycleModes() {
		const modes = {};
		for (const m of CYCLE_MODES)
			modes[m.id] = false;
		return modes;
	}

	function defaultOrder(kind) {
		const table = kind === 'primary' ? DEFAULT_PRIMARY_ORDER : DEFAULT_SECONDARY_ORDER;
		return {d1: table.d1.slice(), d2: table.d2.slice()};
	}

	function defaultJoystickWeapons() {
		const buttons = {};
		for (const a of WEAPON_ACTIONS)
			buttons[a.id] = null;
		return buttons;
	}

	function defaultJoystickAxes() {
		const axes = {};
		for (const a of JOYSTICK_AXES)
			axes[a.id] = a.def;
		return axes;
	}

	function defaultJoystickInvert() {
		const invert = {};
		for (const a of JOYSTICK_AXES)
			invert[a.id] = false;
		return invert;
	}

	function defaultJoystickTuning(field) {
		const values = {};
		for (const a of JOYSTICK_TUNING)
			values[a.id] = a[field];
		return values;
	}

	function defaultMouseOverrun() {
		const overrun = {};
		for (const a of MOUSE_SENS_AXES)
			overrun[a.id] = 0;
		return overrun;
	}

	function defaults() {
		return {
			graphics: {resMode: 'fill', resWidth: 1024, resHeight: 768, aspectX: 3, aspectY: 4,
				texFilter: 'classic', texAnisotropy: false, vsync: false, fps: false, gamma: 0,
				hudMode: 0, cockpit: 0, multiPing: false,
				reticleType: 0, reticleSize: 0, reticleColor: [66, 202, 253, 0],
				alphaEffects: false, dynLightColor: false, movieSmoothing: false},
			audio: {sfxVolume: 8, musicVolume: 8, adlmidi: true, adlmidiChips: 6, adlmidiBank: 31,
				reverseStereo: false, musicType: 1},
			gameplay: {missileView: 1, headlightDefault: true, autoSelect: 0, cycleAutoSelect: false, autoLeveling: true,
				automapFreeFlight: false, persistentDebris: false, prShot: false, noRedundancy: false,
				multiMessages: false, noRankings: false, cloakInvulTimer: false, respawnAnyKey: true,
				escortHotKeys: true, thiefAbsent: false, thiefNoEnergyWeapons: false, movieSubtitles: false,
				bombGauge: true, guidedInBigWindow: false, autosaveInterval: 600,
				mouseLook: defaultCycleModes(), pitchLock: defaultCycleModes(),
				primaryOrder: defaultOrder('primary'), secondaryOrder: defaultOrder('secondary')},
			controls: {mouseEnabled: true, mouseX: 8, mouseY: 8, invertY: false, grab: true, mouseDead: 0,
				mouseFlightSim: false, mouseFSIndicator: true, joystickEnabled: true,
				mouseSens: defaultMouseSens(), mouseAxes: defaultMouseAxes(),
				mouseInvert: defaultMouseInvert(), mouseButtons: defaultMouseButtons('d2'),
				mouseOverrun: defaultMouseOverrun(), mouseWeapons: defaultMouseWeapons(),
				joystickButtons: defaultJoystickButtons('d2'), joystickAltButtons: defaultJoystickAltButtons('d2'),
				joystickWeapons: defaultJoystickWeapons(),
				joystickAxes: defaultJoystickAxes(), joystickInvert: defaultJoystickInvert(),
				joystickSens: defaultJoystickTuning('sens'), joystickDead: defaultJoystickTuning('dead'),
				joystickLinear: defaultJoystickTuning('linear'), joystickSpeed: defaultJoystickTuning('speed'),
				keyboardSens: defaultKeyboardSens(), keys: defaultKeys(), altKeys: defaultAltKeys()},
		};
	}

	function isBindable(code) {
		return typeof code === 'string' && has(SCANCODES, code) && RESERVED_CODES.indexOf(code) < 0;
	}

	function isBindableForAction(action, code, options) {
		if (!isBindable(code))
			return false;
		if (action && action.marker)
			return MARKER_RESERVED_CODES.indexOf(code) < 0;
		// The D2 marker handler consumes F4 before the binding table runs, so
		// ordinary actions may only take it once the marker has moved away.
		if (code === 'F4' && options && options.markerF4)
			return false;
		return SYSTEM_RESERVED_CODES.indexOf(code) < 0;
	}

	function pick(list, value, fallback) {
		return list.some(function (e) { return e.id === value; }) ? value : fallback;
	}

	function pickValue(list, value, fallback) {
		const v = String(value);
		return list.some(function (e) { return e.value === v; }) ? v : fallback;
	}

	function num(v, lo, hi, fallback) {
		const n = Number(v);
		return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
	}

	// ADLMIDI bank ids outside the linked library's range are unusable; keep a
	// valid stored value, otherwise pick an explicit fallback rather than
	// displaying a bank the synthesizer will never select.
	function adlBank(v, fallback) {
		const n = Number(v);
		return (v !== null && v !== undefined && Number.isInteger(n) && n >= 0 && n <= ADLMIDI_BANK_MAX)
			? n : (fallback === undefined ? ADLMIDI_BANK_DEFAULT : fallback);
	}

	// Greatest common divisor, used to derive a resolution's native aspect pair.
	function gcdNumber(a, b) {
		a = Math.abs(Number(a) || 0);
		b = Math.abs(Number(b) || 0);
		while (b)
			[a, b] = [b, a % b];
		return a || 1;
	}

	function bool(v, fallback) {
		return typeof v === 'boolean' ? v : fallback;
	}

	function buttonValue(v, fallback) {
		if (v === null || v === 255)
			return null;
		const n = Number(v);
		return Number.isInteger(n) && n >= 0 && n <= 15 ? n : fallback;
	}

	function joyButtonValue(v, fallback) {
		if (v === null || v === 255)
			return null;
		const n = Number(v);
		return Number.isInteger(n) && n >= 0 && n <= 254 ? n : fallback;
	}

	function joyValue(v) {
		return v === null || v === undefined ? UNBOUND : v;
	}

	function buttonOrUnbound(v) {
		return v === null || v === undefined ? UNBOUND : v;
	}

	function axisValue(v, fallback) {
		if (v === null || v === 255)
			return 255;
		const n = Number(v);
		return n === 0 || n === 1 || n === 2 ? n : fallback;
	}

	function joyAxisValue(v, fallback) {
		if (v === null || v === 255)
			return 255;
		const n = Number(v);
		return Number.isInteger(n) && n >= 0 && n <= 254 ? n : fallback;
	}

	// A weapon order is a permutation of 0..N-2 plus the 255 sentinel.  An
	// invalid array keeps the game's default so the engine never sees a
	// sequence check_weapon_reorder would reject.
	function orderValue(v, fallback, size) {
		if (!Array.isArray(v) || v.length !== size)
			return fallback.slice();
		const seen = new Set();
		for (const item of v) {
			const n = Number(item);
			if (!Number.isInteger(n) || seen.has(n))
				return fallback.slice();
			seen.add(n);
		}
		for (let i = 0; i < size - 1; i++)
			if (!seen.has(i))
				return fallback.slice();
		if (!seen.has(255) || seen.size !== size)
			return fallback.slice();
		return v.map(function (item) { return Number(item); });
	}

	function cycleValue(v, fallback) {
		const out = {};
		const given = v && typeof v === 'object' ? v : {};
		for (const m of CYCLE_MODES)
			out[m.id] = has(given, m.id) ? bool(given[m.id], fallback[m.id]) : fallback[m.id];
		return out;
	}

	// Deeply coerce arbitrary data into a complete, valid settings object.
	// `game` disambiguates F4: Descent 1 never has the marker handler, so it is
	// free there even though the shared defaults name F4 as the D2 marker.
	function sanitize(raw, game) {
		const d = defaults();
		const r = raw && typeof raw === 'object' ? raw : {};
		const g = r.graphics || {}, a = r.audio || {}, p = r.gameplay || {}, c = r.controls || {};

		const keys = defaultKeys();
		const altKeys = defaultAltKeys();
		const used = new Set();
		const explicit = new Set();
		const givenKeys = c.keys && typeof c.keys === 'object' ? c.keys : null;
		const markerF4 = game === 'd1' ? false :
			(!givenKeys || !has(givenKeys, 'marker') ? true : givenKeys.marker === 'F4');
		for (const pair of [['keys', keys], ['altKeys', altKeys]]) {
			const prop = pair[0], map = pair[1];
			const given = c[prop] && typeof c[prop] === 'object' ? c[prop] : null;
			if (!given)
				continue;
			for (const act of ALL_ACTIONS) {
				if (!has(given, act.id))
					continue;
				const v = given[act.id];
				if (v === null || v === undefined) {
					map[act.id] = null;
					explicit.add(prop + ':' + act.id);
				} else if (isBindableForAction(act, v, {markerF4: markerF4}) && !used.has(v)) {
					map[act.id] = v;
					used.add(v);
					explicit.add(prop + ':' + act.id);
				}
				// An invalid, reserved-for-this-action or already-taken code
				// leaves the action's default.
			}
		}
		for (const pair of [['keys', keys], ['altKeys', altKeys]]) {
			const prop = pair[0], map = pair[1];
			for (const act of ALL_ACTIONS) {
				const v = map[act.id];
				if (v && !explicit.has(prop + ':' + act.id) && used.has(v))
					map[act.id] = null;
			}
		}
		// Toggle Bomb has a single keyboard slot in kconfig.ui-table.cpp (no
		// toggle_bomb_2 entry), so an alternate binding would be ignored by the
		// engine; drop any stored/imported one.
		for (const act of ALL_ACTIONS) {
			if (act.singleSlot)
				altKeys[act.id] = null;
		}
		// D2's marker handler consumes F4 before the binding table.  If the
		// sanitised marker still occupies F4, no ordinary action may share it.
		if (game !== 'd1' && keys.marker === 'F4') {
			for (const act of ALL_ACTIONS) {
				if (act.marker)
					continue;
				if (keys[act.id] === 'F4')
					keys[act.id] = null;
				if (altKeys[act.id] === 'F4')
					altKeys[act.id] = null;
			}
		}

		const sens = defaultKeyboardSens();
		if (c.keyboardSens && typeof c.keyboardSens === 'object') {
			for (const axis of KEYBOARD_SENS_AXES) {
				if (has(c.keyboardSens, axis.key))
					sens[axis.key] = num(c.keyboardSens[axis.key], 0, 16, sens[axis.key]);
			}
		}
		const mouseSens = defaultMouseSens();
		if (c.mouseSens && typeof c.mouseSens === 'object') {
			for (const axis of MOUSE_SENS_AXES) {
				if (has(c.mouseSens, axis.id))
					mouseSens[axis.id] = num(c.mouseSens[axis.id], 0, 16, mouseSens[axis.id]);
			}
		}
		// Keep mouseX/mouseY in step with the turn/pitch mouse sensitivity so a
		// settings file written by an older shell still round-trips.
		if (!has(c.mouseSens || {}, 'turn') && has(c, 'mouseX'))
			mouseSens.turn = num(c.mouseX, 0, 16, mouseSens.turn);
		if (!has(c.mouseSens || {}, 'pitch') && has(c, 'mouseY'))
			mouseSens.pitch = num(c.mouseY, 0, 16, mouseSens.pitch);

		const mouseAxes = defaultMouseAxes();
		if (c.mouseAxes && typeof c.mouseAxes === 'object') {
			for (const axis of MOUSE_SENS_AXES) {
				if (has(c.mouseAxes, axis.id))
					mouseAxes[axis.id] = axisValue(c.mouseAxes[axis.id], mouseAxes[axis.id]);
			}
		}
		const mouseInvert = defaultMouseInvert();
		const invertGiven = c.mouseInvert && typeof c.mouseInvert === 'object' ? c.mouseInvert : {};
		for (const axis of MOUSE_SENS_AXES) {
			if (has(invertGiven, axis.id))
				mouseInvert[axis.id] = bool(invertGiven[axis.id], mouseInvert[axis.id]);
			else if (axis.id === 'pitch' && has(c, 'invertY'))
				mouseInvert.pitch = bool(c.invertY, mouseInvert.pitch);
		}
		const mouseButtons = defaultMouseButtons('d2');
		const buttonGiven = c.mouseButtons && typeof c.mouseButtons === 'object' ? c.mouseButtons : {};
		for (const act of ALL_ACTIONS) {
			if (mouseFor(act, 'd1') === undefined && mouseFor(act, 'd2') === undefined)
				continue;
			const fallback = has(defaultMouseButtons('d2'), act.id) ? defaultMouseButtons('d2')[act.id] : null;
			if (has(buttonGiven, act.id))
				mouseButtons[act.id] = buttonValue(buttonGiven[act.id], fallback);
		}
		const mouseOverrun = defaultMouseOverrun();
		const overrunGiven = c.mouseOverrun && typeof c.mouseOverrun === 'object' ? c.mouseOverrun : {};
		for (const axis of MOUSE_SENS_AXES) {
			if (has(overrunGiven, axis.id))
				mouseOverrun[axis.id] = num(overrunGiven[axis.id], 0, 16, mouseOverrun[axis.id]);
		}
		const mouseWeapons = defaultMouseWeapons();
		const mouseWeaponsGiven = c.mouseWeapons && typeof c.mouseWeapons === 'object' ? c.mouseWeapons : {};
		for (const a of WEAPON_ACTIONS) {
			if (has(mouseWeaponsGiven, a.id))
				mouseWeapons[a.id] = buttonValue(mouseWeaponsGiven[a.id], null);
		}
		const joystickButtons = defaultJoystickButtons('d2');
		const joyButtonGiven = c.joystickButtons && typeof c.joystickButtons === 'object' ? c.joystickButtons : {};
		for (const act of joystickActions()) {
			const d1 = joystickFor(act, 'd1'), d2 = joystickFor(act, 'd2');
			if (d1 === undefined && d2 === undefined)
				continue;
			const fallback = has(defaultJoystickButtons('d2'), act.id) ? defaultJoystickButtons('d2')[act.id] : null;
			if (has(joyButtonGiven, act.id))
				joystickButtons[act.id] = joyButtonValue(joyButtonGiven[act.id], fallback);
		}
		const joystickAltButtons = defaultJoystickAltButtons('d2');
		const joyAltGiven = c.joystickAltButtons && typeof c.joystickAltButtons === 'object' ? c.joystickAltButtons : {};
		for (const act of joystickActions()) {
			if (joystickAltFor(act, 'd1') === undefined && joystickAltFor(act, 'd2') === undefined)
				continue;
			if (has(joyAltGiven, act.id))
				joystickAltButtons[act.id] = joyButtonValue(joyAltGiven[act.id], null);
		}
		const joystickWeapons = defaultJoystickWeapons();
		const joyWeaponsGiven = c.joystickWeapons && typeof c.joystickWeapons === 'object' ? c.joystickWeapons : {};
		for (const a of WEAPON_ACTIONS) {
			if (has(joyWeaponsGiven, a.id))
				joystickWeapons[a.id] = joyButtonValue(joyWeaponsGiven[a.id], null);
		}
		const joystickAxes = defaultJoystickAxes();
		const joyAxesGiven = c.joystickAxes && typeof c.joystickAxes === 'object' ? c.joystickAxes : {};
		for (const axis of JOYSTICK_AXES) {
			if (has(joyAxesGiven, axis.id))
				joystickAxes[axis.id] = joyAxisValue(joyAxesGiven[axis.id], joystickAxes[axis.id]);
		}
		const joystickInvert = defaultJoystickInvert();
		const joyInvertGiven = c.joystickInvert && typeof c.joystickInvert === 'object' ? c.joystickInvert : {};
		for (const axis of JOYSTICK_AXES) {
			if (has(joyInvertGiven, axis.id))
				joystickInvert[axis.id] = bool(joyInvertGiven[axis.id], joystickInvert[axis.id]);
		}
		const joystickTuning = {};
		for (const field of ['joystickSens', 'joystickDead', 'joystickLinear', 'joystickSpeed']) {
			const values = defaultJoystickTuning(field.slice(8).toLowerCase());
			const given = c[field] && typeof c[field] === 'object' ? c[field] : {};
			for (const axis of JOYSTICK_TUNING) {
				if (has(given, axis.id))
					values[axis.id] = num(given[axis.id], 0, 16, values[axis.id]);
			}
			joystickTuning[field] = values;
		}

		const color = Array.isArray(g.reticleColor) ? g.reticleColor : d.graphics.reticleColor;
		const reticleColor = [0, 1, 2, 3].map(function (i) {
			return num(color[i], 0, 255, d.graphics.reticleColor[i]);
		});
		// Older web builds folded anisotropy into a fourth "Anisotropic" filter
		// choice.  Read that as Smooth plus the separate anisotropy flag.
		const legacyAnisotropy = g.texFilter === 'anisotropic';
		const texFilter = legacyAnisotropy ? 'linear' : pick(TEXTURE_FILTERS, g.texFilter, d.graphics.texFilter);
		const texAnisotropy = has(g, 'texAnisotropy') ? bool(g.texAnisotropy, d.graphics.texAnisotropy) : legacyAnisotropy;
		// A profile saved before the modal exposed the aspect fields keeps the
		// shape of its selected mode instead of falling back to 4:3.
		const resMode = pick(RESOLUTIONS, g.resMode, d.graphics.resMode);
		const resWidth = num(g.resWidth, 320, 4096, d.graphics.resWidth);
		const resHeight = num(g.resHeight, 200, 4096, d.graphics.resHeight);
		let aspectX = d.graphics.aspectX, aspectY = d.graphics.aspectY;
		const modeRes = resMode === 'custom' ? {w: resWidth, h: resHeight} : resolution(resMode);
		if (modeRes) {
			const div = gcdNumber(modeRes.w, modeRes.h);
			aspectY = Math.min(255, Math.max(1, modeRes.w / div));
			aspectX = Math.min(255, Math.max(1, modeRes.h / div));
		}

		return {
			graphics: {
				resMode: resMode,
				resWidth: resWidth,
				resHeight: resHeight,
				aspectX: num(g.aspectX, 1, 255, aspectX),
				aspectY: num(g.aspectY, 1, 255, aspectY),
				texFilter: texFilter,
				texAnisotropy: texAnisotropy,
				vsync: bool(g.vsync, d.graphics.vsync),
				fps: bool(g.fps, d.graphics.fps),
				gamma: num(g.gamma, 0, 16, d.graphics.gamma),
				hudMode: num(g.hudMode, 0, 3, d.graphics.hudMode),
				cockpit: num(g.cockpit, 0, 3, d.graphics.cockpit),
				multiPing: bool(g.multiPing, d.graphics.multiPing),
				reticleType: num(g.reticleType, 0, 8, d.graphics.reticleType),
				reticleSize: num(g.reticleSize, 0, 4, d.graphics.reticleSize),
				reticleColor: reticleColor,
				alphaEffects: bool(g.alphaEffects, d.graphics.alphaEffects),
				dynLightColor: bool(g.dynLightColor, d.graphics.dynLightColor),
				movieSmoothing: bool(g.movieSmoothing, d.graphics.movieSmoothing),
			},
			audio: {
				sfxVolume: num(a.sfxVolume, 0, 8, d.audio.sfxVolume),
				musicVolume: num(a.musicVolume, 0, 8, d.audio.musicVolume),
				adlmidi: bool(a.adlmidi, d.audio.adlmidi),
				// libADLMIDI defaults; the native config stores these as plain
				// integers, so bound them to a range the synthesizer accepts.
				adlmidiChips: num(a.adlmidiChips, 1, 100, d.audio.adlmidiChips),
				adlmidiBank: adlBank(a.adlmidiBank, d.audio.adlmidiBank),
				reverseStereo: bool(a.reverseStereo, d.audio.reverseStereo),
				musicType: num(a.musicType, 0, 1, d.audio.musicType),
			},
			gameplay: {
				missileView: num(p.missileView, 0, 2, d.gameplay.missileView),
				headlightDefault: bool(p.headlightDefault, d.gameplay.headlightDefault),
				autoSelect: num(p.autoSelect, 0, 2, d.gameplay.autoSelect),
				cycleAutoSelect: bool(p.cycleAutoSelect, d.gameplay.cycleAutoSelect),
				autoLeveling: bool(p.autoLeveling, d.gameplay.autoLeveling),
				automapFreeFlight: bool(p.automapFreeFlight, d.gameplay.automapFreeFlight),
				persistentDebris: bool(p.persistentDebris, d.gameplay.persistentDebris),
				prShot: bool(p.prShot, d.gameplay.prShot),
				noRedundancy: bool(p.noRedundancy, d.gameplay.noRedundancy),
				multiMessages: bool(p.multiMessages, d.gameplay.multiMessages),
				noRankings: bool(p.noRankings, d.gameplay.noRankings),
				cloakInvulTimer: bool(p.cloakInvulTimer, d.gameplay.cloakInvulTimer),
				respawnAnyKey: bool(p.respawnAnyKey, d.gameplay.respawnAnyKey),
				escortHotKeys: bool(p.escortHotKeys, d.gameplay.escortHotKeys),
				thiefAbsent: bool(p.thiefAbsent, d.gameplay.thiefAbsent),
				thiefNoEnergyWeapons: bool(p.thiefNoEnergyWeapons, d.gameplay.thiefNoEnergyWeapons),
				movieSubtitles: bool(p.movieSubtitles, d.gameplay.movieSubtitles),
				bombGauge: bool(p.bombGauge, d.gameplay.bombGauge),
				guidedInBigWindow: bool(p.guidedInBigWindow, d.gameplay.guidedInBigWindow),
				autosaveInterval: num(p.autosaveInterval, 0, 65535, d.gameplay.autosaveInterval),
				mouseLook: cycleValue(p.mouseLook, d.gameplay.mouseLook),
				pitchLock: cycleValue(p.pitchLock, d.gameplay.pitchLock),
				primaryOrder: {
					d1: orderValue(p.primaryOrder && p.primaryOrder.d1, d.gameplay.primaryOrder.d1, orderSize('d1')),
					d2: orderValue(p.primaryOrder && p.primaryOrder.d2, d.gameplay.primaryOrder.d2, orderSize('d2')),
				},
				secondaryOrder: {
					d1: orderValue(p.secondaryOrder && p.secondaryOrder.d1, d.gameplay.secondaryOrder.d1, orderSize('d1')),
					d2: orderValue(p.secondaryOrder && p.secondaryOrder.d2, d.gameplay.secondaryOrder.d2, orderSize('d2')),
				},
			},
			controls: {
				mouseEnabled: bool(c.mouseEnabled, d.controls.mouseEnabled),
				mouseX: mouseSens.turn,
				mouseY: mouseSens.pitch,
				invertY: mouseInvert.pitch,
				grab: bool(c.grab, d.controls.grab),
				mouseDead: num(c.mouseDead, 0, 16, d.controls.mouseDead),
				mouseFlightSim: bool(c.mouseFlightSim, d.controls.mouseFlightSim),
				mouseFSIndicator: bool(c.mouseFSIndicator, d.controls.mouseFSIndicator),
				joystickEnabled: bool(c.joystickEnabled, d.controls.joystickEnabled),
				mouseSens: mouseSens,
				mouseAxes: mouseAxes,
				mouseInvert: mouseInvert,
				mouseButtons: mouseButtons,
				mouseOverrun: mouseOverrun,
				mouseWeapons: mouseWeapons,
				joystickButtons: joystickButtons,
				joystickAltButtons: joystickAltButtons,
				joystickWeapons: joystickWeapons,
				joystickAxes: joystickAxes,
				joystickInvert: joystickInvert,
				joystickSens: joystickTuning.joystickSens,
				joystickDead: joystickTuning.joystickDead,
				joystickLinear: joystickTuning.joystickLinear,
				joystickSpeed: joystickTuning.joystickSpeed,
				keyboardSens: sens,
				keys: keys,
				altKeys: altKeys,
			},
		};
	}

	function load(store, game) {
		try {
			return sanitize(JSON.parse(store.getItem(STORAGE_KEY)), game);
		} catch (e) {
			return defaults();
		}
	}

	function save(store, settings, game) {
		const clean = sanitize(settings, game);
		store.setItem(STORAGE_KEY, JSON.stringify(clean));
		return clean;
	}

	/*
	 * Bind `code` to action `id`.  `alt` selects the second keyboard slot.
	 * Rejects reserved/unknown codes and unbinds the code from whichever other
	 * action/slot held it so a key never drives two controls.  Returns the
	 * action that was displaced, or null.
	 */
	function rebind(settings, id, code, alt, game) {
		const action = ALL_ACTIONS.find(function (a) { return a.id === id; });
		if (!action)
			return {ok: false, displaced: null};
		// Actions with a single native keyboard slot (Toggle Bomb) cannot take
		// an alternate binding.
		if (alt && action.singleSlot)
			return {ok: false, displaced: null};
		const markerF4 = game === 'd1' ? false : settings.controls.keys.marker === 'F4';
		if (code !== null && !isBindableForAction(action, code, {markerF4: markerF4}))
			return {ok: false, displaced: null};
		const keys = settings.controls.keys, altKeys = settings.controls.altKeys;
		let displaced = null;
		if (code !== null) {
			for (const pair of [['first', keys], ['second', altKeys]]) {
				for (const a of ALL_ACTIONS) {
					if (pair[1][a.id] === code) {
						if (a.id === id && (pair[0] === 'second') === !!alt)
							continue;
						pair[1][a.id] = null;
						displaced = a.id;
					}
				}
			}
		}
		(alt ? altKeys : keys)[id] = code || null;
		return {ok: true, displaced: displaced};
	}

	function clearAction(settings, id) {
		if (!ALL_ACTIONS.some(function (a) { return a.id === id; }))
			return false;
		settings.controls.keys[id] = null;
		settings.controls.altKeys[id] = null;
		return true;
	}

	function resetKeys(settings) {
		settings.controls.keys = defaultKeys();
		settings.controls.altKeys = defaultAltKeys();
		return settings;
	}

	function resetAll(store) {
		return save(store, defaults());
	}

	function resolution(mode) {
		const m = /^(\d+)x(\d+)$/.exec(mode);
		return m ? {w: Number(m[1]), h: Number(m[2])} : null;
	}

	// The fixed resolution the settings describe, or null for the two automatic
	// modes.  A custom pair is used as-is, like the native resolution menu.
	function resolutionValues(settings) {
		const g = settings.graphics;
		if (g.resMode === 'custom')
			return {w: g.resWidth, h: g.resHeight};
		return resolution(g.resMode);
	}

	/*
	 * Deep-merge a partial patch (an imported descent.cfg, .plx or .plr, or a
	 * bundle's settings JSON) over the current settings, then validate the
	 * result.  Null bindings are meaningful (explicitly unbound) and are kept.
	 */
	function merge(base, patch, game) {
		const out = sanitize(base, game);
		const p = patch && typeof patch === 'object' ? patch : {};
		for (const section of ['graphics', 'audio', 'gameplay']) {
			if (!p[section] || typeof p[section] !== 'object')
				continue;
			for (const key of Object.keys(out[section])) {
				if (!has(p[section], key))
					continue;
				if ((key === 'mouseLook' || key === 'pitchLock' || key === 'primaryOrder' || key === 'secondaryOrder') &&
					p[section][key] && typeof p[section][key] === 'object') {
					// Merge the per-mode/per-game subkeys so a partial patch
					// never resets a mode or the other game's order.
					out[section][key] = out[section][key] || {};
					for (const sub of Object.keys(p[section][key]))
						out[section][key][sub] = p[section][key][sub];
					continue;
				}
				out[section][key] = p[section][key];
			}
		}
		if (p.controls && typeof p.controls === 'object') {
			for (const key of ['mouseEnabled', 'mouseX', 'mouseY', 'invertY', 'grab', 'mouseDead', 'mouseFlightSim',
				'mouseFSIndicator', 'joystickEnabled']) {
				if (has(p.controls, key))
					out.controls[key] = p.controls[key];
			}
			for (const map of ['keyboardSens', 'mouseSens', 'mouseAxes', 'mouseInvert', 'mouseButtons', 'mouseOverrun',
				'mouseWeapons', 'joystickButtons', 'joystickAltButtons', 'joystickWeapons', 'joystickAxes', 'joystickInvert',
				'joystickSens', 'joystickDead', 'joystickLinear', 'joystickSpeed']) {
				if (!p.controls[map] || typeof p.controls[map] !== 'object')
					continue;
				out.controls[map] = out.controls[map] || {};
				for (const key of Object.keys(p.controls[map]))
					out.controls[map][key] = p.controls[map][key];
			}
			// Imported bindings win over defaults: clear a default that collides
			// with a key the patch assigns, then copy the patch in.
			const patchKeys = p.controls.keys && typeof p.controls.keys === 'object' ? p.controls.keys : null;
			const patchAlt = p.controls.altKeys && typeof p.controls.altKeys === 'object' ? p.controls.altKeys : null;
			if (patchKeys || patchAlt) {
				const codes = new Set();
				for (const map of [patchKeys, patchAlt]) {
					if (!map)
						continue;
					for (const v of Object.values(map))
						if (typeof v === 'string')
							codes.add(v);
				}
				for (const which of ['keys', 'altKeys']) {
					const patch = which === 'keys' ? patchKeys : patchAlt;
					for (const act of ALL_ACTIONS) {
						const current = out.controls[which][act.id];
						const assigned = patch && has(patch, act.id) ? patch[act.id] : undefined;
						if (current && codes.has(current) && assigned !== current)
							out.controls[which][act.id] = null;
					}
				}
				if (patchKeys) {
					for (const key of Object.keys(patchKeys))
						out.controls.keys[key] = patchKeys[key];
				}
				if (patchAlt) {
					for (const key of Object.keys(patchAlt))
						out.controls.altKeys[key] = patchAlt[key];
				}
			}
		}
		return sanitize(out, game);
	}

	/*
	 * Flat numeric payload read by dxx_web_setting_int().  `kb<index>` holds the
	 * Descent scancode for a Keyboard slot (0xff = unbound); `wsb<slot>` holds one
	 * for a KeySettingsRebirth weapon slot.  `mb<index>`, `ma<index>` and
	 * `mi<index>` carry Mouse button/axis/invert values.  D2-only options are
	 * emitted for D2.
	 */
	function toEngine(settings, game) {
		const s = sanitize(settings, game);
		const res = resolutionValues(s);
		const scancode = function (code) { return code ? SCANCODES[code] : UNBOUND; };
		// The native reticle sliders store 0-32; the shell's colour picker and
		// slider use 0-255 like CSS, so convert at the engine boundary.
		const reticle = s.graphics.reticleColor.map(function (v) {
			return Math.round(v * 32 / 255);
		});
		const out = {
			resMode: res ? 2 : (s.graphics.resMode === '43' ? 1 : 0),
			resX: res ? res.w : 1024,
			resY: res ? res.h : 768,
			aspectX: s.graphics.aspectX,
			aspectY: s.graphics.aspectY,
			texFilter: {classic: 0, upscale: 1, linear: 2}[s.graphics.texFilter],
			texAnisotropy: s.graphics.texAnisotropy ? 1 : 0,
			vsync: s.graphics.vsync ? 1 : 0,
			fps: s.graphics.fps ? 1 : 0,
			gamma: s.graphics.gamma,
			hudMode: s.graphics.hudMode,
			cockpit: s.graphics.cockpit,
			hudPing: s.graphics.multiPing ? 1 : 0,
			reticleType: s.graphics.reticleType,
			reticleSize: s.graphics.reticleSize,
			reticleR: reticle[0],
			reticleG: reticle[1],
			reticleB: reticle[2],
			reticleA: reticle[3],
			sfxVolume: s.audio.sfxVolume,
			musicVolume: s.audio.musicVolume,
			adlmidi: s.audio.adlmidi ? 1 : 0,
			adlmidiChips: s.audio.adlmidiChips,
			adlmidiBank: s.audio.adlmidiBank,
			reverseStereo: s.audio.reverseStereo ? 1 : 0,
			musicType: s.audio.musicType,
			movieSmoothing: s.graphics.movieSmoothing ? 1 : 0,
			grab: s.controls.grab ? 1 : 0,
			mouseEnabled: s.controls.mouseEnabled ? 1 : 0,
			mouseFlightSim: s.controls.mouseFlightSim ? 1 : 0,
			mouseFSIndicator: s.controls.mouseFSIndicator ? 1 : 0,
			mouseX: s.controls.mouseSens.turn,
			mouseY: s.controls.mouseSens.pitch,
			invertY: s.controls.mouseInvert.pitch ? 1 : 0,
			mouseDead: s.controls.mouseDead,
			mouseSensTurn: s.controls.mouseSens.turn,
			mouseSensPitch: s.controls.mouseSens.pitch,
			mouseSensSlideLr: s.controls.mouseSens.slideLr,
			mouseSensSlideUd: s.controls.mouseSens.slideUd,
			mouseSensBank: s.controls.mouseSens.bank,
			mouseSensThrottle: s.controls.mouseSens.throttle,
			invertPitch: s.controls.mouseInvert.pitch ? 1 : 0,
			invertTurn: s.controls.mouseInvert.turn ? 1 : 0,
			invertSlideLr: s.controls.mouseInvert.slideLr ? 1 : 0,
			invertSlideUd: s.controls.mouseInvert.slideUd ? 1 : 0,
			invertBank: s.controls.mouseInvert.bank ? 1 : 0,
			invertThrottle: s.controls.mouseInvert.throttle ? 1 : 0,
			kbSensTurn: s.controls.keyboardSens.turn,
			kbSensPitch: s.controls.keyboardSens.pitch,
			kbSensSlideLr: s.controls.keyboardSens.slideLr,
			kbSensSlideUd: s.controls.keyboardSens.slideUd,
			kbSensBank: s.controls.keyboardSens.bank,
			autoSelect: s.gameplay.autoSelect,
			cycleAutoSelect: s.gameplay.cycleAutoSelect ? 1 : 0,
			autoLeveling: s.gameplay.autoLeveling ? 1 : 0,
			alphaEffects: s.graphics.alphaEffects ? 1 : 0,
			dynLightColor: s.graphics.dynLightColor ? 1 : 0,
			automapFreeFlight: s.gameplay.automapFreeFlight ? 1 : 0,
			persistentDebris: s.gameplay.persistentDebris ? 1 : 0,
			prShot: s.gameplay.prShot ? 1 : 0,
			noRedundancy: s.gameplay.noRedundancy ? 1 : 0,
			multiMessages: s.gameplay.multiMessages ? 1 : 0,
			noRankings: s.gameplay.noRankings ? 1 : 0,
			cloakInvulTimer: s.gameplay.cloakInvulTimer ? 1 : 0,
			respawnMode: s.gameplay.respawnAnyKey ? 0 : 1,
			escortHotKeys: s.gameplay.escortHotKeys ? 1 : 0,
			thiefAbsent: s.gameplay.thiefAbsent ? 1 : 0,
			thiefNoEnergyWeapons: s.gameplay.thiefNoEnergyWeapons ? 1 : 0,
			movieSubtitles: s.gameplay.movieSubtitles ? 1 : 0,
			bombGauge: s.gameplay.bombGauge ? 1 : 0,
			guidedInBigWindow: s.gameplay.guidedInBigWindow ? 1 : 0,
			autosaveInterval: s.gameplay.autosaveInterval,
			mouseLook: CYCLE_MODES.reduce(function (mask, m) { return mask | (s.gameplay.mouseLook[m.id] ? m.flag : 0); }, 0),
			pitchLock: CYCLE_MODES.reduce(function (mask, m) { return mask | (s.gameplay.pitchLock[m.id] ? m.flag : 0); }, 0),
			joystickEnabled: s.controls.joystickEnabled ? 1 : 0,
		};
		const order = game === 'd1' ? 'd1' : 'd2';
		s.gameplay.primaryOrder[order].forEach(function (value, i) { out['po' + i] = value; });
		s.gameplay.secondaryOrder[order].forEach(function (value, i) { out['so' + i] = value; });
		if (game === 'd2') {
			out.missileView = s.gameplay.missileView;
			out.headlightDefault = s.gameplay.headlightDefault ? 1 : 0;
		}
		for (const a of actionsFor(game)) {
			const code = s.controls.keys[a.id], alt = s.controls.altKeys[a.id];
			if (a.marker) {
				out.markerKey = scancode(code);
				continue;
			}
			const index = indexFor(a, game);
			if (index === undefined)
				continue;
			out['kb' + index] = scancode(code);
			if (!a.singleSlot)
				out['kb' + (index + 1)] = scancode(alt);
		}
		for (const a of weaponActions()) {
			const code = s.controls.keys[a.id];
			out['wsb' + a.slot] = scancode(code);
			out['wsj' + (a.slot + 1)] = joyValue(s.controls.joystickWeapons[a.id]);
			out['wsm' + (a.slot + 2)] = buttonOrUnbound(s.controls.mouseWeapons[a.id]);
		}
		for (const axis of MOUSE_SENS_AXES) {
			out['ma' + axis.slot] = s.controls.mouseAxes[axis.id];
			out['mi' + (axis.slot + 1)] = s.controls.mouseInvert[axis.id] ? 1 : 0;
			out['mo' + MOUSE_SENS_AXES.indexOf(axis)] = s.controls.mouseOverrun[axis.id];
		}
		for (const a of KEY_ACTIONS) {
			const index = mouseFor(a, game);
			if (index === undefined)
				continue;
			const value = s.controls.mouseButtons[a.id];
			out['mb' + index] = value === null || value === undefined ? UNBOUND : value;
		}
		for (const a of joystickActions()) {
			const index = joystickFor(a, game);
			if (index === undefined)
				continue;
			out['jb' + index] = joyValue(s.controls.joystickButtons[a.id]);
		}
		for (const a of joystickActions()) {
			const slot = joystickAltFor(a, game);
			if (slot === undefined)
				continue;
			out['jb' + slot] = joyValue(s.controls.joystickAltButtons[a.id]);
		}
		for (const axis of JOYSTICK_AXES) {
			out['ja' + axis.slot] = s.controls.joystickAxes[axis.id];
			out['ji' + (axis.slot + 1)] = s.controls.joystickInvert[axis.id] ? 1 : 0;
		}
		for (const axis of JOYSTICK_TUNING) {
			out['jsSens' + axis.index] = s.controls.joystickSens[axis.id];
			out['jsDead' + axis.index] = s.controls.joystickDead[axis.id];
			out['jsLinear' + axis.index] = s.controls.joystickLinear[axis.id];
			out['jsSpeed' + axis.index] = s.controls.joystickSpeed[axis.id];
		}
		return out;
	}

	/* ---- pilot data export / import (browser IDBFS) ---- */

	// The user directory the engine mounts at /home/web (contrib/emscripten/pre.js).
	// IDBFS names its database after the mount point, so every game's files share
	// the `/home/web` database and are keyed by their full path.
	const IDBFS_ROOT = '/home/web';
	const PILOT_DIRS = {d1: IDBFS_ROOT + '/.d1x-rebirth', d2: IDBFS_ROOT + '/.d2x-rebirth'};
	const IDBFS_STORE = 'FILE_DATA';
	// Emscripten IDBFS opens its database at version 21 and stores Date
	// timestamps (contrib/emscripten/pre.js documents the same layout).
	const IDBFS_VERSION = 21;
	const FILE_MODE = 0o100644;
	const DIR_MODE = 0o040755;
	const MAX_PILOT_BYTES = 2 * MIB;
	const MAX_BUNDLE_BYTES = 8 * MIB;
	const BUNDLE_FORMAT = 'dxx-pilot-bundle';
	const BUNDLE_VERSION = 2;
	const MANIFEST_NAME = 'dxx-pilot.json';
	const PLR_MAGIC = [0x52, 0x4c, 0x50, 0x44];	// "RLPD": SAVE_FILE_ID in little-endian order
	const MAX_MISSIONS = 5000;
	// Sizes from similar/main/playsave.cpp write_player_file and the structs it
	// serializes.  saved_game_sw is 174 bytes (name[26] + player_rw[116] +
	// eight 32-bit fields), saved ten times; the engine's file-size check
	// subtracts that whole array.
	const D1_SAVED_GAMES_BYTES = 10 * (26 + 116 + 8 * 4);
	const D1_KEYBOARD_BYTES = 50;
	const D1_JOYSTICK_BYTES = 50;
	const D1_OBSOLETE_MAP_BYTES = 3 * 50;
	const D1_MOUSE_BYTES = 50;
	const D1_CYBERMAN_BYTES = 50;
	const D2_KEYBOARD_BYTES = 60;
	const D2_JOYSTICK_BYTES = 60;
	const D2_OBSOLETE_MAP_BYTES = 3 * 60;
	const D2_MOUSE_BYTES = 60;
	const D2_CYBERMAN_BYTES = 60;
	const D2_WINJOY_BYTES = 60;
	const D1_V8_SIZES = [
		{size: 2212, macros: 25, skip: 0},
		{size: 2252, macros: 35, skip: 0},
		{size: 2220, macros: 25, skip: 8},
		{size: 2260, macros: 35, skip: 8},
	];

	function gameDir(game) {
		const dir = PILOT_DIRS[game];
		if (!dir)
			throw new Error('Unknown game for pilot data: ' + game);
		return dir;
	}

	// The engine names pilot files after a lower-case callsign using a-z 0-9 _ -.
	function pilotFileBase(callsign) {
		return String(callsign || '').toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 20) || 'pilot';
	}

	// A callsign the shell accepts (2..20 printable characters once trimmed).
	function callsignValue(raw) {
		const name = String(raw || '').replace(/[^\x20-\x7e]/g, '').trim();
		return name.length >= 2 && name.length <= 20 ? name : null;
	}

	function bytesOf(input) {
		if (input instanceof Uint8Array)
			return input;
		if (ArrayBuffer.isView(input))
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		if (Object.prototype.toString.call(input) === '[object ArrayBuffer]')
			return new Uint8Array(input);
		return null;
	}

	function storedBytes(contents) {
		const direct = bytesOf(contents);
		if (direct)
			return direct;
		// IDBFS keeps contents as a Uint8Array, but a hand-built record may hold base64 text.
		if (typeof contents === 'string') {
			try {
				const bin = typeof atob === 'function' ? atob(contents) : null;
				if (bin !== null) {
					const out = new Uint8Array(bin.length);
					for (let i = 0; i < bin.length; i++)
						out[i] = bin.charCodeAt(i);
					return out;
				}
			} catch (e) { /* not base64 */ }
		}
		return null;
	}

	function openIdb(indexedDBImpl, dir, create) {
		return new Promise(function (resolve, reject) {
			if (!indexedDBImpl)
				return reject(new Error('Browser storage is unavailable, so pilot data cannot be read or written.'));
			let request;
			try {
				request = indexedDBImpl.open(dir, IDBFS_VERSION);
			} catch (e) {
				return reject(e);
			}
			request.onupgradeneeded = function (event) {
				if (!create) {
					// The database does not exist yet (the engine has not run in
					// this browser).  Report "no data" rather than treating the
					// unavoidable upgrade abort as a storage failure.
					try { request.transaction.abort(); } catch (e) { /* already aborting */ }
					resolve(null);
					return;
				}
				const db = request.result;
				const oldVersion = event && typeof event.oldVersion === 'number' ? event.oldVersion : 0;
				const store = db.objectStoreNames.contains(IDBFS_STORE)
					? request.transaction.objectStore(IDBFS_STORE) : db.createObjectStore(IDBFS_STORE);
				// Emscripten IDBFS has always used version 21.  A lower version
				// cannot be a real engine database (an older experimental shell
				// created version 1 with numeric timestamps that the runtime's
				// reconcile would throw on), so discard its records rather than
				// carrying an unreadable mix into the upgraded database.
				if (oldVersion > 0 && oldVersion < IDBFS_VERSION)
					store.clear();
				// Match Emscripten's IDBFS schema so a database seeded before the
				// engine ever ran reads back unchanged.
				if (store.indexNames && !store.indexNames.contains('timestamp'))
					store.createIndex('timestamp', 'timestamp', {unique: false});
			};
			request.onerror = function () { reject(request.error || new Error('IndexedDB could not open ' + dir + '.')); };
			request.onsuccess = function () { resolve(request.result); };
		});
	}

	function closeDb(db) {
		try {
			if (db && db.close)
				db.close();
		} catch (e) { /* already closed */ }
	}

	// Reads one stored file from the IDBFS database that names `dir`.  A missing
	// database (the engine has not run in this browser) reads as null.  A real
	// IndexedDB open/transaction/get failure rejects so callers can report it
	// instead of silently replacing the native profile with defaults.
	function idbfsGet(indexedDBImpl, dir, path) {
		if (!indexedDBImpl)
			return Promise.resolve(null);
		return openIdb(indexedDBImpl, dir, false).then(function (db) {
			if (!db)
				return null;
			return new Promise(function (resolve, reject) {
				if (!db.objectStoreNames || !db.objectStoreNames.contains(IDBFS_STORE)) {
					closeDb(db);
					return resolve(null);
				}
				let tx;
				try {
					tx = db.transaction(IDBFS_STORE, 'readonly');
				} catch (e) {
					closeDb(db);
					return reject(e);
				}
				const request = tx.objectStore(IDBFS_STORE).get(path);
				request.onsuccess = function () {
					const record = request.result;
					resolve(record && record.contents !== undefined ? storedBytes(record.contents) : null);
				};
				request.onerror = function () { reject(request.error || new Error('IndexedDB could not read ' + path + '.')); };
				tx.oncomplete = function () { closeDb(db); };
				tx.onerror = tx.onabort = function () { closeDb(db); };
			});
		});
	}

	// Every ancestor of `path` under the IDBFS root, so the runtime's
	// directories-before-files reconcile can mkdirTree them.
	function parentDirs(path) {
		const out = [];
		let i = String(path).lastIndexOf('/');
		while (i > IDBFS_ROOT.length) {
			out.push(String(path).slice(0, i));
			i = String(path).lastIndexOf('/', i - 1);
		}
		return out;
	}

	/*
	 * Writes and deletes IDBFS file records.  puts: [{path, bytes}]; deletes:
	 * [path].  A database whose FILE_DATA store does not exist yet (the engine
	 * has not run in this browser) is created on demand at IDBFS version 21.
	 * Directory records are written in the same transaction with Date
	 * timestamps, exactly as FS.syncfs(false) would store them.
	 */
	function idbfsPut(indexedDBImpl, dir, puts, deletes, now) {
		return openIdb(indexedDBImpl, dir, true).then(function (db) {
			return new Promise(function (resolve, reject) {
				let tx;
				try {
					tx = db.transaction(IDBFS_STORE, 'readwrite');
				} catch (e) {
					closeDb(db);
					return reject(e);
				}
				const store = tx.objectStore(IDBFS_STORE);
				const stamp = new Date(typeof now === 'number' ? now : Date.now());
				const dirs = new Set();
				for (const put of puts)
					for (const p of parentDirs(put.path))
						dirs.add(p);
				for (const p of dirs)
					store.put({timestamp: stamp, mode: DIR_MODE}, p);
				for (const put of puts)
					store.put({timestamp: stamp, mode: FILE_MODE, contents: put.bytes}, put.path);
				for (const path of deletes)
					store.delete(path);
				tx.oncomplete = function () { closeDb(db); resolve(); };
				tx.onerror = tx.onabort = function () { closeDb(db); reject(tx.error || new Error('IndexedDB could not save the pilot data.')); };
			});
		});
	}

	// Paths of the files exported for a pilot.  The web shell launches the engine
	// without -use_players_dir, so PLAYER_DIRECTORY_STRING resolves pilot files
	// directly under the game's user directory.
	function pilotPaths(game, callsign) {
		const dir = gameDir(game);
		const base = pilotFileBase(callsign);
		return {
			dir: dir,
			base: base,
			config: dir + '/descent.cfg',
			plx: dir + '/' + base + '.plx',
			plr: dir + '/' + base + '.plr',
		};
	}

	// A running engine page coordinates its IDBFS flush with imports through
	// this per-pilot revision.  It is deliberately separate from the IDBFS
	// database: a marker record inside the mount would be materialized as a
	// file by the Emscripten runtime.
	function markPilotImport(dir, base) {
		try {
			const ls = root.localStorage;
			if (!ls || typeof ls.setItem !== 'function')
				return;
			ls.setItem('dxx.pilotImport:' + dir + '/' + base,
				String(Date.now()) + ':' + Math.random().toString(36).slice(2));
		} catch (e) { /* storage may be unavailable; the IDBFS version check still applies */ }
	}

	async function readPilotFiles(deps, game, callsign) {
		const paths = pilotPaths(game, callsign);
		const [config, plx, plr] = await Promise.all([
			idbfsGet(deps.indexedDB, IDBFS_ROOT, paths.config),
			idbfsGet(deps.indexedDB, IDBFS_ROOT, paths.plx),
			idbfsGet(deps.indexedDB, IDBFS_ROOT, paths.plr),
		]);
		return {paths: paths, config: config, plx: plx, plr: plr};
	}

	function zipLib(deps) {
		const zip = (deps && deps.zip) || root.DxxZip;
		if (!zip || typeof zip.createZip !== 'function' || typeof zip.extractFiles !== 'function')
			throw new Error('The ZIP library is not available.');
		return zip;
	}

	function readU16(bytes, offset) {
		return bytes[offset] | (bytes[offset + 1] << 8);
	}

	// PHYSFSX_readSLE16 returns a signed short; a file-controlled 0x8000 is
	// -32768 to the native reader, not 32768.
	function readS16(bytes, offset) {
		const v = readU16(bytes, offset);
		return v >= 0x8000 ? v - 0x10000 : v;
	}

	function readU32(bytes, offset) {
		return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
	}

	function readS32(bytes, offset) {
		return readU32(bytes, offset) | 0;
	}

	function readU32be(bytes, offset) {
		return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
	}

	function readS32be(bytes, offset) {
		return readU32be(bytes, offset) | 0;
	}

	// Descent 2's lifetime kill counter guard, matching
	// get_lifetime_checksum in similar/main/playsave.cpp.
	function lifetimeChecksum(a, b) {
		let num = (a << 8) ^ b;
		num ^= (a | b);
		num = Math.imul(num, num >> 2);
		return num | 0;
	}

	function scancodeCode(scancode) {
		if (scancode === 0 || scancode === 0xff)
			return null;
		for (const code of Object.keys(SCANCODES)) {
			if (SCANCODES[code] === scancode)
				return code;
		}
		return null;
	}

	function hasMagic(data) {
		if (data.length < PLR_MAGIC.length)
			return false;
		for (let i = 0; i < PLR_MAGIC.length; i++)
			if (data[i] !== PLR_MAGIC[i])
				return false;
		return true;
	}

	/* Bytes of the fixed control records after the macro block: Keyboard[50],
	 * Joystick[50], three 50-byte obsolete maps, Mouse[50], Cyberman[50],
	 * ControlType and the average joystick sensitivity byte.
	 */
	const D1_CONTROL_BYTES = D1_KEYBOARD_BYTES + D1_JOYSTICK_BYTES + D1_OBSOLETE_MAP_BYTES +
		D1_MOUSE_BYTES + D1_CYBERMAN_BYTES + 2;
	const D1_SAVED_GAME_BYTES = D1_SAVED_GAMES_BYTES / 10;

	/*
	 * D1 read_player_file selects the layout from the saved-game version and,
	 * for v7/v8, the exact file size.  Compute the control-record offset and the
	 * saved-game block (if any) for an accepted file, or throw.  This mirrors
	 * similar/main/playsave.cpp so an import can never hand the engine a file
	 * its reader would reject halfway through.
	 */
	function d1Layout(data, saved, levels) {
		const size = data.length;
		const base = {game: 'd1', version: saved, decode: true, levels: levels,
			autoLeveling: readS32(data, 16) !== 0, savedGames: -1, macros: 35};
		if (saved === 4) {
			// Original shareware layout: no highest-level table, 25-byte macros.
			const minimum = 20 + D1_SAVED_GAMES_BYTES + 4 * 25 + D1_CONTROL_BYTES;
			if (size < minimum)
				throw new Error('is a truncated Descent 1 v4 pilot file.');
			base.levels = 0;
			base.macros = 25;
			base.savedGames = 20;
			base.keyboard = 20 + D1_SAVED_GAMES_BYTES + 4 * 25;
			return base;
		}
		if (saved === 5) {
			// v5 predates the highest-level table but still stores saved games.
			const minimum = 20 + D1_SAVED_GAMES_BYTES + 4 * 35 + D1_CONTROL_BYTES;
			if (size < minimum)
				throw new Error('is a truncated Descent 1 v5 pilot file.');
			base.levels = 0;
			base.savedGames = 20;
			base.keyboard = 20 + D1_SAVED_GAMES_BYTES + 4 * 35;
			return base;
		}
		if (saved === 6) {
			const minimum = 20 + 10 * levels + D1_SAVED_GAMES_BYTES + 4 * 35 + D1_CONTROL_BYTES;
			if (size < minimum)
				throw new Error('is a truncated Descent 1 v6 pilot file.');
			base.savedGames = 20 + 10 * levels;
			base.keyboard = 20 + 10 * levels + D1_SAVED_GAMES_BYTES + 4 * 35;
			return base;
		}
		if (saved === 7) {
			// v7 has no saved-game array; the reader picks shareware/registered
			// from the exact size, so a byte-short or byte-long file is invalid.
			for (const macros of [25, 35]) {
				if (size === 20 + 10 * levels + 4 * macros + D1_CONTROL_BYTES) {
					base.macros = macros;
					base.keyboard = 20 + 10 * levels + 4 * macros;
					return base;
				}
			}
			throw new Error('is not a complete Descent 1 v7 pilot file (unexpected size).');
		}
		// v8 (current writer): shareware/registered, with or without the eight
		// bytes of cruft d1x-rebirth v0.31-v0.42 added to player_info.
		for (const variant of D1_V8_SIZES) {
			if (size === 20 + variant.skip + 10 * levels + D1_SAVED_GAMES_BYTES + 4 * variant.macros + D1_CONTROL_BYTES) {
				base.macros = variant.macros;
				base.savedGames = 20 + variant.skip + 10 * levels;
				base.keyboard = 20 + variant.skip + 10 * levels + D1_SAVED_GAMES_BYTES + 4 * variant.macros;
				return base;
			}
		}
		throw new Error('is not a complete Descent 1 pilot file (unexpected size).');
	}

	/*
	 * Validates a .plr and reports where the engine stores the keyboard, mouse
	 * and control-type records.  Both readers in similar/main/playsave.cpp are
	 * length-checked; this mirrors their layouts so only files the engine can
	 * load are accepted.
	 */
	function inspectPlr(data, game) {
		if (!data || data.length < 20)
			throw new Error('is too short to be a D1X/D2X-Rebirth .plr pilot file.');
		if (!hasMagic(data))
			throw new Error('is not a D1X/D2X-Rebirth .plr pilot file (bad header).');
		if (game === 'd1') {
			const saved = readS16(data, 4), struct = readS16(data, 6);
			if (saved < 4 || saved > 8)
				throw new Error('is not a Descent 1 pilot file (unsupported save version ' + saved + ').');
			if (struct < 16)
				throw new Error('is not a Descent 1 pilot file (unsupported player version ' + struct + ').');
			const levels = readS32(data, 8);
			// The native reader bounds-checks the mission count before choosing
			// the layout, including the v4/v5 files that predate the table.
			if (levels < 0 || levels > MAX_MISSIONS)
				throw new Error('is not a Descent 1 pilot file (invalid mission count).');
			const info = d1Layout(data, saved, levels);
			const joystick = info.keyboard + D1_KEYBOARD_BYTES;
			const mouse = joystick + D1_JOYSTICK_BYTES + D1_OBSOLETE_MAP_BYTES;
			const control = mouse + D1_MOUSE_BYTES + D1_CYBERMAN_BYTES;
			if (control + 2 > data.length)
				throw new Error('is a truncated Descent 1 pilot file.');
			// read_player_file throws for any populated legacy save slot once
			// the game starts, so refuse such a file before writing it.
			if (info.savedGames >= 0) {
				for (let i = 0; i < 10; i++) {
					const at = info.savedGames + i * D1_SAVED_GAME_BYTES;
					if (at + D1_SAVED_GAME_BYTES > data.length)
						throw new Error('is a truncated Descent 1 pilot file.');
					if (data[at])
						throw new Error('contains an old-format saved game the engine cannot load; clear those saves in D1X-Rebirth first.');
				}
			}
			info.joystick = joystick;
			info.mouse = mouse;
			info.control = control;
			return info;
		}
		if (game === 'd2') {
			if (data.length < 21)
				throw new Error('is too short to be a Descent 2 pilot file.');
			let version = readS16(data, 4);
			// The native reader byte-swaps a big-endian file when the signed
			// version is greater than 255, then rejects anything below 17.
			// Everything after the version, including the mission count, is
			// read with the same byte order.
			let swapped = false;
			if (version > 255) {
				swapped = true;
				version = ((version & 0xff) << 8) | ((version >> 8) & 0xff);
			}
			if (version < 17 || version > 24)
				throw new Error('is not a Descent 2 pilot file (unsupported player version ' + version + ').');
			const header = version >= 19 ? 21 : 20;
			const rawLevels = readU16(data, header - 2);
			const levels = swapped ? ((rawLevels & 0xff) << 8) | (rawLevels >> 8) : rawLevels;
			if (levels > MAX_MISSIONS)
				throw new Error('is not a Descent 2 pilot file (invalid mission count).');
			const keyboard = header + 10 * levels + 4 * 35;
			const joystick = keyboard + D2_KEYBOARD_BYTES;
			const mouse = joystick + D2_JOYSTICK_BYTES + D2_OBSOLETE_MAP_BYTES;
			const control = mouse + D2_MOUSE_BYTES + D2_CYBERMAN_BYTES + (version >= 20 ? D2_WINJOY_BYTES : 0);
			// Control type (DOS, optional Windows) and average joystick
			// sensitivity, then the weapon order and cockpit views.
			const order = control + 1 + (version >= 21 ? 1 : 0) + 1;
			let p = order + 22 + 8;
			if (version >= 22) {
				// NetlifeKills/NetlifeKilled (8 bytes) follow the cockpit views.
				const lifetime = order + 22 + 8;
				if (version >= 23) {
					if (lifetime + 12 > data.length)
						throw new Error('is a truncated Descent 2 pilot file.');
					const kills = swapped ? readS32be(data, lifetime) : readS32(data, lifetime);
					const killed = swapped ? readS32be(data, lifetime + 4) : readS32(data, lifetime + 4);
					const checksum = swapped ? readU32be(data, lifetime + 8) : readU32(data, lifetime + 8);
					if ((checksum | 0) !== lifetimeChecksum(kills, killed))
						throw new Error('has a damaged Lifetime kill checksum; it is not a usable Descent 2 pilot file.');
				}
				p += 8;	// lifetime kills/deaths
			}
			if (version >= 23)
				p += 4;	// lifetime checksum
			if (version >= 18) {
				const end = data.indexOf(0, p);
				if (end < 0)
					throw new Error('is a truncated Descent 2 pilot file.');
				p = end + 1;
			}
			if (version >= 24) {
				const end = data.indexOf(0, p);
				if (end < 0)
					throw new Error('is a truncated Descent 2 pilot file.');
				p = end + 1;
			}
			if (p > data.length)
				throw new Error('is a truncated Descent 2 pilot file.');
			if (p !== data.length)
				throw new Error('has unexpected trailing data; it is not a complete Descent 2 pilot file.');
			return {game: game, version: version, levels: levels, decode: true,
				keyboard: keyboard, joystick: joystick, mouse: mouse, control: control,
				order: order, cockpit: data[13], missile: data[15], headlight: data[16],
				guided: data[17], autoLeveling: data[11] !== 0};
		}
		throw new Error('Unknown game for pilot data: ' + game);
	}

	/*
	 * Decodes PlayerCfg.KeySettings and PlayerCfg.KeySettings.Mouse out of a
	 * valid .plr, so importing a desktop pilot immediately refreshes the modal
	 * and the next engine launch keeps the imported bindings.
	 */
	function settingsFromPlr(bytes, game) {
		const data = bytesOf(bytes);
		if (!data)
			return null;
		const info = inspectPlr(data, game);
		if (!info.decode)
			return null;
		const patch = {graphics: {}, gameplay: {}, controls: {keys: {}, altKeys: {}, mouseButtons: {},
			mouseAxes: {}, mouseInvert: {}, joystickButtons: {}, joystickAltButtons: {}, joystickAxes: {}, joystickInvert: {}}};
		const actions = actionsFor(game);
		for (const a of actions) {
			if (a.marker)
				continue;
			const index = indexFor(a, game);
			if (index === undefined)
				continue;
			patch.controls.keys[a.id] = scancodeCode(data[info.keyboard + index]);
			if (!a.singleSlot)
				patch.controls.altKeys[a.id] = scancodeCode(data[info.keyboard + index + 1]);
		}
		for (const a of actions) {
			const index = mouseFor(a, game);
			if (index === undefined)
				continue;
			const value = data[info.mouse + index];
			patch.controls.mouseButtons[a.id] = value === 0xff ? null : value;
		}
		for (const a of joystickActions()) {
			const index = joystickFor(a, game);
			if (index !== undefined) {
				const value = data[info.joystick + index];
				patch.controls.joystickButtons[a.id] = value === 0xff ? null : value;
			}
			const alt = joystickAltFor(a, game);
			if (alt !== undefined) {
				const value = data[info.joystick + alt];
				patch.controls.joystickAltButtons[a.id] = value === 0xff ? null : value;
			}
		}
		for (const axis of MOUSE_SENS_AXES) {
			patch.controls.mouseAxes[axis.id] = data[info.mouse + axis.slot];
			patch.controls.mouseInvert[axis.id] = !!data[info.mouse + axis.slot + 1];
		}
		for (const axis of JOYSTICK_AXES) {
			patch.controls.joystickAxes[axis.id] = data[info.joystick + axis.slot];
			patch.controls.joystickInvert[axis.id] = !!data[info.joystick + axis.slot + 1];
		}
		const control = data[info.control];
		patch.controls.mouseEnabled = !!(control & 2);	// CONTROL_USING_MOUSE
		patch.controls.joystickEnabled = !!(control & 1);	// CONTROL_USING_JOYSTICK
		patch.gameplay.autoLeveling = info.autoLeveling;
		if (game === 'd2') {
			if (info.cockpit <= 3)
				patch.graphics.cockpit = info.cockpit;
			if (info.missile <= 2)
				patch.gameplay.missileView = info.missile;
			patch.gameplay.headlightDefault = !!info.headlight;
			patch.gameplay.guidedInBigWindow = !!info.guided;
			// Weapon order: 11 primary/secondary pairs (22 bytes).
			const primary = [], secondary = [];
			for (let i = 0; i < 11; i++) {
				primary.push(data[info.order + i * 2]);
				secondary.push(data[info.order + i * 2 + 1]);
			}
			patch.gameplay.primaryOrder = {d2: primary};
			patch.gameplay.secondaryOrder = {d2: secondary};
		}
		return patch;
	}

	/*
	 * Checks one pilot file's name and bytes against the selected game.  Returns
	 * the lower-case extension ('plx' | 'plr') on success and throws a
	 * player-readable message otherwise.
	 */
	function checkPilotFile(name, bytes, game) {
		const base = String(name || '').replace(/^.*[\\/]/, '');
		const m = /\.(plx|plr)$/i.exec(base);
		if (!m)
			throw new Error(base + ' is not a .plx or .plr pilot file.');
		const ext = m[1].toLowerCase();
		const data = bytesOf(bytes);
		if (!data || !data.length)
			throw new Error(base + ' is empty.');
		if (data.length > MAX_PILOT_BYTES)
			throw new Error(base + ' is ' + Math.ceil(data.length / 1024) + ' KB, over the ' + (MAX_PILOT_BYTES / 1024) + ' KB pilot limit.');
		if (ext === 'plr') {
			const info = inspectPlr(data, game || 'd2');
			if (game === 'd1' && info.version > 8)
				throw new Error(base + ' is not a Descent 1 pilot file.');
			return ext;
		}
		validatePlx(data, base, game);
		return ext;
	}

	/*
	 * The .plx is the engine's text option file.  A real one starts with
	 * "[D1X Options]" or "[D2X OPTIONS]" and nests a [keyboard] section (and
	 * the ones write_player_dxx emits) inside it, ending with two [end] lines.
	 * A section header must be balanced by its [end]; a stray [end] or a
	 * half-written section at the end is rejected, since the engine's own
	 * reader would silently treat the rest of the file as the section body.
	 */
	function plxIntValue(value, lo, hi) {
		if (!/^-?\d+$/.test(value))
			return 'a whole number';
		const n = Number(value);
		return n >= lo && n <= hi ? null : 'out of range';
	}

	function plxHexList(value, count) {
		const parts = value.split(',');
		if (parts.length !== count)
			return 'a ' + count + '-value list';
		for (const part of parts) {
			const p = part.trim();
			if (!/^(0x[0-9a-f]+|\d+)$/i.test(p))
				return 'hexadecimal scancodes';
			const n = Number.parseInt(p.replace(/^0x/i, ''), 16);
			if (!Number.isFinite(n) || n < 0 || n > 255)
				return 'scancodes in the 0-255 range';
		}
		return null;
	}

	// Recognised option keys must carry the type and range the native reader
	// expects.  An unknown key is left alone (comments and future options must
	// not make a valid file unimportable); a malformed known key is a rejection.
	function plxValueError(section, key, value, game) {
		if (section === 'keyboard' && /^sensitivity[0-4]$/.test(key))
			return plxIntValue(value, 0, 16);
		if (section === 'joystick' && /^(sensitivity|deadzone|linearity|linear|speed)[0-5]$/.test(key))
			return plxIntValue(value, 0, 16);
		if (section === 'mouse') {
			if (/^(flightsim|fsindi)$/.test(key))
				return plxIntValue(value, 0, 1);
			if (key === 'fsdead' || /^(sensitivity|overrun)[0-5]$/.test(key))
				return plxIntValue(value, 0, 16);
		}
		if (section === 'weapon keys v2' && /^[0-9]$/.test(key))
			return plxHexList(value, 3);
		if (section === 'weapon reorder' && /^(primary|secondary)$/.test(key))
			return plxHexList(value, 6);
		if (section === 'cockpit') {
			if (/^(mode|hud)$/.test(key))
				return plxIntValue(value, 0, 3);
			if (key === 'rettype')
				return plxIntValue(value, 0, 8);
			if (key === 'retsize')
				return plxIntValue(value, 0, 4);
			if (key === 'retrgba') {
				const parts = value.split(',');
				if (parts.length !== 4)
					return 'four comma-separated colours';
				for (const part of parts)
					if (plxIntValue(part.trim(), 0, 255))
						return 'four comma-separated colours';
				return null;
			}
		}
		if (section === 'toggles') {
			if (key === 'nofireautoselect')
				return plxIntValue(value, 0, 2);
			if (key === 'mouselook' || key === 'pitchlock')
				return plxIntValue(value, 0, 7);
			if (key === 'autosaveinterval')
				return plxIntValue(value, 0, 65535);
			if (key === 'marker')
				return plxIntValue(value, 0, 255);
			// Descent 2X writes the raw ThiefModifier flag here, so
			// NoEnergyWeapons (2) is valid, not only 0/1.
			if (key === 'thiefnoenergyweapons')
				return plxIntValue(value, 0, 2);
			if (/^(bombgauge|escorthotkeys|thiefabsent|persistentdebris|prshot|noredundancy|multimessages|multipinghud|norankings|automapfreeflight|cycleautoselectonly|friendmissileview|cloakinvultimer|respawnkey)$/.test(key))
				return plxIntValue(value, 0, 1);
		}
		if (section === 'graphics' && /^(alphaeffects|dynlightcolor)$/.test(key))
			return plxIntValue(value, 0, 1);
		return null;
	}

	function validatePlx(data, name, game) {
		if (data.length > MAX_PILOT_BYTES)
			throw new Error(name + ' is ' + Math.ceil(data.length / 1024) + ' KB, over the ' + (MAX_PILOT_BYTES / 1024) + ' KB pilot limit.');
		let text = '';
		for (let i = 0; i < data.length; i++) {
			const b = data[i];
			if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b > 0x7e)
				throw new Error(name + ' is not a Descent .plx settings file (binary data).');
			text += String.fromCharCode(b);
		}
		const lines = text.split(/\r?\n/);
		let header = '';
		for (const line of lines) {
			const t = line.trim();
			if (t) {
				header = t.toLowerCase();
				break;
			}
		}
		if (header !== '[d1x options]' && header !== '[d2x options]')
			throw new Error(name + ' is not a Descent .plx settings file (missing option header).');
		if (game === 'd1' && header !== '[d1x options]')
			throw new Error(name + ' is a Descent 2 .plx file; choose Descent 2 before importing it.');
		if (game === 'd2' && header !== '[d2x options]')
			throw new Error(name + ' is a Descent 1 .plx file; choose Descent 1 before importing it.');
		let depth = 0, keyboardSeen = false, ended = false;
		const stack = [];
		for (const raw of lines) {
			const t = raw.trim();
			if (!t)
				continue;
			if (ended)
				throw new Error(name + ' has text after its final [end]; the file is malformed.');
			const m = /^\[([A-Za-z0-9 _]+)\]$/.exec(t);
			if (!m) {
				const kv = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(t);
				if (kv && stack.length) {
					const err = plxValueError(stack[stack.length - 1], kv[1].toLowerCase(), kv[2].trim(), game);
					if (err)
						throw new Error(name + ' has an invalid ' + stack[stack.length - 1] + ' value for ' + kv[1] + ' (' + err + ').');
				}
				continue;	// key=value or a comment line inside a section
			}
			const section = m[1].toLowerCase();
			if (section === 'end') {
				if (!depth)
					throw new Error(name + ' has an unmatched [end].');
				depth--;
				stack.pop();
				if (depth === 0)
					ended = true;
				continue;
			}
			if (section === 'keyboard')
				keyboardSeen = true;
			depth++;
			stack.push(section);
		}
		if (!keyboardSeen)
			throw new Error(name + ' is not a Descent .plx settings file (missing [keyboard]).');
		if (depth)
			throw new Error(name + ' is a truncated Descent .plx settings file (unfinished section).');
		if (!ended)
			throw new Error(name + ' is a truncated Descent .plx settings file (missing [end]).');
	}

	function checkSize(name, data) {
		if (!data || !data.length)
			throw new Error(name + ' is empty.');
		if (data.length > MAX_BUNDLE_BYTES)
			throw new Error(name + ' is ' + Math.ceil(data.length / MIB) + ' MB, over the ' + (MAX_BUNDLE_BYTES / MIB) + ' MB bundle limit.');
	}

	function normalizeShell(shell) {
		const s = shell && typeof shell === 'object' ? shell : {};
		const out = {};
		// Keep only values the bundle actually carries, so an older or partial
		// manifest never resets an unrelated launch/smoothing preference.
		if (typeof s.launchFullscreen === 'boolean')
			out.launchFullscreen = s.launchFullscreen;
		if (typeof s.smoothMs === 'number' && Number.isFinite(s.smoothMs))
			out.smoothMs = num(s.smoothMs, 0, 500, 60);
		return out;
	}

	// A native .plx starts with the option header and closes with a top-level
	// [end]; applySettingsToPlx inserts every managed section this template
	// lacks, producing a complete file the engine and the validator accept.
	function emptyPlxText(game) {
		return (game === 'd1' ? '[D1X Options]' : '[D2X OPTIONS]') + '\n[end]\n';
	}

	/*
	 * Builds the portable export: dxx-pilot.json (settings + identity + shell
	 * preferences), the pilot files that exist, and descent.cfg.
	 * Resolves to {filename, bytes}.
	 */
	async function buildBundle(deps, game, callsign, settings, shell) {
		const zip = zipLib(deps);
		const got = await readPilotFiles(deps, game, callsign);
		if (!got.plx && !got.plr)
			throw new Error('No ' + (game === 'd2' ? 'Descent 2' : 'Descent 1') + ' pilot is saved in this browser yet. Start a game once, leave it, then export.');
		// The modal writes localStorage immediately, so sync the shell-owned
		// values into the native files before packaging them.  launch/smoothing
		// live only in the manifest.
		let plx = got.plx, plr = got.plr, config = got.config;
		const live = settings ? sanitize(settings, game) : defaults();
		if (plx)
			plx = bytesFromText(applySettingsToPlx(textOf(plx), live, game));
		else if (plr)
			// A .plr-only pilot has no option file; generate a complete one so
			// desktop readers keep the direct weapon keys and tuning that live
			// only in the shell model.
			plx = bytesFromText(applySettingsToPlx(emptyPlxText(game), live, game));
		if (plr)
			plr = applySettingsToPlr(plr, live, game);
		// Always ship a descent.cfg snapshot: a pilot imported into a fresh
		// browser may have no native config yet, and the shell settings must
		// still be restorable from the bundle.
		config = config
			? bytesFromText(applySettingsToConfig(textOf(config), live))
			: bytesFromText(applySettingsToConfig('', live));
		const entries = [];
		const manifest = {
			format: BUNDLE_FORMAT, version: BUNDLE_VERSION, game: game, callsign: String(callsign || got.paths.base),
			exported: new Date(typeof deps.now === 'function' ? deps.now() : Date.now()).toISOString(),
			shell: normalizeShell(shell),
			settings: sanitize(settings, game),
		};
		entries.push({name: MANIFEST_NAME, data: JSON.stringify(manifest, null, 1)});
		if (plx)
			entries.push({name: got.paths.base + '.plx', data: plx});
		if (plr)
			entries.push({name: got.paths.base + '.plr', data: plr});
		if (config)
			entries.push({name: 'descent.cfg', data: config});
		return {filename: 'dxx-' + game + '-pilot-' + got.paths.base + '.zip', bytes: zip.createZip(entries)};
	}

	/*
	 * Builds the raw single-file export: the .plx when the pilot has one (it holds
	 * the settings a desktop D1X/D2X-Rebirth reads).  A .plr-only pilot gets a
	 * generated option file instead of handing a .plr to the .plx button.  As
	 * with the bundle, the exported bytes carry the current modal settings.
	 */
	async function buildRawPilot(deps, game, callsign, settings) {
		const got = await readPilotFiles(deps, game, callsign);
		if (!got.plx && !got.plr)
			throw new Error('No pilot is saved in this browser yet. Start a game once, leave it, then export.');
		if (got.plx) {
			const bytes = settings
				? bytesFromText(applySettingsToPlx(textOf(got.plx), settings, game))
				: got.plx;
			return {filename: got.paths.base + '.plx', bytes: bytes, kind: 'plx'};
		}
		// No text option file: build a complete one from the shell model so the
		// raw .plx export is a real .plx for both games.
		const live = settings ? sanitize(settings, game) : defaults();
		return {
			filename: got.paths.base + '.plx',
			bytes: bytesFromText(applySettingsToPlx(emptyPlxText(game), live, game)),
			kind: 'plx',
		};
	}

	// The engine's descent.cfg is a printable "Key=Value" text file.  An
	// imported bundle must not be able to install arbitrary bytes there.
	const CONFIG_KEYS = ['digivolume', 'musicvolume', 'reversestereo', 'gammalevel', 'resolutionx',
		'resolutiony', 'aspectx', 'aspecty', 'autoresolution', 'texfilt', 'texanisotropy', 'vsync', 'fpsindicator',
		'grabinput', 'windowmode', 'musictype', 'adlmidi_enabled', 'adlmidi_numberofchips', 'adlmidi_bank', 'movietexfilt'];
	// Numeric settings the engine reads from descent.cfg, with the range its
	// own reader accepts.  GammaLevel is the native 0-16 brightness range.
	const CONFIG_RANGES = {
		digivolume: [0, 8], musicvolume: [0, 8], reversestereo: [0, 1], gammalevel: [0, 16],
		resolutionx: [1, 8192], resolutiony: [1, 8192], autoresolution: [0, 1],
		autoresolutionkeepaspect: [0, 1], texfilt: [0, 2], texanisotropy: [0, 1],
		musictype: [0, 3], adlmidi_enabled: [0, 1], adlmidi_numberofchips: [1, 100],
		// Configs written by older builds may hold any byte; the decoder maps
		// ids beyond the linked library's 0..78 range to the default bank.
		adlmidi_bank: [0, 255], movietexfilt: [0, 1],
		multisample: [0, 1], vsync: [0, 1], fpsindicator: [0, 1], grabinput: [0, 1],
		windowmode: [0, 2], moviesubtitles: [0, 1], aspectx: [0, 255], aspecty: [0, 255],
		origstarttrack: [0, 999], lastplayer: null,
	};

	function validateConfig(data, name) {
		if (data.length > MAX_PILOT_BYTES)
			throw new Error(name + ' is over the ' + (MAX_PILOT_BYTES / 1024) + ' KB settings limit.');
		let text = '';
		for (let i = 0; i < data.length; i++) {
			const b = data[i];
			if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b > 0x7e)
				throw new Error(name + ' is not a DXX-Rebirth descent.cfg settings file.');
			text += String.fromCharCode(b);
		}
		let known = 0, pairs = 0;
		for (const line of text.split(/\r?\n/)) {
			const m = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
			if (!m)
				continue;
			pairs++;
			const key = m[1].toLowerCase();
			if (CONFIG_KEYS.indexOf(key) >= 0)
				known++;
			const range = CONFIG_RANGES[key];
			if (!range)
				continue;
			if (!/^-?\d+$/.test(m[2])) {
				throw new Error(name + ' has a non-numeric value for ' + m[1] + '.');
			}
			const value = Number(m[2]);
			if (value < range[0] || value > range[1])
				throw new Error(name + ' has an out-of-range value for ' + m[1] + '.');
		}
		if (pairs < 3 || known < 3)
			throw new Error(name + ' is not a DXX-Rebirth descent.cfg settings file.');
	}

	// Parses the settings the shell owns out of a descent.cfg, so an imported
	// config refreshes the modal at once instead of waiting for the engine.
	function settingsFromConfig(text) {
		if (typeof text !== 'string')
			return null;
		const values = new Map();
		for (const line of text.split(/\r?\n/)) {
			const m = /^\s*([A-Za-z][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
			if (m)
				values.set(m[1].toLowerCase(), m[2]);
		}
		const int = function (key, lo, hi) {
			if (!values.has(key))
				return undefined;
			const n = Number.parseInt(values.get(key), 10);
			return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : undefined;
		};
		const patch = {graphics: {}, audio: {}, gameplay: {}, controls: {}};
		const set = function (section, key, value) {
			if (value !== undefined)
				patch[section][key] = value;
		};
		set('audio', 'sfxVolume', int('digivolume', 0, 8));
		set('audio', 'musicVolume', int('music_volume', 0, 8));
		if (patch.audio.musicVolume === undefined)
			set('audio', 'musicVolume', int('musicvolume', 0, 8));
		set('audio', 'reverseStereo', int('reversestereo', 0, 1) === undefined ? undefined : int('reversestereo', 0, 1) === 1);
		set('audio', 'musicType', (function () {
			const music = int('musictype', 0, 3);
			// The browser build has no CD or Jukebox source.  A desktop config
			// that selects one is mapped to Built-in music rather than keeping
			// a value the runtime would silently ignore.
			return music === undefined ? undefined : (music > NATIVE_MUSIC_TYPES ? NATIVE_MUSIC_TYPES : music);
		}()));
		set('audio', 'adlmidi', int('adlmidi_enabled', 0, 1) === undefined ? undefined : int('adlmidi_enabled', 0, 1) === 1);
		set('audio', 'adlmidiChips', int('adlmidi_numberofchips', 1, 100));
		// Older configs may name a bank the linked library no longer has; map
		// it to the default rather than showing an unusable id.
		if (values.has('adlmidi_bank'))
			set('audio', 'adlmidiBank', adlBank(values.get('adlmidi_bank'), ADLMIDI_BANK_DEFAULT));
		set('graphics', 'movieSmoothing', int('movietexfilt', 0, 1) === undefined ? undefined : int('movietexfilt', 0, 1) === 1);
		set('graphics', 'gamma', int('gammalevel', 0, 16));
		set('graphics', 'vsync', int('vsync', 0, 1) === undefined ? undefined : int('vsync', 0, 1) === 1);
		set('graphics', 'fps', int('fpsindicator', 0, 1) === undefined ? undefined : int('fpsindicator', 0, 1) === 1);
		set('controls', 'grab', int('grabinput', 0, 1) === undefined ? undefined : int('grabinput', 0, 1) === 1);
		set('gameplay', 'movieSubtitles', int('moviesubtitles', 0, 1) === undefined ? undefined : int('moviesubtitles', 0, 1) === 1);
		if (values.has('aspectx'))
			set('graphics', 'aspectX', int('aspectx', 1, 255));
		if (values.has('aspecty'))
			set('graphics', 'aspectY', int('aspecty', 1, 255));
		if (values.has('autoresolution')) {
			const auto = int('autoresolution', 0, 1);
			const keep = int('autoresolutionkeepaspect', 0, 1);
			if (auto === 0) {
				const w = int('resolutionx', 320, 4096), h = int('resolutiony', 200, 4096);
				if (w && h) {
					// Any pair is valid in the native menu; presets stay on their
					// named entry, everything else becomes an editable custom mode.
					const preset = RESOLUTIONS.some(function (r) { return r.id !== 'custom' && r.id === w + 'x' + h; });
					patch.graphics.resMode = preset ? w + 'x' + h : 'custom';
					patch.graphics.resWidth = w;
					patch.graphics.resHeight = h;
				}
			} else if (keep !== undefined)
				patch.graphics.resMode = keep ? '43' : 'fill';
		}
		if (values.has('texfilt')) {
			const filt = int('texfilt', 0, 2);
			const anis = int('texanisotropy', 0, 1);
			if (filt === 0)
				patch.graphics.texFilter = 'classic';
			else if (filt === 1)
				patch.graphics.texFilter = 'upscale';
			else
				patch.graphics.texFilter = 'linear';
			if (anis !== undefined)
				patch.graphics.texAnisotropy = anis === 1;
		}
		const empty = !Object.keys(patch.graphics).length && !Object.keys(patch.audio).length &&
			!Object.keys(patch.gameplay).length && !Object.keys(patch.controls).length;
		return empty ? null : patch;
	}

	function textOf(bytes) {
		let text = '';
		for (let i = 0; i < bytes.length; i++)
			text += String.fromCharCode(bytes[i]);
		return text;
	}

	function bytesFromText(text) {
		const out = new Uint8Array(text.length);
		for (let i = 0; i < text.length; i++)
			out[i] = text.charCodeAt(i) & 0xff;
		return out;
	}

	function intIn(value, lo, hi) {
		const n = Number.parseInt(value, 10);
		return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : undefined;
	}

	// Native weapon orders are written as comma-separated 0x-prefixed
	// hexadecimal bytes (`sscanf(value, "0x%x,0x%x,...")`).
	function hexByte(value) {
		const text = String(value).trim();
		if (!/^0x[0-9a-f]+$/i.test(text))
			return undefined;
		const n = Number.parseInt(text.slice(2), 16);
		return Number.isInteger(n) && n >= 0 && n <= 255 ? n : undefined;
	}

	function nativeReticleColor(color) {
		return color.map(function (v) {
			return Math.round(v * 32 / 255);
		});
	}

	/*
	 * Rewrites the shell-owned values in an engine-written .plx, leaving every
	 * other line untouched.  The modal edits localStorage immediately, so an
	 * export without an intervening game launch must still carry the current
	 * settings; this is the sync point.
	 */
	function applySettingsToPlx(text, settings, game) {
		const s = sanitize(settings, game);
		const updates = {};
		const put = function (section, key, value) {
			(updates[section] = updates[section] || {})[String(key).toLowerCase()] = String(value);
		};
		KEYBOARD_SENS_AXES.forEach(function (axis, i) { put('keyboard', 'sensitivity' + i, s.controls.keyboardSens[axis.key]); });
		JOYSTICK_TUNING.forEach(function (axis, i) {
			put('joystick', 'sensitivity' + i, s.controls.joystickSens[axis.id]);
			put('joystick', 'deadzone' + i, s.controls.joystickDead[axis.id]);
			put('joystick', 'linearity' + i, s.controls.joystickLinear[axis.id]);
			put('joystick', 'speed' + i, s.controls.joystickSpeed[axis.id]);
		});
		put('mouse', 'flightsim', s.controls.mouseFlightSim ? 1 : 0);
		MOUSE_SENS_AXES.forEach(function (axis, i) {
			put('mouse', 'sensitivity' + i, s.controls.mouseSens[axis.id]);
			put('mouse', 'overrun' + i, s.controls.mouseOverrun[axis.id]);
		});
		put('mouse', 'fsdead', s.controls.mouseDead);
		put('mouse', 'fsindi', s.controls.mouseFSIndicator ? 1 : 0);
		const hex = function (v) { return '0x' + Number(v).toString(16); };
		const unbound = function (v) { return v === null || v === undefined ? 0xff : v; };
		weaponActions().forEach(function (a) {
			const digit = a.id === 'weapon_10' ? '0' : a.id.replace('weapon_', '');
			const code = s.controls.keys[a.id] ? SCANCODES[s.controls.keys[a.id]] : 0xff;
			put('weapon keys v2', digit, [hex(code), hex(unbound(s.controls.joystickWeapons[a.id])),
				hex(unbound(s.controls.mouseWeapons[a.id]))].join(','));
		});
		if (game === 'd1') {
			put('weapon reorder', 'primary', s.gameplay.primaryOrder.d1.map(hex).join(','));
			put('weapon reorder', 'secondary', s.gameplay.secondaryOrder.d1.map(hex).join(','));
		}
		if (game === 'd1')
			put('cockpit', 'mode', s.graphics.cockpit);
		put('cockpit', 'hud', s.graphics.hudMode);
		put('cockpit', 'rettype', s.graphics.reticleType);
		put('cockpit', 'retrgba', nativeReticleColor(s.graphics.reticleColor).join(','));
		put('cockpit', 'retsize', s.graphics.reticleSize);
		if (game === 'd1')
			put('toggles', 'bombgauge', s.gameplay.bombGauge ? 1 : 0);
		if (game === 'd2') {
			put('toggles', 'escorthotkeys', s.gameplay.escortHotKeys ? 1 : 0);
			put('toggles', 'thiefabsent', s.gameplay.thiefAbsent ? 1 : 0);
			put('toggles', 'thiefnoenergyweapons', s.gameplay.thiefNoEnergyWeapons ? 2 : 0);
		}
		put('toggles', 'persistentdebris', s.gameplay.persistentDebris ? 1 : 0);
		put('toggles', 'prshot', s.gameplay.prShot ? 1 : 0);
		put('toggles', 'noredundancy', s.gameplay.noRedundancy ? 1 : 0);
		put('toggles', 'multimessages', s.gameplay.multiMessages ? 1 : 0);
		put('toggles', 'multipinghud', s.graphics.multiPing ? 1 : 0);
		put('toggles', 'norankings', s.gameplay.noRankings ? 1 : 0);
		put('toggles', 'automapfreeflight', s.gameplay.automapFreeFlight ? 1 : 0);
		put('toggles', 'nofireautoselect', s.gameplay.autoSelect);
		put('toggles', 'cycleautoselectonly', s.gameplay.cycleAutoSelect ? 1 : 0);
		put('toggles', 'cloakinvultimer', s.gameplay.cloakInvulTimer ? 1 : 0);
		put('toggles', 'respawnkey', s.gameplay.respawnAnyKey ? 0 : 1);
		put('toggles', 'autosaveinterval', s.gameplay.autosaveInterval);
		if (game === 'd2') {
			// Marker placement is not one of the native PlayerCfg key slots, so
			// the shell keeps it beside the native toggles.  The native reader
			// ignores the unknown key; the shell reads it back on import.
			const marker = s.controls.keys.marker ? SCANCODES[s.controls.keys.marker] : 0xff;
			put('toggles', 'marker', marker);
		}
		put('toggles', 'mouselook', toEngine(s, game).mouseLook);
		put('toggles', 'pitchlock', toEngine(s, game).pitchLock);
		put('graphics', 'alphaeffects', s.graphics.alphaEffects ? 1 : 0);
		put('graphics', 'dynlightcolor', s.graphics.dynLightColor ? 1 : 0);
		const matches = text.split(/\r?\n/);
		const out = [];
		const stack = [];
		const written = new Set();
		const present = new Set();
		// Pre-scan each section's last opening/closing tag.  A file may repeat a
		// section; the native reader resets some section fields on entry (for
		// example [toggles] clears mouselook/pitchlock/thief flags), so managed
		// values must be written in the final occurrence and earlier copies
		// dropped, while unmanaged lines are preserved.
		const lastOpen = new Map();
		const lastClose = new Map();
		{
			const open = [];
			for (let i = 0; i < matches.length; i++) {
				const h = /^\[([A-Za-z0-9 _]+)\]$/.exec(matches[i].trim());
				if (!h)
					continue;
				const name = h[1].toLowerCase();
				if (name === 'end') {
					const top = open.pop();
					if (top !== undefined)
						lastClose.set(top, i);
				} else {
					lastOpen.set(name, i);
					open.push(name);
					present.add(name);
				}
			}
		}
		for (let i = 0; i < matches.length; i++) {
			const raw = matches[i];
			const t = raw.trim();
			const header = /^\[([A-Za-z0-9 _]+)\]$/.exec(t);
			if (header) {
				const name = header[1].toLowerCase();
				if (name === 'end') {
					const top = stack.pop();
					if (top !== undefined && updates[top.name] && lastClose.get(top.name) === i) {
						for (const key of Object.keys(updates[top.name])) {
							const id = top.name + '/' + key;
							if (!written.has(id)) {
								written.add(id);
								out.push(key + '=' + updates[top.name][key]);
							}
						}
					}
					out.push(raw);
					continue;
				}
				stack.push({name: name, at: i});
				out.push(raw);
				continue;
			}
			const kv = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(t);
			if (kv) {
				const top = stack[stack.length - 1];
				const section = top ? top.name : undefined;
				const key = kv[1].toLowerCase();
				const id = section + '/' + key;
				if (section && updates[section] && has(updates[section], key)) {
					// A managed key may appear more than once in an older or
					// hand-edited file.  Write the current value once in the
					// section's final occurrence and drop every earlier copy.
					if (top.at === lastOpen.get(section) && !written.has(id)) {
						written.add(id);
						out.push(kv[1] + '=' + updates[section][key]);
					}
					continue;
				}
			}
			out.push(raw);
		}
		// A minimal .plx, or one written by an older engine, may lack whole
		// sections the modal owns.  Insert only sections the file never had,
		// before the final top-level [end], so the next launch sees the current
		// values instead of dropping the edited section.
		const missing = Object.keys(updates).filter(function (section) {
			return !present.has(section) && Object.keys(updates[section]).length > 0;
		});
		if (missing.length) {
			let insertion = -1;
			for (let i = out.length - 1; i >= 0; i--) {
				if (out[i].trim().toLowerCase() === '[end]') {
					insertion = i;
					break;
				}
			}
			const block = [];
			for (const section of missing) {
				block.push('[' + section + ']');
				for (const key of Object.keys(updates[section]))
					block.push(key + '=' + updates[section][key]);
				block.push('[end]');
			}
			if (insertion < 0)
				out.push.apply(out, block);
			else
				out.splice.apply(out, [insertion, 0].concat(block));
		}
		return out.join('\n');
	}

	// Same sync for the binary .plr: keyboard/joystick/mouse bindings, axis
	// assignments/inversion, the control-type bits and the D2 options the file
	// stores.  Values the shell does not model are left as they were.
	function applySettingsToPlr(bytes, settings, game) {
		const s = sanitize(settings, game);
		const data = bytesOf(bytes);
		if (!data)
			return null;
		let info;
		try {
			info = inspectPlr(data, game);
		} catch (e) {
			return data;
		}
		const out = new Uint8Array(data.length);
		out.set(data);
		const scan = function (code) { return code ? SCANCODES[code] : 0xff; };
		for (const a of actionsFor(game)) {
			if (a.marker)
				continue;
			const index = indexFor(a, game);
			if (index === undefined)
				continue;
			out[info.keyboard + index] = scan(s.controls.keys[a.id]);
			if (!a.singleSlot)
				out[info.keyboard + index + 1] = scan(s.controls.altKeys[a.id]);
		}
		for (const a of actionsFor(game)) {
			const index = mouseFor(a, game);
			if (index === undefined)
				continue;
			const v = s.controls.mouseButtons[a.id];
			out[info.mouse + index] = v === null || v === undefined ? 0xff : v;
		}
		for (const a of joystickActions()) {
			const index = joystickFor(a, game);
			if (index !== undefined) {
				const v = s.controls.joystickButtons[a.id];
				out[info.joystick + index] = v === null || v === undefined ? 0xff : v;
			}
			const alt = joystickAltFor(a, game);
			if (alt !== undefined) {
				const v = s.controls.joystickAltButtons[a.id];
				out[info.joystick + alt] = v === null || v === undefined ? 0xff : v;
			}
		}
		for (const axis of MOUSE_SENS_AXES) {
			out[info.mouse + axis.slot] = s.controls.mouseAxes[axis.id];
			out[info.mouse + axis.slot + 1] = s.controls.mouseInvert[axis.id] ? 1 : 0;
		}
		for (const axis of JOYSTICK_AXES) {
			out[info.joystick + axis.slot] = s.controls.joystickAxes[axis.id];
			out[info.joystick + axis.slot + 1] = s.controls.joystickInvert[axis.id] ? 1 : 0;
		}
		out[info.control] = (s.controls.mouseEnabled ? 2 : 0) | (s.controls.joystickEnabled ? 1 : 0)
			| (data[info.control] & ~3);
		if (game === 'd1') {
			const auto = s.gameplay.autoLeveling ? 1 : 0;
			out[16] = auto; out[17] = 0; out[18] = 0; out[19] = 0;
		} else {
			out[11] = s.gameplay.autoLeveling ? 1 : 0;
			if (info.cockpit !== undefined)
				out[13] = s.graphics.cockpit;
			out[15] = s.gameplay.missileView;
			out[16] = s.gameplay.headlightDefault ? 1 : 0;
			out[17] = s.gameplay.guidedInBigWindow ? 1 : 0;
			const order = info.order;
			for (let i = 0; i < 11; i++) {
				out[order + i * 2] = s.gameplay.primaryOrder.d2[i];
				out[order + i * 2 + 1] = s.gameplay.secondaryOrder.d2[i];
			}
		}
		return out;
	}

	// Sync the shell-owned values in descent.cfg (audio, gamma, video flags).
	// `TexFilt` uses the native opengl_texture_filter numbering (classic 0,
	// upscale 1, trilinear 2); anisotropy is an independent TexAnisotropy flag
	// that combines with any filter mode, as in the native menu.
	function applySettingsToConfig(text, settings) {		const s = sanitize(settings);
		const values = {
			digivolume: s.audio.sfxVolume,
			musicvolume: s.audio.musicVolume,
			musictype: s.audio.musicType,
			adlmidi_enabled: s.audio.adlmidi ? 1 : 0,
			adlmidi_numberofchips: s.audio.adlmidiChips,
			adlmidi_bank: s.audio.adlmidiBank,
			reversestereo: s.audio.reverseStereo ? 1 : 0,
			gammalevel: s.graphics.gamma,
			vsync: s.graphics.vsync ? 1 : 0,
			fpsindicator: s.graphics.fps ? 1 : 0,
			grabinput: s.controls.grab ? 1 : 0,
			moviesubtitles: s.gameplay.movieSubtitles ? 1 : 0,
			movietexfilt: s.graphics.movieSmoothing ? 1 : 0,
			aspectx: s.graphics.aspectX,
			aspecty: s.graphics.aspectY,
		};
		if (s.graphics.resMode === 'fill' || s.graphics.resMode === '43') {
			values.autoresolution = 1;
			values.autoresolutionkeepaspect = s.graphics.resMode === '43' ? 1 : 0;
		} else {
			const res = resolutionValues(s);
			if (res) {
				values.autoresolution = 0;
				values.resolutionx = res.w;
				values.resolutiony = res.h;
			}
		}
		values.texfilt = {classic: 0, upscale: 1, linear: 2}[s.graphics.texFilter];
		values.texanisotropy = s.graphics.texAnisotropy ? 1 : 0;
		const written = new Set();
		const out = text.split(/\r?\n/).map(function (line) {
			const m = /^(\s*)([A-Za-z][A-Za-z0-9_]*)(\s*=\s*)(.*?)(\s*)$/.exec(line);
			if (!m)
				return line;
			const key = m[2].toLowerCase();
			if (!has(values, key))
				return line;
			written.add(key);
			return m[1] + m[2] + m[3] + values[key] + m[5];
		});
		// A minimal descent.cfg may not carry every field yet; append the ones
		// the modal owns so the next engine launch sees them too.
		const nativeNames = {
			digivolume: 'DigiVolume', musicvolume: 'MusicVolume', musictype: 'MusicType',
			adlmidi_enabled: 'ADLMIDI_Enabled', adlmidi_numberofchips: 'ADLMIDI_NumberOfChips',
			adlmidi_bank: 'ADLMIDI_Bank', reversestereo: 'ReverseStereo', gammalevel: 'GammaLevel',
			vsync: 'VSync', fpsindicator: 'FPSIndicator', grabinput: 'Grabinput',
			moviesubtitles: 'MovieSubtitles', movietexfilt: 'MovieTexFilt',
			autoresolution: 'AutoResolution', autoresolutionkeepaspect: 'AutoResolutionKeepAspect',
			resolutionx: 'ResolutionX', resolutiony: 'ResolutionY', texfilt: 'TexFilt',
			texanisotropy: 'TexAnisotropy', aspectx: 'AspectX', aspecty: 'AspectY',
		};
		for (const key of Object.keys(values))
			if (!written.has(key))
				out.push((nativeNames[key] || key) + '=' + values[key]);
		return out.join('\n');
	}

	// Parses the pilot's .plx option text, so importing a desktop pilot refreshes
	// the shell's HUD/cockpit, sensitivity, reticle and deadzone controls too.
	// Sections and keys follow write_player_dxx in similar/main/playsave.cpp.
	function settingsFromPlx(text) {
		if (typeof text !== 'string' || text.indexOf('[') < 0)
			return null;
		const patch = {graphics: {}, audio: {}, gameplay: {}, controls: {keyboardSens: {}, mouseSens: {}, mouseOverrun: {},
			joystickSens: {}, joystickDead: {}, joystickLinear: {}, joystickSpeed: {}}};
		let section = '';
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.trim();
			const header = /^\[([a-z0-9 ]+)\]$/i.exec(line);
			if (header) {
				section = header[1].toLowerCase();
				continue;
			}
			const kv = /^([a-z0-9_]+)\s*=\s*(.*)$/i.exec(line);
			if (!kv)
				continue;
			const key = kv[1].toLowerCase();
			const value = kv[2].trim();
			if (section === 'keyboard') {
				const m = /^sensitivity(\d+)$/.exec(key);
				if (m) {
					const axis = KEYBOARD_SENS_AXES[Number(m[1])];
					const v = intIn(value, 0, 16);
					if (axis && v !== undefined)
						patch.controls.keyboardSens[axis.key] = v;
				}
			} else if (section === 'joystick') {
				// Native write_player_dxx uses `linearity<i>`.  Accept the
				// short `linear<i>` spelling from older web exports too.
				const m = /^(sensitivity|linearity|linear|speed|deadzone)(\d+)$/.exec(key);
				if (m) {
					const axis = JOYSTICK_TUNING[Number(m[2])];
					const v = intIn(value, 0, 16);
					if (axis && v !== undefined) {
						const field = {sensitivity: 'joystickSens', linear: 'joystickLinear',
							linearity: 'joystickLinear', speed: 'joystickSpeed',
							deadzone: 'joystickDead'}[m[1]];
						patch.controls[field][axis.id] = v;
					}
				}
			} else if (section === 'mouse') {
				if (key === 'flightsim' || key === 'fsindi') {
					const b = intIn(value, 0, 1);
					if (b !== undefined) {
						if (key === 'flightsim')
							patch.controls.mouseFlightSim = b === 1;
						else
							patch.controls.mouseFSIndicator = b === 1;
					}
				} else if (key === 'fsdead') {
					const v = intIn(value, 0, 16);
					if (v !== undefined)
						patch.controls.mouseDead = v;
				} else {
					const m = /^(sensitivity|overrun)(\d+)$/.exec(key);
					if (m) {
						const axis = MOUSE_SENS_AXES[Number(m[2])];
						const v = intIn(value, 0, 16);
						if (axis && v !== undefined) {
							if (m[1] === 'sensitivity')
								patch.controls.mouseSens[axis.id] = v;
							else
								patch.controls.mouseOverrun[axis.id] = v;
						}
					}
				}
			} else if (section === 'cockpit') {
				if (key === 'hud') {
					const v = intIn(value, 0, 3);
					if (v !== undefined)
						patch.graphics.hudMode = v;
				} else if (key === 'mode') {
					const v = intIn(value, 0, 3);
					if (v !== undefined)
						patch.graphics.cockpit = v;
				} else if (key === 'rettype') {
					const v = intIn(value, 0, 8);
					if (v !== undefined)
						patch.graphics.reticleType = v;
				} else if (key === 'retsize') {
					const v = intIn(value, 0, 4);
					if (v !== undefined)
						patch.graphics.reticleSize = v;
				} else if (key === 'retrgba') {
					// retrgba is the native 0-32 scale, not 0-255.
					const parts = value.split(',').map(function (p) {
						const n = intIn(p, 0, 32);
						return n === undefined ? undefined : Math.round(n * 255 / 32);
					});
					if (parts.length === 4 && parts.every(function (p) { return p !== undefined; }))
						patch.graphics.reticleColor = parts;
				}
			} else if (section === 'toggles') {
				const v = intIn(value, 0, 1);
				const flags = intIn(value, 0, 7);
				if (key === 'multipinghud' && v !== undefined)
					patch.graphics.multiPing = v === 1;
				else if (key === 'autosaveinterval') {
					const a = intIn(value, 0, 65535);
					if (a !== undefined)
						patch.gameplay.autosaveInterval = a;
				} else if (key === 'marker') {
					const scancode = intIn(value, 0, 255);
					if (scancode !== undefined) {
						patch.controls.keys = patch.controls.keys || {};
						patch.controls.keys.marker = scancodeCode(scancode);
					}
				} else if (key === 'nofireautoselect') {
					const a = intIn(value, 0, 2);
					if (a !== undefined)
						patch.gameplay.autoSelect = a;
				} else if (key === 'cycleautoselectonly' && v !== undefined)
					patch.gameplay.cycleAutoSelect = v === 1;
				else if (key === 'bombgauge' && v !== undefined)
					patch.gameplay.bombGauge = v === 1;
				else if (key === 'escorthotkeys' && v !== undefined)
					patch.gameplay.escortHotKeys = v === 1;
				else if (key === 'thiefabsent' && v !== undefined)
					patch.gameplay.thiefAbsent = v === 1;
				else if (key === 'thiefnoenergyweapons') {
					const n = intIn(value, 0, 2);
					if (n !== undefined)
						patch.gameplay.thiefNoEnergyWeapons = n !== 0;
				}
				else if (key === 'persistentdebris' && v !== undefined)
					patch.gameplay.persistentDebris = v === 1;
				else if (key === 'prshot' && v !== undefined)
					patch.gameplay.prShot = v === 1;
				else if (key === 'noredundancy' && v !== undefined)
					patch.gameplay.noRedundancy = v === 1;
				else if (key === 'multimessages' && v !== undefined)
					patch.gameplay.multiMessages = v === 1;
				else if (key === 'norankings' && v !== undefined)
					patch.gameplay.noRankings = v === 1;
				else if (key === 'automapfreeflight' && v !== undefined)
					patch.gameplay.automapFreeFlight = v === 1;
				else if (key === 'cloakinvultimer' && v !== undefined)
					patch.gameplay.cloakInvulTimer = v === 1;
				else if (key === 'respawnkey' && v !== undefined)
					patch.gameplay.respawnAnyKey = v === 0;
				else if (key === 'mouselook' && flags !== undefined)
					patch.gameplay.mouseLook = {sp: !!(flags & 1), coop: !!(flags & 2), anarchy: !!(flags & 4)};
				else if (key === 'pitchlock' && flags !== undefined)
					patch.gameplay.pitchLock = {sp: !!(flags & 1), coop: !!(flags & 2), anarchy: !!(flags & 4)};
			} else if (section === 'graphics') {
				const v = intIn(value, 0, 1);
				if (key === 'alphaeffects' && v !== undefined)
					patch.graphics.alphaEffects = v === 1;
				else if (key === 'dynlightcolor' && v !== undefined)
					patch.graphics.dynLightColor = v === 1;
			} else if (section === 'weapon reorder' && (key === 'primary' || key === 'secondary')) {
				const size = orderSize('d1');
				const parts = value.split(',').map(function (p) { return hexByte(p); });
				const seen = new Set(parts);
				let valid = parts.length === size && parts.every(function (p) { return p !== undefined; }) &&
					seen.size === size && seen.has(255);
				for (let i = 0; valid && i < size - 1; i++)
					if (!seen.has(i))
						valid = false;
				if (valid) {
					if (key === 'primary')
						patch.gameplay.primaryOrder = {d1: parts};
					else
						patch.gameplay.secondaryOrder = {d1: parts};
				}
			} else if (section === 'weapon keys v2' && /^[0-9]$/.test(key)) {
				// Each line is "<text key>=<keyboard>,<joystick>,<mouse>" in hex.
				const parts = value.split(',').map(function (p) {
					return Number.parseInt(p.replace(/^0x/i, ''), 16);
				});
				if (parts.length !== 3 || parts.some(function (p) { return !Number.isFinite(p); }))
					continue;
				const n = key === '0' ? 10 : Number(key);
				patch.controls.keys = patch.controls.keys || {};
				patch.controls.weaponKeys = patch.controls.weaponKeys || {};
				patch.controls.weaponKeys['weapon_' + n] = scancodeCode(parts[0]);
				patch.controls.joystickWeapons = patch.controls.joystickWeapons || {};
				patch.controls.joystickWeapons['weapon_' + n] = parts[1] === 0xff ? null : parts[1];
				patch.controls.mouseWeapons = patch.controls.mouseWeapons || {};
				patch.controls.mouseWeapons['weapon_' + n] = parts[2] === 0xff ? null : parts[2];
			}
		}
		if (patch.controls.weaponKeys) {
			patch.controls.keys = Object.assign(patch.controls.keys || {}, patch.controls.weaponKeys);
			delete patch.controls.weaponKeys;
		}
		const empty = !Object.keys(patch.graphics).length && !Object.keys(patch.gameplay).length &&
			!Object.keys(patch.controls.keyboardSens).length && !Object.keys(patch.controls.mouseSens).length &&
			!Object.keys(patch.controls.mouseOverrun).length &&
			!Object.keys(patch.controls.joystickSens).length && !Object.keys(patch.controls.joystickDead).length &&
			!Object.keys(patch.controls.joystickLinear).length && !Object.keys(patch.controls.joystickSpeed).length &&
			patch.controls.mouseDead === undefined && patch.controls.mouseFlightSim === undefined &&
			patch.controls.mouseFSIndicator === undefined && !patch.controls.keys;
		return empty ? null : patch;
	}

	/*
	 * Deep-combine partial patches without filling in defaults, so a raw
	 * import only changes the fields it actually carries.  Later patches win.
	 */
	function combinePatches(patches) {
		const out = {};
		for (const p of patches) {
			if (!p)
				continue;
			for (const section of ['graphics', 'audio', 'gameplay']) {
				if (!p[section] || typeof p[section] !== 'object')
					continue;
				out[section] = out[section] || {};
				for (const key of Object.keys(p[section])) {
					const value = p[section][key];
					if ((key === 'mouseLook' || key === 'pitchLock' || key === 'primaryOrder' || key === 'secondaryOrder') &&
						value && typeof value === 'object') {
						out[section][key] = out[section][key] || {};
						for (const sub of Object.keys(value))
							out[section][key][sub] = value[sub];
					} else
						out[section][key] = value;
				}
			}
			if (!p.controls || typeof p.controls !== 'object')
				continue;
			out.controls = out.controls || {};
			for (const key of Object.keys(p.controls)) {
				if (key === 'keys' || key === 'altKeys' || key === 'keyboardSens' || key === 'mouseSens' ||
					key === 'mouseAxes' || key === 'mouseInvert' || key === 'mouseButtons' ||
					key === 'mouseOverrun' || key === 'mouseWeapons' || key === 'joystickButtons' ||
					key === 'joystickAltButtons' || key === 'joystickWeapons' || key === 'joystickAxes' ||
					key === 'joystickInvert' || key === 'joystickSens' || key === 'joystickDead' ||
					key === 'joystickLinear' || key === 'joystickSpeed') {
					out.controls[key] = out.controls[key] || {};
					for (const name of Object.keys(p.controls[key]))
						out.controls[key][name] = p.controls[key][name];
				} else
					out.controls[key] = p.controls[key];
			}
		}
		return Object.keys(out).length ? out : null;
	}

	/*
	 * Reads the stored native pilot files for a profile and returns the partial
	 * settings they describe.  Used to seed a profile the shell has never saved
	 * (so an existing desktop pilot keeps its volume, sensitivity and bindings)
	 * and to reconcile changes made in the in-game menus on exit.  Unreadable or
	 * missing files are ignored rather than failing the load.
	 */
	async function settingsFromPilotFiles(deps, game, callsign) {
		// A genuine IndexedDB failure rejects: the shell must not persist shell
		// defaults over a native profile it could not read.  Missing files and
		// unparseable records are still ignored below.
		const got = await readPilotFiles(deps, game, callsign);
		const patches = [];
		if (got.config) {
			try {
				validateConfig(got.config, 'descent.cfg');
				const patch = settingsFromConfig(textOf(got.config));
				if (patch)
					patches.push(patch);
			} catch (e) { /* an older config is still usable by the engine */ }
		}
		if (got.plx) {
			try {
				validatePlx(got.plx, 'pilot.plx', game);
				const patch = settingsFromPlx(textOf(got.plx));
				if (patch)
					patches.push(patch);
			} catch (e) { /* ignore an unrecognised option file */ }
		}
		if (got.plr) {
			try {
				const patch = settingsFromPlr(got.plr, game);
				if (patch)
					patches.push(patch);
			} catch (e) { /* ignore an unreadable pilot */ }
		}
		return combinePatches(patches);
	}

	/*
	 * Imports a desktop .plx/.plr or an exported bundle into the browser's IDBFS
	 * for `game`.  The pilot is installed under the current callsign's file name,
	 * so the engine loads it on the next start.  Resolves to
	 * {game, callsign, pilot, files, deleted, settings, shell}; settings is the
	 * partial settings patch found in a bundle or the native files (null when
	 * there are none), and shell holds the bundle's launch/smoothing preferences.
	 */
	async function importPilot(deps, game, callsign, filename, bytes) {
		const dir = gameDir(game);
		const base = String(filename || '').replace(/^.*[\\/]/, '');
		const m = /\.(zip|plx|plr)$/i.exec(base);
		if (!m)
			throw new Error('Choose a .zip bundle, or a .plx / .plr pilot file.');
		const ext = m[1].toLowerCase();
		const data = bytesOf(bytes);
		if (!data)
			throw new Error('That file could not be read.');
		if (ext === 'zip')
			checkSize(base, data);
		else if (data.length > MAX_PILOT_BYTES)
			throw new Error(base + ' is over the ' + (MAX_PILOT_BYTES / 1024) + ' KB pilot limit.');

		const paths = pilotPaths(game, callsign);
		let plx = null, plr = null, config = null;
		let manifest = null;
		let manifestCallsign = null;

		if (ext === 'zip') {
			const zip = zipLib(deps);
			let entries;
			try {
				entries = await zip.extractFiles(data, function (name) {
					return /\.(plx|plr)$/i.test(name) || /^descent\.cfg$/i.test(name) || /(^|\/)dxx-pilot\.json$/i.test(name);
				}, {maxBytes: MAX_BUNDLE_BYTES, inflate: deps.inflate, unique: false});
			} catch (e) {
				throw new Error('This .zip is not a usable pilot bundle: ' + (e && e.message || e));
			}
			// Reject an ambiguous archive before any file is processed: two
			// entries with the same basename (in different folders) would make
			// "which pilot is this?" depend on directory order.
			const counts = new Map();
			for (const entry of entries)
				counts.set(entry.basename, (counts.get(entry.basename) || 0) + 1);
			for (const pair of counts)
				if (pair[1] > 1)
					throw new Error('This .zip contains more than one ' + pair[0] + '; choose a single-pilot bundle.');
			const plxEntries = [], plrEntries = [];
			for (const entry of entries) {
				if (entry.basename === MANIFEST_NAME) {
					if (manifest)
						throw new Error('This .zip contains more than one ' + MANIFEST_NAME + '.');
					try {
						manifest = JSON.parse(textOf(entry.bytes));
					} catch (e) {
						throw new Error('This .zip has a malformed ' + MANIFEST_NAME + '.');
					}
					if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
						manifest.format !== BUNDLE_FORMAT || typeof manifest.version !== 'number' ||
						!Number.isInteger(manifest.version) || manifest.version < 1 || manifest.version > BUNDLE_VERSION)
						throw new Error('This .zip is not a DXX pilot bundle.');
					if (manifest.game !== 'd1' && manifest.game !== 'd2')
						throw new Error('This .zip is not a DXX pilot bundle (missing game).');
					if (manifest.game !== game)
						throw new Error('This bundle is for ' + (manifest.game === 'd1' ? 'Descent 1' : 'Descent 2') + '; switch games before importing it.');
					if (manifest.callsign !== undefined && manifest.callsign !== null) {
						if (typeof manifest.callsign !== 'string' || !callsignValue(manifest.callsign))
							throw new Error('This .zip has an invalid ' + MANIFEST_NAME + ' callsign.');
						manifestCallsign = manifest.callsign;
					}
					if (manifest.settings !== undefined && (manifest.settings === null || typeof manifest.settings !== 'object' || Array.isArray(manifest.settings)))
						throw new Error('This .zip has invalid settings in its ' + MANIFEST_NAME + '.');
					if (manifest.shell !== undefined && (manifest.shell === null || typeof manifest.shell !== 'object' || Array.isArray(manifest.shell)))
						throw new Error('This .zip has invalid shell preferences in its ' + MANIFEST_NAME + '.');
					if (manifest.shell) {
						if (manifest.shell.launchFullscreen !== undefined && typeof manifest.shell.launchFullscreen !== 'boolean')
							throw new Error('This .zip has an invalid launch preference in its ' + MANIFEST_NAME + '.');
						if (manifest.shell.smoothMs !== undefined &&
							(typeof manifest.shell.smoothMs !== 'number' || !Number.isFinite(manifest.shell.smoothMs) ||
							manifest.shell.smoothMs < 0 || manifest.shell.smoothMs > 500))
							throw new Error('This .zip has an invalid smoothing preference in its ' + MANIFEST_NAME + '.');
					}
				} else if (entry.basename === 'descent.cfg') {
					if (config)
						throw new Error('This .zip contains more than one descent.cfg.');
					config = entry.bytes;
				} else if (/\.plx$/i.test(entry.basename))
					plxEntries.push(entry);
				else if (/\.plr$/i.test(entry.basename))
					plrEntries.push(entry);
			}
			if (plxEntries.length > 1 || plrEntries.length > 1)
				throw new Error('This .zip contains more than one pilot file; choose a single-pilot bundle.');
			if (!plxEntries.length && !plrEntries.length)
				throw new Error('This .zip contains no .plx or .plr pilot file.');
			const stem = function (e) { return e.basename.replace(/\.[^.]+$/, '').toLowerCase(); };
			if (plxEntries.length && plrEntries.length && stem(plxEntries[0]) !== stem(plrEntries[0]))
				throw new Error('This .zip pairs a .plx and a .plr from different pilots.');
			const bundleStem = plxEntries.length ? stem(plxEntries[0]) : (plrEntries.length ? stem(plrEntries[0]) : '');
			if (manifestCallsign && bundleStem && pilotFileBase(manifestCallsign) !== bundleStem)
				throw new Error('This .zip\'s pilot files do not match its ' + MANIFEST_NAME + ' callsign.');
			if (plxEntries.length)
				plx = plxEntries[0].bytes;
			if (plrEntries.length)
				plr = plrEntries[0].bytes;
		} else if (ext === 'plx')
			plx = data;
		else
			plr = data;

		let plxPatch = null, plrPatch = null, configPatch = null;
		if (plx) {
			checkPilotFile('pilot.plx', plx, game);
			plxPatch = settingsFromPlx(textOf(plx));
		}
		if (plr) {
			checkPilotFile('pilot.plr', plr, game);
			plrPatch = settingsFromPlr(plr, game);
		}
		if (config) {
			validateConfig(config, 'descent.cfg');
			configPatch = settingsFromConfig(textOf(config));
		}

		// A bundle's manifest carries the shell's authoritative settings; native
		// files fill in whatever an older manifest leaves unspecified.  The result
		// stays a partial patch so an import never resets unrelated shell options.
		const patches = [];
		if (plxPatch)
			patches.push(plxPatch);
		if (plrPatch)
			patches.push(plrPatch);
		if (configPatch)
			patches.push(configPatch);
		if (manifest && manifest.settings && typeof manifest.settings === 'object')
			patches.push(manifest.settings);
		const settings = combinePatches(patches);

		// A bundle remembers its pilot's callsign; a raw file's name does.  Resolve
		// one valid destination before writing, so a shell with no (or an invalid)
		// callsign installs the files under the name the next launch will use.
		const fileStem = base.replace(/\.[a-z0-9]+$/i, '');
		const destCallsign = callsignValue(callsign) || callsignValue(manifestCallsign) ||
			callsignValue(fileStem) || 'pilot';
		const pilotBase = pilotFileBase(destCallsign);

		const puts = [];
		const deleted = [];
		const files = [];
		if (plx) {
			const path = dir + '/' + pilotBase + '.plx';
			puts.push({path: path, bytes: plx});
			files.push(path);
		}
		if (plr) {
			const path = dir + '/' + pilotBase + '.plr';
			puts.push({path: path, bytes: plr});
			files.push(path);
			if (!plx) {
				// The binary pilot carries the authoritative settings; a stale text
				// option file would otherwise override what was just imported.
				deleted.push(dir + '/' + pilotBase + '.plx');
			}
		}
		if (config) {
			const path = dir + '/descent.cfg';
			puts.push({path: path, bytes: config});
			files.push(path);
		}
		markPilotImport(dir, pilotBase);
		await idbfsPut(deps.indexedDB, IDBFS_ROOT, puts, deleted, typeof deps.now === 'function' ? deps.now() : Date.now());
		return {
			game: game,
			callsign: destCallsign,
			pilot: pilotBase,
			files: files,
			deleted: deleted,
			settings: settings,
			shell: manifest && manifest.shell ? normalizeShell(manifest.shell) : null,
		};
	}

	const api = {
		STORAGE_KEY: STORAGE_KEY, RESOLUTIONS: RESOLUTIONS, TEXTURE_FILTERS: TEXTURE_FILTERS, SMOOTHING: SMOOTHING,
		HUD_MODES: HUD_MODES, COCKPIT_MODES: COCKPIT_MODES, MISSILE_VIEW: MISSILE_VIEW,
		RETICLE_TYPES: RETICLE_TYPES, AUTOSELECT_MODES: AUTOSELECT_MODES, MUSIC_TYPES: MUSIC_TYPES,
		MOUSE_BUTTONS: MOUSE_BUTTONS, MOUSE_AXIS_VALUES: MOUSE_AXIS_VALUES,
		JOYSTICK_AXIS_VALUES: JOYSTICK_AXIS_VALUES, JOYSTICK_BUTTONS: JOYSTICK_BUTTONS,
		JOYSTICK_AXES: JOYSTICK_AXES, JOYSTICK_TUNING: JOYSTICK_TUNING, JOYSTICK_SLOTS: JOYSTICK_SLOTS,
		JOYSTICK_INDEX: (function () {
			const index = {};
			for (const id of Object.keys(JOYSTICK_SLOTS))
				index[id] = {d1: JOYSTICK_SLOTS[id].d1 ? JOYSTICK_SLOTS[id].d1[0] : undefined,
					d2: JOYSTICK_SLOTS[id].d2 ? JOYSTICK_SLOTS[id].d2[0] : undefined};
			return index;
		}()),
		MENU_ACTION: MENU_ACTION, CYCLE_MODES: CYCLE_MODES, DEFAULT_PRIMARY_ORDER: DEFAULT_PRIMARY_ORDER,
		DEFAULT_SECONDARY_ORDER: DEFAULT_SECONDARY_ORDER, orderSize: orderSize,
		SCANCODES: SCANCODES, UNBOUND: UNBOUND, RESERVED_CODES: RESERVED_CODES,
		SYSTEM_RESERVED_CODES: SYSTEM_RESERVED_CODES,
		MARKER_RESERVED_CODES: MARKER_RESERVED_CODES,
		KEY_ACTIONS: KEY_ACTIONS, WEAPON_ACTIONS: WEAPON_ACTIONS, ALL_ACTIONS: ALL_ACTIONS,
		KEYBOARD_SENS_AXES: KEYBOARD_SENS_AXES, MOUSE_SENS_AXES: MOUSE_SENS_AXES,
		actionsFor: actionsFor, weaponActions: weaponActions, indexFor: indexFor, mouseFor: mouseFor,
		joystickFor: joystickFor, joystickAltFor: joystickAltFor, joystickActions: joystickActions,
		defaults: defaults, sanitize: sanitize, load: load, save: save, isBindable: isBindable,
		isBindableForAction: isBindableForAction, callsignValue: callsignValue,
		rebind: rebind, clearAction: clearAction, resetKeys: resetKeys, resetAll: resetAll, merge: merge, toEngine: toEngine,
		resolution: resolution, resolutionValues: resolutionValues,
		applySettingsToPlx: applySettingsToPlx, applySettingsToPlr: applySettingsToPlr,
		applySettingsToConfig: applySettingsToConfig,
		IDBFS_ROOT: IDBFS_ROOT, PILOT_DIRS: PILOT_DIRS, IDBFS_VERSION: IDBFS_VERSION,
		MAX_PILOT_BYTES: MAX_PILOT_BYTES, MAX_BUNDLE_BYTES: MAX_BUNDLE_BYTES,
		BUNDLE_FORMAT: BUNDLE_FORMAT, MANIFEST_NAME: MANIFEST_NAME,
		pilotFileBase: pilotFileBase, pilotPaths: pilotPaths, checkPilotFile: checkPilotFile,
		inspectPlr: inspectPlr, settingsFromPlr: settingsFromPlr,
		readPilotFiles: readPilotFiles, buildBundle: buildBundle, buildRawPilot: buildRawPilot,
		importPilot: importPilot, settingsFromConfig: settingsFromConfig, settingsFromPlx: settingsFromPlx,
		settingsFromPilotFiles: settingsFromPilotFiles,
		validateConfig: validateConfig,
	};
	if (typeof module !== 'undefined' && module.exports)
		module.exports = api;
	else
		root.DxxSettings = api;
}(typeof window !== 'undefined' ? window : globalThis));
