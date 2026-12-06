/*
 * This file is part of the DXX-Rebirth project <https://www.dxx-rebirth.com/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */
#include "rle.h"

#undef main	/* Boost.Test supplies the test entry point. */
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth bitmap pixel guard
#include <boost/test/unit_test.hpp>

/* Under DXX_DEDICATED, `piggy_bitmap_page_in` returns early, so `GameBitmaps`
 * entries have `bm_w == 0`, `bm_h == 0`, and `bm_data == nullptr`.  The shot
 * handlers `check_effect_blowup` (collide.cpp) and `check_trans_wall` (fvi.cpp)
 * compute `% bm_w` / `% bm_h` and sample pixels, so they must consult
 * `bitmap_has_pixel_data` first and skip the pixel test when it is false.
 */

BOOST_AUTO_TEST_CASE(empty_bitmap_has_no_pixel_data)
{
	const grs_bitmap bmp{};
	BOOST_CHECK_EQUAL(bmp.bm_w, 0u);
	BOOST_CHECK_EQUAL(bmp.bm_h, 0u);
	BOOST_CHECK(bmp.bm_data == nullptr);
	BOOST_CHECK(!bitmap_has_pixel_data(bmp));
}

BOOST_AUTO_TEST_CASE(partial_bitmap_has_no_pixel_data)
{
	static const color_palette_index pixel{};
	grs_bitmap zero_width{};
	zero_width.bm_h = 64;
	zero_width.bm_data = &pixel;
	BOOST_CHECK(!bitmap_has_pixel_data(zero_width));
	grs_bitmap zero_height{};
	zero_height.bm_w = 64;
	zero_height.bm_data = &pixel;
	BOOST_CHECK(!bitmap_has_pixel_data(zero_height));
	grs_bitmap no_data{};
	no_data.bm_w = no_data.bm_h = 64;
	BOOST_CHECK(!bitmap_has_pixel_data(no_data));
}

BOOST_AUTO_TEST_CASE(populated_bitmap_has_pixel_data)
{
	static const color_palette_index pixel{};
	grs_bitmap bmp{};
	bmp.bm_w = bmp.bm_h = 1;
	bmp.bm_data = &pixel;
	BOOST_CHECK(bitmap_has_pixel_data(bmp));
}
