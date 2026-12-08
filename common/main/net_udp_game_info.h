/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include "compiler-range_for.h"
#include "d_enumerate.h"
#include "game.h"
#include "net_udp_v17.h"
#include "weapon.h"
#include <limits>

namespace dsx::udp_game_info {
namespace wire = ::dcx::udp_packet;

constexpr bool valid_game_info_mode(const network_game_type mode)
{
#if DXX_BUILD_DESCENT == 1
	return mode <= network_game_type::cooperative || mode == network_game_type::bounty;
#else
	return mode <= network_game_type::bounty;
#endif
}

[[nodiscard]] inline bool read_game_info_lite(const std::span<const uint8_t> buf,
	const std::array<short, 3> &expected_version, UDP_netgame_info_lite &recv_game)
{
	wire::reader input(buf);
	if (input.u8() != underlying_value(upid::game_info_lite))
		return false;

	for (auto &version : recv_game.program_iver)
		version = input.le16<int16_t>();
	if (recv_game.program_iver != expected_version)
		return false;

	recv_game.GameID = input.le32<int32_t>();
	recv_game.levelnum = input.le32<int32_t>();
	recv_game.gamemode = network_game_type{input.u8()};
	if (!wire::valid_level(recv_game.levelnum) || !valid_game_info_mode(recv_game.gamemode))
		return false;
	recv_game.RefusePlayers = input.u8();
	recv_game.difficulty = input.u8();
	const auto game_status = build_network_state_from_untrusted(input.u8());
	if (!game_status)
		return false;
	recv_game.game_status = *game_status;
	recv_game.numconnected = input.u8();
	recv_game.max_numplayers = input.u8();
	recv_game.num_spectators = input.u8();
	recv_game.max_spectators = input.u8();
	if (recv_game.num_spectators > max_spectator_slots || recv_game.max_spectators > max_spectator_slots || recv_game.num_spectators > recv_game.max_spectators)
		return false;
	if (!wire::valid_player_counts(recv_game.numconnected, recv_game.numconnected, recv_game.max_numplayers, *game_status == network_state::starting))
		return false;
	recv_game.game_flag = netgame_rule_flags{input.u8()};
	input.text(recv_game.game_name);
	input.text(recv_game.mission_title);
	input.text(recv_game.mission_name);
	recv_game.mission_sha256 = wire::read_mission_hash(input);
	return input.done();
}

[[nodiscard]] inline bool read_game_info(const std::span<const uint8_t> data, const bool sync,
	const int current_level, const unsigned start_positions, netgame_info &game)
{
	wire::reader input(data);
	if (input.u8() != underlying_value(sync ? upid::sync : upid::game_info))
		return false;
	game.protocol.udp.program_iver[0] = input.le16<int16_t>();
	game.protocol.udp.program_iver[1] = input.le16<int16_t>();
	game.protocol.udp.program_iver[2] = input.le16<int16_t>();
	game.protocol.udp.your_index = input.u8();
	game.protocol.udp.your_spectator = input.u8();
	if (game.protocol.udp.your_spectator != spectator_no_slot)
	{
		if (game.protocol.udp.your_spectator >= max_spectator_slots || game.protocol.udp.your_index != MULTI_PNUM_UNDEF)
			return false;
	}
	for (const auto &&[slot, i] : enumerate(game.players))
	{
		i.callsign = wire::read_callsign(input.take(CALLSIGN_LEN + 1), true);
		const auto connected = input.u8();
		/* Only slot 0 can be the virtual host of a dedicated game. */
		const auto last_valid = slot == 0 ? player_connection_status::dedicated_host : player_connection_status::end_menu;
		if (connected > underlying_value(last_valid))
			return false;
		i.connected = player_connection_status{connected};
		i.rank = build_rank_from_untrusted(input.u8());
	}
	game.levelnum = input.le32<int32_t>();
	if (!wire::valid_level(game.levelnum) || (sync && game.levelnum != current_level))
		return false;
	game.gamemode = network_game_type{input.u8()};
	if (!valid_game_info_mode(game.gamemode))
		return false;
	game.RefusePlayers = input.u8();
	game.difficulty = cast_clamp_difficulty(input.u8());
	const auto game_status = build_network_state_from_untrusted(input.u8());
	if (!game_status)
		return false;
	game.game_status = *game_status;
	game.numplayers = input.u8();
	game.max_numplayers = input.u8();
	game.numconnected = input.u8();
	game.num_spectators = input.u8();
	game.max_spectators = input.u8();
	if (game.num_spectators > max_spectator_slots || game.max_spectators > max_spectator_slots || game.num_spectators > game.max_spectators)
		return false;
	if (!wire::valid_player_counts(game.numconnected, game.numplayers, game.max_numplayers, !sync && *game_status == network_state::starting))
		return false;
	per_player_array<bool> connected_slots;
	std::ranges::transform(game.players, connected_slots.begin(), [](const netplayer_info &p) {
		return p.connected != player_connection_status::disconnected;
	});
	if (!wire::valid_roster(connected_slots, game.numplayers, game.numconnected,
		sync || *game_status == network_state::starting || *game_status == network_state::playing))
		return false;
	const auto player_index = game.protocol.udp.your_index;
	const bool spectator_session = game.protocol.udp.your_spectator != spectator_no_slot;
	/* A dedicated host's virtual slot 0 has no start position, so an
	 * 8-player dedicated game advertises max_numplayers == 9 on a level
	 * with 8 start positions.
	 */
	if (!spectator_session && (sync ? (player_index >= game.numplayers || !connected_slots[player_index] ||
			!wire::valid_sync_capacity(game.max_numplayers, game.players[0].connected == player_connection_status::dedicated_host, start_positions))
			: (player_index != MULTI_PNUM_UNDEF && player_index >= game.numplayers)))
		return false;
	game.game_flag = netgame_rule_flags{input.u8()};
	game.team_vector = input.u8();
	game.AllowedItems = static_cast<netflag_flag>(input.le32());
	game.ShufflePowerupSeed = input.le32();
	game.SecludedSpawns = input.u8();
#if DXX_BUILD_DESCENT == 1
	game.SpawnGrantedItems = netgrant_flag{input.u8()};
	game.DuplicatePowerups.set_packed_field(input.u8());
#elif DXX_BUILD_DESCENT == 2
	game.SpawnGrantedItems = netgrant_flag{input.le16()};
	game.DuplicatePowerups.set_packed_field(input.le16());
	if (unlikely(map_granted_flags_to_laser_level(game.SpawnGrantedItems) > MAX_SUPER_LASER_LEVEL))
		/* Bogus input - reject whole entry */
		game.SpawnGrantedItems = netgrant_flag::None;
	game.Allow_marker_view = input.u8();
	game.AlwaysLighting = input.u8();
	game.ThiefModifierFlags = input.u8();
	game.AllowGuidebot = input.u8();
#endif
	game.ShowEnemyNames = input.u8();
	game.BrightPlayers = input.u8();
	game.InvulAppear = input.u8();
	range_for (auto &i, game.team_name)
	{
		i = wire::read_callsign(input.take(CALLSIGN_LEN + 1), false);
	}
	// Before loading the mission only the protocol limit is known.
	const auto available_positions = sync ? start_positions : MAX_PLAYERS;
	for (auto &location : game.locations)
	{
		location = input.le32();
		if (!wire::valid_player(location, available_positions))
			return false;
	}
	range_for (auto &i, game.kills)
	{
		range_for (auto &j, i)
		{
			j = input.le16();
		}
	}
	game.segments_checksum = input.le16();
	game.team_kills[team_number::blue] = input.le16();
	game.team_kills[team_number::red] = input.le16();
	range_for (auto &i, game.killed)
	{
		i = input.le16();
	}
	range_for (auto &i, game.player_kills)
	{
		i = input.le16();
	}
	game.KillGoal = input.le32<int32_t>();
	if (game.KillGoal < 0 || game.KillGoal > std::numeric_limits<int>::max() / 5)
		return false;
	game.PlayTimeAllowed = d_time_fix(input.le32<int32_t>());
	game.level_time = input.le32();
	game.control_invul_time = input.le32();
	game.monitor_vector = input.le32();
	range_for (auto &i, game.player_score)
	{
		i = input.le32();
	}
	range_for (auto &i, game.net_player_flags)
	{
		i = player_flags(input.u8());
	}
	const auto packets_per_second = input.le16();
	if (packets_per_second < MIN_PPS || packets_per_second > MAX_PPS)
		return false;
	game.PacketsPerSec = packets_per_second;
	game.PacketLossPrevention = input.u8();
	game.NoFriendlyFire = input.u8();
	game.MouselookFlags = input.u8();
	game.PitchLockFlags = input.u8();
	input.text(game.game_name);
	input.text(game.mission_title);
	input.text(game.mission_name);
	game.mission_sha256 = wire::read_mission_hash(input);

	return input.done();
}

}
