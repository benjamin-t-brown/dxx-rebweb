/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 *
 * Headless checks for the multiplayer Automap weapon/powerup spawn marker
 * metadata.  Built once per game (D1X and D2X) so the D2-only weapons are
 * covered too.
 */

#include "dxxsconf.h"
#include "automap_spawn_markers.h"
#include <array>
#include <cstddef>
#include <ostream>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth automap spawn markers
#include <boost/test/unit_test.hpp>

namespace dcx {
inline std::ostream &operator<<(std::ostream &o, const automap_powerup_marker_class c)
{
	return o << static_cast<unsigned>(c);
}
}

using namespace dcx;

BOOST_AUTO_TEST_CASE(primary_weapons_are_classified)
{
	const powerup_type_t primary[] = {
		powerup_type_t::POW_LASER,
		powerup_type_t::POW_QUAD_FIRE,
		powerup_type_t::POW_VULCAN_WEAPON,
		powerup_type_t::POW_SPREADFIRE_WEAPON,
		powerup_type_t::POW_PLASMA_WEAPON,
		powerup_type_t::POW_FUSION_WEAPON,
	};
	for (const auto type : primary)
	{
		const auto style{automap_powerup_marker_style_for(type)};
		BOOST_TEST(style.category == automap_powerup_marker_class::primary_weapon);
		BOOST_TEST(automap_tracks_powerup_spawn(type));
	}
#if DXX_BUILD_DESCENT == 2
	const powerup_type_t d2_primary[] = {
		powerup_type_t::POW_SUPER_LASER,
		powerup_type_t::POW_GAUSS_WEAPON,
		powerup_type_t::POW_HELIX_WEAPON,
		powerup_type_t::POW_PHOENIX_WEAPON,
		powerup_type_t::POW_OMEGA_WEAPON,
	};
	for (const auto type : d2_primary)
	{
		const auto style{automap_powerup_marker_style_for(type)};
		BOOST_TEST(style.category == automap_powerup_marker_class::primary_weapon);
		BOOST_TEST(automap_tracks_powerup_spawn(type));
	}
#else
	/* D1X has no Helix; it must not be advertised as a spawn marker. */
	BOOST_TEST(!automap_tracks_powerup_spawn(powerup_type_t::POW_HELIX_WEAPON));
#endif
}

BOOST_AUTO_TEST_CASE(secondary_weapons_are_classified)
{
	const powerup_type_t secondary[] = {
		powerup_type_t::POW_PROXIMITY_WEAPON,
		powerup_type_t::POW_SMARTBOMB_WEAPON,
		powerup_type_t::POW_MEGA_WEAPON,
	};
	for (const auto type : secondary)
		BOOST_TEST(automap_powerup_marker_style_for(type).category == automap_powerup_marker_class::secondary_weapon);
#if DXX_BUILD_DESCENT == 2
	const powerup_type_t d2_secondary[] = {
		powerup_type_t::POW_SMART_MINE,
		powerup_type_t::POW_GUIDED_MISSILE_1,
		powerup_type_t::POW_GUIDED_MISSILE_4,
		powerup_type_t::POW_MERCURY_MISSILE_1,
		powerup_type_t::POW_MERCURY_MISSILE_4,
		powerup_type_t::POW_EARTHSHAKER_MISSILE,
	};
	for (const auto type : d2_secondary)
		BOOST_TEST(automap_powerup_marker_style_for(type).category == automap_powerup_marker_class::secondary_weapon);
#endif
}

BOOST_AUTO_TEST_CASE(major_powerups_are_classified)
{
	const powerup_type_t major[] = {
		powerup_type_t::POW_CLOAK,
		powerup_type_t::POW_INVULNERABILITY,
	};
	for (const auto type : major)
	{
		BOOST_TEST(automap_powerup_marker_style_for(type).category == automap_powerup_marker_class::major_powerup);
		BOOST_TEST(automap_tracks_powerup_spawn(type));
	}
#if DXX_BUILD_DESCENT == 2
	const powerup_type_t d2_major[] = {
		powerup_type_t::POW_AFTERBURNER,
		powerup_type_t::POW_AMMO_RACK,
		powerup_type_t::POW_CONVERTER,
		powerup_type_t::POW_FULL_MAP,
		powerup_type_t::POW_HEADLIGHT,
	};
	for (const auto type : d2_major)
		BOOST_TEST(automap_powerup_marker_style_for(type).category == automap_powerup_marker_class::major_powerup);
#endif
}

BOOST_AUTO_TEST_CASE(ordinary_items_are_not_spawn_markers)
{
	const powerup_type_t ordinary[] = {
		powerup_type_t::POW_EXTRA_LIFE,
		powerup_type_t::POW_ENERGY,
		powerup_type_t::POW_SHIELD_BOOST,
		powerup_type_t::POW_KEY_BLUE,
		powerup_type_t::POW_KEY_RED,
		powerup_type_t::POW_KEY_GOLD,
		powerup_type_t::POW_MISSILE_1,
		powerup_type_t::POW_MISSILE_4,
		powerup_type_t::POW_HOMING_AMMO_1,
		powerup_type_t::POW_HOMING_AMMO_4,
		powerup_type_t::POW_VULCAN_AMMO,
	};
	for (const auto type : ordinary)
	{
		BOOST_TEST(automap_powerup_marker_style_for(type).category == automap_powerup_marker_class::none);
		BOOST_TEST(!automap_tracks_powerup_spawn(type));
	}
}

BOOST_AUTO_TEST_CASE(styles_have_visible_colours_and_labels)
{
	const powerup_type_t shown[] = {
		powerup_type_t::POW_FUSION_WEAPON,
		powerup_type_t::POW_PLASMA_WEAPON,
		powerup_type_t::POW_MEGA_WEAPON,
		powerup_type_t::POW_CLOAK,
		powerup_type_t::POW_INVULNERABILITY,
	};
	for (const auto type : shown)
	{
		const auto style{automap_powerup_marker_style_for(type)};
		BOOST_TEST(style.label != nullptr);
		BOOST_TEST(style.red <= 63);
		BOOST_TEST(style.green <= 63);
		BOOST_TEST(style.blue <= 63);
		BOOST_TEST((style.red | style.green | style.blue) != 0);
		BOOST_TEST(style.radius_multiplier > 0);
	}
}

BOOST_AUTO_TEST_CASE(enabled_logic_honours_player_and_server)
{
	BOOST_TEST(automap_powerup_markers_enabled(true, false));
	BOOST_TEST(!automap_powerup_markers_enabled(false, false));
	BOOST_TEST(!automap_powerup_markers_enabled(true, true));
	BOOST_TEST(!automap_powerup_markers_enabled(false, true));
}

BOOST_AUTO_TEST_CASE(spawn_site_occupancy_matching)
{
	const automap_powerup_spawn_site site{vms_vector{0, 0, 0}, segnum_t{1}, powerup_type_t::POW_FUSION_WEAPON};
	BOOST_TEST(automap_powerup_spawn_site_matches(vms_vector{0, 0, 0}, segnum_t{1}, powerup_type_t::POW_FUSION_WEAPON, site, automap_spawn_site_occupancy_radius));
	BOOST_TEST(automap_powerup_spawn_site_matches(vms_vector{i2f(3), i2f(-2), i2f(1)}, segnum_t{1}, powerup_type_t::POW_FUSION_WEAPON, site, automap_spawn_site_occupancy_radius));
	/* A different weapon does not keep the site occupied. */
	BOOST_TEST(!automap_powerup_spawn_site_matches(vms_vector{0, 0, 0}, segnum_t{1}, powerup_type_t::POW_PLASMA_WEAPON, site, automap_spawn_site_occupancy_radius));
	/* A same-type object in another segment does not either, even at the same
	 * coordinates: this keeps close respawns from masking an empty site. */
	BOOST_TEST(!automap_powerup_spawn_site_matches(vms_vector{0, 0, 0}, segnum_t{2}, powerup_type_t::POW_FUSION_WEAPON, site, automap_spawn_site_occupancy_radius));
	/* The radius stays below one segment so a nearby dropped weapon cannot
	 * hide a genuinely empty spawn point. */
	BOOST_TEST(!automap_powerup_spawn_site_matches(vms_vector{i2f(9), 0, 0}, segnum_t{1}, powerup_type_t::POW_FUSION_WEAPON, site, automap_spawn_site_occupancy_radius));
	BOOST_TEST(automap_spawn_site_occupancy_radius < i2f(30));
}

BOOST_AUTO_TEST_CASE(pending_respawns_follow_inventory_shortfall)
{
	/* The player kept the picked-up weapon, so it is counted in Current and no
	 * replacement is queued. */
	BOOST_TEST(automap_pending_spawn_count(3, 3, 1) == 0);
	/* The item is genuinely gone from the game's inventory: one replacement is
	 * queued. */
	BOOST_TEST(automap_pending_spawn_count(3, 2, 1) == 1);
	BOOST_TEST(automap_pending_spawn_count(3, 1, 1) == 2);
	/* Once a replacement respawns anywhere, Current is restored and the
	 * pending marker disappears even though the original site stays empty. */
	BOOST_TEST(automap_pending_spawn_count(3, 3, 1) == 0);
	/* Drops beyond the level-start count never imply pending spawns. */
	BOOST_TEST(automap_pending_spawn_count(3, 4, 1) == 0);
	BOOST_TEST(automap_pending_spawn_count(0, 0, 1) == 0);
	/* A zero requirement can never queue anything. */
	BOOST_TEST(automap_pending_spawn_count(3, 2, 0) == 0);
	/* Proximity and smart mines hold four bombs: a partially used pickup is not
	 * queued yet, and each four-bomb shortfall is one replacement. */
	BOOST_TEST(automap_pending_spawn_count(8, 8, 4) == 0);
	BOOST_TEST(automap_pending_spawn_count(8, 7, 4) == 0);
	BOOST_TEST(automap_pending_spawn_count(8, 4, 4) == 1);
	BOOST_TEST(automap_pending_spawn_count(8, 0, 4) == 2);
}

BOOST_AUTO_TEST_CASE(respawn_required_amount_matches_game_rules)
{
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_FUSION_WEAPON) == 1);
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_MEGA_WEAPON) == 1);
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_CLOAK) == 1);
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_PROXIMITY_WEAPON) == 4);
#if DXX_BUILD_DESCENT == 2
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_SMART_MINE) == 4);
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_SMARTBOMB_WEAPON) == 1);
#else
	BOOST_TEST(automap_powerup_respawn_required_amount(powerup_type_t::POW_SMARTBOMB_WEAPON) == 1);
#endif
}

namespace {
automap_powerup_spawn_site make_site(const powerup_type_t type, const uint64_t vacated_at, const bool occupied)
{
	return {vms_vector{0, 0, 0}, segnum_t{1}, type, vacated_at, occupied};
}
}

BOOST_AUTO_TEST_CASE(pending_sites_are_capped_by_missing_quantity)
{
	std::array<automap_powerup_spawn_site, 3> sites{{
		make_site(powerup_type_t::POW_FUSION_WEAPON, 10, false),
		make_site(powerup_type_t::POW_FUSION_WEAPON, 30, false),
		make_site(powerup_type_t::POW_FUSION_WEAPON, 20, false),
	}};
	const std::span<const automap_powerup_spawn_site> view{sites};
	/* No queued respawns: no pending markers at all. */
	for (std::size_t i{}; i != sites.size(); ++i)
		BOOST_TEST(automap_pending_site_rank(view, i, 0) < 0);
	/* One queued respawn marks only the site vacated most recently (index 1),
	 * which is also the one that may show the countdown. */
	BOOST_TEST(automap_pending_site_rank(view, 1, 1) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 2, 1) < 0);
	BOOST_TEST(automap_pending_site_rank(view, 0, 1) < 0);
	/* Two queued respawns mark the two most recently vacated sites. */
	BOOST_TEST(automap_pending_site_rank(view, 1, 2) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 2, 2) == 1);
	BOOST_TEST(automap_pending_site_rank(view, 0, 2) < 0);
	/* Three queued respawns mark all of them. */
	BOOST_TEST(automap_pending_site_rank(view, 1, 3) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 2, 3) == 1);
	BOOST_TEST(automap_pending_site_rank(view, 0, 3) == 2);
	/* More markers would be a bug: the count never exceeds the missing items. */
	BOOST_TEST(automap_pending_site_rank(view, 0, 4) == 2);
}

BOOST_AUTO_TEST_CASE(occupied_or_other_type_sites_do_not_consume_budget)
{
	std::array<automap_powerup_spawn_site, 4> sites{{
		make_site(powerup_type_t::POW_FUSION_WEAPON, 10, false),
		/* A respawn landed on this site: it is live again, so it must not be
		 * drawn even though `vacated_at` is still recent. */
		make_site(powerup_type_t::POW_FUSION_WEAPON, 40, true),
		make_site(powerup_type_t::POW_PLASMA_WEAPON, 30, false),
		make_site(powerup_type_t::POW_FUSION_WEAPON, 5, false),
	}};
	const std::span<const automap_powerup_spawn_site> view{sites};
	/* One missing Fusion: index 0 is the newest empty Fusion site and gets the
	 * marker; the occupied Fusion site and the Plasma site do not consume it. */
	BOOST_TEST(automap_pending_site_rank(view, 0, 1) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 3, 1) < 0);
	BOOST_TEST(automap_pending_site_rank(view, 1, 1) < 0);
	/* One missing Plasma: only the Plasma site is marked. */
	BOOST_TEST(automap_pending_site_rank(view, 2, 1) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 0, 1) == 0);
	BOOST_TEST(automap_pending_site_rank(view, 3, 1) < 0);
}

BOOST_AUTO_TEST_CASE(pending_pulse_is_bounded_triangle_wave)
{
	BOOST_TEST(automap_pending_spawn_pulse_radius(6, 13, 0) == 6);
	BOOST_TEST(automap_pending_spawn_pulse_radius(6, 13, 1) == 9);
	BOOST_TEST(automap_pending_spawn_pulse_radius(6, 13, 2) == 13);
	BOOST_TEST(automap_pending_spawn_pulse_radius(6, 13, 3) == 9);
	BOOST_TEST(automap_pending_spawn_pulse_radius(6, 13, 4) == 6);
	for (unsigned phase = 0; phase != 16; ++phase)
	{
		const auto radius{automap_pending_spawn_pulse_radius(6, 13, phase)};
		BOOST_TEST(radius >= 6);
		BOOST_TEST(radius <= 13);
	}
}
