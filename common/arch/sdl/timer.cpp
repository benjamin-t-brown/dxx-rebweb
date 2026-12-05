/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */
/*
 *
 * SDL library timer functions
 *
 */

#include <SDL.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

#include "fwd-game.h"
#include "maths.h"
#include "timer.h"
#include "config.h"
#include "game.h"
#include "multi.h"

namespace dcx {

static fix64 F64_RunTime = 0;

fix64 timer_update()
{
	static bool already_initialized;
	static fix64 last_tv;
	const fix64 cur_tv = static_cast<fix64>(SDL_GetTicks()) * F1_0 / 1000;
	const fix64 prev_tv = last_tv;
	fix64 runtime = F64_RunTime;
	last_tv = cur_tv;
	if (unlikely(!already_initialized))
	{
		already_initialized = true;
	}
	else if (likely(prev_tv < cur_tv)) // in case SDL_GetTicks wraps, don't update and have a little hickup
		F64_RunTime = (runtime += (cur_tv - prev_tv)); // increment! this value will overflow long after we are all dead... so why bother checking?
	return runtime;
}

fix64 timer_query(void)
{
	return (F64_RunTime);
}

#ifdef __EMSCRIPTEN__
static unsigned web_window_draw_depth;
static unsigned web_deferred_delay_ms;

void timer_begin_window_draw()
{
	++web_window_draw_depth;
}

void timer_end_window_draw()
{
	if (web_window_draw_depth)
		--web_window_draw_depth;
}

void timer_flush_deferred_delay()
{
	if (web_window_draw_depth)
		return;
	const unsigned pending = web_deferred_delay_ms;
	web_deferred_delay_ms = 0;
	/* gr_flip() already yielded one requestAnimationFrame (~16 ms).  Only
	 * sleep extra time for intentionally slow cadences (e.g. credits/movies)
	 * so normal 50-60 fps menus remain silky smooth at monitor refresh.
	 */
	if (pending > 20)
		emscripten_sleep(pending - 16);
}

/* Resolve on the next animation frame.  Browsers stop firing animation frame
 * callbacks for hidden tabs, so also resolve from a timer; otherwise the game
 * (and any network session it hosts or joined) would freeze solid while the
 * tab is in the background.  Whichever fires first wins; the other is
 * cancelled.
 */
EM_ASYNC_JS(void, dxx_web_yield_animation_frame, (), {
	if (Module.dxxFrameHook)
		Module.dxxFrameHook();
	await new Promise(resolve => {
		let done = false;
		let timer = 0;
		let raf = 0;
		const finish = () => {
			if (done)
				return;
			done = true;
			clearTimeout(timer);
			cancelAnimationFrame(raf);
			resolve();
		};
		raf = requestAnimationFrame(finish);
		timer = setTimeout(finish, 100);
	});
});

void timer_yield_frame()
{
	dxx_web_yield_animation_frame();
}

void timer_delay_ms(unsigned milliseconds)
{
	if (web_window_draw_depth)
	{
		if (milliseconds > web_deferred_delay_ms)
			web_deferred_delay_ms = milliseconds;
		return;
	}
	/* SDL_Delay would block the browser main thread.  emscripten_sleep
	 * unwinds the Asyncify stack and resumes from a setTimeout callback.
	 */
	emscripten_sleep(milliseconds);
}
#else
void timer_delay_ms(unsigned milliseconds)
{
	SDL_Delay(milliseconds);
}
#endif

// Replacement for timer_delay which considers calc time the program needs between frames (not reentrant)
void timer_delay_bound(const unsigned caller_bound)
{
	static uint32_t FrameStart;

	uint32_t start = FrameStart;
	const auto multiplayer{+(Game_mode & GM_MULTI)};
	const auto vsync{CGameCfg.VSync};
	const auto bound = vsync ? 1000u / MAXIMUM_FPS : caller_bound;
#ifdef __EMSCRIPTEN__
	/* Never spin.  Run the network pump once, then sleep (yielding to the
	 * browser through Asyncify) for the remainder of the interval.  Never
	 * yield mid-frame inside window_draw (doing so lets WebGL present and
	 * clear a half-drawn framebuffer, causing severe flicker in stacked
	 * windows like Customize Mouse/Keyboard).
	 */
	{
		if (multiplayer)
			multi_do_frame();
		uint32_t tv_now = SDL_GetTicks();
		if (web_window_draw_depth)
		{
			if (bound > web_deferred_delay_ms)
				web_deferred_delay_ms = bound;
			FrameStart = tv_now;
			return;
		}
		if (unlikely(start > tv_now))
			start = tv_now;
		const uint32_t elapsed = tv_now - start;
		if (elapsed < bound)
		{
			emscripten_sleep(bound - elapsed);
			tv_now = SDL_GetTicks();
		}
		else
			/* Even when the caller is already late, give the browser a
			 * chance to run its event loop.
			 */
			emscripten_sleep(0);
		FrameStart = tv_now;
	}
#else
	for (;;)
	{
		const uint32_t tv_now = SDL_GetTicks();
		if (multiplayer)
			multi_do_frame(); // during long wait, keep packets flowing
		if (!vsync)
			SDL_Delay(1);
		if (unlikely(start > tv_now))
			start = tv_now;
		if (unlikely(tv_now - start >= bound))
		{
			FrameStart = tv_now;
			break;
		}
	}
#endif
}

}
