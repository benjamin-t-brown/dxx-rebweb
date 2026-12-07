/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"

#include "net_anticheat.h"

#include <cmath>
#include <ostream>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth anti-cheat heuristics
#include <boost/test/unit_test.hpp>

namespace dcx {

inline std::ostream &operator<<(std::ostream &o, const laser_level v)
{
	return o << static_cast<int>(v);
}

}

namespace dcx::anticheat {

inline std::ostream &operator<<(std::ostream &o, const movement_violation v)
{
	return o << static_cast<int>(v);
}

inline std::ostream &operator<<(std::ostream &o, const fire_authorization v)
{
	return o << static_cast<int>(v);
}

inline std::ostream &operator<<(std::ostream &o, const strike_action v)
{
	return o << static_cast<int>(v);
}

}

using namespace dcx;
using namespace dcx::anticheat;

namespace {

movement_sample make_sample(const double x, const double y, const double z, const double time, const double vx = 0.0)
{
	return movement_sample{
		.pos = vms_vector{units_to_fix(x), units_to_fix(y), units_to_fix(z)},
		.vel = vms_vector{units_to_fix(vx), 0, 0},
		.segment = 0,
		.time = time,
	};
}

class test_geometry final : public geometry_view
{
public:
	bool inside{true};
	bool blocked{};
	bool connected{};

	[[nodiscard]] std::optional<uint16_t> containing_segment(const vms_vector &, uint16_t) const override
	{
		return inside ? std::optional<uint16_t>{0} : std::nullopt;
	}
	[[nodiscard]] bool has_line_of_sight(const vms_vector &, uint16_t, const vms_vector &, uint16_t) const override
	{
		return !blocked;
	}
	[[nodiscard]] bool segments_connected(uint16_t, uint16_t, unsigned) const override
	{
		return connected;
	}
};

}

/* ------------------------------------------------------------- movement */

BOOST_AUTO_TEST_CASE(legitimate_movement_is_not_flagged)
{
	const movement_limits limits{};
	movement_tracker tracker;
	BOOST_TEST(tracker.observe(make_sample(0, 0, 0, 0.0), limits).violation == movement_violation::none);
	/* Afterburner speed, ~100 units per second. */
	BOOST_TEST(tracker.observe(make_sample(5, 0, 0, 0.05), limits).violation == movement_violation::none);
	/* Trichording at roughly 1.73x the base speed. */
	BOOST_TEST(tracker.observe(make_sample(5 + 8.65, 0, 0, 0.10), limits).violation == movement_violation::none);

	/* A concussion/mega blast impulse can put the ship above the sustained
	 * envelope for a few frames.  That is knockback, not a speed hack. */
	const auto blast = tracker.observe(make_sample(13.65 + 15, 0, 0, 0.15), limits);
	BOOST_TEST(blast.violation == movement_violation::none);
	BOOST_TEST(!blast.clamped);

	/* Back to normal cruising speed. */
	BOOST_TEST(tracker.observe(make_sample(13.65 + 20, 0, 0, 0.20), limits).violation == movement_violation::none);
}

BOOST_AUTO_TEST_CASE(sustained_speed_hack_is_clamped)
{
	movement_limits limits{};
	limits.blast_tolerance = 0.2;
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);

	/* The first over-envelope sample is allowed as possible knockback. */
	const auto transient = tracker.observe(make_sample(15, 0, 0, 0.05, 300.0), limits);
	BOOST_TEST(transient.violation == movement_violation::none);
	BOOST_TEST(!transient.clamped);

	/* 0.25s later the player is still at 300 u/s: a hack.  The sample is
	 * clamped to the sustained envelope of 220 u/s. */
	const auto verdict = tracker.observe(make_sample(90, 0, 0, 0.30, 300.0), limits);
	BOOST_TEST(verdict.violation == movement_violation::impossible_speed);
	BOOST_TEST(verdict.clamped);
	BOOST_TEST(!verdict.reject);
	BOOST_TEST(verdict.report);
	/* Previous accepted position was 15; 220 u/s over 0.25s is 55 units. */
	BOOST_TEST(std::abs(fix_to_units(verdict.pos.x) - 70.0) < 0.1);
	BOOST_TEST(std::abs(fix_to_units(verdict.vel.x) - 220.0) < 1.0);
}

BOOST_AUTO_TEST_CASE(impossible_instantaneous_speed_is_clamped)
{
	const movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	/* 600 u/s: above the blast envelope but below the teleport thresholds. */
	const auto verdict = tracker.observe(make_sample(30, 0, 0, 0.05, 600.0), limits);
	BOOST_TEST(verdict.violation == movement_violation::impossible_speed);
	BOOST_TEST(verdict.clamped);
	BOOST_TEST(!verdict.reject);
	BOOST_TEST(verdict.report);
	BOOST_TEST(fix_to_units(verdict.pos.x) <= 220.0 * 0.05 + 0.1);
}

BOOST_AUTO_TEST_CASE(duplicate_packets_do_not_manufacture_speed)
{
	movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	BOOST_TEST(tracker.observe(make_sample(10, 0, 0, 0.05), limits).violation == movement_violation::none);
	/* A duplicate/reordered packet two milliseconds later must not look
	 * like a 5000 units/second jump.
	 */
	BOOST_TEST(tracker.observe(make_sample(20, 0, 0, 0.052), limits).violation == movement_violation::none);
	/* The next legitimate sample is compared against the last accepted one. */
	BOOST_TEST(tracker.observe(make_sample(20, 0, 0, 0.10), limits).violation == movement_violation::none);
}

BOOST_AUTO_TEST_CASE(unprompted_teleport_is_rejected_and_not_adopted)
{
	const movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);

	const auto first = tracker.observe(make_sample(300, 0, 0, 0.05), limits);
	BOOST_TEST(first.violation == movement_violation::teleport);
	BOOST_TEST(first.reject);
	BOOST_TEST(first.report);

	/* The destination is still far from the last accepted sample, so the
	 * next packet is rejected too.  The old implementation adopted the
	 * teleport here and let the cheat succeed after one dropped packet.
	 */
	const auto second = tracker.observe(make_sample(301, 0, 0, 0.10), limits);
	BOOST_TEST(second.violation == movement_violation::teleport);
	BOOST_TEST(second.reject);
	BOOST_TEST(!second.report);

	/* Returning to the last accepted area ends the episode. */
	const auto returned = tracker.observe(make_sample(1, 0, 0, 0.15), limits);
	BOOST_TEST(returned.violation == movement_violation::none);
	BOOST_TEST(!returned.reject);
}

BOOST_AUTO_TEST_CASE(teleport_rejection_resynchronises_after_a_bound)
{
	movement_limits limits{};
	limits.resync_after = 0.75;
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	BOOST_TEST(tracker.observe(make_sample(400, 0, 0, 0.05), limits).reject);

	/* A stalled packet must not rescue the teleport while the rejection is
	 * pending. */
	BOOST_TEST(tracker.observe(make_sample(400, 0, 0, 0.6), limits).reject);

	const auto verdict = tracker.observe(make_sample(400, 0, 0, 0.8), limits);
	BOOST_TEST(verdict.resync);
	BOOST_TEST(!verdict.reject);
	BOOST_TEST(verdict.violation == movement_violation::teleport);
}

BOOST_AUTO_TEST_CASE(stalled_connection_resynchronises)
{
	const movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	/* Two seconds at the legal speed limit. */
	const auto verdict = tracker.observe(make_sample(400, 0, 0, 2.0), limits);
	BOOST_TEST(verdict.violation == movement_violation::none);
	BOOST_TEST(!verdict.reject);
}

BOOST_AUTO_TEST_CASE(stalled_packet_cannot_smuggle_a_teleport)
{
	const movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	/* A long gap does not excuse a jump which is still far outside the
	 * distance reachable during that gap. */
	const auto verdict = tracker.observe(make_sample(1000, 0, 0, 2.0), limits);
	BOOST_TEST(verdict.violation == movement_violation::teleport);
	BOOST_TEST(verdict.reject);
}

BOOST_AUTO_TEST_CASE(respawn_clears_position_history)
{
	const movement_limits limits{};
	movement_tracker tracker;
	tracker.observe(make_sample(0, 0, 0, 0.0), limits);
	tracker.reset();
	BOOST_TEST(!tracker.has_history());
	const auto verdict = tracker.observe(make_sample(400, 0, 0, 0.05), limits);
	BOOST_TEST(verdict.violation == movement_violation::none);
}

/* ------------------------------------------------------------- geometry */

BOOST_AUTO_TEST_CASE(short_stride_noclip_through_a_wall_is_detected)
{
	const movement_limits limits{};
	movement_tracker tracker;
	test_geometry geometry;
	geometry.blocked = true;

	/* A noclip client moves only a few units per packet, well under the old
	 * 8-unit distance gate.  The geometry verdict must not depend on the
	 * sample distance.
	 */
	BOOST_TEST(!tracker.observe(make_sample(0, 0, 0, 0.0), limits, &geometry).reject);
	BOOST_TEST(!tracker.observe(make_sample(3, 0, 0, 0.05), limits, &geometry).reject);

	const auto verdict = tracker.observe(make_sample(6, 0, 0, 0.10), limits, &geometry);
	BOOST_TEST(verdict.geometry == movement_violation::wall_clip);
	BOOST_TEST(verdict.reject);
	BOOST_TEST(verdict.geometry_report);

	/* The wall is still between the anchor and the player; later samples
	 * stay rejected and do not generate a new strike per packet. */
	const auto later = tracker.observe(make_sample(9, 0, 0, 0.15), limits, &geometry);
	BOOST_TEST(later.reject);
	BOOST_TEST(!later.geometry_report);
}

BOOST_AUTO_TEST_CASE(rounding_a_corner_is_not_wall_clipping)
{
	const movement_limits limits{};
	movement_tracker tracker;
	test_geometry geometry;
	geometry.blocked = true;
	/* The endpoint is in a segment a short portal path away; this is the
	 * ordinary case for a legal player moving around a corner. */
	geometry.connected = true;

	for (unsigned i = 0; i < 8; ++i)
	{
		const auto verdict = tracker.observe(make_sample(i * 3.0, 0, 0, i * 0.05), limits, &geometry);
		BOOST_TEST(verdict.geometry == movement_violation::none);
		BOOST_TEST(!verdict.reject);
	}
}

BOOST_AUTO_TEST_CASE(out_of_bounds_is_detected_after_repeated_samples)
{
	const movement_limits limits{};
	movement_tracker tracker;
	test_geometry geometry;
	geometry.inside = false;

	BOOST_TEST(!tracker.observe(make_sample(0, 0, 0, 0.0), limits, &geometry).reject);
	const auto verdict = tracker.observe(make_sample(1, 0, 0, 0.05), limits, &geometry);
	BOOST_TEST(verdict.geometry == movement_violation::out_of_bounds);
	BOOST_TEST(verdict.reject);
}

BOOST_AUTO_TEST_CASE(geometry_rejection_resynchronises_after_a_bound)
{
	movement_limits limits{};
	limits.resync_after = 0.2;
	movement_tracker tracker;
	test_geometry geometry;
	geometry.blocked = true;

	tracker.observe(make_sample(0, 0, 0, 0.0), limits, &geometry);
	tracker.observe(make_sample(1, 0, 0, 0.05), limits, &geometry);
	BOOST_TEST(tracker.observe(make_sample(2, 0, 0, 0.10), limits, &geometry).reject);

	const auto verdict = tracker.observe(make_sample(3, 0, 0, 0.25), limits, &geometry);
	BOOST_TEST(verdict.resync);
	BOOST_TEST(!verdict.reject);
}

/* -------------------------------------------------------------- fire */

BOOST_AUTO_TEST_CASE(legitimate_refire_cadence_is_accepted)
{
	fire_rate_guard guard;
	constexpr double interval = 0.25;
	for (unsigned i = 0; i < 6; ++i)
		BOOST_TEST(guard.allow_primary(primary_weapon_index::vulcan, 10.0 + i * interval, interval));
}

BOOST_AUTO_TEST_CASE(rapid_fire_burst_is_rejected)
{
	fire_rate_guard guard;
	constexpr double interval = 0.25;
	BOOST_TEST(guard.allow_primary(primary_weapon_index::plasma, 1.0, interval));
	/* One queued shot is tolerated. */
	BOOST_TEST(guard.allow_primary(primary_weapon_index::plasma, 1.01, interval));
	/* The third shot inside the refire interval is a rapid-fire hack. */
	BOOST_TEST(!guard.allow_primary(primary_weapon_index::plasma, 1.02, interval));
	BOOST_TEST(!guard.allow_primary(primary_weapon_index::plasma, 1.03, interval));
	/* Refill after a full interval. */
	BOOST_TEST(guard.allow_primary(primary_weapon_index::plasma, 1.30, interval));
}

BOOST_AUTO_TEST_CASE(weapon_buckets_are_independent)
{
	fire_rate_guard guard;
	constexpr double interval = 0.25;
	BOOST_TEST(guard.allow_primary(primary_weapon_index::laser, 1.0, interval));
	BOOST_TEST(guard.allow_primary(primary_weapon_index::laser, 1.01, interval));
	BOOST_TEST(!guard.allow_primary(primary_weapon_index::laser, 1.02, interval));
	/* Firing a different weapon is not punished. */
	BOOST_TEST(guard.allow_primary(primary_weapon_index::vulcan, 1.02, interval));
	BOOST_TEST(guard.allow_secondary(secondary_weapon_index::concussion, 1.02, interval));
}

/* --------------------------------------------------------- inventory */

BOOST_AUTO_TEST_CASE(shadow_inventory_tracks_pickups)
{
	shadow_inventory inventory;
	/* Before the first spawn the shadow is unknown and cannot judge. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::allowed);

	inventory_snapshot spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.level = laser_level::_1;
	inventory.reset(spawn);

	BOOST_TEST(inventory.check_primary(primary_weapon_index::laser) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::weapon_not_owned);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::concussion) == fire_authorization::weapon_not_owned);

	inventory.grant(powerup_type_t::POW_PLASMA_WEAPON);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::allowed);

	inventory.grant(powerup_type_t::POW_LASER);
	BOOST_TEST(inventory.snapshot().level > laser_level::_1);
	BOOST_TEST(inventory.snapshot().quad == false);

	inventory.grant(powerup_type_t::POW_MISSILE_4);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::concussion) == fire_authorization::allowed);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::concussion)] == 4);

	/* Dropping a used powerup must never remove a weapon from the shadow. */
	inventory.drop(powerup_type_t::POW_PLASMA_WEAPON);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::allowed);
}

BOOST_AUTO_TEST_CASE(shadow_inventory_resets_to_spawn_grants)
{
	shadow_inventory inventory;
	inventory_snapshot spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	inventory.reset(spawn);
	inventory.grant(powerup_type_t::POW_FUSION_WEAPON);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::allowed);

	inventory.reset(spawn);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::weapon_not_owned);
}

BOOST_AUTO_TEST_CASE(spawn_grants_starting_concussion_missiles)
{
	/* Mirror the runtime respawn path: every ship spawns with
	 * `2 + NDL - Difficulty` concussion missiles, and must therefore own the
	 * concussion launcher before the first pickup. */
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.level = laser_level::_1;
	spawn.starting_concussion = 5;	/* 2 + 5 - 2, a typical difficulty */

	const auto snapshot = build_spawn_inventory(spawn);
	BOOST_TEST(snapshot.primary.test(static_cast<unsigned>(primary_weapon_index::laser)));
	BOOST_TEST(snapshot.secondary.test(static_cast<unsigned>(secondary_weapon_index::concussion)));
	BOOST_TEST(snapshot.ammo[static_cast<unsigned>(secondary_weapon_index::concussion)] == 5);

	shadow_inventory inventory;
	inventory.reset(snapshot);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::concussion) == fire_authorization::allowed);
	/* A different secondary is still unowned until it is picked up. */
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::homing) == fire_authorization::weapon_not_owned);
}

BOOST_AUTO_TEST_CASE(spawn_without_concussion_ammo_does_not_grant_it)
{
	spawn_inventory spawn{};
	spawn.starting_concussion = 0;
	const auto snapshot = build_spawn_inventory(spawn);
	BOOST_TEST(!snapshot.secondary.test(static_cast<unsigned>(secondary_weapon_index::concussion)));
	/* The laser is always present, even if the map grants nothing. */
	BOOST_TEST(snapshot.primary.test(static_cast<unsigned>(primary_weapon_index::laser)));
}

BOOST_AUTO_TEST_CASE(unowned_weapon_fire_is_not_authorized)
{
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.starting_concussion = 5;
	shadow_inventory inventory;
	inventory.reset(build_spawn_inventory(spawn));

	/* The spawn grants do not include these, so firing them before the
	 * matching pickup must be refused. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::weapon_not_owned);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::homing) == fire_authorization::weapon_not_owned);

	/* The starting weapons are authorized. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::laser) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::concussion) == fire_authorization::allowed);
}

#if DXX_BUILD_DESCENT == 2
BOOST_AUTO_TEST_CASE(d2_weapons_are_tracked)
{
	shadow_inventory inventory;
	inventory_snapshot spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	inventory.reset(spawn);

	for (const auto id : {powerup_type_t::POW_GAUSS_WEAPON, powerup_type_t::POW_HELIX_WEAPON,
		powerup_type_t::POW_PHOENIX_WEAPON, powerup_type_t::POW_OMEGA_WEAPON})
		inventory.grant(id);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::gauss) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::helix) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::phoenix) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::omega) == fire_authorization::allowed);

	inventory.grant(powerup_type_t::POW_EARTHSHAKER_MISSILE);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::earthshaker) == fire_authorization::allowed);
}

BOOST_AUTO_TEST_CASE(d2_secondary_powerups_map_to_the_right_weapons)
{
	/* Secondary_weapon_to_powerup in weapon.cpp is the authority:
	 *   flash->POW_SMISSILE1_1, smart_mine->POW_SMART_MINE,
	 *   guided->POW_GUIDED_MISSILE_1, mercury->POW_MERCURY_MISSILE_1,
	 *   earthshaker->POW_EARTHSHAKER_MISSILE.
	 * A wrong mapping silently rejects every legitimate shot of the weapon,
	 * so cover every D2 secondary pair here.
	 */
	shadow_inventory inventory;
	inventory_snapshot spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	inventory.reset(spawn);

	inventory.grant(powerup_type_t::POW_SMISSILE1_1);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::flash) == fire_authorization::allowed);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::flash)] == 1);
	/* The flash powerup must not be mistaken for a smart mine. */
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::smart_mine) == fire_authorization::weapon_not_owned);

	inventory.grant(powerup_type_t::POW_SMISSILE1_4);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::flash)] == 5);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::smart_mine) == fire_authorization::weapon_not_owned);

	inventory.grant(powerup_type_t::POW_SMART_MINE);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::smart_mine) == fire_authorization::allowed);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::smart_mine)] == 1);

	inventory.grant(powerup_type_t::POW_GUIDED_MISSILE_1);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::guided) == fire_authorization::allowed);
	inventory.grant(powerup_type_t::POW_GUIDED_MISSILE_4);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::guided)] == 5);

	inventory.grant(powerup_type_t::POW_MERCURY_MISSILE_1);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::mercury) == fire_authorization::allowed);
	inventory.grant(powerup_type_t::POW_MERCURY_MISSILE_4);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::mercury)] == 5);

	inventory.grant(powerup_type_t::POW_EARTHSHAKER_MISSILE);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::earthshaker) == fire_authorization::allowed);
	BOOST_TEST(inventory.snapshot().ammo[static_cast<unsigned>(secondary_weapon_index::earthshaker)] == 1);
}

BOOST_AUTO_TEST_CASE(d2_flash_pending_pickup_authorizes_flash_not_smart_mine)
{
	shadow_inventory inventory;
	inventory_snapshot spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	inventory.reset(spawn);

	inventory.note_pickup(powerup_type_t::POW_SMISSILE1_4);
	BOOST_TEST(inventory.authorize_secondary(secondary_weapon_index::flash) == fire_authorization::provisional);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::flash) == fire_authorization::allowed);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::smart_mine) == fire_authorization::weapon_not_owned);
}
#endif

BOOST_AUTO_TEST_CASE(missed_pickup_weapon_is_recovered_provisionally)
{
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.starting_concussion = 5;
	shadow_inventory inventory;
	inventory.reset(build_spawn_inventory(spawn));

	/* The server missed the pickup: firing before the next inventory report
	 * must not be counted as an unowned-weapon cheat. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::weapon_not_owned);
	inventory.note_pickup(powerup_type_t::POW_PLASMA_WEAPON);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::provisional);
	BOOST_TEST(inventory.authorize_primary(primary_weapon_index::plasma) == fire_authorization::provisional);
	/* The provisional shot adopted the weapon, so later shots are allowed. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::plasma) == fire_authorization::allowed);
	/* A different unearned weapon is still refused. */
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::weapon_not_owned);
}

BOOST_AUTO_TEST_CASE(racing_pickup_recovery_token_is_consumed_once)
{
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.starting_concussion = 5;
	shadow_inventory inventory;
	inventory.reset(build_spawn_inventory(spawn));

	/* Two clients raced for one powerup; the object was already gone when the
	 * second removal arrived.  The server does not know the type, so the next
	 * otherwise-unowned shot is allowed provisionally instead of being
	 * flagged. */
	inventory.note_unidentified_pickup();
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::homing) == fire_authorization::provisional);
	BOOST_TEST(inventory.authorize_secondary(secondary_weapon_index::homing) == fire_authorization::provisional);
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::homing) == fire_authorization::allowed);
	/* The token is spent; a second unearned weapon is still refused. */
	BOOST_TEST(inventory.check_secondary(secondary_weapon_index::proximity) == fire_authorization::weapon_not_owned);
}

BOOST_AUTO_TEST_CASE(missed_pickup_inventory_report_is_adopted)
{
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.starting_concussion = 5;
	shadow_inventory inventory;
	inventory.reset(build_spawn_inventory(spawn));

	inventory.note_unidentified_pickup();
	auto report = inventory.snapshot();
	report.primary.set(static_cast<unsigned>(primary_weapon_index::fusion));
	const auto reconciled = inventory.reconcile(report);
	BOOST_TEST(reconciled.announced_extra);
	BOOST_TEST(reconciled.recovered);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::allowed);
}

BOOST_AUTO_TEST_CASE(uncorroborated_inventory_claim_is_not_adopted)
{
	spawn_inventory spawn{};
	spawn.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	spawn.starting_concussion = 5;
	shadow_inventory inventory;
	inventory.reset(build_spawn_inventory(spawn));

	/* No missed pickup: a client advertising a weapon through the routine
	 * inventory broadcast must not be able to grant it to itself. */
	auto report = inventory.snapshot();
	report.primary.set(static_cast<unsigned>(primary_weapon_index::fusion));
	report.quad = true;
	const auto reconciled = inventory.reconcile(report);
	BOOST_TEST(reconciled.announced_extra);
	BOOST_TEST(!reconciled.recovered);
	BOOST_TEST(inventory.check_primary(primary_weapon_index::fusion) == fire_authorization::weapon_not_owned);
	/* Non-weapon fields still resynchronise. */
	BOOST_TEST(inventory.snapshot().quad);
}


/* ---------------------------------------------------------- hit audit */

BOOST_AUTO_TEST_CASE(god_mode_is_detected_across_lethal_hits)
{
	hitreg_limits limits{};
	limits.damage_per_strike = 300.0;
	hitreg_auditor auditor;
	BOOST_TEST(auditor.record_hit(0.0, 100.0, limits) == 0);
	BOOST_TEST(auditor.record_hit(0.5, 100.0, limits) == 0);
	/* 300 total damage inside the window, no death report. */
	BOOST_TEST(auditor.record_hit(1.0, 100.0, limits) == 1);
	/* The window is cleared so ordinary play resumes without a second hit. */
	BOOST_TEST(auditor.pending_damage() == 0.0);
	BOOST_TEST(auditor.record_hit(2.0, 100.0, limits) == 0);
}

BOOST_AUTO_TEST_CASE(damage_spread_beyond_the_window_is_not_god_mode)
{
	hitreg_limits limits{};
	limits.damage_per_strike = 300.0;
	limits.window_seconds = 10.0;
	hitreg_auditor auditor;
	BOOST_TEST(auditor.record_hit(0.0, 200.0, limits) == 0);
	/* The first hit aged out; this starts a fresh window instead of adding
	 * to the old damage.  A long, honest life cannot slowly build a false
	 * positive. */
	BOOST_TEST(auditor.record_hit(11.0, 200.0, limits) == 0);
	BOOST_TEST(auditor.pending_damage() == 200.0);
}

BOOST_AUTO_TEST_CASE(death_report_clears_the_audit_window)
{
	hitreg_limits limits{};
	limits.damage_per_strike = 300.0;
	hitreg_auditor auditor;
	BOOST_TEST(auditor.record_hit(0.0, 250.0, limits) == 0);
	auditor.record_death(0.2);
	BOOST_TEST(auditor.pending_damage() == 0.0);
	BOOST_TEST(auditor.record_hit(1.0, 250.0, limits) == 0);
}

BOOST_AUTO_TEST_CASE(splash_and_indirect_damage_do_not_accumulate_without_hits)
{
	hitreg_limits limits{};
	hitreg_auditor auditor;
	BOOST_TEST(auditor.record_hit(0.0, 0.0, limits) == 0);
	BOOST_TEST(auditor.record_hit(1.0, -5.0, limits) == 0);
	BOOST_TEST(auditor.pending_damage() == 0.0);
}

BOOST_AUTO_TEST_CASE(post_death_ghost_hits_are_ignored)
{
	hitreg_limits limits{};
	limits.damage_per_strike = 300.0;
	limits.death_grace = 2.0;
	hitreg_auditor auditor;
	auditor.record_death(10.0);
	/* Stray server-simulated hits while the ship is a ghost. */
	BOOST_TEST(auditor.record_hit(10.5, 200.0, limits) == 0);
	BOOST_TEST(auditor.record_hit(11.0, 200.0, limits) == 0);
	BOOST_TEST(auditor.pending_damage() == 0.0);
	/* After the ghost window the audit resumes. */
	BOOST_TEST(auditor.record_hit(13.0, 200.0, limits) == 0);
	BOOST_TEST(auditor.record_hit(13.5, 100.0, limits) == 1);
}

/* ----------------------------------------------------------- strikes */

BOOST_AUTO_TEST_CASE(strikes_escalate_and_decay)
{
	strike_limits limits{};
	limits.warn_threshold = 3;
	limits.kick_threshold = 6;
	limits.decay_seconds = 45.0;
	strike_tracker tracker;
	BOOST_TEST(tracker.observe(0.0, 1, limits) == strike_action::none);
	BOOST_TEST(tracker.observe(1.0, 1, limits) == strike_action::none);
	BOOST_TEST(tracker.observe(2.0, 1, limits) == strike_action::warn);
	BOOST_TEST(tracker.observe(3.0, 3, limits) == strike_action::kick);
	BOOST_TEST(tracker.current(3.0, limits) == 6);
	/* One decay unit after 45 seconds. */
	BOOST_TEST(tracker.current(48.0, limits) == 5);
	BOOST_TEST(tracker.current(93.0, limits) == 4);
}
