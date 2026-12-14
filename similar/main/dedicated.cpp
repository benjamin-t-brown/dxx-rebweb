/*
 * This file is part of the DXX-Rebirth project.  See COPYING.txt.
 */
#include "dxxsconf.h"
#include "dedicated.h"
#include "dedicated_config.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cctype>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <limits>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#ifndef _WIN32
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#endif

#include "admin_rpc.h"
#include "args.h"
#include "bm.h"
#include "config.h"
#include "d_levelstate.h"
#include "dedicated_match_over.h"
#include "multi_team.h"
#include "endlevel.h"
#include "game.h"
#include "mapvote.h"
#include "gameseq.h"
#include "inferno.h"
#include "mission.h"
#include "net_transport.h"
#include "net_udp.h"
#include "net_udp_v17.h"
#include "net_anticheat.h"
#include "palette.h"
#include "physfs_list.h"
#include "physfsx.h"
#include "player.h"
#include "replay.h"
#include "strutil.h"
#include "text.h"
#include "timer.h"

namespace dsx {
namespace {
using clock = std::chrono::steady_clock;
using namespace std::chrono_literals;

volatile std::sig_atomic_t stop_requested = 0;
bool intermission_requested = false;

void stop_server(int)
{
	stop_requested = 1;
}

struct server_config
{
	std::string name = "Descent Dedicated";
	network_game_type mode = network_game_type::anarchy;
	std::vector<std::string> mission_pool;
	unsigned max_players = MAX_PLAYABLE_PLAYERS;
	/* Spectating is parked (P7-13).  Always 0; see set_rules and the loader. */
	unsigned max_spectators = 0;
	unsigned pps = 20;
	unsigned playtime = 0;
	unsigned kill_goal = 0;
	unsigned intermission = 3;
	unsigned start_level = 1;
	unsigned vote_time = 20;
	::dcx::mapvote::config mapvote;
	uint16_t udp_port = UDP_PORT_DEFAULT;
	/* Empty binds the wildcard.  Tests and loopback-only rooms set a literal. */
	std::string udp_bind_address;
	bool shareware = true;
	/* Public always-active servers stay clean by pruning stale disconnected
	 * slots.  Private/player-created rooms retain them as greyed-out entries.
	 */
	bool visibility_public = true;
	bool prune_disconnected_players = true;
	unsigned reconnect_grace_seconds = 45;
	/* New players may enter a live match.  When false, a newcomer waits for
	 * the next round; a retained slot may still be reclaimed by its owner.
	 */
	bool allow_join_in_progress = true;
	bool team_damage = true;
	bool reactor_invincible = false;
	/* The process serves exactly one match.  When the match ends (or its last
	 * player leaves) the engine writes state_dir/final.json and exits; the
	 * gateway treats the exit as "game over" and spawns a fresh process for
	 * the next match.  Standalone rotating servers leave this off.
	 */
	bool single_session = false;
	/* Single-session only: when no player has joined this long after the process
	 * started, the engine exits without a result.  The engine decides this itself,
	 * serialized with admitting a first player, so an expiry cannot cut a match that
	 * has just begun.  0 waits forever. */
	unsigned startup_grace_seconds = 0;
	unsigned start_hold_seconds = 8;
	/* Single-session only: how long the frozen match stays up, with the result
	 * shown to every pilot, before the engine finishes.  Tests shorten it. */
	unsigned match_over_hold_ms = static_cast<unsigned>(::dcx::dedicated_match_over_hold_ms);
	/* Gateway identities whose owners the host admitted before the round
	 * started.  They may complete a first join after the first player spawned.
	 */
	std::vector<uint64_t> join_roster;
	std::vector<uint64_t> start_hold_roster;
	std::string admin_socket;
	std::string admin_rpc_socket;
	uint16_t admin_rpc_port = 0;
	std::string gateway_ipc_socket;
	uint16_t gateway_ipc_port = 0;
	std::string admin_password;
	std::string state_dir;
	/* Automatic match replay recording.  Replays are written as a bounded,
	 * rotated library of .dxr files with a JSON metadata sidecar. */
	bool replays_enabled = true;
	std::string replay_dir = "replays";
	unsigned max_replays = 64;
	unsigned max_replay_mb = 512;
	unsigned max_replay_file_mb = 32;
	::dcx::anticheat::server_settings anticheat;
};

std::optional<network_game_type> mode_from_name(const std::string_view mode)
{
	if (mode == "anarchy")
		return network_game_type::anarchy;
	if (mode == "team_anarchy")
		return network_game_type::team_anarchy;
	if (mode == "robot_anarchy")
		return network_game_type::robot_anarchy;
	if (mode == "cooperative")
		return network_game_type::cooperative;
	if (mode == "bounty")
		return network_game_type::bounty;
#if DXX_BUILD_DESCENT == 2
	if (mode == "capture_flag")
		return network_game_type::capture_flag;
#endif
	return std::nullopt;
}

const char *mode_name(const network_game_type mode)
{
	switch (mode)
	{
		case network_game_type::team_anarchy: return "team_anarchy";
		case network_game_type::robot_anarchy: return "robot_anarchy";
		case network_game_type::cooperative: return "cooperative";
		case network_game_type::bounty: return "bounty";
#if DXX_BUILD_DESCENT == 2
		case network_game_type::capture_flag: return "capture_flag";
#endif
		default: return "anarchy";
	}
}

server_config read_config(const std::string &path)
{
	server_config config;
	if (path.empty())
		return config;
	std::ifstream file(path, std::ios::binary);
	if (!file)
		throw std::runtime_error("Cannot open server config " + path);

	Json::CharReaderBuilder reader;
	Json::CharReaderBuilder::strictMode(&reader.settings_);
	Json::Value root;
	std::string error;
	if (!Json::parseFromStream(reader, file, &root, &error) || !root.isObject())
		throw std::runtime_error("Invalid server config " + path + ": " + error);

	const auto double_value = [&](const char *key, const double fallback) {
		if (!root.isMember(key))
			return fallback;
		const auto &value = root[key];
		if (!value.isNumeric() || value.asDouble() <= 0.0 || value.asDouble() > 1.0)
			throw std::runtime_error(std::string(key) + " must be a number in (0, 1]");
		return value.asDouble();
	};
	const auto bool_value = [&](const char *key, const bool fallback) {
		return read_dedicated_config_bool(root, key, fallback);
	};
	const auto string_value = [&](const char *key, const std::string &fallback) {
		if (!root.isMember(key))
			return fallback;
		const auto &value = root[key];
		if (!value.isString() || value.asString().find('\0') != std::string::npos)
			throw std::runtime_error(std::string(key) + " must be a string");
		return value.asString();
	};
	const auto unsigned_value = [&](const char *key, const unsigned fallback, const unsigned low, const unsigned high) {
		if (!root.isMember(key))
			return fallback;
		const auto &value = root[key];
		if (value.type() == Json::realValue || !value.isUInt() || value.asUInt() < low || value.asUInt() > high)
			throw std::runtime_error(std::string(key) + " must be an integer in " + std::to_string(low) + ".." + std::to_string(high));
		return value.asUInt();
	};

	config.name = string_value("game_name", config.name);
	if (!udp_packet::valid_display_text(config.name, NETGAME_NAME_LEN))
		throw std::runtime_error("game_name must be 1 to " + std::to_string(NETGAME_NAME_LEN) + " printable ASCII characters");

	const auto mode = string_value("mode", "anarchy");
	if (const auto parsed = mode_from_name(mode))
		config.mode = *parsed;
	else
		throw std::runtime_error("Unsupported server mode " + mode);

	const auto data_mode = string_value("data_mode", "shareware");
	if (data_mode != "shareware" && data_mode != "retail")
		throw std::runtime_error("data_mode must be shareware or retail");
	config.shareware = data_mode == "shareware";

	const auto visibility = string_value("visibility", "public");
	if (visibility != "public" && visibility != "private")
		throw std::runtime_error("visibility must be public or private");
	config.visibility_public = visibility == "public";
	config.prune_disconnected_players = bool_value("prune_disconnected_players", config.visibility_public);
	config.reconnect_grace_seconds = unsigned_value("reconnect_grace_seconds", config.reconnect_grace_seconds, 0, 600);
	config.allow_join_in_progress = bool_value("allow_join_in_progress", config.allow_join_in_progress);
	config.team_damage = bool_value("team_damage", config.team_damage);
	config.reactor_invincible = bool_value("reactor_invincible", config.reactor_invincible);
	config.single_session = bool_value("single_session", config.single_session);
	config.startup_grace_seconds = unsigned_value("startup_grace_sec", config.startup_grace_seconds, 0, 86400);
	config.start_hold_seconds = unsigned_value("start_hold_seconds", config.start_hold_seconds, 0, 60);
	config.match_over_hold_ms = unsigned_value("match_over_hold_ms", config.match_over_hold_ms, 0, 60000);
	// Gateway identities are hexadecimal tokens. The hold roster can omit
	// admission aliases and identify only the seats in the starting lobby.
	const auto read_roster = [&](const char *key, std::vector<uint64_t> &out) {
		if (!root.isMember(key))
			return;
		const auto &roster = root[key];
		if (!roster.isArray() || roster.size() > 256)
			throw std::runtime_error(std::string(key) + " must be an array of at most 256 identity strings");
		for (const auto &entry : roster)
		{
			if (!entry.isString())
				throw std::runtime_error(std::string(key) + " entries must be nonempty identity strings");
			const auto identity = entry.asString();
			char *end = nullptr;
			errno = 0;
			const auto value = std::strtoull(identity.c_str(), &end, 16);
			if (identity.empty() || identity.front() == '-' || end != identity.data() + identity.size() || errno == ERANGE || !value)
				throw std::runtime_error(std::string(key) + " entries must be hexadecimal 64-bit identities");
			out.push_back(static_cast<uint64_t>(value));
		}
	};
	read_roster("join_roster", config.join_roster);
	if (root.isMember("start_hold_roster"))
		read_roster("start_hold_roster", config.start_hold_roster);
	else
		config.start_hold_roster = config.join_roster;

	config.max_players = unsigned_value("max_players", config.max_players, 1, MAX_PLAYABLE_PLAYERS);
	/* Spectating is parked (P7-13): the only accepted value is integer 0.
	 * isUInt() also accepts a real value such as 0.0, so reject real numbers
	 * before the zero check. */
	if (root.isMember("max_spectators"))
	{
		const auto &spectators = root["max_spectators"];
		if (spectators.type() == Json::realValue || !spectators.isUInt() || spectators.asUInt() != 0)
			throw std::runtime_error("max_spectators must be 0: spectating is disabled");
	}
	config.pps = unsigned_value("pps", config.pps, MIN_PPS, MAX_PPS);
	config.playtime = unsigned_value("playtime_seconds", config.playtime, 0, std::numeric_limits<fix>::max() / F1_0);
	config.kill_goal = unsigned_value("kill_goal", config.kill_goal, 0, std::numeric_limits<int16_t>::max());
	config.intermission = unsigned_value("intermission_seconds", config.intermission, 1, 120);
	config.start_level = unsigned_value("start_level", config.start_level, 1, std::numeric_limits<int16_t>::max());
	// "vote_seconds" is the former name of intermission_vote_sec.
	config.vote_time = unsigned_value("vote_seconds", config.vote_time, 0, 120);
	config.vote_time = unsigned_value("intermission_vote_sec", config.vote_time, 0, 120);
	config.mapvote.intermission_vote_sec = config.vote_time;
	config.mapvote.vote_options_count = unsigned_value("vote_options_count", config.mapvote.vote_options_count, 1, ::dcx::mapvote::max_ballot_options);
	config.mapvote.exclude_recent_maps = unsigned_value("exclude_recent_maps", config.mapvote.exclude_recent_maps, 0, 64);
	config.mapvote.rtv_threshold = double_value("rtv_threshold", config.mapvote.rtv_threshold);
	config.mapvote.early_lock_threshold = double_value("early_lock_threshold", config.mapvote.early_lock_threshold);
	if (root.isMember("allow_extend_current"))
	{
		if (!root["allow_extend_current"].isBool())
			throw std::runtime_error("allow_extend_current must be a boolean");
		config.mapvote.allow_extend_current = root["allow_extend_current"].asBool();
	}
	config.udp_port = static_cast<uint16_t>(unsigned_value("udp_port", config.udp_port, 1, UINT16_MAX));
	config.udp_bind_address = string_value("udp_bind_address", {});
	if (!::dcx::net_transport::valid_udp_bind_address(config.udp_bind_address))
		throw std::runtime_error("udp_bind_address must be empty or an IPv4/IPv6 address literal");
	config.admin_socket = string_value("admin_socket_path", {});
	config.admin_rpc_socket = string_value("admin_rpc_socket", {});
	config.admin_rpc_port = static_cast<uint16_t>(unsigned_value("admin_rpc_port", 0, 0, UINT16_MAX));
	config.gateway_ipc_socket = string_value("gateway_ipc_socket", {});
	config.gateway_ipc_port = static_cast<uint16_t>(unsigned_value("gateway_ipc_port", 0, 0, UINT16_MAX));
	config.admin_password = string_value("admin_password", {});
	config.state_dir = string_value("state_dir", {});
	config.replays_enabled = bool_value("replays_enabled", config.replays_enabled);
	config.replay_dir = string_value("replay_dir", config.replay_dir);
	config.max_replays = unsigned_value("max_replays", config.max_replays, 0, 100000);
	config.max_replay_mb = unsigned_value("max_replay_mb", config.max_replay_mb, 0, 1u << 20);
	config.max_replay_file_mb = unsigned_value("max_replay_file_mb", config.max_replay_file_mb, 1, 1024);
	if (config.replays_enabled && config.replay_dir.empty())
		throw std::runtime_error("replay_dir must not be empty when replays are enabled");
	if (root.isMember("anticheat"))
	{
		const auto &ac = root["anticheat"];
		if (!ac.isObject())
			throw std::runtime_error("anticheat must be an object");
		const auto ac_bool = [&](const char *key, const bool fallback) {
			if (!ac.isMember(key))
				return fallback;
			const auto &value = ac[key];
			if (!value.isBool())
				throw std::runtime_error(std::string("anticheat.") + key + " must be a boolean");
			return value.asBool();
		};
		const auto ac_number = [&](const char *key, const double fallback, const double low, const double high) {
			if (!ac.isMember(key))
				return fallback;
			const auto &value = ac[key];
			if (!value.isNumeric() || value.asDouble() < low || value.asDouble() > high)
				throw std::runtime_error(std::string("anticheat.") + key + " must be a number in " + std::to_string(low) + ".." + std::to_string(high));
			return value.asDouble();
		};
		const auto ac_uint = [&](const char *key, const unsigned fallback, const unsigned high) {
			if (!ac.isMember(key))
				return fallback;
			const auto &value = ac[key];
			if (value.type() == Json::realValue || !value.isUInt() || value.asUInt() > high)
				throw std::runtime_error(std::string("anticheat.") + key + " must be an integer in 0.." + std::to_string(high));
			return value.asUInt();
		};
		auto &s = config.anticheat;
		s.enabled = ac_bool("enabled", s.enabled);
		s.enforce = ac_bool("enforce", s.enforce);
		s.auto_kick = ac_bool("auto_kick", s.auto_kick);
		s.movement.max_speed = ac_number("max_speed", s.movement.max_speed, 50.0, 5000.0);
		s.movement.max_sample_gap = ac_number("max_sample_gap", s.movement.max_sample_gap, 0.1, 5.0);
		s.movement.wall_clip_margin = ac_number("wall_clip_margin", s.movement.wall_clip_margin, 0.0, 100.0);
		s.hitreg.damage_per_strike = ac_number("hit_damage_threshold", s.hitreg.damage_per_strike, 50.0, 100000.0);
		s.fire_interval_scale = ac_number("fire_interval_scale", s.fire_interval_scale, 0.05, 2.0);
		s.strikes.warn_threshold = ac_uint("warn_threshold", s.strikes.warn_threshold, 1000);
		s.strikes.kick_threshold = ac_uint("kick_threshold", s.strikes.kick_threshold, 1000);
		s.strikes.decay_seconds = ac_number("decay_seconds", s.strikes.decay_seconds, 1.0, 3600.0);
		if (s.strikes.warn_threshold && s.strikes.kick_threshold && s.strikes.kick_threshold < s.strikes.warn_threshold)
			throw std::runtime_error("anticheat.kick_threshold must be at least anticheat.warn_threshold");
	}
	if (root.isMember("mission_pool"))
	{
		const auto &pool = root["mission_pool"];
		if (!pool.isArray() || pool.empty())
			throw std::runtime_error("mission_pool must be a nonempty array of mission names");
		for (const auto &entry : pool)
		{
			if (!entry.isString() || entry.asString().empty() || entry.asString().find('\0') != std::string::npos)
				throw std::runtime_error("mission_pool entries must be nonempty strings");
			config.mission_pool.push_back(entry.asString());
		}
	}
	return config;
}

enum class admin_command
{
	none,
	next,
	vote,
};

class admin_socket
{
#ifndef _WIN32
	int fd = -1;
	std::string path;
#endif
public:
	explicit admin_socket(const std::string &name)
	{
		if (name.empty())
			return;
#ifdef _WIN32
		throw std::runtime_error("admin_socket_path requires a Unix server");
#else
		sockaddr_un address{};
		if (name.size() >= sizeof(address.sun_path))
			throw std::runtime_error("admin_socket_path is too long");
		address.sun_family = AF_UNIX;
		name.copy(address.sun_path, name.size());
		path = name;
		fd = socket(AF_UNIX, SOCK_DGRAM, 0);
		if (fd < 0)
			throw std::runtime_error("Cannot open the dedicated admin socket");
		// Permit commands from the server account. Restrict the socket at bind
		// time so there is no interval with broader permissions.
		const auto mask = umask(0077);
		const auto result = bind(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address));
		umask(mask);
		if (result != 0)
		{
			close(fd);
			throw std::runtime_error("Cannot bind admin_socket_path " + name);
		}
#endif
	}

	admin_socket(const admin_socket &) = delete;
	admin_socket &operator=(const admin_socket &) = delete;

	~admin_socket()
	{
#ifndef _WIN32
		if (fd >= 0)
		{
			close(fd);
			unlink(path.c_str());
		}
#endif
	}

	int descriptor() const
	{
#ifndef _WIN32
		return fd;
#else
		return -1;
#endif
	}

	admin_command read_command() const
	{
		auto pending = admin_command::none;
#ifndef _WIN32
		if (fd >= 0)
		{
			std::array<char, 16> buf;
			for (unsigned budget = 0; budget != 16; ++budget)
			{
				const auto size = recv(fd, buf.data(), buf.size(), MSG_DONTWAIT);
				if (size < 0)
					break;
				const std::string_view command(buf.data(), size);
				if (command == "next" || command == "next\n")
					pending = admin_command::next;
				else if (pending == admin_command::none && (command == "vote" || command == "vote\n"))
					pending = admin_command::vote;
			}
		}
#endif
		return pending;
	}
};

struct rotation_level
{
	std::string mission_path;
	std::string slug;
	std::string title;
	int level;
};

const char *load_server_mission(const std::string &path)
{
	mission_entry_predicate predicate{};
	predicate.filesystem_name = path.c_str();
#if DXX_BUILD_DESCENT == 1
	if (path == "descent")
		predicate.filesystem_name = D1_MISSION_FILENAME;
#endif
	return load_mission_by_name(predicate, mission_name_type::guess);
}

bool matches_shareware(const descent_hog_size size)
{
#if DXX_BUILD_DESCENT == 1
	return size == descent_hog_size::pc_shareware_v14 || size == descent_hog_size::pc_shareware_v10 ||
		size == descent_hog_size::mac_shareware;
#else
	return size == descent_hog_size::d2_shareware || size == descent_hog_size::d2_mac_shareware;
#endif
}

bool supported_level_file(const std::string &path, const char *const name, const bool shareware, const descent_hog_size base_size)
{
	auto file = PHYSFSX_openReadBuffered(name).first;
	if (!file)
	{
		auto local = path.substr(0, path.find_last_of('/') + 1) + name;
		file = PHYSFSX_openReadBuffered_updateCase(local.data()).first;
	}
	if (!file || PHYSFS_fileLength(file) <= 20)
		return false;
	std::array<uint32_t, 4> header;
	if (PHYSFS_readBytes(file, header.data(), sizeof(header)) != sizeof(header))
		return false;
	const auto version = INTEL_INT(header[1]);
	const auto mine = INTEL_INT(header[2]);
	const auto game = INTEL_INT(header[3]);
	if (INTEL_INT(header[0]) != 0x504c564c || mine < 16 || game <= mine ||
		std::cmp_greater_equal(game, PHYSFS_fileLength(file)))
		return false;
	if (!shareware)
		return true;

	const auto extension = std::strrchr(name, '.');
	if (!extension)
		return false;
#if DXX_BUILD_DESCENT == 1
	return version == 1 && (!d_stricmp(extension, ".sdl") ||
		(base_size == descent_hog_size::mac_shareware && !d_stricmp(extension, ".rdl")));
#else
	if (!(version == 5 && !d_stricmp(extension, ".sl2")) &&
		!(base_size == descent_hog_size::d2_mac_shareware && version >= 2 && version <= 5 && !d_stricmp(extension, ".rl2")))
		return false;
	// The shareware PIG supplies the textures for GROUPA. The palette name
	// follows the offsets, and pre-v5 levels also carry a four-byte field.
	if (version < 5 && !PHYSFS_seek(file, sizeof(header) + sizeof(uint32_t)))
		return false;
	PHYSFSX_gets_line_t<FILENAME_LEN> palette;
	return PHYSFSX_fgets(palette, file) && PHYSFS_tell(file) <= mine &&
		!d_stricmp(palette.line().data(), "groupa.256");
#endif
}

/* The mission.cpp descriptor parser helpers, repeated here for the catalog
 * scan (mission.cpp keeps them private). */
bool descriptor_token(const char *line, const char *const token)
{
	return d_strnicmp(line, token, std::strlen(token)) == 0;
}

const char *descriptor_value(const char *line)
{
	const auto equals = std::strchr(line, '=');
	if (!equals)
		return nullptr;
	auto value = equals + 1;
	while (std::isspace(static_cast<unsigned char>(*value)))
		++value;
	return *value ? value : nullptr;
}

/* Append every compatible level of the mission currently in Current_mission.
 * Empty when the mission is not playable with this configuration.
 */
bool append_loaded_mission_levels(const server_config &config, const descent_hog_size base_size,
	const std::string &mission_path, std::vector<rotation_level> &out)
{
	const auto &mission = *Current_mission;
	std::string slug = &*mission.filename;
	if (slug.empty())
		slug = "descent";
	std::transform(slug.begin(), slug.end(), slug.begin(), [](const unsigned char c) { return static_cast<char>(std::tolower(c)); });
#if DXX_BUILD_DESCENT == 2
	if (config.shareware && mission.descent_version != Mission::descent_version_type::descent2)
	{
		std::fprintf(stderr, "Skipping mission %s: requires game data outside D2 shareware\n", mission_path.c_str());
		return false;
	}
#endif
	if (!udp_packet::valid_mission_slug(slug) ||
		(config.mode == network_game_type::cooperative && ANARCHY_ONLY_MISSION))
	{
		std::fprintf(stderr, "Skipping mission %s: incompatible mission name or game mode\n", mission_path.c_str());
		return false;
	}
	bool any = false;
	for (int level = 1; level <= mission.last_level; ++level)
	{
		const char *name = mission.level_names[level - 1];
		if (!supported_level_file(mission.path, name, config.shareware, base_size))
		{
			std::fprintf(stderr, "Skipping %s level %d (%s): %s\n", mission_path.c_str(), level, name,
				config.shareware ? "missing or incompatible with shareware data" : "missing or invalid level file");
			continue;
		}
		out.push_back({mission_path, slug, mission.mission_name.data(), level});
		any = true;
	}
	return any;
}

/* The startup rotation: the configured mission_pool, loaded and validated. */
std::vector<rotation_level> scan_rotation(server_config &config, const descent_hog_size base_size)
{
	if (config.mission_pool.empty())
	{
#if DXX_BUILD_DESCENT == 1
		config.mission_pool.emplace_back("descent");
#else
		config.mission_pool.emplace_back(config.shareware ? "d2demo" : "d2");
#endif
	}

	std::vector<rotation_level> rotation;
	for (const auto &path : config.mission_pool)
	{
		Current_mission.reset();
		if (const auto error = load_server_mission(path))
		{
			std::fprintf(stderr, "Skipping mission %s: %s\n", path.c_str(), error);
			continue;
		}
		append_loaded_mission_levels(config, base_size, path, rotation);
	}
	Current_mission.reset();
	if (rotation.empty())
		throw std::runtime_error("No compatible levels in mission_pool");
	return rotation;
}

/* One mission descriptor found under the PHYSFS missions/ tree.  The catalog
 * scan reads only the small text descriptor, not the mission HOG/HAM: a
 * 200-map catalog must not load every mission's robots and sounds at startup.
 */
struct catalog_mission
{
	std::string path;	// relative to the PHYSFS root, without the extension
	std::string slug;
	std::string title;
	std::vector<std::string> level_names;
	bool anarchy_only = false;
	bool descent2 = false;
};

bool descriptor_extension(const char *name, bool &descent2)
{
	const auto extension = std::strrchr(name, '.');
	if (!extension)
		return false;
	if (!d_stricmp(extension, ".mn2"))
	{
		descent2 = true;
		return true;
	}
	descent2 = false;
	return !d_stricmp(extension, ".msn");
}

bool parse_catalog_descriptor(const std::string &filename, catalog_mission &info)
{
	std::string mutable_name = filename;
	auto &&[file, error] = PHYSFSX_openReadBuffered_updateCase(mutable_name.data());
	if (!file)
		return false;
	PHYSFSX_gets_line_t<PATH_MAX> buf;
	bool first = true;
	bool have_name = false;
	unsigned remaining = 0;
	while (PHYSFSX_fgets(buf, file))
	{
		const char *const line = buf.line().data();
		if (first)
		{
			first = false;
			/* Only .mn2 missions may use the extended name keys; a .msn
			 * mission is Descent 1 data and D2X ignores them too. */
			for (const char *const key : {"name", "xname", "zname", "!name"})
			{
				if (!info.descent2 && std::strcmp(key, "name"))
					continue;
				if (!descriptor_token(line, key))
					continue;
				if (const auto value = descriptor_value(line))
				{
					for (const char *p = value; *p; ++p)
					{
						const auto c = static_cast<unsigned char>(*p);
						if (c >= 0x20 && c < 0x7f)
							info.title.push_back(static_cast<char>(c));
					}
					while (!info.title.empty() && info.title.back() == ' ')
						info.title.pop_back();
					have_name = !info.title.empty();
				}
				break;
			}
			if (!have_name)
				return false;
			continue;
		}
		if (remaining)
		{
			std::string name;
			for (const char *p = line; *p && !std::isspace(static_cast<unsigned char>(*p)); ++p)
				name.push_back(*p);
			/* d_fname holds 12 characters.  The engine stops reading names
			 * at the first one it cannot store. */
			if (name.empty() || name.size() > FILENAME_LEN - 1)
				break;
			info.level_names.push_back(std::move(name));
			--remaining;
			continue;
		}
		if (descriptor_token(line, "type"))
		{
			if (const auto value = descriptor_value(line); value && descriptor_token(value, "anarchy"))
				info.anarchy_only = true;
			continue;
		}
		if (!descriptor_token(line, "num_levels"))
			continue;
		const auto value = descriptor_value(line);
		if (!value)
			continue;
		char *end = nullptr;
		const auto count = std::strtoul(value, &end, 10);
		if (end == value)
			continue;
		while (*end && std::isspace(static_cast<unsigned char>(*end)))
			++end;
		if (*end && *end != ';')
			continue;
		if (count > MAX_LEVELS_PER_MISSION)
			continue;
		info.level_names.clear();
		remaining = static_cast<unsigned>(count);
	}
	file.reset();
	return !info.level_names.empty();
}

void scan_catalog_dir(std::vector<catalog_mission> &found, const std::string &dir, const unsigned depth)
{
	if (depth > 4)
		return;
	const ::dcx::PHYSFSX_uncounted_list entries{PHYSFS_enumerateFiles(dir.c_str())};
	if (!entries)
		return;
	for (const char *const entry : entries)
	{
		if (!entry || !*entry || !std::strcmp(entry, ".") || !std::strcmp(entry, ".."))
			continue;
		std::string full = dir + "/" + entry;
		if (PHYSFS_Stat stat{}; PHYSFS_stat(full.c_str(), &stat) && stat.filetype == PHYSFS_FILETYPE_DIRECTORY)
		{
			scan_catalog_dir(found, std::move(full), depth + 1);
			continue;
		}
		bool descent2 = false;
		if (!descriptor_extension(entry, descent2))
			continue;
#if DXX_BUILD_DESCENT == 1
		/* D1X-Rebirth cannot play a Descent 2 mission. */
		if (descent2)
			continue;
#endif
		const auto extension = std::strrchr(entry, '.');
		const std::size_t basename_length = static_cast<std::size_t>(extension - entry);
		std::string slug(entry, basename_length);
		std::transform(slug.begin(), slug.end(), slug.begin(), [](const unsigned char c) { return static_cast<char>(std::tolower(c)); });
		if (!udp_packet::valid_mission_slug(slug) || slug == "descent" || slug == "d2" || slug == "d2demo")
			continue;
		/* Drop the extension, keeping the path relative to the PHYSFS root. */
		full.erase(full.size() - std::strlen(extension));
		catalog_mission mission;
		mission.path = full;
		mission.slug = slug;
		mission.descent2 = descent2;
		if (!parse_catalog_descriptor(full + extension, mission))
			continue;
		if (mission.title.empty())
			mission.title = slug;
		found.push_back(std::move(mission));
	}
}

/* All missions PHYSFS can see, including the built-in campaigns.  `all` keeps
 * one entry per playable level; it is sorted by mission slug so the admin map
 * list groups a multi-level mission together.
 */
std::vector<rotation_level> scan_catalog(server_config &config, const descent_hog_size base_size)
{
	std::vector<catalog_mission> descriptors;
	scan_catalog_dir(descriptors, MISSION_DIR, 0);

	std::vector<rotation_level> all;
	for (const auto &mission : descriptors)
	{
		if (config.mode == network_game_type::cooperative && mission.anarchy_only)
			continue;
		/* A mission HOG holds its level files.  Mount it for the validation
		 * (reading only its directory is far cheaper than loading the mission,
		 * its HAM and sounds) and unmount it afterwards. */
		bool mounted = false;
		std::string hog = mission.path + ".hog";
		std::array<char, PATH_MAX> mounted_path{};
		if (PHYSFSX_exists_ignorecase(hog.data()))
		{
			std::string rel = hog;
			mounted = PHYSFSX_addRelToSearchPath(rel.data(), mounted_path, physfs_search_path::prepend) == PHYSFS_ERR_OK;
		}
		for (std::size_t i = 0; i < mission.level_names.size(); ++i)
		{
			const auto &name = mission.level_names[i];
			if (!supported_level_file(mission.path, name.c_str(), config.shareware, base_size))
				continue;
			/* `path` is the mission path, not the level path. */
			all.push_back({mission.path, mission.slug, mission.title, static_cast<int>(i + 1)});
		}
		if (mounted)
		{
			std::string rel = hog;
			PHYSFSX_removeRelFromSearchPath(rel.data());
		}
	}

	/* Built-in campaigns are not text descriptors under missions/. */
	const auto add_builtin = [&](const char *const path) {
		Current_mission.reset();
		if (load_server_mission(path))
			return;
		append_loaded_mission_levels(config, base_size, path, all);
	};
#if DXX_BUILD_DESCENT == 1
	add_builtin("descent");
#else
	add_builtin(config.shareware ? "d2demo" : "d2");
	add_builtin("descent");	// D2X can emulate Descent 1 when descent.hog is present
#endif
	Current_mission.reset();

	/* A configured mission_pool entry may be mounted outside missions/ (the
	 * built-in campaigns above excepted); keep its known-good levels too. */
	return all;
}

void sort_and_deduplicate_catalog(std::vector<rotation_level> &all)
{
	std::stable_sort(all.begin(), all.end(), [](const rotation_level &a, const rotation_level &b) {
		if (a.slug != b.slug)
			return a.slug < b.slug;
		return a.level < b.level;
	});
	all.erase(std::unique(all.begin(), all.end(), [](const rotation_level &a, const rotation_level &b) {
		return a.slug == b.slug && a.level == b.level;
	}), all.end());
}

void load_rotation_level(const rotation_level &level)
{
	/* A fresh level is not live until a player has actually spawned; the
	 * waiting-for-players handoff must admit the round's roster. */
	dedicated_udp_set_match_live(false);
	dedicated_udp_reset_level();
	Current_mission.reset();
	if (const auto error = load_server_mission(level.mission_path))
		throw std::runtime_error(level.mission_path + ": " + error);
	Netgame.mission_name.copy_if(level.slug.c_str(), level.slug.size() + 1);
	Netgame.mission_title = Current_mission->mission_name;
	Netgame.mission_sha256 = net_udp_current_mission_sha256();
	if (StartNewLevel(level.level) == window_event_result::close)
		throw std::runtime_error("Could not start " + level.slug + " level " + std::to_string(level.level));
	Network_status = network_state::playing;
	std::printf("LoadingMission complete: %s level %d (checksum %u)\n",
		level.slug.c_str(), level.level, Netgame.segments_checksum);
	dedicated_udp_announce_level();
}

bool kill_goal_reached(const unsigned goal)
{
	if (!goal)
		return false;
	if (+(Game_mode & GM_TEAM))
		return std::cmp_greater_equal(std::max(team_kills[team_number::blue], team_kills[team_number::red]), goal);
	const auto &objects = LevelUniqueObjectState.Objects.vcptr;
	for (unsigned i = 1; i < N_players; ++i)
		if (const auto &player = *vcplayerptr(i); player_connection_is_participant(player.connected) &&
			std::cmp_greater_equal(objects(player.objnum)->ctype.player_info.KillGoalCount, goal))
			return true;
	return false;
}

::dcx::mapvote::map_entry to_map_entry(const rotation_level &level)
{
	auto title = ::dcx::mapvote::sanitize_title(level.title);
	if (title.empty())
		title = level.slug.substr(0, udp_packet::vote_title_max_length);
	return {level.slug, std::move(title), level.level};
}

/* The catalog index of the first rotation entry of the first mission in the
 * pool, at start_level. */
std::size_t starting_catalog_index(const std::vector<rotation_level> &catalog,
	const std::vector<rotation_level> &rotation, const unsigned start_level)
{
	const auto &first = rotation.front();
	for (std::size_t i = 0; i < catalog.size(); ++i)
		if (catalog[i].slug == first.slug && std::cmp_equal(catalog[i].level, start_level))
			return i;
	int last = 0;
	for (const auto &level : rotation)
		if (level.slug == first.slug)
			last = level.level;
	throw std::runtime_error("start_level " + std::to_string(start_level) + " is not a playable level of mission " +
		first.slug + " (levels 1.." + std::to_string(last) + ")");
}

std::size_t rotation_index_for(const std::vector<rotation_level> &rotation, const ::dcx::mapvote::map_entry &map)
{
	for (std::size_t i = 0; i < rotation.size(); ++i)
		if (rotation[i].slug == map.slug && rotation[i].level == map.levelnum)
			return i;
	for (std::size_t i = 0; i < rotation.size(); ++i)
		if (rotation[i].slug == map.slug)
			return i;
	return 0;
}

/* One map per mission: players vote for missions, which start at their first
 * compatible level. */
std::vector<::dcx::mapvote::map_entry> make_vote_pool(const std::vector<rotation_level> &rotation)
{
	std::vector<::dcx::mapvote::map_entry> pool;
	for (const auto &level : rotation)
		if (std::ranges::none_of(pool, [&](const auto &m) { return m.slug == level.slug; }))
			pool.push_back(to_map_entry(level));
	return pool;
}

udp_packet::vote_state_packet make_vote_packet(const ::dcx::mapvote::controller &mv, const udp_packet::vote_phase phase, const uint16_t seconds)
{
	udp_packet::vote_state_packet packet{phase, seconds, {}, udp_packet::vote_no_selection};
	const auto counts = mv.tally();
	for (std::size_t i = 0; i < mv.ballot().size(); ++i)
	{
		const auto &map = mv.ballot()[i].map;
		auto title = map.title.empty() ? map.slug.substr(0, udp_packet::vote_title_max_length) : map.title;
		packet.options.push_back({map.slug, std::move(title), map.levelnum, static_cast<uint16_t>(counts[i])});
	}
	return packet;
}

namespace admin = ::dcx::admin;
using json_value = admin::json::value;

/* Match flow for the admin interfaces.  Requests from the control socket and
 * /admin chat are recorded here and acted on by run_matches at a safe point.
 */
class match_controller final : public admin::match_control
{
public:
	struct force_request
	{
		std::optional<std::size_t> target;	// none: end the level and let the rotation choose
	};

	match_controller(server_config &c, const std::vector<rotation_level> &catalog,
		const std::vector<rotation_level> &rotation, const std::size_t start) :
		config(c), all(catalog), current(start), started(clock::now())
	{
		/* The rotation is the configured mission_pool, mapped onto the full
		 * catalog.  Only `all` is searched by an admin/host map change, so a
		 * room or server can switch to any mission PHYSFS can see. */
		for (const auto &entry : rotation)
		{
			const auto found = std::ranges::find_if(all, [&entry](const rotation_level &level) {
				return level.slug == entry.slug && level.level == entry.level;
			});
			if (found != all.end())
				active.push_back(static_cast<std::size_t>(found - all.begin()));
		}
		if (active.empty())
		{
			active.resize(all.size());
			for (std::size_t i = 0; i < all.size(); ++i)
				active[i] = i;
		}
	}

	server_config &config;
	const std::vector<rotation_level> &all;
	std::vector<std::size_t> active;	// the rotation: indices into `all`
	std::size_t current = 0;
	dedicated_match_state match_state = dedicated_match_state::loading_mission;

	std::optional<force_request> take_forced() { return std::exchange(forced, std::nullopt); }
	std::optional<std::size_t> take_queued() { return std::exchange(queued, std::nullopt); }
	std::optional<network_game_type> take_pending_mode() { return std::exchange(pending_mode, std::nullopt); }

	/* The level after `index` in the active rotation. */
	std::size_t advance(const std::size_t index) const
	{
		const auto i = std::ranges::find(active, index);
		if (i == active.end())
			return active.front();
		return active[(static_cast<std::size_t>(i - active.begin()) + 1) % active.size()];
	}

	json_value status() override
	{
		auto o = json_value::make_object();
		const auto &level = all[current];
		o.set("name", config.name);
		o.set("game", DXX_BUILD_DESCENT == 1 ? "d1x" : "d2x");
		o.set("protocol", 17);
		o.set("mode", mode_name(config.mode));
		o.set("state", state_name());
		o.set("mission", level.slug);
		o.set("title", level.title);
		o.set("level", level.level);
		o.set("players", dedicated_udp_match_player_count());
		o.set("occupancy_players", dedicated_udp_occupancy_player_count());
		o.set("held_players", dedicated_udp_held_players());
		o.set("expected_players", dedicated_udp_expected_players());
		o.set("ever_occupied", dedicated_udp_match_ever_occupied());
		o.set("round_occupied", dedicated_udp_round_ever_occupied());
		o.set("max_players", config.max_players);
		o.set("spectators", dedicated_udp_spectator_count());
		o.set("max_spectators", dedicated_udp_max_spectators());
		o.set("visibility", config.visibility_public ? "public" : "private");
		o.set("prune_disconnected_players", config.prune_disconnected_players);
		o.set("reconnect_grace_seconds", config.reconnect_grace_seconds);
		o.set("allow_join_in_progress", config.allow_join_in_progress);
		o.set("team_damage", config.team_damage);
		o.set("reactor_invincible", multi_reactor_is_invulnerable(Game_mode, Netgame.game_flag));
		o.set("udp_port", config.udp_port);
		o.set("replays_enabled", config.replays_enabled);
		if (config.replays_enabled)
		{
			o.set("replays", replay_library_count());
			o.set("replay_bytes", static_cast<int64_t>(replay_library_bytes()));
			o.set("replay_recording", replay_recording_active());
		}
		o.set("uptime_sec", static_cast<int64_t>(std::chrono::duration_cast<std::chrono::seconds>(clock::now() - started).count()));
		o.set("queued_next", queued ? level_json(*queued) : json_value());
		return o;
	}

	json_value maps() override
	{
		auto list = json_value::make_array();
		for (std::size_t i = 0; i < all.size(); ++i)
		{
			if (i && all[i - 1].slug == all[i].slug)
				continue;
			auto o = json_value::make_object();
			auto levels = json_value::make_array();
			for (const auto &l : all)
				if (l.slug == all[i].slug)
					levels.push_back(l.level);
			o.set("slug", all[i].slug);
			o.set("title", all[i].title);
			o.set("levels", std::move(levels));
			list.push_back(std::move(o));
		}
		return list;
	}

	json_value rotation() override
	{
		auto list = json_value::make_array();
		for (std::size_t i = 0; i < active.size(); ++i)
		{
			auto o = level_json(active[i]);
			o.set("index", i);
			o.set("current", active[i] == current);
			list.push_back(std::move(o));
		}
		return list;
	}

	json_value rules() override
	{
		auto o = json_value::make_object();
		const auto &mv = dedicated_mapvote().settings();
		o.set("game_name", config.name);
		o.set("mode", mode_name(config.mode));
		o.set("data_mode", config.shareware ? "shareware" : "retail");
		o.set("visibility", config.visibility_public ? "public" : "private");
		o.set("prune_disconnected_players", config.prune_disconnected_players);
		o.set("reconnect_grace_seconds", config.reconnect_grace_seconds);
		o.set("allow_join_in_progress", config.allow_join_in_progress);
		o.set("team_damage", config.team_damage);
		o.set("reactor_invincible", config.reactor_invincible);
		o.set("max_players", config.max_players);
		o.set("max_spectators", config.max_spectators);
		o.set("pps", config.pps);
		o.set("playtime_seconds", config.playtime);
		o.set("kill_goal", config.kill_goal);
		o.set("intermission_seconds", config.intermission);
		o.set("vote_seconds", config.vote_time);
		o.set("vote_options_count", mv.vote_options_count);
		o.set("exclude_recent_maps", mv.exclude_recent_maps);
		o.set("rtv_threshold", mv.rtv_threshold);
		o.set("early_lock_threshold", mv.early_lock_threshold);
		o.set("allow_extend_current", mv.allow_extend_current);
		auto ac = json_value::make_object();
		ac.set("enabled", config.anticheat.enabled);
		ac.set("enforce", config.anticheat.enforce);
		ac.set("auto_kick", config.anticheat.auto_kick);
		ac.set("max_speed", config.anticheat.movement.max_speed);
		ac.set("max_sample_gap", config.anticheat.movement.max_sample_gap);
		ac.set("wall_clip_margin", config.anticheat.movement.wall_clip_margin);
		ac.set("hit_damage_threshold", config.anticheat.hitreg.damage_per_strike);
		ac.set("fire_interval_scale", config.anticheat.fire_interval_scale);
		ac.set("warn_threshold", config.anticheat.strikes.warn_threshold);
		ac.set("kick_threshold", config.anticheat.strikes.kick_threshold);
		ac.set("decay_seconds", config.anticheat.strikes.decay_seconds);
		o.set("anticheat", std::move(ac));
		return o;
	}

	json_value vote_status() override
	{
		auto o = json_value::make_object();
		auto &mv = dedicated_mapvote();
		const char *phase = "idle";
		if (mv.current_phase() == ::dcx::mapvote::phase::voting)
			phase = "voting";
		else if (mv.current_phase() == ::dcx::mapvote::phase::decided)
			phase = "decided";
		o.set("phase", phase);
		auto ballot = json_value::make_array();
		const auto counts = mv.tally();
		for (std::size_t i = 0; i < mv.ballot().size(); ++i)
		{
			const auto &entry = mv.ballot()[i];
			auto b = json_value::make_object();
			b.set("option", i + 1);
			b.set("slug", entry.map.slug);
			b.set("title", entry.map.title);
			b.set("level", entry.map.levelnum);
			b.set("votes", counts[i]);
			ballot.push_back(std::move(b));
		}
		o.set("ballot", std::move(ballot));
		const auto eligible = dedicated_udp_match_player_count();
		o.set("rtv_count", mv.rtv_count());
		o.set("rtv_needed", mv.rtv_needed(eligible));
		auto recent = json_value::make_array();
		for (const auto &slug : mv.recent())
			recent.push_back(slug);
		o.set("recent", std::move(recent));
		return o;
	}

	admin::result switch_map(const std::string &slug, const int level, const std::optional<std::string> &mode) override
	{
		/* A single-session process ends with its match, so a switch acknowledged here
		 * would be lost with the process.  Refuse it; the next match is chosen in the lobby. */
		if (config.single_session)
			return admin::result::fail("this room serves a single match; choose the next map from the lobby");
		const auto index = find_level(slug, level);
		if (!index)
			return admin::result::fail("no level " + std::to_string(level) + " in mission " + slug);
		std::optional<network_game_type> new_mode;
		if (mode)
		{
			new_mode = mode_from_name(*mode);
			if (!new_mode)
				return admin::result::fail("mode " + *mode + " is not supported by this game");
			if (*new_mode != config.mode && (*new_mode == network_game_type::cooperative || config.mode == network_game_type::cooperative))
				return admin::result::fail("switching to or from cooperative requires a restart");
			if (*new_mode == config.mode)
				new_mode.reset();
		}
		pending_mode = new_mode;
		forced = force_request{*index};
		/* The next round has begun as far as the host is concerned: players that connect
		 * from now on are its players, and the previous round's latch must not speak for them. */
		dedicated_udp_reset_round_occupancy();
		return admin::result::success(level_json(*index));
	}

	admin::result queue_next_map(const std::string &slug, const int level) override
	{
		if (config.single_session)
			return admin::result::fail("this room serves a single match; choose the next map from the lobby");
		const auto index = find_level(slug, level);
		if (!index)
			return admin::result::fail("no level " + std::to_string(level) + " in mission " + slug);
		queued = *index;
		return admin::result::success(level_json(*index));
	}

	admin::result set_rotation(const std::vector<admin::rotation_spec> &list) override
	{
		if (dedicated_mapvote().current_phase() == ::dcx::mapvote::phase::voting)
			return admin::result::fail("a map vote is open; try again when it ends");
		std::vector<std::size_t> indices;
		for (const auto &spec : list)
		{
			const auto index = spec.level ? find_level(spec.slug, *spec.level) : find_mission(spec.slug);
			if (!index)
				return admin::result::fail("unknown mission or level: " + spec.slug);
			indices.push_back(*index);
		}
		active = std::move(indices);
		std::vector<rotation_level> levels;
		for (const auto i : active)
			levels.push_back(all[i]);
		dedicated_mapvote_configure(config.mapvote, make_vote_pool(levels),
			static_cast<uint32_t>(clock::now().time_since_epoch().count()));
		dedicated_mapvote().note_map_played(all[current].slug);
		return admin::result::success(rotation());
	}

	admin::result restart_level() override
	{
		/* A single-session process ends with its match and a restart is a separate
		 * Start from the lobby, so acknowledging one here would promise a restart
		 * that never happens.  end_level still works. */
		if (config.single_session)
			return admin::result::fail("this room serves a single match; restart it from the lobby");
		forced = force_request{current};
		pending_mode.reset();
		return admin::result::success();
	}

	admin::result end_level() override
	{
		forced = force_request{std::nullopt};
		pending_mode.reset();
		return admin::result::success();
	}

	admin::result set_rules(const json_value &patch) override
	{
		auto next = config;
		for (const auto &[key, v] : patch.as_object())
		{
			const auto integer = [&] { return static_cast<unsigned>(v.as_integer()); };
			if (key == "game_name")
			{
				if (!udp_packet::valid_display_text(v.as_string(), NETGAME_NAME_LEN))
					return admin::result::fail("game_name must be 1 to " + std::to_string(NETGAME_NAME_LEN) + " printable ASCII characters");
				next.name = v.as_string();
			}
			else if (key == "max_players")
			{
				if (integer() > MAX_PLAYABLE_PLAYERS)
					return admin::result::fail("max_players must be at most " + std::to_string(MAX_PLAYABLE_PLAYERS));
				next.max_players = integer();
			}
			else if (key == "max_spectators")
			{
				/* Spectating is parked (P7-13): the only accepted value is 0. */
				if (v.as_integer() != 0)
					return admin::result::fail("spectating is disabled: max_spectators must be 0");
			}
			else if (key == "visibility")
			{
				if (!v.is_string() || (v.as_string() != "public" && v.as_string() != "private"))
					return admin::result::fail("visibility must be public or private");
				next.visibility_public = v.as_string() == "public";
				/* Unless the caller also sets the flag, follow the visibility:
				 * public servers prune, private rooms retain. */
				if (!patch.find("prune_disconnected_players"))
					next.prune_disconnected_players = next.visibility_public;
			}
			else if (key == "prune_disconnected_players")
			{
				if (!v.is_bool())
					return admin::result::fail("prune_disconnected_players must be a boolean");
				next.prune_disconnected_players = v.as_bool();
			}
			else if (key == "reconnect_grace_seconds")
			{
				if (!v.is_integer() || v.as_integer() < 0 || v.as_integer() > 600)
					return admin::result::fail("reconnect_grace_seconds must be an integer in 0..600");
				next.reconnect_grace_seconds = integer();
			}
			else if (key == "allow_join_in_progress")
			{
				if (!v.is_bool())
					return admin::result::fail("allow_join_in_progress must be a boolean");
				next.allow_join_in_progress = v.as_bool();
			}
			else if (key == "team_damage")
			{
				if (!v.is_bool())
					return admin::result::fail("team_damage must be a boolean");
				next.team_damage = v.as_bool();
			}
			else if (key == "reactor_invincible")
			{
				if (!v.is_bool())
					return admin::result::fail("reactor_invincible must be a boolean");
				next.reactor_invincible = v.as_bool();
			}
			else if (key == "playtime_seconds")
			{
				if (integer() > std::numeric_limits<fix>::max() / F1_0)
					return admin::result::fail("playtime_seconds is too large");
				next.playtime = integer();
			}
			else if (key == "kill_goal")
				next.kill_goal = integer();
			else if (key == "intermission_seconds")
				next.intermission = integer();
			else if (key == "vote_seconds")
				next.vote_time = next.mapvote.intermission_vote_sec = integer();
			else if (key == "vote_options_count")
				next.mapvote.vote_options_count = integer();
			else if (key == "rtv_threshold")
				next.mapvote.rtv_threshold = v.as_number();
			else if (key == "early_lock_threshold")
				next.mapvote.early_lock_threshold = v.as_number();
			else if (key == "allow_extend_current")
				next.mapvote.allow_extend_current = v.as_bool();
			else if (key == "anticheat")
			{
				if (!v.is_object())
					return admin::result::fail("anticheat must be an object");
				for (const auto &[name, av] : v.as_object())
				{
					const auto flag = [&](bool &target_value) {
						if (!av.is_bool())
							return false;
						target_value = av.as_bool();
						return true;
					};
					const auto number = [&](double &target_value, const double low, const double high) {
						if (!av.is_number() || av.as_number() < low || av.as_number() > high)
							return false;
						target_value = av.as_number();
						return true;
					};
					if (name == "enabled") { if (!flag(next.anticheat.enabled)) return admin::result::fail("anticheat.enabled must be a boolean"); }
					else if (name == "enforce") { if (!flag(next.anticheat.enforce)) return admin::result::fail("anticheat.enforce must be a boolean"); }
					else if (name == "auto_kick") { if (!flag(next.anticheat.auto_kick)) return admin::result::fail("anticheat.auto_kick must be a boolean"); }
					else if (name == "max_speed") { if (!number(next.anticheat.movement.max_speed, 50.0, 5000.0)) return admin::result::fail("anticheat.max_speed must be in 50..5000"); }
					else if (name == "max_sample_gap") { if (!number(next.anticheat.movement.max_sample_gap, 0.1, 5.0)) return admin::result::fail("anticheat.max_sample_gap must be in 0.1..5"); }
					else if (name == "wall_clip_margin") { if (!number(next.anticheat.movement.wall_clip_margin, 0.0, 100.0)) return admin::result::fail("anticheat.wall_clip_margin must be in 0..100"); }
					else if (name == "hit_damage_threshold") { if (!number(next.anticheat.hitreg.damage_per_strike, 50.0, 100000.0)) return admin::result::fail("anticheat.hit_damage_threshold must be in 50..100000"); }
					else if (name == "fire_interval_scale") { if (!number(next.anticheat.fire_interval_scale, 0.05, 2.0)) return admin::result::fail("anticheat.fire_interval_scale must be in 0.05..2"); }
					else if (name == "decay_seconds") { if (!number(next.anticheat.strikes.decay_seconds, 1.0, 3600.0)) return admin::result::fail("anticheat.decay_seconds must be in 1..3600"); }
					else if (name == "warn_threshold" || name == "kick_threshold")
					{
						if (!av.is_integer() || av.as_integer() < 0 || av.as_integer() > 1000)
							return admin::result::fail("anticheat thresholds must be integers in 0..1000");
						(name == "warn_threshold" ? next.anticheat.strikes.warn_threshold : next.anticheat.strikes.kick_threshold) = static_cast<unsigned>(av.as_integer());
					}
					else
						return admin::result::fail("unknown anticheat rule " + name);
				}
			}
		}
		const auto game_flags = dedicated_reactor_rule(Netgame.game_flag, next.mode, next.reactor_invincible);
		const bool netgame_rules_changed = next.team_damage != config.team_damage || game_flags != Netgame.game_flag;
		config = std::move(next);
		dedicated_udp_configure_disconnected_players(config.prune_disconnected_players, config.reconnect_grace_seconds);
		dedicated_udp_configure_join_in_progress(config.allow_join_in_progress);
		dedicated_udp_configure_spectators(0);
		::dcx::anticheat::runtime::configure(config.anticheat);
		Netgame.game_name.copy_if(config.name.c_str(), config.name.size() + 1);
		Netgame.max_numplayers = config.max_players + 1;
		Netgame.PlayTimeAllowed = d_time_fix{i2f(config.playtime)};
		Netgame.KillGoal = config.kill_goal % 5 == 0 ? config.kill_goal / 5 : 0;
		Netgame.NoFriendlyFire = !config.team_damage;
		Netgame.game_flag = game_flags;
		if (netgame_rules_changed)
			dedicated_udp_send_netgame_update();
		dedicated_mapvote().set_config(config.mapvote);
		return admin::result::success(rules());
	}

private:
	clock::time_point started;
	std::optional<force_request> forced;
	std::optional<std::size_t> queued;
	std::optional<network_game_type> pending_mode;

	const char *state_name() const
	{
		switch (match_state)
		{
			case dedicated_match_state::waiting_for_players: return dedicated_udp_held_players() ? "starting" : "waiting_for_players";
			case dedicated_match_state::playing: return "playing";
			case dedicated_match_state::intermission: return "intermission";
			default: return "loading";
		}
	}

	json_value level_json(const std::size_t index) const
	{
		auto o = json_value::make_object();
		o.set("slug", all[index].slug);
		o.set("title", all[index].title);
		o.set("level", all[index].level);
		return o;
	}

	std::optional<std::size_t> find_level(const std::string &slug, const int level) const
	{
		for (std::size_t i = 0; i < all.size(); ++i)
			if (!d_stricmp(all[i].slug.c_str(), slug.c_str()) && all[i].level == level)
				return i;
		return std::nullopt;
	}

	std::optional<std::size_t> find_mission(const std::string &slug) const
	{
		for (std::size_t i = 0; i < all.size(); ++i)
			if (!d_stricmp(all[i].slug.c_str(), slug.c_str()))
				return i;
		return std::nullopt;
	}
};

/* Records how a single-session match ended: the scoreboard, the map played and
 * the reason.  The file is renamed into place so a reader never sees a
 * partial write. */
void write_final_result(const server_config &config, const rotation_level &level, const std::string &scoreboard, const char *reason)
{
	/* Any failure throws: the process then exits non-zero and the gateway knows no
	 * result was published instead of reading a stale or missing one. */
	Json::Value root(Json::objectValue);
	root["reason"] = reason;
	root["mission"] = level.slug;
	root["title"] = level.title;
	root["level"] = static_cast<int>(level.level);
	Json::Value players;
	Json::CharReaderBuilder reader;
	std::string errors;
	std::istringstream input(scoreboard);
	if (!Json::parseFromStream(reader, input, &players, &errors) || !players.isArray())
		players = Json::Value(Json::arrayValue);
	root["players"] = players;
	if (+(Game_mode & GM_TEAM))
	{
		auto &scores = root["team_scores"];
		scores["blue"] = team_kills[team_number::blue];
		scores["red"] = team_kills[team_number::red];
	}
	const std::filesystem::path dir = config.state_dir.empty() ? std::filesystem::path{"."} : std::filesystem::path{config.state_dir};
	const auto final_path = dir / "final.json";
	const auto temp_path = dir / "final.json.tmp";
	{
		std::ofstream out(temp_path, std::ios::binary | std::ios::trunc);
		Json::StreamWriterBuilder writer;
		out << Json::writeString(writer, root) << "\n";
		out.flush();
		/* A failure may only surface when the file is closed. */
		out.close();
		if (!out)
			throw std::runtime_error("cannot write " + temp_path.string());
	}
	std::error_code ec;
	std::filesystem::rename(temp_path, final_path, ec);
	if (ec)
	{
		std::error_code ignored;
		std::filesystem::remove(temp_path, ignored);
		throw std::runtime_error("cannot publish " + final_path.string() + ": " + ec.message());
	}
}

/* The kills of every participant on a scoreboard, with callsigns reduced to what
 * the wire carries: printable ASCII, at most CALLSIGN_LEN characters. */
std::vector<::dcx::match_score> scores_from_scoreboard(const std::string &scoreboard)
{
	std::vector<::dcx::match_score> scores;
	Json::Value rows;
	Json::CharReaderBuilder reader;
	std::string errors;
	std::istringstream input(scoreboard);
	if (!Json::parseFromStream(reader, input, &rows, &errors) || !rows.isArray())
		return scores;
	for (const auto &row : rows)
	{
		std::string name;
		for (const char c : row["name"].asString())
			if (name.size() < CALLSIGN_LEN)
				name += c >= 0x20 && c <= 0x7e ? c : '?';
		if (name.empty())
			name = "?";
		scores.push_back({std::move(name), row["kills"].asInt()});
	}
	return scores;
}

std::optional<udp_packet::match_over_reason> match_over_reason_code(const std::string_view reason)
{
	if (reason == "kill goal")
		return udp_packet::match_over_reason::kill_goal;
	if (reason == "playtime")
		return udp_packet::match_over_reason::playtime;
	if (reason == "reactor destroyed")
		return udp_packet::match_over_reason::reactor_destroyed;
	if (reason == "level complete")
		return udp_packet::match_over_reason::level_complete;
	return std::nullopt;
}

void run_matches(server_config &config, const std::vector<rotation_level> &rotation, const std::size_t start_index, const admin_socket &admin, match_controller &control)
{
	::dcx::dedicated_match_over match_over;
	match_over.configure(config.match_over_hold_ms);
	auto state = dedicated_match_state::loading_mission;
	std::size_t current = 0;
	std::size_t next = start_index;
	auto last_frame = clock::now();
	const auto session_start = last_frame;
	auto last_announcement = last_frame;
	auto intermission_end = last_frame;
	auto last_vote_update = last_frame;
	auto &mapvote = dedicated_mapvote();
	const auto voting_enabled = [&] { return config.vote_time && (mapvote.pool().size() > 1 || mapvote.settings().allow_extend_current); };
	/* The level information is captured when the mission loads, but recording
	 * only starts when the match goes live.  A second playing period on the
	 * same level (after the last player leaves) therefore gets its own replay
	 * id, clock and metadata instead of one replay with a dead lobby at the
	 * head or an unrecorded continuation after the first finish. */
	std::optional<::dcx::replay::match_recording_gate> replay_gate;

	const auto finish_replay = [&](const char *reason) {
		replay_finish(reason);
		if (replay_gate)
			replay_gate->match_finished();
	};

	const auto finish_vote = [&] {
		const auto result = mapvote.resolve();
		next = rotation_index_for(rotation, result.map);
		const bool fallback = result.reason == ::dcx::mapvote::resolution_reason::rotation_fallback;
		net_udp_send_vote_state(make_vote_packet(mapvote, fallback ? udp_packet::vote_phase::failed : udp_packet::vote_phase::passed, 0));
		const auto title = fallback ? rotation[next].title : result.map.title;
		dedicated_mapvote_notice(fallback
			? "No votes. Next map by rotation: " + title
			: "Next map: " + title + " (" + std::to_string(result.votes) + " vote" + (result.votes == 1 ? "" : "s") +
				(result.reason == ::dcx::mapvote::resolution_reason::tie_break ? ", tie broken by ballot order)" : ")"));
		std::printf("Map vote result: %s level %d (%s)\n", rotation[next].slug.c_str(), rotation[next].level,
			fallback ? "rotation" : "vote");
		dedicated_udp_reset_votes();
		mapvote.reset();
	};

	while (!stop_requested)
	{
		if (state == dedicated_match_state::loading_mission)
		{
			/* Each match is scored from scratch; a rotating server must not carry
			 * the previous round's participants forward. */
			dedicated_admin_scoreboard_reset();
			/* A previous round normally finished at its end reason or when its
			 * last player left.  Finish anything still open before replacing
			 * the level geometry. */
			finish_replay("level change");
			current = next;
			control.current = current;
			if (const auto mode = control.take_pending_mode())
			{
				config.mode = *mode;
				Netgame.gamemode = *mode;
				Netgame.game_flag = dedicated_reactor_rule(Netgame.game_flag, config.mode, config.reactor_invincible);
			}
			load_rotation_level(rotation[current]);
			dedicated_udp_reset_round_occupancy();
			if (config.replays_enabled)
			{
				::dcx::replay::replay_begin_info replay;
				replay.game_id = DXX_BUILD_DESCENT == 1 ? ::dcx::replay::game::d1 : ::dcx::replay::game::d2;
				replay.directory = config.replay_dir;
				replay.mission = rotation[current].slug;
				replay.mission_title = rotation[current].title;
				replay.mode = mode_name(config.mode);
				replay.level = rotation[current].level;
				replay.level_sha256 = ::dcx::replay::hex_digest(std::span<const uint8_t>{Netgame.mission_sha256.data(), Netgame.mission_sha256.size()});
				replay.max_replays = config.max_replays;
				replay.max_replay_mb = config.max_replay_mb;
				replay.max_file_mb = config.max_replay_file_mb;
				if (!replay_gate)
					replay_gate.emplace();
				replay_gate->level_loaded(std::move(replay));
			}
			else
				replay_gate.reset();
			dedicated_admin_event("map", "loaded " + rotation[current].slug + " level " + std::to_string(rotation[current].level));
			mapvote.note_map_played(rotation[current].slug);
			mapvote.reset();
			(void)dedicated_mapvote_take_rtv();
			(void)dedicated_mapvote_take_dirty();
			state = dedicated_match_state::waiting_for_players;
			dedicated_udp_set_match_live(false);
			std::printf("WaitingForPlayers on UDP port %u\n", static_cast<unsigned>(config.udp_port));
		}

		const auto poll_timeout = state == dedicated_match_state::playing
			? std::clamp<int64_t>(std::chrono::ceil<std::chrono::milliseconds>(last_frame + 5ms - clock::now()).count(), 0, 5)
			: dedicated_udp_join_in_progress() ? 5 : 50;
		dedicated_udp_wait(static_cast<int>(poll_timeout));
		if (stop_requested)
			break;
		dedicated_udp_pump();
		const auto now = clock::now();
		const bool was_intermission = state == dedicated_match_state::intermission;
		const auto playing_count = dedicated_udp_match_player_count();
		if (config.single_session && config.startup_grace_seconds && state == dedicated_match_state::waiting_for_players
			&& !playing_count && !dedicated_udp_match_ever_occupied() && !dedicated_udp_join_in_progress()
			&& now - session_start > std::chrono::seconds(config.startup_grace_seconds))
		{
			/* Nobody ever joined: no match was played, so no result is written. */
			std::puts("Session over (nobody joined)");
			break;
		}

		if (state != dedicated_match_state::intermission && now - last_announcement >= 500ms)
		{
			last_announcement = now;
			dedicated_udp_announce_level();
		}
		if (state == dedicated_match_state::waiting_for_players && playing_count)
		{
			if (replay_gate)
			{
				if (const auto *info = replay_gate->match_started())
					replay_begin(*info);
			}
			state = dedicated_match_state::playing;
			dedicated_udp_set_match_live(true);
			last_frame = now;
			std::puts("Playing");
		}

		control.match_state = state;
		dedicated_udp_set_match_live(state == dedicated_match_state::playing || state == dedicated_match_state::intermission);
		dedicated_admin_poll();
		auto admin_action = admin.read_command();
		// A switch, restart, or end-level request from the control socket or /admin chat.
		const auto forced = control.take_forced();
		if (forced)
			admin_action = admin_command::next;

		const char *end_reason = nullptr;
		const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
		if (match_over.active())
		{
			/* The match is frozen: no simulation and no new end reasons.  Only the
			 * clock, an admin close or the last pilot leaving can finish it. */
			last_frame = now;
			const char *abort_reason = nullptr;
			if (admin_action == admin_command::next)
				abort_reason = "admin";
			else if (!playing_count && !dedicated_udp_join_in_progress())
				abort_reason = "players left";
			const auto step = match_over.tick(now_ms, abort_reason);
			if (step == ::dcx::dedicated_match_over::step::resend)
				dedicated_udp_send_match_over(match_over.packet());
			else if (step == ::dcx::dedicated_match_over::step::finish)
			{
				const auto reason = match_over.finish_reason();
				write_final_result(config, rotation[current], match_over.scoreboard(), reason);
				multi::udp::dispatch->send_endlevel_packet();
				dedicated_udp_session_complete();
				finish_replay(reason);
				std::printf("Session over (%s)\n", reason);
				break;
			}
			continue;
		}
		if (state == dedicated_match_state::playing)
		{
			if (now - last_frame >= 5ms)
			{
				// Bound physics time after a stall. Socket handling never waits for this step.
				const auto elapsed = std::min(now - last_frame, clock::duration{50ms});
				const auto elapsed_us = std::chrono::duration_cast<std::chrono::microseconds>(elapsed).count();
				dedicated_game_frame(static_cast<fix>(elapsed_us * F1_0 / 1000000));
				replay_frame();
				last_frame = now;
			}
			if (kill_goal_reached(config.kill_goal))
				end_reason = "kill goal";
			else if (config.playtime && ThisLevelTime >= Netgame.PlayTimeAllowed)
				end_reason = "playtime";
			else if (LevelUniqueObjectState.ControlCenterState.Control_center_destroyed)
				end_reason = "reactor destroyed";
			else if (intermission_requested || dedicated_udp_all_players_finished())
				end_reason = "level complete";
			else if (dedicated_mapvote_take_rtv())
				end_reason = "rtv";
			else if (voting_enabled() && admin_action == admin_command::vote)
				end_reason = "admin vote";
		}
		if (admin_action == admin_command::next && state != dedicated_match_state::intermission)
			end_reason = "admin";
		else if (end_reason && config.single_session)
		{
			/* A match that ends on its own is frozen and announced first; the
			 * finish sequence runs when the hold is over. */
			if (const auto code = match_over_reason_code(end_reason))
			{
				auto scoreboard = dedicated_admin_scoreboard_json();
				auto result = +(Game_mode & GM_TEAM)
					? ::dcx::compute_team_match_result(Netgame.team_name, team_kills)
					: ::dcx::compute_match_result(scores_from_scoreboard(scoreboard));
				if (match_over.begin(now_ms, end_reason, *code, std::move(scoreboard), std::move(result)))
				{
					dedicated_udp_set_match_frozen(true);
					dedicated_udp_send_match_over(match_over.packet());
					std::printf("Match over (%s)\n", end_reason);
					end_reason = nullptr;
				}
			}
		}
		if (end_reason && config.single_session)
		{
			write_final_result(config, rotation[current], dedicated_admin_scoreboard_json(), end_reason);
			multi::udp::dispatch->send_endlevel_packet();
			dedicated_udp_session_complete();
			finish_replay(end_reason);
			std::printf("Session over (%s)\n", end_reason);
			break;
		}
		if (end_reason)
		{
			finish_replay(end_reason);
			intermission_requested = false;
			state = dedicated_match_state::intermission;
			/* Players may still be in the match between levels; the round is
			 * not over until the next level waits for players. */
			dedicated_udp_set_match_live(true);
			Network_status = network_state::endlevel;
			LevelUniqueObjectState.ControlCenterState.Countdown_seconds_left = 0;
			multi::udp::dispatch->send_endlevel_packet();
			std::printf("Intermission (%s)\n", end_reason);

			bool preset_next = true;
			if (forced && forced->target)
				next = *forced->target;
			else if (const auto queued = control.take_queued())
				next = *queued;
			else
			{
				next = control.advance(current);
				preset_next = false;
			}
			auto intermission_seconds = config.intermission;
			if (voting_enabled() && playing_count && admin_action != admin_command::next && !preset_next)
			{
				intermission_seconds = std::max(intermission_seconds, config.vote_time);
				dedicated_udp_reset_votes();
				mapvote.begin_ballot(rotation[current].slug, to_map_entry(rotation[next]), rotation[current].level);
				net_udp_send_vote_state(make_vote_packet(mapvote, udp_packet::vote_phase::voting, static_cast<uint16_t>(intermission_seconds)));
				for (const auto &line : mapvote.ballot_summary(intermission_seconds))
					dedicated_mapvote_notice(line);
				last_vote_update = now;
			}
			last_announcement = now;
			intermission_end = now + std::chrono::seconds{intermission_seconds};
		}
		if (state == dedicated_match_state::intermission)
		{
			bool done = now >= intermission_end;
			if (forced && was_intermission)
			{
				// An admin overrides the vote and the remaining intermission time.
				if (mapvote.current_phase() == ::dcx::mapvote::phase::voting)
				{
					if (forced->target)
					{
						net_udp_send_vote_state(make_vote_packet(mapvote, udp_packet::vote_phase::failed, 0));
						dedicated_udp_reset_votes();
						mapvote.reset();
					}
					else
						finish_vote();
				}
				if (forced->target)
					next = *forced->target;
				done = true;
			}
			if (mapvote.current_phase() == ::dcx::mapvote::phase::voting)
			{
				dedicated_mapvote_sync_players();
				if (done || !playing_count || mapvote.early_lock(playing_count))
				{
					finish_vote();
					done = true;
				}
				else if (dedicated_mapvote_take_dirty() || now - last_vote_update >= 1s)
				{
					last_vote_update = now;
					net_udp_send_vote_state(make_vote_packet(mapvote, udp_packet::vote_phase::voting,
						static_cast<uint16_t>(std::chrono::ceil<std::chrono::seconds>(intermission_end - now).count())));
				}
			}
			if (done)
			{
				state = dedicated_match_state::loading_mission;
				dedicated_udp_set_match_live(false);
			}
			else if (now - last_announcement >= 1s)
			{
				last_announcement = now;
				multi::udp::dispatch->send_endlevel_packet();
			}
		}
		else if (state == dedicated_match_state::playing && !playing_count && !match_over.active()
			/* An accepted join still streaming its objects or waiting for sync is
			 * about to become a player; ending now would drop it. */
			&& !(config.single_session && dedicated_udp_join_in_progress()))
		{
			if (config.single_session)
			{
				write_final_result(config, rotation[current], dedicated_admin_scoreboard_json(), "players left");
				dedicated_udp_session_complete();
				finish_replay("players left");
				std::puts("Session over (players left)");
				break;
			}
			/* The last player left.  The round is over for recording purposes,
			 * even though the server waits for the next player to join. */
			finish_replay("players left");
			state = dedicated_match_state::waiting_for_players;
			dedicated_udp_set_match_live(false);
			std::puts("WaitingForPlayers");
		}
	}
	finish_replay("shutdown");
}

}

void dedicated_request_intermission()
{
	intermission_requested = true;
}

int run_dedicated_server(char *base_hog)
{
	std::signal(SIGINT, stop_server);
	std::signal(SIGTERM, stop_server);
#ifdef SIGBREAK
	std::signal(SIGBREAK, stop_server);
#endif
	try
	{
		auto config = read_config(CGameArg.SysServerConfig);
		dedicated_udp_configure_disconnected_players(config.prune_disconnected_players, config.reconnect_grace_seconds);
		dedicated_udp_configure_join_in_progress(config.allow_join_in_progress);
		dedicated_udp_configure_spectators(0);
		dedicated_udp_configure_join_roster(config.join_roster, config.start_hold_roster,
		config.single_session && !config.join_roster.empty() ? config.start_hold_seconds : 0);
		const auto base_size = descent_hog_size{PHYSFSX_fsize(base_hog)};
		if (config.shareware != matches_shareware(base_size))
			throw std::runtime_error("data_mode does not match the installed base HOG");
		::dcx::anticheat::runtime::configure(config.anticheat);
		std::printf("Anti-cheat: %s%s\n", config.anticheat.enabled ? "enabled" : "disabled",
			config.anticheat.enabled ? (config.anticheat.auto_kick ? " (auto-kick)" : " (warn)") : "");

		load_text();
		ReadConfigFile(CGameCfg, GameCfg);
		const auto arch = arch_init();
		gr_set_mode(Game_screen_mode);
#if DXX_BUILD_DESCENT == 1
		gr_use_palette_table("palette.256");
#else
		gr_use_palette_table("groupa.256");
#endif
		gamedata_init(LevelSharedRobotInfoState);
		struct game_data_cleanup
		{
			~game_data_cleanup()
			{
				Current_mission.reset();
				gamedata_close();
			}
		} game_data;
		std::puts("Dedicated game data loaded");
		if (CGameArg.DbgNoRun || stop_requested)
			return EXIT_SUCCESS;

		const auto rotation = scan_rotation(config, base_size);
		if (stop_requested)
			return EXIT_SUCCESS;
		auto catalog = scan_catalog(config, base_size);
		/* A mission_pool entry may live outside missions/ (for example a
		 * separately mounted mission); keep the levels scan_rotation validated
		 * even if the descriptor scan did not find them. */
		catalog.insert(catalog.end(), rotation.begin(), rotation.end());
		sort_and_deduplicate_catalog(catalog);
		const auto start_index = starting_catalog_index(catalog, rotation, config.start_level);
		const admin_socket admin(config.admin_socket);
		dedicated_mapvote_configure(config.mapvote, make_vote_pool(rotation),
			static_cast<uint32_t>(std::chrono::steady_clock::now().time_since_epoch().count()));

		init_game();
		InterfaceUniqueState.PilotName = "Server";
		if (!dedicated_udp_open(config.udp_port, admin.descriptor(), config.gateway_ipc_socket, config.gateway_ipc_port, config.udp_bind_address))
			throw std::runtime_error("Cannot start UDP listener on port " + std::to_string(config.udp_port));
		struct udp_cleanup
		{
			~udp_cleanup() { dedicated_udp_close(); }
		} udp;
		InitPlayerObject();

		Netgame.game_name.copy_if(config.name.c_str(), config.name.size() + 1);
		Netgame.gamemode = config.mode;
		Netgame.difficulty = cast_clamp_difficulty(2);
		Netgame.max_numplayers = config.max_players + 1;
		Netgame.PacketsPerSec = config.pps;
		Netgame.PacketLossPrevention = 1;
		Netgame.AllowedItems = Netgame.MaskAllKnownAllowedItems;
		Netgame.BrightPlayers = 1;
		Netgame.ShowEnemyNames = 1;
		Netgame.NoFriendlyFire = !config.team_damage;
		Netgame.game_flag = dedicated_reactor_rule(Netgame.game_flag, config.mode, config.reactor_invincible);
		Netgame.InvulAppear = 4;
		Netgame.PlayTimeAllowed = d_time_fix{i2f(config.playtime)};
		Netgame.KillGoal = config.kill_goal % 5 == 0 ? config.kill_goal / 5 : 0;
		Netgame.team_vector = 0xaa;
		multi_set_default_team_names(Netgame.team_name);
		GameUniqueState.Difficulty_level = Netgame.difficulty;

		match_controller control(config, catalog, rotation, start_index);
		::dsx::dedicated_admin_settings admin_settings;
		admin_settings.socket_path = config.admin_rpc_socket;
		admin_settings.port = config.admin_rpc_port;
		admin_settings.password = config.admin_password;
		admin_settings.state_dir = config.state_dir;
		dedicated_admin_start(admin_settings, control);
		if (config.single_session)
			dedicated_admin_scoreboard_enable();
		struct admin_cleanup
		{
			~admin_cleanup() { dedicated_admin_stop(); }
		} admin_guard;

		run_matches(config, catalog, start_index, admin, control);
		std::puts("Dedicated server shutting down");
		return EXIT_SUCCESS;
	}
	catch (const std::exception &error)
	{
		std::fprintf(stderr, "Dedicated server: %s\n", error.what());
		return EXIT_FAILURE;
	}
}

}
