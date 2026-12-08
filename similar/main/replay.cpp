/*
 * This file is part of the DXX-Rebirth project.  See COPYING.txt.
 *
 * Dedicated-server match replay recorder.  The pure file format lives in
 * common/main/replay.h; this translation unit takes snapshots of the running
 * simulation and writes the replay plus its JSON sidecar.
 */

#include "dxxsconf.h"
#include "replay.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#if DXX_DEDICATED
#include <filesystem>
#include <fstream>
#include <system_error>

#include "d_levelstate.h"
#include "game.h"
#include "multi.h"
#include "object.h"
#include "player.h"
#include "segment.h"
#include "sha256.h"
#endif

#if !DXX_DEDICATED
/* Only the dedicated server records matches.  Native and browser clients
 * still compile the event hooks that call these functions, so provide inert
 * definitions instead of dragging <filesystem> and file I/O into them. */
namespace dsx {
bool replay_recording_active() { return false; }
void replay_begin(const replay_begin_info &) {}
void replay_frame() {}
void replay_finish(const char *) {}
void replay_note_kill(unsigned, unsigned, int) {}
void replay_note_weapon_fire(unsigned, int) {}
void replay_note_door(int, int) {}
void replay_note_powerup(unsigned, int) {}
void replay_note_chat(unsigned, const char *) {}
unsigned replay_library_count() { return 0; }
unsigned long long replay_library_bytes() { return 0; }
}
#else

namespace dsx {
namespace {

using clock_type = std::chrono::steady_clock;

struct recorder
{
	std::optional<::dcx::replay::writer> writer;
	::dcx::replay::game game{::dcx::replay::game::d1};
	std::string directory;
	std::string id;
	std::string started_iso;
	std::string started_unix;
	std::string mission;
	std::string mission_title;
	std::string mode;
	std::string level_sha256;
	unsigned level{};
	unsigned max_replays{};
	unsigned max_replay_mb{};
	clock_type::time_point started{};
	clock_type::time_point last_snapshot{};
	std::array<std::string, MAX_PLAYERS> names;
	std::array<bool, MAX_PLAYERS> joined{};
	std::array<::dcx::replay::player_sample, ::dcx::replay::max_players> last{};
	unsigned last_count{};
	std::array<uint32_t, 16> event_counts{};
	uint32_t kills{};
	uint32_t deaths{};
	uint32_t weapon_fires{};
	uint32_t doors{};
	uint32_t powerups{};
	uint32_t chats{};
	bool saw_player{};
	bool overflow_warned{};
};

recorder R;

uint32_t elapsed_ms()
{
	return static_cast<uint32_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
		clock_type::now() - R.started).count());
}

std::string json_escape(const std::string_view input)
{
	std::string out;
	out.reserve(input.size() + 8);
	for (const unsigned char c : input)
	{
		switch (c)
		{
			case '"': out += "\\\""; break;
			case '\\': out += "\\\\"; break;
			case '\b': out += "\\b"; break;
			case '\f': out += "\\f"; break;
			case '\n': out += "\\n"; break;
			case '\r': out += "\\r"; break;
			case '\t': out += "\\t"; break;
			default:
				if (c < 0x20)
				{
					char escaped[7];
					std::snprintf(escaped, sizeof(escaped), "\\u%04x", c);
					out += escaped;
				}
				else
					out.push_back(static_cast<char>(c));
		}
	}
	return out;
}

std::string iso_time(const std::time_t when)
{
	std::tm utc{};
#ifdef _WIN32
	gmtime_s(&utc, &when);
#else
	gmtime_r(&when, &utc);
#endif
	std::array<char, 32> buffer{};
	std::strftime(buffer.data(), buffer.size(), "%Y-%m-%dT%H:%M:%SZ", &utc);
	return buffer.data();
}

std::string numeric_string(const long long value)
{
	return std::to_string(value);
}

std::string replay_base(const std::string &path)
{
	const auto slash = path.find_last_of("/\\");
	return slash == std::string::npos ? path : path.substr(slash + 1);
}

::dcx::replay::map_geometry capture_map()
{
	::dcx::replay::map_geometry map;
	auto &LevelSharedVertexState = LevelSharedSegmentState.get_vertex_state();
	auto &Vertices = LevelSharedVertexState.get_vertices();
	auto &Segments = LevelSharedSegmentState.get_segments();
	map.vertices.reserve(Vertices.size());
	for (const auto &vertex : Vertices)
		map.vertices.push_back({vertex.x, vertex.y, vertex.z});
	map.segments.reserve(Segments.size());
	for (const auto &segment : Segments)
	{
		::dcx::replay::map_segment out{};
		for (unsigned i = 0; i != 8; ++i)
			out.verts[i] = static_cast<uint16_t>(segment.verts[static_cast<segment_relative_vertnum>(i)]);
		for (unsigned i = 0; i != 6; ++i)
			out.children[i] = static_cast<int16_t>(segment.children[static_cast<sidenum_t>(i)]);
		for (unsigned i = 0; i != 6; ++i)
		{
			const auto wall = segment.shared_segment::sides[static_cast<sidenum_t>(i)].wall_num;
			out.walls[i] = wall == wall_none ? 0xffffu : static_cast<uint16_t>(wall);
		}
		map.segments.push_back(out);
	}
	return map;
}

/* UTC timestamp plus a short stable suffix.  The mission digest keeps two
 * servers on the same level from producing the same name in the same second. */
std::string make_id()
{
	const auto now = std::time(nullptr);
	std::tm utc{};
#ifdef _WIN32
	gmtime_s(&utc, &now);
#else
	gmtime_r(&now, &utc);
#endif
	std::array<char, 32> stamp{};
	std::strftime(stamp.data(), stamp.size(), "%Y%m%dT%H%M%SZ", &utc);
	std::string suffix = R.level_sha256.empty() ? "00000000" : R.level_sha256.substr(0, 8);
	return std::string(stamp.data()) + "-" + (R.game == ::dcx::replay::game::d2 ? "d2" : "d1") +
		"-" + std::to_string(R.level) + "-" + suffix;
}

std::filesystem::path replay_path(const std::string &extension)
{
	return std::filesystem::path(R.directory) / (R.id + extension);
}

void write_file(const std::filesystem::path &path, const std::string_view bytes)
{
	std::ofstream file(path, std::ios::binary | std::ios::trunc);
	if (!file)
		return;
	file.write(bytes.data(), static_cast<std::streamsize>(bytes.size()));
}

void write_file(const std::filesystem::path &path, const std::span<const uint8_t> bytes)
{
	std::ofstream file(path, std::ios::binary | std::ios::trunc);
	if (!file)
		return;
	file.write(reinterpret_cast<const char *>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
}

struct library_entry
{
	std::string id;
	std::filesystem::path replay;
	std::filesystem::path metadata;
	std::uintmax_t replay_size{};
	std::uintmax_t metadata_size{};
	uint64_t started_ms{};
};

std::vector<library_entry> scan_library()
{
	std::vector<library_entry> entries;
	if (R.directory.empty())
		return entries;
	std::error_code error;
	std::filesystem::directory_iterator iterator(R.directory, error);
	if (error)
		return entries;
	for (const auto &entry : iterator)
	{
		if (!entry.is_regular_file(error) || entry.path().extension() != ".json")
			continue;
		library_entry item;
		item.metadata = entry.path();
		item.id = entry.path().stem().string();
		item.replay = std::filesystem::path(R.directory) / (item.id + ".dxr");
		if (!std::filesystem::is_regular_file(item.replay, error))
			continue;
		item.metadata_size = std::filesystem::file_size(item.metadata, error);
		if (error)
			continue;
		item.replay_size = std::filesystem::file_size(item.replay, error);
		if (error)
			continue;
		const auto modified = std::filesystem::last_write_time(item.replay, error);
		if (!error)
			item.started_ms = static_cast<uint64_t>(modified.time_since_epoch().count());
		entries.push_back(std::move(item));
	}
	return entries;
}

void apply_retention()
{
	if (!R.max_replays && !R.max_replay_mb)
		return;
	const auto entries = scan_library();
	std::vector<::dcx::replay::retention_entry> plan;
	plan.reserve(entries.size());
	for (const auto &entry : entries)
		plan.push_back({entry.id, entry.started_ms,
			static_cast<uint64_t>(entry.replay_size + entry.metadata_size)});
	const auto max_bytes = R.max_replay_mb ? static_cast<uint64_t>(R.max_replay_mb) << 20 : 0;
	const auto expired = ::dcx::replay::retention_expired(plan, R.max_replays, max_bytes);
	for (const auto &id : expired)
	{
		std::error_code error;
		std::filesystem::remove(std::filesystem::path(R.directory) / (id + ".dxr"), error);
		std::filesystem::remove(std::filesystem::path(R.directory) / (id + ".json"), error);
	}
}

::dcx::replay::player_sample sample_player(const unsigned pnum, const player &plr, const object &object)
{
	::dcx::replay::player_sample sample;
	sample.id = static_cast<uint8_t>(pnum);
	sample.flags = ::dcx::replay::player_playing;
	sample.team = ::dcx::replay::team_none;
	if (+(Game_mode & GM_TEAM))
		sample.team = multi_get_team_from_player(Netgame, pnum) == team_number::red
			? ::dcx::replay::team_red : ::dcx::replay::team_blue;
	const auto &player_info = object.ctype.player_info;
	if (+(player_info.powerup_flags & player_flag::cloaked))
		sample.flags |= ::dcx::replay::player_cloaked;
	if (+(player_info.powerup_flags & player_flag::invulnerable))
		sample.flags |= ::dcx::replay::player_invulnerable;
	if (plr.connected == player_connection_status::died_in_mine)
		sample.flags |= ::dcx::replay::player_dead;
	sample.shields = static_cast<int16_t>(std::clamp(f2ir(object.shields), -32768, 32767));
	sample.energy = static_cast<int16_t>(std::clamp(f2ir(player_info.energy), -32768, 32767));
	sample.score = player_info.mission.score;
	sample.kills = static_cast<uint16_t>(std::clamp<int>(player_info.net_kills_total, 0, 65535));
	sample.deaths = static_cast<uint16_t>(std::clamp<int>(player_info.net_killed_total, 0, 65535));
	sample.position = std::array<int32_t, 3>{{object.pos.x, object.pos.y, object.pos.z}};
	sample.forward = std::array<int32_t, 3>{{object.orient.fvec.x, object.orient.fvec.y, object.orient.fvec.z}};
	sample.up = std::array<int32_t, 3>{{object.orient.uvec.x, object.orient.uvec.y, object.orient.uvec.z}};
	sample.primary_weapon = static_cast<uint8_t>(static_cast<unsigned>(player_info.Primary_weapon.get_active()) & 0xff);
	sample.secondary_weapon = static_cast<uint8_t>(static_cast<unsigned>(player_info.Secondary_weapon.get_active()) & 0xff);
	sample.laser_level = static_cast<uint8_t>(static_cast<unsigned>(player_info.laser_level) & 0xff);
	return sample;
}

}	// anonymous namespace

bool replay_recording_active()
{
	return R.writer.has_value();
}

void replay_begin(const replay_begin_info &info)
{
	R = {};
	R.game = info.game_id;
	R.directory = info.directory;
	R.mission = info.mission;
	R.mission_title = info.mission_title;
	R.mode = info.mode;
	R.level_sha256 = info.level_sha256;
	R.level = info.level;
	R.max_replays = info.max_replays;
	R.max_replay_mb = info.max_replay_mb;
	R.started = clock_type::now();
	R.last_snapshot = R.started - std::chrono::seconds(1);
	const auto now = std::time(nullptr);
	R.started_iso = iso_time(now);
	R.started_unix = numeric_string(std::chrono::duration_cast<std::chrono::milliseconds>(
		std::chrono::system_clock::now().time_since_epoch()).count());
	R.id = make_id();
	std::error_code error;
	std::filesystem::create_directories(R.directory, error);
	if (error)
	{
		std::fprintf(stderr, "Replay directory %s is not writable: %s\n", R.directory.c_str(), error.message().c_str());
		return;
	}

	std::string header = "{\"id\":\"" + json_escape(R.id) + "\",\"game\":\"" +
		(R.game == ::dcx::replay::game::d2 ? "d2" : "d1") + "\",\"mission\":\"" +
		json_escape(R.mission) + "\",\"mission_title\":\"" + json_escape(R.mission_title) +
		"\",\"level\":" + std::to_string(R.level) + ",\"mode\":\"" + json_escape(R.mode) +
		"\",\"started_at\":\"" + R.started_iso + "\",\"level_sha256\":\"" +
		json_escape(R.level_sha256) + "\"}";
	::dcx::replay::limits limits;
	if (info.max_file_mb)
		limits.max_bytes = info.max_file_mb << 20;
	R.writer.emplace(R.game, header, limits);
	if (!R.writer->set_map(capture_map()))
	{
		R.writer.reset();
		return;
	}
}

void replay_frame()
{
	if (!R.writer)
		return;
	const auto now = clock_type::now();
	if (now - R.last_snapshot < std::chrono::milliseconds(100))
		return;
	R.last_snapshot = now;
	const auto time_ms = elapsed_ms();
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	std::vector<::dcx::replay::player_sample> samples;
	samples.reserve(MAX_PLAYERS);
	for (unsigned pnum = 0; pnum != N_players; ++pnum)
	{
		const auto &plr = *vcplayerptr(pnum);
		if (!player_connection_is_participant(plr.connected))
			continue;
		const auto object = vcobjptr.check_untrusted(plr.objnum);
		if (!object)
			continue;
		const auto &object_value = **object;
		if (object_value.type != object_type::OBJ_PLAYER && object_value.type != object_type::OBJ_GHOST)
			continue;
		samples.push_back(sample_player(pnum, plr, object_value));
		R.saw_player = true;
		const std::string callsign(static_cast<const char *>(plr.callsign));
		if (!R.joined[pnum] || R.names[pnum] != callsign)
		{
			R.names[pnum] = callsign;
			R.joined[pnum] = true;
			::dcx::replay::event join;
			join.type = ::dcx::replay::event_type::join;
			join.player = static_cast<uint8_t>(pnum);
			join.text = callsign;
			R.writer->add_event(time_ms, join);
			++R.event_counts[static_cast<unsigned>(::dcx::replay::event_type::join)];
		}
	}
	if (samples.empty())
		return;
	R.last_count = static_cast<unsigned>(std::min<std::size_t>(samples.size(), R.last.size()));
	std::copy_n(samples.begin(), R.last_count, R.last.begin());
	if (!R.writer->add_snapshot(time_ms, samples))
	{
		if (!R.overflow_warned)
		{
			std::fprintf(stderr, "Replay %s reached its size limit; the recording will be truncated\n", R.id.c_str());
			R.overflow_warned = true;
		}
	}
}

void replay_note_kill(const unsigned killer, const unsigned victim, const int detail)
{
	if (!R.writer)
		return;
	::dcx::replay::event e;
	e.type = killer == victim ? ::dcx::replay::event_type::suicide : ::dcx::replay::event_type::kill;
	e.player = static_cast<uint8_t>(killer == 0xffffu ? 0xff : killer);
	e.other = static_cast<uint8_t>(victim);
	e.detail = static_cast<int16_t>(std::clamp(detail, -32768, 32767));
	R.writer->add_event(elapsed_ms(), e);
	++R.kills;
	if (e.type == ::dcx::replay::event_type::suicide)
		++R.deaths;
}

void replay_note_weapon_fire(const unsigned player, const int weapon)
{
	if (!R.writer)
		return;
	::dcx::replay::event e;
	e.type = ::dcx::replay::event_type::weapon_fire;
	e.player = static_cast<uint8_t>(player);
	e.detail = static_cast<int16_t>(std::clamp(weapon, -32768, 32767));
	R.writer->add_event(elapsed_ms(), e);
	++R.weapon_fires;
}

void replay_note_door(const int segment, const int side)
{
	if (!R.writer)
		return;
	::dcx::replay::event e;
	e.type = ::dcx::replay::event_type::door;
	e.detail = static_cast<int16_t>(std::clamp(segment, 0, 32767));
	e.other = static_cast<uint8_t>(std::clamp(side, 0, 255));
	R.writer->add_event(elapsed_ms(), e);
	++R.doors;
}

void replay_note_powerup(const unsigned player, const int powerup)
{
	if (!R.writer)
		return;
	::dcx::replay::event e;
	e.type = ::dcx::replay::event_type::powerup;
	e.player = static_cast<uint8_t>(player);
	e.detail = static_cast<int16_t>(std::clamp(powerup, -32768, 32767));
	R.writer->add_event(elapsed_ms(), e);
	++R.powerups;
}

void replay_note_chat(const unsigned player, const char *const text)
{
	if (!R.writer || !text)
		return;
	const auto length = std::min<std::size_t>(std::strlen(text), ::dcx::replay::max_event_text);
	::dcx::replay::event e;
	e.type = ::dcx::replay::event_type::chat;
	e.player = static_cast<uint8_t>(player);
	e.text.assign(text, length);
	R.writer->add_event(elapsed_ms(), e);
	++R.chats;
}

void replay_finish(const char *const reason)
{
	if (!R.writer)
		return;
	const auto duration = elapsed_ms();
	::dcx::replay::event end;
	end.type = ::dcx::replay::event_type::level_end;
	if (reason)
		end.text = reason;
	R.writer->add_event(duration, end);
	const bool truncated = R.writer->bad();
	auto bytes = R.writer->finish(duration);
	R.writer.reset();
	if (bytes.empty() || !R.saw_player)
		return;

	::dcx::sha256::hasher hash;
	hash.update(std::span{bytes});
	const auto digest = ::dcx::replay::hex_digest(hash.finish());
	const auto replay_file = replay_path(".dxr");
	const auto metadata_path = replay_path(".json");
	write_file(replay_file, std::span<const uint8_t>{bytes.data(), bytes.size()});

	std::string players = "[";
	for (unsigned i = 0; i != R.last_count; ++i)
	{
		const auto &sample = R.last[i];
		if (sample.id >= R.names.size())
			continue;
		if (!players.empty() && players.back() != '[')
			players += ",";
		const auto &name = R.names[sample.id];
		std::string team = "null";
		if (sample.team == ::dcx::replay::team_red)
			team = "\"red\"";
		else if (sample.team == ::dcx::replay::team_blue)
			team = "\"blue\"";
		players += "{\"pnum\":" + std::to_string(sample.id) + ",\"callsign\":\"" +
			json_escape(name) + "\",\"score\":" + std::to_string(sample.score) +
			",\"kills\":" + std::to_string(sample.kills) + ",\"deaths\":" +
			std::to_string(sample.deaths) + ",\"team\":" + team + "}";
	}
	players += "]";

	std::string metadata = "{\"id\":\"" + json_escape(R.id) + "\",\"game\":\"" +
		(R.game == ::dcx::replay::game::d2 ? "d2" : "d1") + "\",\"mission\":\"" +
		json_escape(R.mission) + "\",\"mission_title\":\"" + json_escape(R.mission_title) +
		"\",\"level\":" + std::to_string(R.level) + ",\"mode\":\"" + json_escape(R.mode) +
		"\",\"started_at\":\"" + R.started_iso + "\",\"started_unix_ms\":" + R.started_unix +
		",\"duration_ms\":" + std::to_string(duration) + ",\"level_sha256\":\"" +
		json_escape(R.level_sha256) + "\",\"end_reason\":\"" + json_escape(reason ? reason : "") +
		"\",\"truncated\":" + (truncated ? "true" : "false") +
		",\"players\":" + players + ",\"scoreboard\":" + players +
		",\"event_counts\":{\"kills\":" + std::to_string(R.kills) + ",\"deaths\":" +
		std::to_string(R.deaths) + ",\"weapons\":" + std::to_string(R.weapon_fires) +
		",\"doors\":" + std::to_string(R.doors) + ",\"powerups\":" + std::to_string(R.powerups) +
		",\"chat\":" + std::to_string(R.chats) + "},\"replay\":{\"file\":\"" +
		json_escape(R.id) + ".dxr\",\"size\":" + std::to_string(bytes.size()) +
		",\"sha256\":\"" + digest + "\"}}";
	write_file(metadata_path, metadata);
	apply_retention();
	std::printf("Replay written: %s (%zu bytes, %s)\n", replay_base(replay_file.string()).c_str(),
		bytes.size(), digest.c_str());
}

unsigned replay_library_count()
{
	return static_cast<unsigned>(scan_library().size());
}

unsigned long long replay_library_bytes()
{
	unsigned long long total = 0;
	for (const auto &entry : scan_library())
		total += entry.replay_size + entry.metadata_size;
	return total;
}

}
#endif
