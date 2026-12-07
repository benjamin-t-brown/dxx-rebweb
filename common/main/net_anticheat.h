/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Server-side anti-cheat heuristics.
 *
 * The classes here are deliberately independent of the running game: they
 * hold no global state, do not read level or player data, and every piece of
 * external knowledge (level geometry, weapon tables, clock) is supplied by
 * the caller.  That keeps the heuristics deterministic and lets the unit
 * tests in common/unittest/net_anticheat.cpp exercise them for both games.
 *
 * The server-side glue lives in similar/main/net_anticheat.cpp.  It owns one
 * set of these trackers per player and is fed from net_udp.cpp (positions),
 * multi.cpp (weapon fire, inventory, deaths) and collide.cpp (shadow hits).
 *
 * Layered detection:
 *
 *   movement_tracker   impossible position deltas (speed hacks), unprompted
 *                      teleports, off-mine coordinates and wall clipping
 *   fire_rate_guard    per-weapon minimum interval, tolerant of a small
 *                      queued burst so that lag does not cause false positives
 *   shadow_inventory   server-maintained weapon ownership.  A client may only
 *                      fire a weapon it was granted or that was observed as a
 *                      pickup.
 *   hitreg_auditor     expected direct hits that are never followed by a
 *                      death report (god mode / invulnerability cheats)
 *   strike_tracker     decaying per-player violation score that escalates to
 *                      warn then kick.
 */

#pragma once

#include "dxxsconf.h"
#include "vecmat.h"
#include "weapon.h"
#include "powerup.h"
#include "fwd-weapon.h"
#include "fwd-player.h"
#include "laser.h"

#include <array>
#include <algorithm>
#include <bitset>
#include <cmath>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>

namespace dcx::anticheat {

[[nodiscard]] inline double fix_to_units(const fix value)
{
	return static_cast<double>(value) / static_cast<double>(F1_0);
}

[[nodiscard]] inline fix units_to_fix(const double value)
{
	const double scaled = value * static_cast<double>(F1_0);
	if (scaled >= static_cast<double>(std::numeric_limits<fix>::max()))
		return std::numeric_limits<fix>::max();
	if (scaled <= static_cast<double>(std::numeric_limits<fix>::min()))
		return std::numeric_limits<fix>::min();
	return static_cast<fix>(scaled);
}

[[nodiscard]] inline double vector_distance_units(const vms_vector &a, const vms_vector &b)
{
	const double dx = fix_to_units(a.x) - fix_to_units(b.x);
	const double dy = fix_to_units(a.y) - fix_to_units(b.y);
	const double dz = fix_to_units(a.z) - fix_to_units(b.z);
	return std::sqrt(dx * dx + dy * dy + dz * dz);
}


/* ------------------------------------------------------------ movement */

enum class movement_violation : uint8_t
{
	none,
	impossible_speed,
	teleport,
	out_of_bounds,
	wall_clip,
};

struct movement_limits
{
	/* Maximum plausible sustained world speed in units per second.  A stock
	 * ship reaches roughly 100 units/second under afterburner; trichording
	 * and fixed-point drift stay below this value.  A speed hack that keeps
	 * the player above `max_speed + speed_margin` is clamped after the short
	 * `blast_tolerance` window.
	 */
	double max_speed{200.0};
	/* Absolute allowance, in units per second, so that fixed-point rounding
	 * and geometry drift cannot trip the sustained-speed check.
	 */
	double speed_margin{20.0};
	/* Instantaneous speed that no legal impulse can produce.  Splash and
	 * mega/earthshaker knockback may exceed the sustained envelope briefly,
	 * but never by this much.
	 */
	double blast_speed{450.0};
	/* How long, in seconds, a player may stay above the sustained envelope
	 * before the position is clamped.  Concussion/mega/earthshaker knockback
	 * decays in well under this; a speed hack does not.
	 */
	double blast_tolerance{1.5};
	/* A single sample which moves the player farther than this, in world
	 * units, is a teleport rather than motion.
	 */
	double teleport_distance{200.0};
	/* An implied speed above this is a teleport even when the absolute
	 * distance is below `teleport_distance`.
	 */
	double teleport_speed{1000.0};
	/* A sample pair further apart than this is treated as a resync (a
	 * stalled connection), not as a cheat.  A rejection already in progress
	 * is not rescued by this rule; see `movement_tracker`.
	 */
	double max_sample_gap{0.5};
	/* Sample pairs closer than this are treated as a duplicate or a
	 * reordered packet.  A tiny interval would otherwise divide the normal
	 * inter-packet distance into an arbitrarily large implied speed.
	 */
	double min_sample_gap{0.01};
	/* Radius, in world units, used when tracing the line of sight between
	 * two accepted positions.  A blocked chord is not by itself evidence of
	 * clipping: the endpoint must also be outside the segments reachable
	 * through nearby portals.
	 */
	double wall_clip_margin{8.0};
	/* A player rounding a corner can produce a blocked chord.  Endpoints
	 * within this many portal crossings of the last accepted segment are
	 * ordinary corner rounding, not clipping.
	 */
	unsigned wall_corner_portals{2};
	/* Number of wall-clip/out-of-bounds samples within `wall_clip_window`
	 * before the packet is rejected.  Repeated short-stride noclip trips
	 * this; a single frame of physics round-off does not.
	 */
	unsigned wall_clip_samples{2};
	double wall_clip_window{1.0};
	/* After this many seconds of continuous rejection the tracker
	 * resynchronises to the client's position and asks the caller to log the
	 * event.  This bounds a false positive while still making a teleport or
	 * noclip take seconds instead of succeeding after one dropped packet.
	 */
	double resync_after{3.0};
	/* How far, in world units, a powerup may be from the server's copy of a
	 * player and still be credited as a legitimate pickup.  Generous enough
	 * for latency and collision radius; far below half a typical level.
	 */
	double pickup_reach{192.0};
};

struct movement_sample
{
	vms_vector pos{};
	vms_vector vel{};
	uint16_t segment{};
	double time{};
};

struct movement_verdict
{
	/* Movement (speed/teleport) violation. */
	movement_violation violation{movement_violation::none};
	/* Geometry (wall clip/out of mine) violation.  Reported separately so a
	 * single packet can carry both kinds of evidence.
	 */
	movement_violation geometry{movement_violation::none};
	/* The position to apply after mitigation.  For `impossible_speed` this
	 * is the farthest point the player could legitimately have reached.
	 */
	vms_vector pos{};
	vms_vector vel{};
	double implied_speed{};
	/* True when the packet should be discarded entirely. */
	bool reject{};
	/* True when `pos` differs from the submitted position. */
	bool clamped{};
	/* True on the first sample of a new movement violation episode.  Callers
	 * use this to emit exactly one alert/strike per episode instead of one
	 * per packet.
	 */
	bool report{};
	/* True on the sample that first makes a geometry violation actionable. */
	bool geometry_report{};
	/* True when the tracker gave up on a rejection after `resync_after`
	 * seconds and adopted the client's position.  The caller should log the
	 * resynchronisation, but should not count it as a fresh offence.
	 */
	bool resync{};
};

/* Read-only view of the loaded level.  The game supplies an implementation;
 * the tests supply a fixed map. */
class geometry_view
{
public:
	virtual ~geometry_view() = default;
	/* Segment that contains `p`, or nothing if `p` is outside the mine.
	 * `hint` is a segment the caller knows to be nearby.
	 */
	virtual std::optional<uint16_t> containing_segment(const vms_vector &p, uint16_t hint) const = 0;
	/* True if a point can travel from `a` to `b` without crossing a solid
	 * wall.  `a_segment` and `b_segment` are the already-resolved containing
	 * segments for the two positions.
	 */
	virtual bool has_line_of_sight(const vms_vector &a, uint16_t a_segment, const vms_vector &b, uint16_t b_segment) const = 0;
	/* True when `b` is reachable from `a` by crossing at most `max_portals`
	 * open portals.  This distinguishes rounding a corner (a short portal
	 * path) from passing through a solid wall (no short portal path).
	 */
	virtual bool segments_connected(uint16_t a, uint16_t b, unsigned max_portals) const = 0;
};

class movement_tracker
{
	/* Last position the server accepted.  A rejected sample does not replace
	 * it, so a cheater cannot make progress by replaying coordinates; a
	 * clamped sample replaces it with the clamped position so the player is
	 * held to the legitimate envelope.
	 */
	std::optional<movement_sample> previous;
	/* Last sample which passed the geometry checks.  Held while a wall-clip
	 * violation is pending, so repeated short-stride noclip samples keep
	 * failing instead of being measured against the clipped position.
	 */
	std::optional<movement_sample> anchor;
	std::optional<uint16_t> anchor_segment;
	double last_seen{};
	bool have_last_seen{};
	bool teleport_active{};
	double teleport_since{};
	bool overspeed_active{};
	double overspeed_since{};
	bool overspeed_reported{};
	unsigned geometry_suspects{};
	double geometry_window_start{};
	double geometry_first_since{};
	bool geometry_active{};
	bool geometry_reported{};

	void check_geometry(movement_verdict &, const movement_sample &, const geometry_view &, const movement_limits &);

public:
	void reset();
	[[nodiscard]] bool has_history() const { return previous.has_value(); }
	[[nodiscard]] const std::optional<movement_sample> &last_sample() const { return previous; }

	/* Feed one position sample.  When `geometry` is supplied the accepted
	 * (possibly clamped) position is also checked against the level.
	 */
	movement_verdict observe(const movement_sample &sample, const movement_limits &limits, const geometry_view *geometry = nullptr);
};

inline void movement_tracker::reset()
{
	previous.reset();
	anchor.reset();
	anchor_segment.reset();
	last_seen = 0.0;
	have_last_seen = false;
	teleport_active = false;
	teleport_since = 0.0;
	overspeed_active = false;
	overspeed_since = 0.0;
	overspeed_reported = false;
	geometry_suspects = 0;
	geometry_window_start = 0.0;
	geometry_first_since = 0.0;
	geometry_active = false;
	geometry_reported = false;
}

inline movement_verdict movement_tracker::observe(const movement_sample &sample, const movement_limits &limits, const geometry_view *geometry)
{
	movement_verdict verdict;
	verdict.pos = sample.pos;
	verdict.vel = sample.vel;

	movement_sample accepted = sample;

	if (!previous)
	{
		previous = accepted;
		have_last_seen = true;
		last_seen = sample.time;
		if (geometry)
			check_geometry(verdict, accepted, *geometry, limits);
		if (verdict.reject)
			previous.reset();
		return verdict;
	}

	const double dt = have_last_seen ? sample.time - last_seen : sample.time - previous->time;
	if (!(dt > 0.0))
	{
		/* The clock went backwards; ignore the packet. */
		return verdict;
	}
	if (dt < limits.min_sample_gap)
	{
		/* Duplicate or reordered packet.  Keep the last accepted sample so
		 * that a tiny interval cannot manufacture an impossible speed.
		 */
		return verdict;
	}
	last_seen = sample.time;

	const double distance = vector_distance_units(sample.pos, previous->pos);
	const double speed = distance / dt;
	verdict.implied_speed = speed;

	if (dt > limits.max_sample_gap && !teleport_active)
	{
		/* The connection stalled.  Resynchronise instead of blaming the
		 * player, but only when the displacement is consistent with the
		 * elapsed time.  A stalled packet must not become a free teleport:
		 * an unphysically large jump falls through to the normal checks.
		 * A teleport rejection already in progress deliberately ignores the
		 * stall allowance, otherwise one stalled packet would let the
		 * client keep the teleported position.
		 */
		const double stall_allowance = std::max(limits.teleport_distance, limits.max_speed * dt) + limits.speed_margin;
		if (distance <= stall_allowance && speed <= limits.teleport_speed)
		{
			previous = accepted;
			anchor.reset();
			anchor_segment.reset();
			overspeed_active = false;
			overspeed_reported = false;
			teleport_active = false;
			geometry_active = false;
			geometry_suspects = 0;
			return verdict;
		}
	}

	/* An absolute jump, or an implied speed no legal impulse can produce, is
	 * a teleport.  The previous accepted sample is deliberately retained:
	 * the next packet from the destination still measures the full jump and
	 * is rejected too.
	 */
	if (distance > limits.teleport_distance || speed > limits.teleport_speed)
	{
		if (!teleport_active)
		{
			teleport_active = true;
			teleport_since = sample.time;
			verdict.report = true;
		}
		if (sample.time - teleport_since >= limits.resync_after)
		{
			/* Bounded resynchronisation after seconds of rejection. */
			previous = accepted;
			anchor = accepted;
			anchor_segment.reset();
			teleport_active = false;
			overspeed_active = false;
			overspeed_reported = false;
			verdict.violation = movement_violation::teleport;
			verdict.resync = true;
			verdict.report = true;
			return verdict;
		}
		verdict.violation = movement_violation::teleport;
		verdict.reject = true;
		return verdict;
	}
	teleport_active = false;

	const double sustained_limit = limits.max_speed + limits.speed_margin;
	const double hard_limit = std::max(limits.blast_speed, sustained_limit);
	if (speed > sustained_limit)
	{
		if (!overspeed_active)
		{
			overspeed_active = true;
			overspeed_since = sample.time;
		}
		const bool sustained = (sample.time - overspeed_since) >= limits.blast_tolerance;
		if (speed > hard_limit || sustained)
		{
			/* Clamp to the farthest point reachable at the sustained legal
			 * speed, not merely to `max_speed`, so fixed-point drift at the
			 * envelope cannot punish an honest client.
			 */
			const double allowed_distance = sustained_limit * dt;
			const double scale = distance > 0.0 ? allowed_distance / distance : 1.0;
			accepted.pos.x = units_to_fix(fix_to_units(previous->pos.x) + (fix_to_units(sample.pos.x) - fix_to_units(previous->pos.x)) * scale);
			accepted.pos.y = units_to_fix(fix_to_units(previous->pos.y) + (fix_to_units(sample.pos.y) - fix_to_units(previous->pos.y)) * scale);
			accepted.pos.z = units_to_fix(fix_to_units(previous->pos.z) + (fix_to_units(sample.pos.z) - fix_to_units(previous->pos.z)) * scale);
			accepted.vel.x = units_to_fix(fix_to_units(sample.vel.x) * scale);
			accepted.vel.y = units_to_fix(fix_to_units(sample.vel.y) * scale);
			accepted.vel.z = units_to_fix(fix_to_units(sample.vel.z) * scale);
			verdict.pos = accepted.pos;
			verdict.vel = accepted.vel;
			verdict.violation = movement_violation::impossible_speed;
			verdict.clamped = true;
			if (!overspeed_reported)
			{
				overspeed_reported = true;
				verdict.report = true;
			}
		}
	}
	else
	{
		overspeed_active = false;
		overspeed_reported = false;
	}

	if (geometry)
		check_geometry(verdict, accepted, *geometry, limits);

	/* Only a sample the server actually adopts may become the reference for
	 * the next packet. */
	if (!verdict.reject)
		previous = accepted;
	return verdict;
}

inline void movement_tracker::check_geometry(movement_verdict &verdict, const movement_sample &sample, const geometry_view &geometry, const movement_limits &limits)
{
	const auto current = geometry.containing_segment(sample.pos, sample.segment);
	if (!current)
		verdict.geometry = movement_violation::out_of_bounds;
	else if (anchor && anchor_segment)
	{
		if (!geometry.has_line_of_sight(anchor->pos, *anchor_segment, sample.pos, *current) &&
			!geometry.segments_connected(*anchor_segment, *current, limits.wall_corner_portals))
			verdict.geometry = movement_violation::wall_clip;
	}

	if (verdict.geometry == movement_violation::none)
	{
		anchor = sample;
		if (current)
			anchor_segment = current;
		geometry_suspects = 0;
		geometry_active = false;
		geometry_reported = false;
		return;
	}

	if (!geometry_active)
	{
		geometry_active = true;
		geometry_window_start = sample.time;
		geometry_first_since = sample.time;
		geometry_suspects = 0;
		geometry_reported = false;
	}
	if (geometry_suspects == 0 || sample.time - geometry_window_start > limits.wall_clip_window)
	{
		geometry_window_start = sample.time;
		geometry_suspects = 0;
	}
	++geometry_suspects;

	if (sample.time - geometry_first_since >= limits.resync_after)
	{
		anchor = sample;
		if (current)
			anchor_segment = current;
		geometry_active = false;
		geometry_suspects = 0;
		geometry_reported = false;
		verdict.resync = true;
		verdict.geometry_report = true;
		return;
	}

	if (geometry_suspects >= limits.wall_clip_samples)
	{
		verdict.reject = true;
		if (!geometry_reported)
		{
			geometry_reported = true;
			verdict.geometry_report = true;
		}
	}
}


/* ---------------------------------------------------------- fire rate */

/* Token bucket that starts full and refills at one token per `interval`
 * seconds.  Capacity two accepts one queued shot after a lag spike but stops
 * a rapid-fire client after two shots.
 */
class fire_rate_bucket
{
	static constexpr double capacity = 2.0;
	double tokens{capacity};
	double updated{};
	bool started{};

public:
	void reset()
	{
		tokens = capacity;
		updated = 0.0;
		started = false;
	}
	/* Returns false when the shot must be dropped. */
	bool allow(const double now, const double interval);
};

inline bool fire_rate_bucket::allow(const double now, const double interval)
{
	if (!(interval > 0.0))
		return true;
	if (!started)
	{
		started = true;
		tokens = capacity;
		updated = now;
	}
	else if (now > updated)
	{
		tokens = std::min(capacity, tokens + (now - updated) / interval);
		updated = now;
	}
	if (tokens < 1.0)
		return false;
	tokens -= 1.0;
	return true;
}


class fire_rate_guard
{
	std::array<fire_rate_bucket, MAX_PRIMARY_WEAPONS> primary{};
	std::array<fire_rate_bucket, MAX_SECONDARY_WEAPONS> secondary{};

public:
	void reset()
	{
		for (auto &b : primary)
			b.reset();
		for (auto &b : secondary)
			b.reset();
	}
	bool allow_primary(const primary_weapon_index weapon, const double now, const double interval)
	{
		const auto index = static_cast<unsigned>(weapon);
		return index >= primary.size() || primary[index].allow(now, interval);
	}
	bool allow_secondary(const secondary_weapon_index weapon, const double now, const double interval)
	{
		const auto index = static_cast<unsigned>(weapon);
		return index >= secondary.size() || secondary[index].allow(now, interval);
	}
};

/* ---------------------------------------------------- shadow inventory */

struct inventory_snapshot
{
	std::bitset<MAX_PRIMARY_WEAPONS> primary{};
	std::bitset<MAX_SECONDARY_WEAPONS> secondary{};
	std::array<uint8_t, MAX_SECONDARY_WEAPONS> ammo{};
	uint16_t vulcan_ammo{};
	laser_level level{laser_level::_1};
	bool quad{};
	bool invulnerable{};

	void clear()
	{
		primary.reset();
		secondary.reset();
		ammo.fill(0);
		vulcan_ammo = 0;
		level = laser_level::_1;
		quad = false;
		invulnerable = false;
	}
};

/* Trusted description of a freshly spawned ship.  The runtime fills this
 * from Netgame.SpawnGrantedItems and the current difficulty; the unit tests
 * fill it directly.  Keeping the conversion here means the spawn path and the
 * tests exercise exactly the same code.
 */
struct spawn_inventory
{
	std::bitset<MAX_PRIMARY_WEAPONS> primary{};
	laser_level level{laser_level::_1};
	bool quad{};
	unsigned vulcan_ammo{};
	/* Every multiplayer ship spawns carrying
	 * `2 + NDL - Difficulty` concussion missiles, and therefore always owns
	 * the concussion launcher.  See init_ammo_and_energy() and
	 * init_player_stats_new_ship() in gameseq.cpp.
	 */
	unsigned starting_concussion{2};
};

[[nodiscard]] inline inventory_snapshot build_spawn_inventory(const spawn_inventory &spawn)
{
	inventory_snapshot snapshot{};
	snapshot.primary = spawn.primary;
	/* A ship always has at least a level 1 laser. */
	snapshot.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
	snapshot.level = spawn.level;
	if (snapshot.level < laser_level::_1)
		snapshot.level = laser_level::_1;
	if (snapshot.level > DXX_MAXIMUM_LASER_LEVEL)
		snapshot.level = DXX_MAXIMUM_LASER_LEVEL;
	snapshot.quad = spawn.quad;
	snapshot.vulcan_ammo = static_cast<uint16_t>(std::min(spawn.vulcan_ammo, 65535u));
	if (spawn.starting_concussion)
	{
		const auto index = static_cast<unsigned>(secondary_weapon_index::concussion);
		snapshot.secondary.set(index);
		snapshot.ammo[index] = static_cast<uint8_t>(std::min(spawn.starting_concussion, 255u));
	}
	return snapshot;
}

enum class fire_authorization : uint8_t
{
	allowed,
	/* The server could not credit a pickup directly (a racing pickup, or its
	 * copy of the player lagged behind the client), but it did observe
	 * evidence of the pickup.  The shot is allowed and the weapon is added to
	 * the shadow; the caller logs an inventory_mismatch audit event instead of
	 * counting an unowned_weapon strike.
	 */
	provisional,
	weapon_not_owned,
};

/* Result of folding a client inventory report into the shadow. */
struct inventory_reconciliation
{
	/* The report announced weapons the shadow did not know about. */
	bool announced_extra{};
	/* Those extra weapons were adopted because a missed pickup corroborated
	 * them.  This is the recovery path for a pickup the server missed.
	 */
	bool recovered{};
};

class shadow_inventory
{
	inventory_snapshot owned;
	bool valid{};
	/* Weapons unlocked by a pickup the server could not credit directly.  The
	 * next shot of such a weapon is authorized provisionally.
	 */
	std::bitset<MAX_PRIMARY_WEAPONS> pending_primary{};
	std::bitset<MAX_SECONDARY_WEAPONS> pending_secondary{};
	/* Pickup removal requests whose powerup object was already gone, so the
	 * server could not learn the type.  Each token authorizes one otherwise
	 * unowned weapon provisionally.  Bounded so a client cannot bank
	 * arbitrary recoveries by spamming remove-object messages.
	 */
	unsigned unidentified_pickups{};

	void apply_grant(powerup_type_t id, inventory_snapshot &target) const;
	void consume_primary(primary_weapon_index weapon);
	void consume_secondary(secondary_weapon_index weapon);

public:
	void reset()
	{
		owned.clear();
		valid = false;
		pending_primary.reset();
		pending_secondary.reset();
		unidentified_pickups = 0;
	}
	/* Install a trusted starting inventory, e.g. from the map's spawn
	 * grants.  Marks the shadow valid.
	 */
	void reset(const inventory_snapshot &snapshot)
	{
		owned = snapshot;
		valid = true;
		pending_primary.reset();
		pending_secondary.reset();
		unidentified_pickups = 0;
	}
	[[nodiscard]] bool is_valid() const { return valid; }
	[[nodiscard]] const inventory_snapshot &snapshot() const { return owned; }

	/* Apply one observed powerup pickup.  Ammo-carrying powerups adjust the
	 * shadow ammo counter as well as unlocking the weapon.
	 */
	void grant(powerup_type_t id);
	/* Apply one observed drop of a powerup by this player. */
	void drop(powerup_type_t id);

	/* Note a pickup of `id` that the server could not credit directly (for
	 * example, one the server's lagging player copy placed just out of
	 * reach).  The weapon is authorized provisionally on its next shot.
	 */
	void note_pickup(powerup_type_t id);
	/* Note a removal request for a powerup object that no longer exists, such
	 * as the losing half of a two-client race for one powerup. */
	void note_unidentified_pickup()
	{
		if (unidentified_pickups < 4)
			++unidentified_pickups;
	}
	void clear_pending()
	{
		pending_primary.reset();
		pending_secondary.reset();
		unidentified_pickups = 0;
	}

	/* Fold a snapshot announced by the client (MULTI_PLAYER_INV /
	 * MULTI_PLAYER_DERES) into the shadow.  Weapons only enter the shadow
	 * when a server-observed missed pickup corroborates them; otherwise the
	 * announcement is reported for auditing and the shadow keeps its own
	 * view.
	 */
	[[nodiscard]] inventory_reconciliation reconcile(const inventory_snapshot &snapshot);

	[[nodiscard]] bool owns(const primary_weapon_index weapon) const
	{
		const auto index = static_cast<unsigned>(weapon);
		return index >= owned.primary.size() || owned.primary[index];
	}
	[[nodiscard]] bool owns(const secondary_weapon_index weapon) const
	{
		const auto index = static_cast<unsigned>(weapon);
		return index >= owned.secondary.size() || owned.secondary[index];
	}
	[[nodiscard]] fire_authorization check_primary(const primary_weapon_index weapon) const
	{
		/* An invalid shadow (before the first spawn) cannot judge. */
		if (!valid)
			return fire_authorization::allowed;
		const auto index = static_cast<unsigned>(weapon);
		if (index >= owned.primary.size() || owned.primary[index])
			return fire_authorization::allowed;
		if (index < pending_primary.size() && pending_primary.test(index))
			return fire_authorization::provisional;
		if (unidentified_pickups)
			return fire_authorization::provisional;
		return fire_authorization::weapon_not_owned;
	}
	[[nodiscard]] fire_authorization check_secondary(const secondary_weapon_index weapon) const
	{
		if (!valid)
			return fire_authorization::allowed;
		const auto index = static_cast<unsigned>(weapon);
		if (index >= owned.secondary.size() || owned.secondary[index])
			return fire_authorization::allowed;
		if (index < pending_secondary.size() && pending_secondary.test(index))
			return fire_authorization::provisional;
		if (unidentified_pickups)
			return fire_authorization::provisional;
		return fire_authorization::weapon_not_owned;
	}
	/* Check ownership and, for a provisional recovery, adopt the weapon so
	 * later shots are authorized outright.
	 */
	fire_authorization authorize_primary(const primary_weapon_index weapon)
	{
		const auto result = check_primary(weapon);
		if (result == fire_authorization::provisional)
			consume_primary(weapon);
		return result;
	}
	fire_authorization authorize_secondary(const secondary_weapon_index weapon)
	{
		const auto result = check_secondary(weapon);
		if (result == fire_authorization::provisional)
			consume_secondary(weapon);
		return result;
	}
};

inline void shadow_inventory::consume_primary(const primary_weapon_index weapon)
{
	const auto index = static_cast<unsigned>(weapon);
	if (index < pending_primary.size() && pending_primary.test(index))
		pending_primary.reset(index);
	else if (unidentified_pickups)
		--unidentified_pickups;
	if (index < owned.primary.size())
		owned.primary.set(index);
}

inline void shadow_inventory::consume_secondary(const secondary_weapon_index weapon)
{
	const auto index = static_cast<unsigned>(weapon);
	if (index < pending_secondary.size() && pending_secondary.test(index))
		pending_secondary.reset(index);
	else if (unidentified_pickups)
		--unidentified_pickups;
	if (index < owned.secondary.size())
		owned.secondary.set(index);
}

inline inventory_reconciliation shadow_inventory::reconcile(const inventory_snapshot &snapshot)
{
	inventory_reconciliation result{};
	if (!valid)
	{
		owned = snapshot;
		valid = true;
		return result;
	}

	bool extras = false;
	for (unsigned i = 0; i < MAX_PRIMARY_WEAPONS && !extras; ++i)
		extras = snapshot.primary[i] && !owned.primary[i];
	for (unsigned i = 0; i < MAX_SECONDARY_WEAPONS && !extras; ++i)
		extras = snapshot.secondary[i] && !owned.secondary[i];
	extras = extras || (snapshot.level > owned.level);
	if (extras)
	{
		result.announced_extra = true;
		/* Adopt the announcement only when a pickup the server could not
		 * credit corroborates it.  Otherwise the client is claiming weapons
		 * no pickup granted; log it, but keep the server's view.
		 */
		if (unidentified_pickups || pending_primary.any() || pending_secondary.any())
		{
			owned = snapshot;
			clear_pending();
			result.recovered = true;
			return result;
		}
	}

	/* Resynchronise the cheap, frequently changing fields (ammo, laser
	 * level, quad) but never let a client grant itself a weapon through the
	 * three-times-per-second inventory broadcast.
	 */
	auto merged = owned;
	if (snapshot.level > merged.level)
		merged.level = snapshot.level;
	merged.quad = merged.quad || snapshot.quad;
	merged.vulcan_ammo = snapshot.vulcan_ammo;
	merged.invulnerable = snapshot.invulnerable;
	for (unsigned i = 0; i < MAX_SECONDARY_WEAPONS; ++i)
		if (merged.secondary[i])
			merged.ammo[i] = snapshot.ammo[i];
	owned = merged;
	return result;
}

inline void shadow_inventory::note_pickup(const powerup_type_t id)
{
	inventory_snapshot scratch{};
	apply_grant(id, scratch);
	for (unsigned i = 0; i < MAX_PRIMARY_WEAPONS; ++i)
		if (scratch.primary[i] && !owned.primary[i])
			pending_primary.set(i);
	for (unsigned i = 0; i < MAX_SECONDARY_WEAPONS; ++i)
		if (scratch.secondary[i] && !owned.secondary[i])
			pending_secondary.set(i);
}

inline void shadow_inventory::grant(const powerup_type_t id)
{
	apply_grant(id, owned);
}

inline void shadow_inventory::apply_grant(const powerup_type_t id, inventory_snapshot &target) const
{
	const auto add_ammo = [&target](const secondary_weapon_index weapon, const unsigned count) {
		const auto index = static_cast<unsigned>(weapon);
		if (index >= target.secondary.size())
			return;
		target.secondary.set(index);
		const unsigned total = target.ammo[index] + count;
		target.ammo[index] = static_cast<uint8_t>(std::min(total, 255u));
	};
	switch (id)
	{
		case powerup_type_t::POW_LASER:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::laser));
			if (target.level < DXX_MAXIMUM_LASER_LEVEL)
				target.level = static_cast<laser_level>(static_cast<uint8_t>(target.level) + 1u);
			break;
		case powerup_type_t::POW_QUAD_FIRE:
			target.quad = true;
			break;
		case powerup_type_t::POW_VULCAN_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::vulcan));
			target.vulcan_ammo = static_cast<uint16_t>(std::min<unsigned>(target.vulcan_ammo + 25u, 65535u));
			break;
		case powerup_type_t::POW_VULCAN_AMMO:
			target.vulcan_ammo = static_cast<uint16_t>(std::min<unsigned>(target.vulcan_ammo + 25u, 65535u));
			break;
		case powerup_type_t::POW_SPREADFIRE_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::spreadfire));
			break;
		case powerup_type_t::POW_PLASMA_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::plasma));
			break;
		case powerup_type_t::POW_FUSION_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::fusion));
			break;
		case powerup_type_t::POW_MISSILE_1:
			add_ammo(secondary_weapon_index::concussion, 1);
			break;
		case powerup_type_t::POW_MISSILE_4:
			add_ammo(secondary_weapon_index::concussion, 4);
			break;
		case powerup_type_t::POW_HOMING_AMMO_1:
			add_ammo(secondary_weapon_index::homing, 1);
			break;
		case powerup_type_t::POW_HOMING_AMMO_4:
			add_ammo(secondary_weapon_index::homing, 4);
			break;
		case powerup_type_t::POW_PROXIMITY_WEAPON:
			add_ammo(secondary_weapon_index::proximity, 4);
			break;
		case powerup_type_t::POW_SMARTBOMB_WEAPON:
			add_ammo(secondary_weapon_index::smart, 1);
			break;
		case powerup_type_t::POW_MEGA_WEAPON:
			add_ammo(secondary_weapon_index::mega, 1);
			break;
#if DXX_BUILD_DESCENT == 2
		case powerup_type_t::POW_SUPER_LASER:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::super_laser));
			break;
		case powerup_type_t::POW_GAUSS_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::gauss));
			break;
		case powerup_type_t::POW_HELIX_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::helix));
			break;
		case powerup_type_t::POW_PHOENIX_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::phoenix));
			break;
		case powerup_type_t::POW_OMEGA_WEAPON:
			target.primary.set(static_cast<unsigned>(primary_weapon_index::omega));
			break;
		/* Secondary_weapon_to_powerup maps flash to POW_SMISSILE1_*;
		 * POW_SMART_MINE is the smart-mine powerup.  Keep this table in sync
		 * with weapon.cpp. */
		case powerup_type_t::POW_SMISSILE1_1:
			add_ammo(secondary_weapon_index::flash, 1);
			break;
		case powerup_type_t::POW_SMISSILE1_4:
			add_ammo(secondary_weapon_index::flash, 4);
			break;
		case powerup_type_t::POW_GUIDED_MISSILE_1:
			add_ammo(secondary_weapon_index::guided, 1);
			break;
		case powerup_type_t::POW_GUIDED_MISSILE_4:
			add_ammo(secondary_weapon_index::guided, 4);
			break;
		case powerup_type_t::POW_SMART_MINE:
			add_ammo(secondary_weapon_index::smart_mine, 1);
			break;
		case powerup_type_t::POW_MERCURY_MISSILE_1:
			add_ammo(secondary_weapon_index::mercury, 1);
			break;
		case powerup_type_t::POW_MERCURY_MISSILE_4:
			add_ammo(secondary_weapon_index::mercury, 4);
			break;
		case powerup_type_t::POW_EARTHSHAKER_MISSILE:
			add_ammo(secondary_weapon_index::earthshaker, 1);
			break;
#endif
		default:
			break;
	}
}

inline void shadow_inventory::drop(const powerup_type_t)
{
	/* Dropping a used powerup does not prove that the player no longer owns
	 * the weapon, so the shadow deliberately keeps the weapon.  This can
	 * only make the shadow more permissive, never cause a false positive.
	 */
}


/* ---------------------------------------------------------- hit audit */

struct hitreg_limits
{
	/* Direct damage a player may absorb within `window_seconds` without
	 * reporting a death before it counts as an anomaly.  Several full shields
	 * plus a margin; a legitimate player dies (and reports it) long before
	 * this much damage lands inside the window.
	 */
	double damage_per_strike{600.0};
	/* Length of the accumulation window.  Damage older than this is
	 * discarded, so a long life with shield pickups cannot slowly build up
	 * to a false positive.
	 */
	double window_seconds{15.0};
	/* Hits within this many seconds of a reported death are ignored: the
	 * victim is a ghost and the server may still simulate a stray shot.
	 */
	double death_grace{2.0};
};

class hitreg_auditor
{
	struct pending
	{
		double damage{};
		unsigned hits{};
	};
	pending window;
	double window_start{};
	bool window_open{};
	double last_death{-1e9};

public:
	void reset()
	{
		window = {};
		window_start = 0.0;
		window_open = false;
		last_death = -1e9;
	}
	/* Returns the number of newly completed anomaly windows (normally 0 or
	 * 1).  `taken` is the damage the server expected the player to take.
	 * Invulnerable targets are filtered by the caller.
	 */
	unsigned record_hit(const double now, const double taken, const hitreg_limits &limits);
	void record_death(const double now);
	[[nodiscard]] double pending_damage() const { return window.damage; }
};

inline unsigned hitreg_auditor::record_hit(const double now, const double taken, const hitreg_limits &limits)
{
	if (!(taken > 0.0) || !(limits.damage_per_strike > 0.0))
		return 0;
	/* Ignore the brief post-death ghost window. */
	if (now - last_death < limits.death_grace)
		return 0;
	if (!window_open || now - window_start > limits.window_seconds || now < window_start)
	{
		window = {};
		window_start = now;
		window_open = true;
	}
	++window.hits;
	window.damage += taken;
	if (window.damage < limits.damage_per_strike)
		return 0;
	/* The server delivered enough direct damage inside one window to destroy
	 * the ship several times over.  A legitimate client reports the death
	 * through MULTI_KILL_CLIENT / MULTI_PLAYER_DERES; those clear the window.
	 * Reaching this point therefore means the server's simulation and the
	 * client disagree.
	 */
	window = {};
	window_open = false;
	return 1;
}

inline void hitreg_auditor::record_death(const double now)
{
	window = {};
	window_open = false;
	last_death = now;
}


/* ----------------------------------------------------------- strikes */

enum class strike_action : uint8_t
{
	none,
	warn,
	kick,
};

enum class anomaly_kind : uint8_t
{
	speed,
	teleport,
	wall_clip,
	out_of_bounds,
	rapid_fire,
	unowned_weapon,
	god_mode,
	inventory_mismatch,
};

struct strike_limits
{
	unsigned warn_threshold{3};
	unsigned kick_threshold{6};
	double decay_seconds{45.0};
};

class strike_tracker
{
	unsigned score{};
	double updated{};
	bool started{};

public:
	void reset()
	{
		score = 0;
		updated = 0.0;
		started = false;
	}
	/* Add `weight` strikes at `now` and return the escalation this caused. */
	strike_action observe(const double now, const unsigned weight, const strike_limits &limits);
	[[nodiscard]] unsigned current(const double now, const strike_limits &limits) const;
};

inline unsigned strike_tracker::current(const double now, const strike_limits &limits) const
{
	unsigned value = score;
	if (started && now > updated && limits.decay_seconds > 0.0)
	{
		const double lost = (now - updated) / limits.decay_seconds;
		if (lost >= 1.0)
		{
			const auto whole = static_cast<unsigned>(lost);
			value = value > whole ? value - whole : 0;
		}
	}
	return value;
}

inline strike_action strike_tracker::observe(const double now, const unsigned weight, const strike_limits &limits)
{
	if (!started)
	{
		started = true;
		updated = now;
	}
	else if (now > updated)
	{
		if (limits.decay_seconds > 0.0)
		{
			const double lost = (now - updated) / limits.decay_seconds;
			if (lost >= 1.0)
			{
				const auto whole = static_cast<unsigned>(lost);
				score = score > whole ? score - whole : 0;
			}
		}
		updated = now;
	}
	score += weight;
	if (limits.kick_threshold != 0 && score >= limits.kick_threshold)
		return strike_action::kick;
	if (limits.warn_threshold != 0 && score >= limits.warn_threshold)
		return strike_action::warn;
	return strike_action::none;
}

inline std::string_view anomaly_name(const anomaly_kind kind)
{
	switch (kind)
	{
		case anomaly_kind::speed: return "speed";
		case anomaly_kind::teleport: return "teleport";
		case anomaly_kind::wall_clip: return "wall_clip";
		case anomaly_kind::out_of_bounds: return "out_of_bounds";
		case anomaly_kind::rapid_fire: return "rapid_fire";
		case anomaly_kind::unowned_weapon: return "unowned_weapon";
		case anomaly_kind::god_mode: return "god_mode";
		case anomaly_kind::inventory_mismatch: return "inventory_mismatch";
	}
	return "unknown";
}


/* ----------------------------------------------------------- server */

struct server_settings
{
	bool enabled{true};
	bool enforce{true};
	bool auto_kick{false};
	movement_limits movement{};
	hitreg_limits hitreg{};
	strike_limits strikes{};
	/* Fraction of the weapon's refire time enforced as the minimum
	 * interval.  Lag and the client's fire_frame_overhead need headroom.
	 */
	double fire_interval_scale{0.75};
};

/* ------------------------------------------------------------------------
 * Server glue.  Implemented in similar/main/net_anticheat.cpp; only linked
 * into builds with UDP multiplayer.  Callers must guard these with
 * `#if DXX_USE_UDP`.
 * ------------------------------------------------------------------------ */

namespace runtime {

struct position_result
{
	bool reject{};
	bool clamped{};
	vms_vector pos{};
	vms_vector vel{};
	strike_action action{strike_action::none};
};

struct fire_result
{
	bool allowed{true};
	strike_action action{strike_action::none};
};

/* Replace the active configuration.  Safe to call while a game is running;
 * the per-player violation scores are preserved.
 */
void configure(const server_settings &);
[[nodiscard]] const server_settings &settings();

/* Drop all per-player state, e.g. at level change. */
void reset();
void player_joined(playernum_t);
void player_left(playernum_t);
/* Install the map's spawn grants, or a snapshot announced on respawn. */
void respawned(playernum_t);
/* Feed a decoded position packet.  Only call this on the authoritative
 * server.
 */
[[nodiscard]] position_result check_position(playernum_t, const movement_sample &);
/* Weapon fire at `interval` seconds minimum.  `is_bomb` selects the
 * secondary table for the missile opcodes.
 */
[[nodiscard]] fire_result check_primary_fire(playernum_t, primary_weapon_index, double interval, double now);
[[nodiscard]] fire_result check_secondary_fire(playernum_t, secondary_weapon_index, double interval, double now);

/* Credit a powerup pickup only when the server's copy of the player is within
 * `server_settings::movement::pickup_reach` of the powerup.  Returns false
 * when the pickup was rejected (the caller should then also ignore the
 * remove-object request so a client cannot delete remote powerups).
 */
[[nodiscard]] bool observe_pickup(playernum_t, powerup_type_t, const vms_vector &powerup_pos, const vms_vector &player_pos);
/* Note a removal request whose powerup object no longer exists.  This is the
 * losing half of a two-client race for one powerup: the server must not treat
 * the resulting weapon as unowned.
 */
void note_unidentified_pickup(playernum_t);
void observe_drop(playernum_t, powerup_type_t);
void observe_inventory(playernum_t, const inventory_snapshot &);
void observe_death(playernum_t);
/* Expected direct damage from a server-simulated weapon intersection. */
void observe_hit(playernum_t victim, double damage);

/* The most recent snapshot of the shadow inventory, for admin reporting.  */
[[nodiscard]] inventory_snapshot shadow(playernum_t);
[[nodiscard]] unsigned strikes(playernum_t);

} // namespace runtime

} // namespace dcx::anticheat
