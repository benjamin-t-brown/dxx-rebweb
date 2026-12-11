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
