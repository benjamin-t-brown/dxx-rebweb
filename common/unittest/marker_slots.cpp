/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 *
 * L-25: a dedicated host occupies player slot 0, so a match of eight pilots
 * spans nine slots while the D2 marker table has room for eight pilots'
 * markers.  The last seat's game marker indices lie beyond the table.  The
 * host once read the table there and sent the neighboring bytes to every
 * joiner as a marker at the origin, which the client rendered as a stray
 * marker object.
 */

#include "dxxsconf.h"
#include "marker_slots.h"
#include <cstddef>
#include <limits>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth marker slots
#include <boost/test/unit_test.hpp>

using namespace dcx;

namespace {

/* NUM_MARKERS and the per-player counts of similar/main/automap.cpp. */
constexpr std::size_t marker_table_size{16};
constexpr unsigned competitive_markers_per_player{2};
constexpr unsigned coop_markers_per_player_small_game{4};

}

BOOST_AUTO_TEST_CASE(eight_competitive_pilots_fit_the_table)
{
	for (unsigned slot{0}; slot < 8; ++slot)
	{
		BOOST_TEST(marker_range_fits_table(slot, competitive_markers_per_player, marker_table_size));
		/* Every marker of a fitting slot is an index of the table. */
		BOOST_TEST(slot * competitive_markers_per_player + (competitive_markers_per_player - 1) < marker_table_size);
	}
}

BOOST_AUTO_TEST_CASE(ninth_slot_of_a_dedicated_game_does_not_fit)
{
	/* Netgame.max_numplayers is 9 with a dedicated host: slot 8's markers are
	 * game marker indices 16 and 17. */
	BOOST_TEST(!marker_range_fits_table(8, competitive_markers_per_player, marker_table_size));
	BOOST_TEST(!marker_range_fits_table(9, competitive_markers_per_player, marker_table_size));
}

BOOST_AUTO_TEST_CASE(cooperative_range_ends_at_the_table)
{
	for (unsigned slot{0}; slot < 4; ++slot)
		BOOST_TEST(marker_range_fits_table(slot, coop_markers_per_player_small_game, marker_table_size));
	BOOST_TEST(!marker_range_fits_table(4, coop_markers_per_player_small_game, marker_table_size));
}

BOOST_AUTO_TEST_CASE(degenerate_inputs_do_not_fit)
{
	BOOST_TEST(!marker_range_fits_table(0, 0, marker_table_size));
	BOOST_TEST(!marker_range_fits_table(0, marker_table_size + 1, marker_table_size));
	BOOST_TEST(!marker_range_fits_table(std::numeric_limits<unsigned>::max(), competitive_markers_per_player, marker_table_size));
	/* A single-player game has every marker to itself. */
	BOOST_TEST(marker_range_fits_table(0, 9, marker_table_size));
}
