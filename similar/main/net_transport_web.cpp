/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/*
 * EmscriptenWebTransport: the browser datagram backend of net_transport.
 *
 * The browser has no UDP.  The JS bridge in contrib/emscripten/net_transport.js
 * opens a binary WebSocket (wss://) to the gateway; each WebSocket message is
 * one v17 datagram.  Incoming messages are copied by the bridge's callback
 * into a lock-free ring (datagram_ring), which net_udp_listen drains through
 * recv_packet.  The bridge selects its channel by name, so WebRTC DataChannels
 * (unordered, maxRetransmits: 0) can be added with a wss:// fallback without
 * changing this file.
 *
 * There is exactly one peer: the server named by the URL.  It is registered
 * under a synthetic address (web_server_address) because the game identifies
 * peers by address.
 *
 * This file also holds the dxx_web_connect_server entry point and the queue
 * that hands its request from the browser's event to the game's main menu.
 */

#include "dxxsconf.h"

#include <mutex>
#include <string>
#include <string_view>
#include <utility>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

#include "net_transport.h"

namespace dcx::net_transport {

namespace {

std::mutex web_request_mutex;
std::optional<web_connect_request> pending_web_request;

}

void queue_web_connect_request(web_connect_request r)
{
	const std::lock_guard lock{web_request_mutex};
	pending_web_request = std::move(r);
}

std::optional<web_connect_request> take_web_connect_request()
{
	const std::lock_guard lock{web_request_mutex};
	return std::exchange(pending_web_request, std::nullopt);
}

}

extern "C" {

/*
 * Ask the game to join the match served at ws_url (ws:// or wss://), playing
 * as callsign.  The Web Server Browser calls this when the user clicks Join.
 * Returns 1 if the request was accepted, or 0 if the URL is invalid.
 */
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
int dxx_web_connect_server(const char *const ws_url, const char *const callsign, const char *const server_name, const int spectate)
{
	using namespace dcx::net_transport;
	if (!ws_url || !valid_ws_url(ws_url))
		return 0;
	queue_web_connect_request({
		ws_url,
		callsign ? std::string{std::string_view{callsign}.substr(0, 64)} : std::string{},
		server_name ? std::string{std::string_view{server_name}.substr(0, 48)} : std::string{},
		spectate != 0,
	});
	return 1;
}

}

#ifdef __EMSCRIPTEN__

extern "C" {
int dxx_js_ws_open(const char *url, void (*on_message)(const uint8_t *, int), void (*on_state)(int));
int dxx_js_ws_send(const uint8_t *data, int length);
void dxx_js_ws_close();
}

namespace dcx::net_transport {

namespace {

/* Values passed to the on_state callback by the bridge. */
enum bridge_state : int
{
	bridge_connecting = 1,
	bridge_open = 2,
	bridge_closed = 3,
	bridge_failed = 4,
};

class web_transport;
/* The bridge calls back through plain function pointers, so the active
 * transport is reached through a global.
 */
web_transport *active_web_transport;

class web_transport final : public datagram_transport
{
public:
	explicit web_transport(std::string url) :
		m_url(std::move(url)), m_server(web_server_address(m_url, 42424)), m_peers(1, false, true)
	{
	}
	~web_transport() override
	{
		close();
	}
	bool open(const uint16_t) override
	{
		close();
		if (!valid_ws_url(m_url))
			return false;
		m_ring.clear();
		m_link.store(bridge_connecting);
		active_web_transport = this;
		m_server_index = m_peers.add(m_server);
		if (!dxx_js_ws_open(m_url.c_str(), &on_message, &on_state))
		{
			active_web_transport = nullptr;
			m_link.store(bridge_failed);
			return false;
		}
		m_active = true;
		return true;
	}
	void close() override
	{
		if (!m_active)
			return;
		m_active = false;
		dxx_js_ws_close();
		if (active_web_transport == this)
			active_web_transport = nullptr;
		m_ring.clear();
		m_peers.clear();
		m_link.store(bridge_closed);
	}
	bool is_open() const override
	{
		return m_active;
	}
	link_state state() const override
	{
		if (!m_active)
			return link_state::closed;
		switch (m_link.load())
		{
			case bridge_open:
				return link_state::up;
			case bridge_connecting:
				return link_state::connecting;
			default:
				return link_state::closed;
		}
	}
	std::ptrdiff_t send_packet(const peer_id peer, const std::span<const uint8_t> data) override
	{
		if (!m_active || peer_index(peer) != m_server_index || data.size() > datagram_ring::max_datagram)
			return -1;
		const auto s = m_link.load();
		if (s != bridge_open && s != bridge_connecting)
			return -1;
		return dxx_js_ws_send(data.data(), static_cast<int>(data.size())) ? static_cast<std::ptrdiff_t>(data.size()) : -1;
	}
	std::ptrdiff_t recv_packet(peer_id &out_peer, const std::span<uint8_t> out_buf) override
	{
		if (!m_active)
			return -1;
		const auto n = m_ring.pop(out_buf);
		if (n >= 0)
			out_peer = compose(m_server_index);
		return n;
	}
	int poll_fd() const override
	{
		return no_poll_fd;
	}
	peer_id register_peer(const peer_address &address) override
	{
		return find_peer(address);
	}
	std::optional<peer_address> address_of(const peer_id peer) const override
	{
		if (const auto e = m_peers.get(peer_index(peer)))
			return e->address;
		return std::nullopt;
	}
	peer_id find_peer(const peer_address &address) const override
	{
		return compose(m_peers.find(address));
	}
	static void on_message(const uint8_t *const data, const int length)
	{
		if (active_web_transport && length > 0)
			(void)active_web_transport->m_ring.push(std::span{data, static_cast<std::size_t>(length)});
	}
	static void on_state(const int s)
	{
		if (active_web_transport)
			active_web_transport->m_link.store(s);
	}
private:
	std::string m_url;
	peer_address m_server;
	peer_registry m_peers;
	datagram_ring m_ring;
	std::atomic<int> m_link{bridge_closed};
	uint32_t m_server_index{};
	bool m_active{};
};

}

std::unique_ptr<datagram_transport> make_web_transport(std::string ws_url)
{
	return std::make_unique<web_transport>(std::move(ws_url));
}

}

#else

namespace dcx::net_transport {

std::unique_ptr<datagram_transport> make_web_transport(std::string)
{
	return nullptr;
}

}

#endif
