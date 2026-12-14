/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include "multi.h"
#include "sounds.h"

namespace dsx {

inline constexpr sound_effect player_weapon_hit_sound(const bool invulnerable, const bool friendly_fire_blocked)
{
	return (invulnerable || friendly_fire_blocked) ? sound_effect::SOUND_WEAPON_HIT_DOOR : sound_effect::SOUND_PLAYER_GOT_HIT;
}

}

#if DXX_USE_MULTIPLAYER
#include "fwd-gr.h"
#include "object.h"
#include <cstdlib>
#include <string>
#include <string_view>

namespace dsx {

inline bool multi_reticle_over_ship(const fix x, const fix y, const fix cx, const fix cy,
	const fix dx, const fix dy, const fix min_rx, const fix min_ry)
{
	const auto hit_rx = std::max(std::abs(static_cast<int64_t>(dx)), static_cast<int64_t>(min_rx));
	const auto hit_ry = std::max(std::abs(static_cast<int64_t>(dy)), static_cast<int64_t>(min_ry));
	return std::abs(static_cast<int64_t>(x) - cx) <= hit_rx && std::abs(static_cast<int64_t>(y) - cy) <= hit_ry;
}

inline std::string multi_hud_colored_name(const std::string_view name, const uint8_t color, const uint8_t hud_green)
{
	std::string text{CC_COLOR, static_cast<char>(color)};
	text.append(name);
	text.append({CC_COLOR, static_cast<char>(hud_green)});
	return text;
}

inline std::string multi_hud_kill_message(const std::string_view killer, const uint8_t killer_color,
	const std::string_view verb, const std::string_view victim, const uint8_t victim_color, const uint8_t hud_green)
{
	auto text = multi_hud_colored_name(killer, killer_color, hud_green);
	text.append(" ").append(verb).append(" ");
	text += multi_hud_colored_name(victim, victim_color, hud_green);
	text += '!';
	return text;
}

inline constexpr bool multi_blocks_friendly_fire(const game_mode_flags mode, const bool no_friendly_fire,
	const playernum_t victim, const playernum_t attacker, const bool same_team)
{
	return +(mode & GM_NETWORK) && no_friendly_fire && victim != attacker &&
		(+(mode & GM_MULTI_COOP) || (+(mode & GM_TEAM) && same_team));
}

inline constexpr bool multi_should_observe_player_hit(const game_mode_flags mode, const bool no_friendly_fire,
	const playernum_t victim, const playernum_t attacker, const bool same_team)
{
	return victim != attacker && !multi_blocks_friendly_fire(mode, no_friendly_fire, victim, attacker, same_team);
}

inline constexpr bool multi_reactor_is_invulnerable(const game_mode_flags mode, const netgame_rule_flags rules)
{
	return +(mode & GM_MULTI) && !(mode & GM_MULTI_COOP) &&
		(rules & netgame_rule_flags::reactor_invincible) != netgame_rule_flags::None;
}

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
