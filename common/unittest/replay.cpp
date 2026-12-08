/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#include "dxxsconf.h"

#include "replay.h"

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth replay codec
#include <boost/test/unit_test.hpp>

using namespace dcx::replay;

/* Boost.Test prints every asserted expression.  Keep the enums readable
 * instead of requiring a cast at each call site. */
namespace dcx::replay {
inline std::ostream &operator<<(std::ostream &os, const game g)
{
	return os << static_cast<int>(g);
}
inline std::ostream &operator<<(std::ostream &os, const event_type e)
{
	return os << static_cast<int>(e);
}
inline std::ostream &operator<<(std::ostream &os, const parse_error e)
{
	return os << to_string(e);
}
}

namespace {

map_geometry sample_map()
{
	map_geometry map;
	map.vertices = {{{0, 0, 0}, {10 * 65536, 0, 0}, {10 * 65536, 0, 10 * 65536}, {0, 0, 10 * 65536}}};
	map_segment segment;
	segment.verts = {{0, 1, 2, 3, 0, 1, 2, 3}};
	segment.children = {{1, -1, -1, -1, -1, -1}};
	segment.walls = {{0, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff}};
	map.segments.push_back(segment);
	return map;
}

player_sample sample_player(const uint8_t id, const int32_t score)
{
	player_sample sample;
	sample.id = id;
	sample.flags = player_playing;
	sample.team = team_blue;
	sample.shields = 100;
	sample.energy = 90;
	sample.score = score;
	sample.kills = 2;
	sample.deaths = 1;
	sample.position = {{1 * 65536, 2 * 65536, 3 * 65536}};
	sample.forward = {{0, 0, 65536}};
	sample.up = {{0, 65536, 0}};
	sample.primary_weapon = 1;
	sample.secondary_weapon = 2;
	sample.laser_level = 3;
	return sample;
}

std::vector<uint8_t> make_replay()
{
	writer w{game::d2, R"({"id":"test","game":"d2","mission":"d2"})"};
	BOOST_REQUIRE(w.set_map(sample_map()));
	std::array<player_sample, 2> players{{sample_player(1, 5), sample_player(2, 0)}};
	BOOST_REQUIRE(w.add_snapshot(0, players));
	BOOST_REQUIRE(w.add_event(10, {event_type::join, 1, 0, 0, "Alpha"}));
	BOOST_REQUIRE(w.add_event(20, {event_type::kill, 1, 2, 1, {}}));
	BOOST_REQUIRE(w.add_event(30, {event_type::chat, 2, 0, 0, "gg"}));
	players[0].score = 10;
	BOOST_REQUIRE(w.add_snapshot(1000, players));
	auto bytes = w.finish(1500);
	BOOST_REQUIRE(!bytes.empty());
	return bytes;
}

}

BOOST_AUTO_TEST_CASE(round_trip_preserves_metadata_map_snapshots_and_events)
{
	const auto bytes = make_replay();
	parsed_replay parsed;
	const auto error = parse(bytes, parsed);
	BOOST_TEST(error == parse_error::none);
	BOOST_TEST(parsed.g == game::d2);
	BOOST_TEST(parsed.metadata_json == R"({"id":"test","game":"d2","mission":"d2"})");
	BOOST_TEST(parsed.map.vertices.size() == 4u);
	BOOST_TEST(parsed.map.segments.size() == 1u);
	BOOST_TEST(parsed.map.segments[0].walls[0] == 0u);
	BOOST_TEST(parsed.map.segments[0].children[0] == 1);
	BOOST_TEST(parsed.snapshots.size() == 2u);
	BOOST_TEST(parsed.snapshots[0].players.size() == 2u);
	BOOST_TEST(parsed.snapshots[0].players[0].shields == 100);
	BOOST_TEST(parsed.snapshots[0].players[0].score == 5);
	BOOST_TEST(parsed.snapshots[0].players[0].position[1] == 2 * 65536);
	BOOST_TEST(parsed.snapshots[1].players[0].score == 10);
	BOOST_TEST(parsed.events.size() == 3u);
	BOOST_TEST(parsed.events[0].value.type == event_type::join);
	BOOST_TEST(parsed.events[0].value.text == "Alpha");
	BOOST_TEST(parsed.events[1].value.type == event_type::kill);
	BOOST_TEST(parsed.events[1].value.other == 2);
	BOOST_TEST(parsed.events[2].value.text == "gg");
	BOOST_TEST(parsed.duration_ms == 1500u);
	BOOST_TEST(parsed.record_count == 6u);
}

BOOST_AUTO_TEST_CASE(malformed_replays_are_rejected)
{
	parsed_replay parsed;
	{
		auto bytes = make_replay();
		bytes[0] ^= 1;
		BOOST_TEST(parse(bytes, parsed) == parse_error::bad_magic);
	}
	{
		auto bytes = make_replay();
		bytes[8] = 9;
		BOOST_TEST(parse(bytes, parsed) == parse_error::unsupported_version);
	}
	{
		auto bytes = make_replay();
		bytes.resize(12);
		BOOST_TEST(parse(bytes, parsed) == parse_error::too_short);
	}
	{
		auto bytes = make_replay();
		bytes.back() ^= 0xff;
		BOOST_TEST(parse(bytes, parsed) == parse_error::bad_crc);
	}
	{
		auto bytes = make_replay();
		bytes.push_back(0);
		BOOST_TEST(parse(bytes, parsed) == parse_error::trailing_data);
	}
	{
		auto bytes = make_replay();
		const auto end = bytes.size() - 8;
		bytes[end] ^= 1;
		BOOST_TEST(parse(bytes, parsed) == parse_error::record_count_mismatch);
	}
}

BOOST_AUTO_TEST_CASE(out_of_order_records_are_rejected)
{
	writer w{game::d1, "{}"};
	BOOST_REQUIRE(w.set_map(sample_map()));
	std::array<player_sample, 1> players{{sample_player(1, 0)}};
	BOOST_REQUIRE(w.add_snapshot(500, players));
	BOOST_REQUIRE(w.add_snapshot(100, players));
	const auto bytes = w.finish(600);
	BOOST_REQUIRE(!bytes.empty());
	parsed_replay parsed;
	BOOST_TEST(parse(bytes, parsed) == parse_error::bad_order);
}

BOOST_AUTO_TEST_CASE(writer_enforces_bounds_and_requires_a_map)
{
	{
		limits l;
		l.max_bytes = 32;
		writer w{game::d2, "{}", l};
		const auto bytes = w.finish(0);
		BOOST_TEST(bytes.empty());
	}
	{
		writer w{game::d2, "{}"};
		std::array<player_sample, max_players + 1> players{};
		BOOST_TEST(!w.add_snapshot(0, players));
	}
	{
		/* A replay without a map record cannot be finished. */
		writer w{game::d2, "{}"};
		BOOST_TEST(w.finish(0).empty());
	}
	{
		writer w{game::d1, "{}"};
		BOOST_REQUIRE(w.set_map(sample_map()));
		event e;
		e.type = event_type::chat;
		e.text.assign(max_event_text + 50, 'x');
		BOOST_REQUIRE(w.add_event(1, e));
		const auto bytes = w.finish(2);
		parsed_replay parsed;
		BOOST_TEST(parse(bytes, parsed) == parse_error::none);
		BOOST_TEST(parsed.events[0].value.text.size() == max_event_text);
	}
}

BOOST_AUTO_TEST_CASE(writer_closes_an_over_limit_recording_as_truncated)
{
	limits l;
	/* Enough room for the map and one snapshot, but not for a second one. */
	l.max_bytes = 200;
	writer w{game::d2, "{}", l};
	BOOST_REQUIRE(w.set_map(sample_map()));
	std::array<player_sample, 1> one{{sample_player(1, 0)}};
	BOOST_REQUIRE(w.add_snapshot(0, one));
	std::array<player_sample, 2> two{{sample_player(1, 0), sample_player(2, 0)}};
	BOOST_TEST(!w.add_snapshot(100, two));
	BOOST_TEST(w.bad());
	const auto bytes = w.finish(200);
	BOOST_REQUIRE(!bytes.empty());
	/* The closing records may overrun the data limit only by a small,
	 * fixed amount; they must never be silently discarded. */
	BOOST_TEST(bytes.size() <= l.max_bytes + 64);
	parsed_replay parsed;
	BOOST_TEST(parse(bytes, parsed) == parse_error::none);
	BOOST_REQUIRE(parsed.snapshots.size() == 1u);
	BOOST_REQUIRE(parsed.events.size() == 1u);
	BOOST_TEST(parsed.events.back().value.type == event_type::level_end);
	BOOST_TEST(parsed.events.back().value.text == "truncated at replay limit");
	BOOST_TEST(parsed.duration_ms == 200u);
}

BOOST_AUTO_TEST_CASE(writer_reserves_a_record_slot_for_the_truncation_marker)
{
	limits l;
	/* Map, one snapshot, and the truncation marker fill the budget exactly. */
	l.max_records = 3;
	writer w{game::d2, "{}", l};
	BOOST_REQUIRE(w.set_map(sample_map()));
	std::array<player_sample, 1> one{{sample_player(1, 0)}};
	BOOST_REQUIRE(w.add_snapshot(0, one));
	std::array<player_sample, 2> two{{sample_player(1, 0), sample_player(2, 0)}};
	BOOST_TEST(!w.add_snapshot(100, two));
	BOOST_TEST(w.bad());
	const auto bytes = w.finish(200);
	BOOST_REQUIRE(!bytes.empty());
	parsed_replay parsed;
	/* The closing marker must remain inside the record budget, otherwise
	 * parse() rejects the otherwise-valid truncated replay. */
	BOOST_TEST(parse(bytes, parsed) == parse_error::none);
	BOOST_REQUIRE(parsed.snapshots.size() == 1u);
	BOOST_REQUIRE(parsed.events.size() == 1u);
	BOOST_TEST(parsed.events.back().value.type == event_type::level_end);
	BOOST_TEST(parsed.events.back().value.text == "truncated at replay limit");
	BOOST_TEST(parsed.record_count == l.max_records);
}

BOOST_AUTO_TEST_CASE(recording_gate_starts_a_new_replay_for_each_playing_period)
{
	match_recording_gate gate;
	replay_begin_info first;
	first.mission = "d2";
	gate.level_loaded(first);
	{
		const auto *start = gate.match_started();
		BOOST_REQUIRE(start);
		BOOST_TEST(start->mission == "d2");
		BOOST_TEST(gate.recording_active());
		/* The same playing period must not start twice. */
		BOOST_TEST(gate.match_started() == nullptr);
	}
	gate.match_finished();
	BOOST_TEST(!gate.recording_active());
	{
		/* The next join on the same level produces a second recording. */
		const auto *start = gate.match_started();
		BOOST_REQUIRE(start);
		BOOST_TEST(start->mission == "d2");
	}
	gate.match_finished();
	replay_begin_info second;
	second.mission = "d2-level2";
	second.level = 2;
	gate.level_loaded(second);
	BOOST_TEST(gate.loaded_level() != nullptr);
	BOOST_TEST(gate.loaded_level()->level == 2u);
	const auto *start = gate.match_started();
	BOOST_REQUIRE(start);
	BOOST_TEST(start->mission == "d2-level2");
}

BOOST_AUTO_TEST_CASE(retention_keeps_newest_and_respects_count_and_bytes)
{
	const std::array<retention_entry, 4> entries{{
		{"old", 100, 10},
		{"newer", 300, 10},
		{"middle", 200, 10},
		{"newest", 400, 10},
	}};
	{
		const auto expired = retention_expired(entries, 2, 0);
		BOOST_REQUIRE(expired.size() == 2u);
		BOOST_TEST(expired[0] == "old");
		BOOST_TEST(expired[1] == "middle");
	}
	{
		const auto expired = retention_expired(entries, 0, 25);
		BOOST_REQUIRE(expired.size() == 2u);
		BOOST_TEST(expired[0] == "old");
		BOOST_TEST(expired[1] == "middle");
	}
	{
		/* A single over-budget replay is still kept. */
		const auto expired = retention_expired(entries, 10, 1);
		BOOST_TEST(expired.size() == 3u);
		BOOST_TEST(expired.back() == "newer");
	}
	{
		const auto expired = retention_expired(entries, 10, 0);
		BOOST_TEST(expired.empty());
	}
}

BOOST_AUTO_TEST_CASE(hex_digest_is_lowercase_and_bounded)
{
	const std::array<uint8_t, 3> bytes{{0x00, 0xab, 0xff}};
	BOOST_TEST(hex_digest(bytes) == "00abff");
	BOOST_TEST(to_string(parse_error::bad_crc) != nullptr);
}
