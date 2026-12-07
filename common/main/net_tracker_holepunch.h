/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Decoder for the tracker hole-punch request.  The tracker sends the address
 * and port of a client that wants the host to punch through its NAT.  The
 * request is untrusted input, so the decoder rejects truncated, unterminated,
 * empty, and out-of-range values before the runtime handler resolves a name.
 *
 * This header is shared by the runtime tracker handler and the deterministic
 * network corpus.
 */

#pragma once

#include "net_udp_v17.h"
#include <charconv>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <system_error>

namespace dcx::tracker {

struct holepunch_target
{
	std::string address;
	uint16_t port{};
};

[[nodiscard]] inline std::optional<holepunch_target> read_holepunch_request(const std::span<const uint8_t> wire)
{
	if (wire.size() < 3 || wire.front() != underlying_value(upid::tracker_holepunch) || wire.back())
		return std::nullopt;
	for (std::size_t i = 1; i + 1 < wire.size(); ++i)
		if (!wire[i])
			return std::nullopt;
	/* The first strtok() token includes the opcode byte, so the address
	 * begins immediately after it.
	 */
	const std::string_view text{reinterpret_cast<const char *>(wire.data() + 1), wire.size() - 2};
	const auto delimiter = text.find('/');
	if (delimiter == std::string_view::npos || delimiter == 0 || delimiter + 1 >= text.size())
		return std::nullopt;
	const auto address = text.substr(0, delimiter);
	const auto port_text = text.substr(delimiter + 1);
	if (address.size() > 253 || port_text.find('/') != std::string_view::npos)
		return std::nullopt;
	unsigned long port{};
	const auto result = std::from_chars(port_text.data(), port_text.data() + port_text.size(), port);
	if (result.ec != std::errc{} || result.ptr != port_text.data() + port_text.size() ||
		port == 0 || port > UINT16_MAX)
		return std::nullopt;
	return holepunch_target{std::string{address}, static_cast<uint16_t>(port)};
}

}
