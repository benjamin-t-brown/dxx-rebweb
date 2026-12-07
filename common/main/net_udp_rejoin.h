/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include "net_udp_packet.h"
#include "object.h"
#include "vclip.h"
#include "weapon_id.h"

namespace dsx {
namespace udp_rejoin {

struct level_limits
{
	unsigned segments, player_positions, robots, powerups;
	std::span<const polymodel> models;
	std::span<const vclip> clips;
#if DXX_BUILD_DESCENT == 2
	unsigned reactors, weapons;
#endif
};

[[nodiscard]] inline bool valid_polygon(const polyobj_info_rw &wire, const std::span<const polymodel> models)
{
	const auto model = INTEL_INT(wire.model_num);
	if (model < 0 || std::cmp_greater_equal(model, models.size()))
		return false;
	const auto &definition = models[model];
	const auto submodels = definition.n_models;
	const auto flags = INTEL_INT(wire.subobj_flags);
	return definition.model_data && submodels > 0 && submodels <= MAX_SUBMODELS &&
		flags >= 0 && std::cmp_less(flags, 1u << submodels);
}

[[nodiscard]] inline bool valid_clip(vclip_info_rw &wire, const std::span<const vclip> clips)
{
	const auto index = INTEL_INT(wire.vclip_num);
	if (index < 0 || std::cmp_greater_equal(index, clips.size()))
		return false;
	const auto &clip = clips[index];
	if (wire.framenum < 0 || !std::cmp_less(wire.framenum, clip.num_frames) || clip.num_frames > clip.frames.size())
		return false;
	// The host serializes the animation's elapsed frame time, which can exceed
	// the clip's per-frame duration. Bound it to a valid frame duration instead
	// of rejecting the whole object packet (notably on D2 campaign level 24).
	const auto time = INTEL_INT(wire.frametime);
	if (time < 0)
		return false;
	if (time > clip.frame_time)
		wire.frametime = INTEL_INT(clip.frame_time);
	return true;
}

[[nodiscard]] inline bool decode_object(const std::span<const uint8_t> payload, const level_limits &limits, object_rw &wire)
{
	if (payload.size() != sizeof(wire))
		return false;
	std::memcpy(&wire, payload.data(), sizeof(wire));
	if (INTEL_SHORT(wire.segnum) >= limits.segments || (wire.flags & OF_ATTACHED))
		return false;
	using control_type = object::control_type;
	using movement_type = object::movement_type;
	const auto movement = movement_type{wire.movement_source};
	const auto control = control_type{wire.control_source};
	const auto render = render_type{wire.render_type};
	if (movement != movement_type::None && movement != movement_type::physics && movement != movement_type::spinning)
		return false;
	if (movement == movement_type::physics && (INTEL_SHORT(wire.mtype.phys_info.flags) & PF_USES_THRUST) &&
		(INTEL_INT(wire.mtype.phys_info.mass) <= 0 || INTEL_INT(wire.mtype.phys_info.drag) <= 0))
		return false;

	switch (object_type{wire.type})
	{
		case object_type::OBJ_PLAYER:
		case object_type::OBJ_GHOST:
			if (!udp_packet::valid_player(wire.id, limits.player_positions) ||
				(control != control_type::remote && control != control_type::flying && control != control_type::None) ||
				(render != render_type::RT_NONE && render != render_type::RT_POLYOBJ))
				return false;
			wire.flags &= ~OF_SHOULD_BE_DEAD;
			// Players and ghosts retain their polygon data when invisible.
			return valid_polygon(wire.rtype.pobj_info, limits.models);

		case object_type::OBJ_ROBOT:
			if (wire.id >= limits.robots || !valid_polygon(wire.rtype.pobj_info, limits.models))
				return false;
			if ((wire.contains_type == object_type::OBJ_ROBOT && static_cast<uint8_t>(wire.contains_id) >= limits.robots) ||
				(wire.contains_type == object_type::OBJ_POWERUP && static_cast<uint8_t>(wire.contains_id) >= limits.powerups))
				wire.contains_count = 0;
			if (control == control_type::morph && render == render_type::RT_MORPH)
			{
				// Morph animation and AI data for the transition live on the host.
				wire.control_source = underlying_value(control_type::ai);
				wire.render_type = underlying_value(render_type::RT_POLYOBJ);
				wire.ctype.ai_info = {};
				wire.ctype.ai_info.behavior = underlying_value(ai_behavior::AIB_NORMAL);
				wire.ctype.ai_info.flags[3] = 1; // Path direction.
				wire.ctype.ai_info.flags[8] = -1; // No remote owner.
				wire.ctype.ai_info.hide_segment = INTEL_SHORT(uint16_t{segment_none});
				wire.rtype.pobj_info.subobj_flags = 0;
				return true;
			}
			return control == control_type::ai && render == render_type::RT_POLYOBJ;

		case object_type::OBJ_POWERUP:
			return wire.id < limits.powerups && control == control_type::powerup &&
				render == render_type::RT_POWERUP && valid_clip(wire.rtype.vclip_info, limits.clips);
		case object_type::OBJ_HOSTAGE:
			return control == control_type::powerup && render == render_type::RT_HOSTAGE &&
				valid_clip(wire.rtype.vclip_info, limits.clips);
		case object_type::OBJ_CNTRLCEN:
#if DXX_BUILD_DESCENT == 2
			if (wire.id >= limits.reactors)
				return false;
#endif
			return control == control_type::cntrlcen && render == render_type::RT_POLYOBJ &&
				valid_polygon(wire.rtype.pobj_info, limits.models);
#if DXX_BUILD_DESCENT == 2
		case object_type::OBJ_WEAPON:
			if (wire.id != underlying_value(weapon_id_type::PMINE_ID) || wire.id >= limits.weapons ||
				control != control_type::weapon || movement != movement_type::physics || render != render_type::RT_POLYOBJ ||
				!valid_polygon(wire.rtype.pobj_info, limits.models))
				return false;
			// A level-placed mine has no shooter. The host's object indices are local to it.
			wire.ctype.laser_info.parent_type = INTEL_SHORT(static_cast<int16_t>(object_type::OBJ_NONE));
			wire.ctype.laser_info.parent_num = INTEL_SHORT(static_cast<int16_t>(object_none));
			wire.ctype.laser_info.parent_signature = 0;
			wire.ctype.laser_info.track_goal = INTEL_SHORT(static_cast<int16_t>(object_none));
			wire.ctype.laser_info.last_hitobj = INTEL_SHORT(uint16_t{object_none});
			return true;
#endif
		default:
			return false;
	}
}

}
}
