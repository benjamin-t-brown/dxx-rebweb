#pragma once

#include <cstddef>
#include <cstdint>
#include <span>
#include <vector>

namespace dcx {

// A never-seen pilot is expected. A pilot who reached the gate and left
// stops blocking it. The deadline is fixed by start() or the first arrival,
// whichever comes first; retries and reconnects never move it.
class dedicated_start_hold
{
	enum class arrival { expected, held, departed };
	struct pilot
	{
		uint64_t identity;
		arrival state{arrival::expected};
	};
	std::vector<pilot> roster;
	std::int64_t duration{};
	std::int64_t deadline{};

public:
	void configure(std::span<const uint64_t> identities, std::int64_t ticks);
	std::size_t find(uint64_t session, uint64_t account) const;
	static constexpr std::size_t absent = static_cast<std::size_t>(-1);
	bool active() const { return duration && !roster.empty(); }
	unsigned expected() const;
	// Starts the bound clock. The server tick calls it as soon as it accepts
	// joins, so the hold ends within one duration whether or not anyone arrives.
	void start(std::int64_t now) { if (active() && !deadline) deadline = now + duration; }
	void arrive(std::size_t index, std::int64_t now);
	void depart(std::size_t index) { roster[index].state = arrival::departed; }
	bool ready(std::int64_t now) const;
	void release() { duration = 0; }
};

inline void dedicated_start_hold::configure(const std::span<const uint64_t> identities, const std::int64_t ticks)
{
	roster.clear();
	duration = ticks;
	deadline = 0;
	for (const auto id : identities)
		if (id && find(id, 0) == absent)
			roster.push_back({id});
}

inline std::size_t dedicated_start_hold::find(const uint64_t session, const uint64_t account) const
{
	for (std::size_t i = 0; i < roster.size(); ++i)
		if (roster[i].identity == session || roster[i].identity == account)
			return i;
	return absent;
}

inline unsigned dedicated_start_hold::expected() const
{
	unsigned count = 0;
	if (active())
		for (const auto &p : roster)
			count += p.state != arrival::departed;
	return count;
}

inline void dedicated_start_hold::arrive(const std::size_t index, const std::int64_t now)
{
	roster[index].state = arrival::held;
	start(now);
}

inline bool dedicated_start_hold::ready(const std::int64_t now) const
{
	if (!active() || !deadline)
		return false;
	if (now >= deadline)
		return true;
	bool held = false;
	for (const auto &p : roster)
	{
		if (p.state == arrival::expected)
			return false;
		held |= p.state == arrival::held;
	}
	return held;
}

}
