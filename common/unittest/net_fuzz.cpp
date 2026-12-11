/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"

#if DXX_USE_UDP
#include "multi_authorize.h"
#include "multi_command_decode.h"
#include "net_tracker_holepunch.h"
#include "net_udp_game_info.h"
#include "net_udp_rejoin.h"
#include <memory>
#include <random>
#include <string_view>
#include <algorithm>
#include <cstring>
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth deterministic network corpus
#include <boost/test/unit_test.hpp>

#if DXX_USE_UDP
using namespace dcx;
using namespace dsx;
using namespace dcx::udp_packet;

namespace {

constexpr uint32_t corpus_seed = 0x17d1d2;
constexpr int64_t fixture_ping_time = 0x1122334455667788;
constexpr unsigned mutations_per_opcode = 512;
constexpr std::array<short, 3> fixture_version{{0, 61, 0}};
constexpr auto command_lengths = std::to_array<std::size_t>({
#define DXX_COMMAND_LENGTH(name, size) size,
	for_each_multiplayer_command(DXX_COMMAND_LENGTH)
#undef DXX_COMMAND_LENGTH
});

// Allocate the exact wire length so sanitizer builds can detect a read past it.
void exercise_corpus(const std::span<const uint8_t> seed, std::mt19937 &rng, const auto &consume)
{
	for (unsigned i = 0; i < mutations_per_opcode; ++i)
	{
		const auto length = i == 0 ? seed.size()
			: i % 4 == 1 ? rng() % seed.size()
			: i % 4 == 2 ? seed.size() + 1 + rng() % 16
			: i % 4 == 3 ? rng() % (UPID_MAX_SIZE + 1)
			: seed.size();
		const auto bytes = std::make_unique_for_overwrite<uint8_t[]>(length);
		const std::span wire{bytes.get(), length};
		for (std::size_t offset = 0; offset < length; ++offset)
			wire[offset] = i % 4 != 3 && offset < seed.size() ? seed[offset] : static_cast<uint8_t>(rng());
		if (i && length > 1 && i % 4 != 1)
			wire[1 + rng() % (length - 1)] ^= static_cast<uint8_t>(1u << (rng() % 8));
		if (length)
			wire.front() = seed.front();
		BOOST_TEST_CONTEXT("seed " << corpus_seed << ", opcode " << unsigned(seed.front()) << ", mutation " << i << ", length " << length)
		{
			consume(wire, i == 0);
		}
	}
}

void read_commands(std::span<const uint8_t> remaining, const bool seed)
{
	const auto original = remaining;
	while (!remaining.empty())
	{
		const auto before = remaining;
		const auto command = read_multiplayer_command(remaining);
		const bool fits = before.front() < command_lengths.size() &&
			command_lengths[before.front()] <= before.size();
		BOOST_REQUIRE_EQUAL(command.has_value(), fits);
		if (!command)
		{
			BOOST_TEST(remaining.size() == before.size());
			break;
		}
		BOOST_TEST(command->bytes.size() == command_lengths[before.front()]);
		BOOST_TEST(command->bytes.data() == before.data());
		BOOST_REQUIRE_LT(remaining.size(), before.size());
		/* Every command goes through the production field decoder.  The
		 * corpus asserts that the decoder consumed the whole wire command,
		 * so a field added to a handler without updating the decoder fails
		 * here, and asserts that an unmutated seed reaches the decoder in
		 * its accepted state.
		 */
		const auto decoded = multi_decode::decode_command(*command);
		BOOST_TEST(decoded.covered);
		BOOST_TEST(static_cast<unsigned>(decoded.type) == static_cast<unsigned>(command->type));
		if (seed)
			BOOST_TEST(decoded.well_formed);
		(void)authorize_client_command(*command, 1, netflag_flag::None, laser_level::_1, {}, false);
		(void)authorize_client_command(*command, 1, static_cast<netflag_flag>(UINT32_MAX), laser_level::_1, {}, true);
	}
	if (seed)
	{
		BOOST_TEST(!original.empty());
		BOOST_TEST(remaining.empty());
	}
}

template <upid id>
void read_fixed(const std::span<const uint8_t> packet)
{
	const auto wire = build_upid_rspan<id>(packet);
	BOOST_REQUIRE_EQUAL(wire.has_value(), packet.size() == upid_length<id>);
	if constexpr (id == upid::request || id == upid::addplayer)
		if (wire)
			(void)valid_multiplayer_callsign(read_sequence_packet(*wire).callsign);
}

void read_outer(const std::span<const uint8_t> packet, const bool seed)
{
	if (packet.empty())
		return;
	const auto opcode = build_upid_from_untrusted(packet.front());
	if (!opcode)
		return;
	switch (*opcode)
	{
		case upid::version_deny: read_fixed<upid::version_deny>(packet); break;
		case upid::game_info_req: read_fixed<upid::game_info_req>(packet); break;
		case upid::game_info:
		case upid::sync:
		{
			netgame_info decoded{};
			const bool valid = udp_game_info::read_game_info(packet, *opcode == upid::sync, 1, MAX_PLAYERS, decoded);
			if (seed)
				BOOST_TEST(valid);
			break;
		}
		case upid::game_info_lite_req: read_fixed<upid::game_info_lite_req>(packet); break;
		case upid::game_info_lite:
		{
			UDP_netgame_info_lite decoded{};
			const bool valid = udp_game_info::read_game_info_lite(packet, fixture_version, decoded);
			if (seed)
				BOOST_TEST(valid);
			break;
		}
		case upid::dump: read_fixed<upid::dump>(packet); break;
		case upid::addplayer: read_fixed<upid::addplayer>(packet); break;
		case upid::request: read_fixed<upid::request>(packet); break;
		case upid::quit_joining:
		case upid::start_hold: break; // Opcode only.
		case upid::object_data:
		{
			reader input(packet);
			(void)input.u8();
			const auto count = input.le32();
			constexpr udp_rejoin::level_limits limits{1, MAX_PLAYERS, 1, 1, {}, {},
#if DXX_BUILD_DESCENT == 2
				1, 1,
#endif
			};
			for (uint32_t i = 0; i < count; ++i)
			{
				const auto entry = read_object_entry(input, MAX_PLAYERS, sizeof(object_rw));
				if (!entry)
					break;
				object_rw decoded;
				(void)udp_rejoin::decode_object(entry->payload, limits, decoded);
			}
			break;
		}
		case upid::ping:
		{
			const auto wire = build_upid_rspan<upid::ping>(packet);
			if (wire)
			{
				const auto decoded = ::dcx::read_ping_packet(*wire);
				if (seed)
					BOOST_TEST(decoded.time == fixture_ping_time);
			}
			break;
		}
		case upid::pong:
		{
			const auto wire = build_upid_rspan<upid::pong>(packet);
			if (wire)
			{
				const auto decoded = ::dcx::read_pong_packet(*wire);
				if (seed)
				{
					BOOST_TEST(decoded.player == 1);
					BOOST_TEST(decoded.time == fixture_ping_time);
				}
			}
			break;
		}
		case upid::endlevel_h: (void)valid_endlevel(packet, true, MAX_PLAYERS); break;
		case upid::endlevel_c: (void)valid_endlevel(packet, false, MAX_PLAYERS); break;
		case upid::pdata: (void)read_pdata_v2(packet); break;
		case upid::mdata_pnorm:
		case upid::mdata_pneedack:
		{
			const bool reliable = *opcode == upid::mdata_pneedack;
			if (valid_mdata_size(packet, reliable))
				read_commands(packet.subspan(mdata_header_size(reliable)), seed);
			break;
		}
		case upid::mdata_ack: (void)read_mdata_ack(packet, 0); break;
		case upid::change_mission: (void)read_change_mission(packet); break;
		case upid::vote_state: (void)read_vote_state(packet); break;
		case upid::vote_cast: (void)read_vote_cast(packet); break;
		case upid::server_notice: (void)read_server_notice(packet); break;
		case upid::spectate_request: (void)read_spectate_request(packet); break;
		case upid::spectate_state: (void)read_spectate_state(packet); break;
		case upid::spectate_keepalive: (void)read_spectate_keepalive(packet); break;
		case upid::match_over: (void)read_match_over(packet); break;
#if DXX_USE_TRACKER
		case upid::tracker_gameinfo: (void)read_tracker_game(packet); break;
		case upid::tracker_ack: break; // Opcode only.
		case upid::tracker_holepunch:
		{
			const auto target = ::dcx::tracker::read_holepunch_request(packet);
			if (seed)
				BOOST_TEST(target.has_value());
			if (target)
			{
				BOOST_TEST(!target->address.empty());
				BOOST_TEST(target->port != 0);
			}
			break;
		}
#endif
	}
}

}

BOOST_AUTO_TEST_CASE(multiplayer_command_corpus)
{
	static_assert(command_lengths.size() * mutations_per_opcode >= 10000);
	std::mt19937 rng(corpus_seed);
	for (unsigned opcode = 0; opcode < command_lengths.size(); ++opcode)
	{
		std::vector<uint8_t> seed(command_lengths[opcode]);
		seed.front() = static_cast<uint8_t>(opcode);
		if (seed.size() > 1)
			seed[1] = 1; // Allow commands with a sender field to reach authorization checks.
		exercise_corpus(seed, rng, read_commands);
	}
	std::array<uint8_t, 1> unknown{{UINT8_MAX}};
	exercise_corpus(unknown, rng, [](auto wire, bool) { read_commands(wire, false); });
}

BOOST_AUTO_TEST_CASE(udp_opcode_corpus)
{
	// Include the unused wire values as well as every assigned opcode.
	constexpr auto last = static_cast<unsigned>(upid::match_over);
	static_assert(last * mutations_per_opcode >= 10000);
	std::array<std::vector<uint8_t>, last + 1> seeds;
	for (unsigned i = 0; i < seeds.size(); ++i)
		seeds[i] = {static_cast<uint8_t>(i)};
	const auto resize = [&](const upid opcode, const std::size_t length) {
		auto &seed = seeds[underlying_value(opcode)];
		seed.resize(length);
		return std::span{seed};
	};
	resize(upid::version_deny, upid_length<upid::version_deny>);
	resize(upid::game_info_req, upid_length<upid::game_info_req>);
	resize(upid::game_info_lite_req, upid_length<upid::game_info_lite_req>);
	constexpr auto empty_names_and_hash = 3 + MISSION_HASH_SIZE;
	auto lite = resize(upid::game_info_lite, 24 + empty_names_and_hash);
	lite[3] = fixture_version[1];
	lite[11] = 1; // Level.
	lite[18] = underlying_value(network_state::playing);
	lite[19] = 1; // Connected players.
	lite[20] = 2; // Capacity.
	lite[21] = 0; // Spectators.
	lite[22] = 8; // Spectator capacity.
	constexpr auto roster_offset = 9;
	constexpr auto level_offset = roster_offset + MAX_PLAYERS * (callsign_t::array_length + 2);
	constexpr auto fixed_full_size = upid_length<upid::game_info> - NETGAME_NAME_LEN - MISSION_NAME_LEN -
		MISSION_SLUG_MAX_LENGTH - MISSION_HASH_SIZE;
	for (const auto opcode : {upid::game_info, upid::sync})
	{
		auto info = resize(opcode, fixed_full_size + empty_names_and_hash);
		info[8] = spectator_no_slot;
		info[roster_offset + callsign_t::array_length] = underlying_value(player_connection_status::playing);
		info[level_offset] = 1;
		info[level_offset + 7] = underlying_value(network_state::playing);
		info[level_offset + 8] = 1; // Player slots.
		info[level_offset + 9] = 2; // Capacity.
		info[level_offset + 10] = 1; // Connected players.
		info[level_offset + 11] = 0; // Spectators.
		info[level_offset + 12] = 8; // Spectator capacity.
		info[fixed_full_size - 6] = DEFAULT_PPS;
	}
	resize(upid::dump, upid_length<upid::dump>);
	resize(upid::addplayer, sequence_packet_size)[1] = 'a';
	seeds[underlying_value(upid::addplayer)][2] = 'b';
	resize(upid::request, sequence_packet_size)[1] = 'a';
	seeds[underlying_value(upid::request)][2] = 'b';
	resize(upid::object_data, 5 + object_header_size + sizeof(object_rw))[1] = 1;
	const auto ping_seed = resize(upid::ping, upid_length<upid::ping>);
	std::memcpy(&ping_seed[1], &fixture_ping_time, sizeof(fixture_ping_time));
	const auto pong_seed = resize(upid::pong, upid_length<upid::pong>);
	pong_seed[1] = 1;
	std::memcpy(&pong_seed[2], &fixture_ping_time, sizeof(fixture_ping_time));
	resize(upid::endlevel_h, endlevel_host_size);
	resize(upid::endlevel_c, endlevel_client_size)[1] = 1;
	resize(upid::pdata, pdata_v2_size)[1] = 1;
	resize(upid::mdata_pnorm, mdata_header_size(false) + command_length<multiplayer_command_t::MULTI_QUIT>)[2] =
		underlying_value(multiplayer_command_t::MULTI_QUIT);
	resize(upid::mdata_pneedack, mdata_header_size(true) + command_length<multiplayer_command_t::MULTI_QUIT>)[6] =
		underlying_value(multiplayer_command_t::MULTI_QUIT);
	auto ack = resize(upid::mdata_ack, mdata_ack_size);
	ack[1] = ack[3] = 1;
#if DXX_USE_TRACKER
	{
		constexpr std::string_view target = "127.0.0.1/12345";
		auto &holepunch = seeds[underlying_value(upid::tracker_holepunch)];
		holepunch.resize(1 + target.size() + 1);
		holepunch[0] = underlying_value(upid::tracker_holepunch);
		std::ranges::copy(target, std::next(holepunch.begin()));
		holepunch.back() = 0;
	}
#endif
	const auto mission = resize(upid::change_mission, change_mission_max_size);
	seeds[underlying_value(upid::change_mission)].resize(*write_change_mission(mission, {"test", 1, {}, 0}));
	const auto vote = resize(upid::vote_state, vote_state_max_size);
	seeds[underlying_value(upid::vote_state)].resize(*write_vote_state(vote, {vote_phase::voting, 10, {{"test", "Test", 1, 0}}, vote_no_selection}));
	resize(upid::vote_cast, vote_cast_size);
	const auto notice = resize(upid::server_notice, server_notice_max_size);
	seeds[underlying_value(upid::server_notice)].resize(*write_server_notice(notice, {notice_severity::info, "Test"}));
	const auto spectate_request = resize(upid::spectate_request, spectate_request_size);
	spectate_request[1] = 'a';
	spectate_request[2] = 'b';
	resize(upid::spectate_state, spectate_state_size);
	const auto spectate_keepalive = resize(upid::spectate_keepalive, spectate_keepalive_size);
	(void)spectate_keepalive;
	const auto match_over = resize(upid::match_over, match_over_max_size);
	seeds[underlying_value(upid::match_over)].resize(*write_match_over(match_over, {match_over_reason::kill_goal, match_outcome::winner, 5, {"ab"}}));

	std::mt19937 rng(corpus_seed);
	for (const auto &seed : seeds)
		exercise_corpus(seed, rng, read_outer);
}

BOOST_AUTO_TEST_CASE(decoded_fields_match_wire)
{
	// Proves the shared decoder actually recovers fields, rather than merely
	// accepting the command frame.
	using command = multiplayer_command_t;
	std::array<uint8_t, command_length<command::MULTI_POSITION>> wire{};
	std::size_t offset = 1;
	wire.front() = underlying_value(command::MULTI_POSITION);
	for (const auto value : {int16_t{0x1234}, int16_t{-2}, int16_t{3}, int16_t{-4}})
	{
		PUT_INTEL_SHORT(&wire[offset], static_cast<uint16_t>(value));
		offset += 2;
	}
	for (const auto value : {int32_t{1000}, int32_t{-2000}, int32_t{3000}})
	{
		PUT_INTEL_INT(&wire[offset], value);
		offset += 4;
	}
	PUT_INTEL_SHORT(&wire[offset], uint16_t{42});
	offset += 2;
	for (const auto value : {int32_t{5}, int32_t{6}, int32_t{-7}, int32_t{8}, int32_t{-9}, int32_t{10}})
	{
		PUT_INTEL_INT(&wire[offset], value);
		offset += 4;
	}
	PUT_INTEL_INT(&wire[offset], 0x01020304u);
	offset += 4;
	wire[offset] = underlying_value(ship_position_update::reappear);

	std::span<const uint8_t> remaining{wire};
	const auto frame = read_multiplayer_command(remaining);
	BOOST_REQUIRE(frame.has_value());
	const auto decoded = multi_decode::decode_command(*frame);
	BOOST_REQUIRE(decoded.covered);
	BOOST_REQUIRE(decoded.well_formed);
	BOOST_TEST(decoded.position.orient[0] == int16_t{0x1234});
	BOOST_TEST(decoded.position.orient[1] == int16_t{-2});
	BOOST_TEST(decoded.position.orient[3] == int16_t{-4});
	BOOST_TEST(decoded.position.pos[0] == 1000);
	BOOST_TEST(decoded.position.pos[1] == -2000);
	BOOST_TEST(decoded.position.segment == 42);
	BOOST_TEST(decoded.position.vel[2] == -7);
	BOOST_TEST(decoded.position.rotvel[0] == 8);
	BOOST_TEST(decoded.position.rotvel[2] == 10);
	BOOST_TEST(decoded.position.sequence == 0x01020304u);
	BOOST_TEST(decoded.position.update == underlying_value(ship_position_update::reappear));

	std::array<uint8_t, command_length<command::MULTI_MESSAGE>> message{};
	message.front() = underlying_value(command::MULTI_MESSAGE);
	message[1] = 3;
	std::ranges::copy(std::string_view{"hello"}, std::next(message.begin(), 2));
	std::span<const uint8_t> message_remaining{message};
	const auto message_frame = read_multiplayer_command(message_remaining);
	BOOST_REQUIRE(message_frame.has_value());
	const auto decoded_message = multi_decode::decode_command(*message_frame);
	BOOST_REQUIRE(decoded_message.covered);
	BOOST_TEST(std::string_view{decoded_message.message.data()} == "hello");

	std::array<uint8_t, upid_length<upid::ping>> ping{};
	ping.front() = underlying_value(upid::ping);
	const int64_t ping_time = 0x0102030405060708;
	std::memcpy(&ping[1], &ping_time, sizeof(ping_time));
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		PUT_INTEL_INT(&ping[1 + sizeof(ping_time) + (i - 1) * sizeof(int32_t)], static_cast<int32_t>(i * 11));
	const auto ping_fields = ::dcx::read_ping_packet(ping);
	BOOST_TEST(ping_fields.time == ping_time);
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		BOOST_TEST(ping_fields.player_pings[i] == static_cast<int32_t>(i * 11));
}
#endif
