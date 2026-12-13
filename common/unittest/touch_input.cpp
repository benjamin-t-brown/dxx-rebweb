/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"
#include "touch_input.h"
#include <limits>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth touch axes
#include <boost/test/unit_test.hpp>

using dcx::scale_touch_axis;

BOOST_AUTO_TEST_CASE(clamping_and_invalid_input)
{
	BOOST_TEST(scale_touch_axis(4, 1024) == 1024);
	BOOST_TEST(scale_touch_axis(-4, 1024) == -1024);
	BOOST_TEST(scale_touch_axis(std::numeric_limits<float>::infinity(), 1024) == 1024);
	BOOST_TEST(scale_touch_axis(std::numeric_limits<float>::quiet_NaN(), 1024) == 0);
}

BOOST_AUTO_TEST_CASE(dead_zone_and_frame_scaling)
{
	BOOST_TEST(scale_touch_axis(0, 1024) == 0);
	BOOST_TEST(scale_touch_axis(-0.07f, 1024) == 0);
	BOOST_TEST(scale_touch_axis(0.08f, 1024) == 0);
	BOOST_TEST(scale_touch_axis(0.54f, 1024) == 512, boost::test_tools::tolerance(0.000001));
	BOOST_TEST(scale_touch_axis(-0.54f, 2048) == -1024, boost::test_tools::tolerance(0.000001));
	BOOST_TEST(scale_touch_axis(1, 0) == 0);
}
