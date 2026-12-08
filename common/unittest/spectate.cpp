/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#include "dxxsconf.h"

#if DXX_USE_UDP
#include "multi_authorize.h"
#include "net_udp_v17.h"
#include "spectate.h"
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth spectator mode
#include <boost/test/unit_test.hpp>

#if DXX_USE_UDP
using namespace dcx;
using namespace dsx;
using namespace dcx::udp_packet;
using enum multiplayer_command_t;

namespace {

template <multiplayer_command_t Opcode>
auto test_command()
{
	std::array<uint8_t, command_length<Opcode>> bytes{};
	bytes.front() = underlying_value(Opcode);
	return bytes;
}

bool spectator_authorized(std::span<const uint8_t> bytes)
{
	const auto command = read_multiplayer_command(bytes);
	return command && bytes.empty() &&
		authorize_client_command(*command, 1, netflag_flag::None, laser_level::_1, {},
			false, multiplayer_client_role::spectator);
}

}

BOOST_AUTO_TEST_CASE(spectator_slots_are_outside_the_playable_roster)
{
	static_assert(max_spectator_slots >= 8);
	BOOST_TEST(max_spectator_slots <= MAX_PLAYABLE_PLAYERS * 2);
	spectator_roster roster;
	BOOST_TEST(roster.count() == 0u);
	for (unsigned i = 0; i != max_spectator_slots; ++i)
	{
		const auto slot = roster.claim();
		BOOST_REQUIRE(slot.has_value());
		BOOST_TEST(*slot == i);
	}
	BOOST_TEST(roster.count() == max_spectator_slots);
	BOOST_TEST(!roster.claim().has_value());
	roster.release(3);
	BOOST_TEST(roster.count() == max_spectator_slots - 1);
	const auto reclaimed = roster.claim();
	BOOST_REQUIRE(reclaimed.has_value());
	BOOST_TEST(*reclaimed == 3u);
	roster.clear();
	BOOST_TEST(roster.count() == 0u);

	roster.limit = 2;
	const auto first = roster.claim();
	const auto second = roster.claim();
	BOOST_REQUIRE(first.has_value());
	BOOST_REQUIRE(second.has_value());
	BOOST_TEST(*first == 0u);
	BOOST_TEST(*second == 1u);
	BOOST_TEST(!roster.claim().has_value());
	roster.limit = 0;
	BOOST_TEST(!roster.claim().has_value());
}

BOOST_AUTO_TEST_CASE(follow_cam_cycles_live_players_and_skips_the_host)
{
	const std::array<bool, MAX_PLAYERS> active{{
		false, true, false, true, true,
	}};
	BOOST_TEST(spectator_next_player(active, 1, 1) == 3u);
	BOOST_TEST(spectator_next_player(active, 3, 1) == 4u);
	BOOST_TEST(spectator_next_player(active, 4, 1) == 1u);
	BOOST_TEST(spectator_next_player(active, 1, -1) == 4u);
	BOOST_TEST(spectator_next_player(active, 4, -1) == 3u);
	const std::array<bool, MAX_PLAYERS> empty{};
	BOOST_TEST(spectator_next_player(empty, 2, 1) == 2u);

	spectator_camera_state state;
	state.begin(2, 3, 8);
	BOOST_TEST(state.active);
	BOOST_TEST(state.spectator_slot == 2u);
	BOOST_TEST(state.spectators == 3u);
	BOOST_TEST(state.max_spectators == 8u);
	state.cycle(active, 1);
	BOOST_TEST(state.followed == 1u);
	state.cycle(active, 1);
	BOOST_TEST(state.followed == 3u);
	state.cycle(active, -1);
	BOOST_TEST(state.followed == 1u);
}

BOOST_AUTO_TEST_CASE(free_fly_toggles_without_touching_follow_state)
{
	spectator_camera_state state;
	state.begin(0, 1, 4);
	state.followed = 5;
	const vms_vector pos{1, 2, 3};
	const vms_matrix orient{};
	state.toggle_free_fly(pos, orient);
	BOOST_TEST(state.free_fly);
	BOOST_TEST(state.followed == 5u);
	BOOST_TEST((state.free_pos == pos));
	state.toggle_free_fly(pos, orient);
	BOOST_TEST(!state.free_fly);
	BOOST_TEST(state.followed == 5u);
	state.end();
	BOOST_TEST(!state.active);
	BOOST_TEST(state.spectator_slot == spectator_no_slot);
}

BOOST_AUTO_TEST_CASE(spectators_survive_a_level_change_and_resync)
{
	/* The slot is independent of the snapshot: a level reset keeps the
	 * spectator but cancels the transfer and asks for the next mission. */
	spectator_roster roster;
	const auto slot = roster.claim();
	BOOST_REQUIRE(slot.has_value());
	spectator_sync_state sync;
	BOOST_TEST(sync.can_start_sync());
	sync.start_sync();
	BOOST_TEST(sync.syncing);
	BOOST_TEST(!sync.can_start_sync());
	BOOST_TEST(!sync.wants_mission());

	sync.level_reset();
	BOOST_TEST(roster.count() == 1u);
	BOOST_TEST(!sync.syncing);
	BOOST_TEST(sync.wants_mission());
	BOOST_TEST(sync.can_start_sync());

	/* The server announces the next mission while the slot is awaiting it;
	 * the announcement must round-trip as a valid change_mission packet. */
	const change_mission_packet mission{
		.mission_slug = "minerva",
		.levelnum = 3,
		.sha256 = {},
		.game_mode_flags = 0x00000001,
	};
	std::array<uint8_t, change_mission_max_size> buf;
	const auto length = write_change_mission(buf, mission);
	BOOST_REQUIRE(length.has_value());
	const auto decoded = read_change_mission(std::span{buf}.first(*length));
	BOOST_REQUIRE(decoded.has_value());
	BOOST_TEST(decoded->mission_slug == mission.mission_slug);
	BOOST_TEST(decoded->levelnum == mission.levelnum);

	/* The spectator's fresh request starts a clean transfer on the new
	 * level, and stops the announcement. */
	sync.start_sync();
	BOOST_TEST(sync.syncing);
	BOOST_TEST(!sync.wants_mission());
	sync.complete_sync();
	BOOST_TEST(!sync.syncing);
	BOOST_TEST(!sync.wants_mission());
	/* A duplicate request after the transfer completed must not restart it. */
	BOOST_TEST(!sync.can_start_sync());
	/* A later reset starts the cycle again without losing the slot. */
	sync.level_reset();
	BOOST_TEST(roster.count() == 1u);
	BOOST_TEST(sync.wants_mission());
	BOOST_TEST(sync.can_start_sync());
	roster.release(*slot);
	BOOST_TEST(roster.count() == 0u);
	sync.left();
	BOOST_TEST(!sync.syncing);
	BOOST_TEST(!sync.wants_mission());
}

BOOST_AUTO_TEST_CASE(spectate_packets_round_trip_and_reject_malformed_input)
{
	const spectate_request_packet request{[] { callsign_t c; c = "ace"; return c; }(), 3};
	const auto wire = write_spectate_request(request);
	const auto decoded = read_spectate_request(wire);
	BOOST_REQUIRE(decoded.has_value());
	BOOST_TEST((*decoded == request));

	spectate_request_packet empty{};
	empty.callsign = {};
	const auto empty_wire = write_spectate_request(empty);
	BOOST_TEST(!read_spectate_request(empty_wire).has_value());
	std::array<uint8_t, spectate_request_size> truncated{};
	std::copy(wire.begin(), wire.end() - 1, truncated.begin());
	BOOST_TEST(!read_spectate_request(std::span{truncated}.first(spectate_request_size - 1)).has_value());

	const spectate_state_packet joined{
		.status = spectate_status::joined,
		.slot = 4,
		.spectators = 5,
		.max_spectators = 8,
		.can_switch_to_player = 1,
	};
	const auto joined_wire = write_spectate_state(joined);
	BOOST_REQUIRE(joined_wire.has_value());
	const auto joined_decoded = read_spectate_state(*joined_wire);
	BOOST_REQUIRE(joined_decoded.has_value());
	BOOST_TEST(static_cast<int>(joined_decoded->status) == static_cast<int>(joined.status));
	BOOST_TEST(joined_decoded->slot == joined.slot);
	BOOST_TEST(joined_decoded->spectators == joined.spectators);
	BOOST_TEST(joined_decoded->max_spectators == joined.max_spectators);
	BOOST_TEST(joined_decoded->can_switch_to_player == joined.can_switch_to_player);

	spectate_state_packet bad_slot = joined;
	bad_slot.slot = max_spectator_slots;
	BOOST_TEST(!write_spectate_state(bad_slot).has_value());
	spectate_state_packet bad_count = joined;
	bad_count.spectators = bad_count.max_spectators + 1;
	BOOST_TEST(!write_spectate_state(bad_count).has_value());
	auto bad_wire = *joined_wire;
	bad_wire[1] = underlying_value(spectate_status::denied_not_ready) + 1;
	BOOST_TEST(!read_spectate_state(bad_wire).has_value());

	/* A refusal must still be sendable.  It carries the "no slot" sentinel
	 * and the current capacity, so a full or disabled server can tell the
	 * client why it was turned away instead of silently timing out. */
	const spectate_status refusals[]{
		spectate_status::denied_full,
		spectate_status::denied_disabled,
		spectate_status::denied_not_ready,
	};
	for (const auto status : refusals)
	{
		const spectate_state_packet refusal{
			.status = status,
			.slot = spectator_no_slot,
			.spectators = 8,
			.max_spectators = 8,
			.can_switch_to_player = 0,
		};
		const auto refusal_wire = write_spectate_state(refusal);
		BOOST_REQUIRE(refusal_wire.has_value());
		const auto refusal_decoded = read_spectate_state(*refusal_wire);
		BOOST_REQUIRE(refusal_decoded.has_value());
		BOOST_TEST(static_cast<int>(refusal_decoded->status) == static_cast<int>(status));
		BOOST_TEST(refusal_decoded->slot == spectator_no_slot);
	}
	spectate_state_packet over_capacity = joined;
	over_capacity.max_spectators = 4;
	over_capacity.spectators = 5;
	BOOST_TEST(!write_spectate_state(over_capacity).has_value());

	BOOST_TEST(read_spectate_keepalive(write_spectate_keepalive()));
	BOOST_TEST(!read_spectate_keepalive(std::array<uint8_t, 1>{{0}}));
}

BOOST_AUTO_TEST_CASE(spectator_authorization_blocks_every_gameplay_mutation)
{
	constexpr multiplayer_command_t blocked[]{
		MULTI_FIRE, MULTI_FIRE_TRACK, MULTI_FIRE_BOMB,
		MULTI_CREATE_POWERUP, MULTI_DROP_WEAPON, MULTI_REMOVE_OBJECT,
		MULTI_HOSTAGE_DOOR, MULTI_QUIT, MULTI_ROBOT_CLAIM,
		MULTI_ROBOT_EXPLODE, MULTI_KILLGOALS,
#if DXX_BUILD_DESCENT == 2
		MULTI_WALL_STATUS, MULTI_LIGHT, MULTI_START_TRIGGER, MULTI_SEISMIC,
		MULTI_CAPTURE_BONUS, MULTI_ORB_BONUS, MULTI_STOLEN_ITEMS,
#endif
	};
	for (const auto opcode : blocked)
	{
		std::array<uint8_t, UPID_MDATA_BUF_SIZE> buffer{};
		buffer[0] = underlying_value(opcode);
		std::span<const uint8_t> bytes{buffer};
		const auto command = read_multiplayer_command(bytes);
		BOOST_REQUIRE(command.has_value());
		BOOST_TEST(!authorize_client_command(*command, 1, netflag_flag::None, laser_level::_1, {}, false,
			multiplayer_client_role::spectator));
	}

	auto chat = test_command<MULTI_MESSAGE>();
	chat[1] = 1;
	BOOST_TEST(spectator_authorized(chat));
	chat[1] = 2;
	BOOST_TEST(!spectator_authorized(chat));
}

#endif
