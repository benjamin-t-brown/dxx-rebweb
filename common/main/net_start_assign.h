/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <iterator>
#include <numeric>
#include <random>
#include <span>
#include <vector>

namespace dcx::start_assign {

/* Fill locations[slot] with a start index for every slot.  Slot 0 is the
 * dedicated host, which never plays, so it keeps start 0 and no other slot
 * is ever given start 0.  Other slots receive distinct starts, shuffled
 * unless the game is cooperative (sequential, as before).
 */
template <typename Rng>
void assign_starts(const std::span<uint32_t> locations, const bool shuffle, Rng &&rng)
{
	std::iota(locations.begin(), locations.end(), 0u);
	if (shuffle && locations.size() > 2)
		std::shuffle(std::next(locations.begin()), locations.end(), rng);
}

/* Reorder the starts of slots [first_slot, locations.size()) so that early
 * slots do not get starts that overlap one another.  A level with fewer real
 * starts than slots has extra starts displaced a few units from real ones, so
 * two distinct start indices can still put two ships on top of each other.
 * `conflict(a, b)` is true when starts a and b overlap (always when a == b).
 * Swapping keeps the assignment a permutation, so every start stays distinct.
 */
template <typename Conflict>
void separate_starts(const std::span<uint32_t> locations, const std::size_t first_slot, Conflict &&conflict)
{
	const auto compatible = [&](const uint32_t start, const std::size_t before) {
		for (std::size_t j = first_slot; j < before; ++j)
			if (conflict(locations[j], start))
				return false;
		return true;
	};
	for (std::size_t i = first_slot; i < locations.size(); ++i)
	{
		if (compatible(locations[i], i))
			continue;
		for (std::size_t m = i + 1; m < locations.size(); ++m)
			if (compatible(locations[m], i))
			{
				std::swap(locations[i], locations[m]);
				break;
			}
	}
}

/* Choose the first start for `slot` on a server that admits the player.
 *
 * `locations[k]` is the start currently assigned to slot k.  `claimed[k]` is
 * true while slot k has been handed its start but has not spawned there yet,
 * so that start (and anything overlapping it) must not go to anyone else even
 * though no ship is on it.  `occupied(s)` is true when a live ship is on or
 * overlaps start s.  `conflict(a, b)` is true when starts a and b overlap.
 * Starts below `first_start` (the dedicated host's) are never chosen.
 *
 * Preference: keep the slot's current start when it is free; otherwise a
 * random free start (no ship on it, clear of every claim); otherwise, on a
 * crowded level, a random start clear of every claim even if a ship is near,
 * then one that is at least not another pilot's own start; otherwise the
 * current start.  The caller records the result in `locations[slot]` and
 * marks it claimed.
 */
template <typename Occupied, typename Conflict, typename Rng>
unsigned choose_start(const std::span<const uint32_t> locations, const std::span<const bool> claimed,
	const unsigned slot, const unsigned first_start, const unsigned start_count, Occupied &&occupied, Conflict &&conflict, Rng &&rng)
{
	const unsigned current = slot < locations.size() ? locations[slot] : first_start;
	if (first_start >= start_count)
		return first_start;
	const auto claim_overlaps = [&](const unsigned s) {
		for (std::size_t k = 0; k != locations.size() && k != claimed.size(); ++k)
			if (k != slot && claimed[k] && conflict(locations[k], s))
				return true;
		return false;
	};
	const auto claim_equals = [&](const unsigned s) {
		for (std::size_t k = 0; k != locations.size() && k != claimed.size(); ++k)
			if (k != slot && claimed[k] && locations[k] == s)
				return true;
		return false;
	};
	const auto pick = [&](std::vector<unsigned> &sites) {
		return sites[std::uniform_int_distribution<std::size_t>(0, sites.size() - 1)(rng)];
	};
	std::vector<unsigned> free_sites, clear_of_claims, unclaimed;
	for (unsigned s = first_start; s != start_count; ++s)
	{
		if (claim_equals(s))
			continue;
		unclaimed.push_back(s);
		if (claim_overlaps(s))
			continue;
		clear_of_claims.push_back(s);
		if (!occupied(s))
			free_sites.push_back(s);
	}
	if (!free_sites.empty())
		return std::ranges::find(free_sites, current) != free_sites.end() ? current : pick(free_sites);
	if (!clear_of_claims.empty())
		return pick(clear_of_claims);
	if (!unclaimed.empty())
		return pick(unclaimed);
	return current >= first_start && current < start_count ? current : first_start;
}

/* True when two ships placed at a and b would intersect. */
template <typename V>
constexpr bool ships_overlap(const V &a, const V &b, const int32_t radius)
{
	const int64_t dx = int64_t{a.x} - b.x, dy = int64_t{a.y} - b.y, dz = int64_t{a.z} - b.z;
	const int64_t limit = int64_t{radius} * 2;
	return dx * dx + dy * dy + dz * dz < limit * limit;
}

/* Drop occupied candidate sites.  If every site is occupied, keep them all,
 * so a crowded level still lets the player in (the overlap is resolved by
 * separating the ships).
 */
template <typename Occupied>
void drop_occupied_sites(std::vector<unsigned> &candidates, Occupied &&occupied)
{
	std::vector<unsigned> free_sites;
	std::ranges::copy_if(candidates, std::back_inserter(free_sites), [&](const unsigned s) { return !occupied(s); });
	if (!free_sites.empty())
		candidates = std::move(free_sites);
}

}
