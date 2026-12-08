/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include "byteutil.h"
#include "game.h"
#include "laser.h"
#include "multiinternal.h"
#include "strutil.h"
#include "weapon.h"
#include <bitset>
#include <string_view>

namespace dsx {

struct multiplayer_command_view
{
	multiplayer_command_t type;
	std::span<const uint8_t> bytes;
};

enum class multiplayer_client_role : uint8_t
{
	player,
	spectator,
};

inline std::optional<multiplayer_command_view> read_multiplayer_command(std::span<const uint8_t> &remaining)
{
	constexpr std::size_t lengths[] = {
#define DXX_COMMAND_LENGTH(name, size) size,
		for_each_multiplayer_command(DXX_COMMAND_LENGTH)
#undef DXX_COMMAND_LENGTH
	};
	if (remaining.empty())
		return std::nullopt;
	const auto type = remaining.front();
	if (type >= std::size(lengths) || lengths[type] > remaining.size())
		return std::nullopt;
	const auto bytes = remaining.first(lengths[type]);
	remaining = remaining.subspan(bytes.size());
	return multiplayer_command_view{static_cast<multiplayer_command_t>(type), bytes};
}

inline bool allowed_multiplayer_fire(const multiplayer_command_view &command, const netflag_flag allowed, const laser_level granted_level)
{
	using enum netflag_flag;
	const auto enabled = [allowed](const netflag_flag item) {
		return (underlying_value(allowed) & underlying_value(item)) != 0;
	};
	const auto raw = command.bytes[2];
	const auto is_bomb = command.type == multiplayer_command_t::MULTI_FIRE_BOMB;
	if (raw == FLARE_ADJUST)
		return !is_bomb;
	if (raw >= MISSILE_ADJUST)
	{
		constexpr netflag_flag secondary[]{
			None, NETFLAG_DOHOMING, NETFLAG_DOPROXIM, NETFLAG_DOSMART, NETFLAG_DOMEGA,
#if DXX_BUILD_DESCENT == 2
			NETFLAG_DOFLASH, NETFLAG_DOGUIDED, NETFLAG_DOSMARTMINE, NETFLAG_DOMERCURY, NETFLAG_DOSHAKER,
#endif
		};
		const auto index = static_cast<unsigned>(raw - MISSILE_ADJUST);
		return index < std::size(secondary) &&
			is_bomb == (weapon_index_is_player_bomb(static_cast<secondary_weapon_index>(index)) != 0) &&
			(!is_bomb || GET_INTEL_SHORT(&command.bytes[17]) < MAX_OBJECTS) &&
			(secondary[index] == None || enabled(secondary[index]));
	}

	constexpr netflag_flag primary[]{
		None, NETFLAG_DOVULCAN, NETFLAG_DOSPREAD, NETFLAG_DOPLASMA, NETFLAG_DOFUSION,
#if DXX_BUILD_DESCENT == 2
		None, NETFLAG_DOGAUSS, NETFLAG_DOHELIX, NETFLAG_DOPHOENIX, NETFLAG_DOOMEGA,
#endif
	};
	const auto level = static_cast<laser_level>(command.bytes[3]);
	if (is_bomb || raw >= std::size(primary) || level > DXX_MAXIMUM_LASER_LEVEL)
		return false;
#if DXX_BUILD_DESCENT == 2
	// The regular laser opcode also encodes super laser shots via its level.
	if (raw == underlying_value(primary_weapon_index::super_laser))
		return false;
#endif
	if (raw != underlying_value(primary_weapon_index::laser))
		return enabled(primary[raw]);
	if ((command.bytes[4] & LASER_QUAD) && !enabled(NETFLAG_DOQUAD))
		return false;
	if (level <= granted_level || level == laser_level::_1)
		return true;
#if DXX_BUILD_DESCENT == 2
	if (level > MAX_LASER_LEVEL)
		return enabled(NETFLAG_DOSUPERLASER);
#endif
	return enabled(NETFLAG_DOLASER);
}

inline bool authorize_client_command(const multiplayer_command_view &command, const playernum_t sender, const netflag_flag allowed, const laser_level granted_level,
	[[maybe_unused]] const game_mode_flags mode, [[maybe_unused]] const bool can_score,
	const multiplayer_client_role role = multiplayer_client_role::player)
{
	using enum multiplayer_command_t;
	if (role == multiplayer_client_role::spectator)
	{
		/* A spectator may talk, but it may not fire, move, pick up, score,
		 * open doors, or claim any other gameplay mutation. */
		return command.type == MULTI_MESSAGE && command.bytes[1] == sender;
	}
	switch (command.type)
	{
		case MULTI_GMODE_UPDATE:
		case MULTI_DO_BOUNTY:
		case MULTI_KILL_HOST:
		case MULTI_CONTROLCEN:
		case MULTI_KILLGOALS:
		case MULTI_HEARTBEAT:
		case MULTI_SAVE_GAME:
		case MULTI_RESTORE_GAME:
#if DXX_BUILD_DESCENT == 2
		case MULTI_FINISH_GAME:
		case MULTI_WALL_STATUS:
		case MULTI_LIGHT:
		case MULTI_START_TRIGGER:
		case MULTI_SEISMIC:
		case MULTI_STOLEN_ITEMS:
#endif
			return false;
		case MULTI_MESSAGE:
			return command.bytes[1] == sender;
		case MULTI_FIRE:
		case MULTI_FIRE_TRACK:
		case MULTI_FIRE_BOMB:
			return command.bytes[1] == sender && allowed_multiplayer_fire(command, allowed, granted_level);
#if DXX_BUILD_DESCENT == 2
		case MULTI_CAPTURE_BONUS:
			// Capture has a fixed score, and only the scorer may claim it.
			return command.bytes[1] == sender && game_mode_capture_flag(mode) && can_score;
		case MULTI_ORB_BONUS:
			return command.bytes[1] == sender && game_mode_hoard(mode) && can_score &&
				command.bytes[2] > 0 && command.bytes[2] <= player_info::max_hoard_orbs;
#endif
		default:
			return true;
	}
}

inline std::string_view multi_chat_addressee(const std::string_view message)
{
	const auto colon = message.find(": ");
	return colon >= 1 && colon <= CALLSIGN_LEN ? message.substr(0, colon) : std::string_view{};
}

template <std::size_t Count>
std::bitset<Count> multi_chat_name_matches(const std::string_view addressee, const std::array<std::string_view, Count> &names)
{
	std::bitset<Count> exact, prefix;
	for (std::size_t i = 0; i < Count; ++i)
	{
		const auto name = names[i];
		if (name.size() < addressee.size() || d_strnicmp(name.data(), addressee.data(), addressee.size()))
			continue;
		(name.size() == addressee.size() ? exact : prefix).set(i);
	}
	return exact.any() ? exact : prefix;
}

inline std::bitset<MAX_PLAYERS> multi_chat_resolve(const std::string_view addressee,
	const std::array<std::string_view, MAX_PLAYERS> &callsigns,
	const std::optional<std::array<std::string_view, 2>> &teams, const uint8_t team_vector,
	const unsigned slot_offset = 0)
{
	std::bitset<MAX_PLAYERS> recipients;
	if (addressee.empty())
		return recipients.set();
	if (teams)
	{
		auto team = multi_chat_name_matches(addressee, *teams);
		if (addressee.size() == 1 && (addressee.front() == '1' || addressee.front() == '2'))
			team.reset().set(addressee.front() - '1');
		if (team.any())
		{
			if (team.count() == 1)
				for (unsigned i = 0; i < MAX_PLAYERS; ++i)
					recipients[i] = !callsigns[i].empty() && i >= slot_offset && team[(team_vector >> (i - slot_offset)) & 1];
			return recipients;
		}
	}
	const auto players = multi_chat_name_matches(addressee, callsigns);
	return players.count() == 1 ? players : recipients;
}

netflag_flag multi_get_allowed_fire_items(const netgame_info &);
std::bitset<MAX_PLAYERS> multi_chat_recipients(std::string_view, playernum_t origin);

}
