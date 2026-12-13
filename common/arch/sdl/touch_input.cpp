/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#ifdef __EMSCRIPTEN__

#include <emscripten.h>
#include <utility>
#include "touch_input.h"
#include "endlevel.h"
#include "game.h"
#include "kconfig.h"
#include "multi.h"
#include "newdemo.h"
#include "object.h"

namespace dsx {

touch_axes web_touch_axes{};

namespace {

touch_context context = touch_context::menu;
std::array<unsigned, 2> pending_cycles{};
bool pending_menu{};

// A separate source bit keeps physical device holds intact on touch release.
constexpr unsigned touch_button_bit = 0x80;

void set_buttons(const unsigned mask)
{
	const auto set = [mask](uint8_t &field, const unsigned button) {
		field = (field & ~touch_button_bit) | ((mask & button) ? touch_button_bit : 0);
	};
	set(Controls.state.fire_primary, 1u << 0);
	set(Controls.state.fire_secondary, 1u << 1);
#if DXX_BUILD_DESCENT == 2
	set(Controls.state.afterburner, 1u << 2);
#endif
}

bool accepts_touch()
{
	return context == touch_context::flight && Player_dead_state == player_dead_state::no &&
		Endlevel_sequence == endlevel_sequence::off && Newdemo_state != ND_STATE_PLAYBACK;
}

}

void web_touch_reset()
{
	web_touch_axes = {};
	set_buttons(0);
	pending_cycles = {};
	pending_menu = false;
}

void web_touch_set_context(const touch_context next)
{
	if (next != touch_context::flight)
		web_touch_reset();
	if (std::exchange(context, next) == next)
		return;
	const auto name = next == touch_context::flight ? "flight" :
		next == touch_context::automap ? "automap" : "menu";
	EM_ASM({ Module.dxxSetTouchContext(UTF8ToString($0)); }, name);
}

bool web_touch_take_menu()
{
	return std::exchange(pending_menu, false) && accepts_touch();
}

std::array<unsigned, 2> web_touch_take_cycles()
{
	return std::exchange(pending_cycles, {});
}

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_axes(const float forward, const float slide_lr, const float slide_ud, const float pitch, const float heading, const float bank)
{
	if (accepts_touch() && !multi_spectator_active())
		web_touch_axes = {clamp_touch_axis(forward), clamp_touch_axis(slide_lr), clamp_touch_axis(slide_ud),
			clamp_touch_axis(pitch), clamp_touch_axis(heading), clamp_touch_axis(bank)};
}

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_buttons(const unsigned mask)
{
	if (accepts_touch() && !multi_spectator_active())
		set_buttons(mask);
}

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_cycle(const unsigned which)
{
	if (which < pending_cycles.size() && accepts_touch() && !multi_spectator_active())
	{
		auto &count = pending_cycles[which];
		if (count < 255)
			++count;
	}
}

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_menu()
{
	if (accepts_touch())
		pending_menu = true;
}

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_reset()
{
	web_touch_reset();
}

// Read-only telemetry for silent WASM verification.
extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_touch_debug_state()
{
	if (!Game_wind || Player_dead_state != player_dead_state::no || multi_spectator_active())
		return;
	const auto &player = *ConsoleObject;
	const auto &fvec = player.orient.fvec;
	const auto &info = player.ctype.player_info;
	const auto &axes = web_touch_axes;
	unsigned buttons = ((Controls.state.fire_primary & touch_button_bit) ? 1u : 0u) |
		((Controls.state.fire_secondary & touch_button_bit) ? 2u : 0u);
#if DXX_BUILD_DESCENT == 2
	if (Controls.state.afterburner & touch_button_bit)
		buttons |= 4u;
#endif
	EM_ASM({
		Module.dxxTouchDebugState = ({
			pos: [$0, $1, $2], forward: [$3, $4, $5], energy: $6,
			axes: [$7, $8, $9, $10, $11, $12], buttons: $13, weapons: [$14, $15]
		});
	}, player.pos.x, player.pos.y, player.pos.z, fvec.x, fvec.y, fvec.z, info.energy,
		axes.forward, axes.slide_lr, axes.slide_ud, axes.pitch, axes.heading, axes.bank,
		buttons, static_cast<unsigned>(info.Primary_weapon.get_active()), static_cast<unsigned>(info.Secondary_weapon.get_active()));
}

}

#endif
