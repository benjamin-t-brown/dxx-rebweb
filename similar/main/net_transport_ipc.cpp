/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * GatewayIpcTransport: carries datagrams between dxx-dedicated and the
 * dxx-gateway process that terminates browser connections.
 *
 * The dedicated server listens, as it does for the admin RPC socket (see
 * admin_rpc.cpp): on a Unix domain stream socket with mode 0600 on POSIX, or
 * on 127.0.0.1:<port> over TCP, which is the only choice on Windows.  The
 * gateway connects and exchanges the frames described in net_transport.h.
 * Every frame names the client's session id and IP address, so the server
 * attributes web clients to their real address for bans and rate limits
 * exactly as it does native UDP clients.
 *
 * Only one gateway connection is active.  While it is healthy, further
 * connections are refused.  A new connection replaces the previous one only
 * once that one has died (gateway restart), and the sessions of the dead
 * connection are dropped; the protocol's own timeouts then remove their
 * players.
 *
 * Trust assumption: whoever can connect to this endpoint is trusted to state
 * client addresses, because the bans and rate limits key on them.  The Unix
 * socket is mode 0600.  The Windows loopback TCP port is reachable by any
 * local process, so it must only be enabled on hosts where local processes
 * are trusted; the first connection wins, which stops later ones from
 * displacing the gateway.
 */

#include "dxxsconf.h"

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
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
bool would_block()
{
	const auto e = WSAGetLastError();
	return e == WSAEWOULDBLOCK || e == WSAEINTR;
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
bool would_block()
{
#if EAGAIN != EWOULDBLOCK
	if (errno == EWOULDBLOCK)
		return true;
#endif
	return errno == EAGAIN || errno == EINTR;
}
#endif

/* Writing to a stream whose peer has gone raises SIGPIPE, which terminates
 * the process by default.  A vanished gateway must surface as a send error
 * that drop_connection handles, so suppress the signal per call where the
 * platform allows (MSG_NOSIGNAL) and per socket otherwise (SO_NOSIGPIPE).
 */
#if defined(MSG_NOSIGNAL)
constexpr int send_flags = MSG_NOSIGNAL;
#else
constexpr int send_flags = 0;
#endif

void suppress_sigpipe([[maybe_unused]] const native_socket s)
{
#if !defined(_WIN32) && !defined(MSG_NOSIGNAL) && defined(SO_NOSIGPIPE)
	const int on = 1;
	setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on));
#endif
}

constexpr std::size_t max_sessions{256};
/* Cap on bytes queued for a gateway that is not reading.  Datagrams past the
 * cap are dropped, as a congested UDP path would.
 */
constexpr std::size_t max_pending_output{1u << 20};

class gateway_ipc_transport final : public datagram_transport
{
public:
	explicit gateway_ipc_transport(const gateway_ipc_endpoint &e) :
		m_endpoint(e), m_sessions(max_sessions, false, true)
	{
	}
	~gateway_ipc_transport() override
	{
		close();
	}
	bool open(const uint16_t) override
	{
		close();
#ifndef _WIN32
		if (!m_endpoint.unix_path.empty())
			m_listener = listen_unix(m_endpoint.unix_path);
		else
#endif
			m_listener = listen_loopback(m_endpoint.tcp_port);
		return m_listener != invalid_native_socket;
	}
	void close() override
	{
		drop_connection();
		if (m_listener != invalid_native_socket)
		{
			close_native_socket(std::exchange(m_listener, invalid_native_socket));
#ifndef _WIN32
			if (!m_endpoint.unix_path.empty())
				unlink(m_endpoint.unix_path.c_str());
#endif
		}
	}
	bool is_open() const override
	{
		return m_listener != invalid_native_socket;
	}
	std::ptrdiff_t send_packet(const peer_id peer, const std::span<const uint8_t> data) override
	{
		if (m_connection == invalid_native_socket)
			return -1;
		const auto e = m_sessions.get(session_index(peer));
		if (!e)
			return -1;
		std::array<uint8_t, ipc_max_frame_size> frame;
		const auto length = encode_ipc_frame(frame, ipc_frame_type::data, e->session_id, e->address, data, e->identity, e->account);
		if (!length)
			return -1;
		if (m_output.size() + *length > max_pending_output)
			return -1;
		m_output.insert(m_output.end(), frame.begin(), frame.begin() + *length);
		flush_output();
		return static_cast<std::ptrdiff_t>(data.size());
	}
	std::ptrdiff_t recv_packet(peer_id &out_peer, const std::span<uint8_t> out_buf) override
	{
		if (m_listener == invalid_native_socket)
			return -1;
		accept_connection();
		if (m_connection == invalid_native_socket)
			return -1;
		flush_output();
		/* A bounded number of non-data frames and discarded datagrams are
		 * consumed per call, so a hostile gateway cannot stall the loop.
		 */
		for (unsigned budget = 0; budget != 64; ++budget)
		{
			if (m_connection == invalid_native_socket)
				return -1;
			auto frame = m_deframer.next();
			if (!frame)
			{
				if (m_deframer.failed())
				{
					drop_connection();
					return -1;
				}
				if (!read_more())
					return -1;
				continue;
			}
			switch (frame->type)
			{
				case ipc_frame_type::open:
					open_session(*frame);
					break;
				case ipc_frame_type::close:
					if (const auto index = m_sessions.find_session(frame->session_id))
					{
						m_closed_peers.push_back(compose_session(index));
						m_peer_tokens[index] = 0;
						m_sessions.remove(index);
					}
					break;
				case ipc_frame_type::data:
				{
					auto index = m_sessions.find_session(frame->session_id);
					if (!index)
						index = open_session(*frame);
					if (!index || frame->payload.size() > out_buf.size())
						break;
					std::ranges::copy(frame->payload, out_buf.begin());
					out_peer = compose_session(index);
					return static_cast<std::ptrdiff_t>(frame->payload.size());
				}
			}
		}
		return -1;
	}
	int poll_fd() const override
	{
		if (m_connection != invalid_native_socket)
			return static_cast<int>(m_connection);
		return m_listener == invalid_native_socket ? no_poll_fd : static_cast<int>(m_listener);
	}
	std::size_t poll_fds(const std::span<int> out) const override
	{
		std::size_t n = 0;
		if (m_listener != invalid_native_socket && n != out.size())
			out[n++] = static_cast<int>(m_listener);
		if (m_connection != invalid_native_socket && n != out.size())
			out[n++] = static_cast<int>(m_connection);
		return n;
	}
	peer_id register_peer(const peer_address &) override
	{
		/* Sessions are created only by the gateway. */
		return invalid_peer;
	}
	std::optional<peer_address> address_of(const peer_id peer) const override
	{
		if (const auto e = m_sessions.get(session_index(peer)))
			return e->address;
		return std::nullopt;
	}
	peer_id find_peer(const peer_address &address) const override
	{
		return compose_session(m_sessions.find(address));
	}
	std::optional<peer_id> take_disconnected_peer() override
	{
		if (m_closed_peers.empty())
			return std::nullopt;
		auto peer = m_closed_peers.front();
		m_closed_peers.erase(m_closed_peers.begin());
		return peer;
	}
	uint64_t identity_of(const peer_id peer) const override
	{
		if (const auto e = m_sessions.get(session_index(peer)))
			return e->identity;
		return 0;
	}
	uint64_t account_of(const peer_id peer) const override
	{
		if (const auto e = m_sessions.get(session_index(peer)))
			return e->account;
		return 0;
	}
private:
	static native_socket listen_loopback(const uint16_t port)
	{
		const auto fd = socket(AF_INET, SOCK_STREAM, 0);
		if (fd == invalid_native_socket)
			return fd;
#ifndef _WIN32
		const int on = 1;
		setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char *>(&on), sizeof(on));
#endif
		sockaddr_in address{};
		address.sin_family = AF_INET;
		address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
		address.sin_port = htons(port);
		if (bind(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address)) != 0 || listen(fd, 4) != 0 || !set_nonblocking(fd))
		{
			close_native_socket(fd);
			return invalid_native_socket;
		}
		return fd;
	}
#ifndef _WIN32
	static native_socket listen_unix(const std::string &path)
	{
		sockaddr_un address{};
		if (path.size() >= sizeof(address.sun_path))
			return invalid_native_socket;
		address.sun_family = AF_UNIX;
		path.copy(address.sun_path, path.size());
		// Replace a stale socket left by a crashed server, but never any other file.
		struct stat st;
		if (lstat(path.c_str(), &st) == 0 && S_ISSOCK(st.st_mode))
			unlink(path.c_str());
		const auto fd = socket(AF_UNIX, SOCK_STREAM, 0);
		if (fd < 0)
			return invalid_native_socket;
		const auto mask = umask(0077);
		const auto bound = bind(fd, reinterpret_cast<const sockaddr *>(&address), sizeof(address));
		umask(mask);
		if (bound != 0 || listen(fd, 4) != 0 || !set_nonblocking(fd))
		{
			close_native_socket(fd);
			return invalid_native_socket;
		}
		return fd;
	}
#endif
	void accept_connection()
	{
		const auto fd = accept(m_listener, nullptr, nullptr);
		if (fd == invalid_native_socket)
			return;
		/* Keep a healthy gateway connection: an extra connection is refused,
		 * so another local process cannot evict the gateway or inject
		 * datagrams with spoofed client addresses.  The connection is
		 * replaced only if the current one is already dead, as when the
		 * gateway crashed and restarted.
		 */
		if (m_connection != invalid_native_socket && connection_alive())
		{
			close_native_socket(fd);
			return;
		}
		if (!set_nonblocking(fd))
		{
			close_native_socket(fd);
			return;
		}
		suppress_sigpipe(fd);
		drop_connection();
		m_connection = fd;
	}
	/* Probe the current connection without consuming data. */
	bool connection_alive() const
	{
		char c;
		const auto n = recv(m_connection, &c, 1, MSG_PEEK);
		return n > 0 || (n < 0 && would_block());
	}
	void drop_connection()
	{
		if (m_connection != invalid_native_socket)
			close_native_socket(std::exchange(m_connection, invalid_native_socket));
		for (uint32_t index = 1; index <= max_sessions; ++index)
			if (m_sessions.get(index))
			{
				m_closed_peers.push_back(compose_session(index));
				m_peer_tokens[index] = 0;
			}
		m_sessions.clear();
		m_deframer.reset();
		m_output.clear();
	}
	/* Returns true if bytes were read. */
	bool read_more()
	{
		std::array<uint8_t, 8192> buf;
		const auto n = recv(m_connection, reinterpret_cast<char *>(buf.data()), static_cast<int>(buf.size()), 0);
		if (n > 0)
		{
			m_deframer.feed(std::span{buf}.first(static_cast<std::size_t>(n)));
			return true;
		}
		if (n < 0 && would_block())
			return false;
		drop_connection();
		return false;
	}
	void flush_output()
	{
		while (!m_output.empty() && m_connection != invalid_native_socket)
		{
			const auto n = send(m_connection, reinterpret_cast<const char *>(m_output.data()), static_cast<int>(std::min<std::size_t>(m_output.size(), 65536)), send_flags);
			if (n > 0)
				m_output.erase(m_output.begin(), m_output.begin() + n);
			else if (n < 0 && would_block())
				return;
			else
			{
				drop_connection();
				return;
			}
		}
	}
	uint32_t open_session(const ipc_frame &frame)
	{
		if (frame.client.family == address_family::none)
			return 0;
		if (const auto existing = m_sessions.find_session(frame.session_id))
			return existing;
		/* A second session must not take over an address that an existing
		 * session already uses, or replies would go to the wrong client.
		 */
		if (m_sessions.find(frame.client))
			return 0;
		const auto index = m_sessions.add(frame.client, frame.session_id, frame.identity, frame.account);
		if (index)
			m_peer_tokens[index] = allocate_peer_token();
		return index;
	}
	uint32_t allocate_peer_token()
	{
		// The token is carried in peer_id and must remain distinct from queued
		// close events even when peer_registry reuses a table slot.
		for (uint32_t tries = 0; tries != peer_index_mask; ++tries)
		{
			m_next_peer_token = (m_next_peer_token % peer_index_mask) + 1;
			if (std::ranges::find(m_peer_tokens, m_next_peer_token) == m_peer_tokens.end())
				return m_next_peer_token;
		}
		return 0;
	}
	uint32_t session_index(const peer_id peer) const
	{
		const auto token = peer_index(peer);
		for (uint32_t index = 1; index <= max_sessions; ++index)
			if (m_peer_tokens[index] == token && token)
				return index;
		return 0;
	}
	peer_id compose_session(const uint32_t index) const
	{
		return index && m_peer_tokens[index] ? make_peer_id(slot(), m_peer_tokens[index]) : invalid_peer;
	}
	gateway_ipc_endpoint m_endpoint;
	native_socket m_listener{invalid_native_socket};
	native_socket m_connection{invalid_native_socket};
	peer_registry m_sessions;
	std::array<uint32_t, max_sessions + 1> m_peer_tokens{};
	uint32_t m_next_peer_token{};
	std::vector<peer_id> m_closed_peers;
	ipc_deframer m_deframer;
	std::vector<uint8_t> m_output;
};

}

std::unique_ptr<datagram_transport> make_gateway_ipc_transport(const gateway_ipc_endpoint &endpoint)
{
	return std::make_unique<gateway_ipc_transport>(endpoint);
}

}
