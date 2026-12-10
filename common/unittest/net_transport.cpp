/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"
#include "net_transport.h"
#include <algorithm>
#include <array>
#include <chrono>
#include <cstring>
#include <deque>
#include <numeric>
#include <thread>
#include <vector>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth net transport
#include <boost/test/unit_test.hpp>

using namespace dcx::net_transport;

BOOST_AUTO_TEST_CASE(gateway_close_matches_peer_during_pending_sync)
{
	constexpr peer_id joining_peer{make_peer_id(1, 7)};
	constexpr peer_id unrelated_peer{make_peer_id(1, 8)};
	BOOST_CHECK(disconnected_peer_matches_sync(joining_peer, joining_peer, true));
	BOOST_CHECK(!disconnected_peer_matches_sync(joining_peer, unrelated_peer, true));
	BOOST_CHECK(!disconnected_peer_matches_sync(joining_peer, joining_peer, false));
	BOOST_CHECK(!disconnected_peer_matches_sync(invalid_peer, invalid_peer, true));
}

namespace {

peer_address v4(const uint8_t a, const uint8_t b, const uint8_t c, const uint8_t d, const uint16_t port)
{
	peer_address r{address_family::ipv4, {}, port, 0};
	r.ip[0] = a;
	r.ip[1] = b;
	r.ip[2] = c;
	r.ip[3] = d;
	return r;
}

std::vector<uint8_t> bytes(const std::initializer_list<uint8_t> l)
{
	return std::vector<uint8_t>(l);
}

std::vector<uint8_t> encode(const ipc_frame_type type, const uint32_t session, const peer_address &client, const std::span<const uint8_t> payload)
{
	std::array<uint8_t, ipc_max_frame_size> buf;
	const auto n = encode_ipc_frame(buf, type, session, client, payload);
	BOOST_REQUIRE(n.has_value());
	return {buf.begin(), buf.begin() + *n};
}

/* A transport that records sends and replays queued receives. */
class mock_transport final : public datagram_transport
{
public:
	struct sent_packet
	{
		peer_id peer;
		std::vector<uint8_t> data;
	};
	explicit mock_transport(const bool evict = true) :
		peers(8, evict, true)
	{
	}
	std::vector<sent_packet> sent;
	std::deque<std::pair<peer_id, std::vector<uint8_t>>> incoming;
	peer_registry peers;
	bool opened{};
	bool open(uint16_t) override
	{
		return opened = true;
	}
	void close() override
	{
		opened = false;
	}
	bool is_open() const override
	{
		return opened;
	}
	std::ptrdiff_t send_packet(const peer_id peer, const std::span<const uint8_t> data) override
	{
		sent.push_back({peer, {data.begin(), data.end()}});
		return static_cast<std::ptrdiff_t>(data.size());
	}
	std::ptrdiff_t recv_packet(peer_id &out_peer, const std::span<uint8_t> out_buf) override
	{
		if (incoming.empty())
			return -1;
		auto [p, d] = std::move(incoming.front());
		incoming.pop_front();
		std::ranges::copy(d, out_buf.begin());
		out_peer = p;
		return static_cast<std::ptrdiff_t>(d.size());
	}
	int poll_fd() const override
	{
		return fd;
	}
	peer_id register_peer(const peer_address &a) override
	{
		return compose(peers.add(a));
	}
	std::optional<peer_address> address_of(const peer_id p) const override
	{
		if (const auto e = peers.get(peer_index(p)))
			return e->address;
		return std::nullopt;
	}
	peer_id find_peer(const peer_address &a) const override
	{
		return compose(peers.find(a));
	}
	int fd{no_poll_fd};
};

}

BOOST_AUTO_TEST_CASE(address_canonical_form)
{
	const auto plain = v4(192, 0, 2, 7, 1234);
	const auto mapped = map_to_ipv6(plain);
	BOOST_CHECK(mapped.family == address_family::ipv6);
	BOOST_CHECK(is_v4_mapped(mapped));
	BOOST_CHECK(canonical(mapped) == plain);
	BOOST_CHECK(canonical(plain) == plain);
	peer_address v6{address_family::ipv6, {}, 80, 0};
	v6.ip[15] = 1;
	BOOST_CHECK(!is_v4_mapped(v6));
	BOOST_CHECK(canonical(v6) == v6);
	/* The port is part of the identity. */
	BOOST_CHECK(plain != v4(192, 0, 2, 7, 1235));
}

BOOST_AUTO_TEST_CASE(peer_id_packs_slot_and_index)
{
	const auto id = make_peer_id(3, 77);
	BOOST_CHECK_EQUAL(peer_slot(id), 3u);
	BOOST_CHECK_EQUAL(peer_index(id), 77u);
	BOOST_CHECK_NE(make_peer_id(0, 1), invalid_peer);
}

BOOST_AUTO_TEST_CASE(registry_finds_adds_and_removes)
{
	peer_registry r(4, false, true);
	const auto a = v4(10, 0, 0, 1, 100);
	const auto ia = r.add(a, 5);
	BOOST_REQUIRE_NE(ia, 0u);
	BOOST_CHECK_EQUAL(r.add(a, 5), ia);
	BOOST_CHECK_EQUAL(r.find(map_to_ipv6(a)), ia);
	BOOST_CHECK_EQUAL(r.find_session(5), ia);
	BOOST_CHECK_EQUAL(r.find_session(6), 0u);
	BOOST_CHECK_EQUAL(r.size(), 1u);
	r.remove(ia);
	BOOST_CHECK_EQUAL(r.find(a), 0u);
	BOOST_CHECK(!r.get(ia));
	/* Removing indices that are out of range is harmless. */
	r.remove(0);
	r.remove(99);
}

BOOST_AUTO_TEST_CASE(registry_without_eviction_refuses_when_full)
{
	peer_registry r(2, false, true);
	BOOST_CHECK_NE(r.add(v4(1, 1, 1, 1, 1)), 0u);
	BOOST_CHECK_NE(r.add(v4(1, 1, 1, 2, 1)), 0u);
	BOOST_CHECK_EQUAL(r.add(v4(1, 1, 1, 3, 1)), 0u);
	BOOST_CHECK_EQUAL(r.size(), 2u);
}

BOOST_AUTO_TEST_CASE(registry_with_eviction_recycles_oldest)
{
	peer_registry r(2, true, false);
	const auto first = v4(1, 1, 1, 1, 1);
	const auto second = v4(1, 1, 1, 2, 1);
	const auto third = v4(1, 1, 1, 3, 1);
	r.add(first);
	r.add(second);
	r.touch(r.find(first));
	r.add(third);
	BOOST_CHECK_NE(r.find(first), 0u);
	BOOST_CHECK_EQUAL(r.find(second), 0u);
	BOOST_CHECK_NE(r.find(third), 0u);
	/* A table that does not canonicalize keeps the mapped form distinct. */
	BOOST_CHECK_EQUAL(r.find(map_to_ipv6(first)), 0u);
}

BOOST_AUTO_TEST_CASE(ipc_frame_roundtrip)
{
	const auto client = v4(203, 0, 113, 9, 40000);
	const auto payload = bytes({1, 2, 3, 4, 5});
	const auto wire = encode(ipc_frame_type::data, 0xdeadbeefu, client, payload);
	BOOST_REQUIRE_EQUAL(wire.size(), ipc_header_size + payload.size());
	/* Little-endian length covers everything after the length field. */
	BOOST_CHECK_EQUAL(wire[0] | (wire[1] << 8), static_cast<int>(wire.size() - 2));
	const auto r = decode_ipc_frame(wire);
	BOOST_REQUIRE(r.status == ipc_decode_status::frame);
	BOOST_CHECK_EQUAL(r.consumed, wire.size());
	BOOST_CHECK(r.frame.type == ipc_frame_type::data);
	BOOST_CHECK_EQUAL(r.frame.session_id, 0xdeadbeefu);
	BOOST_CHECK(r.frame.client == client);
	BOOST_CHECK(std::ranges::equal(r.frame.payload, payload));
}

BOOST_AUTO_TEST_CASE(ipc_open_frame_carries_stable_rejoin_identity)
{
	const auto client = v4(203, 0, 113, 9, 40000);
	std::array<uint8_t, ipc_max_frame_size> out;
	const auto wire = encode_ipc_frame(out, ipc_frame_type::open, 7, client, {}, 0x1122334455667788ull, 0xaabbccddeeff0011ull);
	BOOST_REQUIRE(wire);
	const auto r = decode_ipc_frame(std::span{out}.first(*wire));
	BOOST_REQUIRE(r.status == ipc_decode_status::frame);
	BOOST_CHECK(r.frame.type == ipc_frame_type::open);
	BOOST_CHECK_EQUAL(r.frame.identity, 0x1122334455667788ull);
	BOOST_CHECK_EQUAL(r.frame.account, 0xaabbccddeeff0011ull);
	/* Defaults keep the older no-identity encoding working. */
	const auto plain = encode_ipc_frame(out, ipc_frame_type::open, 7, client, {});
	BOOST_REQUIRE(plain);
	const auto p = decode_ipc_frame(std::span{out}.first(*plain));
	BOOST_REQUIRE(p.status == ipc_decode_status::frame);
	BOOST_CHECK_EQUAL(p.frame.identity, 0ull);
	BOOST_CHECK_EQUAL(p.frame.account, 0ull);
}

BOOST_AUTO_TEST_CASE(ipc_frame_roundtrip_ipv6_and_empty_payload)
{
	peer_address client{address_family::ipv6, {}, 65535, 0};
	std::iota(client.ip.begin(), client.ip.end(), uint8_t{1});
	const auto wire = encode(ipc_frame_type::open, 1, client, {});
	const auto r = decode_ipc_frame(wire);
	BOOST_REQUIRE(r.status == ipc_decode_status::frame);
	BOOST_CHECK(r.frame.type == ipc_frame_type::open);
	BOOST_CHECK(r.frame.client == client);
	BOOST_CHECK(r.frame.payload.empty());
}

BOOST_AUTO_TEST_CASE(ipc_frame_encode_limits)
{
	std::vector<uint8_t> big(ipc_max_payload + 1);
	std::array<uint8_t, ipc_max_frame_size + 8> out;
	BOOST_CHECK(!encode_ipc_frame(out, ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), big));
	/* The largest payload fits exactly. */
	big.resize(ipc_max_payload);
	BOOST_CHECK(encode_ipc_frame(out, ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), big));
	/* A destination that is too small is refused rather than overrun. */
	std::array<uint8_t, ipc_header_size + 3> small;
	const auto payload = bytes({1, 2, 3, 4});
	BOOST_CHECK(!encode_ipc_frame(small, ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), payload));
	BOOST_CHECK(encode_ipc_frame(small, ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), std::span{payload}.first(3)));
}

BOOST_AUTO_TEST_CASE(ipc_frame_decode_rejects_bad_input)
{
	const auto good = encode(ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), bytes({9}));
	/* A truncated frame needs more bytes rather than being an error. */
	for (std::size_t n = 0; n != good.size(); ++n)
		BOOST_CHECK(decode_ipc_frame(std::span{good}.first(n)).status == ipc_decode_status::need_more);
	{
		auto bad = good;
		bad[0] = 3;
		bad[1] = 0;	// shorter than the fixed header
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
	}
	{
		auto bad = good;
		bad[0] = 0xff;
		bad[1] = 0xff;	// far larger than any legal frame
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
	}
	{
		auto bad = good;
		bad[2] = 0;	// unknown type
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
		bad[2] = 4;
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
	}
	{
		auto bad = good;
		bad[3] = 3;	// unknown address family
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
	}
	{
		/* Only data frames carry a payload. */
		auto bad = encode(ipc_frame_type::close, 1, v4(1, 2, 3, 4, 5), {});
		bad.push_back(0);
		bad[0] += 1;
		BOOST_CHECK(decode_ipc_frame(bad).status == ipc_decode_status::error);
	}
}

BOOST_AUTO_TEST_CASE(deframer_handles_coalesced_and_split_frames)
{
	const auto client = v4(198, 51, 100, 2, 5000);
	std::vector<uint8_t> stream;
	for (uint8_t i = 0; i != 5; ++i)
	{
		const auto f = encode(ipc_frame_type::data, i, client, std::vector<uint8_t>(i + 1, i));
		stream.insert(stream.end(), f.begin(), f.end());
	}
	/* Feed one byte at a time: frames must come out whole and in order. */
	ipc_deframer d;
	unsigned seen = 0;
	for (const auto b : stream)
	{
		d.feed(std::span{&b, 1});
		while (const auto f = d.next())
		{
			BOOST_CHECK_EQUAL(f->session_id, seen);
			BOOST_CHECK_EQUAL(f->payload.size(), seen + 1u);
			BOOST_CHECK(std::ranges::all_of(f->payload, [&](const uint8_t v) { return v == seen; }));
			++seen;
		}
	}
	BOOST_CHECK_EQUAL(seen, 5u);
	BOOST_CHECK(!d.failed());
	/* The same stream in one chunk gives the same frames. */
	ipc_deframer d2;
	d2.feed(stream);
	unsigned count = 0;
	while (d2.next())
		++count;
	BOOST_CHECK_EQUAL(count, 5u);
	BOOST_CHECK(!d2.next());
}

BOOST_AUTO_TEST_CASE(deframer_fails_on_corrupt_stream)
{
	ipc_deframer d;
	const std::array<uint8_t, 4> garbage{{0xff, 0xff, 0, 0}};
	d.feed(garbage);
	BOOST_CHECK(!d.next());
	BOOST_CHECK(d.failed());
	/* Once failed, further input is ignored until reset. */
	d.feed(encode(ipc_frame_type::open, 1, v4(1, 2, 3, 4, 5), {}));
	BOOST_CHECK(!d.next());
	d.reset();
	BOOST_CHECK(!d.failed());
	d.feed(encode(ipc_frame_type::open, 1, v4(1, 2, 3, 4, 5), {}));
	BOOST_CHECK(d.next());
}

BOOST_AUTO_TEST_CASE(deframer_bounds_buffered_input)
{
	ipc_deframer d;
	/* A header announcing a large legal frame, followed by endless bytes that
	 * never complete it, must not grow the buffer without limit.
	 */
	const auto frame = encode(ipc_frame_type::data, 1, v4(1, 2, 3, 4, 5), std::vector<uint8_t>(ipc_max_payload, 7));
	d.feed(std::span{frame}.first(frame.size() - 1));
	BOOST_CHECK(!d.next());
	std::vector<uint8_t> filler(ipc_max_frame_size * 3, 0);
	d.feed(filler);
	BOOST_CHECK(d.failed());
}

BOOST_AUTO_TEST_CASE(ring_preserves_datagram_boundaries_and_order)
{
	datagram_ring ring;
	BOOST_CHECK(ring.empty());
	std::array<uint8_t, 64> out;
	BOOST_CHECK_EQUAL(ring.pop(out), -1);
	const auto a = bytes({1, 2, 3});
	const auto b = bytes({4});
	BOOST_REQUIRE(ring.push(a));
	BOOST_REQUIRE(ring.push(b));
	BOOST_REQUIRE(ring.push({}));
	BOOST_CHECK_EQUAL(ring.size(), 3u);
	BOOST_CHECK_EQUAL(ring.pop(out), 3);
	BOOST_CHECK(std::equal(a.begin(), a.end(), out.begin()));
	BOOST_CHECK_EQUAL(ring.pop(out), 1);
	BOOST_CHECK_EQUAL(out[0], 4);
	BOOST_CHECK_EQUAL(ring.pop(out), 0);
	BOOST_CHECK(ring.empty());
}

BOOST_AUTO_TEST_CASE(ring_drops_when_full_and_wraps)
{
	datagram_ring ring;
	const auto d = bytes({0xaa});
	for (std::size_t i = 0; i != datagram_ring::slot_count; ++i)
		BOOST_REQUIRE(ring.push(d));
	BOOST_CHECK(!ring.push(d));
	std::array<uint8_t, 8> out;
	BOOST_CHECK_EQUAL(ring.pop(out), 1);
	/* Space freed by a pop is reusable, across the wrap point. */
	for (unsigned round = 0; round != 3; ++round)
	{
		BOOST_REQUIRE(ring.push(d));
		BOOST_CHECK_EQUAL(ring.pop(out), 1);
	}
	BOOST_CHECK_EQUAL(ring.size(), datagram_ring::slot_count - 1);
	/* Oversized datagrams are refused. */
	datagram_ring r2;
	BOOST_CHECK(!r2.push(std::vector<uint8_t>(datagram_ring::max_datagram + 1)));
	BOOST_CHECK(r2.push(std::vector<uint8_t>(datagram_ring::max_datagram)));
}

BOOST_AUTO_TEST_CASE(ring_discards_datagram_larger_than_buffer)
{
	datagram_ring ring;
	BOOST_REQUIRE(ring.push(std::vector<uint8_t>(100, 1)));
	BOOST_REQUIRE(ring.push(bytes({7})));
	std::array<uint8_t, 10> out;
	BOOST_CHECK_EQUAL(ring.pop(out), -1);
	/* The oversized datagram was consumed, so the next one is not blocked. */
	BOOST_CHECK_EQUAL(ring.pop(out), 1);
	BOOST_CHECK_EQUAL(out[0], 7);
}

BOOST_AUTO_TEST_CASE(mux_routes_by_peer_slot)
{
	mock_transport udp, gateway(false);
	transport_mux mux;
	mux.attach(0, &udp);
	mux.attach(2, &gateway);
	mux.set_default_slot(0);
	BOOST_CHECK(!mux.is_open(0));
	udp.open(0);
	gateway.open(0);
	BOOST_CHECK(mux.is_open(0));
	BOOST_CHECK(mux.is_open(2));
	BOOST_CHECK(!mux.is_open(1));
	BOOST_CHECK(!mux.is_open(3));

	/* A known gateway session wins over the default backend. */
	const auto web_client = v4(203, 0, 113, 5, 5555);
	const auto web_peer = gateway.register_peer(web_client);
	BOOST_REQUIRE_NE(web_peer, invalid_peer);
	BOOST_CHECK_EQUAL(peer_slot(web_peer), 2u);
	BOOST_CHECK_EQUAL(mux.resolve(web_client), web_peer);
	/* ...including when the game holds it as an IPv4-mapped address. */
	BOOST_CHECK_EQUAL(mux.resolve(map_to_ipv6(web_client)), web_peer);

	const auto payload = bytes({9, 8, 7});
	BOOST_CHECK_EQUAL(mux.send_to(web_client, payload), 3);
	BOOST_REQUIRE_EQUAL(gateway.sent.size(), 1u);
	BOOST_CHECK(udp.sent.empty());
	BOOST_CHECK(gateway.sent[0].data == payload);

	/* An unknown address goes to the default (UDP) backend and is registered. */
	const auto native = v4(192, 0, 2, 44, 42424);
	BOOST_CHECK_EQUAL(mux.send_to(native, payload), 3);
	BOOST_REQUIRE_EQUAL(udp.sent.size(), 1u);
	BOOST_CHECK_EQUAL(peer_slot(udp.sent[0].peer), 0u);
	BOOST_CHECK(mux.address_of(udp.sent[0].peer) == native);

	/* Peers that name no backend, or a backend that is absent, fail. */
	BOOST_CHECK_LT(mux.send_packet(invalid_peer, payload), 0);
	BOOST_CHECK_LT(mux.send_packet(make_peer_id(1, 1), payload), 0);
	BOOST_CHECK_LT(mux.send_packet(make_peer_id(7, 1), payload), 0);
	BOOST_CHECK(!mux.address_of(make_peer_id(3, 1)));
}

BOOST_AUTO_TEST_CASE(mux_receives_per_slot_and_attributes_peers)
{
	mock_transport udp, gateway(false);
	transport_mux mux;
	mux.attach(0, &udp);
	mux.attach(2, &gateway);
	udp.open(0);
	gateway.open(0);
	const auto client = v4(203, 0, 113, 77, 31337);
	const auto peer = gateway.register_peer(client);
	gateway.incoming.push_back({peer, bytes({5, 5})});

	std::array<uint8_t, 16> buf;
	peer_id from{invalid_peer};
	BOOST_CHECK_LT(mux.recv_packet(0, from, buf), 0);
	BOOST_CHECK_EQUAL(mux.recv_packet(2, from, buf), 2);
	BOOST_CHECK_EQUAL(from, peer);
	/* The receiver learns the client's real address, not the gateway's. */
	BOOST_CHECK(mux.address_of(from) == client);
	BOOST_CHECK_LT(mux.recv_packet(2, from, buf), 0);
	/* A closed or missing backend yields nothing. */
	gateway.close();
	gateway.incoming.push_back({peer, bytes({1})});
	BOOST_CHECK_LT(mux.recv_packet(2, from, buf), 0);
	BOOST_CHECK_LT(mux.recv_packet(3, from, buf), 0);
}

BOOST_AUTO_TEST_CASE(mux_collects_poll_descriptors)
{
	mock_transport a, b, c;
	a.fd = 10;
	b.fd = 20;
	transport_mux mux;
	mux.attach(0, &a);
	mux.attach(1, &b);
	mux.attach(3, &c);	// no descriptor (browser style)
	a.open(0);
	b.open(0);
	c.open(0);
	std::array<int, 4> fds;
	BOOST_CHECK_EQUAL(mux.poll_fds(fds), 2u);
	BOOST_CHECK_EQUAL(fds[0], 10);
	BOOST_CHECK_EQUAL(fds[1], 20);
	/* Only as many descriptors as fit are written. */
	std::array<int, 1> one;
	BOOST_CHECK_EQUAL(mux.poll_fds(one), 1u);
	b.close();
	BOOST_CHECK_EQUAL(mux.poll_fds(fds), 1u);
}

BOOST_AUTO_TEST_CASE(ws_url_validation)
{
	BOOST_CHECK(valid_ws_url("wss://play.example.com/game"));
	BOOST_CHECK(valid_ws_url("ws://127.0.0.1:8080/ws"));
	BOOST_CHECK(!valid_ws_url(""));
	BOOST_CHECK(!valid_ws_url("wss://"));
	BOOST_CHECK(!valid_ws_url("ws://"));
	BOOST_CHECK(!valid_ws_url("http://example.com"));
	BOOST_CHECK(!valid_ws_url("javascript:alert(1)"));
	BOOST_CHECK(!valid_ws_url("wss://exa mple.com"));
	BOOST_CHECK(!valid_ws_url("wss://example.com/\n"));
	BOOST_CHECK(!valid_ws_url(std::string{"wss://example.com/"} + std::string(600, 'a')));
}

BOOST_AUTO_TEST_CASE(web_server_address_is_stable_and_private)
{
	const auto a = web_server_address("wss://one.example/game", 42424);
	const auto b = web_server_address("wss://two.example/game", 42424);
	BOOST_CHECK(a == web_server_address("wss://one.example/game", 42424));
	BOOST_CHECK(a != b);
	BOOST_CHECK(a.family == address_family::ipv4);
	/* 100.64.0.0/10, so never a real LAN host; and never the .0 address. */
	BOOST_CHECK_EQUAL(a.ip[0], 100);
	BOOST_CHECK_EQUAL(a.ip[1] & 0xc0, 64);
	BOOST_CHECK_NE(a.ip[3], 0);
}

BOOST_AUTO_TEST_CASE(web_connect_request_queue)
{
	BOOST_CHECK(!take_web_connect_request());
	queue_web_connect_request({"wss://a/", "one", ""});
	queue_web_connect_request({"wss://b/", "two", ""});
	/* A newer request replaces an unconsumed one. */
	const auto r = take_web_connect_request();
	BOOST_REQUIRE(r);
	BOOST_CHECK_EQUAL(r->url, "wss://b/");
	BOOST_CHECK_EQUAL(r->callsign, "two");
	BOOST_CHECK(!take_web_connect_request());
}

BOOST_AUTO_TEST_CASE(web_transport_unavailable_on_native_builds)
{
#ifndef __EMSCRIPTEN__
	BOOST_CHECK(!make_web_transport("wss://example.invalid/"));
#endif
}

#ifdef _WIN32
namespace {
struct winsock_session
{
	winsock_session()
	{
		WSADATA data;
		WSAStartup(MAKEWORD(2, 2), &data);
	}
	~winsock_session()
	{
		WSACleanup();
	}
};
const winsock_session winsock;
}
#endif

namespace {

peer_address loopback(const uint16_t port)
{
	const auto a = v4(127, 0, 0, 1, port);
#if DXX_USE_IPv6
	return map_to_ipv6(a);
#else
	return a;
#endif
}

template <typename F>
bool wait_for(F &&f)
{
	for (unsigned i = 0; i != 200; ++i)
	{
		if (f())
			return true;
		std::this_thread::sleep_for(std::chrono::milliseconds(10));
	}
	return false;
}

}

BOOST_AUTO_TEST_CASE(udp_bind_address_validation)
{
	BOOST_CHECK(valid_udp_bind_address(""));
	BOOST_CHECK(valid_udp_bind_address("127.0.0.1"));
	BOOST_CHECK(valid_udp_bind_address("0.0.0.0"));
#if DXX_USE_IPv6
	BOOST_CHECK(valid_udp_bind_address("::1"));
#endif
	BOOST_CHECK(!valid_udp_bind_address("localhost"));
	BOOST_CHECK(!valid_udp_bind_address("300.1.1.1"));
	BOOST_CHECK(!valid_udp_bind_address("127.0.0.1:80"));
	BOOST_CHECK(!make_udp_transport({.broadcast = false, .bind_address = "not-an-ip"})->open(47312));
}

BOOST_AUTO_TEST_CASE(udp_transport_loopback_datagrams)
{
	constexpr uint16_t port_a = 47310, port_b = 47311;
	/* Bind loopback only: a wildcard bind makes Windows Firewall prompt. */
	const auto a = make_udp_transport({.broadcast = false, .dual_stack = true, .bind_address = "127.0.0.1"});
	const auto b = make_udp_transport({.broadcast = false, .dual_stack = true, .bind_address = "127.0.0.1"});
	BOOST_REQUIRE(a->open(port_a));
	BOOST_REQUIRE(b->open(port_b));
	BOOST_CHECK_NE(a->poll_fd(), no_poll_fd);

	const auto to_b = a->register_peer(loopback(port_b));
	BOOST_REQUIRE_NE(to_b, invalid_peer);
	const auto first = bytes({1, 2, 3});
	const auto second = bytes({4, 5, 6, 7});
	BOOST_CHECK_EQUAL(a->send_packet(to_b, first), 3);
	BOOST_CHECK_EQUAL(a->send_packet(to_b, second), 4);

	std::array<uint8_t, 64> buf;
	peer_id from{invalid_peer};
	std::ptrdiff_t n = -1;
	BOOST_REQUIRE(wait_for([&] { return (n = b->recv_packet(from, buf)) >= 0; }));
	/* Datagram boundaries are preserved. */
	BOOST_CHECK_EQUAL(n, 3);
	BOOST_CHECK(std::equal(first.begin(), first.end(), buf.begin()));
	BOOST_REQUIRE(wait_for([&] { return (n = b->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 4);
	/* Nothing more is pending, and the read does not block. */
	BOOST_CHECK_LT(b->recv_packet(from, buf), 0);

	/* The receiver learns the sender's port, and can reply to it. */
	const auto sender = b->address_of(from);
	BOOST_REQUIRE(sender);
	BOOST_CHECK_EQUAL(sender->port, port_a);
	BOOST_CHECK_EQUAL(b->send_packet(from, bytes({9})), 1);
	BOOST_REQUIRE(wait_for([&] { return (n = a->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 1);
	BOOST_CHECK_EQUAL(buf[0], 9);

	a->close();
	BOOST_CHECK(!a->is_open());
	BOOST_CHECK_LT(a->send_packet(to_b, first), 0);
	BOOST_CHECK_LT(a->recv_packet(from, buf), 0);
	BOOST_CHECK_EQUAL(a->poll_fd(), no_poll_fd);
}

namespace {

#ifdef _WIN32
using test_socket = SOCKET;
constexpr test_socket bad_socket = INVALID_SOCKET;
void close_test_socket(const test_socket s) { closesocket(s); }
#else
using test_socket = int;
constexpr test_socket bad_socket = -1;
void close_test_socket(const test_socket s) { ::close(s); }
#endif

test_socket connect_loopback(const uint16_t port)
{
	const auto s = socket(AF_INET, SOCK_STREAM, 0);
	sockaddr_in a{};
	a.sin_family = AF_INET;
	a.sin_port = htons(port);
	a.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
	if (connect(s, reinterpret_cast<const sockaddr *>(&a), sizeof(a)) != 0)
	{
		close_test_socket(s);
		return bad_socket;
	}
	return s;
}

void send_all(const test_socket s, const std::span<const uint8_t> d)
{
	BOOST_REQUIRE_EQUAL(send(s, reinterpret_cast<const char *>(d.data()), static_cast<int>(d.size()), 0), static_cast<int>(d.size()));
}

}

BOOST_AUTO_TEST_CASE(gateway_ipc_transport_attributes_clients)
{
	constexpr uint16_t port = 47312;
	const auto t = make_gateway_ipc_transport({.unix_path = {}, .tcp_port = port});
	BOOST_REQUIRE(t->open(0));
	BOOST_CHECK(t->is_open());
	std::array<uint8_t, 2048> buf;
	peer_id from{invalid_peer};
	/* No gateway yet: nothing to receive, and sends fail cleanly. */
	BOOST_CHECK_LT(t->recv_packet(from, buf), 0);

	const auto gateway = connect_loopback(port);
	BOOST_REQUIRE_NE(gateway, bad_socket);
	const auto alice = v4(203, 0, 113, 10, 50001);
	const auto bob = v4(198, 51, 100, 20, 50002);
	const auto hello = bytes({0x10, 0x20});
	const auto world = bytes({0x30});

	/* Two web clients; the second frame is split across two writes. */
	std::vector<uint8_t> wire;
	for (const auto &f : {encode(ipc_frame_type::open, 1, alice, {}), encode(ipc_frame_type::open, 2, bob, {}),
		encode(ipc_frame_type::data, 1, alice, hello)})
		wire.insert(wire.end(), f.begin(), f.end());
	const auto bob_data = encode(ipc_frame_type::data, 2, bob, world);
	send_all(gateway, wire);
	send_all(gateway, std::span{bob_data}.first(5));

	std::ptrdiff_t n = -1;
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 2);
	BOOST_CHECK(std::equal(hello.begin(), hello.end(), buf.begin()));
	const auto alice_peer = from;
	/* Real client address, as the banlist and rate limiter need. */
	BOOST_REQUIRE(t->address_of(alice_peer));
	BOOST_CHECK(*t->address_of(alice_peer) == alice);
	BOOST_CHECK_EQUAL(t->find_peer(alice), alice_peer);
	BOOST_CHECK_EQUAL(t->find_peer(map_to_ipv6(alice)), alice_peer);

	BOOST_CHECK_LT(t->recv_packet(from, buf), 0);	// bob's frame is still partial
	send_all(gateway, std::span{bob_data}.subspan(5));
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 1);
	BOOST_CHECK_NE(from, alice_peer);
	BOOST_CHECK(*t->address_of(from) == bob);
	const auto bob_peer = from;

	/* A reply is framed with the session id of its destination. */
	BOOST_CHECK_EQUAL(t->send_packet(alice_peer, bytes({0xee, 0xff})), 2);
	std::vector<uint8_t> reply;
	ipc_deframer d;
	std::optional<ipc_frame> frame;
	BOOST_REQUIRE(wait_for([&] {
		std::array<uint8_t, 256> in;
		const auto got = recv(gateway, reinterpret_cast<char *>(in.data()), static_cast<int>(in.size()), 0);
		if (got > 0)
			d.feed(std::span{in}.first(static_cast<std::size_t>(got)));
		return (frame = d.next()).has_value();
	}));
	BOOST_CHECK(frame->type == ipc_frame_type::data);
	BOOST_CHECK_EQUAL(frame->session_id, 1u);
	BOOST_CHECK(frame->client == alice);
	BOOST_CHECK(std::ranges::equal(frame->payload, bytes({0xee, 0xff})));

	/* A session that closes disappears; a second session may not claim its
	 * address while it is open, so a client cannot be impersonated.
	 */
	const auto spoof = encode(ipc_frame_type::data, 3, alice, hello);
	send_all(gateway, spoof);
	for (unsigned i = 0; i != 20; ++i)
	{
		BOOST_CHECK_LT(t->recv_packet(from, buf), 0);
		std::this_thread::sleep_for(std::chrono::milliseconds(5));
	}
	const auto close_alice = encode(ipc_frame_type::close, 1, alice, {});
	send_all(gateway, close_alice);
	BOOST_CHECK(wait_for([&] {
		t->recv_packet(from, buf);
		return t->find_peer(alice) == invalid_peer;
	}));
	const auto closed_alice = t->take_disconnected_peer();
	BOOST_REQUIRE(closed_alice);
	BOOST_CHECK(*closed_alice == alice_peer);

	/* A close queued immediately before a replacement session must retain the
	 * old peer identity even when the peer registry reuses its table slot. */
	const auto old_session_frames = encode(ipc_frame_type::open, 4, alice, {});
	send_all(gateway, old_session_frames);
	BOOST_REQUIRE(wait_for([&] {
		t->recv_packet(from, buf);
		return t->find_peer(alice) != invalid_peer;
	}));
	const auto old_peer = t->find_peer(alice);
	const auto close_and_replace = [&] {
		std::vector<uint8_t> frames;
		for (const auto &f : {encode(ipc_frame_type::close, 4, alice, {}),
			encode(ipc_frame_type::open, 5, alice, {}), encode(ipc_frame_type::data, 5, alice, hello)})
			frames.insert(frames.end(), f.begin(), f.end());
		send_all(gateway, frames);
	};
	close_and_replace();
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	const auto replacement_peer = from;
	BOOST_CHECK_NE(replacement_peer, old_peer);
	const auto replacement_close = t->take_disconnected_peer();
	BOOST_REQUIRE(replacement_close);
	BOOST_CHECK(*replacement_close == old_peer);
	BOOST_CHECK_EQUAL(t->send_packet(replacement_peer, hello), 2);

	/* A corrupt stream drops the gateway and all its sessions. */
	const std::array<uint8_t, 8> garbage{{0xff, 0xff, 1, 2, 3, 4, 5, 6}};
	send_all(gateway, garbage);
	BOOST_CHECK(wait_for([&] {
		t->recv_packet(from, buf);
		return t->find_peer(bob) == invalid_peer;
	}));
	const auto closed_replacement = t->take_disconnected_peer();
	const auto closed_bob = t->take_disconnected_peer();
	BOOST_REQUIRE(closed_replacement);
	BOOST_REQUIRE(closed_bob);
	BOOST_CHECK(*closed_replacement == replacement_peer);
	BOOST_CHECK(*closed_bob == bob_peer);
	BOOST_CHECK_LT(t->send_packet(alice_peer, hello), 0);
	close_test_socket(gateway);

	/* The listener survives, so the gateway can reconnect. */
	const auto again = connect_loopback(port);
	BOOST_REQUIRE_NE(again, bad_socket);
	send_all(again, encode(ipc_frame_type::data, 9, alice, hello));
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 2);
	close_test_socket(again);
	t->close();
	BOOST_CHECK(!t->is_open());
}

BOOST_AUTO_TEST_CASE(gateway_ipc_transport_keeps_healthy_connection)
{
	constexpr uint16_t port = 47313;
	const auto t = make_gateway_ipc_transport({.unix_path = {}, .tcp_port = port});
	BOOST_REQUIRE(t->open(0));
	std::array<uint8_t, 2048> buf;
	peer_id from{invalid_peer};
	const auto alice = v4(203, 0, 113, 10, 50001);
	const auto hello = bytes({0x10, 0x20});

	const auto gateway = connect_loopback(port);
	BOOST_REQUIRE_NE(gateway, bad_socket);
	send_all(gateway, encode(ipc_frame_type::data, 1, alice, hello));
	std::ptrdiff_t n = -1;
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	const auto alice_peer = from;

	/* An intruder cannot evict the healthy gateway or speak for it. */
	const auto intruder = connect_loopback(port);
	BOOST_REQUIRE_NE(intruder, bad_socket);
	send_all(intruder, encode(ipc_frame_type::data, 2, v4(192, 0, 2, 66, 1), hello));
	for (unsigned i = 0; i != 20; ++i)
	{
		BOOST_CHECK_LT(t->recv_packet(from, buf), 0);
		std::this_thread::sleep_for(std::chrono::milliseconds(5));
	}
	BOOST_CHECK(t->find_peer(v4(192, 0, 2, 66, 1)) == invalid_peer);
	BOOST_CHECK_EQUAL(t->find_peer(alice), alice_peer);
	BOOST_CHECK_EQUAL(t->send_packet(alice_peer, hello), 2);
	close_test_socket(intruder);

	/* The gateway goes away.  Sending to it must fail cleanly, not raise
	 * SIGPIPE, and a restarted gateway then replaces the dead connection.
	 */
	close_test_socket(gateway);
	for (unsigned i = 0; i != 50; ++i)
	{
		t->send_packet(alice_peer, hello);
		if (t->find_peer(alice) == invalid_peer)
			break;
		t->recv_packet(from, buf);
		std::this_thread::sleep_for(std::chrono::milliseconds(5));
	}
	const auto restarted = connect_loopback(port);
	BOOST_REQUIRE_NE(restarted, bad_socket);
	send_all(restarted, encode(ipc_frame_type::data, 5, alice, hello));
	BOOST_REQUIRE(wait_for([&] { return (n = t->recv_packet(from, buf)) >= 0; }));
	BOOST_CHECK_EQUAL(n, 2);
	BOOST_CHECK(*t->address_of(from) == alice);
	close_test_socket(restarted);
	t->close();
}
