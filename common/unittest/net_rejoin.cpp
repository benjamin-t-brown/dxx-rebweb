/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#include "dxxsconf.h"
#include "dedicated_start_hold.h"
#include "fwd-player.h"
#include "net_player_rejoin.h"
#include "net_start_assign.h"
#include <algorithm>
#include <array>
#include <cstdlib>
#include <functional>
#include <cstdint>
#include <limits>
#include <random>
#include <span>
#include <vector>
#include <string_view>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth player rejoin and disconnected pruning
#include <boost/test/unit_test.hpp>

using namespace dcx;
using namespace dcx::multi_rejoin;

namespace {

identity make_identity(const uint64_t session, const uint64_t account, const uint8_t ip_last, const std::string_view name)
{
	identity who;
	who.session = session;
	who.account = account;
	who.has_address = true;
	who.address[10] = who.address[11] = 0xff;
	who.address[12] = 127;
	who.address[15] = ip_last;
	if (!name.empty())
		(void)who.callsign.copy_pilot_name(std::span{name.data(), name.size()});
	return who;
}

slot make_slot(const slot_state state, const identity &who)
{
	return {state, who};
}

}

BOOST_AUTO_TEST_CASE(disconnected_player_reclaims_the_same_slot_by_session_token)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::free, {});
	slots[2] = make_slot(slot_state::disconnected, make_identity(0x1122334455667788ull, 0, 2, "ace"));
	slots[3] = make_slot(slot_state::connected, make_identity(3, 0, 3, "bob"));

	const auto who = make_identity(0x1122334455667788ull, 0, 9, "ace-renamed");
	const auto r = find_reclaim_slot(std::span{slots}.first(4), who);
	BOOST_REQUIRE(r);
	BOOST_TEST(r.slot == 2u);
	BOOST_TEST(static_cast<int>(r.reason) == static_cast<int>(match_reason::session));
	BOOST_TEST(!r.conflict);
}

BOOST_AUTO_TEST_CASE(verified_account_is_preferred_over_a_stale_session_token)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::disconnected, make_identity(0xaa, 0x42, 2, "ace"));
	slots[2] = make_slot(slot_state::disconnected, make_identity(0xbb, 0x99, 2, "ace"));

	/* The account id names slot 1 even though the request also carries the
	 * session token stored in slot 2. */
	const auto r = find_reclaim_slot(std::span{slots}.first(3), make_identity(0xbb, 0x42, 9, "ace"));
	BOOST_REQUIRE(r);
	BOOST_TEST(r.slot == 1u);
	BOOST_TEST(static_cast<int>(r.reason) == static_cast<int>(match_reason::account));
}

BOOST_AUTO_TEST_CASE(native_client_falls_back_to_normalized_callsign_and_remote_ip)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::disconnected, make_identity(0, 0, 7, "Ace"));

	const auto r = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 7, "ace"));
	BOOST_REQUIRE(r);
	BOOST_TEST(r.slot == 1u);
	BOOST_TEST(static_cast<int>(r.reason) == static_cast<int>(match_reason::callsign_address));
}

BOOST_AUTO_TEST_CASE(callsign_from_a_different_address_cannot_take_a_retained_slot)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::disconnected, make_identity(0, 0, 7, "ace"));

	const auto r = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 8, "ace"));
	BOOST_TEST(!r);
	BOOST_TEST(!r.conflict);
	BOOST_TEST(r.slot == 0u);
}

BOOST_AUTO_TEST_CASE(an_actively_connected_slot_can_never_be_taken_over)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::connected, make_identity(0x11, 0x42, 7, "ace"));

	const auto by_session = find_reclaim_slot(std::span{slots}.first(2), make_identity(0x11, 0, 9, "ace"));
	BOOST_TEST(!by_session);
	BOOST_TEST(by_session.conflict);
	BOOST_TEST(by_session.slot == 0u);

	const auto by_account = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0x42, 9, "ace"));
	BOOST_TEST(by_account.conflict);

	/* A bare callsign plus the same IP is also a duplicate join, not a
	 * takeover.  Different IPs do not match at all. */
	const auto by_address = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 7, "ace"));
	BOOST_TEST(by_address.conflict);
	const auto wrong_address = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 8, "ace"));
	BOOST_TEST(!wrong_address);
	BOOST_TEST(!wrong_address.conflict);
}

BOOST_AUTO_TEST_CASE(unverified_client_cannot_reclaim_a_verified_disconnected_slot)
{
	std::array<slot, MAX_PLAYERS> slots{};
	/* The retained player connected through the gateway, so the slot carries
	 * a signed session and a verified account.  Another client on the same
	 * shared/NAT address types the same callsign but has no identity. */
	slots[1] = make_slot(slot_state::disconnected, make_identity(0x11, 0x42, 7, "ace"));

	const auto r = find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 7, "ace"));
	BOOST_TEST(!r);
	BOOST_TEST(!r.conflict);
	BOOST_TEST(r.slot == 0u);

	/* A verified session is still the owner; the fallback must not match. */
	slots[1] = make_slot(slot_state::disconnected, make_identity(0x11, 0, 7, "ace"));
	BOOST_TEST(!find_reclaim_slot(std::span{slots}.first(2), make_identity(0, 0, 7, "ace")));

	/* A different unverified slot with the same callsign/address is still
	 * reclaimable; the guard only skips verified owners. */
	slots[2] = make_slot(slot_state::disconnected, make_identity(0, 0, 7, "ace"));
	const auto unverified = find_reclaim_slot(std::span{slots}.first(3), make_identity(0, 0, 7, "ace"));
	BOOST_REQUIRE(unverified);
	BOOST_TEST(unverified.slot == 2u);
}

BOOST_AUTO_TEST_CASE(a_stable_identity_never_falls_back_to_a_bare_callsign)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::disconnected, make_identity(0x11, 0, 7, "ace"));

	/* Same callsign and address, but a different verified session: this is
	 * not the retained player, so the fallback must not hand over the slot. */
	const auto r = find_reclaim_slot(std::span{slots}.first(2), make_identity(0x22, 0, 7, "ace"));
	BOOST_TEST(!r);
	BOOST_TEST(!r.conflict);
}

BOOST_AUTO_TEST_CASE(pruned_slot_is_free_for_a_brand_new_player)
{
	std::array<slot, MAX_PLAYERS> slots{};
	slots[1] = make_slot(slot_state::free, {});
	slots[2] = make_slot(slot_state::disconnected, make_identity(0x11, 0, 7, "ace"));
	const auto free = first_free_slot(std::span{slots}.first(3));
	BOOST_TEST(free == 1u);
	/* The pruned slot keeps no identity, so its old token cannot reclaim it. */
	const auto r = find_reclaim_slot(std::span{slots}.first(3), make_identity(0x11, 0, 7, "ace"));
	BOOST_REQUIRE(r);
	BOOST_TEST(r.slot == 2u);
}

BOOST_AUTO_TEST_CASE(public_server_prunes_after_the_grace_window_only)
{
	const int64_t grace = 45;
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, false, 100, 100, grace, true));
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, false, 100, 144, grace, true));
	BOOST_TEST(prune_disconnected_slot(slot_state::disconnected, false, 100, 145, grace, true));
	BOOST_TEST(prune_disconnected_slot(slot_state::disconnected, false, 100, 200, 0, true));
	/* Active, already-pruned, unstamped, and disabled slots never prune. */
	BOOST_TEST(!prune_disconnected_slot(slot_state::connected, false, 100, 200, grace, true));
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, true, 100, 200, grace, true));
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, false, 0, 200, grace, true));
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, false, 100, 200, grace, false));
}

BOOST_AUTO_TEST_CASE(connected_clients_compact_only_pruned_roster_holes)
{
	/* The host transmits its roster in game_info.  A disconnected slot with a
	 * callsign is a retained greyed-out player; only a disconnected slot whose
	 * callsign was cleared is a pruned hole that must vanish from the
	 * client's scoreboard. */
	BOOST_TEST(!roster_slot_is_pruned(false, false));
	BOOST_TEST(!roster_slot_is_pruned(false, true));
	BOOST_TEST(!roster_slot_is_pruned(true, false));
	BOOST_TEST(roster_slot_is_pruned(true, true));
}

BOOST_AUTO_TEST_CASE(a_live_packet_revives_a_stale_compacted_slot)
{
	/* An authoritative snapshot marks a disconnected, callsign-cleared slot
	 * as a compacted hole, while a disconnected slot that still has a
	 * callsign stays a visible greyed-out player. */
	BOOST_TEST(observed_slot_is_vacated(roster_source::sync, true, true));
	BOOST_TEST(!observed_slot_is_vacated(roster_source::sync, true, false));
	BOOST_TEST(!observed_slot_is_vacated(roster_source::sync, false, false));

	/* A live data frame from that slot proves the player is back, even if
	 * the stale flag survived a dedicated level change where no
	 * multi_new_game() ran.  A live player must never stay hidden. */
	BOOST_TEST(!observed_slot_is_vacated(roster_source::live_packet, true, true));
	BOOST_TEST(!observed_slot_is_vacated(roster_source::live_packet, false, false));
}

BOOST_AUTO_TEST_CASE(a_reclaiming_player_keeps_kill_goal_progress)
{
	/* Reusing a retained slot is a reconnect, not a new player: the
	 * KillGoalCount displayed on the HUD and checked for victory survives.
	 * A brand-new player, including one taking over a pruned slot, starts
	 * at zero. */
	BOOST_TEST(!activation_resets_kill_goal(true));
	BOOST_TEST(activation_resets_kill_goal(false));
}

BOOST_AUTO_TEST_CASE(private_rooms_retain_disconnected_players_for_the_match)
{
	/* The policy default follows visibility: only public always-active
	 * servers prune.  The private path never calls the pruner, and even a
	 * forced call with pruning disabled leaves the slot visible. */
	BOOST_TEST(default_prune_disconnected(server_visibility::public_server));
	BOOST_TEST(!default_prune_disconnected(server_visibility::private_server));
	BOOST_TEST(!prune_disconnected_slot(slot_state::disconnected, false, 100, 100000, 45,
		default_prune_disconnected(server_visibility::private_server)));
}

BOOST_AUTO_TEST_CASE(join_in_progress_policy_admits_rostered_players_only)
{
	/* With join-in-progress enabled every request is admitted.  With it off,
	 * a request before the match starts is admitted, but a newcomer asking
	 * to spawn into a live match is refused.  The host still admits a
	 * returning player whose retained slot was reclaimed, and a player the
	 * host pre-rostered (a staging-lobby member) for the round. */
	BOOST_TEST(join_in_progress_allows(true, false, false));
	BOOST_TEST(join_in_progress_allows(true, true, false));
	BOOST_TEST(join_in_progress_allows(false, false, false));
	BOOST_TEST(!join_in_progress_allows(false, true, false));
	BOOST_TEST(join_in_progress_allows(false, true, true));
	BOOST_TEST(join_in_progress_allows(false, true, false, true));
	BOOST_TEST(!join_in_progress_allows(false, true, false, false));
}

BOOST_AUTO_TEST_CASE(start_hold_waits_for_every_seat)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 3>{{11, 22, 22}}, 20);
	BOOST_TEST(hold.expected() == 2u);
	BOOST_TEST(!hold.ready(1000));
	hold.arrive(hold.find(11, 0), 50);
	BOOST_TEST(!hold.ready(51));
	hold.arrive(hold.find(77, 22), 54);
	BOOST_TEST(hold.ready(54));
	hold.release();
	BOOST_TEST(!hold.active());
}

BOOST_AUTO_TEST_CASE(start_hold_deadline_survives_retries_and_reconnects)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 2>{{11, 22}}, 20);
	const auto seat = hold.find(11, 0);
	hold.arrive(seat, 50);
	hold.depart(seat);
	hold.arrive(seat, 63);
	hold.arrive(seat, 65);
	BOOST_TEST(!hold.ready(69));
	BOOST_TEST(hold.ready(70));
}

BOOST_AUTO_TEST_CASE(start_hold_departed_seat_stops_blocking)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 3>{{11, 22, 33}}, 20);
	hold.arrive(hold.find(11, 0), 50);
	hold.depart(hold.find(11, 0));
	hold.arrive(hold.find(22, 0), 52);
	BOOST_TEST(!hold.ready(52));
	hold.arrive(hold.find(33, 0), 53);
	BOOST_TEST(hold.expected() == 2u);
	BOOST_TEST(hold.ready(53));
}

BOOST_AUTO_TEST_CASE(start_hold_releases_by_deadline_when_nobody_arrives)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 1>{{11}}, 8);
	BOOST_TEST(!hold.ready(1000));	// Not accepting joins yet.
	hold.start(100);
	hold.start(105);	// Later starts never move the deadline.
	BOOST_TEST(!hold.ready(107));
	BOOST_TEST(hold.ready(108));
	BOOST_TEST(hold.expected() == 1u);
}

BOOST_AUTO_TEST_CASE(start_hold_any_request_starts_the_clock_once)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 2>{{11, 22}}, 8);
	hold.start(100);
	hold.arrive(hold.find(11, 0), 104);
	BOOST_TEST(!hold.ready(107));
	BOOST_TEST(hold.ready(108));
}

BOOST_AUTO_TEST_CASE(start_hold_releases_immediately_when_all_present)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 2>{{11, 22}}, 8);
	hold.start(100);
	hold.arrive(hold.find(11, 0), 101);
	BOOST_TEST(!hold.ready(101));
	hold.arrive(hold.find(0, 22), 102);
	BOOST_TEST(hold.ready(102));
}

BOOST_AUTO_TEST_CASE(start_hold_unrostered_requester_is_admitted_after_release)
{
	dedicated_start_hold hold;
	hold.configure(std::array<uint64_t, 1>{{11}}, 8);
	BOOST_TEST(hold.find(99, 98) == dedicated_start_hold::absent);
	hold.start(100);
	BOOST_TEST(hold.active());	// The stranger is told to wait.
	BOOST_TEST(hold.ready(108));
	hold.release();
	BOOST_TEST(!hold.active());	// Normal admission rules apply from here.
}

BOOST_AUTO_TEST_CASE(start_hold_requires_a_roster_and_positive_duration)
{
	dedicated_start_hold hold;
	hold.configure({}, 20);
	BOOST_TEST(!hold.active());
	BOOST_TEST(!hold.ready(1000));
	hold.configure(std::array<uint64_t, 1>{{11}}, 0);
	BOOST_TEST(!hold.active());
	BOOST_TEST(!hold.ready(1000));
}

namespace {

struct point { int32_t x, y, z; };
constexpr int32_t ship_radius = 1 << 16;

/* Level with 8 starts spread along a line; start 0 belongs to the host. */
std::array<point, 8> make_starts()
{
	std::array<point, 8> starts{};
	for (unsigned i = 0; i != starts.size(); ++i)
		starts[i] = point{static_cast<int32_t>(i * 40 << 16), 0, 0};
	return starts;
}

/* The old behaviour: each pilot independently picks the start farthest from
 * every other pilot, as seen from the same snapshot (others at their slot
 * starts).
 */
unsigned legacy_choice(const std::array<point, 8> &starts, const unsigned self, const unsigned pilots)
{
	unsigned best = 1;
	int64_t best_distance = -1;
	for (unsigned site = 1; site != starts.size(); ++site)
	{
		int64_t closest = std::numeric_limits<int64_t>::max();
		for (unsigned other = 1; other <= pilots; ++other)
		{
			if (other == self)
				continue;
			const int64_t d = std::abs(int64_t{starts[site].x} - starts[other].x);
			closest = std::min(closest, d);
		}
		if (closest > best_distance)
			best_distance = closest, best = site;
	}
	return best;
}

}

BOOST_AUTO_TEST_CASE(simultaneous_independent_spawn_choice_stacks)
{
	// The bug: pilots released in one tick each chose the same secluded start.
	const auto starts = make_starts();
	for (const unsigned pilots : {2u, 4u})
	{
		std::vector<unsigned> chosen;
		for (unsigned p = 1; p <= pilots; ++p)
			chosen.push_back(legacy_choice(starts, p, pilots));
		BOOST_CHECK_EQUAL(std::ranges::count(chosen, chosen.front()), static_cast<std::ptrdiff_t>(pilots));
	}
}

BOOST_AUTO_TEST_CASE(server_assigned_starts_are_distinct)
{
	const auto starts = make_starts();
	for (const unsigned pilots : {2u, 4u, 7u})
		for (const bool shuffle : {false, true})
			for (unsigned seed = 0; seed != 50; ++seed)
			{
				std::array<uint32_t, 8> locations{};
				std::minstd_rand rng(seed);
				start_assign::assign_starts(std::span(locations), shuffle, rng);
				BOOST_CHECK_EQUAL(locations[0], 0u);
				for (unsigned a = 1; a <= pilots; ++a)
				{
					BOOST_CHECK_NE(locations[a], 0u);
					for (unsigned b = a + 1; b <= pilots; ++b)
					{
						BOOST_CHECK_NE(locations[a], locations[b]);
						BOOST_CHECK(!start_assign::ships_overlap(starts[locations[a]], starts[locations[b]], ship_radius));
					}
				}
			}
}

BOOST_AUTO_TEST_CASE(coop_starts_stay_sequential)
{
	std::array<uint32_t, 8> locations{};
	std::minstd_rand rng(1);
	start_assign::assign_starts(std::span(locations), false, rng);
	for (unsigned i = 0; i != locations.size(); ++i)
		BOOST_CHECK_EQUAL(locations[i], i);
}

BOOST_AUTO_TEST_CASE(respawn_skips_occupied_site)
{
	const auto starts = make_starts();
	const point ship{starts[3].x + (ship_radius / 2), 0, 0};
	std::vector<unsigned> candidates{1, 2, 3, 4};
	start_assign::drop_occupied_sites(candidates, [&](const unsigned s) { return start_assign::ships_overlap(starts[s], ship, ship_radius); });
	BOOST_CHECK(std::ranges::find(candidates, 3u) == candidates.end());
	BOOST_CHECK_EQUAL(candidates.size(), 3u);
	// When every site is taken the player still gets in.
	candidates = {3};
	start_assign::drop_occupied_sites(candidates, [](unsigned) { return true; });
	BOOST_CHECK_EQUAL(candidates.size(), 1u);
}

namespace {

/* The server's admission loop: assign one slot at a time, in the order pilots
 * are admitted, against ships standing on `ship_sites`.  Starts 6 and 7 are
 * extras the engine generated for a level with too few real starts: displaced
 * from starts 2 and 3 by less than a ship diameter.
 */
struct admission_state
{
	std::array<uint32_t, 8> locations{};
	std::array<bool, 8> claimed{};
	std::vector<unsigned> ship_sites;
	std::minstd_rand rng{7};
	std::array<point, 8> starts = make_starts();
	admission_state(const bool shuffle = true, const bool with_extras = false)
	{
		if (with_extras)
		{
			starts[6] = point{starts[2].x + ship_radius, 0, 0};
			starts[7] = point{starts[3].x - ship_radius, 0, 0};
		}
		start_assign::assign_starts(std::span(locations), shuffle, rng);
	}
	bool conflict(const unsigned a, const unsigned b) const
	{
		return a == b || start_assign::ships_overlap(starts[a], starts[b], ship_radius);
	}
	unsigned admit(const unsigned slot)
	{
		const auto s = start_assign::choose_start(std::span<const uint32_t>(locations), std::span<const bool>(claimed), slot, 1, 8, [&](const unsigned site) {
			return std::ranges::any_of(ship_sites, [&](const unsigned ship) { return start_assign::ships_overlap(starts[site], starts[ship], ship_radius); });
		}, [&](const unsigned a, const unsigned b) { return conflict(a, b); }, rng);
		locations[slot] = s;
		claimed[slot] = true;
		return s;
	}
};

}

BOOST_AUTO_TEST_CASE(simultaneous_release_keeps_the_assigned_starts)
{
	for (unsigned seed = 0; seed != 50; ++seed)
	{
		admission_state state;
		state.rng.seed(seed);
		start_assign::assign_starts(std::span(state.locations), true, state.rng);
		const auto before = state.locations;
		std::vector<unsigned> chosen;
		for (unsigned slot = 1; slot <= 4; ++slot)
			chosen.push_back(state.admit(slot));
		for (unsigned slot = 1; slot <= 4; ++slot)
			BOOST_CHECK_EQUAL(chosen[slot - 1], before[slot]);
		for (unsigned a = 0; a != chosen.size(); ++a)
		{
			BOOST_CHECK_NE(chosen[a], 0u);
			for (unsigned b = a + 1; b != chosen.size(); ++b)
				BOOST_CHECK_NE(chosen[a], chosen[b]);
		}
	}
}

BOOST_AUTO_TEST_CASE(late_joiner_gets_a_free_start)
{
	for (unsigned seed = 0; seed != 50; ++seed)
	{
		admission_state state;
		state.rng.seed(seed);
		/* Pilots 1..3 are in the match; the ships are wherever they ended up,
		 * not where they were first assigned.  Slot 4 joins late with a stale
		 * assignment that happens to be on pilot 2's ship.
		 */
		state.ship_sites = {5, 6, 7};
		state.locations[1] = 5;
		state.locations[2] = 6;
		state.locations[3] = 7;
		state.locations[4] = 6;
		const auto s = state.admit(4);
		BOOST_CHECK_NE(s, 0u);
		BOOST_CHECK(std::ranges::find(state.ship_sites, s) == state.ship_sites.end());
	}
}

BOOST_AUTO_TEST_CASE(late_joiner_avoids_starts_of_pilots_who_have_not_spawned)
{
	for (unsigned seed = 0; seed != 50; ++seed)
	{
		admission_state state;
		state.rng.seed(seed);
		/* Pilots 1 and 2 were handed starts 3 and 4 a moment ago and have not
		 * spawned (no ship stands on them).  Pilot 3's stale start is 3. */
		state.locations[1] = 3;
		state.locations[2] = 4;
		state.locations[3] = 3;
		state.claimed[1] = state.claimed[2] = true;
		const auto s = state.admit(3);
		BOOST_CHECK_NE(s, 3u);
		BOOST_CHECK_NE(s, 4u);
		BOOST_CHECK_NE(s, 0u);
	}
}

BOOST_AUTO_TEST_CASE(extra_start_beside_a_taken_start_is_never_handed_out)
{
	// Starts 6 and 7 sit on starts 2 and 3, leaving five separate places for pilots.
	for (unsigned seed = 0; seed != 200; ++seed)
	{
		admission_state state(true, true);
		state.rng.seed(seed);
		start_assign::assign_starts(std::span(state.locations), true, state.rng);
		const auto &starts = state.starts;
		start_assign::separate_starts(std::span(state.locations), 1, [&](const unsigned a, const unsigned b) { return state.conflict(a, b); });
		std::vector<unsigned> chosen;
		for (unsigned slot = 1; slot <= 5; ++slot)
			chosen.push_back(state.admit(slot));
		for (unsigned a = 0; a != chosen.size(); ++a)
		{
			BOOST_CHECK_NE(chosen[a], 0u);
			for (unsigned b = a + 1; b != chosen.size(); ++b)
				BOOST_CHECK(!start_assign::ships_overlap(starts[chosen[a]], starts[chosen[b]], ship_radius));
		}
	}
}

BOOST_AUTO_TEST_CASE(level_start_assignment_separates_extra_starts)
{
	for (unsigned seed = 0; seed != 200; ++seed)
	{
		admission_state state(true, true);
		state.rng.seed(seed);
		start_assign::assign_starts(std::span(state.locations), true, state.rng);
		start_assign::separate_starts(std::span(state.locations), 1, [&](const unsigned a, const unsigned b) { return state.conflict(a, b); });
		BOOST_CHECK_EQUAL(state.locations[0], 0u);
		auto sorted = state.locations;
		std::ranges::sort(sorted);
		for (unsigned i = 0; i != sorted.size(); ++i)
			BOOST_CHECK_EQUAL(sorted[i], i);   // still a permutation
		// Five pilots fit on the five non-overlapping places, so none of them may overlap.
		for (unsigned a = 1; a <= 5; ++a)
			for (unsigned b = a + 1; b <= 5; ++b)
				BOOST_CHECK(!state.conflict(state.locations[a], state.locations[b]));
	}
}

BOOST_AUTO_TEST_CASE(crowded_level_still_hands_out_distinct_unclaimed_starts)
{
	admission_state state(false);
	// Every start 1..7 has a ship on it: pick an unclaimed one anyway.
	state.ship_sites = {1, 2, 3, 4, 5, 6, 7};
	state.locations[1] = 1;
	state.claimed[1] = true;
	state.locations[2] = 1;
	for (unsigned i = 0; i != 20; ++i)
	{
		const auto s = state.admit(2);
		BOOST_CHECK_NE(s, 0u);
		BOOST_CHECK_NE(s, 1u);
		state.claimed[2] = false;
	}
	// A level with no start besides the host's cannot be assigned from.
	BOOST_CHECK_EQUAL(start_assign::choose_start(std::span<const uint32_t>(state.locations), std::span<const bool>(state.claimed), 1, 1, 1, [](unsigned) { return false; }, [](unsigned, unsigned) { return false; }, state.rng), 1u);
}
