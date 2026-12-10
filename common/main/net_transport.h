/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * Datagram transport abstraction for the multiplayer protocol.
 *
 * net_udp.cpp speaks the v17 protocol in terms of datagrams exchanged with
 * peers.  This header defines the minimal interface the protocol needs, so
 * the same logic runs over:
 *
 *   UdpTransport          native UDP sockets
 *   GatewayIpcTransport   a stream socket to dxx-gateway, which bridges web
 *                         clients; each datagram is tagged with the client's
 *                         session id and IP address
 *   EmscriptenWebTransport  binary WebSocket messages in the browser (a slot
 *                         for WebRTC DataChannels is reserved)
 *
 * Everything in this header is independent of sockets and of the game, so the
 * framing and dispatch logic can be unit tested directly.
 */

#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace dcx::net_transport {

enum class address_family : uint8_t
{
	none,
	ipv4,
	ipv6,
};

/* A transport-neutral peer address.  IPv4 addresses occupy ip[0..3].  The
 * port is in host byte order.
 */
struct peer_address
{
	address_family family{};
	std::array<uint8_t, 16> ip{};
	uint16_t port{};
	/* IPv6 zone for link-local addresses; zero when unused.  Not carried by
	 * the gateway IPC framing.
	 */
	uint32_t scope_id{};
	[[nodiscard]]
	friend bool operator==(const peer_address &, const peer_address &) = default;
};

[[nodiscard]]
constexpr bool is_v4_mapped(const peer_address &a)
{
	if (a.family != address_family::ipv6)
		return false;
	for (unsigned i = 0; i != 10; ++i)
		if (a.ip[i])
			return false;
	return a.ip[10] == 0xff && a.ip[11] == 0xff;
}

/* Collapse an IPv4-mapped IPv6 address to IPv4, so that the same host compares
 * equal however it was reported.
 */
[[nodiscard]]
constexpr peer_address canonical(const peer_address &a)
{
	if (!is_v4_mapped(a))
		return a;
	peer_address r{address_family::ipv4, {}, a.port, 0};
	for (unsigned i = 0; i != 4; ++i)
		r.ip[i] = a.ip[12 + i];
	return r;
}

[[nodiscard]]
constexpr peer_address map_to_ipv6(const peer_address &a)
{
	if (a.family != address_family::ipv4)
		return a;
	peer_address r{address_family::ipv6, {}, a.port, a.scope_id};
	r.ip[10] = r.ip[11] = 0xff;
	for (unsigned i = 0; i != 4; ++i)
		r.ip[12 + i] = a.ip[i];
	return r;
}

/* Identifies a peer within a transport_mux.  The slot of the owning backend
 * is in the top bits.  Zero is never a valid peer.
 */
using peer_id = uint32_t;
constexpr peer_id invalid_peer{0};

/* A transport close may arrive before a joining peer has a registered player
 * slot.  Keep the in-flight sync peer eligible for the same close handling.
 */
constexpr bool disconnected_peer_matches_sync(const peer_id sync_peer, const peer_id closed_peer, const bool sync_active)
{
	return sync_active && sync_peer != invalid_peer && sync_peer == closed_peer;
}
constexpr unsigned peer_slot_shift{28};
constexpr peer_id peer_index_mask{(peer_id{1} << peer_slot_shift) - 1};

[[nodiscard]]
constexpr peer_id make_peer_id(const unsigned slot, const uint32_t index)
{
	return (static_cast<peer_id>(slot) << peer_slot_shift) | (index & peer_index_mask);
}

[[nodiscard]]
constexpr unsigned peer_slot(const peer_id id)
{
	return id >> peer_slot_shift;
}

[[nodiscard]]
constexpr uint32_t peer_index(const peer_id id)
{
	return id & peer_index_mask;
}

/* A bounded table of known peers.  Entries are numbered from 1 so that index
 * 0 means "no peer".  A table created with evict_oldest recycles the least
 * recently used entry when full; this suits stateless UDP peers, which are
 * recreated on demand.  A table without eviction refuses new entries when
 * full, which suits session peers whose routing state must not be lost.
 * Session tables also canonicalize addresses, so a host reported as IPv4 or as
 * an IPv4-mapped IPv6 address maps to one entry; the UDP table keeps the exact
 * family so replies are sent back the way the datagram arrived.
 */
class peer_registry
{
public:
	struct entry
	{
		peer_address address{};
		uint32_t session_id{};
		/* Stable identity supplied by a session transport (the gateway).
		 * Stateless transports leave both zero.
		 */
		uint64_t identity{};
		uint64_t account{};
		uint64_t last_used{};
		bool in_use{};
	};
	peer_registry(const std::size_t capacity, const bool evict_oldest, const bool canonicalize) :
		m_entries(capacity), m_evict_oldest(evict_oldest), m_canonicalize(canonicalize)
	{
	}
	[[nodiscard]]
	uint32_t find(const peer_address &a) const
	{
		const auto c = key(a);
		for (std::size_t i = 0; i != m_entries.size(); ++i)
			if (m_entries[i].in_use && m_entries[i].address == c)
				return static_cast<uint32_t>(i + 1);
		return 0;
	}
	[[nodiscard]]
	uint32_t find_session(const uint32_t session_id) const
	{
		for (std::size_t i = 0; i != m_entries.size(); ++i)
			if (m_entries[i].in_use && m_entries[i].session_id == session_id)
				return static_cast<uint32_t>(i + 1);
		return 0;
	}
	/* Returns the index of the entry for the address, adding it if needed.
	 * Returns 0 if the table is full and does not evict.
	 */
	uint32_t add(const peer_address &a, const uint32_t session_id = 0, const uint64_t identity = 0, const uint64_t account = 0)
	{
		const auto c = key(a);
		if (const auto existing = find(c))
		{
			touch(existing);
			return existing;
		}
		std::size_t slot = m_entries.size();
		for (std::size_t i = 0; i != m_entries.size(); ++i)
			if (!m_entries[i].in_use)
			{
				slot = i;
				break;
			}
		if (slot == m_entries.size())
		{
			if (!m_evict_oldest || m_entries.empty())
				return 0;
			slot = 0;
			for (std::size_t i = 1; i != m_entries.size(); ++i)
				if (m_entries[i].last_used < m_entries[slot].last_used)
					slot = i;
		}
		m_entries[slot] = {c, session_id, identity, account, ++m_clock, true};
		return static_cast<uint32_t>(slot + 1);
	}
	void remove(const uint32_t index)
	{
		if (index && index <= m_entries.size())
			m_entries[index - 1] = {};
	}
	void clear()
	{
		std::ranges::fill(m_entries, entry{});
	}
	[[nodiscard]]
	const entry *get(const uint32_t index) const
	{
		if (index && index <= m_entries.size() && m_entries[index - 1].in_use)
			return &m_entries[index - 1];
		return nullptr;
	}
	void touch(const uint32_t index)
	{
		if (index && index <= m_entries.size() && m_entries[index - 1].in_use)
			m_entries[index - 1].last_used = ++m_clock;
	}
	[[nodiscard]]
	std::size_t size() const
	{
		return std::ranges::count_if(m_entries, &entry::in_use);
	}
private:
	[[nodiscard]]
	peer_address key(const peer_address &a) const
	{
		return m_canonicalize ? canonical(a) : a;
	}
	std::vector<entry> m_entries;
	uint64_t m_clock{};
	bool m_evict_oldest;
	bool m_canonicalize;
};

enum class link_state : uint8_t
{
	closed,
	connecting,
	up,
};

/* Poll descriptor value meaning "this transport has no file descriptor".
 * Browser transports are polled from the main loop.
 */
constexpr int no_poll_fd{-1};

/* A translation unit that sees no derived backend (for example, one that only
 * calls the factories) makes GCC suggest marking this class final, which would
 * be wrong: it is the base of every backend.
 */
#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wsuggest-final-types"
#endif
class datagram_transport
{
public:
	virtual ~datagram_transport() = default;
	/* Start the transport on the given local port (or, for client-side
	 * transports, connect to the endpoint it was configured with).  Returns
	 * false on failure.
	 */
	virtual bool open(uint16_t port) = 0;
	virtual void close() = 0;
	[[nodiscard]]
	virtual bool is_open() const = 0;
	/* Connection progress for client-side transports (the browser).  Server
	 * side and datagram socket transports are simply up or closed.
	 */
	[[nodiscard]]
	virtual link_state state() const
	{
		return is_open() ? link_state::up : link_state::closed;
	}
	/* Send one datagram.  Returns the number of bytes sent, or a negative
	 * value if the datagram could not be sent.
	 */
	virtual std::ptrdiff_t send_packet(peer_id peer, std::span<const uint8_t> data) = 0;
	/* Receive one datagram without blocking.  Returns its size and sets
	 * out_peer, or returns a negative value when none is pending.
	 */
	virtual std::ptrdiff_t recv_packet(peer_id &out_peer, std::span<uint8_t> out_buf) = 0;
	/* File descriptor that becomes readable when a datagram may be pending. */
	[[nodiscard]]
	virtual int poll_fd() const = 0;
	/* All descriptors worth polling.  Most backends have one; the gateway
	 * backend has a listener and a connection.
	 */
	virtual std::size_t poll_fds(const std::span<int> out) const
	{
		const auto fd = poll_fd();
		if (fd == no_poll_fd || out.empty())
			return 0;
		out[0] = fd;
		return 1;
	}
	/* Peer table interface.  The slot identifies this backend inside a
	 * transport_mux; ids returned by register_peer/recv_packet carry it.
	 */
	virtual peer_id register_peer(const peer_address &address) = 0;
	[[nodiscard]]
	virtual std::optional<peer_address> address_of(peer_id peer) const = 0;
	/* Session peers (gateway/web) live until closed; this finds one by
	 * address without creating it.  Stateless transports return invalid_peer.
	 */
	[[nodiscard]]
	virtual peer_id find_peer(const peer_address &address) const = 0;
	/* Session transports may report peers that closed asynchronously. */
	virtual std::optional<peer_id> take_disconnected_peer() { return std::nullopt; }
	/* A stable identity for a peer, when the transport has one.  The gateway
	 * supplies a signed browser-session identity and, when the player signed
	 * in, a verified account id; native UDP has neither.
	 */
	[[nodiscard]]
	virtual uint64_t identity_of(peer_id) const
	{
		return 0;
	}
	[[nodiscard]]
	virtual uint64_t account_of(peer_id) const
	{
		return 0;
	}
	void set_slot(const unsigned slot)
	{
		m_slot = slot;
	}
	[[nodiscard]]
	unsigned slot() const
	{
		return m_slot;
	}
protected:
	[[nodiscard]]
	peer_id compose(const uint32_t index) const
	{
		return index ? make_peer_id(m_slot, index) : invalid_peer;
	}
private:
	unsigned m_slot{};
};

#if defined(__GNUC__) && !defined(__clang__)
#pragma GCC diagnostic pop
#endif

/* Dispatch over a fixed set of transports.  Sends are routed to the backend
 * that already knows the destination (a session peer on the gateway or web
 * transport), else to the default backend (native UDP).
 */
class transport_mux
{
public:
	static constexpr unsigned max_slots{4};
	void attach(const unsigned slot, datagram_transport *const t)
	{
		if (slot >= max_slots)
			return;
		m_slots[slot] = t;
		if (t)
			t->set_slot(slot);
	}
	void set_default_slot(const unsigned slot)
	{
		m_default = slot;
	}
	[[nodiscard]]
	datagram_transport *get(const unsigned slot) const
	{
		return slot < max_slots ? m_slots[slot] : nullptr;
	}
	[[nodiscard]]
	bool is_open(const unsigned slot) const
	{
		const auto t = get(slot);
		return t && t->is_open();
	}
	/* Resolve an address to a peer: session peers first, then the default
	 * backend, registering the address there if necessary.
	 */
	[[nodiscard]]
	peer_id resolve(const peer_address &address) const
	{
		for (unsigned i = 0; i != max_slots; ++i)
			if (i != m_default && m_slots[i])
				if (const auto p = m_slots[i]->find_peer(address); p != invalid_peer)
					return p;
		if (const auto t = get(m_default))
			return t->register_peer(address);
		return invalid_peer;
	}
	std::ptrdiff_t send_packet(const peer_id peer, const std::span<const uint8_t> data) const
	{
		const auto t = get(peer_slot(peer));
		if (!t || peer == invalid_peer)
			return -1;
		return t->send_packet(peer, data);
	}
	std::ptrdiff_t send_to(const peer_address &address, const std::span<const uint8_t> data) const
	{
		return send_packet(resolve(address), data);
	}
	std::ptrdiff_t recv_packet(const unsigned slot, peer_id &out_peer, const std::span<uint8_t> out_buf) const
	{
		const auto t = get(slot);
		if (!t || !t->is_open())
			return -1;
		return t->recv_packet(out_peer, out_buf);
	}
	[[nodiscard]]
	std::optional<peer_address> address_of(const peer_id peer) const
	{
		if (const auto t = get(peer_slot(peer)); t && peer != invalid_peer)
			return t->address_of(peer);
		return std::nullopt;
	}
	std::optional<peer_id> take_disconnected_peer(const unsigned slot) const
	{
		const auto t = get(slot);
		return t ? t->take_disconnected_peer() : std::nullopt;
	}
	[[nodiscard]]
	uint64_t identity_of(const peer_id peer) const
	{
		const auto t = get(peer_slot(peer));
		return t && peer != invalid_peer ? t->identity_of(peer) : 0;
	}
	[[nodiscard]]
	uint64_t account_of(const peer_id peer) const
	{
		const auto t = get(peer_slot(peer));
		return t && peer != invalid_peer ? t->account_of(peer) : 0;
	}
	/* Fill `out` with the poll descriptors of the open backends and return
	 * the number written.
	 */
	std::size_t poll_fds(const std::span<int> out) const
	{
		std::size_t n = 0;
		for (const auto t : m_slots)
			if (t && t->is_open())
				n += t->poll_fds(out.subspan(n));
		return n;
	}
private:
	std::array<datagram_transport *, max_slots> m_slots{};
	unsigned m_default{};
};

/* Single-producer/single-consumer ring of datagrams.  The producer is the
 * browser event callback and the consumer is the game loop; in a
 * single-threaded build both run on one thread, but the ring is written so
 * that a worker-based producer is also safe.  Datagrams that do not fit are
 * dropped, which matches UDP semantics.
 */
class datagram_ring
{
public:
	static constexpr std::size_t max_datagram{2048};
	static constexpr std::size_t slot_count{256};
	[[nodiscard]]
	bool push(const std::span<const uint8_t> data, const uint32_t tag = 0)
	{
		if (data.size() > max_datagram)
			return false;
		const auto head = m_head.load(std::memory_order_relaxed);
		const auto tail = m_tail.load(std::memory_order_acquire);
		if (head - tail == slot_count)
			return false;
		auto &s = m_slots[head % slot_count];
		s.length = static_cast<uint16_t>(data.size());
		s.tag = tag;
		std::ranges::copy(data, s.data.begin());
		m_head.store(head + 1, std::memory_order_release);
		return true;
	}
	/* Returns the size of the datagram, or -1 if the ring is empty or the
	 * buffer is too small (in which case the datagram is discarded).
	 */
	std::ptrdiff_t pop(const std::span<uint8_t> out, uint32_t *const tag = nullptr)
	{
		const auto tail = m_tail.load(std::memory_order_relaxed);
		const auto head = m_head.load(std::memory_order_acquire);
		if (tail == head)
			return -1;
		const auto &s = m_slots[tail % slot_count];
		std::ptrdiff_t result = -1;
		if (s.length <= out.size())
		{
			std::copy_n(s.data.begin(), s.length, out.begin());
			result = s.length;
			if (tag)
				*tag = s.tag;
		}
		m_tail.store(tail + 1, std::memory_order_release);
		return result;
	}
	[[nodiscard]]
	bool empty() const
	{
		return m_tail.load(std::memory_order_acquire) == m_head.load(std::memory_order_acquire);
	}
	[[nodiscard]]
	std::size_t size() const
	{
		return m_head.load(std::memory_order_acquire) - m_tail.load(std::memory_order_acquire);
	}
	void clear()
	{
		m_tail.store(m_head.load(std::memory_order_acquire), std::memory_order_release);
	}
private:
	struct slot
	{
		uint16_t length{};
		uint32_t tag{};
		std::array<uint8_t, max_datagram> data;
	};
	std::array<slot, slot_count> m_slots;
	std::atomic<std::size_t> m_head{0};
	std::atomic<std::size_t> m_tail{0};
};

/*
 * Gateway IPC framing (all integers little-endian):
 *
 *   u16  length   bytes following this field (header remainder + payload)
 *   u8   type     ipc_frame_type
 *   u8   family   address_family of the client address
 *   u32  session  gateway-assigned client_session_id
 *   u8[16] ip     client IP address (IPv4 in the first four bytes)
 *   u16  port     client port (or a per-session virtual port), host order
 *   u64  identity stable signed browser-session identity, 0 when unknown
 *   u64  account  verified account id, 0 when signed out
 *   u8[] payload  one datagram (data frames only)
 *
 * The gateway sends `open` when a web client connects, `data` for each
 * datagram from that client, and `close` when it disconnects.  The server
 * sends `data` frames addressed by session id, and `close` to kick a session.
 * `identity` and `account` let the dedicated server reclaim the same player
 * slot when the player reconnects through a new WebSocket.
 */
enum class ipc_frame_type : uint8_t
{
	data = 1,
	open = 2,
	close = 3,
};

constexpr std::size_t ipc_length_size{2};
constexpr std::size_t ipc_header_size{42};
constexpr std::size_t ipc_max_payload{1500};
constexpr std::size_t ipc_max_frame_size{ipc_header_size + ipc_max_payload};

struct ipc_frame
{
	ipc_frame_type type{};
	uint32_t session_id{};
	uint64_t identity{};
	uint64_t account{};
	peer_address client{};
	std::span<const uint8_t> payload{};
};

namespace detail {

constexpr void put_le16(uint8_t *const p, const uint16_t v)
{
	p[0] = static_cast<uint8_t>(v);
	p[1] = static_cast<uint8_t>(v >> 8);
}

constexpr void put_le32(uint8_t *const p, const uint32_t v)
{
	for (unsigned i = 0; i != 4; ++i)
		p[i] = static_cast<uint8_t>(v >> (8 * i));
}

constexpr void put_le64(uint8_t *const p, const uint64_t v)
{
	for (unsigned i = 0; i != 8; ++i)
		p[i] = static_cast<uint8_t>(v >> (8 * i));
}

[[nodiscard]]
constexpr uint16_t get_le16(const uint8_t *const p)
{
	return static_cast<uint16_t>(p[0] | (p[1] << 8));
}

[[nodiscard]]
constexpr uint32_t get_le32(const uint8_t *const p)
{
	return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) | (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

constexpr uint64_t get_le64(const uint8_t *const p)
{
	uint64_t v = 0;
	for (unsigned i = 0; i != 8; ++i)
		v |= static_cast<uint64_t>(p[i]) << (8 * i);
	return v;
}

}

/* Write a frame to `out`.  Returns the number of bytes written, or nullopt if
 * the payload is too large or `out` is too small.
 */
[[nodiscard]]
inline std::optional<std::size_t> encode_ipc_frame(const std::span<uint8_t> out, const ipc_frame_type type, const uint32_t session_id, const peer_address &client, const std::span<const uint8_t> payload, const uint64_t identity = 0, const uint64_t account = 0)
{
	if (payload.size() > ipc_max_payload)
		return std::nullopt;
	const auto total = ipc_length_size + (ipc_header_size - ipc_length_size) + payload.size();
	if (out.size() < total)
		return std::nullopt;
	auto *const p = out.data();
	detail::put_le16(p, static_cast<uint16_t>(total - ipc_length_size));
	p[2] = static_cast<uint8_t>(type);
	p[3] = static_cast<uint8_t>(client.family);
	detail::put_le32(p + 4, session_id);
	std::ranges::copy(client.ip, p + 8);
	detail::put_le16(p + 24, client.port);
	detail::put_le64(p + 26, identity);
	detail::put_le64(p + 34, account);
	std::ranges::copy(payload, p + ipc_header_size);
	return total;
}

enum class ipc_decode_status : uint8_t
{
	frame,
	need_more,
	/* The stream is corrupt (bad length, type, or family).  The connection
	 * must be dropped because frame boundaries can no longer be trusted.
	 */
	error,
};

struct ipc_decode_result
{
	ipc_decode_status status;
	std::size_t consumed;
	ipc_frame frame;
};

/* Decode the first frame in `in`.  The returned payload refers into `in`. */
[[nodiscard]]
inline ipc_decode_result decode_ipc_frame(const std::span<const uint8_t> in)
{
	if (in.size() < ipc_length_size)
		return {ipc_decode_status::need_more, 0, {}};
	const std::size_t length = detail::get_le16(in.data());
	if (length < ipc_header_size - ipc_length_size || length > ipc_max_frame_size - ipc_length_size)
		return {ipc_decode_status::error, 0, {}};
	const auto total = ipc_length_size + length;
	if (in.size() < total)
		return {ipc_decode_status::need_more, 0, {}};
	const auto *const p = in.data();
	if (p[2] < static_cast<uint8_t>(ipc_frame_type::data) || p[2] > static_cast<uint8_t>(ipc_frame_type::close) || p[3] > static_cast<uint8_t>(address_family::ipv6))
		return {ipc_decode_status::error, 0, {}};
	ipc_frame f;
	f.type = static_cast<ipc_frame_type>(p[2]);
	f.client.family = static_cast<address_family>(p[3]);
	f.session_id = detail::get_le32(p + 4);
	std::copy_n(p + 8, 16, f.client.ip.begin());
	f.client.port = detail::get_le16(p + 24);
	f.identity = detail::get_le64(p + 26);
	f.account = detail::get_le64(p + 34);
	f.payload = in.subspan(ipc_header_size, total - ipc_header_size);
	if (f.type != ipc_frame_type::data && !f.payload.empty())
		return {ipc_decode_status::error, 0, {}};
	return {ipc_decode_status::frame, total, f};
}

/* Reassembles frames from a byte stream.  Stream sockets deliver arbitrary
 * chunks, so frames can arrive split or coalesced.
 */
class ipc_deframer
{
public:
	void feed(const std::span<const uint8_t> bytes)
	{
		if (m_failed)
			return;
		if (m_buffer.size() - m_start + bytes.size() > 2 * ipc_max_frame_size)
		{
			m_failed = true;
			return;
		}
		m_buffer.insert(m_buffer.end(), bytes.begin(), bytes.end());
	}
	/* Returns the next frame, or nullopt if more bytes are needed.  The
	 * returned payload is valid until the next call to feed() or next().
	 */
	[[nodiscard]]
	std::optional<ipc_frame> next()
	{
		if (m_failed)
			return std::nullopt;
		if (m_start && m_start == m_buffer.size())
		{
			m_buffer.clear();
			m_start = 0;
		}
		else if (m_start > ipc_max_frame_size)
		{
			m_buffer.erase(m_buffer.begin(), m_buffer.begin() + m_start);
			m_start = 0;
		}
		const auto r = decode_ipc_frame(std::span<const uint8_t>{m_buffer}.subspan(m_start));
		switch (r.status)
		{
			case ipc_decode_status::frame:
				m_start += r.consumed;
				return r.frame;
			case ipc_decode_status::error:
				m_failed = true;
				[[fallthrough]];
			case ipc_decode_status::need_more:
				break;
		}
		return std::nullopt;
	}
	[[nodiscard]]
	bool failed() const
	{
		return m_failed;
	}
	void reset()
	{
		m_buffer.clear();
		m_start = 0;
		m_failed = false;
	}
private:
	std::vector<uint8_t> m_buffer;
	std::size_t m_start{};
	bool m_failed{};
};

/* Factories implemented in similar/main/net_transport_*.cpp.  All backends
 * are non-copyable objects owned by the caller.
 */
struct udp_transport_options
{
	/* Allow sending to broadcast addresses. */
	bool broadcast{true};
	/* Accept IPv4 and IPv6 on one socket where the build supports IPv6. */
	bool dual_stack{true};
	/* Fail to open if the socket cannot be made dual-stack.  Otherwise a
	 * socket that stays IPv6-only is accepted.
	 */
	bool require_dual_stack{false};
	/* IPv4 or IPv6 literal to bind instead of the wildcard.  Empty binds the
	 * wildcard (dual-stack where available).  An IPv4 literal makes an IPv4
	 * socket; an IPv6 literal makes an IPv6-only socket.
	 */
	std::string bind_address{};
};

/* True when text is empty (wildcard) or an IPv4/IPv6 literal. */
bool valid_udp_bind_address(std::string_view text);

std::unique_ptr<datagram_transport> make_udp_transport(const udp_transport_options & = {});

struct gateway_ipc_endpoint
{
	/* Path of a Unix domain stream socket.  Empty to use loopback TCP. */
	std::string unix_path;
	/* Port on 127.0.0.1 used when unix_path is empty (and always on Windows). */
	uint16_t tcp_port{};
};

std::unique_ptr<datagram_transport> make_gateway_ipc_transport(const gateway_ipc_endpoint &);

/* Browser transport.  Returns nullptr on builds that are not Emscripten. */
std::unique_ptr<datagram_transport> make_web_transport(std::string ws_url);

/* Accepts only ws:// and wss:// URLs of a sane length with printable ASCII. */
[[nodiscard]]
constexpr bool valid_ws_url(const std::string_view url)
{
	constexpr std::size_t max_length{512};
	const auto after_scheme = [&]() -> std::size_t {
		if (url.starts_with("wss://"))
			return 6;
		if (url.starts_with("ws://"))
			return 5;
		return 0;
	}();
	if (!after_scheme || url.size() <= after_scheme || url.size() > max_length)
		return false;
	for (const char c : url)
		if (c <= ' ' || c >= 0x7f)
			return false;
	return true;
}

/* A request, made by script through dxx_web_connect_server, to join a match
 * directly.  The request is queued and consumed from the main menu, because
 * the browser calls in from outside the game's window loop.
 */
struct web_connect_request
{
	std::string url;
	std::string callsign;
	/* Display name of the server, shown on the join screen in place of its address. */
	std::string name;
};

void queue_web_connect_request(web_connect_request);
[[nodiscard]]
std::optional<web_connect_request> take_web_connect_request();

/* Synthetic IPv4 address for a server reached through a URL.  The protocol
 * identifies peers by address, so each web server gets a stable address in the
 * 100.64.0.0/10 shared address space, which never refers to a real LAN host.
 */
[[nodiscard]]
constexpr peer_address web_server_address(const std::string_view url, const uint16_t port)
{
	uint32_t h = 2166136261u;
	for (const char c : url)
		h = (h ^ static_cast<uint8_t>(c)) * 16777619u;
	peer_address a{address_family::ipv4, {}, port, 0};
	a.ip[0] = 100;
	a.ip[1] = static_cast<uint8_t>(64 | ((h >> 16) & 0x3f));
	a.ip[2] = static_cast<uint8_t>(h >> 8);
	a.ip[3] = static_cast<uint8_t>(h | 1);
	return a;
}

}

/* C entry point for script: Module.dxxWebConnectServer(wsUrl, callsign,
 * serverName).  Always requests a normal, playable join; spectating is parked.
 * Returns 1 if the request was queued, or 0 if the URL is not ws:// or wss://.
 */
extern "C" int dxx_web_connect_server(const char *ws_url, const char *callsign, const char *server_name);
