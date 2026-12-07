/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Server-side anti-cheat glue.
 *
 * The decision logic is in common/main/net_anticheat.h and is unit tested
 * without a game.  This file owns the per-player trackers, adapts the loaded
 * level to the geometry interface, and reports anomalies through the
 * dedicated server event log.
 */

#include "dxxsconf.h"
#include "net_anticheat.h"

#include "d_levelstate.h"
#include "dedicated.h"
#include "fvi.h"
#include "game.h"
#include "gameseg.h"
#include "multi.h"
#include "net_udp.h"
#include "object.h"
#include "segment.h"
#include "timer.h"

#include <array>
#include <bitset>
#include <cstdio>
#include <string>
#include <vector>

namespace dcx::anticheat::runtime {

namespace {

struct player_state
{
	movement_tracker movement;
	fire_rate_guard fire;
	shadow_inventory inventory;
	hitreg_auditor hitreg;
	strike_tracker strikes;
	double last_alert{-1e9};
	bool active{};
};

std::array<player_state, MAX_PLAYERS> players;
server_settings active_settings{};

[[nodiscard]] double now_seconds()
{
	return static_cast<double>(timer_query()) / static_cast<double>(F1_0);
}

void emit_alert(const playernum_t pnum, const anomaly_kind kind, const strike_action action, const std::string_view detail, const bool force = false)
{
	if (pnum >= MAX_PLAYERS)
		return;
	auto &p = players[pnum];
	const auto now = now_seconds();
	/* Rate-limit repeated identical alerts from the same player, but never
	 * suppress an escalation to warn/kick or a forced resynchronisation
	 * report.
	 */
	if (!force && action == strike_action::none && p.last_alert > 0.0 && now - p.last_alert < 5.0)
		return;
	p.last_alert = now;

	std::string message{"player "};
	message += std::to_string(static_cast<unsigned>(pnum));
	message += ' ';
	message += std::string(anomaly_name(kind));
	if (!detail.empty())
	{
		message += ": ";
		message += detail;
	}
	message += " (score ";
	message += std::to_string(p.strikes.current(now, active_settings.strikes));
	message += ')';
	if (action == strike_action::kick)
		message += " -> kick";
	else if (action == strike_action::warn)
		message += " -> warn";

	std::fprintf(stderr, "anticheat: %s\n", message.c_str());
#if DXX_DEDICATED
	::dsx::dedicated_admin_event("anticheat", message);
#endif
}

[[nodiscard]] strike_action report(const playernum_t pnum, const anomaly_kind kind, const std::string_view detail, const unsigned weight = 1)
{
	auto &p = players[pnum];
	const auto action = p.strikes.observe(now_seconds(), weight, active_settings.strikes);
	emit_alert(pnum, kind, action, detail);
	if (action == strike_action::kick && active_settings.auto_kick && pnum < MAX_PLAYERS &&
		vcplayerptr(pnum)->connected == player_connection_status::playing)
		::dsx::multi::udp::dispatch->kick_player(Netgame.players[pnum].protocol.udp.addr, kick_player_reason::kicked);
	return action;
}

/* Read-only level view used by the movement checks.  `containing_segment`
 * starts from the segment the client reported; `has_line_of_sight` traces from
 * the segment of the last accepted sample.  A blocked chord only becomes a
 * wall-clip verdict when the endpoint is also outside the portal neighbourhood
 * of that accepted segment, so ordinary corner rounding stays clean.
 */
class level_geometry final : public geometry_view
{
public:
	[[nodiscard]] std::optional<uint16_t> containing_segment(const vms_vector &p, const uint16_t hint) const override
	{
		if (hint >= Segments.get_count())
			return std::nullopt;
		const auto found = find_point_seg(LevelSharedSegmentState, LevelUniqueSegmentState, p, vmsegptridx(static_cast<segnum_t>(hint)) DXX_lighting_hack_pass_parameter);
		if (!found)
			return std::nullopt;
		return static_cast<uint16_t>(found.get_unchecked_index());
	}

	[[nodiscard]] bool has_line_of_sight(const vms_vector &a, const uint16_t a_segment, const vms_vector &b, const uint16_t) const override
	{
		if (a_segment >= Segments.get_count())
			return true;
		fvi_info hit{};
		const auto radius = units_to_fix(std::max(0.0, active_settings.movement.wall_clip_margin));
		const auto fate = find_vector_intersection(fvi_query{
			a,
			b,
			fvi_query::unused_ignore_obj_list,
			fvi_query::unused_LevelUniqueObjectState,
			fvi_query::unused_Robot_info,
			FQ_TRANSWALL | FQ_GET_SEGLIST,
			object_none,
		}, static_cast<segnum_t>(a_segment), radius, hit);
		return fate != fvi_hit_type::Wall;
	}

	[[nodiscard]] bool segments_connected(const uint16_t a, const uint16_t b, const unsigned max_portals) const override
	{
		const auto count = static_cast<uint16_t>(Segments.get_count());
		if (a == b)
			return true;
		if (a >= count || b >= count)
			return false;
		std::bitset<MAX_SEGMENTS.value> visited;
		std::vector<uint16_t> frontier;
		frontier.reserve(8);
		visited.set(a);
		frontier.push_back(a);
		for (unsigned depth = 0; depth <= max_portals; ++depth)
		{
			std::vector<uint16_t> next;
			next.reserve(frontier.size() * 3);
			for (const auto node : frontier)
			{
				const auto segment = Segments.vcptridx(static_cast<segnum_t>(node));
				for (const auto child : segment->children)
				{
					if (!IS_CHILD(child))
						continue;
					const auto child_index = static_cast<uint16_t>(child);
					if (child_index == b)
						return true;
					if (child_index >= count || visited.test(child_index))
						continue;
					visited.set(child_index);
					next.push_back(child_index);
				}
			}
			frontier.swap(next);
			if (frontier.empty())
				break;
		}
		return false;
	}
};

[[nodiscard]] anomaly_kind movement_kind(const movement_violation violation)
{
	switch (violation)
	{
		case movement_violation::teleport: return anomaly_kind::teleport;
		case movement_violation::impossible_speed: return anomaly_kind::speed;
		case movement_violation::wall_clip: return anomaly_kind::wall_clip;
		case movement_violation::out_of_bounds: return anomaly_kind::out_of_bounds;
		case movement_violation::none: break;
	}
	return anomaly_kind::speed;
}

} // namespace

void configure(const server_settings &settings)
{
	active_settings = settings;
}

const server_settings &settings()
{
	return active_settings;
}

void reset()
{
	for (auto &p : players)
		p = player_state{};
}

void player_joined(const playernum_t pnum)
{
	if (pnum >= MAX_PLAYERS)
		return;
	auto &p = players[pnum];
	p = player_state{};
	p.active = true;
}

void player_left(const playernum_t pnum)
{
	if (pnum >= MAX_PLAYERS)
		return;
	players[pnum] = player_state{};
}

void respawned(const playernum_t pnum)
{
	if (pnum >= MAX_PLAYERS)
		return;
	auto &p = players[pnum];
	p.movement.reset();
	p.fire.reset();
	p.hitreg.reset();
	p.active = true;

	spawn_inventory spawn{};
	const auto grant = Netgame.SpawnGrantedItems;
	const auto flags = map_granted_flags_to_primary_weapon_flags(grant);
	for (unsigned i = 0; i < MAX_PRIMARY_WEAPONS; ++i)
		if (flags & HAS_PRIMARY_FLAG(static_cast<primary_weapon_index>(i)))
			spawn.primary.set(i);
	spawn.level = map_granted_flags_to_laser_level(grant);
	spawn.quad = (grant.mask & netgrant_flag::NETGRANT_QUAD) != netgrant_flag::None;
	spawn.vulcan_ammo = map_granted_flags_to_vulcan_ammo(grant);
	/* Every ship spawns with these; see init_ammo_and_energy() and
	 * init_player_stats_new_ship() in gameseq.cpp.  Granting them here is what
	 * keeps a legitimate first concussion shot from being reported as an
	 * unowned weapon.
	 */
	spawn.starting_concussion = 2u + NDL - underlying_value(GameUniqueState.Difficulty_level);
	p.inventory.reset(build_spawn_inventory(spawn));
}

position_result check_position(const playernum_t pnum, const movement_sample &sample)
{
	position_result result;
	result.pos = sample.pos;
	result.vel = sample.vel;
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return result;
	auto &p = players[pnum];
	if (!p.active)
		respawned(pnum);

	std::optional<level_geometry> geometry_storage;
	const geometry_view *geometry = nullptr;
	if (Segments.get_count() != 0)
	{
		geometry_storage.emplace();
		geometry = &*geometry_storage;
	}

	const auto verdict = p.movement.observe(sample, active_settings.movement, geometry);

	if (verdict.resync)
	{
		const auto kind = verdict.violation != movement_violation::none
			? movement_kind(verdict.violation)
			: movement_kind(verdict.geometry);
		emit_alert(pnum, kind, strike_action::none, "resynchronised after sustained rejection", true);
	}
	else
	{
		if (verdict.report)
		{
			result.action = report(pnum, movement_kind(verdict.violation),
				"implied " + std::to_string(static_cast<unsigned>(verdict.implied_speed)) + " u/s");
		}
		if (verdict.geometry_report)
			(void)report(pnum, movement_kind(verdict.geometry),
				verdict.geometry == movement_violation::out_of_bounds ? "position outside the mine" : "line of sight blocked by a wall");
	}

	if (verdict.reject && active_settings.enforce)
	{
		result.reject = true;
		return result;
	}
	if (verdict.clamped && active_settings.enforce)
	{
		result.clamped = true;
		result.pos = verdict.pos;
		result.vel = verdict.vel;
	}
	return result;
}

namespace {

[[nodiscard]] fire_result check_fire(const playernum_t pnum, const bool primary, const unsigned weapon, const fire_authorization authorization,
	const double interval, const double now, const std::string_view name)
{
	fire_result result;
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return result;
	auto &p = players[pnum];
	if (!p.active)
		respawned(pnum);

	if (authorization == fire_authorization::weapon_not_owned)
	{
		result.allowed = !active_settings.enforce;
		result.action = report(pnum, anomaly_kind::unowned_weapon, name);
		return result;
	}

	const bool rate_ok = primary
		? p.fire.allow_primary(static_cast<primary_weapon_index>(weapon), now, interval)
		: p.fire.allow_secondary(static_cast<secondary_weapon_index>(weapon), now, interval);

	if (authorization == fire_authorization::provisional)
	{
		/* The weapon was granted by a pickup the server could not credit
		 * directly.  Allow the shot, but surface the recovery so admins can
		 * see repeated ambiguous pickups.
		 */
		result.action = report(pnum, anomaly_kind::inventory_mismatch, "recovered unconfirmed weapon ownership", 0);
	}

	if (!rate_ok)
	{
		result.allowed = !active_settings.enforce;
		result.action = report(pnum, anomaly_kind::rapid_fire, name);
		return result;
	}
	return result;
}

}

fire_result check_primary_fire(const playernum_t pnum, const primary_weapon_index weapon, const double interval, const double now)
{
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return {};
	auto &p = players[pnum];
	if (!p.active)
		respawned(pnum);
	const auto authorization = p.inventory.authorize_primary(weapon);
	return check_fire(pnum, true, static_cast<unsigned>(weapon), authorization, interval, now, "primary");
}

fire_result check_secondary_fire(const playernum_t pnum, const secondary_weapon_index weapon, const double interval, const double now)
{
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return {};
	auto &p = players[pnum];
	if (!p.active)
		respawned(pnum);
	const auto authorization = p.inventory.authorize_secondary(weapon);
	return check_fire(pnum, false, static_cast<unsigned>(weapon), authorization, interval, now, "secondary");
}

bool observe_pickup(const playernum_t pnum, const powerup_type_t id, const vms_vector &powerup_pos, const vms_vector &player_pos)
{
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return true;
	auto &p = players[pnum];
	if (!p.active)
		return true;
	const double distance = vector_distance_units(powerup_pos, player_pos);
	if (distance > active_settings.movement.pickup_reach)
	{
		/* The server's copy of the player can lag the client by a couple of
		 * frames at high speed.  Inside a generous recovery window, credit
		 * the pickup provisionally instead of rejecting a legitimate pickup
		 * and then flagging every shot of the weapon.  Beyond it, this is a
		 * client naming a powerup it cannot reach.
		 */
		if (distance <= active_settings.movement.pickup_reach * 2.0)
		{
			p.inventory.note_pickup(id);
			emit_alert(pnum, anomaly_kind::inventory_mismatch, strike_action::none,
				"pickup " + std::to_string(static_cast<unsigned>(id)) + " from " +
				std::to_string(static_cast<unsigned>(distance)) + " units (recovery window)", true);
			return true;
		}
		emit_alert(pnum, anomaly_kind::inventory_mismatch, strike_action::none,
			"pickup " + std::to_string(static_cast<unsigned>(id)) + " from " +
			std::to_string(static_cast<unsigned>(distance)) + " units away", true);
		return false;
	}
	p.inventory.grant(id);
	return true;
}

void note_unidentified_pickup(const playernum_t pnum)
{
	if (!active_settings.enabled || pnum >= MAX_PLAYERS)
		return;
	auto &p = players[pnum];
	if (!p.active)
		return;
	p.inventory.note_unidentified_pickup();
}

void observe_drop(const playernum_t pnum, const powerup_type_t id)
{
	if (pnum >= MAX_PLAYERS)
		return;
	players[pnum].inventory.drop(id);
}

void observe_inventory(const playernum_t pnum, const inventory_snapshot &snapshot)
{
	if (pnum >= MAX_PLAYERS)
		return;
	auto &inventory = players[pnum].inventory;
	const auto result = inventory.reconcile(snapshot);
	if (result.recovered)
	{
		emit_alert(pnum, anomaly_kind::inventory_mismatch, strike_action::none,
			"adopted weapons announced after a missed pickup", true);
	}
	else if (result.announced_extra && active_settings.enabled)
	{
		/* Audit-only.  Weapons only enter the shadow through the map's spawn
		 * grants or a server-observed pickup, so an advertised weapon the
		 * server never saw is either a genuinely lost pickup or a client that
		 * edited its inventory.
		 */
#if DXX_DEDICATED
		emit_alert(pnum, anomaly_kind::inventory_mismatch, strike_action::none, "client announced weapons the server never observed");
#endif
	}
}

void observe_death(const playernum_t pnum)
{
	if (pnum >= MAX_PLAYERS)
		return;
	players[pnum].hitreg.record_death(now_seconds());
}

void observe_hit(const playernum_t victim, const double damage)
{
	if (!active_settings.enabled || victim >= MAX_PLAYERS)
		return;
	auto &p = players[victim];
	if (!p.active)
		return;
	/* A genuinely invulnerable ship is not a god-mode cheater.  collide.cpp
	 * already filters the server's own flag; this also honours the last
	 * inventory report.
	 */
	if (p.inventory.snapshot().invulnerable)
		return;
	const auto completed = p.hitreg.record_hit(now_seconds(), damage, active_settings.hitreg);
	if (completed)
		(void)report(victim, anomaly_kind::god_mode, "absorbed lethal damage without reporting a death");
}

inventory_snapshot shadow(const playernum_t pnum)
{
	return pnum < MAX_PLAYERS ? players[pnum].inventory.snapshot() : inventory_snapshot{};
}

unsigned strikes(const playernum_t pnum)
{
	return pnum < MAX_PLAYERS ? players[pnum].strikes.current(now_seconds(), active_settings.strikes) : 0;
}

} // namespace dcx::anticheat::runtime
