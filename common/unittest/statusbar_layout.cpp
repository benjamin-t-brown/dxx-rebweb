/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"
#include "statusbar_layout.h"
#include <array>
#include <cmath>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth compact status bar layout
#include <boost/test/unit_test.hpp>

using namespace dcx;

BOOST_AUTO_TEST_CASE(compact_status_bar_landscape)
{
	struct screen_size { int width, height; };
	constexpr std::array<screen_size, 3> sizes{{{844, 390}, {932, 430}, {1280, 720}}};
	constexpr int art_height = 50;
	for (const auto [w, h] : sizes)
	{
		const auto layout = make_compact_status_bar_layout(w, h, art_height);
		const auto bar = layout.map_box(0, 200 - art_height, 320, 200);
		const auto primary = layout.map_box(34, 154, 90, 196);
		const auto secondary = layout.map_box(169, 154, 224, 196);
		BOOST_TEST(layout.scale_x == layout.scale_y);
		BOOST_TEST(std::abs(bar.h - h * 0.13) <= 1);
		BOOST_TEST(std::abs(bar.w - bar.h * 320.0 / art_height) <= 320.0 / art_height);
		BOOST_TEST(std::abs(2 * bar.x + bar.w - w) <= 1);
		BOOST_TEST(bar.w <= w * 0.60);
		BOOST_TEST(bar.y + bar.h == h);
		BOOST_TEST(primary.x + primary.w < secondary.x);
		for (const auto box : {primary, secondary})
		{
			BOOST_TEST(box.x >= bar.x);
			BOOST_TEST(box.y >= bar.y);
			BOOST_TEST(box.x + box.w <= bar.x + bar.w);
			BOOST_TEST(box.y + box.h <= h);
		}
	}
}
