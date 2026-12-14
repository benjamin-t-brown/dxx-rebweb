/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#include "dxxsconf.h"

#if DXX_USE_UDP
#include "dedicated_config.h"
#include "dedicated_match_over.h"
#include "multi_team.h"
#include <sstream>
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth dedicated match over hold
#include <boost/test/unit_test.hpp>

#if DXX_USE_UDP
BOOST_TEST_DONT_PRINT_LOG_VALUE(dcx::dedicated_match_over::step)
BOOST_TEST_DONT_PRINT_LOG_VALUE(dcx::udp_packet::match_outcome)
BOOST_TEST_DONT_PRINT_LOG_VALUE(dcx::udp_packet::match_over_reason)

using namespace dcx;
using namespace dsx;
using udp_packet::match_outcome;
using udp_packet::match_over_reason;
using enum multiplayer_command_t;

namespace {

const std::vector<match_score> scoreboard{{"ALPHA", 7}, {"BRAVO", 3}, {"CHARLIE", 5}};

constexpr std::int64_t t0 = 1'000'000;

dedicated_match_over frozen_at(const std::int64_t now, const std::span<const match_score> scores = scoreboard,
	const std::int64_t hold = dedicated_match_over_hold_ms)
{
	dedicated_match_over hold_phase;
	hold_phase.configure(hold);
	BOOST_REQUIRE(hold_phase.begin(now, "kill goal", match_over_reason::kill_goal, "[frozen]", compute_match_result(scores)));
	return hold_phase;
}

}

BOOST_AUTO_TEST_CASE(the_hold_is_five_seconds_by_default)
{
	static_assert(dedicated_match_over_hold_ms == 5000);
	dedicated_match_over idle;
	BOOST_TEST(!idle.active());
	BOOST_TEST(idle.tick(t0) == dedicated_match_over::step::none);
}

BOOST_AUTO_TEST_CASE(winner_is_the_highest_kill_count)
{
	const auto result = compute_match_result(scoreboard);
	BOOST_TEST(result.outcome == match_outcome::winner);
	BOOST_TEST(result.kills == 7);
	BOOST_REQUIRE(result.names.size() == 1);
	BOOST_TEST(result.names.front() == "ALPHA");
}

BOOST_AUTO_TEST_CASE(equal_leaders_tie_and_a_lower_pilot_is_not_part_of_it)
{
	const std::vector<match_score> tied{{"ALPHA", 5}, {"BRAVO", 5}, {"CHARLIE", 2}};
	const auto result = compute_match_result(tied);
	BOOST_TEST(result.outcome == match_outcome::tie);
	BOOST_TEST(result.kills == 5);
	BOOST_TEST(result.names == (std::vector<std::string>{"ALPHA", "BRAVO"}));
	// A later leader replaces an earlier tie.
	const std::vector<match_score> overtaken{{"ALPHA", 3}, {"BRAVO", 3}, {"CHARLIE", 4}};
	const auto later = compute_match_result(overtaken);
	BOOST_TEST(later.outcome == match_outcome::winner);
	BOOST_TEST(later.names == (std::vector<std::string>{"CHARLIE"}));
}

BOOST_AUTO_TEST_CASE(nobody_scoring_means_no_winner)
{
	for (const auto &scores : {std::vector<match_score>{}, std::vector<match_score>{{"ALPHA", 0}},
		std::vector<match_score>{{"ALPHA", 0}, {"BRAVO", 0}}, std::vector<match_score>{{"ALPHA", -2}, {"BRAVO", 0}}})
	{
		const auto result = compute_match_result(scores);
		BOOST_TEST(result.outcome == match_outcome::no_winner);
		BOOST_TEST(result.kills == 0);
		BOOST_TEST(result.names.empty());
	}
}

BOOST_AUTO_TEST_CASE(the_popup_line_names_the_result)
{
	udp_packet::match_over_packet packet{match_over_reason::playtime, match_outcome::winner, 7, {"ALPHA"}};
	BOOST_TEST(match_over_winner_line(packet) == "Winner: ALPHA");
	packet = {match_over_reason::playtime, match_outcome::tie, 5, {"ALPHA", "BRAVO", "CHARLIE"}};
	BOOST_TEST(match_over_winner_line(packet) == "Tie: ALPHA, BRAVO, CHARLIE");
	packet = {match_over_reason::playtime, match_outcome::no_winner, 0, {}};
	BOOST_TEST(match_over_winner_line(packet) == "No winner");
}

BOOST_AUTO_TEST_CASE(team_hud_labels_use_the_full_names_and_mark_the_local_team)
{
	per_team_array<callsign_t> names;
	multi_set_default_team_names(names);
	for (const auto team : {team_number::blue, team_number::red})
	{
		const bool blue = team == team_number::blue;
		BOOST_TEST(std::string_view{multi_hud_team_name(names[team], false)} == (blue ? "Blue Team" : "Red Team"));
		BOOST_TEST(std::string_view{multi_hud_team_name(names[team], true)} == (blue ? "Blue Team (you)" : "Red Team (you)"));
	}
}

BOOST_AUTO_TEST_CASE(reticle_hit_uses_projected_ship_size_with_a_scaled_minimum)
{
	constexpr auto cx = i2f(320), cy = i2f(240);
	constexpr auto min_rx = i2f(12), min_ry = i2f(18);
	BOOST_TEST(multi_reticle_over_ship(cx, cy, cx, cy, -i2f(2), -i2f(1), min_rx, min_ry));
	BOOST_TEST(multi_reticle_over_ship(cx + min_rx, cy - min_ry, cx, cy, -i2f(2), -i2f(1), min_rx, min_ry));
	BOOST_TEST(!multi_reticle_over_ship(cx + min_rx + 1, cy, cx, cy, -i2f(2), -i2f(1), min_rx, min_ry));
	BOOST_TEST(!multi_reticle_over_ship(cx, cy - min_ry - 1, cx, cy, -i2f(2), -i2f(1), min_rx, min_ry));
	BOOST_TEST(multi_reticle_over_ship(cx - i2f(30), cy + i2f(24), cx, cy, -i2f(30), -i2f(24), min_rx, min_ry));
	BOOST_TEST(!multi_reticle_over_ship(cx - i2f(30) - 1, cy, cx, cy, -i2f(30), -i2f(24), min_rx, min_ry));
}

BOOST_AUTO_TEST_CASE(kill_messages_restore_hud_green_after_each_colored_name)
{
	BOOST_TEST(multi_hud_kill_message("You", 42, "killed", "BRAVO", 150, 16) ==
		"\x01\x2a" "You" "\x01\x10" " killed " "\x01\x96" "BRAVO" "\x01\x10" "!");
	BOOST_TEST(multi_hud_kill_message("BRAVO", 150, "killed", "you", 42, 16) ==
		"\x01\x96" "BRAVO" "\x01\x10" " killed " "\x01\x2a" "you" "\x01\x10" "!");
	BOOST_TEST(multi_hud_kill_message("You", 42, "killed", "yourself", 42, 16) ==
		"\x01\x2a" "You" "\x01\x10" " killed " "\x01\x2a" "yourself" "\x01\x10" "!");
	BOOST_TEST(multi_hud_colored_name("BRAVO", 150, 16) == "\x01\x96" "BRAVO" "\x01\x10");
}

BOOST_AUTO_TEST_CASE(no_friendly_fire_only_blocks_damage_from_other_teammates)
{
	constexpr auto team = game_mode_flags::team_anarchy_no_robots;
	constexpr auto coop = game_mode_flags::cooperative;
	constexpr auto anarchy = game_mode_flags::anarchy_no_robots;
	for (const bool team_damage : {true, false})
	{
		netgame_info game{};
		game.NoFriendlyFire = !team_damage;
		BOOST_TEST(multi_blocks_friendly_fire(team, game.NoFriendlyFire, 1, 2, true) == !team_damage);
		BOOST_TEST(!multi_blocks_friendly_fire(team, game.NoFriendlyFire, 1, 2, false));
		BOOST_TEST(!multi_blocks_friendly_fire(team, game.NoFriendlyFire, 1, 1, true));
		BOOST_TEST(multi_blocks_friendly_fire(coop, game.NoFriendlyFire, 1, 2, false) == !team_damage);
		BOOST_TEST(!multi_blocks_friendly_fire(coop, game.NoFriendlyFire, 1, 1, true));
		BOOST_TEST(!multi_blocks_friendly_fire(anarchy, game.NoFriendlyFire, 1, 2, true));
	}
}

BOOST_AUTO_TEST_CASE(blocked_friendly_hits_clang_and_skip_shadow_registration)
{
	constexpr auto team = game_mode_flags::team_anarchy_no_robots;
	constexpr auto coop = game_mode_flags::cooperative;
	constexpr auto anarchy = game_mode_flags::anarchy_no_robots;
	for (const auto &[mode, no_friendly_fire, attacker, same_team, blocked] : {
		std::tuple{team, true, 2u, true, true},
		std::tuple{team, false, 2u, true, false},
		std::tuple{team, true, 2u, false, false},
		std::tuple{team, true, 1u, true, false},
		std::tuple{coop, true, 2u, false, true},
		std::tuple{coop, false, 2u, false, false},
		std::tuple{coop, true, 1u, true, false},
		std::tuple{anarchy, true, 2u, true, false},
	})
	{
		const bool friendly_fire_blocked = multi_blocks_friendly_fire(mode, no_friendly_fire, 1, attacker, same_team);
		BOOST_TEST(friendly_fire_blocked == blocked);
		BOOST_TEST(player_weapon_hit_sound(false, friendly_fire_blocked) ==
			(blocked ? sound_effect::SOUND_WEAPON_HIT_DOOR : sound_effect::SOUND_PLAYER_GOT_HIT));
		BOOST_TEST(multi_should_observe_player_hit(mode, no_friendly_fire, 1, attacker, same_team) == (attacker != 1 && !blocked));
	}
	BOOST_TEST(player_weapon_hit_sound(true, false) == sound_effect::SOUND_WEAPON_HIT_DOOR);
}

BOOST_AUTO_TEST_CASE(reactor_invincibility_is_opt_in_and_is_cleared_in_coop)
{
	const auto read_option = [](const char *text) {
		std::istringstream input{text};
		Json::CharReaderBuilder reader;
		Json::Value root;
		BOOST_REQUIRE(Json::parseFromStream(reader, input, &root, nullptr));
		return read_dedicated_config_bool(root, "reactor_invincible", false);
	};
	BOOST_TEST(!read_option("{}"));
	BOOST_TEST(!read_option(R"({"reactor_invincible":false})"));
	BOOST_CHECK_THROW(read_option(R"({"reactor_invincible":"true"})"), std::runtime_error);
	BOOST_CHECK_THROW(read_option(R"({"reactor_invincible":null})"), std::runtime_error);
	const auto enabled = read_option(R"({"reactor_invincible":true})");
	BOOST_REQUIRE(enabled);

	using enum netgame_rule_flags;
	BOOST_TEST(static_cast<unsigned>(reactor_invincible) == 0x02u);
	const auto flags = dedicated_reactor_rule(closed, network_game_type::anarchy, enabled);
	BOOST_CHECK(flags == (closed | reactor_invincible));
	BOOST_CHECK(dedicated_reactor_rule(flags, network_game_type::anarchy, false) == closed);
	BOOST_CHECK(dedicated_reactor_rule(flags, network_game_type::cooperative, enabled) == closed);
	BOOST_TEST(!multi_reactor_is_invulnerable(game_mode_flags::anarchy_no_robots, closed));
	BOOST_TEST(multi_reactor_is_invulnerable(game_mode_flags::anarchy_no_robots, flags));
	BOOST_TEST(multi_reactor_is_invulnerable(game_mode_flags::team_anarchy_no_robots, flags));
#if DXX_BUILD_DESCENT == 2
	BOOST_TEST(multi_reactor_is_invulnerable(game_mode_flags::capture_flag, flags));
#endif
	BOOST_TEST(!multi_reactor_is_invulnerable(game_mode_flags::normal, flags));
	BOOST_TEST(!multi_reactor_is_invulnerable(game_mode_flags::cooperative, flags));
}

BOOST_AUTO_TEST_CASE(team_change_refreshes_connected_ships_and_the_cockpit_once)
{
	object_array objects{};
	objects.set_count(5);
	std::array<player, 6> players{};
	for (unsigned i = 0; i < players.size(); ++i)
	{
		const objnum_t num{static_cast<uint16_t>(i)};
		players[i].objnum = num;
		players[i].connected = player_connection_status::playing;
		if (i >= objects.get_count())
			continue;
		auto &ship = *objects.vmptr(num);
		ship.type = object_type::OBJ_PLAYER;
		ship.id = i;
	}
	objects.vmptr(objnum_t{2})->type = object_type::OBJ_GHOST;
	players[3].connected = player_connection_status::disconnected;
	objects.vmptr(objnum_t{4})->id = 1;
	uint8_t team_vector = 0;
	std::vector<unsigned> refreshed;
	unsigned cockpit_refreshes = 0;
	const auto refresh_ship = [&](const object &ship) {
		BOOST_TEST(team_vector == 3);
		refreshed.push_back(ship.id);
	};
	const auto refresh_cockpit = [&] { ++cockpit_refreshes; };

	multi_refresh_team_appearance(game_mode_flags::anarchy_no_robots, team_vector, 3, players, objects, refresh_ship, refresh_cockpit);
	BOOST_TEST(team_vector == 0);
	BOOST_TEST(refreshed.empty());
	BOOST_TEST(cockpit_refreshes == 0);
	for (unsigned i = 0; i != 2; ++i)
		multi_refresh_team_appearance(game_mode_flags::team_anarchy_no_robots, team_vector, 3, players, objects, refresh_ship, refresh_cockpit);
	BOOST_TEST(team_vector == 3);
	BOOST_TEST(refreshed == (std::vector<unsigned>{0, 1}));
	BOOST_TEST(cockpit_refreshes == 1);
}

BOOST_AUTO_TEST_CASE(team_match_over_uses_authoritative_totals_including_ties_and_negative_scores)
{
	per_team_array<callsign_t> names;
	multi_set_default_team_names(names);
	for (const auto &[blue, red, expected] : {
		std::tuple{5, 3, "Winner: Blue Team"},
		std::tuple{-3, -1, "Winner: Red Team"},
		std::tuple{0, 0, "Tie: Blue Team, Red Team"},
		std::tuple{7, 7, "Tie: Blue Team, Red Team"},
	})
	{
		per_team_array<int16_t> scores;
		scores[team_number::blue] = blue;
		scores[team_number::red] = red;
		dedicated_match_over hold;
		BOOST_REQUIRE(hold.begin(t0, "playtime", match_over_reason::playtime, "[frozen]", compute_team_match_result(names, scores)));
		std::array<uint8_t, udp_packet::match_over_max_size> wire;
		const auto length = udp_packet::write_match_over(wire, hold.packet());
		BOOST_REQUIRE(length.has_value());
		const auto packet = udp_packet::read_match_over(std::span{wire}.first(*length));
		BOOST_REQUIRE(packet.has_value());
		BOOST_TEST(match_over_winner_line(*packet) == expected);
		BOOST_TEST(packet->kills == std::max({0, blue, red}));
	}
}

BOOST_AUTO_TEST_CASE(freezing_announces_the_result_and_keeps_the_scoreboard)
{
	auto hold = frozen_at(t0);
	BOOST_TEST(hold.active());
	BOOST_TEST(hold.scoreboard() == "[frozen]");
	const auto &packet = hold.packet();
	BOOST_TEST(packet.reason == match_over_reason::kill_goal);
	BOOST_TEST(packet.outcome == match_outcome::winner);
	BOOST_TEST(packet.kills == 7);
	BOOST_TEST(packet.names == (std::vector<std::string>{"ALPHA"}));
	// The announcement that goes on the wire is valid.
	BOOST_TEST(udp_packet::valid_match_over(packet));
	// A second end reason does not restart the hold or replace the frozen result.
	const std::vector<match_score> later{{"BRAVO", 99}};
	BOOST_TEST(!hold.begin(t0 + 100, "playtime", match_over_reason::playtime, "[later]", compute_match_result(later)));
	BOOST_TEST(hold.scoreboard() == "[frozen]");
	BOOST_TEST(hold.packet().names == (std::vector<std::string>{"ALPHA"}));
	BOOST_TEST(std::string_view{hold.finish_reason()} == "kill goal");
}

BOOST_AUTO_TEST_CASE(the_hold_finishes_after_exactly_the_configured_delay)
{
	auto hold = frozen_at(t0);
	// The first tick announces; the announcement repeats every resend interval.
	BOOST_TEST(hold.tick(t0) == dedicated_match_over::step::resend);
	BOOST_TEST(hold.tick(t0 + 1) == dedicated_match_over::step::none);
	BOOST_TEST(hold.tick(t0 + dedicated_match_over_resend_ms - 1) == dedicated_match_over::step::none);
	BOOST_TEST(hold.tick(t0 + dedicated_match_over_resend_ms) == dedicated_match_over::step::resend);
	// One millisecond early is still held; the full delay finishes.
	BOOST_TEST(hold.tick(t0 + dedicated_match_over_hold_ms - 1) != dedicated_match_over::step::finish);
	BOOST_TEST(hold.tick(t0 + dedicated_match_over_hold_ms) == dedicated_match_over::step::finish);
	BOOST_TEST(std::string_view{hold.finish_reason()} == "kill goal");
	BOOST_TEST(hold.scoreboard() == "[frozen]");
}

BOOST_AUTO_TEST_CASE(the_hold_is_configurable)
{
	auto hold = frozen_at(t0, scoreboard, 1200);
	BOOST_TEST(hold.tick(t0 + 1199) != dedicated_match_over::step::finish);
	BOOST_TEST(hold.tick(t0 + 1200) == dedicated_match_over::step::finish);
	auto none = frozen_at(t0, scoreboard, 0);
	BOOST_TEST(none.tick(t0) == dedicated_match_over::step::finish);
}

BOOST_AUTO_TEST_CASE(an_admin_close_or_every_pilot_leaving_finishes_at_once)
{
	for (const char *const reason : {"admin", "players left"})
	{
		auto hold = frozen_at(t0);
		BOOST_TEST(hold.tick(t0 + 10, reason) == dedicated_match_over::step::finish);
		BOOST_TEST(std::string_view{hold.finish_reason()} == reason);
		// The result written is still the frozen one.
		BOOST_TEST(hold.scoreboard() == "[frozen]");
	}
}

BOOST_AUTO_TEST_CASE(only_chat_and_quitting_get_through_a_frozen_match)
{
	BOOST_TEST(match_over_allows_command(MULTI_MESSAGE));
	BOOST_TEST(match_over_allows_command(MULTI_QUIT));
	constexpr multiplayer_command_t gameplay[]{
		MULTI_POSITION, MULTI_REAPPEAR, MULTI_FIRE, MULTI_FIRE_TRACK, MULTI_FIRE_BOMB, MULTI_KILL_CLIENT,
		MULTI_PLAYER_DERES, MULTI_REMOVE_OBJECT, MULTI_DOOR_OPEN, MULTI_ROBOT_EXPLODE, MULTI_CREATE_POWERUP,
		MULTI_DROP_WEAPON, MULTI_SCORE, MULTI_CLOAK, MULTI_DECLOAK, MULTI_TRIGGER, MULTI_PLAYER_INV,
	};
	for (const auto type : gameplay)
		BOOST_TEST(!match_over_allows_command(type));
}

BOOST_AUTO_TEST_CASE(a_scoreboard_row_with_a_long_name_still_fits_the_wire)
{
	const std::string long_name(CALLSIGN_LEN, 'x');
	const std::vector<match_score> scores{{long_name, 4}};
	const auto hold = frozen_at(t0, scores);
	BOOST_TEST(udp_packet::valid_match_over(hold.packet()));
	std::array<uint8_t, udp_packet::match_over_max_size> wire;
	BOOST_TEST(udp_packet::write_match_over(wire, hold.packet()).has_value());
}
#endif
