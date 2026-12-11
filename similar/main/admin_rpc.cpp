/*
 * This file is part of the DXX-Rebirth project.  See COPYING.txt.
 */

/*
 * Dedicated server administration: the local JSON-RPC control socket, the
 * persistent banlist, and the in-game /admin chat commands.  The logic lives
 * in common/main/admin_rpc.h; this file connects it to the game and sockets.
 *
 * Control socket: newline-delimited JSON-RPC 2.0.  On Unix the server listens
 * on a stream Unix domain socket (mode 0600).  On every platform it can also
 * listen on a TCP port bound to 127.0.0.1 (the only choice on Windows).
 */

#include "dxxsconf.h"

#if DXX_DEDICATED

#include "admin_rpc.h"
#include "d_levelstate.h"
#include "dedicated.h"
#include "multi.h"
#if DXX_USE_UDP
#include "net_anticheat.h"
#endif
#include "net_udp.h"
#include "player.h"
#include "strutil.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstdio>
#include <ctime>
#include <filesystem>
#include <memory>
#include <optional>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#endif

namespace dsx {
namespace {

namespace admin = ::dcx::admin;
using admin::json::value;

#ifdef _WIN32
using socket_t = SOCKET;
constexpr socket_t invalid_socket = INVALID_SOCKET;
void close_socket(const socket_t s) { closesocket(s); }
bool make_nonblocking(const socket_t s)
{
	u_long on = 1;
	return ioctlsocket(s, FIONBIO, &on) == 0;
}
bool would_block() { const auto e = WSAGetLastError(); return e == WSAEWOULDBLOCK || e == WSAEINTR; }
#else
using socket_t = int;
constexpr socket_t invalid_socket = -1;
void close_socket(const socket_t s) { close(s); }
bool make_nonblocking(const socket_t s)
{
	const auto flags = fcntl(s, F_GETFL, 0);
	return flags >= 0 && fcntl(s, F_SETFL, flags | O_NONBLOCK) == 0;
}
bool would_block()
{
#if EAGAIN != EWOULDBLOCK
	if (errno == EWOULDBLOCK)
		return true;
#endif
	return errno == EAGAIN || errno == EINTR;
}
#endif

int64_t unix_now()
{
	return static_cast<int64_t>(std::time(nullptr));
}

int64_t steady_ms()
{
	return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

std::optional<admin::ip_addr> to_ip(const _sockaddr &a)
{
	admin::ip_addr out;
	switch (a.sa.sa_family)
	{
		case AF_INET:
			out.bytes[10] = out.bytes[11] = 0xff;
			std::memcpy(&out.bytes[12], &a.sin.sin_addr, 4);
			return out;
#if DXX_USE_IPv6
		case AF_INET6:
			std::memcpy(out.bytes.data(), &a.sin6.sin6_addr, 16);
			return out;
#endif
		default:
			return std::nullopt;
	}
}

bool slot_in_use(const unsigned slot)
{
	return slot >= 1 && slot < std::min(N_players, MAX_PLAYERS) &&
		player_connection_is_participant(vcplayerptr(slot)->connected);
}

std::string slot_ip(const unsigned slot)
{
	if (!slot_in_use(slot))
		return {};
	const auto ip = to_ip(Netgame.players[slot].protocol.udp.addr);
	return ip ? admin::format_ip(*ip) : std::string{};
}

std::string slot_name(const unsigned slot)
{
	if (slot >= MAX_PLAYERS)
		return {};
	return admin::sanitize_text(static_cast<const char *>(vcplayerptr(slot)->callsign), CALLSIGN_LEN);
}

const char *state_name(const player_connection_status s)
{
	switch (s)
	{
		case player_connection_status::playing: return "playing";
		case player_connection_status::waiting: return "waiting";
		case player_connection_status::died_in_mine: return "died";
		case player_connection_status::found_secret: return "secret";
		case player_connection_status::escape_tunnel: return "escaping";
		case player_connection_status::end_menu: return "end_menu";
		case player_connection_status::dedicated_host: return "host";
		default: return "disconnected";
	}
}

class server_players final : public admin::player_control
{
public:
	std::set<std::string> muted_ips;
	const admin::banlist *bans = nullptr;

	admin::json::value players() override
	{
		auto list = value::make_array();
		const auto *chat = chat_sessions;
		for (unsigned i = 1; i < std::min(N_players, MAX_PLAYERS); ++i)
		{
			if (!slot_in_use(i))
				continue;
			const auto &player = *vcplayerptr(i);
			auto o = value::make_object();
			const auto ip = slot_ip(i);
			o.set("slot", i);
			o.set("name", slot_name(i));
			o.set("state", state_name(player.connected));
			o.set("ip", ip);
			if (+(Game_mode & GM_TEAM))
				o.set("team", multi_get_team_from_player(Netgame, i) == team_number::red ? "red" : "blue");
			else
				o.set("team", value());
			o.set("muted", muted_ips.contains(ip));
			o.set("admin", chat && chat->authed(i, ip));
#if DXX_USE_UDP
			o.set("anticheat_score", ::dcx::anticheat::runtime::strikes(i));
#else
			o.set("anticheat_score", 0u);
#endif
			/* A pilot at the end-of-level menu still has real totals; only slots that
			 * are not in the match report zeros. */
			if (player.connected == player_connection_status::playing || player.connected == player_connection_status::end_menu)
			{
				const auto &info = LevelUniqueObjectState.Objects.vcptr(player.objnum)->ctype.player_info;
				o.set("kills", info.net_kills_total);
				o.set("deaths", info.net_killed_total);
			}
			else
			{
				o.set("kills", 0);
				o.set("deaths", 0);
			}
			/* Where the pilot's ship is, in level units.  Loopback-only tooling
			 * (the spawn-spread harness) reads these through the room's RPC
			 * socket; `spawned` is false until the pilot's first spawn arrived. */
			const auto &ship = *LevelUniqueObjectState.Objects.vcptr(player.objnum);
			auto pos = value::make_object();
			pos.set("x", f2fl(ship.pos.x));
			pos.set("y", f2fl(ship.pos.y));
			pos.set("z", f2fl(ship.pos.z));
			o.set("spawned", ship.type == object_type::OBJ_PLAYER);
			o.set("segnum", static_cast<unsigned>(ship.segnum));
			o.set("pos", std::move(pos));
			o.set("radius", f2fl(ship.size));
			list.push_back(std::move(o));
		}
		return list;
	}

	admin::result resolve_player(const std::string_view query) override
	{
		if (query.empty())
			return admin::result::fail("no player specified");
		if (query.size() <= 3 && std::ranges::all_of(query, [](const char c) { return c >= '0' && c <= '9'; }))
		{
			const auto slot = static_cast<unsigned>(std::stoul(std::string(query)));
			if (!slot_in_use(slot))
				return admin::result::fail("no player in slot " + std::string(query));
			return admin::result::success(value(slot));
		}
		std::optional<unsigned> exact, prefix;
		bool ambiguous = false;
		for (unsigned i = 1; i < std::min(N_players, MAX_PLAYERS); ++i)
		{
			if (!slot_in_use(i))
				continue;
			const auto name = slot_name(i);
			if (name.size() == query.size() && !d_strnicmp(name.c_str(), query.data(), query.size()))
				exact = i;
			else if (name.size() > query.size() && !d_strnicmp(name.c_str(), query.data(), query.size()))
			{
				ambiguous = ambiguous || prefix.has_value();
				prefix = i;
			}
		}
		if (exact)
			return admin::result::success(value(*exact));
		if (ambiguous)
			return admin::result::fail("several players match that name");
		if (prefix)
			return admin::result::success(value(*prefix));
		return admin::result::fail("no such player");
	}

	std::string player_name(const unsigned slot) override { return slot_name(slot); }
	std::string player_ip(const unsigned slot) override { return slot_ip(slot); }

	admin::result kick(const unsigned slot, const std::string_view reason) override
	{
		if (!slot_in_use(slot))
			return admin::result::fail("player is not connected");
		const auto name = slot_name(slot);
		dedicated_udp_send_notice(-1, admin::sanitize_text(name + " was kicked" + (reason.empty() ? "" : ": " + std::string(reason)), 120));
		multi::udp::dispatch->kick_player(Netgame.players[slot].protocol.udp.addr, kick_player_reason::kicked);
		return admin::result::success();
	}

	admin::result move_team(const unsigned slot, const admin::team_choice team) override
	{
		if (!slot_in_use(slot))
			return admin::result::fail("player is not connected");
		if (!dedicated_udp_set_team(slot, team == admin::team_choice::red))
			return admin::result::fail("the game is not a team game");
		return admin::result::success();
	}

	admin::result mute(const unsigned slot, const bool muted) override
	{
		const auto ip = slot_ip(slot);
		if (ip.empty())
			return admin::result::fail("player is not connected");
		if (muted)
			muted_ips.insert(ip);
		else
			muted_ips.erase(ip);
		return admin::result::success();
	}

	admin::result say(const std::string_view text) override
	{
		dedicated_udp_send_notice(-1, admin::sanitize_text("[Admin] " + std::string(text), 200));
		return admin::result::success();
	}

	admin::result lobby_say(const std::string_view callsign, const std::string_view text) override
	{
		/* A lobby line appears in the live match's HUD chat, badged so players
		 * can tell it came from the waiting lobby rather than a pilot. */
		dedicated_udp_send_notice(-1, admin::sanitize_text("[Lobby] " + std::string(callsign) + ": " + std::string(text), 200));
		return admin::result::success();
	}

	void notify(const unsigned slot, const std::string_view text) override
	{
		dedicated_udp_send_notice(static_cast<int>(slot), admin::sanitize_text(text, 200));
	}

	unsigned enforce_bans(const admin::banlist &list, const int64_t now) override
	{
		unsigned count = 0;
		for (unsigned i = 1; i < std::min(N_players, MAX_PLAYERS); ++i)
		{
			if (!slot_in_use(i))
				continue;
			const auto ip = to_ip(Netgame.players[i].protocol.udp.addr);
			if (ip && list.find(*ip, now))
			{
				multi::udp::dispatch->kick_player(Netgame.players[i].protocol.udp.addr, kick_player_reason::kicked);
				++count;
			}
		}
		return count;
	}

	admin::chat_admin *chat_sessions = nullptr;
};

struct client
{
	socket_t fd = invalid_socket;
	std::string in;
	std::string out;
	int64_t last_activity = 0;
	bool closing = false;
};

constexpr std::size_t max_clients = 8;
constexpr int64_t idle_timeout_ms = 120000;
constexpr std::size_t max_pending_output = 1u << 20;

struct admin_state
{
	admin::banlist bans;
	admin::event_log events;
	server_players players;
	struct chat_budget
	{
		int64_t window = 0;
		unsigned count = 0;
	};
	/* Engine-side flood guard for the chat that is relayed to a lobby.  The
	 * gateway rate-limits again on its side. */
	std::array<chat_budget, MAX_PLAYERS> chat_budgets{};
	std::filesystem::path bans_path;
	std::unique_ptr<admin::admin_core> core;
	std::unique_ptr<admin::rpc_dispatcher> rpc;
	std::unique_ptr<admin::chat_admin> chat;
	std::vector<socket_t> listeners;
	std::string unix_path;
	std::vector<client> clients;
	int64_t last_purge = 0;
	struct slot_snapshot
	{
		bool in_use = false;
		std::string name;
	};
	std::array<slot_snapshot, MAX_PLAYERS> slots;

	void save_bans()
	{
		if (!bans.save_file(bans_path, unix_now()))
			std::fprintf(stderr, "Admin: cannot write %s\n", bans_path.string().c_str());
	}

	void close_client(client &c)
	{
		if (c.fd != invalid_socket)
			close_socket(c.fd);
		c.fd = invalid_socket;
	}

	void flush(client &c)
	{
		while (!c.out.empty() && c.fd != invalid_socket)
		{
			const auto n = send(c.fd, c.out.data(), static_cast<int>(std::min<std::size_t>(c.out.size(), 65536)), 0);
			if (n > 0)
				c.out.erase(0, static_cast<std::size_t>(n));
			else if (n < 0 && would_block())
				break;
			else
			{
				close_client(c);
				return;
			}
		}
		if (c.closing && c.out.empty())
			close_client(c);
	}

	void process_input(client &c)
	{
		for (unsigned budget = 0; budget != 32 && c.fd != invalid_socket; ++budget)
		{
			const auto newline = c.in.find('\n');
			if (newline == std::string::npos)
			{
				if (c.in.size() > admin::max_rpc_line)
				{
					c.out += admin::rpc_dispatcher::error_response({}, admin::rpc_error::invalid_request, "request too large") + "\n";
					c.closing = true;
					c.in.clear();
				}
				return;
			}
			auto line = std::string_view(c.in).substr(0, newline);
			if (!line.empty() && line.back() == '\r')
				line.remove_suffix(1);
			if (!admin::detail::trim(line).empty())
			{
				const auto reply = rpc->handle_line(line);
				if (!reply.empty())
					c.out += reply + "\n";
			}
			c.in.erase(0, newline + 1);
			if (c.out.size() > max_pending_output)
			{
				c.closing = true;
				return;
			}
		}
	}

	void poll_sockets()
	{
		const auto now = steady_ms();
		for (const auto listener : listeners)
			for (unsigned i = 0; i != 4 && clients.size() < max_clients; ++i)
			{
				const auto fd = accept(listener, nullptr, nullptr);
				if (fd == invalid_socket)
					break;
				if (!make_nonblocking(fd))
				{
					close_socket(fd);
					continue;
				}
				clients.push_back({fd, {}, {}, now, false});
			}
		for (auto &c : clients)
		{
			if (c.fd == invalid_socket)
				continue;
			if (!c.closing)
			{
				std::array<char, 4096> buf;
				for (unsigned i = 0; i != 8; ++i)
				{
					const auto n = recv(c.fd, buf.data(), static_cast<int>(buf.size()), 0);
					if (n > 0)
					{
						c.in.append(buf.data(), static_cast<std::size_t>(n));
						c.last_activity = now;
						if (c.in.size() > 2 * admin::max_rpc_line)
							break;
					}
					else if (n == 0 || !would_block())
					{
						c.closing = true;
						c.in.clear();
						break;
					}
					else
						break;
				}
				process_input(c);
			}
			flush(c);
			if (c.fd != invalid_socket && now - c.last_activity > idle_timeout_ms)
				close_client(c);
		}
		std::erase_if(clients, [](const client &c) { return c.fd == invalid_socket; });
	}

	void track_players()
	{
		for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		{
			const bool in_use = slot_in_use(i);
			auto &snap = slots[i];
			if (in_use && !snap.in_use)
			{
				snap.name = slot_name(i);
				events.push(unix_now(), "join", snap.name + " joined from " + slot_ip(i));
			}
			else if (!in_use && snap.in_use)
			{
				events.push(unix_now(), "leave", snap.name + " left");
				chat->drop_slot(i);
			}
			snap.in_use = in_use;
		}
	}
};

std::unique_ptr<admin_state> state;

/* Authoritative per-participant totals for the whole match.  A participant is one
 * join of one slot: two pilots may share a callsign and a slot is reused, so
 * neither keys the record.  Each record holds the LAST authoritative value read
 * from the pilot's object (captured when they join, when the loop observes a
 * change, when they disconnect and when the result is serialized), so a legal
 * score drop is reported as it stands and a pilot who left early stays listed. */
class match_ledger
{
	struct participant
	{
		unsigned slot;
		std::string name;
		std::string team;	// empty: not a team game
		std::string state;
		int kills = 0;
		int deaths = 0;
	};
	/* Only a single-session server consumes the ledger (it becomes final.json);
	 * a standalone rotating server would grow it for the life of the process. */
	bool enabled = false;
	std::vector<participant> list;	// in join order
	std::array<std::optional<std::size_t>, MAX_PLAYERS> active{};
	/* The record a slot last held: a retained slot reclaimed by its owner resumes
	 * it (the engine keeps that slot's totals), while a fresh join starts a new one. */
	std::array<std::optional<std::size_t>, MAX_PLAYERS> last{};

	void capture(const unsigned slot, participant &p)
	{
		const auto &player = *vcplayerptr(slot);
		const auto &info = LevelUniqueObjectState.Objects.vcptr(player.objnum)->ctype.player_info;
		p.name = slot_name(slot);
		p.kills = info.net_kills_total;
		p.deaths = info.net_killed_total;
		if (+(Game_mode & GM_TEAM))
			p.team = multi_get_team_from_player(Netgame, slot) == team_number::red ? "red" : "blue";
	}
public:
	void enable() { enabled = true; }
	void joined(const unsigned slot)
	{
		if (!enabled || slot < 1 || slot >= MAX_PLAYERS)
			return;
		if (active[slot])
			left(slot, false);
		participant p{.slot = slot, .name = {}, .team = {}, .state = "playing"};
		capture(slot, p);
		active[slot] = last[slot] = list.size();
		list.push_back(std::move(p));
	}
	void resumed(const unsigned slot)
	{
		if (!enabled)
			return;
		if (!last[slot])
			return joined(slot);
		active[slot] = last[slot];
		auto &p = list[*last[slot]];
		capture(slot, p);
		p.state = state_name(vcplayerptr(slot)->connected);
	}
	/* capture_now: read the pilot's final totals; false when the slot's object may
	 * already belong to someone else. */
	void left(const unsigned slot, const bool capture_now)
	{
		if (slot >= MAX_PLAYERS || !active[slot])
			return;
		auto &p = list[*active[slot]];
		if (capture_now)
			capture(slot, p);
		p.state = "disconnected";
		active[slot].reset();
	}
	void observe()
	{
		if (!enabled)
			return;
		for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		{
			const bool in_use = i < N_players && slot_in_use(i);
			/* A slot in use with no active record was reclaimed without a new join. */
			if (in_use && !active[i])
				resumed(i);
			else if (in_use)
			{
				auto &p = list[*active[i]];
				capture(i, p);
				p.state = state_name(vcplayerptr(i)->connected);
			}
			else if (active[i])
				left(i, false);
		}
	}
	void reset()
	{
		list.clear();
		active = {};
		last = {};
	}
	std::string json()
	{
		observe();
		auto out = value::make_array();
		for (const auto &p : list)
		{
			auto o = value::make_object();
			o.set("slot", p.slot);
			o.set("name", p.name);
			o.set("state", p.state);
			o.set("team", p.team.empty() ? value() : value(p.team));
			o.set("kills", p.kills);
			o.set("deaths", p.deaths);
			out.push_back(std::move(o));
		}
		return admin::json::dump(out);
	}
};

match_ledger ledger;

class stream_listener
{
public:
	static socket_t make_inet(const uint16_t port)
	{
		const auto fd = socket(AF_INET, SOCK_STREAM, 0);
		if (fd == invalid_socket)
			return fd;
#ifndef _WIN32
		const int on = 1;
		setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char *>(&on), sizeof(on));
#endif
		sockaddr_in address{};
		address.sin_family = AF_INET;
		address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
		address.sin_port = htons(port);
		if (bind(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address)) != 0 || listen(fd, 8) != 0 || !make_nonblocking(fd))
		{
			close_socket(fd);
			return invalid_socket;
		}
		return fd;
	}
#ifndef _WIN32
	static socket_t make_unix(const std::string &path)
	{
		sockaddr_un address{};
		if (path.size() >= sizeof(address.sun_path))
			return invalid_socket;
		address.sun_family = AF_UNIX;
		path.copy(address.sun_path, path.size());
		// Replace a stale socket left by a crashed server, but never any other file.
		struct stat st;
		if (lstat(path.c_str(), &st) == 0 && S_ISSOCK(st.st_mode))
			unlink(path.c_str());
		const auto fd = socket(AF_UNIX, SOCK_STREAM, 0);
		if (fd < 0)
			return invalid_socket;
		const auto mask = umask(0077);
		const auto bound = bind(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address));
		umask(mask);
		if (bound != 0 || listen(fd, 8) != 0 || !make_nonblocking(fd))
		{
			close_socket(fd);
			return invalid_socket;
		}
		return fd;
	}
#endif
};

}

void dedicated_admin_start(const dedicated_admin_settings &settings, ::dcx::admin::match_control &match)
{
	auto s = std::make_unique<admin_state>();
	const auto dir = settings.state_dir.empty() ? std::filesystem::path{"."} : std::filesystem::path{settings.state_dir};
	std::error_code ec;
	std::filesystem::create_directories(dir, ec);
	s->bans_path = dir / "bans.json";
	if (!s->bans.load_file(s->bans_path, unix_now()))
		throw std::runtime_error("Cannot parse " + s->bans_path.string() + "; fix or remove it");
	s->bans.purge(unix_now());
	s->players.bans = &s->bans;
	auto *raw = s.get();
	s->core = std::make_unique<admin::admin_core>(match, s->players, s->bans, s->events, unix_now, [raw] { raw->save_bans(); });
	s->rpc = std::make_unique<admin::rpc_dispatcher>(*s->core);
	s->chat = std::make_unique<admin::chat_admin>(*s->core, admin::credential(settings.password));
	s->players.chat_sessions = s->chat.get();
#ifndef _WIN32
	if (!settings.socket_path.empty())
	{
		const auto fd = stream_listener::make_unix(settings.socket_path);
		if (fd == invalid_socket)
			throw std::runtime_error("Cannot listen on admin_rpc_socket " + settings.socket_path);
		s->listeners.push_back(fd);
		s->unix_path = settings.socket_path;
	}
#else
	if (!settings.socket_path.empty())
		throw std::runtime_error("admin_rpc_socket requires a Unix server; use admin_rpc_port on Windows");
#endif
	if (settings.port)
	{
		const auto fd = stream_listener::make_inet(settings.port);
		if (fd == invalid_socket)
			throw std::runtime_error("Cannot listen on 127.0.0.1:" + std::to_string(settings.port));
		s->listeners.push_back(fd);
	}
	if (!settings.password.empty() && settings.password.size() < 8 && !settings.password.starts_with("sha256:"))
		std::fprintf(stderr, "Admin: admin_password is shorter than 8 characters\n");
	std::printf("Admin: %zu ban(s) loaded from %s; %zu control listener(s)\n",
		s->bans.all().size(), s->bans_path.string().c_str(), s->listeners.size());
	s->events.push(unix_now(), "start", "dedicated server started");
	state = std::move(s);
}

void dedicated_admin_poll()
{
	ledger.observe();
	if (!state)
		return;
	const auto now = unix_now();
	if (now != state->last_purge)
	{
		state->last_purge = now;
		if (state->bans.purge(now))
			state->save_bans();
	}
	state->track_players();
	state->poll_sockets();
}

std::string dedicated_admin_scoreboard_json()
{
	return ledger.json();
}

void dedicated_admin_participant_joined(const unsigned pnum)
{
	ledger.joined(pnum);
}

void dedicated_admin_participant_left(const unsigned pnum)
{
	ledger.left(pnum, true);
}

void dedicated_admin_participant_resumed(const unsigned pnum)
{
	if (pnum >= 1 && pnum < MAX_PLAYERS)
		ledger.resumed(pnum);
}

void dedicated_admin_scores_changed()
{
	ledger.observe();
}

void dedicated_admin_scoreboard_reset()
{
	ledger.reset();
}

void dedicated_admin_scoreboard_enable()
{
	ledger.enable();
}

void dedicated_admin_stop()
{
	if (!state)
		return;
	for (auto &c : state->clients)
		state->close_client(c);
	for (const auto fd : state->listeners)
		close_socket(fd);
#ifndef _WIN32
	if (!state->unix_path.empty())
		unlink(state->unix_path.c_str());
#endif
	state.reset();
}

bool dedicated_admin_ingress_banned(const _sockaddr &address)
{
	if (!state || state->bans.all().empty())
		return false;
	const auto ip = to_ip(address);
	return ip && state->bans.find(*ip, unix_now());
}

bool dedicated_admin_is_muted(const unsigned pnum)
{
	return state && !state->players.muted_ips.empty() && state->players.muted_ips.contains(slot_ip(pnum));
}

void dedicated_admin_chat(const unsigned pnum, const std::string_view text)
{
	if (!state)
		return;
	const auto ip = slot_ip(pnum);
	if (ip.empty())
		return;
	// Only the reply reaches the player; the line itself is never relayed or logged.
	for (const auto &line : state->chat->handle(pnum, ip, text, steady_ms()))
		state->players.notify(pnum, line);
}

void dedicated_admin_event(const std::string_view type, const std::string_view message)
{
	if (state)
		state->events.push(unix_now(), std::string(type), std::string(message));
}

void dedicated_chat_observe(const unsigned pnum, const std::string_view text)
{
	if (!state || pnum == 0 || pnum >= MAX_PLAYERS)
		return;
	if (slot_ip(pnum).empty())
		return;
	const auto name = slot_name(pnum);
	if (name.empty())
		return;
	// /admin and vote commands are consumed before this hook is reached; clean
	// the line again so no control character reaches the gateway.
	const auto clean = admin::sanitize_text(text, 200);
	if (clean.empty())
		return;
	auto &budget = state->chat_budgets[pnum];
	const auto now = steady_ms();
	if (!budget.window || now - budget.window >= 10000)
	{
		budget.window = now;
		budget.count = 0;
	}
	if (budget.count >= 6)
		return;
	++budget.count;
	state->core->chats.push(name, clean);
}

}

#endif
