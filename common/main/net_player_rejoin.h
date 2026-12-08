/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Rejoin identity and disconnected-player retention policies.
 *
 * These are the pure decisions used by the host when a client asks to join a
 * match that is already running:
 *
 *   - does the request match a retained disconnected player slot, so that the
 *     same slot (and therefore its kills, deaths and score) can be reclaimed?
 *   - does the request address an identity that is still actively connected,
 *     in which case it must not be allowed to take that slot over?
 *   - on an always-active public server, has a disconnected slot been greyed
 *     out for long enough to be pruned and reused?
 *
 * Keeping the decisions here lets both games exercise them in Boost.Test
 * without a live game, socket or level.
 */

#pragma once

#include "player-callsign.h"
#include <array>
#include <cstddef>
#include <cstdint>
#include <span>

namespace dcx::multi_rejoin {

/* The address part of an identity, in the same IPv4-mapped-IPv6 form used by
 * the join rate limiter.  Ports are deliberately excluded: a native client
 * rebinds, and every gateway WebSocket is given a fresh virtual port.
 */
using address_key = std::array<uint8_t, 16>;

struct identity
{
	/* A stable, gateway-signed session identity.  Zero means that the
	 * transport has no stable identity (native UDP).
	 */
	uint64_t session{};
	/* The verified account id, when the gateway has one.  Zero means none.
	 * The join code prefers this over the session token, then falls back to
	 * the normalized callsign and remote IP.
	 */
	uint64_t account{};
	address_key address{};
	bool has_address{};
	callsign_t callsign{};
};

enum class slot_state : uint8_t
{
	/* Unused, or a pruned slot that is available for a brand-new player. */
	free,
	/* Retained for the duration of the match so that the player can rejoin
	 * their exact slot after a disconnect.
	 */
	disconnected,
	/* Actively connected.  Never reclaimable, never prunable. */
	connected,
};

struct slot
{
	slot_state state{slot_state::free};
	identity id{};
};

enum class match_reason : uint8_t
{
	none,
	account,
	session,
	callsign_address,
};

struct reclaim_result
{
	/* The 1-based player slot to reclaim, or 0 for none. */
	unsigned slot{};
	match_reason reason{match_reason::none};
	/* The request names an identity that is still actively connected.  The
	 * join must be refused rather than allowed to take the slot over.
	 */
	bool conflict{};
	explicit operator bool() const
	{
		return slot != 0;
	}
};

[[nodiscard]] constexpr bool same_address(const identity &a, const identity &b)
{
	return a.has_address && b.has_address && a.address == b.address;
}

[[nodiscard]] constexpr bool has_verified_identity(const identity &who)
{
	return who.account != 0 || who.session != 0;
}

namespace detail {

[[nodiscard]] inline reclaim_result match_one(const std::span<const slot> slots, const std::size_t i,
	const match_reason reason, const bool token_matches)
{
	if (!token_matches)
		return {};
	switch (slots[i].state)
	{
		case slot_state::connected:
			/* A stable identity and an active slot is a duplicate session,
			 * not a rejoin.  Refuse it; never hand the slot over. */
			return {0, match_reason::none, true};
		case slot_state::disconnected:
			return {static_cast<unsigned>(i), reason, false};
		case slot_state::free:
			/* A pruned slot keeps no identity, so nothing to reclaim. */
			return {};
	}
	return {};
}

}

/* Decide whether the requester may reclaim a retained disconnected slot.
 *
 * The caller passes one entry per allocated player slot.  Index 0 is unused
 * (the host slot in a dedicated game).
 *
 * Precedence:
 *   1. verified account id
 *   2. signed gateway session identity
 *   3. normalized callsign plus remote IP, but only when the request carries
 *      no stable identity at all
 *
 * A stable identity that matches an actively connected slot is a conflict.
 * A callsign/address pair that matches an active slot is also refused, which
 * preserves the pre-existing rule that a duplicate join from the same address
 * cannot replace the connected player.
 */
[[nodiscard]] inline reclaim_result find_reclaim_slot(const std::span<const slot> slots, const identity &who)
{
	if (who.account)
		for (std::size_t i = 1; i < slots.size(); ++i)
		{
			const auto r = detail::match_one(slots, i, match_reason::account, slots[i].id.account == who.account);
			if (r.slot || r.conflict)
				return r;
		}

	if (who.session)
		for (std::size_t i = 1; i < slots.size(); ++i)
		{
			const auto r = detail::match_one(slots, i, match_reason::session, slots[i].id.session == who.session);
			if (r.slot || r.conflict)
				return r;
		}

	if (!has_verified_identity(who) && who.has_address && who.callsign[0u] != '\0')
		for (std::size_t i = 1; i < slots.size(); ++i)
		{
			if (!(slots[i].id.callsign == who.callsign && same_address(slots[i].id, who)))
				continue;
			switch (slots[i].state)
			{
				case slot_state::connected:
					/* A duplicate join from the same address still may not
					 * replace the live player. */
					return {0, match_reason::none, true};
				case slot_state::disconnected:
					/* A bare callsign plus a shared NAT/LAN address must
					 * never overwrite the retained slot of a verified
					 * session/account owner, or the real player could lose
					 * their slot and statistics. */
					if (has_verified_identity(slots[i].id))
						continue;
					return {static_cast<unsigned>(i), match_reason::callsign_address, false};
				case slot_state::free:
					continue;
			}
		}

	return {};
}

/* The lowest free slot at or below the current player count.  The caller uses
 * this to reuse a pruned slot instead of extending the roster; zero means
 * that no free slot exists and the caller should append one if possible.
 */
[[nodiscard]] constexpr unsigned first_free_slot(const std::span<const slot> slots)
{
	for (std::size_t i = 1; i < slots.size(); ++i)
		if (slots[i].state == slot_state::free)
			return static_cast<unsigned>(i);
	return 0;
}

/* Public always-active servers prune; private/player-created rooms retain
 * greyed-out players for the whole match.
 */
enum class server_visibility : uint8_t
{
	public_server,
	private_server,
};

[[nodiscard]] constexpr bool default_prune_disconnected(const server_visibility visibility)
{
	return visibility == server_visibility::public_server;
}

/* A connected client mirrors the host's transmitted roster slot by slot.  A
 * slot is a compacted hole (hidden from the scoreboard) only when the host
 * reports it disconnected *and* its callsign has been cleared by pruning.  A
 * disconnected slot that still has a callsign is a retained greyed-out player
 * and must stay visible so that it can be reclaimed.
 */
[[nodiscard]] constexpr bool roster_slot_is_pruned(const bool disconnected, const bool callsign_empty)
{
	return disconnected && callsign_empty;
}

/* A client can observe its roster through the host's authoritative sync or
 * game-info snapshot, or through a live data frame from the slot's owner.  A
 * live frame proves that the slot is connected, so it clears a stale
 * compacted-hole flag even when an earlier snapshot described the slot as
 * pruned.  This matters across a dedicated level change, which does not call
 * multi_new_game() to reset the client player array.
 */
enum class roster_source : uint8_t
{
	sync,
	live_packet,
};

[[nodiscard]] constexpr bool observed_slot_is_vacated(const roster_source source, const bool disconnected, const bool callsign_empty)
{
	if (source == roster_source::live_packet)
		return false;
	return roster_slot_is_pruned(disconnected, callsign_empty);
}

/* Only a newly allocated player starts with an empty kill-goal counter.  A
 * player reclaiming their retained slot keeps the progress earned before the
 * disconnect, so a rejoin cannot reset a Kill Goal / CTF / Hoard score.
 */
[[nodiscard]] constexpr bool activation_resets_kill_goal(const bool reclaimed_slot)
{
	return !reclaimed_slot;
}

/* A disconnected slot becomes prunable once its grace window has elapsed.
 * `disconnected_at` and `grace` use the same tick units (the game's fix64
 * timer).  A non-positive stamp means the slot has never been observed
 * disconnected, so it is not pruned yet.
 */
[[nodiscard]] constexpr bool prune_disconnected_slot(const slot_state state, const bool vacated,
	const int64_t disconnected_at, const int64_t now, const int64_t grace, const bool enabled)
{
	if (!enabled || vacated || state != slot_state::disconnected || disconnected_at <= 0)
		return false;
	return now - disconnected_at >= (grace > 0 ? grace : 0);
}

/* Whether a join request may activate a player slot.  A host that disallows
 * join-in-progress refuses a newcomer once the match is playing; a request
 * that reclaims a retained slot (already_rostered) is always admitted, as is
 * any join before the match starts.  `pre_rostered` names a player the host
 * admitted before the match began (a staging-lobby member whose first game
 * connection completes after the first player has spawned); that player is
 * part of the round's roster even though the server has not seen them yet.
 */
[[nodiscard]] constexpr bool join_in_progress_allows(const bool allow_join_in_progress,
	const bool match_playing, const bool already_rostered, const bool pre_rostered = false)
{
	return allow_join_in_progress || !match_playing || already_rostered || pre_rostered;
}

}
