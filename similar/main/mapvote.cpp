/*
 * This file is part of the DXX-Rebirth project.  See COPYING.txt.
 */

/*
 * Dedicated server glue for the map vote controller in common/main/mapvote.h:
 * routes chat commands and vote_cast packets to the controller and delivers
 * its replies as server notices.
 */

#include "dxxsconf.h"

#if DXX_DEDICATED

#include "dedicated.h"
#include "multi.h"
#include "net_udp.h"
#include "net_udp_rate_limit.h"
#include "net_udp_v17.h"
#include "player.h"

#include <chrono>
#include <cmath>
#include <cctype>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace dsx {
namespace {

std::optional<::dcx::mapvote::controller> vote_controller;
bool rtv_pending = false;
bool vote_dirty = false;

::dcx::mapvote::votekick_controller vote_kick;

/* Temporary /votekick bans, keyed on the port-free IP address so a gateway
 * player reconnecting with a fresh source port is still refused.
 */
::dcx::mapvote::address_ban_list vote_address_bans;

double monotonic_now()
{
	using namespace std::chrono;
	return duration<double>(steady_clock::now().time_since_epoch()).count();
}

std::string lower_copy(const std::string_view text)
{
	return ::dcx::mapvote::lower_ascii(text);
}

// Find a connected player by exact case-insensitive callsign, then by a
// unique prefix.  Returns nothing for an empty or ambiguous query.
std::optional<unsigned> find_player(const std::string_view query)
{
	const auto q = lower_copy(query);
	if (q.empty())
		return std::nullopt;
	std::optional<unsigned> hit;
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
	{
		if (!dedicated_udp_is_voter(i))
			continue;
		const std::string name{static_cast<const char *>(vcplayerptr(i)->callsign)};
		if (lower_copy(name) == q)
			return i;
		if (!hit && lower_copy(name).starts_with(q))
			hit = i;
	}
	return hit;
}

void purge_address_bans(const double now)
{
	vote_address_bans.purge(now);
}

void vote_kick_sync_players()
{
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		if (!dedicated_udp_is_voter(i))
			vote_kick.drop_player(i);
}

}

void dedicated_mapvote_configure(const ::dcx::mapvote::config &config, std::vector<::dcx::mapvote::map_entry> pool, const uint32_t seed)
{
	vote_controller.emplace(config, std::move(pool), seed);
	rtv_pending = false;
	vote_dirty = false;
}

::dcx::mapvote::controller &dedicated_mapvote()
{
	return *vote_controller;
}

void dedicated_mapvote_notice(const std::string_view text)
{
	dedicated_udp_send_notice(-1, ::dcx::mapvote::sanitize_title(text, 200));
}

bool dedicated_mapvote_handle_chat(const unsigned pnum, const std::string_view text)
{
	if (::dcx::mapvote::is_votekick_command(text))
		return dedicated_votekick_handle_chat(pnum, text);
	if (!vote_controller || !::dcx::mapvote::is_vote_command(text))
		return false;
	if (!dedicated_udp_is_voter(pnum))
		return true;	// ignore commands from players that are not in the match
	const std::string name{static_cast<const char *>(vcplayerptr(pnum)->callsign)};
	const auto result = vote_controller->handle_chat(pnum, name, text, dedicated_udp_match_player_count());
	for (const auto &line : result.to_sender)
		dedicated_udp_send_notice(static_cast<int>(pnum), ::dcx::mapvote::sanitize_title(line, 200));
	for (const auto &line : result.to_all)
		dedicated_mapvote_notice(line);
	if (result.rtv_passed)
		rtv_pending = true;
	if (result.vote_changed)
	{
		if (const auto choice = vote_controller->vote_of(pnum))
			dedicated_udp_set_vote_choice(pnum, static_cast<uint8_t>(*choice));
		vote_dirty = true;
	}
	return result.handled;
}

void dedicated_mapvote_cast(const unsigned pnum, const uint8_t option_index)
{
	if (vote_controller && vote_controller->cast_vote(pnum, option_index))
		vote_dirty = true;
}

bool dedicated_mapvote_take_rtv()
{
	return std::exchange(rtv_pending, false);
}

bool dedicated_mapvote_take_dirty()
{
	return std::exchange(vote_dirty, false);
}

void dedicated_mapvote_sync_players()
{
	if (!vote_controller)
		return;
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		if (!dedicated_udp_is_voter(i) && vote_controller->vote_of(i))
		{
			vote_controller->drop_player(i);
			dedicated_udp_set_vote_choice(i, ::dcx::udp_packet::vote_no_selection);
			vote_dirty = true;
		}
}

/* ------------------------------------------------------------ vote kick */

bool dedicated_votekick_handle_chat(const unsigned pnum, const std::string_view text)
{
	if (!::dcx::mapvote::is_votekick_command(text))
		return false;
	// Commands from players that are not in the match are ignored, like the
	// other vote commands.
	if (!dedicated_udp_is_voter(pnum))
		return true;
	vote_kick_sync_players();
	auto argument = text;
	const auto space = argument.find_first_of(" \t");
	argument = space == argument.npos ? std::string_view{} : argument.substr(space + 1);
	while (!argument.empty() && std::isspace(static_cast<unsigned char>(argument.front())))
		argument.remove_prefix(1);
	while (!argument.empty() && std::isspace(static_cast<unsigned char>(argument.back())))
		argument.remove_suffix(1);
	if (argument.empty())
	{
		dedicated_udp_send_notice(static_cast<int>(pnum), "Usage: /votekick <callsign>");
		return true;
	}
	const auto target = find_player(argument);
	if (!target)
	{
		dedicated_udp_send_notice(static_cast<int>(pnum), "No connected player matches '" + ::dcx::mapvote::sanitize_title(argument, 20) + "'");
		return true;
	}
	const std::string voter_name{static_cast<const char *>(vcplayerptr(pnum)->callsign)};
	const std::string target_name{static_cast<const char *>(vcplayerptr(*target)->callsign)};
	const auto now = monotonic_now();
	const auto result = vote_kick.request(pnum, *target, target_name, now, dedicated_udp_match_player_count());
	const auto progress = std::to_string(result.votes) + "/" + std::to_string(result.needed);
	switch (result.outcome)
	{
		case ::dcx::mapvote::votekick_controller::status::started:
			dedicated_mapvote_notice(voter_name + " started a vote to kick " + target_name + " (" + progress + "). Type /votekick " + target_name);
			break;
		case ::dcx::mapvote::votekick_controller::status::counted:
			dedicated_mapvote_notice(voter_name + " voted to kick " + target_name + " (" + progress + ")");
			break;
		case ::dcx::mapvote::votekick_controller::status::passed:
		{
			dedicated_mapvote_notice(target_name + " was vote-kicked (" + progress + ")");
			dedicated_udp_kick_player(*target);
			break;
		}
		case ::dcx::mapvote::votekick_controller::status::already_voted:
			dedicated_udp_send_notice(static_cast<int>(pnum), "You already voted to kick " + target_name + " (" + progress + ")");
			break;
		case ::dcx::mapvote::votekick_controller::status::cooldown:
			dedicated_udp_send_notice(static_cast<int>(pnum), "Wait " + std::to_string(result.cooldown_left) + "s before starting another vote kick");
			break;
		case ::dcx::mapvote::votekick_controller::status::self:
			dedicated_udp_send_notice(static_cast<int>(pnum), "You cannot vote-kick yourself");
			break;
		case ::dcx::mapvote::votekick_controller::status::poll_open:
			dedicated_udp_send_notice(static_cast<int>(pnum), "A vote to kick " + result.target + " is already open");
			break;
		case ::dcx::mapvote::votekick_controller::status::no_target:
			dedicated_udp_send_notice(static_cast<int>(pnum), "There is nobody to vote-kick right now");
			break;
	}
	return true;
}

bool dedicated_votekick_name_banned(const std::string_view name)
{
	const auto now = monotonic_now();
	vote_kick.purge(now);
	return vote_kick.name_banned(name, now);
}

void dedicated_votekick_note_address(const ::dcx::_sockaddr &addr)
{
	const auto now = monotonic_now();
	purge_address_bans(now);
	const auto ip = ::dcx::udp_packet::request_ip(addr);
	if (!ip)
		return;
	vote_address_bans.add(*ip, now + vote_kick.settings().session_ban_sec);
}

bool dedicated_votekick_ingress_banned(const ::dcx::_sockaddr &addr)
{
	const auto now = monotonic_now();
	purge_address_bans(now);
	const auto ip = ::dcx::udp_packet::request_ip(addr);
	return ip && vote_address_bans.contains(*ip, now);
}

void dedicated_votekick_tick()
{
	const auto now = monotonic_now();
	purge_address_bans(now);
	vote_kick.purge(now);
	// Drop votes and cooldowns of departed slots even when no new command
	// arrives, so a slot reused by a fresh player never inherits them.
	vote_kick_sync_players();
}

}

#endif
