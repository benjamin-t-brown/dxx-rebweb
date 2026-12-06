/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */
/*
 *
 * SDL Event related stuff
 *
 *
 */

#include <ranges>
#include <SDL.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif
#include <stdio.h>
#include <stdlib.h>
#include "event.h"
#include "key.h"
#include "mouse.h"
#include "window.h"
#include "timer.h"
#include "cmd.h"
#include "config.h"
#include "inferno.h"

#include "joy.h"
#include "args.h"
#include "partial_range.h"

namespace dcx {

namespace {

struct event_poll_state
{
	uint8_t clean_uniframe{1};
	const window *const front_window = window_get_front();
	window_event_result highest_result = window_event_result::ignored;
	void process_event_batch(std::ranges::subrange<const SDL_Event *>);
};

}

#if SDL_MAJOR_VERSION == 2
extern SDL_Window *g_pRebirthSDLMainWindow;

static void windowevent_handler(const SDL_WindowEvent &windowevent)
{
	switch (windowevent.event)
	{
		case SDL_WINDOWEVENT_SIZE_CHANGED:
			{
				const d_window_size_event e{windowevent.data1, windowevent.data2};
				event_send(e);
				break;
			}
	}
}
#endif

namespace {

static void event_notify_begin_loop()
{
	const d_event_begin_loop event;
	event_send(event);
}

static void event_notify_end_loop()
{
	event_send(d_event_end_loop{});
}

}

window_event_result event_poll()
{
	event_poll_state state;
	event_notify_begin_loop();

	for (;;)
	{
	// If the front window changes, exit this loop, otherwise unintended behavior can occur
	// like pressing 'Return' really fast at 'Difficulty Level' causing multiple games to be started
		if (state.front_window != window_get_front())
			break;
		std::array<SDL_Event, 128> events;

		SDL_PumpEvents();
#if SDL_MAJOR_VERSION == 1
		const auto peep = SDL_PeepEvents(events.data(), events.size(), SDL_GETEVENT, SDL_ALLEVENTS);
#elif SDL_MAJOR_VERSION == 2
		const auto peep = SDL_PeepEvents(events.data(), events.size(), SDL_GETEVENT, SDL_FIRSTEVENT, SDL_LASTEVENT);
#endif
		if (peep <= 0)
			break;
		state.process_event_batch(unchecked_partial_range(events, static_cast<unsigned>(peep)));
		if (state.highest_result == window_event_result::deleted)
			break;
	}
	// Send the idle event if there were no other events (or they were ignored)
	if (state.highest_result == window_event_result::ignored)
	{
		const d_event ievent{event_type::idle};
		state.highest_result = std::max(event_send(ievent), state.highest_result);
	}
	else
	{
#if DXX_USE_EDITOR
		event_reset_idle_seconds();
#endif
	}
	mouse_cursor_autohide();
	event_notify_end_loop();
	return state.highest_result;
}

void event_poll_state::process_event_batch(const std::ranges::subrange<const SDL_Event *> events)
{
	for (auto &&event : events)
	{
		window_event_result result;
		switch(event.type) {
#if SDL_MAJOR_VERSION == 2
			case SDL_WINDOWEVENT:
				windowevent_handler(event.window);
				continue;
#endif
			case SDL_KEYDOWN:
			case SDL_KEYUP:
				if (clean_uniframe)
				{
					clean_uniframe=0;
					unicode_frame_buffer = {};
				}
				result = key_handler(&event.key);
				break;
			case SDL_MOUSEBUTTONDOWN:
			case SDL_MOUSEBUTTONUP:
				if (CGameArg.CtlNoMouse)
					continue;
				result = mouse_button_handler(&event.button);
				break;
			case SDL_MOUSEMOTION:
				if (CGameArg.CtlNoMouse)
					continue;
				result = mouse_motion_handler(&event.motion);
				break;
#if SDL_MAJOR_VERSION == 2
			case SDL_MOUSEWHEEL:
				if (CGameArg.CtlNoMouse)
					continue;
				result = mouse_wheel_handler(&event.wheel);
				break;
#endif
#if DXX_MAX_JOYSTICKS
#if SDL_MAJOR_VERSION == 2
#if DXX_MAX_BUTTONS_PER_JOYSTICK
			case SDL_CONTROLLERBUTTONDOWN:
			case SDL_CONTROLLERBUTTONUP:
				if (CGameArg.CtlNoJoystick)
					continue;
				result = gc_button_handler(&event.cbutton);
				break;
#endif
#if DXX_MAX_AXES_PER_JOYSTICK
			case SDL_CONTROLLERAXISMOTION:
				if (CGameArg.CtlNoJoystick)
					continue;
#if (DXX_MAX_BUTTONS_PER_JOYSTICK || DXX_MAX_HATS_PER_JOYSTICK)
				highest_result = std::max(gc_axisbutton_handler(&event.caxis), highest_result);
#endif
				result = gc_axis_handler(&event.caxis);
				break;
#endif
			case SDL_CONTROLLERDEVICEADDED:
				result = gc_device_added(&event.cdevice);
				break;
			case SDL_CONTROLLERDEVICEREMOVED:
				result = gc_device_removed(&event.cdevice);
				break;
#endif
			case SDL_JOYBUTTONDOWN:
			case SDL_JOYBUTTONUP:
				if (CGameArg.CtlNoJoystick)
					continue;
				result = joy_button_handler(&event.jbutton);
				break;
			case SDL_JOYAXISMOTION:
				if (CGameArg.CtlNoJoystick)
					continue;
#if DXX_MAX_BUTTONS_PER_JOYSTICK || DXX_MAX_HATS_PER_JOYSTICK
				highest_result = std::max(joy_axisbutton_handler(&event.jaxis), highest_result);
#endif
				result = joy_axis_handler(&event.jaxis);
				break;
			case SDL_JOYHATMOTION:
				if (CGameArg.CtlNoJoystick)
					continue;
				result = joy_hat_handler(&event.jhat);
				break;
			case SDL_JOYBALLMOTION:
				continue;
#endif
			case SDL_QUIT: {
				result = call_default_handler(d_event{event_type::quit});
				break;
			}
			default:
				continue;
		}
		highest_result = std::max(result, highest_result);
	}
}

void event_flush()
{
	std::array<SDL_Event, 128> events;
	for (;;)
	{
		SDL_PumpEvents();
#if SDL_MAJOR_VERSION == 1
		const auto peep = SDL_PeepEvents(events.data(), events.size(), SDL_GETEVENT, SDL_ALLEVENTS);
#elif SDL_MAJOR_VERSION == 2
		const auto peep = SDL_PeepEvents(events.data(), events.size(), SDL_GETEVENT, SDL_FIRSTEVENT, SDL_LASTEVENT);
#endif
		if (peep != events.size())
			break;
	}
}

window_event_result call_default_handler(const d_event &event)
{
	return standard_handler(event);
}

window_event_result event_send(const d_event &event)
{
	window *wind;
	window_event_result handled = window_event_result::ignored;

	for (wind = window_get_front(); wind && handled == window_event_result::ignored; wind = window_get_prev(*wind))
		if (wind->is_visible())
		{
			handled = wind->send_event(event);

			if (handled == window_event_result::deleted) // break away if necessary: window_send_event() could have closed wind by now
				break;
			if (wind->is_modal())
				break;
		}
	
	if (handled == window_event_result::ignored)
		return call_default_handler(event);

	return handled;
}

// Process the first event in queue, sending to the appropriate handler
// This is the new object-oriented system
// Uses the old system for now, but this may change
#ifdef __EMSCRIPTEN__
static bool web_pending_resize;
static int web_pending_resize_w;
static int web_pending_resize_h;

static void dispatch_pending_web_resize()
{
	if (!web_pending_resize)
		return;
	const int w = web_pending_resize_w;
	const int h = web_pending_resize_h;
	web_pending_resize = false;
	if (w >= 320 && h >= 200)
	{
		const d_window_size_event e{w, h};
		/* The default handler owns the screen mode and gameplay layout.
		 * The window handlers own per-window canvases (notably the
		 * automap's private subcanvas), so notify them too.  Unlike
		 * event_send(), call_default_handler() is not blocked by a modal
		 * front window, which is why the default handler must run first.
		 */
		call_default_handler(e);
		event_send(e);
	}
}
#endif

window_event_result event_process(void)
{
	window *wind = window_get_front();
	window_event_result highest_result;

	timer_update();
#ifdef __EMSCRIPTEN__
	dispatch_pending_web_resize();
#endif

	highest_result = event_poll();	// send input events first

	cmd_queue_process();

	// Doing this prevents problems when a draw event can create a newmenu,
	// such as some network menus when they report a problem
	// Also checking for window_event_result::deleted in case a window was created
	// with the same pointer value as the deleted one
	if ((highest_result == window_event_result::deleted) || (window_get_front() != wind))
	{
#ifdef __EMSCRIPTEN__
		/* No frame is drawn on this path, so gr_flip will not yield.  Callers
		 * that loop on event_process must still hand control back to the
		 * browser, or the page would hang.
		 */
		timer_yield_frame();
#endif
		return highest_result;
	}

	const d_event event{event_type::window_draw};	// then draw all visible windows
#ifdef __EMSCRIPTEN__
	timer_begin_window_draw();
#endif
	for (wind = window_get_first(); wind != nullptr;)
	{
		if (wind->is_visible())
		{
			auto prev = window_get_prev(*wind);
			auto result = wind->send_event(event);
			highest_result = std::max(result, highest_result);
			if (result == window_event_result::deleted)
			{
				if (!prev)
				{
					wind = window_get_first();
					continue;
				}
				wind = prev;	// take the previous window and get the next one from that (if prev isn't nullptr)
			}
		}
		wind = window_get_next(*wind);
	}
#ifdef __EMSCRIPTEN__
	timer_end_window_draw();
#endif

	gr_flip();
#ifdef __EMSCRIPTEN__
	timer_flush_deferred_delay();
#endif

	return highest_result;
}

namespace {

#ifdef __EMSCRIPTEN__
/* True while the game wants the browser to hold pointer lock on the canvas.
 * Shared with pre.js through Module.dxxPointerLockWanted, which decides
 * whether a canvas click requests the lock.
 */
bool web_pointer_lock_wanted;

static void web_set_pointer_lock_wanted(const bool wanted)
{
	web_pointer_lock_wanted = wanted;
	EM_ASM({
		/* Let pre.js notice a deliberate release while the browser still
		 * holds the lock.  The pointerlockchange that follows is part of a
		 * normal window transition, not an Esc press.
		 */
		if (Module.dxxSetPointerLockWanted)
			Module.dxxSetPointerLockWanted(!!$0);
		else
			Module.dxxPointerLockWanted = !!$0;
		if (Module.dxxOnFocusChange)
			Module.dxxOnFocusChange(!!$0);
	}, wanted);
}
#endif

template <bool activate_focus>
static void event_change_focus()
{
	const auto enable_grab = activate_focus && CGameCfg.Grabinput && likely(!CGameArg.DbgForbidConsoleGrab);
#ifdef __EMSCRIPTEN__
	web_set_pointer_lock_wanted(enable_grab);
#endif
#if SDL_MAJOR_VERSION == 1
	SDL_WM_GrabInput(enable_grab ? SDL_GRAB_ON : SDL_GRAB_OFF);
#elif SDL_MAJOR_VERSION == 2
	SDL_SetWindowGrab(g_pRebirthSDLMainWindow, enable_grab ? SDL_TRUE : SDL_FALSE);
#ifdef __EMSCRIPTEN__
	/* SDL relative mode hides the canvas cursor even when the browser
	 * refused pointer lock. Pointer Lock supplies relative motion on web,
	 * so it must be the sole authority for hiding the cursor.
	 */
	SDL_SetRelativeMouseMode(SDL_FALSE);
#else
	SDL_SetRelativeMouseMode(enable_grab ? SDL_TRUE : SDL_FALSE);
#endif
#endif
	if (activate_focus)
		mouse_disable_cursor();
	else
		mouse_enable_cursor();
}

}

void event_enable_focus()
{
	event_change_focus<true>();
}

void event_disable_focus()
{
	event_change_focus<false>();
}

#ifdef __EMSCRIPTEN__
/* Keep the browser's accidental-close guard in sync with a running game. */
void event_set_web_gameplay_active(const bool active)
{
	EM_ASM({
		Module.dxxGameplayActive = !!$0;
	}, active ? 1 : 0);
}
#endif

#if DXX_USE_EDITOR
static fix64 last_event = 0;

void event_reset_idle_seconds()
{
	last_event = timer_query();
}

fix event_get_idle_seconds()
{
	return (timer_query() - last_event)/F1_0;
}
#endif

}

#ifdef __EMSCRIPTEN__
extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_viewport_resized(const int w, const int h)
{
	dcx::web_pending_resize_w = w;
	dcx::web_pending_resize_h = h;
	dcx::web_pending_resize = true;
}

/* A lock change can swallow mouse releases, so reset mouse state immediately. */
extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_pointer_lock_changed(const int locked)
{
	// SDL also generates absolute motion on mouse enter/leave. Discard any
	// queued motion from the previous lock state before processing new input.
	SDL_FlushEvent(SDL_MOUSEMOTION);
	dcx::mouse_flush();
	if (locked)
		dcx::mouse_disable_cursor();
	else
		dcx::mouse_enable_cursor();
}

/* pre.js calls this on beforeunload, blur and hidden visibility.  The browser
 * can swallow the keyup of a held key (for example, when the leave-site prompt
 * is cancelled), which would leave it stuck in keyd_pressed.
 */
extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_release_all_keys()
{
	dcx::key_flush();
}

/* Lets the headless verifier observe keyd_pressed (for example KEY_LCTRL). */
extern "C" EMSCRIPTEN_KEEPALIVE int dxx_web_key_held(const int keycode)
{
	return dcx::keyd_pressed[keycode] ? 1 : 0;
}

/* pre.js calls this after an unexpected unlock with no matching Escape. */
extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_pointer_lock_fallback_escape()
{
	if (!dcx::web_pointer_lock_wanted)
		return;
	for (const Uint32 type : {SDL_KEYDOWN, SDL_KEYUP})
	{
		SDL_Event e{};
		e.type = type;
		e.key.state = type == SDL_KEYDOWN ? SDL_PRESSED : SDL_RELEASED;
		e.key.keysym.scancode = SDL_SCANCODE_ESCAPE;
		e.key.keysym.sym = SDLK_ESCAPE;
		SDL_PushEvent(&e);
	}
}
#endif
