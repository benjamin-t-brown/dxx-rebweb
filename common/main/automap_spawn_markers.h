/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 *
 * Shared metadata for the multiplayer Automap weapon/powerup spawn markers.
 *
 * The tables in this header are deliberately free of rendering and game
 * state, so that both game builds and the headless unit tests can classify
 * powerups identically.
 */

#pragma once

#include <cstdint>
#include <span>
#include "dxxsconf.h"
#include "dsx-ns.h"
#include "fwd-segment.h"
#include "powerup.h"
#include "vecmat.h"

#ifdef DXX_BUILD_DESCENT

namespace dcx {

/*
 * A level-start location of a powerup that multiplayer may refill.
 *
 * `vacated_at` and `occupied` are Automap observation state that the
 * multiplayer frame hook refreshes.  They are not part of the level-start
 * metadata: a site that has never been seen empty keeps `vacated_at` at zero.
 */
struct automap_powerup_spawn_site
{
	vms_vector pos;
	segnum_t segnum;
	powerup_type_t type;
	uint64_t vacated_at{};
	bool occupied{true};
};

enum class automap_powerup_marker_class : uint8_t
{
	none = 0,
	primary_weapon,
	secondary_weapon,
	major_powerup,
};

/*
 * Level-start powerups never move, so a site only needs a small tolerance to
 * still count as occupied.  This stays well inside one segment so that a
 * nearby dropped powerup cannot mask a genuinely empty site.
 */
constexpr fix automap_spawn_site_occupancy_radius{i2f(8)};

/*
 * True when an object of `object_type`, in `object_segnum`, still occupies the
 * recorded spawn site.  Keeping this pure makes the "pending respawn" rule
 * testable without a rendered Automap.
 */
[[nodiscard]]
constexpr bool automap_powerup_spawn_site_matches(const vms_vector &object_pos, const segnum_t object_segnum, const powerup_type_t object_type, const automap_powerup_spawn_site &site, const fix radius)
{
	if (object_type != site.type || object_segnum != site.segnum)
		return false;
	const fix64 dx{static_cast<fix64>(object_pos.x) - site.pos.x};
	const fix64 dy{static_cast<fix64>(object_pos.y) - site.pos.y};
	const fix64 dz{static_cast<fix64>(object_pos.z) - site.pos.z};
	const fix64 limit{radius};
	return dx * dx + dy * dy + dz * dz < limit * limit;
}

struct automap_powerup_marker_style
{
	automap_powerup_marker_class category;
	uint8_t red, green, blue;	// 0..63, as used by BM_XRGB
	uint8_t radius_multiplier;
	const char *label;
};

/* Orange-amber pulse used only for sites whose powerup is currently absent. */
constexpr uint8_t automap_pending_spawn_red{63};
constexpr uint8_t automap_pending_spawn_green{26};
constexpr uint8_t automap_pending_spawn_blue{0};

/*
 * Colour and radius metadata for one weapon or major powerup.  `label` is
 * intentionally short so it fits beside a marker on the Automap.
 */
[[nodiscard]]
constexpr automap_powerup_marker_style automap_powerup_marker_style_for(const powerup_type_t type)
{
	switch (type)
	{
		case powerup_type_t::POW_LASER:
			return {automap_powerup_marker_class::primary_weapon, 63, 8, 8, 3, "Laser"};
		case powerup_type_t::POW_QUAD_FIRE:
			return {automap_powerup_marker_class::primary_weapon, 63, 28, 0, 3, "Quad"};
		case powerup_type_t::POW_VULCAN_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 63, 45, 0, 3, "Vulcan"};
		case powerup_type_t::POW_SPREADFIRE_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 55, 12, 30, 3, "Spread"};
		case powerup_type_t::POW_PLASMA_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 18, 38, 63, 3, "Plasma"};
		case powerup_type_t::POW_FUSION_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 0, 60, 24, 4, "Fusion"};
#if DXX_BUILD_DESCENT == 2
		case powerup_type_t::POW_SUPER_LASER:
			return {automap_powerup_marker_class::primary_weapon, 63, 0, 44, 3, "Super Laser"};
		case powerup_type_t::POW_GAUSS_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 36, 63, 63, 4, "Gauss"};
		case powerup_type_t::POW_HELIX_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 63, 40, 8, 4, "Helix"};
		case powerup_type_t::POW_PHOENIX_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 63, 20, 44, 4, "Phoenix"};
		case powerup_type_t::POW_OMEGA_WEAPON:
			return {automap_powerup_marker_class::primary_weapon, 40, 0, 63, 4, "Omega"};
#endif
		case powerup_type_t::POW_PROXIMITY_WEAPON:
			return {automap_powerup_marker_class::secondary_weapon, 63, 63, 0, 3, "Proximity"};
		case powerup_type_t::POW_SMARTBOMB_WEAPON:
			return {automap_powerup_marker_class::secondary_weapon, 0, 52, 52, 4, "Smart"};
		case powerup_type_t::POW_MEGA_WEAPON:
			return {automap_powerup_marker_class::secondary_weapon, 63, 0, 63, 4, "Mega"};
#if DXX_BUILD_DESCENT == 2
		case powerup_type_t::POW_SMART_MINE:
			return {automap_powerup_marker_class::secondary_weapon, 0, 44, 44, 3, "Smart Mine"};
		case powerup_type_t::POW_GUIDED_MISSILE_1:
		case powerup_type_t::POW_GUIDED_MISSILE_4:
			return {automap_powerup_marker_class::secondary_weapon, 20, 63, 63, 3, "Guided"};
		case powerup_type_t::POW_MERCURY_MISSILE_1:
		case powerup_type_t::POW_MERCURY_MISSILE_4:
			return {automap_powerup_marker_class::secondary_weapon, 30, 30, 63, 3, "Mercury"};
		case powerup_type_t::POW_EARTHSHAKER_MISSILE:
			return {automap_powerup_marker_class::secondary_weapon, 63, 34, 0, 4, "Earthshaker"};
#endif
		case powerup_type_t::POW_CLOAK:
			return {automap_powerup_marker_class::major_powerup, 40, 0, 63, 4, "Cloak"};
		case powerup_type_t::POW_INVULNERABILITY:
			return {automap_powerup_marker_class::major_powerup, 63, 63, 0, 4, "Invuln"};
#if DXX_BUILD_DESCENT == 2
		case powerup_type_t::POW_AFTERBURNER:
			return {automap_powerup_marker_class::major_powerup, 63, 40, 16, 3, "Afterburner"};
		case powerup_type_t::POW_AMMO_RACK:
			return {automap_powerup_marker_class::major_powerup, 32, 32, 32, 3, "Ammo Rack"};
		case powerup_type_t::POW_CONVERTER:
			return {automap_powerup_marker_class::major_powerup, 0, 63, 63, 3, "Converter"};
		case powerup_type_t::POW_FULL_MAP:
			return {automap_powerup_marker_class::major_powerup, 0, 0, 63, 3, "Full Map"};
		case powerup_type_t::POW_HEADLIGHT:
			return {automap_powerup_marker_class::major_powerup, 63, 63, 40, 3, "Headlight"};
#endif
		default:
			return {automap_powerup_marker_class::none, 0, 0, 0, 0, nullptr};
	}
}

[[nodiscard]]
constexpr bool automap_tracks_powerup_spawn(const powerup_type_t type)
{
	return automap_powerup_marker_style_for(type).category != automap_powerup_marker_class::none;
}

/*
 * The local player preference controls whether markers are drawn.  A host may
 * additionally suppress them for everyone with a netgame rule flag.
 */
[[nodiscard]]
constexpr bool automap_powerup_markers_enabled(const bool player_preference, const bool server_disables)
{
	return player_preference && !server_disables;
}

/*
 * Items of one type that are absent from the mine and therefore queued to
 * respawn.  `level_start` and `current` use the game's own inventory units:
 * one per weapon/powerup object for most types, but four bombs for proximity
 * and smart mines.  `required_amount` is the shortfall the game needs before
 * it queues a replacement, so a partially used proximity pickup is not
 * reported as pending.
 *
 * `Current` includes items held in player inventories, which is why a weapon
 * that a player picked up and kept is not "waiting to respawn".  The counts
 * are refreshed on every peer, so clients see the same state as the master,
 * and the value clears as soon as a replacement respawns anywhere.
 */
[[nodiscard]]
constexpr uint32_t automap_pending_spawn_count(const uint32_t level_start, const uint32_t current, const uint32_t required_amount)
{
	if (required_amount == 0 || current >= level_start)
		return 0;
	return (level_start - current) / required_amount;
}

/*
 * Shortfall the multiplayer respawn logic requires before it queues one
 * replacement.  Proximity and smart-mine powerup objects hold four bombs, and
 * the game waits until those bombs are used up before respawning them.
 */
[[nodiscard]]
constexpr uint32_t automap_powerup_respawn_required_amount(const powerup_type_t type)
{
	switch (type)
	{
		case powerup_type_t::POW_PROXIMITY_WEAPON:
#if DXX_BUILD_DESCENT == 2
		case powerup_type_t::POW_SMART_MINE:
#endif
			return 4;
		default:
			return 1;
	}
}

/*
 * Rank of an empty site among the empty sites of the same type, most recently
 * vacated first.  Returns -1 when the site must not be drawn, either because
 * it still holds its powerup or because the `pending` budget for this type is
 * already exhausted by more recent sites.  Rank 0 is the site due to respawn
 * next, so it is the only one that may show a countdown.
 */
[[nodiscard]]
constexpr int automap_pending_site_rank(const std::span<const automap_powerup_spawn_site> sites, const std::size_t index, const uint32_t pending)
{
	if (pending == 0 || index >= sites.size())
		return -1;
	const auto &site{sites[index]};
	if (site.occupied)
		return -1;
	uint32_t more_recent{};
	for (std::size_t i{}; i != sites.size(); ++i)
	{
		if (i == index)
			continue;
		const auto &other{sites[i]};
		if (other.occupied || other.type != site.type)
			continue;
		if (other.vacated_at > site.vacated_at || (other.vacated_at == site.vacated_at && i < index))
			++more_recent;
	}
	return more_recent < pending ? static_cast<int>(more_recent) : -1;
}

/*
 * Triangle wave in four steps: 0, 1, 2, 1.  Used to pulse the radius of a
 * pending-respawn marker without needing the renderer to allocate state.
 */
[[nodiscard]]
constexpr uint8_t automap_pending_spawn_pulse_radius(const uint8_t minimum, const uint8_t maximum, const unsigned phase)
{
	const unsigned step{phase % 4u};
	const unsigned weight{step <= 2u ? step : 4u - step};
	return static_cast<uint8_t>(minimum + (maximum - minimum) * weight / 2u);
}

}

#endif
