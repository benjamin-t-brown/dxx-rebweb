/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Side-effect-free decoders for the inner multiplayer command stream.
 *
 * Received commands are framed by read_multiplayer_command(), which knows the
 * wire length of each command but nothing about its fields.  The decoders here
 * are the single implementation of the field layout: the runtime dispatch in
 * multi_process_bigdata() uses them to reject malformed commands before a
 * handler sees them, and the deterministic network corpus in
 * common/unittest/net_fuzz.cpp feeds every mutated command through the same
 * functions.  Keeping the layout in one place means the fuzz corpus cannot
 * silently stop testing a decoder that production no longer exercises.
 *
 * Every read is bounded by the command's wire length.  The decoders never
 * touch game state, allocate, or call into the game.
 */

#pragma once

#include "multi_authorize.h"
#include "net_udp_packet.h"
#include <algorithm>
#include <array>
#include <cstdint>
#include <span>

namespace dsx::multi_decode {

using ::dcx::udp_packet::reader;

struct position_fields
{
	std::array<int16_t, 4> orient{};
	std::array<int32_t, 3> pos{};
	uint16_t segment{};
	std::array<int32_t, 3> vel{};
	std::array<int32_t, 3> rotvel{};
	uint32_t sequence{};
	uint8_t update{};
};

struct decoded_command
{
	/* True only when every wire byte was consumed and no decoded field was
	 * impossible.  Runtime dispatch drops a command for which this is false.
	 */
	bool well_formed{};
	/* True when the decoder consumed exactly the command's wire length.
	 * This is an invariant of the layout; the corpus asserts it for every
	 * mutated command so a stale decoder is caught immediately.
	 */
	bool covered{};
	multiplayer_command_t type{};

	position_fields position{};
	std::array<char, command_length<multiplayer_command_t::MULTI_MESSAGE>> message{};
};

namespace detail {

inline std::array<int32_t, 3> read_vector(reader &input)
{
	return std::array<int32_t, 3>{{input.le32<int32_t>(), input.le32<int32_t>(), input.le32<int32_t>()}};
}

}

inline decoded_command decode_command(const multiplayer_command_view &view)
{
	decoded_command out;
	out.type = view.type;
	reader input{view.bytes};
	/* Every command starts with its opcode, already consumed for framing. */
	input.u8();
	bool valid = true;

	using enum multiplayer_command_t;
	switch (view.type)
	{
		case MULTI_POSITION:
			for (auto &i : out.position.orient)
				i = input.le16<int16_t>();
			out.position.pos = detail::read_vector(input);
			out.position.segment = input.le16();
			out.position.vel = detail::read_vector(input);
			out.position.rotvel = detail::read_vector(input);
			out.position.sequence = input.le32();
			out.position.update = input.u8();
			valid = out.position.update <= static_cast<uint8_t>(ship_position_update::reappear);
			break;
		case MULTI_REAPPEAR:
			/* Sender slot, then the object number. */
			(void)input.u8();
			(void)input.le16();
			break;
		case MULTI_FIRE:
			/* Sender, weapon, laser level, flags, orientation. */
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)detail::read_vector(input);
			break;
		case MULTI_FIRE_TRACK:
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)detail::read_vector(input);
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_FIRE_BOMB:
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)detail::read_vector(input);
			(void)input.le16();
			break;
		case MULTI_REMOVE_OBJECT:
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_MESSAGE:
		{
			(void)input.u8();
			const auto text = input.take(command_length<MULTI_MESSAGE> - 2);
			std::copy(text.begin(), text.end(), out.message.begin());
			break;
		}
		case MULTI_QUIT:
			(void)input.u8();
			break;
		case MULTI_PLAY_SOUND:
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.le32<int32_t>();
			break;
		case MULTI_CONTROLCEN:
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_ROBOT_CLAIM:
			(void)input.u8();
			(void)input.u8();
			(void)input.le16();
			break;
		case MULTI_CLOAK:
			(void)input.u8();
			break;
		case MULTI_ENDLEVEL_START:
			(void)input.u8();
#if DXX_BUILD_DESCENT == 1
			(void)input.u8();
#endif
			break;
		case MULTI_CREATE_EXPLOSION:
			(void)input.u8();
			break;
		case MULTI_CONTROLCEN_FIRE:
			(void)detail::read_vector(input);
			(void)input.u8();
			(void)input.le16();
			break;
		case MULTI_CREATE_POWERUP:
			(void)input.u8();
			(void)input.u8();
			(void)input.le16();
			(void)input.le16();
			(void)detail::read_vector(input);
			break;
		case MULTI_DECLOAK:
			(void)input.u8();
			break;
		case MULTI_ROBOT_POSITION:
			(void)input.u8();
			(void)input.le16<int16_t>();
			(void)input.u8();
			for (unsigned i = 0; i < 4; ++i)
				(void)input.le16<int16_t>();
			(void)detail::read_vector(input);
			(void)input.le16();
			(void)detail::read_vector(input);
			(void)detail::read_vector(input);
			break;
		case MULTI_PLAYER_DERES:
		{
			(void)input.u8();
			(void)input.u8();
#if DXX_BUILD_DESCENT == 1
			(void)input.u8();
#elif DXX_BUILD_DESCENT == 2
			(void)input.le16();
#endif
			const auto laser = input.u8();
			(void)input.u8();
			for (unsigned i = 0; i < MAX_SECONDARY_WEAPONS; ++i)
				(void)input.u8();
			(void)input.le16();
			(void)input.le32();
			constexpr std::size_t created_offset = 3 + DXX_BUILD_DESCENT + 2 + MAX_SECONDARY_WEAPONS + 2 + 4;
			const auto created = input.u8();
			for (unsigned i = 0; i < MAX_NET_CREATE_OBJECTS; ++i)
				(void)input.le16<int16_t>();
			/* Some builds reserve padding after the mapped object list. */
			const auto padding = view.bytes.size() - (created_offset + 1 + 2 * MAX_NET_CREATE_OBJECTS);
			(void)input.take(padding);
			valid = created <= MAX_NET_CREATE_OBJECTS && laser <= underlying_value(DXX_MAXIMUM_LASER_LEVEL);
			break;
		}
		case MULTI_DOOR_OPEN:
			(void)input.le16();
			(void)input.u8();
#if DXX_BUILD_DESCENT == 2
			(void)input.u8();
#endif
			break;
		case MULTI_ROBOT_EXPLODE:
			(void)input.le16<int16_t>();
			(void)input.le16<int16_t>();
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_ROBOT_RELEASE:
			(void)input.u8();
			(void)input.le16<int16_t>();
			(void)input.u8();
			break;
		case MULTI_ROBOT_FIRE:
			(void)input.u8();
			(void)input.le16<int16_t>();
			(void)input.u8();
			(void)input.u8();
			(void)detail::read_vector(input);
			break;
		case MULTI_SCORE:
			(void)input.u8();
			(void)input.le32<int32_t>();
			break;
		case MULTI_CREATE_ROBOT:
			(void)input.u8();
			(void)input.u8();
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_TRIGGER:
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_BOSS_TELEPORT:
			(void)input.le16();
			(void)input.le16();
			break;
		case MULTI_BOSS_CLOAK:
		case MULTI_BOSS_START_GATE:
		case MULTI_BOSS_STOP_GATE:
			(void)input.le16();
			break;
		case MULTI_BOSS_CREATE_ROBOT:
			(void)input.le16();
			(void)input.le16();
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_CREATE_ROBOT_POWERUPS:
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			(void)input.le16();
			(void)detail::read_vector(input);
			for (unsigned i = 0; i < 4; ++i)
				(void)input.le16<int16_t>();
			break;
		case MULTI_HOSTAGE_DOOR:
			(void)input.le16();
			(void)input.le32<int32_t>();
			break;
		case MULTI_SAVE_GAME:
			(void)input.u8();
			(void)input.le32();
			(void)input.take(20);
			break;
		case MULTI_RESTORE_GAME:
			(void)input.u8();
			(void)input.le32();
			break;
		case MULTI_HEARTBEAT:
			(void)input.le32<int32_t>();
			break;
		case MULTI_KILLGOALS:
			for (unsigned i = 0; i < MAX_PLAYERS; ++i)
				(void)input.u8();
			break;
		case MULTI_DO_BOUNTY:
			(void)input.u8();
			break;
		case MULTI_TYPING_STATE:
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_GMODE_UPDATE:
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_KILL_HOST:
			(void)input.u8();
			(void)input.le16();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_KILL_CLIENT:
			(void)input.u8();
			(void)input.le16();
			(void)input.u8();
			break;
		case MULTI_RANK:
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_DROP_WEAPON:
			(void)input.u8();
			(void)input.le16();
			(void)input.le16();
			(void)input.le32();
			break;
		case MULTI_VULWPN_AMMO_ADJ:
			(void)input.le16();
			(void)input.u8();
			(void)input.le16();
			break;
		case MULTI_PLAYER_INV:
			(void)input.u8();
#if DXX_BUILD_DESCENT == 1
			(void)input.u8();
#elif DXX_BUILD_DESCENT == 2
			(void)input.le16();
#endif
			(void)input.u8();
			for (unsigned i = 0; i < MAX_SECONDARY_WEAPONS; ++i)
				(void)input.u8();
			(void)input.le16();
			(void)input.le32();
			break;
#if DXX_BUILD_DESCENT == 2
		case MULTI_MARKER:
			(void)input.u8();
			(void)input.u8();
			(void)detail::read_vector(input);
			(void)input.take(40);
			break;
		case MULTI_GUIDED:
			(void)input.u8();
			(void)input.u8();
			/* shortpos: bytemat[9], xo, yo, zo, segment, velx, vely, velz. */
			(void)input.take(9 + 3 * 2 + 2 + 3 * 2);
			break;
		case MULTI_STOLEN_ITEMS:
			for (std::size_t i = 1; i < view.bytes.size(); ++i)
				(void)input.u8();
			break;
		case MULTI_WALL_STATUS:
			(void)input.le16();
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_SEISMIC:
			(void)input.le32<int32_t>();
			break;
		case MULTI_LIGHT:
			(void)input.le16();
			(void)input.u8();
			for (unsigned i = 0; i < underlying_value(MAX_SIDES_PER_SEGMENT.value); ++i)
				(void)input.le16();
			break;
		case MULTI_START_TRIGGER:
			(void)input.u8();
			break;
		case MULTI_FLAGS:
			(void)input.u8();
			(void)input.le32();
			break;
		case MULTI_DROP_BLOB:
			(void)input.u8();
			break;
		case MULTI_SOUND_FUNCTION:
			(void)input.u8();
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_CAPTURE_BONUS:
			(void)input.u8();
			break;
		case MULTI_GOT_FLAG:
			(void)input.u8();
			break;
		case MULTI_DROP_FLAG:
			(void)input.u8();
			(void)input.le16();
			(void)input.le32();
			break;
		case MULTI_FINISH_GAME:
			(void)input.u8();
			break;
		case MULTI_ORB_BONUS:
			(void)input.u8();
			(void)input.u8();
			break;
		case MULTI_GOT_ORB:
			(void)input.u8();
			break;
		case MULTI_EFFECT_BLOWUP:
			(void)input.u8();
			(void)input.le16();
			(void)input.u8();
			(void)detail::read_vector(input);
			break;
		case MULTI_UPDATE_BUDDY_STATE:
			(void)input.u8();
			(void)input.u8();
			(void)input.le32<int32_t>();
			break;
#endif
		default:
			/* A command added to for_each_multiplayer_command() without a
			 * decoder must not silently pass through unparsed.  The corpus
			 * seed for that command then fails well_formed.
			 */
			valid = false;
			break;
	}

	out.covered = input.done();
	out.well_formed = out.covered && valid;
	return out;
}

}
