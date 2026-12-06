/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#pragma once

#include "byteutil.h"
#include "fwd-object.h"
#include "fwd-player.h"
#include "mission.h"
#include "net_udp.h"
#include <algorithm>
#include <charconv>
#include <cstdio>
#include <functional>
#include <string_view>

namespace dcx::udp_packet {

// A failed read invalidates the packet. Call done() before using decoded data.
class reader
{
	std::span<const uint8_t> remaining;
	bool valid{true};

public:
	explicit reader(const std::span<const uint8_t> bytes) : remaining(bytes) {}

	std::span<const uint8_t> take(const std::size_t size)
	{
		if (size > remaining.size())
		{
			valid = false;
			remaining = {};
			return {};
		}
		const auto bytes = remaining.first(size);
		remaining = remaining.subspan(size);
		return bytes;
	}

	uint8_t u8()
	{
		const auto bytes = take(1);
		return bytes.empty() ? 0 : bytes.front();
	}

	template <typename T = uint16_t>
	T le16()
	{
		const auto bytes = take(2);
		return bytes.empty() ? 0 : GET_INTEL_SHORT<T>(bytes.data());
	}

	template <typename T = uint32_t>
	T le32()
	{
		const auto bytes = take(4);
		return bytes.empty() ? 0 : GET_INTEL_INT<T>(bytes.data());
	}

	template <std::size_t N>
	void text(ntstring<N> &out)
	{
		// The sender includes a NUL only when the string is shorter than N.
		if (remaining.empty())
		{
			valid = false;
			return;
		}
		const std::string_view field{reinterpret_cast<const char *>(remaining.data()), std::min(N, remaining.size())};
		const auto end = field.find('\0');
		if (end == std::string_view::npos && field.size() != N)
		{
			valid = false;
			return;
		}
		copy_multiplayer_display_text(remaining.first(field.size()), out);
		remaining = remaining.subspan(end == std::string_view::npos ? N : end + 1);
	}

	[[nodiscard]] bool done() const
	{
		return valid && remaining.empty();
	}
};

constexpr std::size_t endlevel_host_size = 2 + 5 * MAX_PLAYERS + 2 * MAX_PLAYERS * MAX_PLAYERS;
constexpr std::size_t endlevel_client_size = 8 + 2 * MAX_PLAYERS;

[[nodiscard]] constexpr bool valid_player(const unsigned player, const unsigned players)
{
	return player < players && player < MAX_PLAYERS;
}

[[nodiscard]] inline bool valid_endlevel(const std::span<const uint8_t> bytes, const bool from_host, const unsigned players)
{
	if (from_host)
		return bytes.size() == endlevel_host_size;
	return bytes.size() == endlevel_client_size && bytes[1] > 0 && valid_player(bytes[1], players);
}

[[nodiscard]] constexpr std::size_t mdata_header_size(const bool need_ack)
{
	return need_ack ? 6 : 2;
}

[[nodiscard]] inline bool valid_mdata_size(const std::span<const uint8_t> bytes, const bool need_ack)
{
	const auto offset = mdata_header_size(need_ack);
	return bytes.size() > offset && bytes.size() - offset <= UPID_MDATA_BUF_SIZE;
}

/* Largest value of max_numplayers.  Slot 0 is a playable slot unless a
 * dedicated host occupies it, in which case it adds one extra slot.
 */
[[nodiscard]] constexpr unsigned max_netgame_slots(const bool dedicated_host)
{
	return MAX_PLAYABLE_PLAYERS + (dedicated_host ? 1u : 0u);
}

/* True if a sync packet's max_numplayers fits the loaded level.  A dedicated
 * host occupies slot 0 without a start position, so only the remaining
 * max_numplayers - 1 slots must fit in the level's start positions.
 */
[[nodiscard]] constexpr bool valid_sync_capacity(const unsigned max_numplayers, const bool dedicated_host, const unsigned start_positions)
{
	if (dedicated_host && max_numplayers < 1)
		return false;
	const auto playable_slots = dedicated_host ? max_numplayers - 1 : max_numplayers;
	return playable_slots <= start_positions;
}

[[nodiscard]] constexpr bool valid_player_counts(const unsigned connected, const unsigned players, const unsigned capacity, const bool forming)
{
	// The host can accept more candidates than it will select for a forming game.
	return capacity > 0 && capacity <= MAX_PLAYERS && players <= MAX_PLAYERS &&
		connected <= players && (forming || players <= capacity);
}

[[nodiscard]] constexpr bool valid_level(const int level)
{
	return level != 0 && level <= MAX_LEVELS_PER_MISSION && level >= -MAX_SECRET_LEVELS_PER_MISSION;
}

[[nodiscard]] inline std::array<char, 8> format_browser_level(const int level)
{
	std::array<char, 8> text{};
	if (valid_level(level))
	{
		if (level < 0)
			std::snprintf(text.data(), text.size(), "S%d", -level);
		else
			std::snprintf(text.data(), text.size(), "%d", level);
	}
	return text;
}

[[nodiscard]] inline bool valid_roster(const per_player_array<bool> &connected_slots, const unsigned players, const unsigned connected, const bool requires_host)
{
	if (players > connected_slots.size() || (requires_host && (!players || !connected_slots.front())))
		return false;
	const std::span slots{connected_slots};
	return std::cmp_equal(std::ranges::count(slots.first(players), true), connected) &&
		std::ranges::none_of(slots.subspan(players), std::identity{});
}

constexpr std::size_t mdata_ack_size = 7;

struct mdata_ack
{
	uint8_t sender;
	uint8_t origin;
	uint32_t sequence;
};

[[nodiscard]] inline std::optional<mdata_ack> read_mdata_ack(const std::span<const uint8_t> bytes, const unsigned local_player)
{
	if (bytes.size() != mdata_ack_size)
		return {};
	const auto sender = bytes[1];
	const auto origin = bytes[2];
	if (sender >= MAX_PLAYERS || origin >= MAX_PLAYERS || sender == local_player || (local_player != 0 && sender != 0))
		return {};
	const auto sequence = GET_INTEL_INT(bytes.data() + 3);
	if (sequence < UDP_MDATA_PKT_NUM_MIN || sequence > UDP_MDATA_PKT_NUM_MAX)
		return {};
	return mdata_ack{sender, origin, sequence};
}

#if DXX_USE_TRACKER
struct tracker_game
{
	std::string_view address;
	uint16_t port;
	tracker_game_id id;
	std::span<const uint8_t> game_info;
};

[[nodiscard]] inline std::optional<tracker_game> read_tracker_game(const std::span<const uint8_t> packet)
{
	if (packet.empty())
		return {};
	std::string_view fields{reinterpret_cast<const char *>(packet.data()), packet.size()};
	const auto address_key = fields.find("a=");
	if (address_key == fields.npos)
		return {};
	fields.remove_prefix(address_key + 2);
	const auto slash = fields.find('/');
	if (slash == fields.npos || slash == 0 || slash >= INET6_ADDRSTRLEN)
		return {};
	const auto address = fields.substr(0, slash);
	if (address.find('\0') != fields.npos)
		return {};
	fields.remove_prefix(slash + 1);

	const auto id_key = fields.find(",c=");
	if (id_key == fields.npos || id_key == 0 || id_key > 5)
		return {};
	uint16_t port;
	const auto port_end = fields.data() + id_key;
	const auto conversion = std::from_chars(fields.data(), port_end, port);
	if (conversion.ec != std::errc{} || conversion.ptr != port_end || !port)
		return {};
	fields.remove_prefix(id_key + 3);
	if (fields.size() < 2)
		return {};
	const tracker_game_id id{GET_INTEL_SHORT(fields.data())};
	fields.remove_prefix(2);
	const auto game_key = fields.find("z=");
	if (game_key == fields.npos)
		return {};
	fields.remove_prefix(game_key + 2);
	if (fields.empty())
		return {};
	return tracker_game{address, port, id, packet.last(fields.size())};
}
#endif

[[nodiscard]] inline callsign_t read_callsign(const std::span<const uint8_t> field, const bool lowercase)
{
	callsign_t result{};
	copy_multiplayer_display_text(field.first(std::min<std::size_t>(field.size(), CALLSIGN_LEN)), result.a);
	if (lowercase)
		result.lower();
	return result;
}

constexpr uint32_t object_reset_marker = UINT32_MAX;
constexpr uint32_t object_checksum_marker = UINT32_MAX - 1;
constexpr std::size_t object_header_size = 9;

struct object_entry
{
	uint32_t number;
	uint8_t owner;
	uint32_t remote_number;
	std::span<const uint8_t> payload;
};

[[nodiscard]] inline std::optional<object_entry> read_object_entry(reader &input, const unsigned max_players, const std::size_t payload_size)
{
	const auto header = input.take(object_header_size);
	if (header.empty())
		return {};
	object_entry entry{GET_INTEL_INT(header.data()), header[4], GET_INTEL_INT(header.data() + 5), {}};
	if (entry.number == object_reset_marker)
	{
		if (entry.owner == 0 || entry.owner >= max_players)
			return {};
	}
	else if (entry.number == object_checksum_marker)
	{
		if (entry.owner == 0 || entry.owner >= max_players || entry.remote_number > MAX_OBJECTS)
			return {};
	}
	else
	{
		if (entry.number >= MAX_OBJECTS || entry.remote_number >= MAX_OBJECTS ||
			(entry.owner != UINT8_MAX && entry.owner >= max_players))
			return {};
		entry.payload = input.take(payload_size);
		if (entry.payload.empty())
			return {};
	}
	return entry;
}

}
