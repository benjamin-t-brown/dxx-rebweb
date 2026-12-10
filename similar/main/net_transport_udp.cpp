/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * UdpTransport: the native UDP datagram backend of net_transport.
 *
 * This holds the raw socket calls that used to be spread through net_udp.cpp.
 * The socket is non-blocking.  With IPv6 enabled it is an AF_INET6 socket;
 * the dedicated server clears IPV6_V6ONLY so one socket serves both families.
 */

#include "dxxsconf.h"

#include <algorithm>
#include <cstring>
#include <memory>
#include <utility>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include "net_transport.h"

namespace dcx::net_transport {

namespace {

#ifdef _WIN32
using native_socket = SOCKET;
constexpr native_socket invalid_native_socket = INVALID_SOCKET;
void close_native_socket(const native_socket s)
{
	closesocket(s);
}
bool set_nonblocking(const native_socket s)
{
	u_long on = 1;
	return ioctlsocket(s, FIONBIO, &on) == 0;
}
#else
using native_socket = int;
constexpr native_socket invalid_native_socket = -1;
void close_native_socket(const native_socket s)
{
	::close(s);
}
bool set_nonblocking(const native_socket s)
{
	const auto flags = fcntl(s, F_GETFL, 0);
	return flags >= 0 && fcntl(s, F_SETFL, flags | O_NONBLOCK) == 0;
}
#endif

#if DXX_USE_IPv6
constexpr int socket_family{AF_INET6};
#else
constexpr int socket_family{AF_INET};
#endif

constexpr std::size_t udp_peer_capacity{512};

/* Fill a peer_address from a kernel address.  Returns false for families the
 * game does not use.
 */
bool address_from_sockaddr(const sockaddr &sa, peer_address &out)
{
	out = {};
	if (sa.sa_family == AF_INET)
	{
		sockaddr_in sin;
		std::memcpy(&sin, &sa, sizeof(sin));
		out.family = address_family::ipv4;
		std::memcpy(out.ip.data(), &sin.sin_addr, 4);
		out.port = ntohs(sin.sin_port);
		return true;
	}
#if DXX_USE_IPv6
	if (sa.sa_family == AF_INET6)
	{
		sockaddr_in6 sin6;
		std::memcpy(&sin6, &sa, sizeof(sin6));
		out.family = address_family::ipv6;
		std::memcpy(out.ip.data(), &sin6.sin6_addr, 16);
		out.port = ntohs(sin6.sin6_port);
		out.scope_id = sin6.sin6_scope_id;
		return true;
	}
#endif
	return false;
}

struct sockaddr_buffer
{
	union {
		sockaddr sa;
		sockaddr_in sin;
#if DXX_USE_IPv6
		sockaddr_in6 sin6;
#endif
	};
	socklen_t len;
};

/* Build the kernel address for a peer, preserving its family.  An IPv4 peer
 * keeps a sockaddr_in with the IPv6 socket, as the game did before the
 * transport layer existed.
 */
bool sockaddr_from_address(const peer_address &a, sockaddr_buffer &out)
{
	std::memset(&out, 0, sizeof(out));
	if (a.family == address_family::ipv4)
	{
		out.sin.sin_family = AF_INET;
		out.sin.sin_port = htons(a.port);
		std::memcpy(&out.sin.sin_addr, a.ip.data(), 4);
		out.len = sizeof(sockaddr_in);
		return true;
	}
#if DXX_USE_IPv6
	if (a.family == address_family::ipv6)
	{
		out.sin6.sin6_family = AF_INET6;
		out.sin6.sin6_port = htons(a.port);
		std::memcpy(&out.sin6.sin6_addr, a.ip.data(), 16);
		out.sin6.sin6_scope_id = a.scope_id;
		out.len = sizeof(sockaddr_in6);
		return true;
	}
#endif
	return false;
}

class udp_transport final : public datagram_transport
{
public:
	explicit udp_transport(const udp_transport_options &o) :
		m_options(o), m_peers(udp_peer_capacity, true, false)
	{
	}
	~udp_transport() override
	{
		close();
	}
	bool open(const uint16_t port) override
	{
		close();
		in_addr bind_v4{};
		in6_addr bind_v6{};
		bool have_v4 = false, have_v6 = false;
		if (!m_options.bind_address.empty())
		{
			if (inet_pton(AF_INET, m_options.bind_address.c_str(), &bind_v4) == 1)
				have_v4 = true;
#if DXX_USE_IPv6
			else if (inet_pton(AF_INET6, m_options.bind_address.c_str(), &bind_v6) == 1)
				have_v6 = true;
#endif
			else
				return false;
		}
		(void)bind_v6;
		(void)have_v6;
		if (have_v4)
		{
			const auto s = socket(AF_INET, SOCK_DGRAM, 0);
			if (s == invalid_native_socket)
				return false;
			sockaddr_in local{};
			local.sin_family = AF_INET;
			local.sin_port = htons(port);
			local.sin_addr = bind_v4;
			if (bind(s, reinterpret_cast<const sockaddr *>(&local), sizeof(local)) < 0)
			{
				close_native_socket(s);
				return false;
			}
			m_ipv4_socket = true;
			return finish_open(s);
		}
		m_ipv4_socket = false;
		const auto s = socket(socket_family, SOCK_DGRAM, 0);
		if (s == invalid_native_socket)
			return false;
#if DXX_USE_IPv6
		if (m_options.dual_stack && !have_v6)
		{
			const int ipv6_only = 0;
			if (setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, reinterpret_cast<const char *>(&ipv6_only), sizeof(ipv6_only)) < 0 && m_options.require_dual_stack)
			{
				close_native_socket(s);
				return false;
			}
		}
		sockaddr_in6 local{};
		local.sin6_family = AF_INET6;
		local.sin6_port = htons(port);
		if (have_v6)
			local.sin6_addr = bind_v6;
		else
			local.sin6_addr = IN6ADDR_ANY_INIT;
#else
		sockaddr_in local{};
		local.sin_family = AF_INET;
		local.sin_port = htons(port);
		local.sin_addr.s_addr = INADDR_ANY;
#endif
		if (bind(s, reinterpret_cast<const sockaddr *>(&local), sizeof(local)) < 0)
		{
			close_native_socket(s);
			return false;
		}
		return finish_open(s);
	}
	bool finish_open(const native_socket s)
	{
		if (m_options.broadcast)
		{
			const int bcast{1};
			setsockopt(s, SOL_SOCKET, SO_BROADCAST, reinterpret_cast<const char *>(&bcast), sizeof(bcast));
		}
		/* Reads use MSG_DONTWAIT where it exists; the socket is also made
		 * non-blocking so platforms without it never stall the game loop.
		 */
		set_nonblocking(s);
		m_socket = s;
		return true;
	}
	void close() override
	{
		if (m_socket != invalid_native_socket)
			close_native_socket(std::exchange(m_socket, invalid_native_socket));
		m_peers.clear();
	}
	bool is_open() const override
	{
		return m_socket != invalid_native_socket;
	}
	std::ptrdiff_t send_packet(const peer_id peer, const std::span<const uint8_t> data) override
	{
		if (m_socket == invalid_native_socket)
			return -1;
		const auto e = m_peers.get(peer_index(peer));
		if (!e)
			return -1;
		sockaddr_buffer to;
		auto address = e->address;
		/* An IPv4 socket (bound to an IPv4 literal) cannot send to an
		 * IPv4-mapped IPv6 peer address, so unmap it.
		 */
		if (m_ipv4_socket && address.family == address_family::ipv6 &&
			std::all_of(address.ip.begin(), address.ip.begin() + 10, [](const uint8_t b) { return !b; }) &&
			address.ip[10] == 0xff && address.ip[11] == 0xff)
		{
			const auto port = address.port;
			address = {};
			address.family = address_family::ipv4;
			address.port = port;
			std::memcpy(address.ip.data(), e->address.ip.data() + 12, 4);
		}
		if (!sockaddr_from_address(address, to))
			return -1;
		m_peers.touch(peer_index(peer));
		return sendto(m_socket, reinterpret_cast<const char *>(data.data()), static_cast<int>(data.size()), 0, &to.sa, to.len);
	}
	std::ptrdiff_t recv_packet(peer_id &out_peer, const std::span<uint8_t> out_buf) override
	{
		if (m_socket == invalid_native_socket)
			return -1;
		sockaddr_buffer from{};
		from.len = sizeof(from);
		int flags{0};
#ifdef MSG_DONTWAIT
		flags |= MSG_DONTWAIT;
#endif
		const auto n = recvfrom(m_socket, reinterpret_cast<char *>(out_buf.data()), static_cast<int>(out_buf.size()), flags, &from.sa, &from.len);
		if (n < 0)
			return -1;
		peer_address a;
		if (!address_from_sockaddr(from.sa, a))
			return -1;
		out_peer = register_peer(a);
		return n;
	}
	int poll_fd() const override
	{
		return m_socket == invalid_native_socket ? no_poll_fd : static_cast<int>(m_socket);
	}
	peer_id register_peer(const peer_address &address) override
	{
		return compose(m_peers.add(address));
	}
	std::optional<peer_address> address_of(const peer_id peer) const override
	{
		if (const auto e = m_peers.get(peer_index(peer)))
			return e->address;
		return std::nullopt;
	}
	peer_id find_peer(const peer_address &) const override
	{
		/* UDP peers are stateless and are created by register_peer. */
		return invalid_peer;
	}
private:
	udp_transport_options m_options;
	native_socket m_socket{invalid_native_socket};
	bool m_ipv4_socket{false};
	peer_registry m_peers;
};

}

bool valid_udp_bind_address(const std::string_view text)
{
	if (text.empty())
		return true;
	const std::string z{text};
	in_addr v4;
	if (inet_pton(AF_INET, z.c_str(), &v4) == 1)
		return true;
#if DXX_USE_IPv6
	in6_addr v6;
	return inet_pton(AF_INET6, z.c_str(), &v6) == 1;
#else
	return false;
#endif
}

std::unique_ptr<datagram_transport> make_udp_transport(const udp_transport_options &options)
{
	return std::make_unique<udp_transport>(options);
}

}
