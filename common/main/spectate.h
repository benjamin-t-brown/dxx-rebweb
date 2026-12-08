/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Multiplayer spectator support.
 *
 * A spectator is a read-only participant: it has no ship, no score, and no
 * team, and it occupies one of a fixed set of spectator slots rather than one
 * of the playable player slots.  The state and policy rules in this header are
 * independent of the engine so that they can be unit tested.  The engine-side
 * camera and protocol glue live in the game sources.
 */

#pragma once

#include "fwd-object.h"
#include "vecmat.h"
#include <array>
#include <cstdint>
#include <optional>
#include <span>

namespace dcx {

/* Spectator slots are separate from the MAX_PLAYERS playable slots.  A full
 * eight-player server can therefore still admit spectators. */
constexpr unsigned max_spectator_slots = 8;
constexpr uint8_t spectator_no_slot = UINT8_MAX;

struct spectator_roster
{
	std::array<bool, max_spectator_slots> used{};
	unsigned limit{max_spectator_slots};

	[[nodiscard]] unsigned count() const
	{
		unsigned n = 0;
		for (const bool u : used)
			n += u;
		return n;
	}
	[[nodiscard]] bool full() const
	{
		return count() >= limit;
	}
	[[nodiscard]] std::optional<unsigned> claim()
	{
		if (!limit)
			return std::nullopt;
		for (unsigned i = 0; i != used.size(); ++i)
		{
			if (i >= limit)
				break;
			if (!used[i])
			{
				used[i] = true;
				return i;
			}
		}
		return std::nullopt;
	}
	void release(const unsigned slot)
	{
		if (slot < used.size())
			used[slot] = false;
	}
	void clear()
	{
		used = {};
	}
};

/* Return the next connected player slot, in the requested direction.  Slot 0
 * is the dedicated host and is never a follow target.  Returns `current` when
 * no other player exists, so a lone spectator always has a stable camera. */
[[nodiscard]] inline unsigned spectator_next_player(const std::span<const bool> active, const unsigned current, const int direction)
{
	if (active.size() <= 1)
		return current;
	const int step = direction < 0 ? -1 : 1;
	unsigned candidate = current < active.size() ? current : 1;
	for (unsigned i = 0; i != active.size(); ++i)
	{
		candidate = static_cast<unsigned>((static_cast<int>(candidate) + step + static_cast<int>(active.size())) % static_cast<int>(active.size()));
		if (candidate != 0 && active[candidate])
			return candidate;
	}
	return current;
}

/* Per-spectator level lifecycle.  A spectator slot outlives a level change,
 * but its object snapshot does not.  On a level reset the server abandons the
 * in-flight snapshot and waits for the next mission announcement to be
 * followed by a fresh spectate_request; the new level then starts a clean
 * snapshot transfer.  Keeping this as plain state lets the transition be
 * tested without any sockets or level geometry. */
struct spectator_sync_state
{
	bool syncing{};
	bool awaiting_level{};
	/* True once a snapshot for the current level has been delivered.  A
	 * duplicate spectate_request must not restart a completed transfer and
	 * wipe the spectator's world. */
	bool synced{};

	void start_sync()
	{
		syncing = true;
		awaiting_level = false;
		synced = false;
	}
	void level_reset()
	{
		syncing = false;
		awaiting_level = true;
		synced = false;
	}
	void complete_sync()
	{
		syncing = false;
		awaiting_level = false;
		synced = true;
	}
	/* The spectator left; the slot is free and nothing is pending. */
	void left()
	{
		*this = {};
	}
	/* True while the next change_mission must still be announced. */
	[[nodiscard]] bool wants_mission() const
	{
		return awaiting_level;
	}
	/* True when a request should begin a snapshot transfer. */
	[[nodiscard]] bool can_start_sync() const
	{
		return !syncing && !synced;
	}
};

struct spectator_camera_state
{
	bool active{};
	bool free_fly{};
	unsigned followed{};
	unsigned spectator_slot{spectator_no_slot};
	unsigned spectators{};
	unsigned max_spectators{};

	/* The free-fly camera is deliberately independent of the followed ship.
	 * It starts at the followed ship's pose when the mode is entered and then
	 * moves under its own controls; it is clamped to the mine by the caller,
	 * which owns the segment geometry. */
	vms_vector free_pos{};
	vms_matrix free_orient{};

	void begin(const unsigned slot, const unsigned count, const unsigned maximum)
	{
		active = true;
		free_fly = false;
		followed = 0;
		spectator_slot = slot;
		spectators = count;
		max_spectators = maximum;
	}
	void end()
	{
		*this = {};
		spectator_slot = spectator_no_slot;
	}
	void enter_free_fly(const vms_vector &position, const vms_matrix &orientation)
	{
		free_fly = true;
		free_pos = position;
		free_orient = orientation;
	}
	void leave_free_fly()
	{
		free_fly = false;
	}
	void toggle_free_fly(const vms_vector &position, const vms_matrix &orientation)
	{
		if (free_fly)
			leave_free_fly();
		else
			enter_free_fly(position, orientation);
	}
	void cycle(const std::span<const bool> active, const int direction)
	{
		followed = spectator_next_player(active, followed, direction);
	}
};

/* One process-wide camera mode.  The game allocates no ship or object slot for
 * it, so it cannot affect scores, teams, or kills. */
inline spectator_camera_state Spectator_camera;

}

#ifdef DXX_BUILD_DESCENT
namespace dsx {

/* Engine glue, implemented in similar/main/multi.cpp. */
bool multi_spectator_active();
[[nodiscard]] unsigned multi_spectator_followed();
[[nodiscard]] bool multi_spectator_free_fly();
void multi_spectator_begin(unsigned spectator_slot, unsigned spectators, unsigned max_spectators);
void multi_spectator_end();
void multi_spectator_cycle(int direction);
void multi_spectator_toggle_free_fly();
/* Update the follow/free-fly camera and point Viewer/ConsoleObject at it. */
void multi_spectator_camera_frame();
/* The ship whose shield/score HUD a spectator sees. */
[[nodiscard]] object &multi_spectator_hud_object();

}
#endif
