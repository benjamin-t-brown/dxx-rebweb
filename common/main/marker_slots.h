/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include <cstddef>

namespace dcx {

/* A player's markers are the game marker indices
 * [slot * markers_per_player, (slot + 1) * markers_per_player), which index
 * a table of table_size entries.  The dedicated host occupies slot 0, so a
 * match of eight pilots uses slots 0 through 8: the last seat's range begins
 * at or beyond the end of the table.  Code that derives a game marker index
 * from a player slot must check this before indexing the table.
 */
[[nodiscard]]
constexpr bool marker_range_fits_table(const unsigned player_slot, const unsigned markers_per_player, const std::size_t table_size)
{
	return markers_per_player && player_slot < table_size / markers_per_player;
}

}
