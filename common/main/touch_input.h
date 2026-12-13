/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include <algorithm>

namespace dcx {

[[nodiscard]]
constexpr float clamp_touch_axis(const float axis)
{
	return axis == axis ? std::clamp(axis, -1.0f, 1.0f) : 0.0f;
}

[[nodiscard]]
constexpr double scale_touch_axis(const float axis, const double frame_time)
{
	constexpr float dead_zone = 0.08f;
	const auto clamped = clamp_touch_axis(axis);
	const auto magnitude = clamped < 0 ? -clamped : clamped;
	if (magnitude <= dead_zone)
		return 0;

	// Rescale the live range to keep full thrust and continuous response.
	const auto time = ((magnitude - dead_zone) / (1 - dead_zone)) * frame_time;
	return clamped < 0 ? -time : time;
}

}

#ifdef __EMSCRIPTEN__
#include <array>
#include "dsx-ns.h"

namespace dsx {

struct touch_axes
{
	float forward, slide_lr, slide_ud, pitch, heading, bank;
};

enum class touch_context { flight, menu, automap };

extern touch_axes web_touch_axes;
void web_touch_reset();
void web_touch_set_context(touch_context);
bool web_touch_take_menu();
std::array<unsigned, 2> web_touch_take_cycles();

}
#endif
