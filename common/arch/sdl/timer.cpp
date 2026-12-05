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
	 * browser through Asyncify) for the remainder of the interval.  The
	 * browser clamps timers, so the actual delay can be longer; that only
	 * lowers the frame rate and cannot hang the page.
	 */
	{
		if (multiplayer)
			multi_do_frame();
		uint32_t tv_now = SDL_GetTicks();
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
