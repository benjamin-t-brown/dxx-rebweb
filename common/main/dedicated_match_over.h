/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * The "match over" hold of a single-session dedicated server.
 *
 * When a match reaches its end (kill goal, playtime, reactor, level complete)
 * the server does not finish at once.  It freezes the scoreboard, stops the
 * simulation, tells every pilot who won, and keeps the transport alive for a
 * fixed hold.  Only then does it run its finish sequence.  This class holds
 * the decisions: it owns no sockets and reads no clock, so the main loop and
 * the unit tests drive the same code.
 */

#pragma once

#include "multiinternal.h"
#include "net_udp_v17.h"
#include "player.h"
#include <algorithm>
#include <cstdint>
#include <span>
#include <string>
#include <vector>

namespace dcx {

// How long the frozen match stays on screen before the server finishes.
constexpr std::int64_t dedicated_match_over_hold_ms = 5000;
// The announcement is repeated this often so a dropped datagram is not final.
constexpr std::int64_t dedicated_match_over_resend_ms = 500;

struct match_score
{
	std::string name;
	int kills;
};

struct match_result
{
	udp_packet::match_outcome outcome{udp_packet::match_outcome::no_winner};
	uint16_t kills{};
	std::vector<std::string> names;
};

/* The match leader by kills, as the gateway's winningName reports it: the
 * highest kill count wins and two or more pilots on it tie.  A scoreboard on
 * which nobody scored has no winner.
 */
[[nodiscard]] inline match_result compute_match_result(const std::span<const match_score> scores)
{
	match_result result;
	int best = 0;
	for (const auto &score : scores)
		best = std::max(best, score.kills);
	if (best <= 0)
		return result;
	for (const auto &score : scores)
		if (score.kills == best && result.names.size() < udp_packet::max_match_over_names)
			result.names.push_back(score.name);
	result.kills = static_cast<uint16_t>(std::min<int>(best, UINT16_MAX));
	result.outcome = std::ranges::count_if(scores, [best](const match_score &s) { return s.kills == best; }) > 1
		? udp_packet::match_outcome::tie
		: udp_packet::match_outcome::winner;
	return result;
}

[[nodiscard]] inline match_result compute_team_match_result(const per_team_array<callsign_t> &names, const per_team_array<int16_t> &scores)
{
	const auto blue = scores[team_number::blue];
	const auto red = scores[team_number::red];
	match_result result;
	result.outcome = blue == red ? udp_packet::match_outcome::tie : udp_packet::match_outcome::winner;
	// The announcement carries an unsigned score. Compare the signed totals
	// before flooring that field, since suicides can put either team below zero.
	result.kills = static_cast<uint16_t>(std::max<int>({0, blue, red}));
	if (blue >= red)
		result.names.emplace_back(static_cast<const char *>(names[team_number::blue]));
	if (red >= blue)
		result.names.emplace_back(static_cast<const char *>(names[team_number::red]));
	return result;
}

/* The words a client shows for a result. */
[[nodiscard]] inline std::string match_over_winner_line(const udp_packet::match_over_packet &packet)
{
	switch (packet.outcome)
	{
		case udp_packet::match_outcome::winner:
			return "Winner: " + packet.names.front();
		case udp_packet::match_outcome::tie:
		{
			std::string line = "Tie: ";
			for (std::size_t i = 0; i != packet.names.size(); ++i)
			{
				if (i)
					line += ", ";
				line += packet.names[i];
			}
			return line;
		}
		default:
			return "No winner";
	}
}

/* Commands a pilot may still send while the match is frozen: talking and
 * leaving.  Everything else (movement, fire, pickups, damage, scoring) is
 * dropped. */
[[nodiscard]] constexpr bool match_over_allows_command(const multiplayer_command_t type)
{
	return type == multiplayer_command_t::MULTI_MESSAGE || type == multiplayer_command_t::MULTI_QUIT;
}

class dedicated_match_over
{
public:
	enum class step
	{
		none,	// nothing to do this tick
		resend,	// send the announcement again
		finish,	// run the finish sequence now
	};

	void configure(const std::int64_t hold_ms) { hold = hold_ms; }

	bool active() const { return frozen; }
	const std::string &scoreboard() const { return frozen_scoreboard; }
	const udp_packet::match_over_packet &packet() const { return announcement; }
	// Why the session ended: the match's own reason, or "admin" / "players left" when it was cut short.
	const char *finish_reason() const { return aborted_reason ? aborted_reason : end_reason; }

	/* Freeze the match.  The scoreboard is the one the final result will be
	 * written from; later changes to the live one are ignored.  Returns false
	 * if the match is already frozen. */
	bool begin(const std::int64_t now, const char *const reason, const udp_packet::match_over_reason code,
		std::string scoreboard, match_result result)
	{
		if (frozen)
			return false;
		frozen = true;
		end_reason = reason;
		aborted_reason = nullptr;
		frozen_scoreboard = std::move(scoreboard);
		announcement = {code, result.outcome, result.kills, std::move(result.names)};
		deadline = now + hold;
		next_send = now;
		return true;
	}

	/* Advance the hold.  abort_reason names an event that ends the session at
	 * once (an admin closing the room, every pilot leaving); it skips the
	 * remaining hold. */
	step tick(const std::int64_t now, const char *const abort_reason = nullptr)
	{
		if (!frozen)
			return step::none;
		if (abort_reason)
		{
			aborted_reason = abort_reason;
			return step::finish;
		}
		if (now >= deadline)
			return step::finish;
		if (now >= next_send)
		{
			next_send = now + dedicated_match_over_resend_ms;
			return step::resend;
		}
		return step::none;
	}

private:
	bool frozen{false};
	std::int64_t hold{dedicated_match_over_hold_ms};
	std::int64_t deadline{};
	std::int64_t next_send{};
	const char *end_reason{};
	const char *aborted_reason{};
	std::string frozen_scoreboard;
	udp_packet::match_over_packet announcement{};
};

}
