/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Server-recorded match replay format.
 *
 * A replay is a self-contained, checksummed binary file.  It carries enough
 * information for an offline viewer to render a match without the original
 * mission files: the level geometry, timestamped snapshots of every player,
 * and the weapon/kill/door/powerup/chat events that describe the match.
 *
 * The codec in this header is independent of the engine so that the same
 * bounds and malformed-input handling can be exercised by Boost.Test.  The
 * dedicated server writes the format; the browser viewer parses it.
 */

#pragma once

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "dsx-ns.h"

namespace dcx::replay {

inline constexpr std::array<char, 8> file_magic{{'D', 'X', 'R', 'P', 'L', 'Y', '0', '1'}};
inline constexpr uint16_t format_version = 1;
inline constexpr unsigned max_players = 16;
inline constexpr unsigned max_event_text = 192;
inline constexpr uint32_t max_metadata_bytes = 64 << 10;
inline constexpr uint32_t max_map_vertices = 200000;
inline constexpr uint32_t max_map_segments = 100000;
inline constexpr uint32_t max_snapshots = 1500000;
inline constexpr uint32_t max_events = 1000000;
inline constexpr uint32_t default_max_file_bytes = 64 << 20;

enum class game : uint8_t
{
	d1 = 1,
	d2 = 2,
};

enum class record_type : uint8_t
{
	map = 1,
	snapshot = 2,
	event = 3,
	end = 0x7f,
};

enum class event_type : uint8_t
{
	weapon_fire = 1,
	kill = 2,
	suicide = 3,
	door = 4,
	powerup = 5,
	chat = 6,
	join = 7,
	leave = 8,
	level_end = 9,
};

/* Snapshot flags.  The viewer uses these for the HUD and for deciding whether
 * a player is a valid follow target. */
inline constexpr uint8_t player_playing = 1 << 0;
inline constexpr uint8_t player_cloaked = 1 << 1;
inline constexpr uint8_t player_dead = 1 << 2;
inline constexpr uint8_t player_invulnerable = 1 << 3;

inline constexpr uint8_t team_none = 0;
inline constexpr uint8_t team_blue = 1;
inline constexpr uint8_t team_red = 2;

/* One player's world state at a recording tick.  Positions and orientation
 * vectors use the engine's 16.16 fixed-point representation, which the viewer
 * divides by 65536.  The layout is packed by the encoder; it is never written
 * as a raw struct, so compiler padding cannot change the file format. */
struct player_sample
{
	uint8_t id{};
	uint8_t flags{};
	uint8_t team{};
	int16_t shields{};
	int16_t energy{};
	int32_t score{};
	uint16_t kills{};
	uint16_t deaths{};
	std::array<int32_t, 3> position{};
	std::array<int32_t, 3> forward{};
	std::array<int32_t, 3> up{};
	uint8_t primary_weapon{};
	uint8_t secondary_weapon{};
	uint8_t laser_level{};
};

struct map_vertex
{
	int32_t x, y, z;
};

/* The engine's segments are eight-cornered wedges.  Only the topology needed
 * to draw the mine and mark doors is stored.  `children` uses -1 for a solid
 * wall and -2 for the exit; `walls` uses 0xffff for a side without a wall. */
struct map_segment
{
	std::array<uint16_t, 8> verts{};
	std::array<int16_t, 6> children{};
	std::array<uint16_t, 6> walls{};
};

struct map_geometry
{
	std::vector<map_vertex> vertices;
	std::vector<map_segment> segments;
};

struct event
{
	event_type type{};
	uint8_t player{};
	uint8_t other{};
	int16_t detail{};
	std::string text;
};

struct limits
{
	uint32_t max_bytes{default_max_file_bytes};
	uint32_t max_records{max_snapshots + max_events};
};

namespace detail {

inline void put_u8(std::vector<uint8_t> &out, const uint8_t value)
{
	out.push_back(value);
}

inline void put_u16(std::vector<uint8_t> &out, const uint16_t value)
{
	out.push_back(static_cast<uint8_t>(value));
	out.push_back(static_cast<uint8_t>(value >> 8));
}

inline void put_u32(std::vector<uint8_t> &out, const uint32_t value)
{
	out.push_back(static_cast<uint8_t>(value));
	out.push_back(static_cast<uint8_t>(value >> 8));
	out.push_back(static_cast<uint8_t>(value >> 16));
	out.push_back(static_cast<uint8_t>(value >> 24));
}

inline void put_i32(std::vector<uint8_t> &out, const int32_t value)
{
	put_u32(out, static_cast<uint32_t>(value));
}

inline uint32_t crc32(const std::span<const uint8_t> data)
{
	uint32_t crc = 0xffffffffu;
	for (const auto byte : data)
	{
		crc ^= byte;
		for (unsigned bit = 0; bit != 8; ++bit)
			crc = (crc >> 1) ^ (0xedb88320u & (0u - (crc & 1u)));
	}
	return ~crc;
}

inline uint16_t get_u16(const std::span<const uint8_t> data, const std::size_t at)
{
	return static_cast<uint16_t>(data[at]) | static_cast<uint16_t>(static_cast<uint16_t>(data[at + 1]) << 8);
}

inline uint32_t get_u32(const std::span<const uint8_t> data, const std::size_t at)
{
	return static_cast<uint32_t>(data[at]) | (static_cast<uint32_t>(data[at + 1]) << 8) |
		(static_cast<uint32_t>(data[at + 2]) << 16) | (static_cast<uint32_t>(data[at + 3]) << 24);
}

inline int32_t get_i32(const std::span<const uint8_t> data, const std::size_t at)
{
	return static_cast<int32_t>(get_u32(data, at));
}

}

/* A schema version of the record header.  Each record is type(u8),
 * time_ms(u32), payload_len(u32), payload.  The end record carries the piece
 * count as its payload and is followed by a CRC-32 of every preceding byte. */
class writer
{
	std::vector<uint8_t> out;
	limits lim;
	uint32_t records{};
	bool map_written{};
	bool finished{};
	bool overflowed{};

	bool room(const std::size_t additional) const
	{
		/* Reserve one record slot for the truncation marker that finish()
		 * appends.  Without the reservation a recording that hit the record
		 * limit would need max_records + 1 data records, which the parser
		 * rejects as too_many_records. */
		return !overflowed && additional <= lim.max_bytes - std::min<std::size_t>(lim.max_bytes, out.size()) &&
			records + 1 < lim.max_records;
	}

	void begin_record(const record_type type, const uint32_t time_ms)
	{
		detail::put_u8(out, static_cast<uint8_t>(type));
		detail::put_u32(out, time_ms);
		/* The payload length is patched after the payload is appended. */
		detail::put_u32(out, 0);
	}

	void end_record(const std::size_t payload_start, const std::size_t header_at)
	{
		const auto length = out.size() - payload_start;
		out[header_at] = static_cast<uint8_t>(length);
		out[header_at + 1] = static_cast<uint8_t>(length >> 8);
		out[header_at + 2] = static_cast<uint8_t>(length >> 16);
		out[header_at + 3] = static_cast<uint8_t>(length >> 24);
		++records;
	}

public:
	writer(const game g, const std::string_view metadata, const limits l = {}) :
		lim(l)
	{
		const auto metadata_size = std::min<std::size_t>(metadata.size(), max_metadata_bytes);
		out.reserve(std::min<std::size_t>(lim.max_bytes, 1 << 20));
		out.insert(out.end(), file_magic.begin(), file_magic.end());
		detail::put_u16(out, format_version);
		detail::put_u8(out, static_cast<uint8_t>(g));
		detail::put_u8(out, 0);
		detail::put_u32(out, static_cast<uint32_t>(metadata_size));
		out.insert(out.end(), metadata.begin(), metadata.begin() + metadata_size);
	}

	[[nodiscard]] std::size_t size() const
	{
		return out.size();
	}
	[[nodiscard]] bool bad() const
	{
		return overflowed;
	}
	[[nodiscard]] uint32_t record_count() const
	{
		return records;
	}

	bool set_map(const map_geometry &map)
	{
		if (map_written || map.vertices.size() > max_map_vertices || map.segments.size() > max_map_segments)
			return false;
		const auto needed = std::size_t{17} + map.vertices.size() * 12 + map.segments.size() * 40;
		if (!room(needed))
		{
			overflowed = true;
			return false;
		}
		/* The map is the first record, at time zero. */
		const auto header_at = out.size() + 5;
		const auto payload_start = out.size() + 9;
		begin_record(record_type::map, 0);
		detail::put_u32(out, static_cast<uint32_t>(map.vertices.size()));
		detail::put_u32(out, static_cast<uint32_t>(map.segments.size()));
		for (const auto &vertex : map.vertices)
		{
			detail::put_i32(out, vertex.x);
			detail::put_i32(out, vertex.y);
			detail::put_i32(out, vertex.z);
		}
		for (const auto &segment : map.segments)
		{
			for (const auto vertex : segment.verts)
				detail::put_u16(out, vertex);
			for (const auto child : segment.children)
				detail::put_u16(out, static_cast<uint16_t>(child));
			for (const auto wall : segment.walls)
				detail::put_u16(out, wall);
		}
		end_record(payload_start, header_at);
		map_written = true;
		return true;
	}

	bool add_snapshot(const uint32_t time_ms, const std::span<const player_sample> players)
	{
		if (finished || players.size() > max_players || !room(10 + players.size() * 54))
		{
			overflowed = !finished;
			return false;
		}
		const auto header_at = out.size() + 5;
		const auto payload_start = out.size() + 9;
		begin_record(record_type::snapshot, time_ms);
		detail::put_u8(out, static_cast<uint8_t>(players.size()));
		for (const auto &player : players)
		{
			detail::put_u8(out, player.id);
			detail::put_u8(out, player.flags);
			detail::put_u8(out, player.team);
			detail::put_u16(out, static_cast<uint16_t>(player.shields));
			detail::put_u16(out, static_cast<uint16_t>(player.energy));
			detail::put_i32(out, player.score);
			detail::put_u16(out, player.kills);
			detail::put_u16(out, player.deaths);
			for (const auto value : player.position)
				detail::put_i32(out, value);
			for (const auto value : player.forward)
				detail::put_i32(out, value);
			for (const auto value : player.up)
				detail::put_i32(out, value);
			detail::put_u8(out, player.primary_weapon);
			detail::put_u8(out, player.secondary_weapon);
			detail::put_u8(out, player.laser_level);
		}
		end_record(payload_start, header_at);
		return true;
	}

	bool add_event(const uint32_t time_ms, const event &e)
	{
		const auto text_size = std::min<std::size_t>(e.text.size(), max_event_text);
		if (finished || !room(9 + 6 + text_size))
		{
			overflowed = !finished;
			return false;
		}
		const auto header_at = out.size() + 5;
		const auto payload_start = out.size() + 9;
		begin_record(record_type::event, time_ms);
		detail::put_u8(out, static_cast<uint8_t>(e.type));
		detail::put_u8(out, e.player);
		detail::put_u8(out, e.other);
		detail::put_u16(out, static_cast<uint16_t>(e.detail));
		detail::put_u8(out, static_cast<uint8_t>(text_size));
		out.insert(out.end(), e.text.begin(), e.text.begin() + text_size);
		end_record(payload_start, header_at);
		return true;
	}

	/* Finish the stream.  A recording that hit its byte or record limit is
	 * closed as a valid, shorter replay: a level_end event marks it as
	 * truncated so the viewer can say so.  Discarding the whole match would
	 * lose everything played before the limit.  The closing records are
	 * allowed to overrun max_bytes by a fixed, small amount. */
	[[nodiscard]] std::vector<uint8_t> finish(const uint32_t duration_ms)
	{
		if (finished)
			return {};
		finished = true;
		if (!map_written)
			return {};
		if (overflowed)
		{
			constexpr std::string_view marker{"truncated at replay limit"};
			const auto header_at = out.size() + 5;
			const auto payload_start = out.size() + 9;
			begin_record(record_type::event, duration_ms);
			detail::put_u8(out, static_cast<uint8_t>(event_type::level_end));
			detail::put_u8(out, 0xff);
			detail::put_u8(out, 0);
			detail::put_u16(out, 0);
			detail::put_u8(out, static_cast<uint8_t>(marker.size()));
			out.insert(out.end(), marker.begin(), marker.end());
			end_record(payload_start, header_at);
		}
		const auto header_at = out.size() + 5;
		const auto payload_start = out.size() + 9;
		begin_record(record_type::end, duration_ms);
		detail::put_u32(out, records);
		end_record(payload_start, header_at);
		const auto crc = detail::crc32(out);
		detail::put_u32(out, crc);
		/* The end record and CRC are not charged against max_bytes, so a
		 * stream filled exactly to the limit still closes cleanly.  The only
		 * permitted overrun is this fixed trailer plus the truncation event. */
		constexpr std::size_t closing_reserve = 9 + 4 + 9 + 6 + 64 + 4;
		if (out.size() > lim.max_bytes + closing_reserve)
			return {};
		return std::move(out);
	}
};

enum class parse_error
{
	none,
	too_short,
	bad_magic,
	unsupported_version,
	unknown_game,
	bad_metadata,
	bad_record,
	bad_map,
	bad_snapshot,
	bad_event,
	too_many_records,
	bad_order,
	bad_crc,
	trailing_data,
	record_count_mismatch,
};

inline const char *to_string(const parse_error error)
{
	switch (error)
	{
		case parse_error::none: return "ok";
		case parse_error::too_short: return "file is too short";
		case parse_error::bad_magic: return "not a DXX replay file";
		case parse_error::unsupported_version: return "unsupported replay version";
		case parse_error::unknown_game: return "unknown replay game";
		case parse_error::bad_metadata: return "invalid replay metadata";
		case parse_error::bad_record: return "invalid replay record";
		case parse_error::bad_map: return "invalid replay map data";
		case parse_error::bad_snapshot: return "invalid replay snapshot";
		case parse_error::bad_event: return "invalid replay event";
		case parse_error::too_many_records: return "replay has too many records";
		case parse_error::bad_order: return "replay records are out of order";
		case parse_error::bad_crc: return "replay checksum mismatch";
		case parse_error::trailing_data: return "replay has trailing data";
		case parse_error::record_count_mismatch: return "replay record count mismatch";
	}
	return "unknown replay error";
}

struct parsed_snapshot
{
	uint32_t time_ms{};
	std::vector<player_sample> players;
};

struct parsed_event
{
	uint32_t time_ms{};
	event value;
};

struct parsed_replay
{
	game g{};
	std::string metadata_json;
	map_geometry map;
	std::vector<parsed_snapshot> snapshots;
	std::vector<parsed_event> events;
	uint32_t duration_ms{};
	uint32_t record_count{};
};

/* Parse and validate a replay.  The parser is deliberately conservative: it
 * rejects out-of-order timestamps, impossible counts, oversized records and a
 * CRC mismatch instead of passing malformed data to the viewer. */
inline parse_error parse(const std::span<const uint8_t> data, parsed_replay &result)
{
	result = {};
	constexpr std::size_t header_size = 8 + 2 + 1 + 1 + 4;
	if (data.size() < header_size)
		return parse_error::too_short;
	if (!std::equal(file_magic.begin(), file_magic.end(), data.begin()))
		return parse_error::bad_magic;
	if (detail::get_u16(data, 8) != format_version)
		return parse_error::unsupported_version;
	const auto game_value = data[10];
	if (game_value != static_cast<uint8_t>(game::d1) && game_value != static_cast<uint8_t>(game::d2))
		return parse_error::unknown_game;
	result.g = static_cast<game>(game_value);
	const auto metadata_size = detail::get_u32(data, 12);
	if (metadata_size > max_metadata_bytes || header_size + metadata_size > data.size())
		return parse_error::bad_metadata;
	result.metadata_json.assign(reinterpret_cast<const char *>(data.data() + header_size), metadata_size);

	std::size_t at = header_size + metadata_size;
	uint32_t last_time = 0;
	uint32_t records = 0;
	bool have_map = false;
	bool have_end = false;
	while (at < data.size())
	{
		if (data.size() - at < 9)
			return parse_error::bad_record;
		const auto type = static_cast<record_type>(data[at]);
		const auto time_ms = detail::get_u32(data, at + 1);
		const auto length = detail::get_u32(data, at + 5);
		at += 9;
		if (length > data.size() - at)
			return parse_error::bad_record;
		if (type == record_type::end)
		{
			if (length != 4 || data.size() - at != 4 + 4)
				return parse_error::trailing_data;
			if (records != detail::get_u32(data, at))
				return parse_error::record_count_mismatch;
			const auto stored = detail::get_u32(data, at + 4);
			if (stored != detail::crc32(data.first(at + 4)))
				return parse_error::bad_crc;
			result.duration_ms = time_ms;
			result.record_count = records;
			at += 8;
			have_end = true;
			break;
		}
		if (have_end)
			return parse_error::trailing_data;
		if (records >= max_snapshots + max_events)
			return parse_error::too_many_records;
		if (records && time_ms < last_time)
			return parse_error::bad_order;
		last_time = time_ms;
		const auto payload = data.subspan(at, length);
		switch (type)
		{
			case record_type::map:
			{
				if (have_map || records != 0 || payload.size() < 8)
					return parse_error::bad_map;
				const auto vertices = detail::get_u32(payload, 0);
				const auto segments = detail::get_u32(payload, 4);
				if (vertices > max_map_vertices || segments > max_map_segments ||
					payload.size() != 8 + static_cast<std::size_t>(vertices) * 12 + static_cast<std::size_t>(segments) * 40)
					return parse_error::bad_map;
				result.map.vertices.reserve(vertices);
				result.map.segments.reserve(segments);
				std::size_t p = 8;
				for (uint32_t i = 0; i != vertices; ++i, p += 12)
					result.map.vertices.push_back({detail::get_i32(payload, p), detail::get_i32(payload, p + 4), detail::get_i32(payload, p + 8)});
				for (uint32_t i = 0; i != segments; ++i, p += 40)
				{
					map_segment segment;
					for (unsigned j = 0; j != 8; ++j)
						segment.verts[j] = detail::get_u16(payload, p + j * 2);
					for (unsigned j = 0; j != 6; ++j)
						segment.children[j] = static_cast<int16_t>(detail::get_u16(payload, p + 16 + j * 2));
					for (unsigned j = 0; j != 6; ++j)
						segment.walls[j] = detail::get_u16(payload, p + 28 + j * 2);
					result.map.segments.push_back(segment);
				}
				have_map = true;
				break;
			}
			case record_type::snapshot:
			{
				if (!have_map || payload.empty() || payload[0] > max_players ||
					payload.size() != 1 + static_cast<std::size_t>(payload[0]) * 54)
					return parse_error::bad_snapshot;
				parsed_snapshot snapshot;
				snapshot.time_ms = time_ms;
				snapshot.players.reserve(payload[0]);
				std::size_t p = 1;
				for (unsigned i = 0; i != payload[0]; ++i, p += 54)
				{
					player_sample sample;
					sample.id = payload[p];
					sample.flags = payload[p + 1];
					sample.team = payload[p + 2];
					sample.shields = static_cast<int16_t>(detail::get_u16(payload, p + 3));
					sample.energy = static_cast<int16_t>(detail::get_u16(payload, p + 5));
					sample.score = detail::get_i32(payload, p + 7);
					sample.kills = detail::get_u16(payload, p + 11);
					sample.deaths = detail::get_u16(payload, p + 13);
					for (unsigned j = 0; j != 3; ++j)
						sample.position[j] = detail::get_i32(payload, p + 15 + j * 4);
					for (unsigned j = 0; j != 3; ++j)
						sample.forward[j] = detail::get_i32(payload, p + 27 + j * 4);
					for (unsigned j = 0; j != 3; ++j)
						sample.up[j] = detail::get_i32(payload, p + 39 + j * 4);
					sample.primary_weapon = payload[p + 51];
					sample.secondary_weapon = payload[p + 52];
					sample.laser_level = payload[p + 53];
					snapshot.players.push_back(sample);
				}
				result.snapshots.push_back(std::move(snapshot));
				break;
			}
			case record_type::event:
			{
				if (!have_map || payload.size() < 6)
					return parse_error::bad_event;
				const auto text_size = payload[5];
				if (text_size > max_event_text || payload.size() != 6 + static_cast<std::size_t>(text_size))
					return parse_error::bad_event;
				const auto event_value = payload[0];
				if (event_value < static_cast<uint8_t>(event_type::weapon_fire) || event_value > static_cast<uint8_t>(event_type::level_end))
					return parse_error::bad_event;
				event e;
				e.type = static_cast<event_type>(event_value);
				e.player = payload[1];
				e.other = payload[2];
				e.detail = static_cast<int16_t>(detail::get_u16(payload, 3));
				e.text.assign(reinterpret_cast<const char *>(payload.data() + 6), text_size);
				result.events.push_back({time_ms, std::move(e)});
				break;
			}
			default:
				return parse_error::bad_record;
		}
		at += length;
		++records;
	}
	if (!have_end)
		return parse_error::bad_record;
	if (!have_map)
		return parse_error::bad_map;
	if (at != data.size())
		return parse_error::trailing_data;
	return parse_error::none;
}

/* Retention policy results are returned as ids to delete, oldest first.  At
 * least the newest replay is always kept, even when it alone exceeds the byte
 * budget, so a misconfigured limit cannot empty the library. */
struct retention_entry
{
	std::string id;
	uint64_t started_unix_ms{};
	uint64_t size_bytes{};
};

inline std::string hex_digest(const std::span<const uint8_t> digest)
{
	static constexpr char digits[] = "0123456789abcdef";
	std::string out;
	out.reserve(digest.size() * 2);
	for (const auto byte : digest)
	{
		out.push_back(digits[byte >> 4]);
		out.push_back(digits[byte & 0xf]);
	}
	return out;
}

inline std::vector<std::string> retention_expired(std::span<const retention_entry> entries,
	const unsigned max_count, const uint64_t max_bytes)
{
	std::vector<const retention_entry *> order;
	order.reserve(entries.size());
	for (const auto &entry : entries)
		order.push_back(&entry);
	std::sort(order.begin(), order.end(), [](const retention_entry *a, const retention_entry *b) {
		if (a->started_unix_ms != b->started_unix_ms)
			return a->started_unix_ms < b->started_unix_ms;
		return a->id < b->id;
	});
	uint64_t total = 0;
	for (const auto *entry : order)
		total += entry->size_bytes;
	std::size_t remaining = order.size();
	std::vector<std::string> expired;
	for (const auto *entry : order)
	{
		if (remaining <= 1)
			break;
		const bool over_count = max_count != 0 && remaining > max_count;
		const bool over_bytes = max_bytes != 0 && total > max_bytes;
		if (!over_count && !over_bytes)
			break;
		expired.push_back(entry->id);
		total -= std::min(total, entry->size_bytes);
		--remaining;
	}
	return expired;
}

/* Everything the recorder needs to start a match replay.  The dedicated server
 * fills this in when the level has loaded, but only starts the recording when
 * the match actually goes live. */
struct replay_begin_info
{
	game game_id{game::d1};
	std::string directory;
	std::string mission;
	std::string mission_title;
	std::string mode;
	std::string level_sha256;
	unsigned level{};
	unsigned max_replays{};
	unsigned max_replay_mb{};
	unsigned max_file_mb{};
};

/* Decide when a recording starts.  A level may host several matches: when the
 * last player leaves, the finished replay is closed and the next join starts a
 * fresh recording (with its own id and clock) on the same level.  Kept here so
 * the transition rules can be unit-tested without the engine. */
class match_recording_gate
{
	std::optional<replay_begin_info> level;
	bool recording{};

public:
	/* A new level loaded.  Any previous recording was closed by the caller. */
	void level_loaded(replay_begin_info info)
	{
		level = std::move(info);
		recording = false;
	}

	/* The match ended (goal, players left, level change, shutdown). */
	void match_finished()
	{
		recording = false;
	}

	/* Returns the level information when a new recording should begin, or
	 * nullptr while a recording is already active or no level is loaded. */
	[[nodiscard]] const replay_begin_info *match_started()
	{
		if (recording || !level)
			return nullptr;
		recording = true;
		return &*level;
	}

	[[nodiscard]] bool recording_active() const
	{
		return recording;
	}

	[[nodiscard]] const replay_begin_info *loaded_level() const
	{
		return level ? &*level : nullptr;
	}
};

}

#ifdef DXX_BUILD_DESCENT
namespace dsx {

using ::dcx::replay::replay_begin_info;

[[nodiscard]] bool replay_recording_active();
void replay_begin(const replay_begin_info &info);
/* Snapshot every live player.  The recorder throttles itself, so this may be
 * called once per simulation frame. */
void replay_frame();
/* Write the replay and its JSON sidecar, then apply retention. */
void replay_finish(const char *reason = nullptr);
void replay_note_kill(unsigned killer, unsigned victim, int detail);
void replay_note_weapon_fire(unsigned player, int weapon);
void replay_note_door(int segment, int side);
void replay_note_powerup(unsigned player, int powerup);
void replay_note_chat(unsigned player, const char *text);
/* Number of replay files and bytes currently retained on disk. */
[[nodiscard]] unsigned replay_library_count();
[[nodiscard]] unsigned long long replay_library_bytes();

}
#endif
