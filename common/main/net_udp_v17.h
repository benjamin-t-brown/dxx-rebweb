/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Wire format of the protocol version 17 additions to the UDP protocol:
 * the sequenced pdata_v2 position packet, the full mission slug and SHA-256
 * hash carried by game_info/sync, and the change_mission, vote_state,
 * vote_cast, and server_notice packets.
 *
 * Everything here is independent of game state, so that the formats can be
 * tested without a running game.  All multi-byte integers are little-endian.
 * Every reader rejects truncated input, trailing bytes, and out-of-range
 * values.
 */

#pragma once

#include "net_udp_packet.h"
#include "object.h"
#include "fwd-player.h"
#include "spectate.h"
#include <array>
#include <cstdint>
#include <cstring>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace dcx {

enum class upid : uint8_t
{
	/* upid codes are part of the network ABI, and must be compatible with the
	 * game running on the peer system.
	 */
	version_deny = 1,	// Netgame join or info has been denied due to version difference.
	game_info_req,	// Requesting all info about a netgame.
	game_info,	// Packet containing all info about a netgame.
	game_info_lite_req,	// Requesting lite info about a netgame. Used for discovering games.
	game_info_lite,	// Packet containing lite netgame info.
	dump,	// Packet containing why player cannot join this game.
	addplayer,	// Packet from Host containing info about a new player.
	request,	// Packet containing request to join the game
	quit_joining,	// Packet from a player who suddenly quits joining.
	sync,	// Packet from host containing full netgame info to sync players up.
	object_data,	// Packet from host containing object buffer.
	ping,	// Packet from host containing his GameTime and the Ping list. Client returns this time to host as UPID_PONG and adapts the ping list.
	pong,	// Packet answer from client to UPID_PING. Contains the time the initial ping packet was sent.
	endlevel_h,	// Packet from Host to all Clients containing connect-states and kills information about everyone in the game.
	endlevel_c,	// Packet from Client to Host containing connect-state and kills information from this Client.
	pdata,	// Packet from player containing his movement data (pdata_v2).
	mdata_pnorm,	// Packet containing multi buffer from a player. Priority 0,1 - no ACK needed.
	mdata_pneedack,	// Packet containing multi buffer from a player. Priority 2 - ACK needed. Also contains pkt_num
	mdata_ack,	// ACK packet for UPID_MDATA_P1.
#if DXX_USE_TRACKER
	/* Tracker upid codes are special.  They must be compatible with the
	 * tracker, which is a separate program maintained in a different
	 * repository[1], with its own private copy of these numbers[2].  Changing
	 * the value of tracker codes will break communications with the tracker
	 * program.
	 *
	 * [1]: https://github.com/Mako88/dxx-tracker/
	 * [2]: https://github.com/Mako88/dxx-tracker/blob/master/RebirthTracker/RebirthTracker/PacketHandlers/ - see `[Opcode(NN)]` in the *.cs files
	 */
	tracker_gameinfo = 24,	// Packet containing info about a game
	tracker_ack = 25,	// An ACK packet from the tracker
	tracker_holepunch = 26,	// Hole punching process. Sent from client to tracker to request hole punching from game host and received by host from tracker to initiate hole punching to requesting client
#endif
	/* Protocol version 17 codes.  These are numbered above the tracker range
	 * so that they cannot collide with it.
	 */
	change_mission = 27,	// Packet from host announcing the mission and level that will be played next.
	vote_state,	// Packet from host describing the current map vote.
	vote_cast,	// Packet from client choosing an option in the current map vote.
	server_notice,	// Packet from host containing a message for display.
	spectate_request = 31,	// Packet from a client asking to watch without playing.
	spectate_state,	// Packet from host reporting the spectator slot and capacity.
	spectate_keepalive,	// Packet from a spectator proving it is still connected.
	start_hold,		// Host response to a join request while the roster assembles.
	match_over,		// Host announcement that the match is frozen and ending; clients show the result.
};

inline std::optional<upid> build_upid_from_untrusted(const uint8_t cmd)
{
	switch (cmd)
	{
		case static_cast<uint8_t>(upid::version_deny):
		case static_cast<uint8_t>(upid::game_info_req):
		case static_cast<uint8_t>(upid::game_info):
		case static_cast<uint8_t>(upid::game_info_lite_req):
		case static_cast<uint8_t>(upid::game_info_lite):
		case static_cast<uint8_t>(upid::dump):
		case static_cast<uint8_t>(upid::addplayer):
		case static_cast<uint8_t>(upid::request):
		case static_cast<uint8_t>(upid::quit_joining):
		case static_cast<uint8_t>(upid::sync):
		case static_cast<uint8_t>(upid::object_data):
		case static_cast<uint8_t>(upid::ping):
		case static_cast<uint8_t>(upid::pong):
		case static_cast<uint8_t>(upid::endlevel_h):
		case static_cast<uint8_t>(upid::endlevel_c):
		case static_cast<uint8_t>(upid::pdata):
		case static_cast<uint8_t>(upid::mdata_pnorm):
		case static_cast<uint8_t>(upid::mdata_pneedack):
		case static_cast<uint8_t>(upid::mdata_ack):
		case static_cast<uint8_t>(upid::change_mission):
		case static_cast<uint8_t>(upid::vote_state):
		case static_cast<uint8_t>(upid::vote_cast):
		case static_cast<uint8_t>(upid::server_notice):
		case static_cast<uint8_t>(upid::spectate_request):
		case static_cast<uint8_t>(upid::spectate_state):
		case static_cast<uint8_t>(upid::spectate_keepalive):
		case static_cast<uint8_t>(upid::start_hold):
		case static_cast<uint8_t>(upid::match_over):
#if DXX_USE_TRACKER
		case static_cast<uint8_t>(upid::tracker_gameinfo):
		case static_cast<uint8_t>(upid::tracker_ack):
		case static_cast<uint8_t>(upid::tracker_holepunch):
#endif
			return static_cast<upid>(cmd);
		default:
			return std::nullopt;
	}
}


}

namespace dcx::udp_packet {

constexpr std::size_t mission_slug_max_length = MISSION_SLUG_MAX_LENGTH;
constexpr std::size_t mission_hash_size = MISSION_HASH_SIZE;
using mission_hash = std::array<uint8_t, mission_hash_size>;

/* A peer built for a different protocol version cannot understand any other
 * packet, so a request from such a peer is answered with version_deny.
 */
[[nodiscard]] constexpr bool protocol_version_accepted(const uint16_t sender_proto_version)
{
	return sender_proto_version == MULTI_PROTO_VERSION;
}

// Callsign readers and writers leave room for the terminator.
[[nodiscard]] constexpr bool valid_multiplayer_callsign(const callsign_t &callsign)
{
	return callsign[0u] != '\0' && callsign[1u] != '\0';
}

// Join requests carry a level number and addplayer packets carry a slot.
constexpr std::size_t sequence_packet_size = 1 + callsign_t::array_length + 2;

struct sequence_packet_fields
{
	callsign_t callsign;
	uint8_t level_or_slot;
	uint8_t rank;
};

[[nodiscard]] inline std::array<uint8_t, sequence_packet_size> write_sequence_packet(const upid opcode,
	const callsign_t &callsign, const uint8_t level_or_slot, const uint8_t rank)
{
	std::array<uint8_t, sequence_packet_size> wire;
	wire.front() = static_cast<uint8_t>(opcode);
	std::ranges::copy(callsign.a, wire.begin() + 1);
	wire[sequence_packet_size - 2] = level_or_slot;
	wire.back() = rank;
	return wire;
}

// The caller has already dispatched the opcode and checked the packet size.
[[nodiscard]] inline sequence_packet_fields read_sequence_packet(const std::span<const uint8_t, sequence_packet_size> wire)
{
	return {
		read_callsign(wire.subspan<1, callsign_t::array_length>(), true),
		wire[sequence_packet_size - 2],
		wire.back(),
	};
}

/*
 * A mission slug names a mission on the host's filesystem and in URLs.  Only
 * characters that are safe in both places are accepted.
 */
[[nodiscard]] constexpr bool valid_mission_slug(const std::string_view slug)
{
	if (slug.empty() || slug.size() > mission_slug_max_length || slug.front() == '.')
		return false;
	for (const char c : slug)
	{
		const bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-';
		if (!ok)
			return false;
	}
	return true;
}

[[nodiscard]] constexpr bool valid_display_text(const std::string_view text, const std::size_t max_length)
{
	if (text.empty() || text.size() > max_length)
		return false;
	for (const char c : text)
		if (c < 0x20 || c > 0x7e)
			return false;
	return true;
}

/*
 * Sequence numbers.  A 16-bit sequence wraps in under a minute at 60 packets
 * per second, so comparisons use serial number arithmetic: a sequence is newer
 * if it is ahead of the previous one by less than half the range.  Duplicates
 * and anything behind the latest accepted sequence are rejected.
 */
[[nodiscard]] constexpr bool sequence16_is_newer(const uint16_t sequence, const uint16_t previous)
{
	const uint16_t distance = static_cast<uint16_t>(sequence - previous);
	return distance != 0 && distance < 0x8000u;
}

/* Extend a received 16-bit sequence to the 32-bit counter used by the sender,
 * given the latest 32-bit value accepted so far.  Returns nothing if the
 * sequence is not newer.
 */
[[nodiscard]] constexpr std::optional<uint32_t> widen_sequence16(const uint32_t latest, const uint16_t sequence)
{
	const uint16_t distance = static_cast<uint16_t>(sequence - static_cast<uint16_t>(latest));
	if (!distance || distance >= 0x8000u)
		return std::nullopt;
	return latest + distance;
}

// Read the 32 bytes of a mission hash.  If the input is too short, the reader is invalidated.
[[nodiscard]] inline mission_hash read_mission_hash(reader &input)
{
	mission_hash hash{};
	const auto bytes = input.take(mission_hash_size);
	if (bytes.size() == mission_hash_size)
		std::copy(bytes.begin(), bytes.end(), hash.begin());
	return hash;
}

class writer
{
	std::span<uint8_t> out;
	std::size_t used{0};
	bool valid{true};

	std::span<uint8_t> reserve(const std::size_t size)
	{
		if (size > out.size() - used)
		{
			valid = false;
			return {};
		}
		const auto bytes = out.subspan(used, size);
		used += size;
		return bytes;
	}

public:
	explicit writer(const std::span<uint8_t> buffer) : out(buffer) {}

	void u8(const uint8_t v)
	{
		if (const auto bytes = reserve(1); !bytes.empty())
			bytes[0] = v;
	}

	void le16(const uint16_t v)
	{
		if (const auto bytes = reserve(2); !bytes.empty())
			PUT_INTEL_SHORT(bytes.data(), v);
	}

	void le32(const uint32_t v)
	{
		if (const auto bytes = reserve(4); !bytes.empty())
			PUT_INTEL_INT(bytes.data(), v);
	}

	void raw(const std::span<const uint8_t> v)
	{
		if (const auto bytes = reserve(v.size()); !bytes.empty())
			std::copy(v.begin(), v.end(), bytes.begin());
	}

	// A one-byte length followed by that many bytes.
	void prefixed(const std::string_view v)
	{
		if (v.size() > UINT8_MAX)
		{
			valid = false;
			return;
		}
		u8(static_cast<uint8_t>(v.size()));
		if (const auto bytes = reserve(v.size()); !bytes.empty())
			std::copy(v.begin(), v.end(), reinterpret_cast<char *>(bytes.data()));
	}

	// Number of bytes written, or nothing if any write did not fit.
	[[nodiscard]] std::optional<std::size_t> finish() const
	{
		if (!valid)
			return std::nullopt;
		return used;
	}
};

// Read a one-byte length followed by that many bytes.
[[nodiscard]] inline std::string_view read_prefixed(reader &input, const std::size_t max_length)
{
	const std::size_t length = input.u8();
	if (length > max_length)
	{
		// Consume more than can remain so that the reader is invalidated.
		input.take(SIZE_MAX);
		return {};
	}
	const auto bytes = input.take(length);
	return {reinterpret_cast<const char *>(bytes.data()), bytes.size()};
}

/* ------------------------------------------------------------------------
 * pdata_v2: a position update from one player.
 *
 *   0      upid::pdata
 *   1      sending player number
 *   2      player_connection_status
 *   3..48  quaternionpos: orientation w,x,y,z (4 x le16), position (3 x le32),
 *          segment (le16), velocity (3 x le32), rotational velocity (3 x le32)
 *   49     seq (le16)
 *   51     sender_ms (le32): sender's clock in milliseconds
 * ------------------------------------------------------------------------ */
constexpr std::size_t pdata_v2_size = 3 + quaternionpos::packed_size::value + sizeof(uint16_t) + sizeof(uint32_t);
static_assert(pdata_v2_size == 55);

struct pdata_v2
{
	uint8_t player;
	player_connection_status status;
	quaternionpos qpp;
	uint16_t seq;
	uint32_t sender_ms;
};

namespace detail {

inline void put_vector(writer &out, const vms_vector &v)
{
	out.le32(static_cast<uint32_t>(v.x));
	out.le32(static_cast<uint32_t>(v.y));
	out.le32(static_cast<uint32_t>(v.z));
}

inline vms_vector get_vector(reader &input)
{
	const auto x = input.le32<int32_t>();
	const auto y = input.le32<int32_t>();
	const auto z = input.le32<int32_t>();
	return vms_vector{x, y, z};
}

}

inline void write_pdata_v2(const std::span<uint8_t, pdata_v2_size> buf, const pdata_v2 &p)
{
	writer out(buf);
	out.u8(underlying_value(upid::pdata));
	out.u8(p.player);
	out.u8(underlying_value(p.status));
	out.le16(static_cast<uint16_t>(p.qpp.orient.w));
	out.le16(static_cast<uint16_t>(p.qpp.orient.x));
	out.le16(static_cast<uint16_t>(p.qpp.orient.y));
	out.le16(static_cast<uint16_t>(p.qpp.orient.z));
	detail::put_vector(out, p.qpp.pos);
	out.le16(static_cast<uint16_t>(p.qpp.segment));
	detail::put_vector(out, p.qpp.vel);
	detail::put_vector(out, p.qpp.rotvel);
	out.le16(p.seq);
	out.le32(p.sender_ms);
}

/* Decode the fixed layout.  The segment number is not checked, because that
 * needs the loaded level; the caller must validate it.
 */
[[nodiscard]] inline std::optional<pdata_v2> read_pdata_v2(const std::span<const uint8_t> bytes)
{
	if (bytes.size() != pdata_v2_size)
		return std::nullopt;
	reader input(bytes);
	if (input.u8() != underlying_value(upid::pdata))
		return std::nullopt;
	pdata_v2 p{};
	p.player = input.u8();
	const auto status = input.u8();
	if (p.player >= MAX_PLAYERS || status > underlying_value(player_connection_status::dedicated_host))
		return std::nullopt;
	p.status = player_connection_status{status};
	p.qpp.orient.w = input.le16<int16_t>();
	p.qpp.orient.x = input.le16<int16_t>();
	p.qpp.orient.y = input.le16<int16_t>();
	p.qpp.orient.z = input.le16<int16_t>();
	p.qpp.pos = detail::get_vector(input);
	p.qpp.segment = static_cast<segnum_t>(input.le16());
	p.qpp.vel = detail::get_vector(input);
	p.qpp.rotvel = detail::get_vector(input);
	p.seq = input.le16();
	p.sender_ms = input.le32();
	if (!input.done())
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * change_mission: the host announces the mission and level that will be
 * played next.  A client that does not have the mission uses the slug and
 * hash to fetch it.
 *
 *   0  upid::change_mission
 *   1  slug length N (1..64), then N bytes of slug
 *   .. levelnum (le32; negative for secret levels)
 *   .. sha256 (32 bytes) of the mission
 *   .. game_mode_flags (le32)
 * ------------------------------------------------------------------------ */
struct change_mission_packet
{
	std::string mission_slug;
	int32_t levelnum;
	mission_hash sha256;
	uint32_t game_mode_flags;
};

constexpr std::size_t change_mission_max_size = 1 + 1 + mission_slug_max_length + 4 + mission_hash_size + 4;

[[nodiscard]] inline std::optional<std::size_t> write_change_mission(const std::span<uint8_t> buf, const change_mission_packet &p)
{
	if (!valid_mission_slug(p.mission_slug) || !valid_level(p.levelnum))
		return std::nullopt;
	writer out(buf);
	out.u8(underlying_value(upid::change_mission));
	out.prefixed(p.mission_slug);
	out.le32(static_cast<uint32_t>(p.levelnum));
	out.raw(p.sha256);
	out.le32(p.game_mode_flags);
	return out.finish();
}

[[nodiscard]] inline std::optional<change_mission_packet> read_change_mission(const std::span<const uint8_t> bytes)
{
	reader input(bytes);
	if (input.u8() != underlying_value(upid::change_mission))
		return std::nullopt;
	change_mission_packet p{};
	p.mission_slug = std::string(read_prefixed(input, mission_slug_max_length));
	p.levelnum = input.le32<int32_t>();
	p.sha256 = read_mission_hash(input);
	p.game_mode_flags = input.le32();
	if (!input.done() || !valid_mission_slug(p.mission_slug) || !valid_level(p.levelnum))
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * vote_state: the host describes the current map vote.
 *
 *   0  upid::vote_state
 *   1  phase
 *   2  seconds_remaining (le16)
 *   4  option count (0..max_vote_options)
 *   5  for each option: slug (length-prefixed), title (length-prefixed),
 *      levelnum (le32), vote_count (le16)
 *   .. my_vote: index of the option the receiver voted for, or
 *      vote_no_selection
 * ------------------------------------------------------------------------ */
enum class vote_phase : uint8_t
{
	idle,
	voting,
	passed,
	failed,
};

constexpr unsigned max_vote_options = 8;
constexpr std::size_t vote_title_max_length = 40;
constexpr uint8_t vote_no_selection = UINT8_MAX;

struct vote_option
{
	std::string slug;
	std::string title;
	int32_t levelnum;
	uint16_t vote_count;
	bool operator==(const vote_option &) const = default;
};

struct vote_state_packet
{
	vote_phase phase;
	uint16_t seconds_remaining;
	std::vector<vote_option> options;
	uint8_t my_vote;
	bool operator==(const vote_state_packet &) const = default;
};

constexpr std::size_t vote_state_max_size = 1 + 1 + 2 + 1 + max_vote_options * (1 + mission_slug_max_length + 1 + vote_title_max_length + 4 + 2) + 1;
static_assert(vote_state_max_size <= UPID_MAX_SIZE);

[[nodiscard]] constexpr bool valid_vote_selection(const uint8_t my_vote, const std::size_t option_count)
{
	return my_vote == vote_no_selection || my_vote < option_count;
}

[[nodiscard]] inline std::optional<std::size_t> write_vote_state(const std::span<uint8_t> buf, const vote_state_packet &p)
{
	if (p.phase > vote_phase::failed || p.options.size() > max_vote_options || !valid_vote_selection(p.my_vote, p.options.size()))
		return std::nullopt;
	writer out(buf);
	out.u8(underlying_value(upid::vote_state));
	out.u8(underlying_value(p.phase));
	out.le16(p.seconds_remaining);
	out.u8(static_cast<uint8_t>(p.options.size()));
	for (const auto &o : p.options)
	{
		if (!valid_mission_slug(o.slug) || !valid_display_text(o.title, vote_title_max_length) || !valid_level(o.levelnum))
			return std::nullopt;
		out.prefixed(o.slug);
		out.prefixed(o.title);
		out.le32(static_cast<uint32_t>(o.levelnum));
		out.le16(o.vote_count);
	}
	out.u8(p.my_vote);
	return out.finish();
}

[[nodiscard]] inline std::optional<vote_state_packet> read_vote_state(const std::span<const uint8_t> bytes)
{
	reader input(bytes);
	if (input.u8() != underlying_value(upid::vote_state))
		return std::nullopt;
	vote_state_packet p{};
	const auto phase = input.u8();
	if (phase > underlying_value(vote_phase::failed))
		return std::nullopt;
	p.phase = vote_phase{phase};
	p.seconds_remaining = input.le16();
	const auto count = input.u8();
	if (count > max_vote_options)
		return std::nullopt;
	for (unsigned i = 0; i != count; ++i)
	{
		vote_option o{};
		o.slug = std::string(read_prefixed(input, mission_slug_max_length));
		o.title = std::string(read_prefixed(input, vote_title_max_length));
		o.levelnum = input.le32<int32_t>();
		o.vote_count = input.le16();
		if (!valid_mission_slug(o.slug) || !valid_display_text(o.title, vote_title_max_length) || !valid_level(o.levelnum))
			return std::nullopt;
		p.options.push_back(std::move(o));
	}
	p.my_vote = input.u8();
	if (!input.done() || !valid_vote_selection(p.my_vote, p.options.size()))
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * vote_cast: a client chooses an option.  The index is checked against the
 * option count of the vote in progress by the host.
 *
 *   0  upid::vote_cast
 *   1  option_index (0..max_vote_options - 1)
 * ------------------------------------------------------------------------ */
constexpr std::size_t vote_cast_size = 2;

[[nodiscard]] inline std::optional<std::size_t> write_vote_cast(const std::span<uint8_t> buf, const uint8_t option_index)
{
	if (option_index >= max_vote_options)
		return std::nullopt;
	writer out(buf);
	out.u8(underlying_value(upid::vote_cast));
	out.u8(option_index);
	return out.finish();
}

[[nodiscard]] inline std::optional<uint8_t> read_vote_cast(const std::span<const uint8_t> bytes)
{
	if (bytes.size() != vote_cast_size)
		return std::nullopt;
	reader input(bytes);
	if (input.u8() != underlying_value(upid::vote_cast))
		return std::nullopt;
	const auto option_index = input.u8();
	if (option_index >= max_vote_options)
		return std::nullopt;
	return option_index;
}

/* ------------------------------------------------------------------------
 * server_notice: a message from the host for display.
 *
 *   0  upid::server_notice
 *   1  severity
 *   2  text (length-prefixed, 1..server_notice_max_length printable ASCII)
 * ------------------------------------------------------------------------ */
enum class notice_severity : uint8_t
{
	info,
	warning,
	error,
};

constexpr std::size_t server_notice_max_length = 200;
constexpr std::size_t server_notice_max_size = 1 + 1 + 1 + server_notice_max_length;

struct server_notice_packet
{
	notice_severity severity;
	std::string text;
	bool operator==(const server_notice_packet &) const = default;
};

[[nodiscard]] inline std::optional<std::size_t> write_server_notice(const std::span<uint8_t> buf, const server_notice_packet &p)
{
	if (p.severity > notice_severity::error || !valid_display_text(p.text, server_notice_max_length))
		return std::nullopt;
	writer out(buf);
	out.u8(underlying_value(upid::server_notice));
	out.u8(underlying_value(p.severity));
	out.prefixed(p.text);
	return out.finish();
}

[[nodiscard]] inline std::optional<server_notice_packet> read_server_notice(const std::span<const uint8_t> bytes)
{
	reader input(bytes);
	if (input.u8() != underlying_value(upid::server_notice))
		return std::nullopt;
	server_notice_packet p{};
	const auto severity = input.u8();
	if (severity > underlying_value(notice_severity::error))
		return std::nullopt;
	p.severity = notice_severity{severity};
	p.text = std::string(read_prefixed(input, server_notice_max_length));
	if (!input.done() || !valid_display_text(p.text, server_notice_max_length))
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * spectate_request: a client asks to watch a match instead of playing.
 *
 *   0      upid::spectate_request
 *   1..20  callsign (CALLSIGN_LEN, NUL terminated)
 *   21     rank
 * ------------------------------------------------------------------------ */
constexpr std::size_t spectate_request_size = 1 + callsign_t::array_length + 1;

struct spectate_request_packet
{
	callsign_t callsign;
	uint8_t rank;
	bool operator==(const spectate_request_packet &) const = default;
};

[[nodiscard]] inline std::array<uint8_t, spectate_request_size> write_spectate_request(const spectate_request_packet &p)
{
	std::array<uint8_t, spectate_request_size> wire{};
	wire.front() = underlying_value(upid::spectate_request);
	std::ranges::copy(p.callsign.a, wire.begin() + 1);
	wire.back() = p.rank;
	return wire;
}

[[nodiscard]] inline std::optional<spectate_request_packet> read_spectate_request(const std::span<const uint8_t> bytes)
{
	if (bytes.size() != spectate_request_size)
		return std::nullopt;
	reader input(bytes);
	if (input.u8() != underlying_value(upid::spectate_request))
		return std::nullopt;
	spectate_request_packet p{};
	p.callsign = read_callsign(input.take(CALLSIGN_LEN + 1), true);
	p.rank = input.u8();
	if (!input.done() || !valid_multiplayer_callsign(p.callsign))
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * spectate_state: the host answers a spectate_request.
 *
 *   0  upid::spectate_state
 *   1  status
 *   2  spectator slot (valid when joined)
 *   3  connected spectator count
 *   4  configured maximum spectator count
 *   5  can_switch_to_player (1 when a playable slot is open)
 * ------------------------------------------------------------------------ */
enum class spectate_status : uint8_t
{
	joined,
	denied_full,
	denied_disabled,
	denied_not_ready,
};

constexpr std::size_t spectate_state_size = 6;

struct spectate_state_packet
{
	spectate_status status;
	uint8_t slot;
	uint8_t spectators;
	uint8_t max_spectators;
	uint8_t can_switch_to_player;
	bool operator==(const spectate_state_packet &) const = default;
};

[[nodiscard]] inline std::optional<std::array<uint8_t, spectate_state_size>> write_spectate_state(const spectate_state_packet &p)
{
	const bool joined = p.status == spectate_status::joined;
	if (p.status > spectate_status::denied_not_ready ||
		(joined ? p.slot >= max_spectator_slots : p.slot != spectator_no_slot) ||
		p.spectators > p.max_spectators ||
		p.spectators > max_spectator_slots || p.max_spectators > max_spectator_slots)
		return std::nullopt;
	std::array<uint8_t, spectate_state_size> wire{};
	wire[0] = underlying_value(upid::spectate_state);
	wire[1] = underlying_value(p.status);
	wire[2] = p.slot;
	wire[3] = p.spectators;
	wire[4] = p.max_spectators;
	wire[5] = p.can_switch_to_player ? 1 : 0;
	return wire;
}

[[nodiscard]] inline std::optional<spectate_state_packet> read_spectate_state(const std::span<const uint8_t> bytes)
{
	if (bytes.size() != spectate_state_size)
		return std::nullopt;
	reader input(bytes);
	if (input.u8() != underlying_value(upid::spectate_state))
		return std::nullopt;
	spectate_state_packet p{};
	const auto status = input.u8();
	if (status > underlying_value(spectate_status::denied_not_ready))
		return std::nullopt;
	p.status = spectate_status{status};
	p.slot = input.u8();
	p.spectators = input.u8();
	p.max_spectators = input.u8();
	p.can_switch_to_player = input.u8();
	if (!input.done())
		return std::nullopt;
	if (p.status == spectate_status::joined
		? p.slot >= max_spectator_slots || p.spectators > p.max_spectators
		: p.slot != spectator_no_slot)
		return std::nullopt;
	return p;
}

/* ------------------------------------------------------------------------
 * match_over: the host has frozen a single-session match.  Clients stop their
 * simulation and input, show the result, and leave when the host finishes.
 * The host repeats the packet during the hold; a receiver acts on the first.
 * A peer that predates it ignores the unknown opcode.
 *
 *   0  upid::match_over
 *   1  reason
 *   2  outcome
 *   3  winner's kills (le16; 0 unless there is a winner or a tie)
 *   5  name count (0 for no winner, 1 for a winner, 2..max_match_over_names for a tie)
 *   6  names (each length-prefixed, 1..CALLSIGN_LEN printable ASCII)
 * ------------------------------------------------------------------------ */
enum class match_over_reason : uint8_t
{
	kill_goal,
	playtime,
	reactor_destroyed,
	level_complete,
};

enum class match_outcome : uint8_t
{
	no_winner,
	winner,
	tie,
};

constexpr unsigned max_match_over_names = MAX_PLAYERS;
constexpr std::size_t match_over_max_size = 1 + 1 + 1 + 2 + 1 + max_match_over_names * (1 + CALLSIGN_LEN);
static_assert(match_over_max_size <= UPID_MAX_SIZE);

struct match_over_packet
{
	match_over_reason reason;
	match_outcome outcome;
	uint16_t kills;
	std::vector<std::string> names;
	bool operator==(const match_over_packet &) const = default;
};

[[nodiscard]] inline bool valid_match_over(const match_over_packet &p)
{
	if (p.reason > match_over_reason::level_complete || p.outcome > match_outcome::tie)
		return false;
	std::size_t expected_min = 0, expected_max = 0;
	switch (p.outcome)
	{
		case match_outcome::no_winner:
			if (p.kills)
				return false;
			break;
		case match_outcome::winner:
			expected_min = expected_max = 1;
			break;
		case match_outcome::tie:
			expected_min = 2;
			expected_max = max_match_over_names;
			break;
	}
	if (p.names.size() < expected_min || p.names.size() > expected_max)
		return false;
	for (const auto &name : p.names)
		if (!valid_display_text(name, CALLSIGN_LEN))
			return false;
	return true;
}

[[nodiscard]] inline std::optional<std::size_t> write_match_over(const std::span<uint8_t> buf, const match_over_packet &p)
{
	if (!valid_match_over(p))
		return std::nullopt;
	writer out(buf);
	out.u8(underlying_value(upid::match_over));
	out.u8(underlying_value(p.reason));
	out.u8(underlying_value(p.outcome));
	out.le16(p.kills);
	out.u8(static_cast<uint8_t>(p.names.size()));
	for (const auto &name : p.names)
		out.prefixed(name);
	return out.finish();
}

[[nodiscard]] inline std::optional<match_over_packet> read_match_over(const std::span<const uint8_t> bytes)
{
	reader input(bytes);
	if (input.u8() != underlying_value(upid::match_over))
		return std::nullopt;
	match_over_packet p{};
	const auto reason = input.u8();
	const auto outcome = input.u8();
	if (reason > underlying_value(match_over_reason::level_complete) || outcome > underlying_value(match_outcome::tie))
		return std::nullopt;
	p.reason = match_over_reason{reason};
	p.outcome = match_outcome{outcome};
	p.kills = input.le16();
	const auto count = input.u8();
	if (count > max_match_over_names)
		return std::nullopt;
	for (unsigned i = 0; i != count; ++i)
		p.names.emplace_back(read_prefixed(input, CALLSIGN_LEN));
	if (!input.done() || !valid_match_over(p))
		return std::nullopt;
	return p;
}

constexpr std::size_t spectate_keepalive_size = 1;

[[nodiscard]] inline std::array<uint8_t, spectate_keepalive_size> write_spectate_keepalive()
{
	return {{underlying_value(upid::spectate_keepalive)}};
}

[[nodiscard]] inline bool read_spectate_keepalive(const std::span<const uint8_t> bytes)
{
	return bytes.size() == spectate_keepalive_size && bytes.front() == underlying_value(upid::spectate_keepalive);
}

}

namespace dcx {

template <upid>
[[deprecated("only explicit specializations can be used")]]
inline constexpr std::size_t upid_length
#ifdef __clang__
/* clang raises an error if upid_length is not initialized, even if the generic
 * case is never referenced.
 *
 * gcc permits the generic case to be uninitialized if it is never referenced.
 * Therefore, leave it uninitialized when possible, so that any erroneous use
 * triggers an error.
 */
= std::dynamic_extent
#endif
;

template <>
inline constexpr std::size_t upid_length<upid::version_deny> = 9;

template <>
inline constexpr std::size_t upid_length<upid::game_info_req> = 13;

template <>
inline constexpr std::size_t upid_length<upid::game_info> =
	8 +  // type, version, recipient slot
	1 +  // per-recipient spectator slot
	MAX_PLAYERS * (callsign_t::array_length + 2) +
	4 + 9 + 8 + 1 +  // level and game options
	2 +  // spectator counts (connected, maximum)
#if DXX_BUILD_DESCENT == 1
	2 +  // granted items and duplicate powerups
#else
	8 +  // granted items, duplicate powerups and D2 game options
#endif
	3 + 2 * callsign_t::array_length +
	MAX_PLAYERS * (4 + 2 * MAX_PLAYERS + 2 + 2 + 4 + 1) +  // locations and player stats
	6 + 20 + 6 +  // checksum, team kills and remaining game options
	NETGAME_NAME_LEN + MISSION_NAME_LEN + MISSION_SLUG_MAX_LENGTH + MISSION_HASH_SIZE;
// Game info and sync share the same encoder and wire layout.
static_assert(upid_length<upid::game_info> <= UPID_MAX_SIZE);

template <>
inline constexpr std::size_t upid_length<upid::game_info_lite_req> = 13;

template <>
inline constexpr std::size_t upid_length<upid::game_info_lite> = sizeof(UDP_netgame_info_lite);

template <>
inline constexpr std::size_t upid_length<upid::dump> = 2;

template <>
inline constexpr std::size_t upid_length<upid::addplayer> = udp_packet::sequence_packet_size;

template <>
inline constexpr std::size_t upid_length<upid::request> = upid_length<upid::addplayer>;

template <>
inline constexpr std::size_t upid_length<upid::ping> = 1 + sizeof(fix64) + (MAX_PLAYERS - 1) * sizeof(int32_t);

template <>
inline constexpr std::size_t upid_length<upid::pong> = 10;

template <>
inline constexpr std::size_t upid_length<upid::pdata> = udp_packet::pdata_v2_size;

template <>
inline constexpr std::size_t upid_length<upid::spectate_request> = udp_packet::spectate_request_size;

template <>
inline constexpr std::size_t upid_length<upid::spectate_state> = udp_packet::spectate_state_size;

template <>
inline constexpr std::size_t upid_length<upid::spectate_keepalive> = udp_packet::spectate_keepalive_size;

template <upid id>
using upid_rspan = std::span<const uint8_t, upid_length<id>>;

template <upid id, typename R = upid_rspan<id>>
inline std::optional<R> build_upid_rspan(const std::span<const uint8_t> buf)
{
	if (buf.size() != R::extent)
		return std::nullopt;
	return buf.template first<R::extent>();
}

/*
 * Field decoders for the ping and pong headers.  The runtime handlers and the
 * deterministic network corpus both call these, so the corpus cannot stop
 * testing the production layout.
 */
struct ping_packet_fields
{
	fix64 time{};
	per_player_array<int32_t> player_pings{};
};

[[nodiscard]] inline ping_packet_fields read_ping_packet(const upid_rspan<upid::ping> wire)
{
	static_assert(upid_length<upid::ping> == 1 + sizeof(fix64) + (MAX_PLAYERS - 1) * sizeof(int32_t));
	ping_packet_fields out;
	std::memcpy(&out.time, &wire[1], sizeof(fix64));
	std::size_t offset = 1 + sizeof(fix64);
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
	{
		out.player_pings[i] = GET_INTEL_INT(&wire[offset]);
		offset += sizeof(int32_t);
	}
	return out;
}

struct pong_packet_fields
{
	uint8_t player{};
	fix64 time{};
};

[[nodiscard]] inline pong_packet_fields read_pong_packet(const upid_rspan<upid::pong> wire)
{
	pong_packet_fields out;
	out.player = wire[1];
	std::memcpy(&out.time, &wire[2], sizeof(fix64));
	return out;
}

}
