/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include <algorithm>

namespace dcx {

struct status_bar_rect
{
	int x, y, w, h;
};

struct status_bar_layout
{
	int x, y;
	double scale_x, scale_y;

	constexpr status_bar_rect map_box(int left, int top, int right, int bottom) const
	{
		const auto round = [](double value) { return static_cast<int>(value + 0.5); };
		const auto l = round(left * scale_x);
		const auto t = round(top * scale_y);
		return {x + l, y + t, round(right * scale_x) - l, round(bottom * scale_y) - t};
	}
};

inline constexpr int status_bar_art_width = 320;
inline constexpr int status_bar_base_height = 200;

constexpr status_bar_layout make_compact_status_bar_layout(int width, int height, int art_height)
{
	// The bar occupies the bottom of the original 320x200 gauge coordinate space.
	const auto scale = std::min(height * 0.13 / art_height, width * 0.60 / status_bar_art_width);
	const auto scaled_width = static_cast<int>(status_bar_art_width * scale + 0.5);
	const auto scaled_height = static_cast<int>(status_bar_base_height * scale + 0.5);
	return {(width - scaled_width) / 2, height - scaled_height, scale, scale};
}

}
