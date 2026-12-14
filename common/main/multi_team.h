/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include "multi.h"

#if DXX_USE_MULTIPLAYER
#include "object.h"
#include <string_view>

namespace dsx {

inline void multi_set_default_team_names(per_team_array<callsign_t> &names)
{
	names[team_number::blue] = "Blue Team";
	names[team_number::red] = "Red Team";
}

inline callsign_t multi_hud_team_name(const callsign_t &name, const bool local_team)
{
	if (!local_team)
		return name;
	constexpr std::string_view suffix{" (you)"};
	const auto prefix_length = std::min(std::string_view{name}.size(), CALLSIGN_LEN - suffix.size());
	callsign_t label{};
	std::ranges::copy_n(name.a.begin(), prefix_length, label.a.begin());
	std::ranges::copy(suffix, label.a.begin() + prefix_length);
	return label;
}

inline void multi_refresh_team_appearance(const game_mode_flags mode, uint8_t &current_vector, const uint8_t new_vector,
	const std::span<const player> players, object_array &objects, auto refresh_ship, auto refresh_cockpit)
{
	if (!+(mode & GM_TEAM) || new_vector == current_vector)
		return;
	current_vector = new_vector;
	for (std::size_t slot = 0; slot < players.size(); ++slot)
	{
		const auto &player = players[slot];
		if (player.connected == player_connection_status::disconnected || player.objnum >= objects.get_count())
			continue;
		const auto obj = objects.vmptr.check_untrusted(player.objnum);
		if (obj && (*obj)->type == object_type::OBJ_PLAYER && (*obj)->id == slot)
			refresh_ship(**obj);
	}
	refresh_cockpit();
}

}

#endif
