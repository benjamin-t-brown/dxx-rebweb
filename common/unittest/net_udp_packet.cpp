/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"

#if DXX_USE_UDP
#include "net_udp_packet.h"
#include "net_udp_rejoin.h"
#include "sounds.h"
#include <limits>
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth UDP packet parsing
#include <boost/test/unit_test.hpp>

#if DXX_USE_UDP
using namespace dcx;
using namespace dcx::udp_packet;

BOOST_AUTO_TEST_CASE(mdata_requires_a_nonempty_payload_that_fits_the_retransmit_buffer)
{
	for (const bool reliable : {false, true})
	{
		const auto header = mdata_header_size(reliable);
		std::array<uint8_t, 6 + UPID_MDATA_BUF_SIZE + 1> bytes{};
		const std::span packet{bytes};
		BOOST_TEST(!valid_mdata_size(packet.first(header - 1), reliable));
		BOOST_TEST(!valid_mdata_size(packet.first(header), reliable));
		BOOST_TEST(valid_mdata_size(packet.first(header + 1), reliable));
		BOOST_TEST(valid_mdata_size(packet.first(header + UPID_MDATA_BUF_SIZE), reliable));
		BOOST_TEST(!valid_mdata_size(packet.first(header + UPID_MDATA_BUF_SIZE + 1), reliable));
	}
}

BOOST_AUTO_TEST_CASE(ack_requires_a_complete_packet_and_valid_player_slots)
{
	std::array<uint8_t, mdata_ack_size + 1> bytes{{0, 1, 0, 42, 0, 0, 0, 0}};
	const auto packet = std::span{bytes}.first(mdata_ack_size);
	BOOST_TEST(!read_mdata_ack(packet.first(mdata_ack_size - 1), 0));
	BOOST_TEST(!read_mdata_ack(bytes, 0));
	const auto valid = read_mdata_ack(packet, 0);
	BOOST_REQUIRE(valid.has_value());
	BOOST_TEST(valid->sequence == 42u);
	BOOST_TEST(!read_mdata_ack(packet, 2));
	bytes[1] = MAX_PLAYERS;
	BOOST_TEST(!read_mdata_ack(packet, 0));
	bytes[1] = 0;
	bytes[2] = MAX_PLAYERS;
	BOOST_TEST(!read_mdata_ack(packet, 1));
	bytes[2] = 1;
	BOOST_TEST(read_mdata_ack(packet, 1).has_value());
	bytes[3] = 0;
	BOOST_TEST(!read_mdata_ack(packet, 1));
}

BOOST_AUTO_TEST_CASE(endlevel_requires_exact_wire_sizes_and_an_active_client_slot)
{
	std::array<uint8_t, endlevel_host_size + 1> bytes{};
	const std::span packet{bytes};
	BOOST_TEST(valid_endlevel(packet.first(endlevel_host_size), true, 2));
	BOOST_TEST(!valid_endlevel(packet.first(endlevel_host_size - 1), true, 2));
	BOOST_TEST(!valid_endlevel(packet, true, 2));

	bytes[1] = 1;
	BOOST_TEST(valid_endlevel(packet.first(endlevel_client_size), false, 2));
	BOOST_TEST(!valid_endlevel(packet.first(endlevel_client_size - 1), false, 2));
	BOOST_TEST(!valid_endlevel(packet.first(endlevel_client_size + 1), false, 2));
	BOOST_TEST(!valid_endlevel(packet.first(endlevel_client_size), false, 1));
	bytes[1] = UINT8_MAX;
	BOOST_TEST(!valid_endlevel(packet.first(endlevel_client_size), false, MAX_PLAYERS));
}

BOOST_AUTO_TEST_CASE(game_info_fields_reject_truncation_and_out_of_range_values)
{
	constexpr std::array<uint8_t, 8> bytes{{0x78, 0x56, 0x34, 0x12, 'a', 0, 'b', 'c'}};
	for (std::size_t size = 0; size <= bytes.size(); ++size)
	{
		reader input(std::span{bytes}.first(size));
		const auto number = input.le32();
		ntstring<2> short_text, full_text;
		input.text(short_text);
		input.text(full_text);
		BOOST_TEST(input.done() == (size == bytes.size()));
		if (input.done())
		{
			BOOST_TEST(number == 0x12345678u);
			BOOST_TEST(std::string_view(short_text.data()) == "a");
			BOOST_TEST(std::string_view(full_text.data()) == "bc");
		}
	}
	BOOST_TEST(valid_player_counts(3, 4, 4, false));
	BOOST_TEST(valid_player_counts(5, 5, 4, true));
	BOOST_TEST(!valid_player_counts(5, 5, 4, false));
	BOOST_TEST(!valid_player_counts(0, 0, 0, true));
	BOOST_TEST(!valid_player_counts(2, 1, 4, false));
	BOOST_TEST(!valid_player_counts(1, 1, MAX_PLAYERS + 1, true));
	BOOST_TEST(!valid_player_counts(1, MAX_PLAYERS + 1, MAX_PLAYERS, true));
	BOOST_TEST(!valid_player(4, 4));
	BOOST_TEST(valid_level(1));
	BOOST_TEST(valid_level(-1));
	BOOST_TEST(!valid_level(0));
	BOOST_TEST(!valid_level(std::numeric_limits<int>::min()));
	BOOST_TEST(!valid_level(std::numeric_limits<int>::max()));
}

BOOST_AUTO_TEST_CASE(object_entries_reject_truncation_and_out_of_range_indices)
{
	constexpr std::size_t payload_size = 4;
	std::array<uint8_t, object_header_size + payload_size> bytes{};
	const std::span packet{bytes};
	bytes[4] = UINT8_MAX; // An unowned object is a valid regular record.
	for (std::size_t size = 0; size < packet.size(); ++size)
	{
		reader truncated(packet.first(size));
		BOOST_TEST(!read_object_entry(truncated, MAX_PLAYERS, payload_size));
	}
	reader valid(packet);
	BOOST_TEST(read_object_entry(valid, MAX_PLAYERS, payload_size).has_value());
	BOOST_TEST(valid.done());

	PUT_INTEL_INT(bytes.data(), 0x10000u); // The low 16 bits alone are in range.
	reader bad_number(packet);
	BOOST_TEST(!read_object_entry(bad_number, MAX_PLAYERS, payload_size));
	PUT_INTEL_INT(bytes.data(), 1);
	PUT_INTEL_INT(bytes.data() + 5, uint32_t{MAX_OBJECTS});
	reader bad_remote_number(packet);
	BOOST_TEST(!read_object_entry(bad_remote_number, MAX_PLAYERS, payload_size));
	PUT_INTEL_INT(bytes.data() + 5, 1);
	bytes[4] = MAX_PLAYERS;
	reader bad_owner(packet);
	BOOST_TEST(!read_object_entry(bad_owner, MAX_PLAYERS, payload_size));

	PUT_INTEL_INT(bytes.data(), object_reset_marker);
	bytes[4] = 1;
	reader reset(packet.first(object_header_size));
	BOOST_TEST(read_object_entry(reset, MAX_PLAYERS, payload_size).has_value());
	BOOST_TEST(reset.done());
	bytes[4] = UINT8_MAX;
	reader bad_reset(packet.first(object_header_size));
	BOOST_TEST(!read_object_entry(bad_reset, MAX_PLAYERS, payload_size));
}

BOOST_AUTO_TEST_CASE(browser_formats_the_inclusive_mission_level_limits)
{
	const auto regular = format_browser_level(MAX_LEVELS_PER_MISSION);
	const auto secret = format_browser_level(-MAX_SECRET_LEVELS_PER_MISSION);
	BOOST_TEST(std::string_view(regular.data()) == "127");
	BOOST_TEST(std::string_view(secret.data()) == "S127");
	BOOST_TEST(format_browser_level(std::numeric_limits<int>::min()).front() == '\0');
}

BOOST_AUTO_TEST_CASE(game_info_roster_counts_require_a_connected_host_for_joining)
{
	per_player_array<bool> slots{};
	BOOST_TEST(!valid_roster(slots, 1, 0, true));
	BOOST_TEST(!valid_roster(slots, 0, 0, true));
	BOOST_TEST(valid_roster(slots, 0, 0, false));
	slots[1] = true;
	BOOST_TEST(!valid_roster(slots, 2, 1, true));
	slots[0] = true;
	BOOST_TEST(!valid_roster(slots, 1, 1, true));
	BOOST_TEST(!valid_roster(slots, 2, 1, true));
	BOOST_TEST(valid_roster(slots, 2, 2, true));
	slots[1] = false;
	BOOST_TEST(valid_roster(slots, 2, 1, true));
}

BOOST_AUTO_TEST_CASE(multiplayer_sound_index_stops_at_the_game_specific_limit)
{
	BOOST_TEST(underlying_value(build_sound_effect_from_untrusted(MAX_SOUNDS - 1)) == MAX_SOUNDS - 1);
	BOOST_TEST((build_sound_effect_from_untrusted(MAX_SOUNDS) == sound_effect::None));
	BOOST_TEST((build_sound_effect_from_untrusted(UINT8_MAX) == sound_effect::None));
}

BOOST_AUTO_TEST_CASE(rejoin_decoder_checks_loaded_model_and_submodel_bounds)
{
	std::array<polymodel, 2> models{};
	models[0].model_data = std::make_unique<uint8_t[]>(1);
	models[0].n_models = 2;
	const udp_rejoin::level_limits limits{
		1, MAX_PLAYERS, 1, 1, models, {},
#if DXX_BUILD_DESCENT == 2
		1, 0,
#endif
	};
	std::array<uint8_t, object_header_size + sizeof(object_rw)> bytes{};
	bytes[4] = UINT8_MAX;
	object_rw wire{};
	wire.type = object_type::OBJ_PLAYER;
	wire.control_source = underlying_value(object::control_type::remote);
	wire.render_type = underlying_value(render_type::RT_POLYOBJ);
	object_rw decoded;
	const auto decode = [&] {
		std::memcpy(bytes.data() + object_header_size, &wire, sizeof(wire));
		reader input(bytes);
		const auto record = read_object_entry(input, MAX_PLAYERS, sizeof(wire));
		return record && input.done() && udp_rejoin::decode_object(record->payload, limits, decoded);
	};
	BOOST_TEST(!udp_rejoin::decode_object(std::span{bytes}.first(sizeof(wire) - 1), limits, decoded));
	BOOST_TEST(decode());
	wire.rtype.pobj_info.subobj_flags = INTEL_INT(3);
	BOOST_TEST(decode());
	wire.rtype.pobj_info.subobj_flags = INTEL_INT(4);
	BOOST_TEST(!decode());
	wire.rtype.pobj_info.subobj_flags = INTEL_INT(1 << 16);
	BOOST_TEST(!decode());
	wire.rtype.pobj_info.subobj_flags = 0;
	wire.rtype.pobj_info.model_num = INTEL_INT(1); // In range, but unloaded.
	BOOST_TEST(!decode());
	wire.rtype.pobj_info.model_num = INTEL_INT(2);
	BOOST_TEST(!decode());
	wire.type = object_type::OBJ_GHOST;
	wire.render_type = underlying_value(render_type::RT_NONE);
	BOOST_TEST(!decode()); // Invisible ghosts still carry polygon data.
	wire.rtype.pobj_info.model_num = 0;
	BOOST_TEST(decode());
	wire.control_source = underlying_value(object::control_type::explosion);
	wire.ctype.expl_info.delete_objnum = INTEL_SHORT(int16_t{MAX_OBJECTS});
	BOOST_TEST(!decode());
	wire.control_source = UINT8_MAX;
	BOOST_TEST(!decode());
}

BOOST_AUTO_TEST_CASE(rejoin_decoder_checks_render_variants_and_reconstructs_host_local_state)
{
	std::array<polymodel, 1> models{};
	models[0].model_data = std::make_unique<uint8_t[]>(1);
	models[0].n_models = 1;
	std::array<vclip, 1> clips{};
	clips[0].num_frames = 2;
	clips[0].frame_time = F1_0;
	const udp_rejoin::level_limits limits{
		1, MAX_PLAYERS, 1, 1, models, clips,
#if DXX_BUILD_DESCENT == 2
		1, underlying_value(weapon_id_type::PMINE_ID) + 1u,
#endif
	};
	object_rw wire{}, decoded;
	const auto decode = [&] {
		return udp_rejoin::decode_object({reinterpret_cast<const uint8_t *>(&wire), sizeof(wire)}, limits, decoded);
	};
	wire.type = object_type::OBJ_POWERUP;
	wire.control_source = underlying_value(object::control_type::powerup);
	wire.render_type = underlying_value(render_type::RT_POWERUP);
	wire.rtype.vclip_info.framenum = 1;
	BOOST_TEST(decode());
	wire.rtype.vclip_info.frametime = INTEL_INT(3 * F1_0);
	BOOST_TEST(decode());
	BOOST_TEST(INTEL_INT(decoded.rtype.vclip_info.frametime) == F1_0);
	wire.rtype.vclip_info.frametime = 0;
	wire.rtype.vclip_info.framenum = 2;
	BOOST_TEST(!decode());
	wire.rtype.vclip_info.framenum = 0;
	wire.rtype.vclip_info.vclip_num = INTEL_INT(1);
	BOOST_TEST(!decode());
	wire.render_type = underlying_value(render_type::RT_POLYOBJ);
	BOOST_TEST(!decode());

	wire = {};
	wire.type = object_type::OBJ_ROBOT;
	wire.control_source = underlying_value(object::control_type::morph);
	wire.render_type = underlying_value(render_type::RT_MORPH);
	BOOST_TEST(decode());
	BOOST_TEST(decoded.control_source == underlying_value(object::control_type::ai));
	BOOST_TEST(decoded.render_type == underlying_value(render_type::RT_POLYOBJ));
	wire.flags = OF_ATTACHED;
	BOOST_TEST(!decode());
#if DXX_BUILD_DESCENT == 2
	wire = {};
	wire.type = object_type::OBJ_WEAPON;
	wire.id = underlying_value(weapon_id_type::PMINE_ID);
	wire.control_source = underlying_value(object::control_type::weapon);
	wire.movement_source = underlying_value(object::movement_type::physics);
	wire.render_type = underlying_value(render_type::RT_POLYOBJ);
	wire.ctype.laser_info.parent_num = INTEL_SHORT(int16_t{MAX_OBJECTS});
	wire.ctype.laser_info.track_goal = INTEL_SHORT(int16_t{MAX_OBJECTS});
	BOOST_TEST(decode());
	BOOST_TEST(INTEL_SHORT(decoded.ctype.laser_info.parent_num) == static_cast<int16_t>(object_none));
	BOOST_TEST(INTEL_SHORT(decoded.ctype.laser_info.track_goal) == static_cast<int16_t>(object_none));
#endif
}

BOOST_AUTO_TEST_CASE(network_text_is_terminated_and_display_controls_are_stripped)
{
	constexpr std::array<uint8_t, CALLSIGN_LEN> raw{{'B', CC_COLOR, '0', 'O', '\n', CC_UNDERLINE, 'B', 0x7f}};
	const auto clean = read_callsign(raw, true);
	BOOST_TEST(std::string_view(clean.a.data()) == "bob");
	std::array<uint8_t, MAX_MESSAGE_LEN> full_message;
	full_message.fill('x');
	std::array<char, MAX_MESSAGE_LEN + 1> text;
	copy_multiplayer_display_text(full_message, text);
	BOOST_TEST(std::string_view(text.data()).size() == MAX_MESSAGE_LEN);
	BOOST_TEST(text.back() == '\0');
	full_message.back() = CC_COLOR;
	copy_multiplayer_display_text(full_message, text);
	BOOST_TEST(std::string_view(text.data()).size() == MAX_MESSAGE_LEN - 1);
}

BOOST_AUTO_TEST_CASE(socket_endpoint_comparison_uses_address_family_ip_and_port)
{
	_sockaddr a{}, b{};
	a.sin.sin_family = b.sin.sin_family = AF_INET;
	a.sin.sin_addr.s_addr = b.sin.sin_addr.s_addr = 0x01020304u;
	a.sin.sin_port = b.sin.sin_port = 42424;
	b.sin.sin_zero[0] = 0x5a;
	BOOST_TEST((a == b));
	++b.sin.sin_port;
	BOOST_TEST((a != b));
	b.sin.sin_port = a.sin.sin_port;
	++b.sin.sin_addr.s_addr;
	BOOST_TEST((a != b));
	BOOST_TEST((a != _sockaddr{}));
#if DXX_USE_IPv6
	_sockaddr c{}, d{};
	c.sin6.sin6_family = d.sin6.sin6_family = AF_INET6;
	c.sin6.sin6_port = d.sin6.sin6_port = a.sin.sin_port;
	c.sin6.sin6_addr.s6_addr[15] = d.sin6.sin6_addr.s6_addr[15] = 1;
	d.sin6.sin6_flowinfo = 1;
	BOOST_TEST((c == d));
	BOOST_TEST((c != a));
	++d.sin6.sin6_addr.s6_addr[15];
	BOOST_TEST((c != d));
	d.sin6.sin6_addr.s6_addr[15] = 1;
	++d.sin6.sin6_port;
	BOOST_TEST((c != d));
#endif
}

#if DXX_USE_TRACKER
BOOST_AUTO_TEST_CASE(tracker_fields_are_bounded_and_allow_binary_game_ids)
{
	constexpr char wire[] = "\x18" "a=127.0.0.1/42424,c=\0\x01,z=\x05";
	const auto bytes = std::span{reinterpret_cast<const uint8_t *>(wire), sizeof(wire) - 1};
	for (std::size_t size = 0; size < bytes.size(); ++size)
		BOOST_TEST(!read_tracker_game(bytes.first(size)));
	const auto game = read_tracker_game(bytes);
	BOOST_REQUIRE(game.has_value());
	BOOST_TEST(game->address == "127.0.0.1");
	BOOST_TEST(game->port == 42424u);
	BOOST_TEST(static_cast<uint16_t>(game->id) == 256u);
	BOOST_TEST(game->game_info.size() == 1u);

	constexpr char bad_port[] = "\x18" "a=127.0.0.1/65536,c=\x01\x01,z=\x05";
	BOOST_TEST(!read_tracker_game({reinterpret_cast<const uint8_t *>(bad_port), sizeof(bad_port) - 1}));
}
#endif
#else
BOOST_AUTO_TEST_CASE(udp_disabled)
{
	BOOST_TEST_MESSAGE("UDP support is disabled");
}
#endif
