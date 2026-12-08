/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include "multi.h"
#include <algorithm>
#include <cstring>
#include <optional>

namespace dcx::udp_packet {

enum class request_kind : uint8_t
{
	full_info,
	lite_info,
	join,
	spectate,
};

using ip_key = std::array<uint8_t, 16>;

inline std::optional<ip_key> request_ip(const _sockaddr &address)
{
	ip_key key{};
	switch (address.sa.sa_family)
	{
		case AF_INET:
			// Store IPv4 in the same form as on a dual-stack IPv6 socket.
			key[10] = key[11] = 0xff;
			std::memcpy(key.data() + 12, &address.sin.sin_addr.s_addr, 4);
			return key;
#if DXX_USE_IPv6
		case AF_INET6:
			std::ranges::copy(address.sin6.sin6_addr.s6_addr, key.begin());
			return key;
#endif
		default:
			return std::nullopt;
	}
}

class token_bucket
{
	fix64 credit{};
	std::optional<fix64> updated;

public:
	bool allow(const fix64 now, const fix64 interval, const unsigned burst)
	{
		const auto capacity = interval * burst;
		if (!updated)
		{
			credit = capacity;
			updated = now;
		}
		else if (now > *updated)
		{
			credit += std::min(capacity - credit, now - *updated);
			updated = now;
		}
		if (credit < interval)
			return false;
		credit -= interval;
		return true;
	}
};

template <std::size_t Capacity>
class request_rate_limiter
{
	static_assert(Capacity > 0);

	struct policy
	{
		fix64 interval;
		unsigned burst;
	};
	static constexpr policy policies[]{
		policy{F1_0 / 2, 2},
		policy{F1_0 / 8, 4},
		policy{F1_0, 2},
		policy{F1_0, 2},
	};

	struct entry
	{
		ip_key ip{};
		std::array<token_bucket, std::size(policies)> buckets{};
		uint64_t last_used{};
	};

	std::array<entry, Capacity> entries{};
	uint64_t access_count{};

public:
	bool allow(const ip_key &ip, const request_kind kind, const fix64 now)
	{
		auto slot = entries.begin();
		for (auto it = entries.begin(); it != entries.end(); ++it)
		{
			if (it->last_used && it->ip == ip)
			{
				slot = it;
				break;
			}
			if (it->last_used < slot->last_used)
				slot = it;
		}
		if (!slot->last_used || slot->ip != ip)
			*slot = {.ip = ip};
		slot->last_used = ++access_count;

		const auto index = static_cast<std::size_t>(kind);
		const auto [interval, burst] = policies[index];
		return slot->buckets[index].allow(now, interval, burst);
	}
};

}
