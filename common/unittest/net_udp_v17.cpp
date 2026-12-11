/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"

#if DXX_USE_UDP
#include "net_udp_v17.h"
#include "player.h"
#include <limits>
#include <string_view>
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth UDP protocol version 17
#include <boost/test/unit_test.hpp>

#if DXX_USE_UDP
using namespace dcx;
using namespace dcx::udp_packet;

namespace {

quaternionpos make_position()
{
	quaternionpos q{};
	q.orient = vms_quaternion{1, -2, 3, -4};
	q.pos = vms_vector{0x01020304, -0x05060708, 0x090a0b0c};
	q.segment = static_cast<segnum_t>(0x1234);
	q.vel = vms_vector{-1, 2, -3};
	q.rotvel = vms_vector{std::numeric_limits<int32_t>::min(), 0, std::numeric_limits<int32_t>::max()};
	return q;
}

change_mission_packet make_change_mission()
{
	change_mission_packet p{};
	p.mission_slug = "descent-2_extra.levels-1";
	p.levelnum = -2;
	for (std::size_t i = 0; i != p.sha256.size(); ++i)
		p.sha256[i] = static_cast<uint8_t>(0xa0 + i);
	p.game_mode_flags = 0x80010203;
	return p;
}

vote_state_packet make_vote_state()
{
	vote_state_packet p{};
	p.phase = vote_phase::voting;
	p.seconds_remaining = 30;
	p.options = {
		vote_option{"d2-levels", "Descent 2 Levels", 1, 3},
		vote_option{"my.mission", "My Mission", -1, 0},
	};
	p.my_vote = 1;
	return p;
}

}

BOOST_AUTO_TEST_CASE(protocol_version_is_17_and_older_versions_are_denied)
{
	BOOST_TEST(MULTI_PROTO_VERSION == 17);
	BOOST_TEST(protocol_version_accepted(17));
	BOOST_TEST(!protocol_version_accepted(16));
	BOOST_TEST(!protocol_version_accepted(18));
	BOOST_TEST(!protocol_version_accepted(0));
}

BOOST_AUTO_TEST_CASE(packet_rate_limits)
{
	BOOST_TEST(MAX_PPS == 60);
	BOOST_TEST(DEFAULT_PPS == 40);
	BOOST_TEST(DEFAULT_PPS >= MIN_PPS);
	BOOST_TEST(DEFAULT_PPS <= MAX_PPS);
}

BOOST_AUTO_TEST_CASE(dedicated_host_does_not_take_a_playable_slot)
{
	// Slot 0 is the host.  Slots 1 through 8 are playable when it is virtual.
	BOOST_TEST(MAX_PLAYABLE_PLAYERS == 8u);
	BOOST_TEST(MAX_PLAYERS == MAX_PLAYABLE_PLAYERS + 1);
	BOOST_TEST(!player_connection_is_participant(player_connection_status::dedicated_host));
	BOOST_TEST(!player_connection_is_participant(player_connection_status::disconnected));
	for (const auto s : {player_connection_status::playing, player_connection_status::waiting, player_connection_status::died_in_mine,
		player_connection_status::found_secret, player_connection_status::escape_tunnel, player_connection_status::end_menu})
		BOOST_TEST(player_connection_is_participant(s));
	// Team bits cover only the playable players.
	BOOST_TEST(multi_team_bit(0, false) == 1u);
	BOOST_TEST(multi_team_bit(7, false) == 0x80u);
	BOOST_TEST(multi_team_bit(1, true) == 1u);
	BOOST_TEST(multi_team_bit(MAX_PLAYERS - 1, true) == 0x80u);
	// Slot 8 shares slot 0's ship appearance, and slot 0 never plays in that case.
	BOOST_TEST(multi_ship_appearance(MAX_PLAYERS - 1) == 0u);
}

BOOST_AUTO_TEST_CASE(max_netgame_slots_keeps_8_playable_slots)
{
	// A normal host plays in slot 0, so there are exactly 8 slots and 8 start positions.
	BOOST_TEST(max_netgame_slots(false) == MAX_PLAYABLE_PLAYERS);
	BOOST_TEST(max_netgame_slots(false) == 8u);
	// A dedicated host adds a ninth slot that needs no start position.
	BOOST_TEST(max_netgame_slots(true) == MAX_PLAYERS);
	BOOST_TEST(valid_player_counts(8, 8, max_netgame_slots(false), false));
}

BOOST_AUTO_TEST_CASE(dedicated_8_player_sync_capacity_is_accepted)
{
	constexpr unsigned start_positions = 8;
	// An 8-player dedicated game advertises 9 slots: virtual host slot 0 plus 8 playable.
	constexpr auto dedicated_slots = max_netgame_slots(true);
	BOOST_TEST(dedicated_slots == 9u);
	BOOST_TEST(valid_player_counts(1, 2, dedicated_slots, false));
	BOOST_TEST(valid_sync_capacity(dedicated_slots, true, start_positions));
	// Smaller dedicated games and the 1-slot minimum (host only) are fine.
	for (unsigned n = 1; n <= dedicated_slots; ++n)
		BOOST_TEST(valid_sync_capacity(n, true, start_positions));
	// More playable slots than start positions is still rejected.
	BOOST_TEST(!valid_sync_capacity(dedicated_slots + 1, true, start_positions));
	BOOST_TEST(!valid_sync_capacity(dedicated_slots, true, start_positions - 1));
	// A dedicated host cannot advertise zero slots.
	BOOST_TEST(!valid_sync_capacity(0, true, start_positions));
	// Without a dedicated host, slot 0 is playable and consumes a start position.
	BOOST_TEST(valid_sync_capacity(8, false, start_positions));
	BOOST_TEST(!valid_sync_capacity(9, false, start_positions));
	BOOST_TEST(valid_sync_capacity(8, false, MAX_PLAYERS));
}

BOOST_AUTO_TEST_CASE(pilot_names_are_normalized_for_filenames)
{
	callsign_t c;
	BOOST_TEST(c.copy_pilot_name(std::span<const char>{"MyPilot", 7}));
	BOOST_TEST(std::string_view(c.a.data()) == "mypilot");
	constexpr std::string_view unsafe{"A b/..\\c"};
	BOOST_TEST(c.copy_pilot_name(std::span<const char>{unsafe.data(), unsafe.size()}));
	BOOST_TEST(std::string_view(c.a.data()) == "a_b____c");
	BOOST_TEST(c.copy_pilot_name(std::span<const char>{"abcdefghijkl", 12}));
	BOOST_TEST(std::string_view(c.a.data()) == "abcdefghijkl");
	BOOST_TEST(c.copy_pilot_name(std::span<const char>{"abcdefghijklmnopqrst", 20}));
	BOOST_TEST(std::string_view(c.a.data()) == "abcdefghijklmnopqrst");
	BOOST_TEST(!c.copy_pilot_name(std::span<const char>{}));
}

BOOST_AUTO_TEST_CASE(dedicated_host_slot_accepts_direct_and_reliable_client_packets)
{
	BOOST_TEST(multi_slot_accepts_mdata(0, player_connection_status::dedicated_host, false));
	BOOST_TEST(!multi_slot_accepts_mdata(0, player_connection_status::dedicated_host, true));
	BOOST_TEST(!multi_slot_accepts_mdata(1, player_connection_status::dedicated_host, false));
	BOOST_TEST(multi_slot_accepts_mdata(1, player_connection_status::playing, false));
}

BOOST_AUTO_TEST_CASE(anarchy_kill_updates_killer_and_victim_totals)
{
	player_info killer{}, victim{};
	killer.net_kills_total = 3;
	killer.KillGoalCount = 4;
	victim.net_killed_total = 2;
	record_anarchy_player_kill(killer, victim);
	BOOST_TEST(killer.net_kills_total == 4);
	BOOST_TEST(killer.KillGoalCount == 5);
	BOOST_TEST(victim.net_killed_total == 3);
}

BOOST_AUTO_TEST_CASE(multiplayer_respawn_timeout_is_five_seconds)
{
	constexpr fix five_seconds = F1_0 * 5;
	BOOST_TEST(!multiplayer_respawn_timeout_elapsed(five_seconds - 1));
	BOOST_TEST(multiplayer_respawn_timeout_elapsed(five_seconds));
	BOOST_TEST(multiplayer_respawn_timeout_elapsed(five_seconds + 1));
}

BOOST_AUTO_TEST_CASE(multiplayer_callsign_length_is_checked_after_normalization)
{
	for (const std::string_view input : {"", "A", "AB", "ABCDEFGHIJKLMNOPQRST"})
	{
		callsign_t pilot;
		pilot.copy_pilot_name(std::span{input.data(), input.size()});
		const bool valid = input.size() >= 2;
		BOOST_TEST(valid_multiplayer_callsign(pilot) == valid);
		const auto wire = write_sequence_packet(upid::request, pilot, 1, 0);
		BOOST_TEST(valid_multiplayer_callsign(read_sequence_packet(wire).callsign) == valid);
	}

	// A character stripped by the wire decoder does not count toward the minimum.
	callsign_t untrusted;
	untrusted = "a\x7f";
	const auto wire = write_sequence_packet(upid::request, untrusted, 1, 0);
	BOOST_TEST(!valid_multiplayer_callsign(read_sequence_packet(wire).callsign));
}

BOOST_AUTO_TEST_CASE(twenty_character_callsigns_round_trip_in_v17_join_and_addplayer_packets)
{
	constexpr std::string_view full_name{"ABCDEFGHIJKLMNOPQRST"};
	callsign_t pilot;
	BOOST_REQUIRE(pilot.copy_pilot_name(std::span{full_name.data(), full_name.size()}));
	const auto check_packet = [&pilot](const upid type, const unsigned opcode, const uint8_t level_or_slot, const uint8_t rank) {
		const auto wire = write_sequence_packet(type, pilot, level_or_slot, rank);
		static_assert(wire.size() == 24);
		BOOST_TEST(wire[0] == opcode);
		BOOST_TEST(std::string_view(reinterpret_cast<const char *>(wire.data() + 1), 20) == "abcdefghijklmnopqrst");
		BOOST_TEST(wire[21] == 0);
		BOOST_TEST(wire[22] == level_or_slot);
		BOOST_TEST(wire[23] == rank);

		const auto decoded = read_sequence_packet(wire);
		BOOST_TEST(std::string_view(decoded.callsign.a.data()) == "abcdefghijklmnopqrst");
		BOOST_TEST(decoded.level_or_slot == level_or_slot);
		BOOST_TEST(decoded.rank == rank);
	};
	check_packet(upid::request, 8, static_cast<uint8_t>(-2), 3);
	check_packet(upid::addplayer, 7, 8, 5);
}

BOOST_AUTO_TEST_CASE(join_approval_name_matches_only_the_same_full_callsign)
{
	/* RefusePlayerName keeps the whole callsign of the pending joiner.  The
	 * same pilot must match, and a different pilot whose first eight
	 * characters agree must not.
	 */
	callsign_t requester;
	BOOST_TEST(requester.copy_pilot_name(std::span<const char>{"abcdefghijklmnopqrst", 20}));
	callsign_t impostor;
	BOOST_TEST(impostor.copy_pilot_name(std::span<const char>{"abcdefghuvwxyzuvwxyz", 20}));
	callsign_t refuse_player_name;
	refuse_player_name = requester;
	BOOST_TEST(!(refuse_player_name != requester));
	BOOST_TEST((refuse_player_name != impostor));
	BOOST_TEST(std::string_view(refuse_player_name.a.data()) == "abcdefghijklmnopqrst");
}

BOOST_AUTO_TEST_CASE(legacy_savegame_callsign_field_keeps_eight_characters)
{
	/* Classic savegames and high-score files store a fixed 9-byte field. */
	static_assert(sizeof(legacy_callsign_t) == 9u);
	legacy_callsign_t legacy{};
	legacy.a = {{'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', '\0'}};
	callsign_t name;
	name.copy(std::span<const char>{legacy.a});
	BOOST_TEST(std::string_view(name.a.data()) == "abcdefgh");
}

BOOST_AUTO_TEST_CASE(pdata_v2_is_55_bytes_and_round_trips)
{
	BOOST_TEST(pdata_v2_size == 55u);
	const pdata_v2 in{3, player_connection_status::playing, make_position(), 0xfffe, 0xdeadbeef};
	std::array<uint8_t, pdata_v2_size> bytes;
	write_pdata_v2(bytes, in);
	BOOST_TEST(bytes[0] == underlying_value(upid::pdata));
	BOOST_TEST(bytes[1] == 3);
	// seq and sender_ms follow the quaternionpos, little-endian.
	BOOST_TEST(bytes[49] == 0xfe);
	BOOST_TEST(bytes[50] == 0xff);
	BOOST_TEST(bytes[51] == 0xef);
	BOOST_TEST(bytes[54] == 0xde);
	const auto out = read_pdata_v2(bytes);
	BOOST_REQUIRE(out.has_value());
	BOOST_TEST(out->player == 3);
	BOOST_TEST((out->status == player_connection_status::playing));
	BOOST_TEST(out->seq == 0xfffe);
	BOOST_TEST(out->sender_ms == 0xdeadbeefu);
	BOOST_TEST(out->qpp.orient.w == 1);
	BOOST_TEST(out->qpp.orient.x == -2);
	BOOST_TEST(out->qpp.orient.y == 3);
	BOOST_TEST(out->qpp.orient.z == -4);
	BOOST_TEST(out->qpp.pos.x == 0x01020304);
	BOOST_TEST(out->qpp.pos.y == -0x05060708);
	BOOST_TEST(out->qpp.pos.z == 0x090a0b0c);
	BOOST_TEST(static_cast<uint16_t>(out->qpp.segment) == 0x1234);
	BOOST_TEST(out->qpp.vel.y == 2);
	BOOST_TEST(out->qpp.rotvel.x == std::numeric_limits<int32_t>::min());
	BOOST_TEST(out->qpp.rotvel.z == std::numeric_limits<int32_t>::max());
}

BOOST_AUTO_TEST_CASE(pdata_v2_rejects_wrong_sizes_and_bad_fields)
{
	const pdata_v2 in{1, player_connection_status::playing, make_position(), 1, 1};
	std::array<uint8_t, pdata_v2_size + 1> bytes{};
	write_pdata_v2(std::span<uint8_t, pdata_v2_size>{bytes.data(), pdata_v2_size}, in);
	const std::span packet{bytes};
	BOOST_TEST(read_pdata_v2(packet.first(pdata_v2_size)).has_value());
	for (std::size_t size = 0; size < pdata_v2_size; ++size)
		BOOST_TEST(!read_pdata_v2(packet.first(size)));
	BOOST_TEST(!read_pdata_v2(packet));	// trailing byte
	// The 54-byte v16 layout (32-bit sequence) is not accepted.
	BOOST_TEST(!read_pdata_v2(packet.first(54)));
	auto mutated = bytes;
	mutated[0] = underlying_value(upid::mdata_pnorm);
	BOOST_TEST(!read_pdata_v2(std::span{mutated}.first(pdata_v2_size)));
	mutated = bytes;
	mutated[1] = MAX_PLAYERS;
	BOOST_TEST(!read_pdata_v2(std::span{mutated}.first(pdata_v2_size)));
	mutated = bytes;
	mutated[2] = underlying_value(player_connection_status::dedicated_host) + 1;
	BOOST_TEST(!read_pdata_v2(std::span{mutated}.first(pdata_v2_size)));
}

BOOST_AUTO_TEST_CASE(sequence_numbers_reject_duplicates_and_reordering)
{
	BOOST_TEST(sequence16_is_newer(2, 1));
	BOOST_TEST(!sequence16_is_newer(1, 1));
	BOOST_TEST(!sequence16_is_newer(1, 2));
	BOOST_TEST(sequence16_is_newer(0, 0xffff));	// wraparound
	BOOST_TEST(sequence16_is_newer(5, 0xfffa));
	BOOST_TEST(!sequence16_is_newer(0xfffa, 5));
	BOOST_TEST(sequence16_is_newer(0x8000, 1));	// just under half the range ahead
	BOOST_TEST(!sequence16_is_newer(0x8001, 1));	// half the range or more is treated as behind

	// Extending to 32 bits keeps counting across the 16-bit wrap.
	BOOST_TEST(widen_sequence16(10, 11).value() == 11u);
	BOOST_TEST(!widen_sequence16(10, 10));
	BOOST_TEST(!widen_sequence16(10, 9));
	BOOST_TEST(widen_sequence16(0xfffe, 1).value() == 0x10001u);
	BOOST_TEST(!widen_sequence16(0x10001, 0xfffe));
	BOOST_TEST(widen_sequence16(0xffffffff, 2).value() == 2u);	// 32-bit wrap
	uint32_t latest = 0xfff0;
	for (const uint16_t seq : {0xfff5, 0xfff5, 0xfff3, 0xffff, 0x0001, 0x0001, 0xffff})
	{
		if (const auto widened = widen_sequence16(latest, seq))
			latest = *widened;
	}
	BOOST_TEST(latest == 0x10001u);
}

BOOST_AUTO_TEST_CASE(mission_slugs_accept_only_safe_names_up_to_64_characters)
{
	BOOST_TEST(valid_mission_slug("d2x"));
	BOOST_TEST(valid_mission_slug("Some_Mission-1.2"));
	BOOST_TEST(valid_mission_slug(std::string(64, 'a')));
	BOOST_TEST(!valid_mission_slug(std::string(65, 'a')));
	BOOST_TEST(!valid_mission_slug(""));
	BOOST_TEST(!valid_mission_slug(".hidden"));
	BOOST_TEST(!valid_mission_slug("../escape"));
	BOOST_TEST(!valid_mission_slug("a/b"));
	BOOST_TEST(!valid_mission_slug("a\\b"));
	BOOST_TEST(!valid_mission_slug("has space"));
	BOOST_TEST(!valid_mission_slug(std::string_view("nul\0byte", 8)));
}

BOOST_AUTO_TEST_CASE(change_mission_round_trips)
{
	const auto in = make_change_mission();
	std::array<uint8_t, change_mission_max_size> buf;
	const auto length = write_change_mission(buf, in);
	BOOST_REQUIRE(length.has_value());
	BOOST_TEST(*length == 1 + 1 + in.mission_slug.size() + 4 + 32 + 4);
	BOOST_TEST(buf[0] == underlying_value(upid::change_mission));
	BOOST_TEST(buf[1] == in.mission_slug.size());
	const auto out = read_change_mission(std::span{buf}.first(*length));
	BOOST_REQUIRE(out.has_value());
	BOOST_TEST(out->mission_slug == in.mission_slug);
	BOOST_TEST(out->levelnum == -2);
	BOOST_TEST((out->sha256 == in.sha256));
	BOOST_TEST(out->game_mode_flags == 0x80010203u);

	// A slug of the maximum length fits the buffer.
	auto longest = in;
	longest.mission_slug.assign(mission_slug_max_length, 'z');
	const auto longest_length = write_change_mission(buf, longest);
	BOOST_REQUIRE(longest_length.has_value());
	BOOST_TEST(*longest_length == change_mission_max_size);
	BOOST_TEST(read_change_mission(std::span{buf}.first(*longest_length)).has_value());
}

BOOST_AUTO_TEST_CASE(change_mission_rejects_truncation_trailing_bytes_and_bad_values)
{
	const auto in = make_change_mission();
	std::array<uint8_t, change_mission_max_size + 1> buf{};
	const auto length = write_change_mission(std::span{buf}.first(change_mission_max_size), in);
	BOOST_REQUIRE(length.has_value());
	for (std::size_t size = 0; size < *length; ++size)
		BOOST_TEST(!read_change_mission(std::span{buf}.first(size)));
	BOOST_TEST(read_change_mission(std::span{buf}.first(*length)).has_value());
	BOOST_TEST(!read_change_mission(std::span{buf}.first(*length + 1)));

	// The writer rejects what the reader would reject.
	std::array<uint8_t, change_mission_max_size> small;
	for (std::size_t size = 0; size < *length; ++size)
		BOOST_TEST(!write_change_mission(std::span{small}.first(size), in));
	auto bad = in;
	bad.mission_slug = "bad/slug";
	BOOST_TEST(!write_change_mission(small, bad));
	bad = in;
	bad.mission_slug.assign(mission_slug_max_length + 1, 'a');
	BOOST_TEST(!write_change_mission(small, bad));
	bad = in;
	bad.levelnum = 0;
	BOOST_TEST(!write_change_mission(small, bad));

	// Length prefix larger than the maximum, or larger than the packet.
	auto mutated = buf;
	mutated[1] = mission_slug_max_length + 1;
	BOOST_TEST(!read_change_mission(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[1] = 0;
	BOOST_TEST(!read_change_mission(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[1] = UINT8_MAX;
	BOOST_TEST(!read_change_mission(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[2] = '/';
	BOOST_TEST(!read_change_mission(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[0] = underlying_value(upid::vote_state);
	BOOST_TEST(!read_change_mission(std::span{mutated}.first(*length)));
}

BOOST_AUTO_TEST_CASE(vote_state_round_trips)
{
	const auto in = make_vote_state();
	std::array<uint8_t, vote_state_max_size> buf;
	const auto length = write_vote_state(buf, in);
	BOOST_REQUIRE(length.has_value());
	BOOST_TEST(buf[0] == underlying_value(upid::vote_state));
	const auto out = read_vote_state(std::span{buf}.first(*length));
	BOOST_REQUIRE(out.has_value());
	BOOST_TEST((*out == in));

	// No vote cast yet.
	auto idle = in;
	idle.phase = vote_phase::idle;
	idle.options.clear();
	idle.my_vote = vote_no_selection;
	const auto idle_length = write_vote_state(buf, idle);
	BOOST_REQUIRE(idle_length.has_value());
	const auto idle_out = read_vote_state(std::span{buf}.first(*idle_length));
	BOOST_REQUIRE(idle_out.has_value());
	BOOST_TEST((*idle_out == idle));

	// The largest possible packet fits one datagram.
	vote_state_packet full{};
	full.phase = vote_phase::voting;
	full.my_vote = vote_no_selection;
	for (unsigned i = 0; i != max_vote_options; ++i)
		full.options.push_back(vote_option{std::string(mission_slug_max_length, 'a'), std::string(vote_title_max_length, 'T'), 1, 65535});
	const auto full_length = write_vote_state(buf, full);
	BOOST_REQUIRE(full_length.has_value());
	BOOST_TEST(*full_length == vote_state_max_size);
	BOOST_TEST(*full_length <= UPID_MAX_SIZE);
	BOOST_TEST(read_vote_state(std::span{buf}.first(*full_length)).has_value());
}

BOOST_AUTO_TEST_CASE(vote_state_rejects_truncation_trailing_bytes_and_bad_values)
{
	const auto in = make_vote_state();
	std::array<uint8_t, vote_state_max_size + 1> buf{};
	const auto length = write_vote_state(std::span{buf}.first(vote_state_max_size), in);
	BOOST_REQUIRE(length.has_value());
	for (std::size_t size = 0; size < *length; ++size)
		BOOST_TEST(!read_vote_state(std::span{buf}.first(size)));
	BOOST_TEST(!read_vote_state(std::span{buf}.first(*length + 1)));

	std::array<uint8_t, vote_state_max_size> small;
	auto bad = in;
	bad.my_vote = 2;	// only two options
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.options.resize(max_vote_options + 1, in.options.front());
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.options[0].title.assign(vote_title_max_length + 1, 'x');
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.options[0].title = "tab\there";
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.options[1].slug = "no good";
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.options[1].levelnum = 0;
	BOOST_TEST(!write_vote_state(small, bad));
	bad = in;
	bad.phase = static_cast<vote_phase>(4);
	BOOST_TEST(!write_vote_state(small, bad));
	for (std::size_t size = 0; size < *length; ++size)
		BOOST_TEST(!write_vote_state(std::span{small}.first(size), in));

	auto mutated = buf;
	mutated[1] = 4;	// phase out of range
	BOOST_TEST(!read_vote_state(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[4] = max_vote_options + 1;	// too many options
	BOOST_TEST(!read_vote_state(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[4] = 3;	// claims more options than the packet holds
	BOOST_TEST(!read_vote_state(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[*length - 1] = 2;	// my_vote beyond the option count
	BOOST_TEST(!read_vote_state(std::span{mutated}.first(*length)));
	mutated = buf;
	mutated[5] = UINT8_MAX;	// first slug length longer than the packet
	BOOST_TEST(!read_vote_state(std::span{mutated}.first(*length)));
}

BOOST_AUTO_TEST_CASE(vote_cast_round_trips_and_is_bounds_checked)
{
	std::array<uint8_t, vote_cast_size> buf;
	for (uint8_t i = 0; i != max_vote_options; ++i)
	{
		BOOST_REQUIRE(write_vote_cast(buf, i).has_value());
		BOOST_TEST(buf[0] == underlying_value(upid::vote_cast));
		const auto out = read_vote_cast(buf);
		BOOST_REQUIRE(out.has_value());
		BOOST_TEST(*out == i);
	}
	BOOST_TEST(!write_vote_cast(buf, max_vote_options));
	BOOST_TEST(!write_vote_cast(buf, vote_no_selection));
	BOOST_TEST(!write_vote_cast(std::span<uint8_t>{buf}.first(1), 0));
	BOOST_REQUIRE(write_vote_cast(buf, 0));
	BOOST_TEST(!read_vote_cast(std::span{buf}.first(1)));
	BOOST_TEST(!read_vote_cast(std::span<const uint8_t>{}));
	std::array<uint8_t, vote_cast_size + 1> longer{{underlying_value(upid::vote_cast), 0, 0}};
	BOOST_TEST(!read_vote_cast(longer));
	buf[1] = max_vote_options;
	BOOST_TEST(!read_vote_cast(buf));
	buf[1] = 0;
	buf[0] = underlying_value(upid::server_notice);
	BOOST_TEST(!read_vote_cast(buf));
}

BOOST_AUTO_TEST_CASE(server_notice_round_trips_and_is_bounds_checked)
{
	std::array<uint8_t, server_notice_max_size + 1> buf{};
	const std::span packet{buf};
	for (const auto severity : {notice_severity::info, notice_severity::warning, notice_severity::error})
	{
		const server_notice_packet in{severity, "Map change in 10 seconds"};
		const auto length = write_server_notice(packet.first(server_notice_max_size), in);
		BOOST_REQUIRE(length.has_value());
		BOOST_TEST(buf[0] == underlying_value(upid::server_notice));
		const auto out = read_server_notice(packet.first(*length));
		BOOST_REQUIRE(out.has_value());
		BOOST_TEST((*out == in));
		for (std::size_t size = 0; size < *length; ++size)
			BOOST_TEST(!read_server_notice(packet.first(size)));
		BOOST_TEST(!read_server_notice(packet.first(*length + 1)));
		for (std::size_t size = 0; size < *length; ++size)
			BOOST_TEST(!write_server_notice(packet.first(size), in));
	}

	const server_notice_packet longest{notice_severity::info, std::string(server_notice_max_length, 'n')};
	const auto longest_length = write_server_notice(packet.first(server_notice_max_size), longest);
	BOOST_REQUIRE(longest_length.has_value());
	BOOST_TEST(*longest_length == server_notice_max_size);
	BOOST_TEST(read_server_notice(packet.first(*longest_length)).has_value());

	const auto small = packet.first(server_notice_max_size);
	BOOST_TEST(!write_server_notice(small, {notice_severity::info, ""}));
	BOOST_TEST(!write_server_notice(small, {notice_severity::info, std::string(server_notice_max_length + 1, 'n')}));
	BOOST_TEST(!write_server_notice(small, {notice_severity::info, "bell\a"}));
	BOOST_TEST(!write_server_notice(small, {static_cast<notice_severity>(3), "x"}));

	const auto good = write_server_notice(small, {notice_severity::warning, "hello"});
	BOOST_REQUIRE(good.has_value());
	auto mutated = buf;
	mutated[1] = 3;	// severity out of range
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = 4;	// length shorter than the text leaves a trailing byte
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = 6;	// length longer than the packet
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = 0;	// empty text
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[3] = 0x01;	// control character
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = UINT8_MAX;	// exceeds the text limit
	BOOST_TEST(!read_server_notice(std::span{mutated}.first(*good)));
}

BOOST_AUTO_TEST_CASE(mission_hash_requires_all_32_bytes)
{
	std::array<uint8_t, mission_hash_size> bytes;
	for (std::size_t i = 0; i != bytes.size(); ++i)
		bytes[i] = static_cast<uint8_t>(i + 1);
	{
		reader input(bytes);
		const auto hash = read_mission_hash(input);
		BOOST_TEST(input.done());
		BOOST_TEST((hash == bytes));
	}
	for (std::size_t size = 0; size < bytes.size(); ++size)
	{
		reader input(std::span{bytes}.first(size));
		const auto hash = read_mission_hash(input);
		BOOST_TEST(!input.done());
		BOOST_TEST((hash == mission_hash{}));
	}
}

BOOST_AUTO_TEST_CASE(mission_text_up_to_64_characters_is_read_from_game_info)
{
	// game_info carries the slug as a NUL-terminated string, then the hash.
	std::array<uint8_t, mission_slug_max_length + mission_hash_size> bytes{};
	std::fill_n(bytes.begin(), mission_slug_max_length, 's');
	reader input(bytes);
	ntstring<MISSION_SLUG_MAX_LENGTH> slug;
	input.text(slug);
	const auto hash = read_mission_hash(input);
	BOOST_TEST(input.done());
	BOOST_TEST(std::string_view(slug.data()) == std::string(mission_slug_max_length, 's'));
	BOOST_TEST((hash == mission_hash{}));
}

BOOST_AUTO_TEST_CASE(version_17_opcodes_are_distinct)
{
	const std::array<uint8_t, 4> codes{{
		underlying_value(upid::change_mission),
		underlying_value(upid::vote_state),
		underlying_value(upid::vote_cast),
		underlying_value(upid::server_notice),
	}};
	for (std::size_t i = 0; i != codes.size(); ++i)
	{
		BOOST_TEST(codes[i] > underlying_value(upid::mdata_ack));
		for (std::size_t j = i + 1; j != codes.size(); ++j)
			BOOST_TEST(codes[i] != codes[j]);
	}
}

BOOST_AUTO_TEST_CASE(match_over_round_trips_for_a_winner_a_tie_and_no_winner)
{
	std::array<uint8_t, match_over_max_size + 1> buf{};
	const std::span packet{buf};
	const std::array<match_over_packet, 3> cases{{
		{match_over_reason::kill_goal, match_outcome::winner, 20, {"ALPHA"}},
		{match_over_reason::playtime, match_outcome::tie, 7, {"ALPHA", "BRAVO", std::string(CALLSIGN_LEN, 'c')}},
		{match_over_reason::level_complete, match_outcome::no_winner, 0, {}},
	}};
	for (const auto &in : cases)
	{
		const auto length = write_match_over(packet.first(match_over_max_size), in);
		BOOST_REQUIRE(length.has_value());
		BOOST_TEST(buf[0] == underlying_value(upid::match_over));
		const auto out = read_match_over(packet.first(*length));
		BOOST_REQUIRE(out.has_value());
		BOOST_TEST((*out == in));
		for (std::size_t size = 0; size < *length; ++size)
		{
			BOOST_TEST(!read_match_over(packet.first(size)));
			BOOST_TEST(!write_match_over(packet.first(size), in));
		}
		BOOST_TEST(!read_match_over(packet.first(*length + 1)));
	}
	// The largest legal packet fits the buffer sized for it.
	match_over_packet largest{match_over_reason::playtime, match_outcome::tie, 3, {}};
	largest.names.assign(max_match_over_names, std::string(CALLSIGN_LEN, 'n'));
	const auto largest_length = write_match_over(packet.first(match_over_max_size), largest);
	BOOST_REQUIRE(largest_length.has_value());
	BOOST_TEST(*largest_length == match_over_max_size);
	BOOST_TEST(read_match_over(packet.first(*largest_length)).has_value());
}

BOOST_AUTO_TEST_CASE(match_over_rejects_inconsistent_or_malformed_packets)
{
	std::array<uint8_t, match_over_max_size> buf{};
	const std::span packet{buf};
	// A winner needs exactly one name, a tie at least two, and no winner none.
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::winner, 5, {}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::winner, 5, {"A1", "B2"}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::tie, 5, {"A1"}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::no_winner, 5, {}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::no_winner, 0, {"A1"}}));
	// Names are printable ASCII, 1..CALLSIGN_LEN characters.
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::winner, 5, {""}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::winner, 5, {std::string(CALLSIGN_LEN + 1, 'n')}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, match_outcome::winner, 5, {"bell\a"}}));
	BOOST_TEST(!write_match_over(packet, {static_cast<match_over_reason>(4), match_outcome::no_winner, 0, {}}));
	BOOST_TEST(!write_match_over(packet, {match_over_reason::kill_goal, static_cast<match_outcome>(3), 0, {}}));

	const auto good = write_match_over(packet, {match_over_reason::playtime, match_outcome::winner, 9, {"ALPHA"}});
	BOOST_REQUIRE(good.has_value());
	auto mutated = buf;
	mutated[1] = 4;	// reason out of range
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = 3;	// outcome out of range
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[2] = underlying_value(match_outcome::tie);	// a tie of one
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[5] = max_match_over_names + 1;	// too many names
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[6] = 4;	// name shorter than its text leaves a trailing byte
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[6] = UINT8_MAX;	// name longer than the packet
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[7] = 0x01;	// control character in a name
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
	mutated = buf;
	mutated[0] = underlying_value(upid::server_notice);	// wrong opcode
	BOOST_TEST(!read_match_over(std::span{mutated}.first(*good)));
}

BOOST_AUTO_TEST_CASE(match_over_is_a_new_opcode_that_older_peers_do_not_know)
{
	// An opcode this build knows is parsed; a build from before this packet
	// resolves 35 the way every build resolves an unassigned opcode, to nothing,
	// and its dispatcher returns before reading a byte of the payload.
	BOOST_TEST(underlying_value(upid::match_over) == 35);
	BOOST_TEST(underlying_value(upid::match_over) == underlying_value(upid::start_hold) + 1);
	BOOST_TEST(build_upid_from_untrusted(underlying_value(upid::match_over)).has_value());
	BOOST_TEST(!build_upid_from_untrusted(underlying_value(upid::match_over) + 1).has_value());
	// No earlier opcode changed meaning.
	BOOST_TEST(underlying_value(upid::start_hold) == 34);
	BOOST_TEST(underlying_value(upid::spectate_keepalive) == 33);
	BOOST_TEST(underlying_value(upid::mdata_ack) < underlying_value(upid::change_mission));
}
#else
BOOST_AUTO_TEST_CASE(udp_disabled)
{
}
#endif
