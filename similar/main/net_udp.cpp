/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */
/*
 * 
 * Routines for managing UDP-protocol network play.
 * 
 */

#include "dxxsconf.h"
#include <algorithm>
#include <chrono>
#include <random>
#include <ranges>
#include <vector>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "pstypes.h"
#include "digi.h"
#include "window.h"
#include "strutil.h"
#include "args.h"
#include "timer.h"
#include "newmenu.h"
#include "key.h"
#include "object.h"
#include "dxxerror.h"
#include "laser.h"
#include "player.h"
#include "gameseq.h"
#include "net_udp.h"
#include "net_udp_game_info.h"
#include "dedicated.h"
#include "dedicated_start_hold.h"
#include "dedicated_match_over.h"
#include "net_start_assign.h"
#include "net_tracker_holepunch.h"
#include "net_udp_packet.h"
#include "net_udp_rate_limit.h"
#include "net_player_rejoin.h"
#include "net_udp_rejoin.h"
#include "net_udp_v17.h"
#include "net_transport.h"
#include "sha256.h"
#include "mapvote.h"
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif
#if DXX_DEDICATED
#include "admin_rpc.h"
#endif
#include "multi_authorize.h"
#include "net_anticheat.h"
#include "game.h"
#include "gauges.h"
#include "multi.h"
#include "net_smooth.h"
#include "palette.h"
#include "powerup.h"
#include "menu.h"
#include "gameseg.h"
#include "sounds.h"
#include "text.h"
#include "newdemo.h"
#include "replay.h"
#include "multibot.h"
#include "state.h"
#include "wall.h"
#include "bm.h"
#include "effects.h"
#include "physics.h"
#include "hudmsg.h"
#include "switch.h"
#include "textures.h"
#include "event.h"
#include "playsave.h"
#include "gamefont.h"
#include "vers_id.h"
#include "u_mem.h"
#include "weapon.h"
#include "cntrlcen.h"
#include "endlevel.h"

#include "compiler-cf_assert.h"
#include "compiler-range_for.h"
#include "d_enumerate.h"
#include "d_levelstate.h"
#include "d_range.h"
#include "d_zip.h"
#include "partial_range.h"
#include <array>
#include <limits>
#include <string_view>
#include <thread>
#include <utility>

#if !defined(WIN32)
#include <arpa/inet.h>
#include <netdb.h>
#include <sys/socket.h>
#endif

#if DXX_DEDICATED && !defined(_WIN32)
#include <poll.h>
#endif

#if DXX_BUILD_DESCENT == 1
#define UDP_REQ_ID "D1XR" // ID string for a request packet
#elif DXX_BUILD_DESCENT == 2
#define UDP_REQ_ID "D2XR" // ID string for a request packet
#endif

#ifdef __EMSCRIPTEN__
/* Tells the browser shell's vote overlay that the vote is over. */
extern "C" void dxx_web_close_vote_overlay();
#endif

namespace dcx {

namespace {

constexpr fix64 UDP_JOIN_SEND_INTERVAL = F1_0 / (DXX_DEDICATED ? 200 : 50);

enum class Network_player_added : bool
{
	_0,
	_1,
};

Network_player_added network_player_added;

static std::pair<const char *, const char *> GetRankStringWithSpace(const netplayer_info::player_rank r)
{
	return PlayerCfg.NoRankings ? std::pair{"", ""} : std::pair{RankStrings[r], " "};
}

}

}

namespace {

void net_udp_send_netgame_update();

// player position packet structure
struct UDP_frame_info : prohibit_void_ptr<>
{
	ubyte				type;
	ubyte				Player_num;
	player_connection_status connected;
	quaternionpos			qpp;
	uint16_t sequence;
	uint32_t sender_ms;
};

enum class join_netgame_status_code : uint8_t
{
	game_in_disallowed_state,
	game_has_capacity,
	game_is_full,
	game_refuses_players,
};

struct net_udp_select_teams_menu_items
{
	static constexpr std::integral_constant<std::size_t, 0> idx_label_blue_team{};
	unsigned team_vector;
	/* 1 if a dedicated host holds slot 0, which has no team */
	const unsigned slot_offset;
	unsigned idx_label_red_team;
	unsigned idx_item_accept;
	const color_palette_index blue_team_color;
	const color_palette_index red_team_color;
	per_team_array<callsign_t> team_names;
	/* Labels plus slots for every player */
	std::array<newmenu_item, std::size(Netgame.players) + 4> m;
	net_udp_select_teams_menu_items(unsigned num_players);
	unsigned setup_team_sensitive_entries(unsigned num_players);
};

struct net_udp_select_teams_menu : net_udp_select_teams_menu_items, newmenu
{
	net_udp_select_teams_menu(const unsigned num_players, grs_canvas &src) :
		net_udp_select_teams_menu_items(num_players),
		newmenu(menu_title{nullptr}, menu_subtitle{TXT_TEAM_SELECTION}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore, adjusted_citem::create(partial_range(m, idx_item_accept + 1), 0), src)
	{
	}
	virtual window_event_result event_handler(const d_event &event) override;
};

net_udp_select_teams_menu_items::net_udp_select_teams_menu_items(const unsigned num_players) :
	slot_offset(multi_team_slot_offset(multi_has_dedicated_host(Netgame))),
	blue_team_color(BM_XRGB(player_rgb[player_ship_color::blue].r, player_rgb[player_ship_color::blue].g, player_rgb[player_ship_color::blue].b)),
	red_team_color(BM_XRGB(player_rgb[player_ship_color::red].r, player_rgb[player_ship_color::red].g, player_rgb[player_ship_color::red].b))
{
	const auto set_team_name = [](callsign_t &team_name, const auto &&s) {
		if constexpr (std::is_array<typename std::remove_cvref<decltype(s)>::type>::value)
			/* When the input is an array (due to
			 * -D'DXX_USE_BUILTIN_ENGLISH_TEXT_STRINGS'), construct a std::span
			 *  implicitly with the correct length.
			 */
			team_name.copy(s);
		else
			/* Otherwise, construct one explicitly with the dynamically
			 * detected length. */
			team_name.copy(std::span(s, strlen(s)));
	};
	set_team_name(team_names[team_number::blue], TXT_BLUE);
	set_team_name(team_names[team_number::red], TXT_RED);
	/* Round blue team up.  Round red team down. */
	const unsigned num_playable_players = num_players - slot_offset;
	const unsigned num_blue_players = (num_playable_players + 1) >> 1;
	// Put first half of players on team A
	team_vector = ((1 << num_playable_players) - 1) & ~((1 << num_blue_players) - 1);
	/* Blue team label is always in the same position.  Red team label
	 * varies based on how many players are on the blue team, so the red
	 * team label is set by setup_team_sensitive_entries.
	 */
	nm_set_item_input(m[idx_label_blue_team], team_names[team_number::blue].a);
	const unsigned idx_label_blank0 = setup_team_sensitive_entries(num_players);
	idx_item_accept = idx_label_blank0 + 1;
	nm_set_item_text(m[idx_label_blank0], "");
	nm_set_item_menu(m[idx_item_accept], TXT_ACCEPT);
}

unsigned net_udp_select_teams_menu_items::setup_team_sensitive_entries(const unsigned num_players)
{
	const unsigned blue_team_first_player = idx_label_blue_team + 1;
	const auto tv{team_vector};
	auto mi = std::next(m.begin(), blue_team_first_player);
	unsigned ir = blue_team_first_player;
	for (auto &&[i, ngp] : enumerate(partial_range(Netgame.players, num_players)))
	{
		/* The dedicated host has no team, so it is not listed. */
		if (i < slot_offset || (tv & (1 << (i - slot_offset))))
			continue;
		nm_set_item_menu(*mi, ngp.callsign);
		mi->value = i;
		++ mi;
		++ ir;
	}
	idx_label_red_team = ir;
	nm_set_item_input(*mi, team_names[team_number::red].a);
	++ mi;
	++ ir;
	for (auto &&[i, ngp] : enumerate(partial_range(Netgame.players, num_players)))
	{
		if (i < slot_offset || !(tv & (1 << (i - slot_offset))))
			continue;
		nm_set_item_menu(*mi, ngp.callsign);
		mi->value = i;
		++ mi;
		++ ir;
	}
	return ir;
}

window_event_result net_udp_select_teams_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::newmenu_selected:
			{
				const auto citem = static_cast<const d_select_event &>(event).citem;
				if (std::cmp_equal(citem, +idx_item_accept))
				{
					Netgame.team_vector = team_vector;
					Netgame.team_name = team_names;
					return window_event_result::close;
				}
				else if (std::cmp_equal(citem, +idx_label_blue_team) || std::cmp_equal(citem, +idx_label_red_team))
					/* No handling required, but use this return code to
					 * reuse the `handled` exit path.
					 */
					return window_event_result::handled;
				const auto player_team_mask = 1 << (m[citem].value - slot_offset);
				enum class prior_team_color : unsigned
				{
					blue,
				} prior_team = static_cast<prior_team_color>(team_vector & player_team_mask);
				team_vector ^= player_team_mask;
				/* Rebuild the menu entries to reflect that a player has
				 * changed teams.
				 */
				setup_team_sensitive_entries(N_players);
				/* idx_label_red_team is changed by the call to
				 * setup_team_sensitive_entries, so this test is not
				 * redundant relative to the label handling above.
				 */
				if (!std::cmp_equal(citem, +idx_label_red_team))
					/* If the selection after the change is not pointing
					 * at the label for "Red", then no special handling
					 * is needed.  The selection will now point at a
					 * player who was a teammate of the player who was
					 * moved by this handler.
					 */
					return window_event_result::handled;
				/* If the selection is now on the label "Red" ... */
				if (std::cmp_less(citem, +idx_item_accept - 1) && (std::cmp_equal(citem, +idx_label_blue_team + 1) || prior_team != prior_team_color::blue))
					/* If the red team is not empty, and either the blue
					 * team is now empty or the previous team was not
					 * blue, increment the position to point to
					 * red-player-1.
					 *
					 * Otherwise (red is empty) or (blue is not empty
					 * and previous team was blue), decrement the
					 * position, so that the selection points to the
					 * now-last blue player.
					 *
					 * This logic allows the host to quickly transfer
					 * multiple adjacent players to the other team.
					 */
					++ this->citem;
				else
					-- this->citem;
			}
			return window_event_result::handled;
		case event_type::newmenu_draw:
			{
				const auto draw_team_color_box = [&canv = this->w_canv](const newmenu_item &mi, const color_palette_index cpi) {
					const unsigned height = mi.h - 8;
					/* Yes, height is used in an X term.  The box should
					 * be square.
					 */
					gr_urect(canv, mi.x - 12 - height, mi.y, mi.x - 12, mi.y + height, cpi);
				};
				draw_team_color_box(m[idx_label_blue_team], blue_team_color);
				draw_team_color_box(m[idx_label_red_team], red_team_color);
#ifndef NDEBUG
				/* Non-developers probably do not care about the player
				 * index, so hide this from them.
				 */
				const auto draw_player_number = [&canv = this->w_canv, &game_font = *GAME_FONT, team_vector = this->team_vector, slot_offset = this->slot_offset, blue_team_color = this->blue_team_color, red_team_color = this->red_team_color](const newmenu_item &mi) {
					const unsigned height = mi.h - 8;
					gr_set_fontcolor(canv, (1 << (mi.value - slot_offset)) & team_vector ? red_team_color : blue_team_color, TRANSPARENCY_COLOR);
					gr_uprintf(canv, game_font, mi.x - 12 - height, mi.y, "%d", 1 + mi.value);
				};
				for (auto &mi : partial_range(m, idx_label_blue_team + 1, idx_label_red_team))
					draw_player_number(mi);
				for (auto &mi : partial_range(m, idx_label_red_team + 1, idx_item_accept - 1))
					draw_player_number(mi);
#endif
			}
			break;
		default:
			break;
	}
	return newmenu::event_handler(event);
}

struct UDP_sequence_packet
{
	const upid type;
	const netplayer_info::player_rank rank;
	const callsign_t callsign;
protected:
	UDP_sequence_packet(const upid type, const netplayer_info::player_rank rank, const callsign_t &callsign) :
		type(type), rank(rank), callsign(callsign)
	{
	}
};

struct UDP_sequence_request_packet : UDP_sequence_packet
{
	const int8_t Current_level_num;
	UDP_sequence_request_packet(const netplayer_info::player_rank rank, const callsign_t &callsign, const int8_t Current_level_num) :
		UDP_sequence_packet(upid::request, rank, callsign), Current_level_num(Current_level_num)
	{
	}
	static UDP_sequence_request_packet build_from_untrusted(upid_rspan<upid::request> untrusted);
};

struct UDP_sequence_addplayer_packet : UDP_sequence_packet
{
	const uint8_t player_num;
	UDP_sequence_addplayer_packet(const netplayer_info::player_rank rank, const callsign_t &callsign, const uint8_t player_num) :
		UDP_sequence_packet(upid::addplayer, rank, callsign), player_num(player_num)
	{
	}
	static UDP_sequence_addplayer_packet build_from_untrusted(upid_rspan<upid::addplayer>);
};

struct UDP_sequence_syncplayer_packet
{
	uint8_t player_num;
	netplayer_info::player_rank rank;
	callsign_t callsign;
	struct _sockaddr udp_addr{};
	net_transport::peer_id peer{net_transport::invalid_peer};
	UDP_sequence_syncplayer_packet() = default;
	UDP_sequence_syncplayer_packet(const int8_t player_num, const netplayer_info::player_rank rank, const callsign_t &callsign, const struct _sockaddr &peer_addr, const net_transport::peer_id peer) :
		player_num(player_num), rank(rank), callsign(callsign), udp_addr(peer_addr), peer(peer)
	{
	}
};

// Prototypes
static void net_udp_init();
static void net_udp_close();
static void net_udp_listen();
}
namespace dsx {
static bool dedicated_match_had_player;
static bool dedicated_round_had_player;
namespace multi {
namespace udp {
const dispatch_table dispatch{};
}
}
namespace {
static int net_udp_do_join_game();
static void net_udp_update_netgame();
static void net_udp_send_objects(Network_player_added network_player_added);
static void net_udp_send_rejoin_sync(Network_player_added network_player_added, unsigned player_num);
static void net_udp_remove_spectator(unsigned slot);
static void net_udp_do_refuse_stuff(const UDP_sequence_request_packet &their, const struct _sockaddr &peer_addr);
static void net_udp_read_sync_packet(std::span<const uint8_t> data, const _sockaddr &sender_addr);
static void net_udp_send_extras();
#if DXX_USE_TRACKER
static int udp_tracker_register();
static int udp_tracker_reqgames();
#endif

template <upid id>
constexpr std::array<uint8_t, upid_length<upid::game_info_req>> udp_request_game_info_template{{
	static_cast<uint8_t>(id),
	UDP_REQ_ID[0],
	UDP_REQ_ID[1],
	UDP_REQ_ID[2],
	UDP_REQ_ID[3],
#define DXX_CONST_INIT_LE16(V)	\
	static_cast<uint8_t>(V),	\
	static_cast<uint8_t>(V >> 8)
	DXX_CONST_INIT_LE16(DXX_VERSION_MAJORi),
	DXX_CONST_INIT_LE16(DXX_VERSION_MINORi),
	DXX_CONST_INIT_LE16(DXX_VERSION_MICROi),
	DXX_CONST_INIT_LE16(MULTI_PROTO_VERSION),
}};

}
}
namespace {
static void net_udp_ping_frame(fix64 time);
static void net_udp_process_ping(upid_rspan<upid::ping>, const _sockaddr &sender_addr);
static void net_udp_process_pong(upid_rspan<upid::pong>, const _sockaddr &sender_addr);
static void net_udp_read_endlevel_packet(std::span<const uint8_t> data, const _sockaddr &sender_addr);
static void net_udp_send_mdata(int needack, fix64 time);
static void net_udp_process_mdata(const d_level_shared_robot_info_state &LevelSharedRobotInfoState, std::span<const uint8_t> data, const _sockaddr &sender_addr, bool needack);
static void net_udp_send_pdata();
static void net_udp_process_pdata(upid_rspan<upid::pdata> data, const _sockaddr &sender_addr);
static void net_udp_process_pdata_now(upid_rspan<upid::pdata> data, const _sockaddr &sender_addr);
static void net_udp_release_delayed_pdata();
static void net_udp_clear_delayed_pdata();
static void net_udp_read_pdata_packet(UDP_frame_info *pd);
static void net_udp_timeout_check(fix64 time);
static void net_udp_cancel_resync();
static int net_udp_get_new_player_num ();
static void net_udp_noloss_got_ack(std::span<const uint8_t>, const _sockaddr &sender_addr);
static void net_udp_noloss_init_mdata_queue();
static void net_udp_noloss_clear_mdata_trace(ubyte player_num);
static void net_udp_noloss_process_queue(fix64 time);
static int net_udp_start_game();

// Variables
static int UDP_num_sendto, UDP_len_sendto, UDP_num_recvfrom, UDP_len_recvfrom;
static UDP_mdata_info		UDP_MData;
static unsigned UDP_mdata_queue_highest;
static std::array<UDP_mdata_store, UDP_MDATA_STOR_QUEUE_SIZE> UDP_mdata_queue;
static per_player_array<UDP_mdata_check> UDP_mdata_trace;
static per_player_array<udp_packet::token_bucket> UDP_plp_ingress;
/* Public always-active servers prune greyed-out disconnected slots; private
 * and player-created rooms retain them for the match.  Set by the dedicated
 * server from its configuration.
 */
[[maybe_unused]] static bool UDP_prune_disconnected_players{true};
[[maybe_unused]] static fix64 UDP_reconnect_grace_ticks{F1_0 * 45};
/* New players may enter a live match.  When false, a newcomer is refused while
 * the match is playing; a retained slot may still be reclaimed by its owner.
 */
static bool UDP_allow_join_in_progress{true};
/* The dedicated server's real round state.  Network_status is already
 * network_state::playing while a freshly loaded level waits for anyone to
 * spawn, so the join gate must use this instead on a dedicated build.
 */
static bool UDP_match_live{false};
/* Identities admitted by the host before the round started (staging-lobby
 * members and the room creator).  They may complete their first join after the
 * first player spawned, even when join-in-progress is off.
 */
static std::vector<uint64_t> UDP_join_roster;
static per_player_array<fix64> UDP_disconnected_at;
static UDP_sequence_syncplayer_packet UDP_sync_player; // For rejoin object syncing
static fix64 UDP_sync_deadline;
/* When each slot was handed its first start (see Network_start_claimed). */
static per_player_array<fix64> UDP_start_claim_time;
static bool UDP_client_start_held;

#if DXX_DEDICATED
struct held_start_join
{
	UDP_sequence_syncplayer_packet player{};
	std::size_t roster_index{};
	fix64 last_request{};
	int next_object{-1};
	int object_mode{};
	int object_count{};
	bool snapshot_complete{};
};

static dedicated_start_hold UDP_start_hold;
static std::vector<held_start_join> UDP_held_start_joins;
static bool UDP_start_snapshot;
static fix64 UDP_start_snapshot_next;
/* The single-session match is over and frozen (dedicated_match_over). */
static bool UDP_match_frozen;
static per_player_array<bool> UDP_start_sync_pending;
static fix64 UDP_start_sync_retry;

static void net_udp_remove_held_start_join(const auto &matches)
{
	std::erase_if(UDP_held_start_joins, [&](const held_start_join &join) {
		if (!matches(join))
			return false;
		UDP_start_hold.depart(join.roster_index);
		return true;
	});
}
#endif
/* Most recent v17 mission and vote announcements from the host. */
static std::optional<udp_packet::change_mission_packet> UDP_pending_mission;
static std::optional<udp_packet::vote_state_packet> UDP_vote_state;
#if DXX_BUILD_DESCENT == 2
static unsigned UDP_sync_light_segment;
#endif
static udp_packet::request_rate_limiter<256> UDP_request_limits;

static bool net_udp_allow_request(const _sockaddr &address, const udp_packet::request_kind kind)
{
	const auto ip = udp_packet::request_ip(address);
	return ip && UDP_request_limits.allow(*ip, kind, timer_query());
}
static uint16_t UDP_MyPort;
#if DXX_USE_TRACKER
static _sockaddr TrackerSocket;
enum class TrackerAckState : uint8_t
{
	TACK_NOCONNECTION,   // No connection with tracker (yet);
	TACK_INTERNAL	= 1, // Got ACK on TrackerSocket
	TACK_EXTERNAL	= 2, // Got ACK on our game sopcket
	TACK_SEQCOMPL	= 3, // We had enough time to get all acks. If we missed something now, tell the user
};
static TrackerAckState TrackerAckStatus;
static fix64 TrackerAckTime;
static int udp_tracker_init();
static int udp_tracker_unregister();
static int udp_tracker_process_game(std::span<const uint8_t> data, const _sockaddr &sender_addr);
static void udp_tracker_process_ack(const uint8_t *data, int data_len, const _sockaddr &sender_addr );
static void udp_tracker_verify_ack_timeout();
static void udp_tracker_request_holepunch(tracker_game_id TrackerGameID);
static void udp_tracker_process_holepunch(uint8_t *data, unsigned data_len, const _sockaddr &sender_addr);

static bool udp_tracker_enabled()
{
	// Preserve the saved preference when the command line disables tracking.
	return Netgame.Tracker && !CGameArg.MplTrackerAddr.empty();
}
#endif
}

namespace dcx {

namespace {


constexpr sockaddr_in GBcast = { // global Broadcast address clients and hosts will use for lite_info exchange over LAN
	.sin_family = AF_INET,
	.sin_port = words_bigendian ? UDP_PORT_DEFAULT : SWAPSHORT(UDP_PORT_DEFAULT),
	.sin_addr = {
#ifdef _WIN32
		.S_un = {
			.S_addr = 0xffffffff
		}
#else
		.s_addr = 0xffffffff
#endif
	},
	.sin_zero = {}
};

#if DXX_USE_IPv6
constexpr auto GMcast_v6 = [] {
	sockaddr_in6 addr{};
	addr.sin6_family = AF_INET6;
	addr.sin6_port = GBcast.sin_port;
	addr.sin6_addr.s6_addr[0] = 0xff;
	addr.sin6_addr.s6_addr[1] = 2;
	addr.sin6_addr.s6_addr[15] = 1;
	return addr;
}();
#endif

enum class game_info_request_result : uint8_t
{
	// Valid request
	accept,
	/* Game type header does not match.  The request is for D1 while this
	 * program is D2, or vice versa, or the request is not a Rebirth request at
	 * all.
	 */
	id_mismatch,
	/* Game version mismatch.  The peer is running an older or newer
	 * multiplayer protocol than this program.
	 */
	version_mismatch,
};

struct addrinfo_deleter
{
	static void operator()(addrinfo *p)
	{
		freeaddrinfo(p);
	}
};

class RAIIaddrinfo : std::unique_ptr<addrinfo, addrinfo_deleter>
{
	using base_type = std::unique_ptr<addrinfo, addrinfo_deleter>;
public:
	int getaddrinfo(const char *node, const char *service, const addrinfo *hints)
	{
		addrinfo *p = nullptr;
		int r = ::getaddrinfo(node, service, hints, &p);
		reset(p);
		return r;
	}
	using base_type::get;
	using base_type::operator->;
};

struct sockaddr_ref
{
	sockaddr &sa;
	socklen_t len;
	/* For bug compatibility with earlier versions, the returned socklen_t from
	 * the kernel is ignored, and the data structure is assumed to be filled
	 * with a value of the correct size.
	 */
#if DXX_USE_IPv6
	sockaddr_ref(sockaddr_in6 &sai6) :
		sa(reinterpret_cast<sockaddr &>(sai6)), len(sizeof(sai6))
	{
	}
#else
	sockaddr_ref(sockaddr_in &sai) :
		sa(reinterpret_cast<sockaddr &>(sai)), len(sizeof(sai))
	{
	}
#endif
	sockaddr_ref(_sockaddr &sai_) :
#if DXX_USE_IPv6
		sockaddr_ref(sai_.sin6)
#else
		sockaddr_ref(sai_.sin)
#endif
	{
	}
};

struct csockaddr_ref
{
	const sockaddr &sa;
	const socklen_t len;
	csockaddr_ref(const sockaddr_in &sai) :
		sa(reinterpret_cast<const sockaddr &>(sai)), len(sizeof(sai))
	{
	}
#if DXX_USE_IPv6
	csockaddr_ref(const sockaddr_in6 &sai6) :
		sa(reinterpret_cast<const sockaddr &>(sai6)),
		len(
			/* If the kernel allows specifying sizeof(sockaddr_in6) for a
			 * sockaddr_in6 with sa.family == AF_INET, then always use
			 * sizeof(sockaddr_in6).  This saves a compare+jump in application
			 * code to pass sizeof(sockaddr_in6) and let the kernel sort it
			 * out.
			 */
#if defined(__linux__)
			/* Known to work */
#else
			/* Default case: not known.  Add a runtime check. */
			sai6.sin6_family == AF_INET ? sizeof(sockaddr_in) :
#endif
			sizeof(sai6))
	{
	}
#endif
	csockaddr_ref(const _sockaddr &sai_) :
#if DXX_USE_IPv6
		csockaddr_ref(sai_.sin6)
#else
		csockaddr_ref(sai_.sin)
#endif
	{
	}
};

using csocket_data_buffer = std::span<const uint8_t>;
using socket_data_buffer = std::span<uint8_t>;

class start_poll_menu_items
{
	/* The host must play */
	unsigned playercount{1};
public:
	std::array<newmenu_item, MAX_PLAYERS + 4> m;
	unsigned get_player_count() const
	{
		return playercount;
	}
	void set_player_count(const unsigned c)
	{
		playercount = c;
	}
};

constexpr std::array<uint8_t, upid_length<upid::version_deny>> udp_response_version_deny{{
	underlying_value(upid::version_deny),
	DXX_CONST_INIT_LE16(DXX_VERSION_MAJORi),
	DXX_CONST_INIT_LE16(DXX_VERSION_MINORi),
	DXX_CONST_INIT_LE16(DXX_VERSION_MICROi),
	DXX_CONST_INIT_LE16(MULTI_PROTO_VERSION),
}};

static const char *dxx_ntop(const _sockaddr &sa, typename _sockaddr::presentation_buffer &dbuf)
{
#ifdef WIN32
#ifdef DXX_HAVE_INET_NTOP
	/*
	 * Windows and inet_ntop: copy the in_addr/in6_addr to local
	 * variables because the Microsoft prototype lacks a const
	 * qualifier.
	 */
	union {
		in_addr ia;
#if DXX_USE_IPv6
		in6_addr ia6;
#endif
	};
	const auto addr =
#if DXX_USE_IPv6
		(sa.sa.sa_family == AF_INET6)
		? &(ia6 = sa.sin6.sin6_addr)
		:
#endif
		static_cast<void *>(&(ia = sa.sin.sin_addr));
#else
	/*
	 * Windows and not inet_ntop: only inet_ntoa available.
	 *
	 * SConf check_inet_ntop_present enforces that Windows without
	 * inet_ntop cannot enable IPv6, so the IPv4 branch must be correct
	 * here.
	 *
	 * The reverse is not true.  Windows with inet_ntop might not enable
	 * IPv6.
	 */
#if DXX_USE_IPv6
#error "IPv6 requires inet_ntop; SConf should prevent this path"
#endif
	dbuf.back() = 0;
	/*
	 * Copy the formatted string to the local buffer `dbuf` to guard
	 * against concurrent uses of `dxx_ntop`.
	 */
	return reinterpret_cast<const char *>(memcpy(dbuf.data(), inet_ntoa(sa.sin.sin_addr), dbuf.size() - 1));
#endif
#else
	/*
	 * Not Windows; assume inet_ntop present.  Non-Windows platforms
	 * declare inet_ntop with a const qualifier, so take a pointer to
	 * the underlying data.
	 */
	const auto addr =
#if DXX_USE_IPv6
		(sa.sa.sa_family == AF_INET6)
		? &sa.sin6.sin6_addr
		:
#endif
		static_cast<const void *>(&sa.sin.sin_addr);
#endif
#if !defined(WIN32) || defined(DXX_HAVE_INET_NTOP)
	if (const auto r = inet_ntop(sa.sa.sa_family, addr, dbuf.data(), dbuf.size()))
		return r;
	return "address";
#endif
}

network_state get_effective_netgame_status(const d_level_unique_control_center_state &LevelUniqueControlCenterState)
{
	if (Network_status == network_state::endlevel)
		return network_state::endlevel;
	if (LevelUniqueControlCenterState.Control_center_destroyed)
		return network_state::endlevel;
	if (!DXX_DEDICATED && Netgame.PlayTimeAllowed.count())
	{
		const auto TicksPlayTimeRemaining = Netgame.PlayTimeAllowed - ThisLevelTime;
		if (TicksPlayTimeRemaining.count() < i2f(30))
			return network_state::endlevel;
	}
	return Netgame.game_status;
}

/* Backends for the v17 protocol.  The protocol code below never touches a
 * socket: it sends and receives datagrams through the transport_mux, which
 * routes to native UDP, the dxx-gateway IPC link (dedicated servers), or the
 * browser WebSocket bridge (Emscripten clients).
 */
enum transport_slot : unsigned
{
	slot_udp_game,
	slot_udp_default,
	slot_gateway,
	slot_web,
	slot_count,
};

static transport_slot UDP_CurrentReceiveSlot{slot_udp_game};
static net_transport::peer_id UDP_CurrentReceivePeer{net_transport::invalid_peer};
static net_transport::peer_id dedicated_gateway_player[MAX_PLAYERS]{};

/* Spectators occupy a table outside `Players[]`/`Netgame.players[]`.  They
 * never spawn a ship, score, or team, and the protocol layer is the only
 * writer of this table. */
struct spectator_connection
{
	_sockaddr addr{};
	callsign_t callsign;
	net_transport::peer_id peer{net_transport::invalid_peer};
	uint64_t identity{};
	uint64_t account{};
	fix64 last_packet{};
	bool active{};
	/* Snapshot / mission lifecycle.  The slot itself survives level changes. */
	spectator_sync_state state;
};

std::array<spectator_connection, max_spectator_slots> UDP_spectators;
spectator_roster UDP_spectator_roster;
/* Spectating is parked (P7-13).  Zero keeps every host, native or dedicated,
 * from granting a spectator slot; dedicated_udp_configure_spectators only
 * ever passes zero. */
unsigned UDP_max_spectators{0};

/* True while a web/native client is trying to join as a spectator. */
static bool UDP_requested_spectator;
/* True once the server has acknowledged this client's spectator slot. */
static bool UDP_client_spectating;

struct spectator_object_sync_state
{
	bool active{};
	unsigned slot{};
	int objnum{-1};
	uint8_t mode{};
	unsigned count{};
	fix64 deadline{};
};
/* One snapshot transfer per spectator slot, so several spectators can join
 * while an earlier one is still receiving its object image. */
static std::array<spectator_object_sync_state, max_spectator_slots> UDP_spectator_syncs;
static fix64 UDP_last_spectator_keepalive;

static_assert(slot_count == net_transport::transport_mux::max_slots);

class transport_set
{
	std::array<std::unique_ptr<net_transport::datagram_transport>, slot_count> owned;
public:
	net_transport::transport_mux mux;
	transport_set()
	{
		mux.set_default_slot(slot_udp_game);
	}
	void install(const transport_slot slot, std::unique_ptr<net_transport::datagram_transport> t)
	{
		mux.attach(slot, t.get());
		owned[slot] = std::move(t);
	}
	void reset(const transport_slot slot)
	{
		mux.attach(slot, nullptr);
		owned[slot].reset();
	}
	void reset()
	{
		for (unsigned i = 0; i != slot_count; ++i)
			reset(static_cast<transport_slot>(i));
	}
	[[nodiscard]]
	bool is_open(const transport_slot slot) const
	{
		return mux.is_open(slot);
	}
	bool open(const transport_slot slot, const uint16_t port) const
	{
		const auto t = mux.get(slot);
		return t && t->open(port);
	}
	/* True if any backend can carry the game's datagrams. */
	[[nodiscard]]
	bool active() const
	{
		return is_open(slot_udp_game) || is_open(slot_gateway) || is_open(slot_web);
	}
};

static transport_set UDP_Transport;

void net_udp_flush();

template <std::size_t Extent, std::size_t N>
[[nodiscard]]
static std::size_t copy_from_ntstring(const std::span<uint8_t, Extent> buf, const std::size_t len, const ntstring<N> &in)
{
	return in.copy_out(buf.subspan(len, N));
}

static void reset_UDP_MyPort()
{
	UDP_MyPort = CGameArg.MplUdpMyPort >= 1024 ? CGameArg.MplUdpMyPort : UDP_PORT_DEFAULT;
}

constexpr char multiplayer_callsign_error[] = "Multiplayer callsigns must be 2 to " DXX_STRINGIZE(CALLSIGN_LEN) " characters.";

static bool net_udp_check_local_callsign()
{
	if (udp_packet::valid_multiplayer_callsign(InterfaceUniqueState.PilotName))
		return true;
	nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "%s\nSelect or create another pilot.", multiplayer_callsign_error);
	return false;
}

static bool convert_text_portstring(const std::array<char, 6> &portstring, uint16_t &outport, bool allow_privileged, bool silent)
{
	char *porterror;
	unsigned long myport = strtoul(portstring.data(), &porterror, 10);
	if (*porterror || static_cast<uint16_t>(myport) != myport || (!allow_privileged && myport < 1024))
	{
		if (!silent)
			nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Illegal port \"%s\"", portstring.data());
		return false;
	}
	else
		outport = myport;
	return true;
}

/* General UDP functions - START */
[[nodiscard]]
static net_transport::peer_address to_peer_address(const sockaddr &sa)
{
	using namespace net_transport;
	peer_address a;
	switch (sa.sa_family)
	{
		case AF_INET:
		{
			sockaddr_in sin;
			memcpy(&sin, &sa, sizeof(sin));
			a.family = address_family::ipv4;
			memcpy(a.ip.data(), &sin.sin_addr, 4);
			a.port = ntohs(sin.sin_port);
			break;
		}
#if DXX_USE_IPv6
		case AF_INET6:
		{
			sockaddr_in6 sin6;
			memcpy(&sin6, &sa, sizeof(sin6));
			a.family = address_family::ipv6;
			memcpy(a.ip.data(), &sin6.sin6_addr, 16);
			a.port = ntohs(sin6.sin6_port);
			a.scope_id = sin6.sin6_scope_id;
			break;
		}
#endif
		default:
			break;
	}
	return a;
}

/* Fill the game's address type from a transport address.  Gateway clients may
 * be reported as IPv4 while the server uses IPv6 sockets, so IPv4 addresses
 * are stored in the IPv4-mapped form that dual-stack UDP clients have; then
 * the same host has the same address whichever way it connects.
 */
static bool from_peer_address(const net_transport::peer_address &a, _sockaddr &out)
{
	using namespace net_transport;
	out = {};
#if DXX_USE_IPv6
	const auto m = map_to_ipv6(a);
	if (m.family != address_family::ipv6)
		return false;
	out.sin6.sin6_family = AF_INET6;
	out.sin6.sin6_port = htons(m.port);
	memcpy(&out.sin6.sin6_addr, m.ip.data(), 16);
	out.sin6.sin6_scope_id = m.scope_id;
#else
	if (a.family != address_family::ipv4)
		return false;
	out.sin.sin_family = AF_INET;
	out.sin.sin_port = htons(a.port);
	memcpy(&out.sin.sin_addr, a.ip.data(), 4);
#endif
	return true;
}

ssize_t dxx_sendto(const csocket_data_buffer msg, const csockaddr_ref to)
{
	const auto address = to_peer_address(to.sa);
	const ssize_t rv = address.family == net_transport::address_family::none
		? -1
		: UDP_Transport.mux.send_to(address, msg);

	UDP_num_sendto++;
	if (rv > 0)
		UDP_len_sendto += rv;

	return rv;
}

static game_info_request_result net_udp_check_game_info_request(const upid_rspan<upid::game_info_lite_req> data, std::integral_constant<upid, upid::game_info_lite_req>)
{
	if (const auto sender_major_version{GET_INTEL_SHORT(&data[5])}; sender_major_version != DXX_VERSION_MAJORi)
		return game_info_request_result::version_mismatch;
	if (const auto sender_minor_version{GET_INTEL_SHORT(&data[7])}; sender_minor_version != DXX_VERSION_MINORi)
		return game_info_request_result::version_mismatch;
	if (const auto sender_micro_version{GET_INTEL_SHORT(&data[9])}; sender_micro_version != DXX_VERSION_MICROi)
		return game_info_request_result::version_mismatch;
	return game_info_request_result::accept;
}

[[nodiscard]]
static game_info_request_result net_udp_check_game_info_request(const upid_rspan<upid::game_info_req> data, std::integral_constant<upid, upid::game_info_req>)
{
	{
		if (const auto sender_proto_version{GET_INTEL_SHORT(&data[11])}; !udp_packet::protocol_version_accepted(sender_proto_version))
			return game_info_request_result::version_mismatch;
	}
	return net_udp_check_game_info_request(data.template first<upid_length<upid::game_info_lite_req>>(), std::integral_constant<upid, upid::game_info_lite_req>());
}

static void net_udp_send_version_deny(const _sockaddr &sender_addr)
{
	dxx_sendto(udp_response_version_deny, sender_addr);
}

[[nodiscard]]
static std::optional<kick_player_reason> build_kick_player_reason_from_untrusted(const uint8_t why)
{
	switch (why)
	{
		case static_cast<uint8_t>(kick_player_reason::closed):
		case static_cast<uint8_t>(kick_player_reason::full):
		case static_cast<uint8_t>(kick_player_reason::endlevel):
		case static_cast<uint8_t>(kick_player_reason::dork):
		case static_cast<uint8_t>(kick_player_reason::aborted):
		case static_cast<uint8_t>(kick_player_reason::connected):
		case static_cast<uint8_t>(kick_player_reason::level):
		case static_cast<uint8_t>(kick_player_reason::kicked):
		case static_cast<uint8_t>(kick_player_reason::pkttimeout):
		case static_cast<uint8_t>(kick_player_reason::invalid_callsign):
			return static_cast<kick_player_reason>(why);
		default:
			return std::nullopt;
	}
}

static void net_udp_process_version_deny(const upid_rspan<upid::version_deny> data, const _sockaddr &)
{
	Netgame.protocol.udp.program_iver[0] = GET_INTEL_SHORT(&data[1]);
	Netgame.protocol.udp.program_iver[1] = GET_INTEL_SHORT(&data[3]);
	Netgame.protocol.udp.program_iver[2] = GET_INTEL_SHORT(&data[5]);
	Netgame.protocol.udp.program_iver[3] = GET_INTEL_SHORT(&data[7]);
	Netgame.protocol.udp.valid = -1;
}

}
}

namespace {

static void udp_traffic_stat()
{
	static fix64 last_traf_time = 0;

	if (timer_query() >= last_traf_time + F1_0)
	{
		last_traf_time = timer_query();
		con_printf(CON_DEBUG, "P#%u TRAFFIC - OUT: %fKB/s %iPPS IN: %fKB/s %iPPS",Player_num, static_cast<float>(UDP_len_sendto)/1024, UDP_num_sendto, static_cast<float>(UDP_len_recvfrom)/1024, UDP_num_recvfrom);
		UDP_num_sendto = UDP_len_sendto = UDP_num_recvfrom = UDP_len_recvfrom = 0;
	}
}

// Resolve address
int udp_dns_filladdr(sockaddr_ref addr, const char *host, uint16_t port, bool numeric_only, bool silent)
{
	// Variables
	addrinfo hints{};
	char sPort[6];

	// Build the port
	snprintf(sPort, 6, "%hu", port);
	
	// Uncomment the following if we want ONLY what we compile for
	hints.ai_family = _sockaddr::address_family;
	// We are always UDP
	hints.ai_socktype = SOCK_DGRAM;
#ifdef AI_NUMERICSERV
	hints.ai_flags |= AI_NUMERICSERV;
#endif
#if DXX_USE_IPv6
	hints.ai_flags |= AI_V4MAPPED | AI_ALL;
#endif
	// Numeric address only?
	if (numeric_only)
		hints.ai_flags |= AI_NUMERICHOST;
	
	// Resolve the domain name
	RAIIaddrinfo result;
	if (result.getaddrinfo(host, sPort, &hints) != 0)
	{
		con_printf( CON_URGENT, "udp_dns_filladdr (getaddrinfo) failed for host %s", host );
		if (!silent)
			nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Could not resolve address\n%s", host);
		addr.sa.sa_family = AF_UNSPEC;
		return -1;
	}
	
	if (std::cmp_greater(result->ai_addrlen, addr.len))
	{
		con_printf(CON_URGENT, "Address too big for host %s", host);
		if (!silent)
			nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Address too big for host\n%s", host);
		addr.sa.sa_family = AF_UNSPEC;
		return -1;
	}
	// Now copy it over
	memcpy(&addr.sa, result->ai_addr, addr.len = result->ai_addrlen);
	
	/* WARNING:  NERDY CONTENT
	 *
	 * The above works, since result->ai_addr contains the socket family,
	 * which is copied into our struct.  Our struct will be read for sendto
	 * and recvfrom, using the sockaddr.sa_family member.  If we are IPv6,
	 * this already has enough space to read into.  If we are IPv4, we will
	 * not be able to get any IPv6 connections anyway, so we will be safe
	 * from an overflow.  The more you know, 'cause knowledge is power!
	 *
	 * -- Matt
	 */
	return 0;
}

// Open a UDP socket in the given transport slot.
static int udp_open_socket(const transport_slot slot, int port, const std::string_view bind_address = {})
{
#ifdef __EMSCRIPTEN__
	/* Browsers have no UDP.  Games are joined from the Web Server Browser,
	 * which calls dxx_web_connect_server.
	 */
	(void)slot;
	(void)port;
	(void)bind_address;
	nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "UDP is not available in the browser.\nJoin a game from the Web Server Browser.");
	return -1;
#else
	// close stale socket
	UDP_Transport.reset(slot);
	auto transport = net_transport::make_udp_transport({
		.broadcast = true,
		.dual_stack = true,
		.require_dual_stack = DXX_DEDICATED,
		.bind_address = std::string{bind_address},
	});
	if (!transport->open(static_cast<uint16_t>(port)))
	{
		con_printf(CON_URGENT,"udp_open_socket: socket creation or bind failed (port %i)", port);
#if !DXX_DEDICATED
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Port: %i\nCould not open socket.", port);
#endif
		return -1;
	}
	UDP_Transport.install(slot, std::move(transport));
	return 0;
#endif
}

// Returns the datagram size, or a negative value when there is no datagram.
static ssize_t udp_receive_packet(const transport_slot slot, const socket_data_buffer msg, _sockaddr &sender_addr)
{
	/* A browser session close is authoritative: remove its engine player now
	 * instead of waiting for the normal UDP packet timeout. */
	while (const auto closed = UDP_Transport.mux.take_disconnected_peer(slot))
	{
#if DXX_DEDICATED
		if (slot == slot_gateway)
			net_udp_remove_held_start_join([&](const auto &j) { return j.player.peer == *closed; });
#endif
		for (unsigned player = 0; slot == slot_gateway && player != N_players; ++player)
			if (dedicated_gateway_player[player] == *closed && vmplayerptr(player)->connected != player_connection_status::disconnected)
			{
				multi_disconnect_player(player);
				dedicated_gateway_player[player] = net_transport::invalid_peer;
				break;
			}
		for (unsigned spectator = 0; slot == slot_gateway && spectator != UDP_spectators.size(); ++spectator)
			if (UDP_spectators[spectator].active && UDP_spectators[spectator].peer == *closed)
			{
				net_udp_remove_spectator(spectator);
				break;
			}
		/* Object sync can still be pending before its player slot is visible
		 * to the normal disconnect loop.  Cancel that sync as well so a closed
		 * gateway session cannot be registered after the close event is gone.
		 */
		if (slot == slot_gateway && net_transport::disconnected_peer_matches_sync(UDP_sync_player.peer, *closed,
			Network_send_objects || VerifyPlayerJoined != -1))
		{
			const auto player = UDP_sync_player.player_num;
			net_udp_cancel_resync();
			if (player > 0 && player < N_players &&
				vmplayerptr(player)->connected != player_connection_status::disconnected)
				multi_disconnect_player(player);
			UDP_sync_player = {};
		}
	}
	net_transport::peer_id peer{net_transport::invalid_peer};
	const auto msglen = UDP_Transport.mux.recv_packet(slot, peer, msg);
	if (msglen < 0)
		return -1;
	UDP_CurrentReceivePeer = peer;
	const auto address = UDP_Transport.mux.address_of(peer);
	if (!address || !from_peer_address(*address, sender_addr))
		return -1;

	UDP_num_recvfrom++;
	UDP_len_recvfrom += msglen;
	if (std::cmp_less(msglen, msg.size()))
		msg[msglen] = 0;
	return msglen;
}
/* General UDP functions - END */

struct direct_join
{
	enum class connect_type : uint8_t
	{
		idle,
		connecting,
		request_join,
	};
	struct _sockaddr host_addr{};
	fix64 start_time, last_time;
	connect_type connecting = connect_type::idle;
#if DXX_USE_TRACKER
	tracker_game_id gameid;
#endif
};

struct manual_join_user_inputs
{
	std::array<char, 6> hostportbuf, guestportbuf;
	std::array<char, 128> hostaddrbuf;
};

struct manual_join_menu_items : direct_join, manual_join_user_inputs
{
	enum {
		label_host_address,
		input_host_address,
		label_host_port,
		input_host_port,
		label_guest_port,
		input_guest_port,
		label_status_text,
	};
	static manual_join_user_inputs s_last_inputs;
	std::array<newmenu_item, 7> m;
	/* Set when the menu was opened by dxx_web_connect_server: the menu joins
	 * that server by itself instead of asking for an address.
	 */
	std::string web_url;
	/* The subtitle of a web join: the server's name.  Held here so that it
	 * outlives the menu_subtitle that points at it.
	 */
	std::string web_subtitle;
	bool web_started{};
	manual_join_menu_items(std::string subtitle = {}) :
		web_subtitle(std::move(subtitle))
	{
		if (s_last_inputs.hostaddrbuf[0])
			hostaddrbuf = s_last_inputs.hostaddrbuf;
		else
			snprintf(hostaddrbuf.data(), hostaddrbuf.size(), "%s", CGameArg.MplUdpHostAddr.c_str());
		if (s_last_inputs.hostportbuf[0])
			hostportbuf = s_last_inputs.hostportbuf;
		else
			snprintf(hostportbuf.data(), hostportbuf.size(), "%hu", CGameArg.MplUdpHostPort ? CGameArg.MplUdpHostPort : UDP_PORT_DEFAULT);
		if (s_last_inputs.guestportbuf[0])
			guestportbuf = s_last_inputs.guestportbuf;
		else
			snprintf(guestportbuf.data(), guestportbuf.size(), "%hu", UDP_MyPort);
		nm_set_item_text(m[label_host_address], "GAME ADDRESS OR HOSTNAME:");
		nm_set_item_text(m[label_host_port], "GAME PORT:");
		nm_set_item_text(m[label_guest_port], "MY PORT:");
		/* The menu measures its items when it is created, so a web join, which
		 * shows only this line, starts with the text it will show: the line is
		 * then centered under the server's name instead of being laid out as
		 * an empty string.
		 */
		nm_set_item_text(m[label_status_text], web_subtitle.empty() ? "" : "Connecting...");
		nm_set_item_input(m[input_host_address], hostaddrbuf);
		nm_set_item_input(m[input_host_port], hostportbuf);
		nm_set_item_input(m[input_guest_port], guestportbuf);
	}
};

struct manual_join_menu : manual_join_menu_items, newmenu
{
	/* A web join shows only the status line under the name of the server being
	 * joined: the address and ports mean nothing to a player in the browser.
	 */
	manual_join_menu(grs_canvas &src, std::string url = {}, std::string name = {}) :
		manual_join_menu_items(url.empty() ? std::string{} : name.empty() ? std::string{"JOINING SERVER"} : "JOINING " + name),
		newmenu(menu_title{nullptr}, menu_subtitle{url.empty() ? "ENTER GAME ADDRESS" : web_subtitle.c_str()}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore,
			url.empty()
				? adjusted_citem::create(m, input_host_address)
				: adjusted_citem::create(std::ranges::subrange<newmenu_item *>{m.data() + label_status_text, m.data() + m.size()}, 0),
			src)
	{
		web_url = std::move(url);
	}
	void begin_web_join();
	virtual window_event_result event_handler(const d_event &event) override;
};

struct netgame_list_game_menu_items
{
	enum
	{
		header_rows = 4,
		non_game_rows = header_rows + 1,
		menuitem_count = UDP_NETGAMES_PPAGE + non_game_rows,
	};
	std::array<newmenu_item, menuitem_count> menus;
	std::array<std::array<char, 92>, menuitem_count - non_game_rows> ljtext;
	netgame_list_game_menu_items()
	{
#if DXX_USE_TRACKER
#define DXX_NETGAME_LIST_SCAN_STRING	"\tF4/F5/F6: (Re)Scan for all/LAN/Tracker Games."
#else
#define DXX_NETGAME_LIST_SCAN_STRING	"\tF4: (Re)Scan for LAN Games."
#endif
		nm_set_item_text(menus[0], DXX_NETGAME_LIST_SCAN_STRING);
#undef DXX_NETGAME_LIST_SCAN_STRING
		nm_set_item_text(menus[1], "\tPgUp/PgDn: Flip Pages.");
		nm_set_item_text(menus[2], "");
		nm_set_item_text(menus[3], "\tGAME \tMODE \t#PLYRS \tMISSION \tLEV \tSTATUS");

		for (auto &&[i, lj, mi] : enumerate(zip(ljtext, unchecked_partial_range(menus, header_rows + 0u, menus.size() - 1)), 1u))
		{
			snprintf(lj.data(), lj.size(), "%u.                                                                      ", i);
			nm_set_item_menu(mi, lj.data());
		}
		nm_set_item_text(menus.back(), "\t");
	}
};

struct netgame_list_game_menu;

netgame_list_game_menu *netgame_list_menu;

struct netgame_list_game_menu : netgame_list_game_menu_items, direct_join, newmenu
{
	unsigned num_active_udp_games{0};
	uint8_t num_active_udp_changed{1};
	std::array<UDP_netgame_info_lite, UDP_MAX_NETGAMES> Active_udp_games{};
	netgame_list_game_menu(grs_canvas &src) :
		newmenu(menu_title{"NETGAMES"}, menu_subtitle{nullptr}, menu_filename{nullptr}, tiny_mode_flag::tiny, tab_processing_flag::process, adjusted_citem::create(menus, 0), src)
	{
		assert(!netgame_list_menu);
		netgame_list_menu = this;
	}
	~netgame_list_game_menu()
	{
		assert(netgame_list_menu == this);
		netgame_list_menu = nullptr;
	}
	virtual window_event_result event_handler(const d_event &event) override;
};

manual_join_user_inputs manual_join_menu_items::s_last_inputs;

void net_udp_send_game_info(csockaddr_ref sender_addr, const _sockaddr *player_address, const upid info_upid, uint8_t spectator_slot = spectator_no_slot);

}

namespace dsx {
namespace {

void net_udp_request_game_info(const csockaddr_ref game_addr, const std::array<uint8_t, upid_length<upid::game_info_req>> &buf = udp_request_game_info_template<upid::game_info_lite_req>)
{
	dxx_sendto(buf, game_addr);
}

direct_join::connect_type net_udp_show_game_info(const netgame_info &Netgame);

// Connect to a game host and get full info. Eventually we join!
static int net_udp_game_connect(direct_join *const dj)
{
	// Get full game info so we can show it.

	// Timeout after 10 seconds
	if (timer_query() >= dj->start_time + (F1_0*10))
	{
		dj->connecting = direct_join::connect_type::idle;
		typename _sockaddr::presentation_buffer dbuf;
		const auto port =
#if DXX_USE_IPv6
			dj->host_addr.sa.sa_family == AF_INET6
			? dj->host_addr.sin6.sin6_port
			:
#endif
			dj->host_addr.sin.sin_port;
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK},
"No response by host.\n\n\
Possible reasons:\n\
* No game on %s (anymore)\n\
* Host port %hu is not open\n\
* Game is hosted on a different port\n\
* Host uses a game version\n\
  I do not understand", dxx_ntop(dj->host_addr, dbuf), ntohs(port));
		return 0;
	}
	
	if (Netgame.protocol.udp.valid == -1)
	{
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Version mismatch! Cannot join Game.\n\nHost game version: %i.%i.%i\nHost game protocol: %i\n(%s)\n\nYour game version: " DXX_VERSION_STR "\nYour game protocol: %i\n(%s)", Netgame.protocol.udp.program_iver[0], Netgame.protocol.udp.program_iver[1], Netgame.protocol.udp.program_iver[2], Netgame.protocol.udp.program_iver[3], (Netgame.protocol.udp.program_iver[3]==0?"RELEASE VERSION":"DEVELOPMENT BUILD, BETA, etc."), MULTI_PROTO_VERSION, (MULTI_PROTO_VERSION==0?"RELEASE VERSION":"DEVELOPMENT BUILD, BETA, etc."));
		dj->connecting = direct_join::connect_type::idle;
		return 0;
	}
	
	if (timer_query() >= dj->last_time + F1_0)
	{
		net_udp_request_game_info(dj->host_addr, udp_request_game_info_template<upid::game_info_req>);
#if DXX_USE_TRACKER
		if (const auto g = dj->gameid; g != tracker_game_id{})
			if (timer_query() >= dj->start_time + (F1_0*4))
				udp_tracker_request_holepunch(g);
#endif
		dj->last_time = timer_query();
	}
	timer_delay2(5);
	net_udp_listen();

	if (Netgame.protocol.udp.valid != 1)
		return 0;		// still trying to connect

	if (dj->connecting == direct_join::connect_type::connecting && UDP_Transport.is_open(slot_web))
	{
		/* A web client chose this server in the browser, so there is nothing
		 * to confirm.  Fetch the game info again, as the join path does after
		 * the info menu, and join with it.
		 */
		dj->connecting = direct_join::connect_type::request_join;
		Netgame.protocol.udp.valid = 0;
		dj->start_time = timer_query();
		dj->last_time = 0;
		return 0;
	}
	if (dj->connecting == direct_join::connect_type::connecting)
	{
		// show info menu and check if we join
		const auto connecting = net_udp_show_game_info(Netgame);
		dj->connecting = connecting;
		if (connecting == direct_join::connect_type::request_join)
		{
			// Get full game info again as it could have changed since we entered the info menu.
			Netgame.protocol.udp.valid = 0;
			dj->start_time = timer_query();
		}
		return 0;
	}
	dj->connecting = direct_join::connect_type::idle;

	return net_udp_do_join_game();
}

}

}

window_event_result manual_join_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::key_command:
			if (connecting != direct_join::connect_type::idle && event_key_get(event) == KEY_ESC)
			{
				connecting = direct_join::connect_type::idle;
				nm_set_item_text(m[label_status_text], "");
				return window_event_result::handled;
			}
			break;
		case event_type::idle:
			if (!web_url.empty() && !web_started)
			{
				web_started = true;
				begin_web_join();
			}
			if (connecting != direct_join::connect_type::idle)
			{
				if (net_udp_game_connect(this))
					return window_event_result::close;	// Success!
				else if (connecting == direct_join::connect_type::idle)
					nm_set_item_text(m[label_status_text], "");
			}
			break;

		case event_type::newmenu_selected:
		{
			/* A web join has no address to enter: it connects by itself. */
			if (!web_url.empty())
				return window_event_result::handled;
			int sockres = -1;

			net_udp_init(); // yes, redundant call but since the menu does not know any better it would allow any IP entry as long as Netgame-entry looks okay... my head hurts...
			if (!convert_text_portstring(guestportbuf, UDP_MyPort, false, false))
				return window_event_result::handled;
			sockres = udp_open_socket(slot_udp_game, UDP_MyPort);
			if (sockres != 0)
				return window_event_result::handled;
			uint16_t hostport;
			if (!convert_text_portstring(hostportbuf, hostport, true, false))
				return window_event_result::handled;
			// Resolve address
			if (udp_dns_filladdr(host_addr, hostaddrbuf.data(), hostport, false, false) < 0)
				return window_event_result::handled;
			else
			{
				s_last_inputs = *this;
				UDP_requested_spectator = false;
				multi_new_game();
				N_players = 0;
				change_playernum_to(1);
				start_time = timer_query();
				last_time = 0;
				
				Netgame.players[0].protocol.udp.addr = host_addr;
				connecting = direct_join::connect_type::connecting;
				nm_set_item_text(m[label_status_text], "Connecting...");
				return window_event_result::handled;
			}
		}
		case event_type::window_close:
			if (!Game_wind) // they cancelled
				net_udp_close();
			break;
		default:
			break;
	}
	return newmenu::event_handler(event);
}

void manual_join_menu::begin_web_join()
{
	UDP_requested_spectator = false;
	net_udp_init();
	UDP_Transport.reset();
	auto transport = net_transport::make_web_transport(web_url);
	if (!transport)
	{
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Web servers are only available in the browser build.");
		return;
	}
	if (!transport->open(0))
	{
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Could not connect to\n%s", web_url.c_str());
		return;
	}
	UDP_Transport.install(slot_web, std::move(transport));
	if (!from_peer_address(net_transport::web_server_address(web_url, UDP_PORT_DEFAULT), host_addr))
	{
		UDP_Transport.reset();
		return;
	}
	multi_new_game();
	N_players = 0;
	change_playernum_to(1);
	start_time = timer_query();
	last_time = 0;

	Netgame.players[0].protocol.udp.addr = host_addr;
	connecting = direct_join::connect_type::connecting;
	nm_set_item_text(m[label_status_text], "Connecting...");
}

void net_udp_manual_join_game()
{
	if (!net_udp_check_local_callsign())
		return;
	net_udp_init();

	reset_UDP_MyPort();

	auto menu = window_create<manual_join_menu>(grd_curscreen->sc_canvas);
	(void)menu;
}

#ifdef __EMSCRIPTEN__
namespace {
static bool s_web_session_started;
}

bool net_udp_web_session_started()
{
	return s_web_session_started;
}
#endif

void net_udp_poll_web_connect()
{
	auto request = net_transport::take_web_connect_request();
	if (!request)
		return;
#ifdef __EMSCRIPTEN__
	s_web_session_started = true;
#endif
	if (!request->callsign.empty())
		/* Normalize exactly as -pilot does, so that PilotName matches the
		 * .plr filename and the callsign that the host echoes back in
		 * upid::sync.
		 */
		InterfaceUniqueState.PilotName.copy_pilot_name(std::span<const char>{request->callsign.data(), request->callsign.size()});
	if (!net_udp_check_local_callsign())
		return;
	net_udp_init();
	reset_UDP_MyPort();
	auto menu = window_create<manual_join_menu>(grd_curscreen->sc_canvas, std::move(request->url), std::move(request->name));
	(void)menu;
}

namespace {

static void copy_truncate_string(const grs_font &cv_font, const font_x_scaled_float strbound, std::array<char, 25> &out, const ntstring<25> &in)
{
	size_t k = 0, x = 0;
	char thold[2];
	thold[1] = 0;
	const std::size_t outsize = out.size();
	range_for (const char c, in)
	{
		if (unlikely(c == '\t'))
			continue;
		if (unlikely(!c))
			break;
		thold[0] = c;
		const auto tx = gr_get_string_size(cv_font, thold).width;
		if ((x += tx) >= strbound)
		{
			const std::size_t outbound = outsize - 4;
			if (k > outbound)
				k = outbound;
			out[k] = out[k + 1] = out[k + 2] = '.';
			k += 3;
			break;
		}
		out[k++] = c;
		if (k >= outsize - 1)
			break;
	}
	out[k] = 0;
}

window_event_result netgame_list_game_menu::event_handler(const d_event &event)
{
	// Polling loop for Join Game menu
	int newpage{0};
	static int NLPage = 0;
	switch (event.type)
	{
		case event_type::window_activated:
		{
			Netgame.protocol.udp.valid = 0;
			Active_udp_games = {};
			num_active_udp_changed = 1;
			num_active_udp_games = 0;
			net_udp_request_game_info(GBcast);
#if DXX_USE_IPv6
			net_udp_request_game_info(GMcast_v6);
#endif
#if DXX_USE_TRACKER
			udp_tracker_reqgames();
#endif
			if (connecting == direct_join::connect_type::idle) // fallback/failsafe!
				nm_set_item_text(menus[UDP_NETGAMES_PPAGE+4], "\t");
			break;
		}
		case event_type::idle:
			if (connecting != direct_join::connect_type::idle)
			{
				if (net_udp_game_connect(this))
					return window_event_result::close;	// Success!
				if (connecting == direct_join::connect_type::idle) // connect wasn't successful - get rid of the message.
					nm_set_item_text(menus[UDP_NETGAMES_PPAGE+4], "\t");
			}
			break;
		case event_type::key_command:
		{
			int key = event_key_get(event);
			if (key == KEY_PAGEUP)
			{
				NLPage--;
				newpage++;
				if (NLPage < 0)
					NLPage = UDP_NETGAMES_PAGES-1;
				key = 0;
				break;
			}
			if (key == KEY_PAGEDOWN)
			{
				NLPage++;
				newpage++;
				if (NLPage >= UDP_NETGAMES_PAGES)
					NLPage = 0;
				key = 0;
				break;
			}
			if( key == KEY_F4 )
			{
				// Empty the list
				Active_udp_games = {};
				num_active_udp_changed = 1;
				num_active_udp_games = 0;
				
				// Request LAN games
				net_udp_request_game_info(GBcast);
#if DXX_USE_IPv6
				net_udp_request_game_info(GMcast_v6);
#endif
#if DXX_USE_TRACKER
				udp_tracker_reqgames();
#endif
				// All done
				break;
			}
#if DXX_USE_TRACKER
			if (key == KEY_F5)
			{
				Active_udp_games = {};
				num_active_udp_changed = 1;
				num_active_udp_games = 0;
				net_udp_request_game_info(GBcast);

#if DXX_USE_IPv6
				net_udp_request_game_info(GMcast_v6);
#endif
				break;
			}

			if( key == KEY_F6 )
			{
				// Zero the list
				Active_udp_games = {};
				num_active_udp_changed = 1;
				num_active_udp_games = 0;
				
				// Request from the tracker
				udp_tracker_reqgames();
				
				// Break off
				break;
			}
#endif
			if (key == KEY_ESC)
			{
				if (connecting != direct_join::connect_type::idle)
				{
					connecting = direct_join::connect_type::idle;
					nm_set_item_text(menus[UDP_NETGAMES_PPAGE+4], "\t");
					return window_event_result::handled;
				}
				break;
			}
			break;
		}
		case event_type::newmenu_selected:
		{
			auto &citem = static_cast<const d_select_event &>(event).citem;
			if (((citem+(NLPage*UDP_NETGAMES_PPAGE)) >= 4) && (((citem+(NLPage*UDP_NETGAMES_PPAGE))-3) <= num_active_udp_games))
			{
				multi_new_game();
				N_players = 0;
				change_playernum_to(1);
				start_time = timer_query();
				last_time = 0;
				host_addr = Active_udp_games[(citem+(NLPage*UDP_NETGAMES_PPAGE))-4].game_addr;
				Netgame.players[0].protocol.udp.addr = host_addr;
				UDP_requested_spectator = false;
				connecting = direct_join::connect_type::connecting;
#if DXX_USE_TRACKER
				gameid = Active_udp_games[(citem+(NLPage*UDP_NETGAMES_PPAGE))-4].TrackerGameID;
#endif
				nm_set_item_text(menus[UDP_NETGAMES_PPAGE+4], "\tConnecting. Please wait...");
			}
			else
			{
				window_create<passive_messagebox>(menu_title{TXT_SORRY}, menu_subtitle{TXT_INVALID_CHOICE}, TXT_OK, grd_curscreen->sc_canvas);
				// invalid game selected - stay in the menu
			}
			return window_event_result::handled;
		}
		case event_type::window_close:
		{
			if (!Game_wind)
			{
				net_udp_close();
				Network_status = network_state::menu;	// they cancelled
			}
			return window_event_result::ignored;
		}
		default:
			break;
	}

	net_udp_listen();

	if (!num_active_udp_changed && !newpage)
		return newmenu::event_handler(event);

	num_active_udp_changed = 0;

	// Copy the active games data into the menu options
	for (unsigned i = 0; i < UDP_NETGAMES_PPAGE; ++i)
	{
		const auto &augi = Active_udp_games[(i + (NLPage * UDP_NETGAMES_PPAGE))];
		int nplayers{0};

		if ((i+(NLPage*UDP_NETGAMES_PPAGE)) >= num_active_udp_games)
		{
			auto &p = ljtext[i];
			snprintf(p.data(), p.size(), "%d.                                                                      ", (i + (NLPage * UDP_NETGAMES_PPAGE)) + 1);
			continue;
		}

		// These next two loops protect against menu skewing
		// if missiontitle or gamename contain a tab

		const auto &&fspacx = FSPACX();
		const auto &cv_font = *grd_curcanv->cv_font;
		std::array<char, 25> MissName, GameName;
		const auto &&fspacx55 = fspacx(55);
		copy_truncate_string(cv_font, fspacx55, MissName, augi.mission_title);
		copy_truncate_string(cv_font, fspacx55, GameName, augi.game_name);

		nplayers = augi.numconnected;

		const auto levelname = udp_packet::format_browser_level(augi.levelnum);

		const char *status;
		if (const auto game_status = augi.game_status; game_status == network_state::starting)
			status = "FORMING ";
		else if (game_status == network_state::playing)
		{
			if (augi.RefusePlayers)
				status = "RESTRICT";
			else if ((augi.game_flag & netgame_rule_flags::closed) != netgame_rule_flags::None)
				status = "CLOSED  ";
			else
				status = "OPEN    ";
		}
		else
			status = "BETWEEN ";
		
		const auto gamemode{augi.gamemode};
		auto &p = ljtext[i];
		snprintf(p.data(), p.size(), "%d.\t%.24s \t%.7s \t%3u/%u \t%.24s \t %s \t%s", (i + (NLPage * UDP_NETGAMES_PPAGE)) + 1, GameName.data(), GMNamesShrt.valid_index(gamemode) ? GMNamesShrt[gamemode] : "INVALID", nplayers, augi.max_numplayers, MissName.data(), levelname.data(), status);
	}
	return newmenu::event_handler(event);
}

}

void net_udp_list_join_game(grs_canvas &canvas)
{
	if (!net_udp_check_local_callsign())
		return;
	net_udp_init();
	const auto gamemyport{CGameArg.MplUdpMyPort};
	if (udp_open_socket(slot_udp_game, gamemyport >= 1024 ? gamemyport : UDP_PORT_DEFAULT) < 0)
		return;

	if (gamemyport >= 1024 && gamemyport != UDP_PORT_DEFAULT)
		if (udp_open_socket(slot_udp_default, UDP_PORT_DEFAULT) < 0)
			nm_messagebox_str(menu_title{TXT_WARNING}, nm_messagebox_tie(TXT_OK), menu_subtitle{"Cannot open default port!\nYou can only scan for games\nmanually."});

	change_playernum_to(1);
	N_players = 0;
	Network_send_objects = 0;
	Network_sending_extras=0;
	Network_rejoined=0;

	Network_status = network_state::browsing; // We are looking at a game menu

	net_udp_flush();
	net_udp_listen();  // Throw out old info

	gr_set_fontcolor(canvas, BM_XRGB(15, 15, 23), TRANSPARENCY_COLOR);

	auto menu = window_create<netgame_list_game_menu>(canvas);
	(void)menu;
}

namespace {

static void net_udp_send_sequence_packet(const UDP_sequence_request_packet &seq, const _sockaddr &recv_addr)
{
	dxx_sendto(udp_packet::write_sequence_packet(seq.type, seq.callsign, static_cast<uint8_t>(seq.Current_level_num), underlying_value(seq.rank)), recv_addr);
}

static void net_udp_send_sequence_packet(const UDP_sequence_addplayer_packet &seq, const _sockaddr &recv_addr)
{
	dxx_sendto(udp_packet::write_sequence_packet(seq.type, seq.callsign, seq.player_num, underlying_value(seq.rank)), recv_addr);
}

UDP_sequence_request_packet UDP_sequence_request_packet::build_from_untrusted(const upid_rspan<upid::request> untrusted)
{
	const auto [callsign, level, rank] = udp_packet::read_sequence_packet(untrusted);
	return {build_rank_from_untrusted(rank), callsign, static_cast<int8_t>(level)};
}

UDP_sequence_addplayer_packet UDP_sequence_addplayer_packet::build_from_untrusted(const upid_rspan<upid::addplayer> untrusted)
{
	const auto [callsign, slot, rank] = udp_packet::read_sequence_packet(untrusted);
	return {build_rank_from_untrusted(rank), callsign, slot};
}

void net_udp_init()
{
	// So you want to play a netgame, eh?  Let's a get a few things straight

#ifdef _WIN32
{
	WORD wVersionRequested;
	WSADATA wsaData;
	wVersionRequested = MAKEWORD(2, 2);
	WSACleanup();
	if (WSAStartup( wVersionRequested, &wsaData))
#if DXX_DEDICATED
		con_printf(CON_URGENT, "Cannot init Winsock!");
#else
		nm_messagebox_str(menu_title{TXT_ERROR}, nm_messagebox_tie(TXT_OK), menu_subtitle{"Cannot init Winsock!"}); // no break here... game will fail at socket creation anyways...
#endif
}
#endif

	Netgame = {};
	/* Zero is a valid spectator slot.  A non-spectating session must use the
	 * explicit "not a spectator" sentinel. */
	Netgame.protocol.udp.your_spectator = ::dcx::spectator_no_slot;
	UDP_MData = {};
	for (unsigned i = 0; i != UDP_spectators.size(); ++i)
		net_udp_remove_spectator(i);
	UDP_spectator_roster.clear();
	UDP_spectator_syncs.fill({});
	UDP_pending_mission.reset();
	UDP_vote_state.reset();
#ifdef __EMSCRIPTEN__
	dxx_web_close_vote_overlay();
#endif
	net_udp_clear_delayed_pdata();
	net_udp_noloss_init_mdata_queue();
	UDP_sequence_request_packet UDP_Seq{GetMyNetRanking(), InterfaceUniqueState.PilotName, 0};

	multi_new_game();
	net_udp_flush();

#if DXX_USE_TRACKER
	// Initialize the tracker info
	udp_tracker_init();
#endif
}

void net_udp_close()
{
	net_udp_clear_delayed_pdata();
	UDP_pending_mission.reset();
	UDP_vote_state.reset();
	UDP_requested_spectator = false;
	UDP_client_spectating = false;
	::dsx::multi_spectator_end();
#ifdef __EMSCRIPTEN__
	dxx_web_close_vote_overlay();
#endif
	UDP_Transport.reset();
#ifdef _WIN32
	WSACleanup();
#endif
}

}

namespace dsx {
namespace multi {
namespace udp {

int dispatch_table::end_current_level(
#if DXX_BUILD_DESCENT == 1
	next_level_request_secret_flag *const secret
#endif
	) const
{
	// Do whatever needs to be done between levels
#if DXX_BUILD_DESCENT == 1
	{
		// We do not really check if a player has actually found a secret level... yeah, I am too lazy! So just go there and pretend we did!
		range_for (const auto i, unchecked_partial_range(Current_mission->secret_level_table.get(), Current_mission->n_secret_levels))
		{
			if (Current_level_num == i)
			{
				*secret = next_level_request_secret_flag::use_secret;
				break;
			}
		}
	}
#endif

	Network_status = network_state::endlevel; // We are between levels
	net_udp_clear_delayed_pdata();
	net_udp_listen();
	dispatch->send_endlevel_packet();

	range_for (auto &i, partial_range(Netgame.players, N_players)) 
	{
		i.LastPacketTime = timer_query();
	}
   
	dispatch->send_endlevel_packet();
	dispatch->send_endlevel_packet();

	net_udp_update_netgame();

	return(0);
}
}
}
}

namespace {
static join_netgame_status_code net_udp_can_join_netgame(const netgame_info *const game)
{
	if (!game->numplayers || game->players.front().connected == player_connection_status::disconnected)
		return join_netgame_status_code::game_in_disallowed_state;

	/* A spectator does not need an open playable slot; it only needs a
	 * spectator slot.  Full eight-player servers remain spectateable. */
	if (UDP_requested_spectator)
	{
		if (!game->max_spectators || game->num_spectators >= game->max_spectators)
			return join_netgame_status_code::game_is_full;
		if (game->game_status == network_state::playing || game->game_status == network_state::endlevel)
			return join_netgame_status_code::game_has_capacity;
		return join_netgame_status_code::game_in_disallowed_state;
	}

	// Can this player rejoin a netgame in progress?
	if (game->game_status == network_state::starting)
		return join_netgame_status_code::game_has_capacity;

	if (game->game_status != network_state::playing)
		return join_netgame_status_code::game_in_disallowed_state;

	// Game is in progress, figure out if this guy can re-join it

	const unsigned num_players = game->numplayers;

	if ((game->game_flag & netgame_rule_flags::closed) == netgame_rule_flags::None)
	{
		// Look for player that is not connected
		
		if (game->numconnected==game->max_numplayers)
			return join_netgame_status_code::game_is_full;
		if (game->RefusePlayers)
			return join_netgame_status_code::game_refuses_players;
		if (num_players < game->max_numplayers)
			return join_netgame_status_code::game_has_capacity;
		if (game->numconnected<num_players)
			return join_netgame_status_code::game_has_capacity;
	}

	// Search to see if we were already in this closed netgame in progress

	auto &plr = get_local_player();
	for (const auto i : xrange(num_players))
	{
		if (plr.callsign == game->players[i].callsign && i == game->protocol.udp.your_index)
			return join_netgame_status_code::game_has_capacity;
	}
	return join_netgame_status_code::game_in_disallowed_state;
}
}

namespace dsx {
namespace multi {
namespace udp {
// do UDP stuff to disconnect a player. Should ONLY be called from multi_disconnect_player()
void dispatch_table::disconnect_player(int playernum) const
{
	// A player has disconnected from the net game, take whatever steps are
	// necessary 

	if (std::cmp_equal(playernum, Player_num))
	{
		Int3(); // Weird, see Rob
		return;
	}
#if DXX_DEDICATED
	dedicated_admin_participant_left(playernum);
#endif

	if (Player_joining_extras == playernum)
		net_udp_cancel_resync();
#if DXX_DEDICATED
	UDP_start_sync_pending[playernum] = false;
#endif

	if (playernum >= 0 && static_cast<unsigned>(playernum) < MAX_PLAYERS)
		UDP_disconnected_at[playernum] = timer_query();

	net_udp_noloss_clear_mdata_trace(playernum);
}
}
}

namespace {

static void net_udp_new_player(const UDP_sequence_addplayer_packet &their, const struct _sockaddr &peer_addr)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	const unsigned pnum = their.player_num;

	if (!udp_packet::valid_player(pnum, Netgame.max_numplayers) || pnum == 0 || pnum == Player_num || pnum > N_players)
		return;
	dedicated_match_had_player = dedicated_round_had_player = true;
	
	if (Newdemo_state == ND_STATE_RECORDING) {
		int new_player;

		if (pnum == N_players)
			new_player = 1;
		else
			new_player = 0;
		newdemo_record_multi_connect(pnum, new_player, their.callsign);
	}

	auto &plr = *vmplayerptr(pnum);
	::dcx::dedicated_gateway_player[pnum] = UDP_sync_player.peer;
	plr.callsign = their.callsign;
	plr.vacated = false;
	Netgame.players[pnum].callsign = their.callsign;
	Netgame.players[pnum].protocol.udp.addr = peer_addr;
	Netgame.players[pnum].identity = UDP_Transport.mux.identity_of(UDP_sync_player.peer);
	Netgame.players[pnum].account = UDP_Transport.mux.account_of(UDP_sync_player.peer);
	UDP_disconnected_at[pnum] = 0;

	Netgame.players[pnum].rank = their.rank;

	plr.connected = player_connection_status::playing;
	kill_matrix[pnum] = {};
	auto &objp = *vmobjptr(plr.objnum);
	auto &player_info = objp.ctype.player_info;
	player_info.net_killed_total = 0;
	player_info.net_kills_total = 0;
	player_info.mission.score = 0;
	player_info.powerup_flags = {};
	player_info.KillGoalCount = 0;
#if DXX_DEDICATED
	dedicated_admin_participant_joined(pnum);
#endif

	if (pnum == N_players)
	{
		N_players++;
		Netgame.numplayers = N_players;
	}

	digi_play_sample(sound_effect::SOUND_HUD_MESSAGE, F1_0);

	const auto &&rankstr = GetRankStringWithSpace(their.rank);
	HUD_init_message(HM_MULTI, "%s%s'%s' %s", rankstr.first, rankstr.second, their.callsign.operator const char *(), TXT_JOINING);
	
	multi_make_ghost_player(pnum);

	multi_send_score();
#if DXX_BUILD_DESCENT == 2
	multi_sort_kill_list();
#endif

	net_udp_noloss_clear_mdata_trace(pnum);
}
}
}

namespace {

[[nodiscard]]
static multi_rejoin::identity build_requester_identity(const callsign_t &callsign, const struct _sockaddr &udp_addr, const net_transport::peer_id peer)
{
	multi_rejoin::identity id;
	id.session = UDP_Transport.mux.identity_of(peer);
	id.account = UDP_Transport.mux.account_of(peer);
	if (const auto ip = udp_packet::request_ip(udp_addr))
	{
		id.address = *ip;
		id.has_address = true;
	}
	id.callsign = callsign;
	return id;
}

[[nodiscard]]
static multi_rejoin::slot build_slot_view(const unsigned slot)
{
	multi_rejoin::slot view;
	const auto &plr = *vcplayerptr(slot);
	if (plr.connected == player_connection_status::disconnected)
		view.state = plr.vacated ? multi_rejoin::slot_state::free : multi_rejoin::slot_state::disconnected;
	else if (DXX_DEDICATED && plr.connected == player_connection_status::waiting)
		/* A dedicated server parks players in `waiting` across a level
		 * change; their next request re-activates the same slot. */
		view.state = multi_rejoin::slot_state::disconnected;
	else
		view.state = multi_rejoin::slot_state::connected;
	view.id.session = Netgame.players[slot].identity;
	view.id.account = Netgame.players[slot].account;
	if (const auto ip = udp_packet::request_ip(Netgame.players[slot].protocol.udp.addr))
	{
		view.id.address = *ip;
		view.id.has_address = true;
	}
	view.id.callsign = plr.callsign;
	return view;
}

/* True for a player the host admitted to the room before the round started. */
[[nodiscard]]
static bool join_roster_contains(const multi_rejoin::identity &who)
{
	if (UDP_join_roster.empty())
		return false;
	return std::ranges::any_of(UDP_join_roster, [&who](const uint64_t id) {
		return id && (id == who.session || id == who.account);
	});
}

static void net_udp_welcome_player(const UDP_sequence_request_packet &their, const struct _sockaddr &udp_addr)
{
	auto &LevelUniqueControlCenterState = LevelUniqueObjectState.ControlCenterState;
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
#if DXX_DEDICATED
	// A callsign under a live vote-kick session ban cannot rejoin.
	if (dedicated_votekick_name_banned(static_cast<const char *>(their.callsign)))
	{
		multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::kicked);
		return;
	}
#endif
	// Add a player to a game already in progress
	WaitForRefuseAnswer=0;

	// Don't accept new players if we're ending this level.  Its safe to
	// ignore since they'll request again later

	if (Network_status == network_state::endlevel || LevelUniqueControlCenterState.Control_center_destroyed)
	{
		multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::endlevel);
		return; 
	}

	if (Network_send_objects || Network_sending_extras || (DXX_DEDICATED && VerifyPlayerJoined != -1))
	{
		// Ignore silently, we're already responding to someone and we can't
		// do more than one person at a time.  If we don't dump them they will
		// re-request in a few seconds.
		return;
	}

	// Joining a running game will need quite a few packets on the mdata-queue, so let players only join if we have enough space.
	if (Netgame.PacketLossPrevention)
		if ((UDP_MDATA_STOR_QUEUE_SIZE - UDP_mdata_queue_highest) < UDP_MDATA_STOR_MIN_FREE_2JOIN)
			return;

	if (their.Current_level_num != Current_level_num)
	{
		multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::level);
		return;
	}

	unsigned player_num = UINT_MAX;
	UDP_sync_player = {};
	network_player_added = Network_player_added::_0;

	const auto requester = build_requester_identity(their.callsign, udp_addr, UDP_CurrentReceivePeer);
#if DXX_DEDICATED
	if (UDP_start_hold.active())
	{
		UDP_start_hold.start(timer_query());
		// A valid, rate-limited request also keeps the gateway connection alive.
		// Unrostered peers retry after release under the normal live-join rule.
		const auto index = UDP_start_hold.find(requester.session, requester.account);
		if (index != dedicated_start_hold::absent)
		{
			const auto now = timer_query();
			const auto existing = std::ranges::find(UDP_held_start_joins, index, &held_start_join::roster_index);
			if (existing != UDP_held_start_joins.end())
			{
				if (existing->player.peer != UDP_CurrentReceivePeer || now - existing->last_request < F1_0 / 2)
					return;
				existing->last_request = now;
			}
			else if (!UDP_start_snapshot &&
				UDP_held_start_joins.size() + 1 < std::min<unsigned>(Netgame.max_numplayers, multi_max_netgame_slots(Netgame)))
			{
				UDP_held_start_joins.push_back({
					UDP_sequence_syncplayer_packet(0, their.rank, their.callsign, udp_addr, UDP_CurrentReceivePeer), index, now
				});
				UDP_start_hold.arrive(index, now);
			}
			else
				return;
		}
		const std::array<uint8_t, 1> waiting{{underlying_value(upid::start_hold)}};
		dxx_sendto(waiting, udp_addr);
		return;
	}
#endif
	std::array<multi_rejoin::slot, MAX_PLAYERS> slot_views{};
	for (unsigned i = 1; i < N_players; ++i)
		slot_views[i] = build_slot_view(i);
	const std::span slots{slot_views.data(), N_players};

	const auto reclaim = multi_rejoin::find_reclaim_slot(slots, requester);
	if (reclaim.conflict)
	{
		/* The identity is still actively connected.  Never let a second
		 * session take over the live player's slot. */
		return;
	}
	if (reclaim)
	{
		/* Same player, new address or gateway session: reuse the retained
		 * slot so the scoreboard keeps one entry and the stats survive. */
		player_num = reclaim.slot;
	}
	else if (!multi_rejoin::has_verified_identity(requester))
	{
		/* Preserve the original duplicate-join guard for native clients,
		 * which carry no signed identity and reconnect from the same
		 * address.  A client with a stable identity that matches nothing
		 * must not fall back to a bare callsign match. */
		for (unsigned i = 0; i < N_players; ++i)
		{
			if (udp_addr != Netgame.players[i].protocol.udp.addr)
				continue;
			if (vcplayerptr(i)->connected != player_connection_status::disconnected &&
				!(DXX_DEDICATED && vcplayerptr(i)->connected == player_connection_status::waiting &&
					vcplayerptr(i)->callsign == their.callsign))
				return;
			/* Never let a bare callsign+address match overwrite a retained
			 * slot that belongs to a verified session/account; only that
			 * identity may reclaim it. */
			if (multi_rejoin::has_verified_identity(slots[i].id))
				continue;
			if (vcplayerptr(i)->callsign == their.callsign)
				player_num = i;
		}
	}

	if (player_num == UINT_MAX)
	{
		// Player is new to this game

		if ((Netgame.game_flag & netgame_rule_flags::closed) != netgame_rule_flags::None)
		{
			// Slots are open but game is closed
			multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::closed);
			return;
		}
		/* The host refuses newcomers once the round is actually live.  A
		 * player whose retained slot was reclaimed by its identity above is
		 * already past this point, so a disconnect/reconnect still works.  A
		 * player the host admitted to a staging lobby before the round began
		 * may complete that first join after the first player spawned.
		 * Network_status is already `playing` during a dedicated server's
		 * waiting-for-players handoff, so a dedicated build tracks the real
		 * round state separately. */
		const bool match_live = DXX_DEDICATED
			? UDP_match_live
			: Network_status == network_state::playing;
		if (!multi_rejoin::join_in_progress_allows(UDP_allow_join_in_progress,
			match_live, false, join_roster_contains(requester)))
		{
			multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::closed);
			return;
		}
		/* Reuse a pruned slot before extending the roster, so a public server
		 * does not accumulate empty holes. */
		if (const auto reuse = multi_rejoin::first_free_slot(slots))
		{
			player_num = reuse;
			network_player_added = Network_player_added::_1;
		}
		else if (N_players < std::min<unsigned>(Netgame.max_numplayers, multi_max_netgame_slots(Netgame)))
		{
			// Add player in an open slot, game not full yet

			player_num = N_players;
			network_player_added = Network_player_added::_1;
		}
		else
		{
			// Slots are full but game is open, see if anyone is
			// disconnected and replace the oldest player with this new one
		
			int oldest_player = -1;
			fix64 oldest_time = timer_query();
			int activeplayers{0};

			Assert(N_players == Netgame.max_numplayers);

			range_for (auto &i, partial_const_range(Netgame.players, Netgame.numplayers))
				if (i.connected != player_connection_status::disconnected)
					activeplayers++;

			if (activeplayers == Netgame.max_numplayers)
			{
				// Game is full.
				multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::full);
				return;
			}

			for (unsigned i = 0; i < N_players; i++)
			{
				if (vcplayerptr(i)->connected == player_connection_status::disconnected && Netgame.players[i].LastPacketTime < oldest_time)
				{
					oldest_time = Netgame.players[i].LastPacketTime;
					oldest_player = i;
				}
			}

			if (oldest_player == -1)
			{
				// Everyone is still connected 
				multi::udp::dispatch->kick_player(udp_addr, kick_player_reason::full);
				return;
			}
			else
			{
				// Found a slot!

				player_num = oldest_player;
				network_player_added = Network_player_added::_1;
			}
		}
	}
	else
	{
		// Player is reconnecting
		
		auto &plr = *vmplayerptr(player_num);
		if (plr.connected != player_connection_status::disconnected &&
			!(DXX_DEDICATED && plr.connected == player_connection_status::waiting))
		{
			return;
		}

		/* The retained slot now belongs to this connection.  Refresh the
		 * address, peer and identity so subsequent packets route here, but
		 * leave the player object and its statistics untouched. */
		plr.callsign = their.callsign;
		plr.vacated = false;
		Netgame.players[player_num].callsign = their.callsign;
		Netgame.players[player_num].protocol.udp.addr = udp_addr;
		Netgame.players[player_num].identity = requester.session;
		Netgame.players[player_num].account = requester.account;
		Netgame.players[player_num].rank = their.rank;
		Netgame.players[player_num].LastPacketTime = timer_query();
		::dcx::dedicated_gateway_player[player_num] = UDP_CurrentReceivePeer;
		UDP_disconnected_at[player_num] = 0;

		if (Newdemo_state == ND_STATE_RECORDING)
			newdemo_record_multi_reconnect(player_num);

		digi_play_sample(sound_effect::SOUND_HUD_MESSAGE, F1_0);

		const auto &&rankstr = GetRankStringWithSpace(Netgame.players[player_num].rank);
		HUD_init_message(HM_MULTI, "%s%s'%s' %s", rankstr.first, rankstr.second, static_cast<const char *>(plr.callsign), TXT_REJOIN);

		multi_send_score();

		net_udp_noloss_clear_mdata_trace(player_num);
	}

	auto &obj = *vmobjptr(vcplayerptr(player_num)->objnum);
	auto &player_info = obj.ctype.player_info;
	/* A reclaiming player keeps their kill-goal progress; only a brand-new
	 * player (including one reusing a pruned slot) starts at zero. */
	const bool reclaimed_slot = network_player_added == Network_player_added::_0;
	if (multi_rejoin::activation_resets_kill_goal(reclaimed_slot))
		player_info.KillGoalCount = 0;

	// Send updated Objects data to the new/returning player

	UDP_sync_player = UDP_sequence_syncplayer_packet(player_num, their.rank, their.callsign, udp_addr, UDP_CurrentReceivePeer);
	Network_send_objects = 1;
	Network_send_objnum = -1;
	Netgame.players[player_num].LastPacketTime = timer_query();
	UDP_sync_deadline = timer_query() + 15 * F1_0;

	net_udp_send_objects(network_player_added);
}
}

namespace dsx {
namespace multi {
namespace udp {
int dispatch_table::objnum_is_past(const objnum_t objnum) const
{
	// determine whether or not a given object number has already been sent
	// to a re-joining player.
	
	int player_num = UDP_sync_player.player_num;
	int obj_mode = !((object_owner[objnum] == -1) || (object_owner[objnum] == player_num));

	if (!Network_send_objects)
		return 0; // We're not sending objects to a new player

	if (obj_mode > Network_send_object_mode)
		return 0;
	else if (obj_mode < Network_send_object_mode)
		return 1;
	else if (objnum < Network_send_objnum)
		return 1;
	else
		return 0;
}

}
}

namespace {

class rejoin_mdata_batch
{
	std::array<uint8_t, UPID_MDATA_BUF_SIZE> bytes;
	std::size_t size = 0;
	const playernum_t player;

public:
	explicit rejoin_mdata_batch(const playernum_t player) : player(player) {}

	bool append(const std::span<const uint8_t> command)
	{
		if (command.size() > bytes.size() - size)
			return false;
		std::ranges::copy(command, bytes.begin() + size);
		size += command.size();
		return true;
	}
	void flush()
	{
		if (size)
			multi::udp::dispatch->send_data_direct(std::span{bytes}.first(std::exchange(size, 0)), player, 1);
	}
	template <std::size_t Size>
	void add(const std::array<uint8_t, Size> &command)
	{
		static_assert(Size <= UPID_MDATA_BUF_SIZE);
		if (!append(command))
		{
			flush();
			append(command);
		}
	}
};

static void net_udp_send_door_updates(const playernum_t pnum)
{
	rejoin_mdata_batch batch{pnum};
	range_for (const auto &&p, LevelUniqueWallSubsystemState.Walls.vcptridx)
	{
		const auto &w = *p;
		if ((w.type == WALL_DOOR && (w.state == wall_state::opening || w.state == wall_state::waiting
#if DXX_BUILD_DESCENT == 2
			|| w.state == wall_state::open
#endif
			)) || (w.type == WALL_BLASTABLE && +(w.flags & wall_flag::blasted)))
			batch.add(multi_build_door_open(w.segnum, w.sidenum, w.flags));
		else if (w.type == WALL_BLASTABLE && w.hps != WALL_HPS)
			batch.add(multi_build_hostage_door_status(p));
#if DXX_BUILD_DESCENT == 2
		else
			batch.add(multi_build_wall_status(p, w.type, w.flags, w.state));
#endif
	}
	batch.flush();
}
}

}

namespace {
static void net_udp_process_monitor_vector(uint32_t vector)
{
	auto &Effects = LevelUniqueEffectsClipState.Effects;
	auto &TmapInfo = LevelUniqueTmapInfoState.TmapInfo;
	if (!vector)
		return;
	range_for (unique_segment &seg, vmsegptr)
	{
		range_for (auto &j, seg.sides)
		{
			const auto tm = j.tmap_num2;
			if (tm == texture2_value::None)
				continue;
			const auto opt_eclip_num{Effects.valid_index(TmapInfo[get_texture_index(tm)].eclip_num)};
			if (!opt_eclip_num)
				continue;
			const auto bm{Effects[*opt_eclip_num].dest_bm_num};
			if (bm >= Textures.size())
				continue;
			{
				if (vector & 1)
				{
					j.tmap_num2 = build_texture2_value(bm, get_texture_rotation_high(tm));
				}
				if (!(vector >>= 1))
					return;
			}
		}
	}
}

class blown_bitmap_array
{
	typedef int T;
	using array_t = std::array<T, 32>;
	typedef array_t::const_iterator const_iterator;
	array_t a;
	array_t::iterator e = a.begin();
public:
	bool exists(T t) const
	{
		const_iterator ce = e;
		return std::find(a.begin(), ce, t) != ce;
	}
	void insert_unique(T t)
	{
		if (exists(t))
			return;
		if (e == a.end())
		{
			LevelError("too many blown bitmaps; ignoring bitmap %i.", t);
			return;
		}
		*e = t;
		++e;
	}
};

static unsigned net_udp_create_monitor_vector(void)
{
	auto &Effects = LevelUniqueEffectsClipState.Effects;
	auto &TmapInfo = LevelUniqueTmapInfoState.TmapInfo;
	blown_bitmap_array blown_bitmaps;
	constexpr size_t max_textures = Textures.size();
	range_for (auto &i, partial_const_range(Effects, Num_effects))
	{
		if (i.dest_bm_num < max_textures)
		{
			blown_bitmaps.insert_unique(i.dest_bm_num);
		}
	}
	unsigned monitor_num{0};
	unsigned vector{0};
	range_for (const auto &&seg, vcsegptridx)
	{
		range_for (auto &j, seg->unique_segment::sides)
		{
			const auto tm2 = j.tmap_num2;
			if (tm2 == texture2_value::None)
				continue;
			const auto masked_tm2 = get_texture_index(tm2);
			const auto ec{TmapInfo[masked_tm2].eclip_num};
			const auto opt_eclip_num{Effects.valid_index(ec)};
			{
				if (opt_eclip_num &&
					Effects[*opt_eclip_num].dest_bm_num != texture_index{UINT16_MAX})
				{
				}
				else if (blown_bitmaps.exists(masked_tm2))
				{
					if (monitor_num >= 8 * sizeof(vector))
					{
						LevelError("too many blown monitors; ignoring segment %hu.", seg.get_unchecked_index());
						return vector;
					}
							vector |= (1 << monitor_num);
				}
				else
					continue;
				monitor_num++;
			}
		}
	}
	return(vector);
}

static void net_udp_cancel_resync()
{
	Network_send_objects = 0;
	Network_sending_extras = 0;
	Network_rejoined = 0;
	VerifyPlayerJoined = -1;
	Player_joining_extras = -1;
	Network_send_objnum = -1;
	UDP_sync_deadline = 0;
}

}

namespace dsx {
namespace {

// Send one paced block of a join snapshot. The caller sends final sync.
static bool net_udp_send_object_block(const UDP_sequence_syncplayer_packet &joining,
	int &next_object, int &object_mode, int &object_count)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	const auto player_num = joining.player_num;
	unsigned obj_count_frame = 0;
	Assert(player_num < Netgame.max_numplayers);

	std::array<uint8_t, UPID_MAX_SIZE> object_buffer{{
		underlying_value(upid::object_data)
	}};
	std::size_t loc = 5;

	if (next_object == -1)
	{
		object_count = 0;
		object_mode = 0;
		PUT_INTEL_INT(&object_buffer[loc], -1);                       loc += 4;
		object_buffer[loc] = player_num;                            loc += 1;
		/* Placeholder for remote_objnum, not used here */          loc += 4;
		next_object = 0;
		obj_count_frame = 1;
	}
	
	objnum_t i;
	for (i = next_object; i <= Highest_object_index; i++)
	{
		const auto &&objp = vmobjptr(i);
		if ((objp->type != object_type::OBJ_POWERUP) && (objp->type != object_type::OBJ_PLAYER) &&
				(objp->type != object_type::OBJ_CNTRLCEN) && (objp->type != object_type::OBJ_GHOST) &&
				(objp->type != object_type::OBJ_ROBOT) && (objp->type != object_type::OBJ_HOSTAGE)
#if DXX_BUILD_DESCENT == 2
				&& !(objp->type == object_type::OBJ_WEAPON && get_weapon_id(objp) == weapon_id_type::PMINE_ID)
#endif
				)
			continue;
		if (objp->type == object_type::OBJ_GHOST &&
			(!udp_packet::valid_player(objp->id, NumNetPlayerPositions) || vcplayerptr(objp->id)->objnum != i))
			continue;
		if ((object_mode == 0) && ((object_owner[i] != -1) && (object_owner[i] != player_num)))
			continue;
		if ((object_mode == 1) && ((object_owner[i] == -1) || (object_owner[i] == player_num)))
			continue;

		if ( loc + sizeof(object_rw) + 9 > UPID_MAX_SIZE-1 )
			break; // Not enough room for another object

		obj_count_frame++;
		object_count++;

		const auto &&[owner, remote_objnum] = objnum_local_to_remote(i);
		Assert(owner == object_owner[i]);

		PUT_INTEL_INT(&object_buffer[loc], i);                        loc += 4;
		object_buffer[loc] = owner;                                 loc += 1;
		PUT_INTEL_INT(&object_buffer[loc], remote_objnum);            loc += 4;
		// use object_rw to send objects for now. if object sometime contains some day contains something useful the client should know about, we should use it. but by now it's also easier to use object_rw because then we also do not need fix64 timer values.
		multi_object_to_object_rw(vmobjptr(i), reinterpret_cast<object_rw *>(&object_buffer[loc]));
		loc += sizeof(object_rw);
	}

	if (obj_count_frame) // Send any objects we've buffered
	{
		next_object = i;
		PUT_INTEL_INT(&object_buffer[1], obj_count_frame);

		Assert(loc <= UPID_MAX_SIZE);

		dxx_sendto(std::span(object_buffer).first(loc), joining.udp_addr);
	}

	if (i > Highest_object_index)
	{
		if (object_mode == 0)
		{
			next_object = 0;
			object_mode = 1; // go to next mode
		}
		else 
		{
			Assert(object_mode == 1);

			// Send count so other side can make sure he got them all
			object_buffer[0] = underlying_value(upid::object_data);
			PUT_INTEL_INT(&object_buffer[1], 1);
			PUT_INTEL_INT(&object_buffer[5], udp_packet::object_checksum_marker);
			object_buffer[9] = player_num;
			PUT_INTEL_INT(&object_buffer[10], object_count);
			dxx_sendto(std::span(object_buffer).first<14>(), joining.udp_addr);

			return true;
		}
	}
	return false;
}

void net_udp_send_objects(const Network_player_added network_player_added)
{
	static int object_count = 0;
	static fix64 last_send_time = 0;
	const auto now = timer_query();
	if (last_send_time + UDP_JOIN_SEND_INTERVAL > now)
		return;
	last_send_time = now;

	Assert(Network_send_objects != 0);
	if (Network_status == network_state::endlevel || LevelUniqueObjectState.ControlCenterState.Control_center_destroyed)
	{
		multi::udp::dispatch->kick_player(UDP_sync_player.udp_addr, kick_player_reason::endlevel);
		net_udp_cancel_resync();
		return;
	}
	if (!net_udp_send_object_block(UDP_sync_player, Network_send_objnum, Network_send_object_mode, object_count))
		return;
	net_udp_send_rejoin_sync(network_player_added, UDP_sync_player.player_num);
	Network_send_objnum = -1;
	Network_send_objects = 0;
#if DXX_BUILD_DESCENT == 1
	Network_sending_extras = 4;
#elif DXX_BUILD_DESCENT == 2
	Network_sending_extras = 9;
	UDP_sync_light_segment = 0;
#endif
	VerifyPlayerJoined = Player_joining_extras = UDP_sync_player.player_num;
	UDP_sync_deadline = now + UDP_TIMEOUT;
}

}
}

namespace {

static int net_udp_verify_objects(int remote, int local)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	int nplayers{0};

	if ((remote-local) > 10)
		return(2);

	for (auto &obj : vcobjptr)
	{
		if (obj.type == object_type::OBJ_PLAYER || obj.type == object_type::OBJ_GHOST)
			nplayers++;
	}

	if (Netgame.max_numplayers<=nplayers)
		return(0);

	return(1);
}

enum class rejoin_object_phase : uint8_t
{
	waiting,
	fixed_slots,
	allocated_slots,
	complete,
};

static rejoin_object_phase rejoin_objects;
static unsigned rejoin_player, rejoin_object_count;

static void net_udp_read_object_packet(const d_level_shared_robot_info_state &LevelSharedRobotInfoState, const std::span<const uint8_t> data, const _sockaddr &sender_addr)
{
	if (Netgame.players[0].protocol.udp.addr != sender_addr)
		return;

	udp_packet::reader input(data);
	if (input.u8() != underlying_value(upid::object_data))
		return;
	const auto count = input.le32();
	constexpr auto max_entries = 1 + (UPID_MAX_SIZE - 5) / (udp_packet::object_header_size + sizeof(object_rw));
	struct decoded_entry
	{
		udp_packet::object_entry header;
		object_rw wire;
	};
	std::array<decoded_entry, max_entries> entries;
	if (!count || count > entries.size())
		return;

	const auto packet_entries = std::span{entries}.first(count);
	const auto &Robot_info = LevelSharedRobotInfoState.Robot_info;
	const auto &models = LevelSharedPolygonModelState.Polygon_models;
	const udp_rejoin::level_limits limits{
		Segments.get_count(), NumNetPlayerPositions,
		std::min<unsigned>(LevelSharedRobotInfoState.N_robot_types, Robot_info.size()),
		std::min<unsigned>(N_powerup_types, MAX_POWERUP_TYPES),
		std::span{models}.first(std::min<std::size_t>(LevelSharedPolygonModelState.N_polygon_models, models.size())),
#if DXX_BUILD_DESCENT == 1
		// D1 retail PIGs can declare zero clips while storing the full table.
		// The decoder checks each referenced clip's frame bounds.
		std::span{Vclip},
#else
		std::span{Vclip}.first(std::min<std::size_t>(Num_vclips, Vclip.size())),
		std::min<unsigned>(Num_reactors, Reactors.size()), N_weapon_types,
#endif
	};
	const auto player_slots = partial_const_range(Players, NumNetPlayerPositions);
	auto phase = rejoin_objects;
	auto player = rejoin_player;
	auto object_count = rejoin_object_count;
	for (auto &record : packet_entries)
	{
		const auto entry = udp_packet::read_object_entry(input, Netgame.max_numplayers, sizeof(object_rw));
		if (!entry)
			return;
		record.header = *entry;
		if (entry->number == udp_packet::object_reset_marker)
		{
			if (&record != packet_entries.data() || entry->owner >= NumNetPlayerPositions)
				return;
			phase = rejoin_object_phase::fixed_slots;
			player = entry->owner;
			object_count = 0;
			continue;
		}
		if (phase == rejoin_object_phase::waiting || phase == rejoin_object_phase::complete)
			return;
		if (entry->number == udp_packet::object_checksum_marker)
		{
			if (count != 1 || entry->owner != player)
				return;
			phase = rejoin_object_phase::complete;
			continue;
		}

		const bool fixed_slot = entry->owner == player || entry->owner == UINT8_MAX;
		/* The spectator image mixes owned objects (allocated phase) with
		 * unowned fixed-slot objects, unlike the two-pass join stream. */
		if (fixed_slot && phase != rejoin_object_phase::fixed_slots && !UDP_requested_spectator)
			return;
		if (!fixed_slot)
			phase = rejoin_object_phase::allocated_slots;
		if (++object_count > MAX_OBJECTS)
			return;
		if (!udp_rejoin::decode_object(entry->payload, limits, record.wire))
			return;
		const auto type = object_type{record.wire.type};
		if (type == object_type::OBJ_PLAYER || type == object_type::OBJ_GHOST)
		{
			if (entry->owner != UINT8_MAX || entry->remote_number != vcplayerptr(record.wire.id)->objnum)
				return;
		}
		else if (fixed_slot && std::ranges::any_of(player_slots, [&entry](const auto &p) { return p.objnum == entry->remote_number; }))
			return;
		if (type == object_type::OBJ_ROBOT && (record.wire.ctype.ai_info.flags[8] < 0 ||
			!udp_packet::valid_player(record.wire.ctype.ai_info.flags[8], Netgame.max_numplayers) ||
			std::cmp_equal(record.wire.ctype.ai_info.flags[8], player)))
		{
			record.wire.ctype.ai_info.flags[8] = -1;
			record.wire.ctype.ai_info.flags[9] = 0;
		}
	}
	if (!input.done())
		return;

	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptridx = Objects.vmptridx;
	for (const auto &record : packet_entries)
	{
		const auto &entry = record.header;
		if (entry.number == udp_packet::object_reset_marker)
		{
			init_objects();
			reset_network_objects();
			Network_rejoined = 1;
			/* A spectator keeps its join-time placeholder number (slot 1) until
			 * the final sync.  Switching to the reset marker's virtual host
			 * slot early would make multi_i_am_master() true and cause the
			 * remaining snapshot packets to be discarded as host-local. */
			if (!UDP_requested_spectator)
				change_playernum_to(entry.owner);
			rejoin_objects = rejoin_object_phase::fixed_slots;
			continue;
		}

		const bool checksum = entry.number == udp_packet::object_checksum_marker;
		const bool fixed_slot = entry.owner == player || entry.owner == UINT8_MAX;
		/* The spectator image must survive the checksum boundary. */
		if (!UDP_requested_spectator && (checksum || !fixed_slot) && rejoin_objects == rejoin_object_phase::fixed_slots)
		{
			special_reset_objects(LevelUniqueObjectState, Robot_info);
			rejoin_objects = rejoin_object_phase::allocated_slots;
		}
		if (checksum)
		{
			/* The spectator snapshot is a full read-only image and does not
			 * carry the playable-slot accounting that this check expects. */
			if (!UDP_requested_spectator && net_udp_verify_objects(entry.remote_number, object_count))
			{
				Network_status = network_state::menu;
				nm_messagebox_str(menu_title{nullptr}, nm_messagebox_tie(TXT_OK), menu_subtitle{TXT_NET_SYNC_FAILED});
				return;
			}
			continue;
		}

		const auto objnum = fixed_slot ? objnum_t{static_cast<objnum_t>(entry.remote_number)} : obj_allocate(LevelUniqueObjectState).get_unchecked_index();
		if (objnum == object_none)
			continue;
		const auto obj = vmobjptridx(objnum);
		if (obj->type != object_type::OBJ_NONE)
			obj_unlink(Objects.vmptr, Segments.vmptr, obj);
		multi_object_rw_to_object(&record.wire, obj);
		obj_link_unchecked(Objects.vmptr, obj, Segments.vmptridx(obj->segnum));
		if (entry.owner == player)
			map_objnum_local_to_local(objnum);
		else if (entry.owner != UINT8_MAX)
			map_objnum_local_to_remote(objnum, entry.remote_number, entry.owner);
		else
			object_owner[objnum] = -1;
	}
	rejoin_objects = phase;
	rejoin_player = player;
	rejoin_object_count = object_count;
}

}

namespace dsx {
namespace {

/* Two ships at starts closer than this would overlap: a ship's radius, padded
 * a quarter so that "not overlapping" leaves a visible gap.  Level starts that
 * the engine generated to reach the player count are displaced only a few
 * units from a real start, so index inequality does not imply separation.
 */
fix net_udp_start_clearance(const unsigned slot)
{
	const auto &vcobjptr = LevelUniqueObjectState.Objects.vcptr;
	fix size = F1_0 * 4;
	if (slot < MAX_PLAYERS)
		size = std::max(size, vcobjptr(vcplayerptr(slot)->objnum)->size);
	return size + size / 4;
}

bool net_udp_starts_conflict(const unsigned a, const unsigned b, const fix clearance)
{
	return a == b || (a < Player_init.size() && b < Player_init.size() &&
		start_assign::ships_overlap(Player_init[a].pos, Player_init[b].pos, clearance));
}

/* The server owns every pilot's first spawn of a level.  A start is handed to
 * the slot when it is admitted (match start, late join, rejoin, next level) and
 * sent to that client in the sync data, in Netgame.locations[slot].  The start
 * is one that no live ship is on and that no other not-yet-spawned pilot holds,
 * judged by position so that a displaced extra start beside a taken one does
 * not count as free.  The client always obeys it.  Cooperative games keep
 * sequential starts.
 */
void net_udp_assign_first_start(const unsigned slot)
{
	if (+(Game_mode & GM_MULTI_COOP) || slot >= Netgame.locations.size() || slot >= MAX_PLAYERS || !NumNetPlayerPositions)
		return;
	/* A claim lapses once its pilot spawned (Network_start_claimed is cleared
	 * by the reappear message), or if that pilot never does. */
	constexpr fix64 claim_lifetime{20 * F1_0};
	const auto now = timer_query();
	const auto limit = std::min<unsigned>(N_players, MAX_PLAYERS);
	std::array<bool, MAX_PLAYERS> claimed{};
	for (unsigned k = 0; k != limit; ++k)
		claimed[k] = k != slot && Network_start_claimed[k] && now - UDP_start_claim_time[k] < claim_lifetime &&
			vcplayerptr(k)->connected != player_connection_status::disconnected;
	const auto &vcobjptr = LevelUniqueObjectState.Objects.vcptr;
	const fix clearance = net_udp_start_clearance(slot);
	const auto occupied = [&](const unsigned s) {
		const auto &site = Player_init[s].pos;
		for (unsigned k = 0; k != limit; ++k)
		{
			if (k == slot || claimed[k])
				continue;
			const auto status = vcplayerptr(k)->connected;
			if (status == player_connection_status::disconnected || status == player_connection_status::dedicated_host)
				continue;
			const auto &o = *vcobjptr(vcplayerptr(k)->objnum);
			if (o.type == object_type::OBJ_PLAYER && start_assign::ships_overlap(o.pos, site, clearance))
				return true;
		}
		return false;
	};
	const auto conflict = [clearance](const unsigned a, const unsigned b) {
		return net_udp_starts_conflict(a, b, clearance);
	};
	std::minstd_rand rng(static_cast<unsigned>(now) + slot);
	const auto locations = std::span<const uint32_t>(Netgame.locations).first(std::min<std::size_t>(Netgame.locations.size(), MAX_PLAYERS));
	const auto start = start_assign::choose_start(locations, claimed, slot, multi_has_dedicated_host(Netgame) ? 1u : 0u,
		std::min<unsigned>(NumNetPlayerPositions, Player_init.size()), occupied, conflict, rng);
	Netgame.locations[slot] = start;
	Network_start_claimed[slot] = true;
	UDP_start_claim_time[slot] = now;
}

void net_udp_send_rejoin_sync(const Network_player_added network_player_added, const unsigned player_num)
{
	auto &LevelUniqueControlCenterState = LevelUniqueObjectState.ControlCenterState;
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	vmplayerptr(player_num)->connected = player_connection_status::playing;	// connect the new guy
	Netgame.players[player_num].LastPacketTime = timer_query();

	if (Network_status == network_state::endlevel || LevelUniqueControlCenterState.Control_center_destroyed)
	{
		// Endlevel started before we finished sending the goods, we'll
		// have to stop and try again after the level.

		multi::udp::dispatch->kick_player(UDP_sync_player.udp_addr, kick_player_reason::endlevel);

		Network_send_objects = 0; 
		Network_sending_extras=0;
		return;
	}

	/* A reclaimed retained slot never passes through net_udp_new_player, so the
	 * per-round latch is set here for every successfully synced player. */
	dedicated_round_had_player = true;

	if (network_player_added != Network_player_added::_0)
	{
		const UDP_sequence_addplayer_packet add(UDP_sync_player.rank, UDP_sync_player.callsign, UDP_sync_player.player_num);
		net_udp_new_player(add, UDP_sync_player.udp_addr);

		for (unsigned i = 0; i < N_players; ++i)
		{
			if (i != player_num && i != Player_num && vcplayerptr(i)->connected != player_connection_status::disconnected)
				net_udp_send_sequence_packet(add, Netgame.players[i].protocol.udp.addr);
		}
	}

	// The server picks this pilot's first spawn; the sync data carries it
	net_udp_assign_first_start(player_num);

	// Send sync packet to the new guy

	net_udp_update_netgame();

	// Fill in the kill list
	Netgame.kills = kill_matrix;
	for (unsigned j = 0; j < (DXX_DEDICATED ? N_players : MAX_PLAYERS); ++j)
	{
		auto &objp = *vcobjptr(vcplayerptr(j)->objnum);
		auto &player_info = objp.ctype.player_info;
		Netgame.killed[j] = player_info.net_killed_total;
		Netgame.player_kills[j] = player_info.net_kills_total;
		Netgame.player_score[j] = player_info.mission.score;
	}

	Netgame.level_time = get_local_player().time_level;
	Netgame.monitor_vector = net_udp_create_monitor_vector();

	net_udp_send_game_info(UDP_sync_player.udp_addr, &UDP_sync_player.udp_addr, upid::sync);

	if (network_player_added == Network_player_added::_0)
	{
#if DXX_DEDICATED
		/* The reclaimed slot's owner resumes their match record. */
		dedicated_admin_participant_resumed(player_num);
#endif
		/* A reconnecting player reuses a retained slot, so no addplayer
		 * packet announces them.  Push the roster so other clients learn the
		 * reclaimer's (possibly changed) callsign and reactivate the slot. */
		net_udp_send_netgame_update();
	}

	return;
}

template <upid id>
[[nodiscard]]
static game_info_request_result net_udp_check_game_info_request(const upid_rspan<id> data)
{
	if (memcmp(&data[1], UDP_REQ_ID, 4))
		return game_info_request_result::id_mismatch;
	return net_udp_check_game_info_request(data, std::integral_constant<upid, id>());
}

}
}

namespace {

static void net_udp_resend_sync_due_to_packet_loss(const _sockaddr &address)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	if (!multi_i_am_master())
		return;

	net_udp_update_netgame();

	// Fill in the kill list
	Netgame.kills = kill_matrix;
	for (unsigned j = 0; j < (DXX_DEDICATED ? N_players : MAX_PLAYERS); ++j)
	{
		auto &objp = *vcobjptr(vcplayerptr(j)->objnum);
		auto &player_info = objp.ctype.player_info;
		Netgame.killed[j] = player_info.net_killed_total;
		Netgame.player_kills[j] = player_info.net_kills_total;
		Netgame.player_score[j] = player_info.mission.score;
	}

	Netgame.level_time = get_local_player().time_level;
	Netgame.monitor_vector = net_udp_create_monitor_vector();

	net_udp_send_game_info(address, &address, upid::sync);
}

#if DXX_DEDICATED
static void net_udp_tick_start_hold(const fix64 now)
{
	if (!UDP_start_hold.active())
		return;
	UDP_start_hold.start(now);
	if (!UDP_start_snapshot)
	{
		net_udp_remove_held_start_join([&](const auto &join) { return now - join.last_request > UDP_TIMEOUT; });
		if (!UDP_start_hold.ready(now))
			return;
		// This is the initial level: no player slots have been admitted.
		Assert(N_players == 1);
		uint8_t slot = 1;
		for (auto &join : UDP_held_start_joins)
			join.player.player_num = slot++;
		UDP_start_snapshot = true;
	}
	if (now < UDP_start_snapshot_next)
		return;
	UDP_start_snapshot_next = now + UDP_JOIN_SEND_INTERVAL;

	bool complete = true;
	for (auto &join : UDP_held_start_joins)
	{
		if (!join.snapshot_complete)
			join.snapshot_complete = net_udp_send_object_block(join.player, join.next_object, join.object_mode, join.object_count);
		complete &= join.snapshot_complete;
	}
	if (!complete)
		return;

	// Publish the whole roster before any final sync. No game simulation runs
	// during snapshot transfer, so initial joins need no live-world extras.
	for (const auto &join : UDP_held_start_joins)
	{
		const auto &p = join.player;
		// A close during snapshot preparation can leave a reserved slot empty.
		while (N_players < p.player_num)
		{
			vmplayerptr(N_players)->connected = player_connection_status::disconnected;
			vmplayerptr(N_players)->vacated = true;
			++N_players;
		}
		UDP_sync_player = p;
		net_udp_new_player(UDP_sequence_addplayer_packet(p.rank, p.callsign, p.player_num), p.udp_addr);
		Netgame.players[p.player_num].LastPacketTime = now;
		net_udp_assign_first_start(p.player_num);
		UDP_start_sync_pending[p.player_num] = true;
	}
	for (const auto &join : UDP_held_start_joins)
		net_udp_resend_sync_due_to_packet_loss(join.player.udp_addr);
	UDP_sync_player = {};
	UDP_start_sync_retry = now + F1_0;
	UDP_held_start_joins.clear();
	UDP_start_snapshot = false;
	UDP_start_hold.release();
}
#endif

static void net_udp_add_player(const UDP_sequence_request_packet &p, const struct _sockaddr &udp_addr)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	range_for (auto &i, partial_range(Netgame.players, N_players))
	{
		if (i.protocol.udp.addr == udp_addr)
		{
			i.LastPacketTime = timer_query();
			return;		// already got them
		}
	}

	if ( N_players >= MAX_PLAYERS )
	{
		return;		// too many of em
	}

	Netgame.players[N_players].callsign = p.callsign;
	dedicated_match_had_player = dedicated_round_had_player = true;
	::dcx::dedicated_gateway_player[N_players] = ::dcx::UDP_CurrentReceivePeer;
	Netgame.players[N_players].protocol.udp.addr = udp_addr;
	Netgame.players[N_players].identity = UDP_Transport.mux.identity_of(::dcx::UDP_CurrentReceivePeer);
	Netgame.players[N_players].account = UDP_Transport.mux.account_of(::dcx::UDP_CurrentReceivePeer);
	UDP_disconnected_at[N_players] = 0;
	vmplayerptr(N_players)->vacated = false;
	Netgame.players[N_players].rank = p.rank;
	Netgame.players[N_players].connected = player_connection_status::playing;
	auto &obj = *vmobjptr(vcplayerptr(N_players)->objnum);
	auto &player_info = obj.ctype.player_info;
	player_info.KillGoalCount = 0;
	vmplayerptr(N_players)->connected = player_connection_status::playing;
	Netgame.players[N_players].LastPacketTime = timer_query();
	N_players++;
	Netgame.numplayers = N_players;

	net_udp_send_netgame_update();
}

// One of the players decided not to join the game

static void net_udp_remove_player(const struct _sockaddr &udp_addr)
{
	const auto &&ngp_range = partial_range(Netgame.players, N_players);
	for (auto &&iter = ngp_range.begin(), &&end = ngp_range.end(); iter != end; ++iter)
	{
		auto &ngp = *iter;
		if (ngp.protocol.udp.addr != udp_addr)
			continue;
		std::move(std::next(iter), end, iter);
		--N_players;
		Netgame.numplayers = N_players;
		net_udp_send_netgame_update();
		return;
	}
}

}

namespace {

void net_udp_send_dump(const _sockaddr &dump_addr, const kick_player_reason why)
{
	const std::array<uint8_t, upid_length<upid::dump>> buf{{
		underlying_value(upid::dump),
		underlying_value(why)
	}};
	dxx_sendto(buf, dump_addr);
}

}

namespace dsx {
namespace multi {
namespace udp {
void dispatch_table::kick_player(const _sockaddr &dump_addr, kick_player_reason why) const
{
	net_udp_send_dump(dump_addr, why);
	if (multi_i_am_master())
		for (playernum_t i = 1; i < N_players; i++)
			if (dump_addr == Netgame.players[i].protocol.udp.addr)
				multi_disconnect_player(i);
}
}
}

namespace {

void net_udp_update_netgame()
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	// Update the netgame struct with current game variables
	Netgame.numconnected=0;
	range_for (auto &i, partial_const_range(Players, N_players))
		if (i.connected != player_connection_status::disconnected &&
			!(DXX_DEDICATED && i.connected == player_connection_status::waiting))
			Netgame.numconnected++;

#if DXX_BUILD_DESCENT == 2
// This is great: D2 1.0 and 1.1 ignore upper part of the game_flags field of
//	the lite_info struct when you're sitting on the join netgame screen.  We can
//	"sneak" Hoard information into this field.  This is better than sending 
//	another packet that could be lost in transit.

	if (HoardEquipped() != hoard_availability_state::Missing)
	{
		const auto is_hoard_game{game_mode_hoard(Game_mode)};
		const auto game_flag_no_hoard{Netgame.game_flag & ~(netgame_rule_flags::hoard | netgame_rule_flags::team_hoard)};
		Netgame.game_flag = is_hoard_game
			? (
				+(Game_mode & GM_TEAM)
				? (game_flag_no_hoard | netgame_rule_flags::hoard | netgame_rule_flags::team_hoard)
				: (game_flag_no_hoard | netgame_rule_flags::hoard)
			)
			: game_flag_no_hoard;
	}
#endif
	if (Network_status == network_state::starting)
		return;

	Netgame.numplayers = N_players;
	Netgame.game_status = Network_status;

	Netgame.kills = kill_matrix;
	for (unsigned i = 0; i < MAX_PLAYERS; ++i) 
	{
		auto &plr = *vcplayerptr(i);
		Netgame.players[i].connected = DXX_DEDICATED && plr.connected == player_connection_status::waiting
			? player_connection_status::disconnected : plr.connected;
		if (DXX_DEDICATED && i >= NumNetPlayerPositions)
			continue;
		auto &objp = *vcobjptr(plr.objnum);
		auto &player_info = objp.ctype.player_info;
		Netgame.killed[i] = player_info.net_killed_total;
		Netgame.player_kills[i] = player_info.net_kills_total;
#if DXX_BUILD_DESCENT == 2
		Netgame.player_score[i] = player_info.mission.score;
#endif
		Netgame.net_player_flags[i] = player_info.powerup_flags;
	}
	Netgame.team_kills = team_kills;
	Netgame.levelnum = Current_level_num;
}

}

namespace multi {
namespace udp {
/* Send an updated endlevel status to everyone (if we are host) or host (if we are client)  */
void dispatch_table::send_endlevel_packet() const
{
	if (!UDP_Transport.active())
		return;

	auto &LevelUniqueControlCenterState = LevelUniqueObjectState.ControlCenterState;
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vcobjptr = Objects.vcptr;
	auto &vmobjptr = Objects.vmptr;
	std::size_t len{0};

	if (multi_i_am_master())
	{
		std::array<uint8_t, udp_packet::endlevel_host_size> buf;
		buf[len] = underlying_value(upid::endlevel_h);											len++;
		buf[len] = LevelUniqueControlCenterState.Countdown_seconds_left;				len++;

		for (unsigned i = 0; i < MAX_PLAYERS; ++i)
		{
			const auto &player = *vcplayerptr(i);
			const auto player_info = DXX_DEDICATED && i >= N_players
				? nullptr : &vcobjptr(player.objnum)->ctype.player_info;
			buf[len++] = underlying_value(player.connected);
			PUT_INTEL_SHORT(&buf[len], player_info ? player_info->net_kills_total : int16_t{0});
			len += 2;
			PUT_INTEL_SHORT(&buf[len], player_info ? player_info->net_killed_total : int16_t{0});
			len += 2;
		}

		range_for (auto &i, kill_matrix)
		{
			range_for (auto &j, i)
			{
				PUT_INTEL_SHORT(&buf[len], j);				len += 2;
			}
		}

		for (unsigned i = 1; i < MAX_PLAYERS; ++i)
			if (vcplayerptr(i)->connected != player_connection_status::disconnected)
				dxx_sendto(buf, Netgame.players[i].protocol.udp.addr);
	}
	else
	{
		std::array<uint8_t, udp_packet::endlevel_client_size> buf;
		buf[len] = underlying_value(upid::endlevel_c);											len++;
		buf[len] = Player_num;												len++;
		buf[len] = underlying_value(get_local_player().connected);							len++;
		buf[len] = LevelUniqueControlCenterState.Countdown_seconds_left;				len++;
		auto &player_info = get_local_plrobj().ctype.player_info;
		PUT_INTEL_SHORT(&buf[len], player_info.net_kills_total);
		len += 2;
		PUT_INTEL_SHORT(&buf[len], player_info.net_killed_total);
		len += 2;

		range_for (auto &i, kill_matrix[Player_num])
		{
			PUT_INTEL_SHORT(&buf[len], i);
			len += 2;
		}

		dxx_sendto(buf, Netgame.players[0].protocol.udp.addr);
	}
}
}
}

namespace {

struct game_info_light
{
	std::array<uint8_t, upid_length<upid::game_info_lite>> buf;
};

struct game_info_heavy
{
	std::array<uint8_t, upid_length<upid::game_info>> buf;
};

[[nodiscard]]
static std::span<const uint8_t> net_udp_prepare_light_game_info(const d_level_unique_control_center_state &LevelUniqueControlCenterState, const netgame_info &Netgame, const std::span<uint8_t, upid_length<upid::game_info_lite>> buf)
{
	std::size_t len = 0;
	buf[0] = underlying_value(upid::game_info_lite);								len++;				// 1
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MAJORi); 						len += 2;			// 3
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MINORi); 						len += 2;			// 5
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MICROi); 						len += 2;			// 7
	PUT_INTEL_INT(&buf[len], Netgame.protocol.udp.GameID);				len += 4;			// 11
	PUT_INTEL_INT(&buf[len], Netgame.levelnum);					len += 4;
	buf[len] = underlying_value(Netgame.gamemode);							len++;
	buf[len] = Netgame.RefusePlayers;						len++;
	buf[len] = underlying_value(Netgame.difficulty);							len++;
	const auto tmpvar = get_effective_netgame_status(LevelUniqueControlCenterState);
	buf[len] = underlying_value(tmpvar);								len++;
	buf[len] = Netgame.numconnected;						len++;
	buf[len] = Netgame.max_numplayers;						len++;
	buf[len] = Netgame.num_spectators;						len++;
	buf[len] = Netgame.max_spectators;						len++;
	buf[len] = underlying_value(Netgame.game_flag);							len++;
	len += copy_from_ntstring(buf, len, Netgame.game_name);
	len += copy_from_ntstring(buf, len, Netgame.mission_title);
	len += copy_from_ntstring(buf, len, Netgame.mission_name);
	std::ranges::copy(Netgame.mission_sha256, buf.subspan(len, MISSION_HASH_SIZE).begin());
	len += MISSION_HASH_SIZE;
	return buf.first(len);
}

[[nodiscard]]
static std::span<const uint8_t> net_udp_prepare_heavy_game_info(const d_level_unique_control_center_state &LevelUniqueControlCenterState, const netgame_info &Netgame, const _sockaddr *const entry_addr, const upid info_upid, game_info_heavy &info, const uint8_t spectator_slot = spectator_no_slot)
{
	const std::span buf = info.buf;
	std::size_t len = 0;

	buf[0] = underlying_value(info_upid);								len++;
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MAJORi); 						len += 2;
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MINORi); 						len += 2;
	PUT_INTEL_SHORT(&buf[len], DXX_VERSION_MICROi); 						len += 2;
	auto &your_index = buf[len++];
	your_index = MULTI_PNUM_UNDEF;
	buf[len++] = spectator_slot;
	auto addr = spectator_slot == spectator_no_slot ? entry_addr : nullptr;
	unsigned connected_count = 0;
	for (const auto &&[i, np] : enumerate(Netgame.players))
	{
		const bool active = i < Netgame.numplayers;
		const auto connected = active ? np.connected : player_connection_status::disconnected;
		connected_count += connected != player_connection_status::disconnected;
		memcpy(&buf[len], &np.callsign[0u], CALLSIGN_LEN+1); 	len += CALLSIGN_LEN+1;
		buf[len] = underlying_value(connected);					len++;
		buf[len] = underlying_value(np.rank);					len++;
		if (active && addr && *addr == np.protocol.udp.addr)
		{
			addr = nullptr;
			your_index = i;
		}
	}
	PUT_INTEL_INT(&buf[len], Netgame.levelnum);					len += 4;
	buf[len] = underlying_value(Netgame.gamemode);							len++;
	buf[len] = Netgame.RefusePlayers;						len++;
	buf[len] = underlying_value(Netgame.difficulty);							len++;
	const auto game_status = Netgame.numplayers ? get_effective_netgame_status(LevelUniqueControlCenterState) : network_state::menu;
	buf[len] = underlying_value(game_status);							len++;
	buf[len] = Netgame.numplayers;							len++;
	buf[len] = Netgame.max_numplayers;						len++;
	buf[len] = connected_count;							len++;
	buf[len] = Netgame.num_spectators;						len++;
	buf[len] = Netgame.max_spectators;						len++;
	buf[len] = underlying_value(Netgame.game_flag);							len++;
	buf[len] = Netgame.team_vector;							len++;
	PUT_INTEL_INT(&buf[len], underlying_value(Netgame.AllowedItems));					len += 4;
	/* In cooperative games, never shuffle. */
	PUT_INTEL_INT(&buf[len], +(Game_mode & GM_MULTI_COOP) ? 0 : Netgame.ShufflePowerupSeed);			len += 4;
	buf[len] = Netgame.SecludedSpawns;			len += 1;
#if DXX_BUILD_DESCENT == 1
	buf[len] = Netgame.SpawnGrantedItems.mask;			len += 1;
	buf[len] = Netgame.DuplicatePowerups.get_packed_field();			len += 1;
#elif DXX_BUILD_DESCENT == 2
	PUT_INTEL_SHORT(&buf[len], Netgame.SpawnGrantedItems.mask);			len += 2;
	PUT_INTEL_SHORT(&buf[len], Netgame.DuplicatePowerups.get_packed_field());			len += 2;
	buf[len++] = Netgame.Allow_marker_view;
	buf[len++] = Netgame.AlwaysLighting;
	buf[len++] = Netgame.ThiefModifierFlags;
	buf[len++] = Netgame.AllowGuidebot;
#endif
	buf[len++] = Netgame.ShowEnemyNames;
	buf[len++] = Netgame.BrightPlayers;
	buf[len++] = Netgame.InvulAppear;
	for (auto &i : Netgame.team_name)
	{
		memcpy(&buf[len], i.operator const char *(), (CALLSIGN_LEN+1));
		len += CALLSIGN_LEN + 1;
	}
	for (auto &i : Netgame.locations)
	{
		PUT_INTEL_INT(&buf[len], i);				len += 4;
	}
	for (auto &i : Netgame.kills)
	{
		for (auto &j : i)
		{
			PUT_INTEL_SHORT(&buf[len], j);		len += 2;
		}
	}
	PUT_INTEL_SHORT(&buf[len], Netgame.segments_checksum);			len += 2;
	PUT_INTEL_SHORT(&buf[len], Netgame.team_kills[team_number::blue]);				len += 2;
	PUT_INTEL_SHORT(&buf[len], Netgame.team_kills[team_number::red]);				len += 2;
	for (auto &i : Netgame.killed)
	{
		PUT_INTEL_SHORT(&buf[len], i);				len += 2;
	}
	for (auto &i : Netgame.player_kills)
	{
		PUT_INTEL_SHORT(&buf[len], i);			len += 2;
	}
	PUT_INTEL_INT(&buf[len], Netgame.KillGoal);					len += 4;
	PUT_INTEL_INT(&buf[len], Netgame.PlayTimeAllowed.count());				len += 4;
	PUT_INTEL_INT(&buf[len], Netgame.level_time);					len += 4;
	PUT_INTEL_INT(&buf[len], Netgame.control_invul_time);				len += 4;
	PUT_INTEL_INT(&buf[len], Netgame.monitor_vector);				len += 4;
	for (auto &i : Netgame.player_score)
	{
		PUT_INTEL_INT(&buf[len], i);			len += 4;
	}
	for (auto &i : Netgame.net_player_flags)
	{
		/* For historical compatibility, only the low 8 bits of `player_flags`
		 * are sent here.
		 */
		buf[len] = static_cast<uint8_t>(+i);
		len++;
	}
	buf[len++] = Netgame.PacketsPerSec;
	buf[len++] = 0;	/* was high 8 bits of PacketsPerSec, but PacketsPerSec never exceeds MAX_PPS */
	buf[len] = Netgame.PacketLossPrevention;					len++;
	buf[len] = Netgame.NoFriendlyFire;						len++;
	buf[len] = Netgame.MouselookFlags;						len++;
	buf[len] = Netgame.PitchLockFlags;                      len++;
	len += copy_from_ntstring(buf, len, Netgame.game_name);
	len += copy_from_ntstring(buf, len, Netgame.mission_title);
	len += copy_from_ntstring(buf, len, Netgame.mission_name);
	std::ranges::copy(Netgame.mission_sha256, buf.subspan(len, MISSION_HASH_SIZE).begin());
	len += MISSION_HASH_SIZE;
	return buf.first(len);
}

}
}

namespace {

void net_udp_send_game_info(csockaddr_ref sender_addr, const _sockaddr *player_address, const upid info_upid, const uint8_t spectator_slot)
{
	// Send game info to someone who requested it
#if DXX_DEDICATED
	Netgame.num_spectators = static_cast<uint8_t>(UDP_spectator_roster.count());
	Netgame.max_spectators = static_cast<uint8_t>(UDP_max_spectators);
#endif
	net_udp_update_netgame(); // Update the values in the netgame struct
	union {
		game_info_light light;
		game_info_heavy heavy;
	};
	const auto buf = (info_upid == upid::game_info_lite)
		? net_udp_prepare_light_game_info(LevelUniqueObjectState.ControlCenterState, Netgame, light.buf)
		: net_udp_prepare_heavy_game_info(LevelUniqueObjectState.ControlCenterState, Netgame, player_address, info_upid, heavy, spectator_slot);
	dxx_sendto(buf, sender_addr);
}

static unsigned MouselookMPFlag(const unsigned game_is_cooperative)
{
	return game_is_cooperative ? MouselookMode::MPCoop : MouselookMode::MPAnarchy;
}

static void net_udp_broadcast_game_info(const upid info_upid)
{
	net_udp_send_game_info(GBcast, nullptr, info_upid);
#if DXX_USE_IPv6
	net_udp_send_game_info(GMcast_v6, nullptr, info_upid);
#endif
}

/* Send game info to all players in this game. Also send lite_info for people watching the netlist */
void net_udp_send_netgame_update()
{
	for (unsigned i = 1; i < N_players; ++i)
	{
		if (vcplayerptr(i)->connected == player_connection_status::disconnected)
			continue;
		const auto &addr = Netgame.players[i].protocol.udp.addr;
		net_udp_send_game_info(addr, &addr, upid::game_info);
	}
	net_udp_broadcast_game_info(upid::game_info_lite);
}

static bool net_udp_send_request()
{
	const auto &host = Netgame.players.front();
	if (!Netgame.numplayers || host.connected == player_connection_status::disconnected)
		return false;
	if (UDP_requested_spectator)
	{
		const auto wire = udp_packet::write_spectate_request({
			.callsign = InterfaceUniqueState.PilotName,
			.rank = static_cast<uint8_t>(GetMyNetRanking()),
		});
		dxx_sendto(wire, host.protocol.udp.addr);
		return true;
	}
	int8_t l = Current_level_num;
	const UDP_sequence_request_packet UDP_Seq{GetMyNetRanking(), InterfaceUniqueState.PilotName, l};
	net_udp_send_sequence_packet(UDP_Seq, host.protocol.udp.addr);
	return true;
}

}

namespace dsx {
namespace {

static void net_udp_process_game_info_light(const std::span<const uint8_t> buf, const _sockaddr &game_addr
#if DXX_USE_TRACKER
	, const tracker_game_id TrackerGameID = {}
#endif
	)
{
	const auto menu = netgame_list_menu;
	if (!menu)
		return;

	UDP_netgame_info_lite recv_game{};
	if (!udp_game_info::read_game_info_lite(buf, {{DXX_VERSION_MAJORi, DXX_VERSION_MINORi, DXX_VERSION_MICROi}}, recv_game))
		return;
	recv_game.game_addr = game_addr;

#if DXX_USE_TRACKER
	recv_game.TrackerGameID = TrackerGameID;
#endif
	menu->num_active_udp_changed = 1;
	auto r = partial_range(menu->Active_udp_games, menu->num_active_udp_games);
	const auto &&i{std::ranges::find_if(r, [&recv_game](const UDP_netgame_info_lite &g) {
		return g.game_addr == recv_game.game_addr && g.GameID == recv_game.GameID &&
			!d_stricmp(g.game_name.data(), recv_game.game_name.data());
	})};
	if (i == menu->Active_udp_games.end())
	{
		return;
	}
	*i = std::move(recv_game);
#if DXX_BUILD_DESCENT == 2
	// See if this is really a Hoard game
	// If so, adjust all the data accordingly
	if (HoardEquipped() != hoard_availability_state::Missing)
	{
		if (const auto game_flag{i->game_flag}; (game_flag & netgame_rule_flags::hoard) != netgame_rule_flags::None)
		{
			i->gamemode = (game_flag & netgame_rule_flags::team_hoard) != netgame_rule_flags::None
				? network_game_type::team_hoard
				: network_game_type::hoard;
			i->game_status = (game_flag & netgame_rule_flags::really_endlevel) != netgame_rule_flags::None
				? network_state::endlevel
				: (
					(game_flag & netgame_rule_flags::really_forming) != netgame_rule_flags::None
					? network_state::starting
					: network_state::playing
				);
		}
	}
#endif
	if (i == r.end())
	{
		if (i->numconnected)
			++ menu->num_active_udp_games;
	}
	else if (!i->numconnected)
	{
		// Delete this game
		std::move(std::next(i), r.end(), i);
		-- menu->num_active_udp_games;
	}
}

static bool net_udp_process_game_info_heavy(const std::span<const uint8_t> data, const _sockaddr &game_addr, const bool sync)
{
	if (Netgame.players[0].protocol.udp.addr != game_addr)
		return false;
	auto game = Netgame;
	if (!udp_game_info::read_game_info(data, sync, Current_level_num, NumNetPlayerPositions, game))
		return false;
	/* Spectating is parked: refuse a host that assigns this client a
	 * spectator slot it never asked for. */
	if (!UDP_requested_spectator && game.protocol.udp.your_spectator != ::dcx::spectator_no_slot)
		return false;
	const auto player_index = game.protocol.udp.your_index;
	/* A spectator has no playable slot, so the per-player rejoin checks do
	 * not apply.  Its own slot is carried separately in `your_spectator`. */
	const bool spectator_session = game.protocol.udp.your_spectator != ::dcx::spectator_no_slot;
	if (!spectator_session && sync && game.players[player_index].callsign != InterfaceUniqueState.PilotName)
		return false;
	if (!spectator_session && sync && Network_rejoined && (player_index != rejoin_player ||
		std::ranges::any_of(object_owner, [count = game.numplayers](const auto owner) {
			return std::cmp_greater_equal(owner, count);
		})))
		return false;
	if (!spectator_session && sync && Network_rejoined)
	{
		const auto &vcobjptr = LevelUniqueObjectState.Objects.vcptr;
		for (unsigned i = 0; i < NumNetPlayerPositions; ++i)
		{
			const auto obj = vcobjptr.check_untrusted(vcplayerptr(i)->objnum);
			if (!obj || ((*obj)->type != object_type::OBJ_PLAYER && (*obj)->type != object_type::OBJ_GHOST) || (*obj)->id != i)
				return false;
		}
	}

	game.protocol.udp.valid = 1;
	const bool live_update = !sync && (Network_status == network_state::playing || Network_status == network_state::endlevel);
	if (live_update)
		multi_apply_team_vector(game.team_vector);
	Netgame = game;
	if (live_update)
	{
		/* The host is authoritative for the roster.  Mirror its names and
		 * vacated flags onto the local player array, which is what
		 * multi_get_kill_list(), the HUD gauges and the kill matrix render.
		 * Without this, a pruned ghost would linger on every client except
		 * the host, and a reconnecting player whose callsign changed would
		 * keep showing the old name. */
		const auto limit = std::min<unsigned>(N_players, Netgame.numplayers);
		for (unsigned i = 1; i < limit; ++i)
		{
			auto &plr = *vmplayerptr(i);
			const auto &netplr = Netgame.players[i];
			plr.callsign = netplr.callsign;
			plr.vacated = multi_rejoin::observed_slot_is_vacated(multi_rejoin::roster_source::sync,
				netplr.connected == player_connection_status::disconnected,
				netplr.callsign[0u] == '\0');
		}
		multi_sort_kill_list();
	}
	return true;
}
}
}

namespace {

static void net_udp_process_dump(const upid_rspan<upid::dump> data, const _sockaddr &sender_addr)
{
	// Our request for join was denied.  Tell the user why.
	if (sender_addr != Netgame.players[0].protocol.udp.addr)
		return;
	const auto untrusted_why = build_kick_player_reason_from_untrusted(data[1]);
	if (!untrusted_why)
		/* If the peer sent an invalid kick_player_reason, ignore the kick. */
		return;
	switch (const auto why = *untrusted_why)
	{
		case kick_player_reason::pkttimeout:
		case kick_player_reason::kicked:
			{
				const auto g{Game_wind};
			if (g)
				g->set_visible(0);
			nm_messagebox_str(menu_title{nullptr}, nm_messagebox_tie(TXT_OK), menu_subtitle{
							why == kick_player_reason::pkttimeout
							? "You were removed from the game.\nYou failed receiving important\npackets. Sorry."
							: "You were kicked by Host!"}
			);
			if (g)
				g->set_visible(1);
			multi_quit_game = 1;
			game_leave_menus();
			break;
			}
		case kick_player_reason::closed:
		case kick_player_reason::full:
		case kick_player_reason::endlevel:
		case kick_player_reason::dork:
		case kick_player_reason::aborted:
		case kick_player_reason::connected:
		case kick_player_reason::level:
		case kick_player_reason::invalid_callsign:
			Network_status = network_state::menu; // stop us from sending before message
			{
			const char *dump_string;
			switch (why)
			{
				default:	// unreachable
				case kick_player_reason::kicked:	// unreachable
				case kick_player_reason::pkttimeout:	// unreachable
				case kick_player_reason::closed:	// reachable
					dump_string = TXT_NET_GAME_CLOSED;
					break;
				case kick_player_reason::full:
					dump_string = TXT_NET_GAME_FULL;
					break;
				case kick_player_reason::endlevel:
					dump_string = TXT_NET_GAME_BETWEEN;
					break;
				case kick_player_reason::dork:
					dump_string = TXT_NET_GAME_NSELECT;
					break;
				case kick_player_reason::aborted:
					dump_string = TXT_NET_GAME_NSTART;
					break;
				case kick_player_reason::connected:
					dump_string = TXT_NET_GAME_CONNECT;
					break;
				case kick_player_reason::level:
					dump_string = TXT_NET_GAME_WRONGLEV;
					break;
				case kick_player_reason::invalid_callsign:
					dump_string = multiplayer_callsign_error;
					break;
			}
			nm_messagebox_str(menu_title{nullptr}, TXT_OK, menu_subtitle{dump_string});
			}
			Network_status = network_state::menu;
			multi_reset_stuff();
			break;
	}
}

static void net_udp_process_request(const UDP_sequence_request_packet &their, const struct _sockaddr &udp_addr)
{
	// Player is ready to receieve a sync packet
	for (unsigned i = 0; i < N_players; ++i)
		if (udp_addr == Netgame.players[i].protocol.udp.addr && !d_stricmp(their.callsign, Netgame.players[i].callsign))
		{
			vmplayerptr(i)->connected = player_connection_status::playing;
			Netgame.players[i].LastPacketTime = timer_query();
			break;
		}
}

}

namespace dsx {
namespace {

/* On the host, the option chosen by each player. */
per_player_array<uint8_t> UDP_vote_choice = []{
	per_player_array<uint8_t> choices;
	choices.fill(udp_packet::vote_no_selection);
	return choices;
}();

static bool net_udp_sender_is_host(const _sockaddr &sender_addr)
{
	return !multi_i_am_master() && Netgame.players[0].protocol.udp.addr == sender_addr;
}

const char *dedicated_mission_name(const char *const slug)
{
#if DXX_BUILD_DESCENT == 1
	// The built-in D1 mission has an empty local name.
	if (!d_stricmp(slug, "descent"))
		return D1_MISSION_FILENAME;
#endif
	return slug;
}

#ifdef __EMSCRIPTEN__
/* Bridges to the browser shell (web/play/shell.js through Module.dxx*).  The
 * shell downloads, SHA-256 verifies and writes missions below
 * /home/web/.d{1,2}x-rebirth/missions/, which PhysicsFS reads live, so a
 * downloaded mission is mountable immediately.
 */

/* Blocking download, used on initial join where the game is in a menu.
 * Returns 1 if the mission is now present.
 */
EM_ASYNC_JS(int, dxx_web_download_mission, (const char *slug, const char *sha256_hex), {
	if (!Module.dxxDownloadMission)
		return 0;
	return (await Module.dxxDownloadMission(UTF8ToString(slug), UTF8ToString(sha256_hex))) ? 1 : 0;
});

/* Non-blocking variant used mid-game so the network keeps being serviced.
 * Starts the download on the first call.  Returns 0 while in progress, 1 when
 * done, 2 on failure.
 */
EM_JS(int, dxx_web_mission_poll, (const char *slug, const char *sha256_hex), {
	return Module.dxxPollMission ? Module.dxxPollMission(UTF8ToString(slug), UTF8ToString(sha256_hex)) : 2;
});

EM_JS(void, dxx_web_vote_state, (const char *json), {
	if (Module.dxxOnVoteState)
		Module.dxxOnVoteState(JSON.parse(UTF8ToString(json)));
});

EM_JS(void, dxx_web_server_notice, (int severity, const char *text), {
	if (Module.dxxOnServerNotice)
		Module.dxxOnServerNotice(severity, UTF8ToString(text));
});

EM_JS(void, dxx_web_start_held, (), {
	if (Module.dxxOnStartHeld)
		Module.dxxOnStartHeld();
});

extern "C" EMSCRIPTEN_KEEPALIVE void dxx_web_vote_cast(const int option_index)
{
	if (option_index >= 0 && option_index < 255)
		net_udp_send_vote_cast(static_cast<uint8_t>(option_index));
}

namespace {

std::string web_sha256_hex(const std::array<uint8_t, MISSION_HASH_SIZE> &sha256)
{
	std::string out;
	if (sha256 == std::array<uint8_t, MISSION_HASH_SIZE>{})
		return out;
	for (const auto b : sha256)
	{
		char hex[3];
		std::snprintf(hex, sizeof(hex), "%02x", b);
		out += hex;
	}
	return out;
}

void web_json_escape(std::string &out, const std::string_view text)
{
	for (const char c : text)
	{
		if (c == '"' || c == '\\')
		{
			out += '\\';
			out += c;
		}
		else if (static_cast<unsigned char>(c) >= 0x20 && static_cast<unsigned char>(c) < 0x7f)
			out += c;
	}
}

/* Tell the shell about the current vote; nullptr means the vote is over. */
void web_publish_vote_state(const udp_packet::vote_state_packet *const packet)
{
	std::string json{"{\"phase\":"};
	if (!packet)
		json += "-1,\"seconds\":0,\"my_vote\":255,\"options\":[]}";
	else
	{
		json += std::to_string(static_cast<unsigned>(packet->phase));
		json += ",\"seconds\":" + std::to_string(packet->seconds_remaining);
		json += ",\"my_vote\":" + std::to_string(packet->my_vote);
		json += ",\"options\":[";
		bool first = true;
		for (const auto &o : packet->options)
		{
			if (!first)
				json += ',';
			first = false;
			json += "{\"slug\":\"";
			web_json_escape(json, o.slug);
			json += "\",\"title\":\"";
			web_json_escape(json, o.title);
			json += "\",\"level\":" + std::to_string(o.levelnum) + ",\"votes\":" + std::to_string(o.vote_count) + "}";
		}
		json += "]}";
	}
	dxx_web_vote_state(json.c_str());
}

}
#endif

#ifdef __EMSCRIPTEN__
extern "C" void dxx_web_close_vote_overlay()
{
	web_publish_vote_state(nullptr);
}
#endif

static void net_udp_process_change_mission(const std::span<const uint8_t> buf, const _sockaddr &sender_addr)
{
	if (!net_udp_sender_is_host(sender_addr))
		return;
	auto packet = udp_packet::read_change_mission(buf);
	if (!packet)
		return;
	if (multi_has_dedicated_host(Netgame) && Network_status != network_state::playing && Network_status != network_state::endlevel)
		return;
	con_printf(CON_NORMAL, "Host selected mission \"%s\" level %i", packet->mission_slug.c_str(), packet->levelnum);
	UDP_pending_mission = std::move(packet);
}

static void net_udp_process_vote_state(const std::span<const uint8_t> buf, const _sockaddr &sender_addr)
{
	if (!net_udp_sender_is_host(sender_addr))
		return;
	if (auto packet = udp_packet::read_vote_state(buf))
	{
		UDP_vote_state = std::move(packet);
#ifdef __EMSCRIPTEN__
		web_publish_vote_state(&*UDP_vote_state);
#endif
	}
}

constexpr bool dedicated_udp_is_match_player(const player_connection_status status)
{
	return status != player_connection_status::waiting && player_connection_is_participant(status);
}

static void net_udp_process_vote_cast(const std::span<const uint8_t> buf, const _sockaddr &sender_addr)
{
	if (!multi_i_am_master())
		return;
	const auto option_index = udp_packet::read_vote_cast(buf);
	if (!option_index || !UDP_vote_state || UDP_vote_state->phase != udp_packet::vote_phase::voting || *option_index >= UDP_vote_state->options.size())
		return;
	for (unsigned i = 1; i < std::min(N_players, MAX_PLAYERS); ++i)
		if (Netgame.players[i].protocol.udp.addr == sender_addr)
		{
			const auto status = vcplayerptr(i)->connected;
			if (DXX_DEDICATED ? dedicated_udp_is_match_player(status) : status != player_connection_status::disconnected)
			{
				UDP_vote_choice[i] = *option_index;
#if DXX_DEDICATED
				dedicated_mapvote_cast(i, *option_index);
#endif
			}
			return;
		}
}

static void net_udp_process_server_notice(const std::span<const uint8_t> buf, const _sockaddr &sender_addr)
{
	if (!net_udp_sender_is_host(sender_addr))
		return;
	const auto packet = udp_packet::read_server_notice(buf);
	if (!packet)
		return;
	if (packet->severity != udp_packet::notice_severity::info)
		con_printf(CON_URGENT, "Server: %s", packet->text.c_str());
#ifdef __EMSCRIPTEN__
	dxx_web_server_notice(static_cast<int>(packet->severity), packet->text.c_str());
#endif
	HUD_init_message(HM_MULTI, "%s", packet->text.c_str());
}

static int net_udp_spectator_index(const _sockaddr &addr)
{
	for (unsigned i = 0; i != UDP_spectators.size(); ++i)
	{
		const auto &s = UDP_spectators[i];
		if (s.active && s.addr == addr)
			return static_cast<int>(i);
	}
	return -1;
}

static void net_udp_send_spectate_state(const _sockaddr &addr, const udp_packet::spectate_status status, const uint8_t slot)
{
	const bool can_play = UDP_allow_join_in_progress && Netgame.numplayers < Netgame.max_numplayers;
	const auto wire = udp_packet::write_spectate_state({
		.status = status,
		.slot = slot,
		.spectators = static_cast<uint8_t>(UDP_spectator_roster.count()),
		.max_spectators = static_cast<uint8_t>(UDP_max_spectators),
		.can_switch_to_player = static_cast<uint8_t>(can_play),
	});
	if (wire)
		dxx_sendto(*wire, addr);
}

static void net_udp_remove_spectator(const unsigned slot)
{
	if (slot >= UDP_spectators.size())
		return;
	auto &s = UDP_spectators[slot];
	if (!s.active)
		return;
	s.active = false;
	s.addr = {};
	s.callsign = {};
	s.peer = net_transport::invalid_peer;
	s.identity = 0;
	s.account = 0;
	s.last_packet = 0;
	s.state.left();
	UDP_spectator_roster.release(slot);
	UDP_spectator_syncs[slot] = {};
	Netgame.num_spectators = static_cast<uint8_t>(UDP_spectator_roster.count());
}

static void net_udp_start_spectator_sync(const unsigned slot)
{
	if (slot >= UDP_spectators.size() || !UDP_spectators[slot].active)
		return;
	UDP_spectators[slot].state.start_sync();
	UDP_spectator_syncs[slot] = {.active = true, .slot = slot, .objnum = -1, .mode = 0, .count = 0, .deadline = timer_query() + UDP_TIMEOUT};
}

static void net_udp_handle_spectate_request(const _sockaddr &addr, const udp_packet::spectate_request_packet &request)
{
	if (!multi_i_am_master())
		return;
	/* A socket that already holds a spectator slot keeps it across the level
	 * transition.  It retries every few seconds while the next level loads,
	 * so stay quiet rather than refusing the connection. */
	if (const int existing = net_udp_spectator_index(addr); existing >= 0)
	{
		auto &s = UDP_spectators[existing];
		s.last_packet = timer_query();
		s.callsign = request.callsign;
		if (Network_status != network_state::playing)
			return;
		net_udp_send_spectate_state(addr, udp_packet::spectate_status::joined, static_cast<uint8_t>(existing));
		/* Do not restart a transfer that is already in flight or already
		 * delivered; a request retry must not reset the snapshot mid-stream
		 * or wipe a live spectator's world. */
		if (UDP_spectators[existing].state.can_start_sync())
			net_udp_start_spectator_sync(static_cast<unsigned>(existing));
		return;
	}
	if (Network_status != network_state::playing)
	{
		net_udp_send_spectate_state(addr, udp_packet::spectate_status::denied_not_ready, ::dcx::spectator_no_slot);
		return;
	}
	if (!UDP_max_spectators)
	{
		net_udp_send_spectate_state(addr, udp_packet::spectate_status::denied_disabled, ::dcx::spectator_no_slot);
		return;
	}
	const auto slot = UDP_spectator_roster.claim();
	if (!slot)
	{
		net_udp_send_spectate_state(addr, udp_packet::spectate_status::denied_full, ::dcx::spectator_no_slot);
		return;
	}
	auto &s = UDP_spectators[*slot];
	s.active = true;
	s.addr = addr;
	s.callsign = request.callsign;
	s.peer = ::dcx::UDP_CurrentReceivePeer;
	s.identity = UDP_Transport.mux.identity_of(s.peer);
	s.account = UDP_Transport.mux.account_of(s.peer);
	s.last_packet = timer_query();
	Netgame.num_spectators = static_cast<uint8_t>(UDP_spectator_roster.count());
	Netgame.max_spectators = static_cast<uint8_t>(UDP_max_spectators);
	net_udp_send_spectate_state(addr, udp_packet::spectate_status::joined, static_cast<uint8_t>(*slot));
	net_udp_start_spectator_sync(*slot);
}

static void net_udp_send_to_spectators(const std::span<const uint8_t> buf)
{
	for (const auto &s : UDP_spectators)
		if (s.active)
			dxx_sendto(buf, s.addr);
}

static void net_udp_send_spectator_object_packet(spectator_object_sync_state &sync, unsigned slot);

void net_udp_send_spectator_objects()
{
	static fix64 last_send_time = 0;
	const auto now = timer_query();
	if (last_send_time + UDP_JOIN_SEND_INTERVAL > now)
		return;
	last_send_time = now;
	/* One packet per interval across all pending snapshots. */
	for (unsigned slot = 0; slot != UDP_spectator_syncs.size(); ++slot)
	{
		auto &sync = UDP_spectator_syncs[slot];
		if (!sync.active)
			continue;
		if (slot >= UDP_spectators.size() || !UDP_spectators[slot].active)
		{
			sync = {};
			continue;
		}
		if (Network_status == network_state::endlevel)
		{
			/* The level is being torn down.  The snapshot image would be
			 * garbage on the next level, but the spectator slot survives:
			 * cancel the transfer and wait for the next mission announce. */
			sync = {};
			UDP_spectators[slot].state.level_reset();
			continue;
		}
		if (LevelUniqueObjectState.ControlCenterState.Control_center_destroyed)
		{
			/* The reactor is already gone, so the level will not survive the
			 * next intermission.  Do not deliver a snapshot that would be
			 * replaced immediately; the level reset above will announce the
			 * next mission and restart the transfer. */
			sync = {};
			continue;
		}
		net_udp_send_spectator_object_packet(sync, slot);
		return;
	}
}

static void net_udp_send_spectator_object_packet(spectator_object_sync_state &sync, const unsigned slot)
{
	const auto &addr = UDP_spectators[slot].addr;
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	std::array<uint8_t, UPID_MAX_SIZE> object_buffer{{underlying_value(upid::object_data)}};
	std::size_t loc = 5;
	if (sync.objnum == -1)
	{
		sync.count = 0;
		sync.mode = 0;
		PUT_INTEL_INT(&object_buffer[loc], -1);
		loc += 4;
		/* The reset marker also names the client's placeholder player.  Slot 1
		 * is the first playable slot: the syncing client starts as slot 1 and
		 * the spectator branch moves it to the virtual host slot after the
		 * snapshot. */
		object_buffer[loc++] = 1;
		loc += 4;
		sync.objnum = 0;
		PUT_INTEL_INT(&object_buffer[1], 1);
		dxx_sendto(std::span(object_buffer).first(loc), addr);
		return;
	}

	objnum_t i;
	unsigned sent_this_packet = 0;
	for (i = static_cast<objnum_t>(sync.objnum); i <= Highest_object_index; ++i)
	{
		const auto &&objp = vmobjptr(i);
		if ((objp->type != object_type::OBJ_POWERUP) && (objp->type != object_type::OBJ_PLAYER) &&
			(objp->type != object_type::OBJ_CNTRLCEN) && (objp->type != object_type::OBJ_GHOST) &&
			(objp->type != object_type::OBJ_ROBOT) && (objp->type != object_type::OBJ_HOSTAGE)
#if DXX_BUILD_DESCENT == 2
			&& !(objp->type == object_type::OBJ_WEAPON && get_weapon_id(objp) == weapon_id_type::PMINE_ID)
#endif
			)
			continue;
		if (objp->type == object_type::OBJ_GHOST &&
			(!udp_packet::valid_player(objp->id, NumNetPlayerPositions) || vcplayerptr(objp->id)->objnum != i))
			continue;
		if (loc + sizeof(object_rw) + 9 > UPID_MAX_SIZE - 1)
			break;
		++sent_this_packet;
		++sync.count;
		uint8_t owner;
		uint16_t remote_objnum;
		if (objp->type == object_type::OBJ_PLAYER || objp->type == object_type::OBJ_GHOST)
		{
			/* Ships live in deterministic level-start object slots.  Send them
			 * as unowned slots so the spectator reuses the same local index
			 * and the pdata path addresses the right ship. */
			owner = UINT8_MAX;
			remote_objnum = i;
		}
		else
		{
			const auto mapped = objnum_local_to_remote(i);
			owner = static_cast<uint8_t>(mapped.owner);
			remote_objnum = mapped.objnum;
		}
		PUT_INTEL_INT(&object_buffer[loc], i);
		loc += 4;
		object_buffer[loc++] = owner;
		PUT_INTEL_INT(&object_buffer[loc], remote_objnum);
		loc += 4;
		multi_object_to_object_rw(vmobjptr(i), reinterpret_cast<object_rw *>(&object_buffer[loc]));
		loc += sizeof(object_rw);
	}
	if (sent_this_packet)
	{
		sync.objnum = i;
		PUT_INTEL_INT(&object_buffer[1], sent_this_packet);
		dxx_sendto(std::span(object_buffer).first(loc), addr);
	}
	if (i > Highest_object_index)
	{
		/* Checksum marker.  Its owner is 1, matching the reset marker, so the
		 * reader's per-player phase check accepts it. */
		PUT_INTEL_INT(&object_buffer[1], 1);
		PUT_INTEL_INT(&object_buffer[5], udp_packet::object_checksum_marker);
		object_buffer[9] = 1;
		PUT_INTEL_INT(&object_buffer[10], sync.count);
		dxx_sendto(std::span(object_buffer).first(14), addr);
		net_udp_send_game_info(addr, &addr, upid::sync, static_cast<uint8_t>(slot));
		UDP_spectators[slot].state.complete_sync();
		sync = {};
	}
}

static void net_udp_send_to_players(const std::span<const uint8_t> buf)
{
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		if (const auto connected = vcplayerptr(i)->connected; connected != player_connection_status::disconnected && connected != player_connection_status::dedicated_host)
			dxx_sendto(buf, Netgame.players[i].protocol.udp.addr);
	net_udp_send_to_spectators(buf);
}

}

void net_udp_send_change_mission(const udp_packet::change_mission_packet &packet)
{
	if (!multi_i_am_master() || !UDP_Transport.active())
		return;
	std::array<uint8_t, udp_packet::change_mission_max_size> buf;
	if (const auto length = udp_packet::write_change_mission(buf, packet))
		net_udp_send_to_players(std::span{buf}.first(*length));
}

namespace {

ensure_mission_available_hook UDP_ensure_mission_hook = nullptr;

bool mission_file_exists(const char *const slug)
{
	char name[PATH_MAX];
	for (const char *const extension : {".hog", ".msn", ".mn2"})
	{
		for (const char *const dir : {"", MISSION_DIR})
		{
			std::snprintf(name, sizeof(name), "%s%s%s", dir, slug, extension);
			if (PHYSFSX_exists_ignorecase(name))
				return true;
		}
	}
	return false;
}

mission_availability default_ensure_mission_available(const std::string_view slug, [[maybe_unused]] const std::array<uint8_t, MISSION_HASH_SIZE> &sha256)
{
	const std::string name{dedicated_mission_name(std::string{slug}.c_str())};
	if (Current_mission && !d_stricmp(name.c_str(), &*Current_mission->filename))
		return mission_availability::available;
#if DXX_BUILD_DESCENT == 1
	if (!d_stricmp(name.c_str(), D1_MISSION_FILENAME))
		return mission_availability::available;
#endif
	if (mission_file_exists(name.c_str()))
		return mission_availability::available;
#ifdef __EMSCRIPTEN__
	/* Not on disk: have the browser shell fetch it from the gateway. */
	switch (dxx_web_mission_poll(name.c_str(), web_sha256_hex(sha256).c_str()))
	{
		case 0:
			return mission_availability::pending;
		case 1:
			return mission_file_exists(name.c_str()) ? mission_availability::available : mission_availability::unavailable;
		default:
			break;
	}
#endif
	return mission_availability::unavailable;
}

}

void net_udp_set_ensure_mission_available_hook(const ensure_mission_available_hook hook)
{
	UDP_ensure_mission_hook = hook;
}

mission_availability net_udp_ensure_mission_available(const std::string_view slug, const std::array<uint8_t, MISSION_HASH_SIZE> &sha256)
{
	return (UDP_ensure_mission_hook ? UDP_ensure_mission_hook : default_ensure_mission_available)(slug, sha256);
}

std::array<uint8_t, MISSION_HASH_SIZE> net_udp_current_mission_sha256()
{
	std::array<uint8_t, MISSION_HASH_SIZE> zero{};
	if (!Current_mission)
		return zero;
	std::array<std::string, 4> candidates{{
		Current_mission->path + ".hog",
		Current_mission->path + ".msn",
		Current_mission->path + ".mn2",
#if DXX_BUILD_DESCENT == 1
		std::string{D1_MISSION_FILENAME} + ".hog",
#else
		std::string{&*Current_mission->filename} + ".hog",
#endif
	}};
	for (auto &name : candidates)
	{
		auto file = PHYSFSX_openReadBuffered_updateCase(name.data()).first;
		if (!file)
			continue;
		sha256::hasher hash;
		std::array<uint8_t, 4096> chunk;
		for (;;)
		{
			const auto count = PHYSFS_readBytes(file, chunk.data(), chunk.size());
			if (count <= 0)
				break;
			hash.update(std::span{chunk}.first(static_cast<std::size_t>(count)));
		}
		return hash.finish();
	}
	return zero;
}

window_event_result net_udp_follow_dedicated_mission()
{
	if (!multi_has_dedicated_host(Netgame) || !UDP_pending_mission)
		return window_event_result::ignored;
	const auto &slug = UDP_pending_mission->mission_slug;
	const std::string mission_name{dedicated_mission_name(slug.c_str())};
	const bool same_mission = Current_mission && !d_stricmp(mission_name.c_str(), &*Current_mission->filename);
	if (!same_mission)
	{
		switch (net_udp_ensure_mission_available(slug, UDP_pending_mission->sha256))
		{
			case mission_availability::available:
				break;
			case mission_availability::pending:
				return window_event_result::ignored;
			case mission_availability::unavailable:
				con_printf(CON_URGENT, "Server mission %s is not available", slug.c_str());
				UDP_pending_mission.reset();
				return window_event_result::close;
		}
	}
	const auto packet = std::exchange(UDP_pending_mission, std::nullopt);
	if (!same_mission)
	{
		// Unmount the previous mission's HOG before mounting the next one.
		Current_mission.reset();
		mission_entry_predicate predicate{};
		predicate.filesystem_name = mission_name.c_str();
		if (const auto error = load_mission_by_name(predicate, mission_name_type::guess))
		{
			con_printf(CON_URGENT, "Could not load server mission %s: %s", slug.c_str(), error);
			return window_event_result::close;
		}
		const auto expected = packet->sha256;
		if (expected != std::array<uint8_t, MISSION_HASH_SIZE>{})
			if (const auto local = net_udp_current_mission_sha256(); local != std::array<uint8_t, MISSION_HASH_SIZE>{} && local != expected)
			{
				con_printf(CON_URGENT, "Mission %s does not match the server's copy (SHA-256 differs)", slug.c_str());
				return window_event_result::close;
			}
	}
	if (packet->levelnum < Current_mission->last_secret_level || packet->levelnum > Current_mission->last_level)
		return window_event_result::close;
	Netgame.levelnum = packet->levelnum;
	Endlevel_sequence = endlevel_sequence::off;
	dead_player_end();
	return StartNewLevel(packet->levelnum);
}

void net_udp_send_vote_state(const udp_packet::vote_state_packet &packet)
{
	if (!multi_i_am_master() || !UDP_Transport.active())
		return;
	UDP_vote_state = packet;
#ifdef __EMSCRIPTEN__
	web_publish_vote_state(&*UDP_vote_state);
#endif
	std::array<uint8_t, udp_packet::vote_state_max_size> buf;
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
	{
		const auto connected = vcplayerptr(i)->connected;
		if (connected == player_connection_status::disconnected || connected == player_connection_status::dedicated_host)
			continue;
		/* Each player is told which option they chose. */
		auto personal = packet;
		personal.my_vote = UDP_vote_choice[i] < personal.options.size() ? UDP_vote_choice[i] : udp_packet::vote_no_selection;
		if (const auto length = udp_packet::write_vote_state(buf, personal))
			dxx_sendto(std::span{buf}.first(*length), Netgame.players[i].protocol.udp.addr);
	}
	auto spectator_view = packet;
	spectator_view.my_vote = udp_packet::vote_no_selection;
	if (const auto length = udp_packet::write_vote_state(buf, spectator_view))
		net_udp_send_to_spectators(std::span{buf}.first(*length));
}

void net_udp_send_vote_cast(const uint8_t option_index)
{
	if (multi_i_am_master() || !UDP_Transport.active())
		return;
	std::array<uint8_t, udp_packet::vote_cast_size> buf;
	if (udp_packet::write_vote_cast(buf, option_index))
		dxx_sendto(buf, Netgame.players[0].protocol.udp.addr);
}

#if DXX_DEDICATED
void dedicated_udp_send_notice(const int pnum, const std::string_view text)
{
	if (!multi_i_am_master() || !UDP_Transport.active())
		return;
	const udp_packet::server_notice_packet packet{udp_packet::notice_severity::info, std::string{text.substr(0, udp_packet::server_notice_max_length)}};
	if (pnum < 0)
		return net_udp_send_server_notice(packet);
	if (pnum == 0 || pnum >= static_cast<int>(MAX_PLAYERS) || !dedicated_udp_is_voter(pnum))
		return;
	std::array<uint8_t, udp_packet::server_notice_max_size> buf;
	if (const auto length = udp_packet::write_server_notice(buf, packet))
		dxx_sendto(std::span{buf}.first(*length), Netgame.players[pnum].protocol.udp.addr);
}

bool dedicated_udp_is_voter(const unsigned pnum)
{
	return pnum >= 1 && pnum < std::min(N_players, MAX_PLAYERS) && dedicated_udp_is_match_player(vcplayerptr(pnum)->connected);
}

void dedicated_udp_set_vote_choice(const unsigned pnum, const uint8_t choice)
{
	if (pnum < UDP_vote_choice.size())
		UDP_vote_choice[pnum] = choice;
}

bool dedicated_udp_set_team(const unsigned pnum, const bool red)
{
	if (!+(Game_mode & GM_TEAM) || pnum < 1 || pnum >= N_players)
		return false;
	const auto bit = multi_team_bit(pnum, true);
	if (red)
		Netgame.team_vector |= bit;
	else
		Netgame.team_vector &= static_cast<ubyte>(~bit);
	net_udp_send_netgame_update();
	multi_send_gmode_update();
	return true;
}

void dedicated_udp_send_netgame_update()
{
	net_udp_send_netgame_update();
}

void dedicated_udp_kick_player(const unsigned pnum)
{
	if (pnum < 1 || pnum >= N_players)
		return;
	const auto &addr = Netgame.players[pnum].protocol.udp.addr;
	dedicated_votekick_note_address(addr);
	multi::udp::dispatch->kick_player(addr, kick_player_reason::kicked);
}
#endif

void net_udp_send_server_notice(const udp_packet::server_notice_packet &packet)
{
	if (!multi_i_am_master() || !UDP_Transport.active())
		return;
	std::array<uint8_t, udp_packet::server_notice_max_size> buf;
	if (const auto length = udp_packet::write_server_notice(buf, packet))
		net_udp_send_to_players(std::span{buf}.first(*length));
}

namespace {

static void net_udp_process_packet(const d_level_shared_robot_info_state &LevelSharedRobotInfoState, const std::span<uint8_t> buf, const _sockaddr &sender_addr)
{
	if (buf.empty())
		return;
	const auto data = buf.data();
	const auto length = buf.size();
	const auto dcmd = data[0];
	const auto cmd = build_upid_from_untrusted(dcmd);
	if (!cmd)
	{
		con_printf(CON_DEBUG, "unknown packet type received - type %i", dcmd);
		return;
	}
#if DXX_DEDICATED
	// Banned addresses get nothing, except that a join attempt is told why it was refused.
	if (dedicated_admin_ingress_banned(sender_addr) || dedicated_votekick_ingress_banned(sender_addr))
	{
		if (*cmd == upid::request)
			multi::udp::dispatch->kick_player(sender_addr, kick_player_reason::kicked);
		return;
	}
#endif
	/* A spectator is not in the player roster.  Its keepalive refreshes its
	 * slot; every gameplay packet is refused because the address matches no
	 * player slot below.  `quit_joining` removes it cleanly. */
	if (const int spectator = net_udp_spectator_index(sender_addr); spectator >= 0)
	{
		UDP_spectators[spectator].last_packet = timer_query();
		switch (*cmd)
		{
			case upid::spectate_keepalive:
				return;
			case upid::spectate_request:
				break;
			case upid::quit_joining:
				net_udp_remove_spectator(static_cast<unsigned>(spectator));
				return;
			default:
				/* Read-only: no movement, fire, pickup, or kill opcodes. */
				return;
		}
	}
	switch (*cmd)
	{
		case upid::version_deny:
			if (multi_i_am_master() || Netgame.players[0].protocol.udp.addr != sender_addr)
				break;
			if (const auto s = build_upid_rspan<upid::version_deny>(buf))
				net_udp_process_version_deny(*s, sender_addr);
			break;
		case upid::game_info_req:
		{
			if (!multi_i_am_master())
				break;
			const auto s = build_upid_rspan<upid::game_info_req>(buf);
			if (!s)
				break;
			if (!net_udp_allow_request(sender_addr, udp_packet::request_kind::full_info))
				break;
			switch (::dcx::net_udp_check_game_info_request(*s, std::integral_constant<upid, upid::game_info_req>()))
			{
				case game_info_request_result::accept:
					net_udp_send_game_info(sender_addr, &sender_addr, upid::game_info);
					break;
				case game_info_request_result::id_mismatch:
					/* No response - peer is not the same type of Descent, and
					 * may not be Descent at all.
					 */
					break;
				case game_info_request_result::version_mismatch:
					net_udp_send_version_deny(sender_addr);
					break;
			}
			break;
		}
		case upid::game_info:
			if (multi_i_am_master() || length > upid_length<upid::game_info>)
				break;
			net_udp_process_game_info_heavy(buf, sender_addr, false);
			break;
		case upid::game_info_lite_req:
		{
			if (!multi_i_am_master())
				break;
			const auto s = build_upid_rspan<upid::game_info_lite_req>(buf);
			if (!s)
				break;
			if (!net_udp_allow_request(sender_addr, udp_packet::request_kind::lite_info))
				break;
			switch (::dcx::net_udp_check_game_info_request(*s, std::integral_constant<upid, upid::game_info_lite_req>()))
			{
				case game_info_request_result::accept:
					net_udp_send_game_info(sender_addr, &sender_addr, upid::game_info_lite);
					break;
				case game_info_request_result::id_mismatch:
					/* No response - peer is not the same type of Descent, and
					 * may not be Descent at all.
					 */
				case game_info_request_result::version_mismatch:
					/* No response - peer was speculatively searching for games
					 * of the same version, and does not want to receive
					 * responses from version-incompatible programs.
					 */
					break;
			}
			break;
		}
		case upid::game_info_lite:
			if (multi_i_am_master() || length > upid_length<upid::game_info_lite>)
				break;
			net_udp_process_game_info_light(buf, sender_addr);
			break;
		case upid::dump:
			if (multi_i_am_master() || Netgame.players[0].protocol.udp.addr != sender_addr)
				break;
			if (const auto s = build_upid_rspan<upid::dump>(buf))
				if (Network_status == network_state::waiting || Network_status == network_state::playing)
					net_udp_process_dump(*s, sender_addr);
			break;
		case upid::addplayer:
			if (multi_i_am_master() || Netgame.players[0].protocol.udp.addr != sender_addr)
				break;
			if (const auto s = build_upid_rspan<upid::addplayer>(buf))
				net_udp_new_player(UDP_sequence_addplayer_packet::build_from_untrusted(*s), sender_addr);
			break;
		case upid::request:
			if (!multi_i_am_master())
				break;
			if (const auto s = build_upid_rspan<upid::request>(buf))
			{
				const auto their = UDP_sequence_request_packet::build_from_untrusted(*s);
				const bool valid_callsign = udp_packet::valid_multiplayer_callsign(their.callsign);
#if DXX_DEDICATED
				// Nobody joins a match that is already over.
				if (UDP_match_frozen)
				{
					net_udp_send_dump(sender_addr, kick_player_reason::endlevel);
					break;
				}
#endif
#if DXX_DEDICATED
				// An authenticated seat has its own retry limit so a shared NAT
				// cannot starve held players of their keepalives.
				if (UDP_start_hold.active() && Network_status == network_state::playing &&
					valid_callsign && their.Current_level_num == Current_level_num && !Netgame.RefusePlayers &&
					UDP_start_hold.find(UDP_Transport.mux.identity_of(UDP_CurrentReceivePeer),
						UDP_Transport.mux.account_of(UDP_CurrentReceivePeer)) != dedicated_start_hold::absent)
				{
					net_udp_welcome_player(their, sender_addr);
					break;
				}
#endif
				if (!net_udp_allow_request(sender_addr, udp_packet::request_kind::join))
					break;
				if (!valid_callsign)
				{
					net_udp_send_dump(sender_addr, kick_player_reason::invalid_callsign);
					break;
				}
				if (Network_status == network_state::starting)
				{
					// Someone wants to join our game!
					net_udp_add_player(their, sender_addr);
				}
				else if (Network_status == network_state::waiting)
				{
					// Someone is ready to receive a sync packet.
					net_udp_process_request(their, sender_addr);
				}
				else if (Network_status == network_state::playing)
				{
					// Someone wants to join a game in progress!
					if (Netgame.RefusePlayers)
						net_udp_do_refuse_stuff(their, sender_addr);
					else
						net_udp_welcome_player(their, sender_addr);
				}
			}
			break;
		case upid::start_hold:
			if (length == 1 && Network_status == network_state::waiting && net_udp_sender_is_host(sender_addr))
			{
#ifdef __EMSCRIPTEN__
				if (!UDP_client_start_held)
					dxx_web_start_held();
#endif
				UDP_client_start_held = true;
			}
			break;
		case upid::match_over:
			if (!multi_i_am_master() && net_udp_sender_is_host(sender_addr) &&
				(Network_status == network_state::playing || Network_status == network_state::endlevel))
				if (const auto packet = udp_packet::read_match_over(buf))
					multi_match_over_begin(*packet);
			break;
		case upid::quit_joining:
			if (!multi_i_am_master() || length != 1)
				break;
#if DXX_DEDICATED
			net_udp_remove_held_start_join([&](const auto &j) { return j.player.peer == UDP_CurrentReceivePeer; });
			for (unsigned i = 1; i < N_players; ++i)
				if (UDP_start_sync_pending[i] && dedicated_gateway_player[i] == UDP_CurrentReceivePeer)
				{
					multi_disconnect_player(i);
					break;
				}
#endif
			if (Network_status == network_state::starting)
				net_udp_remove_player(sender_addr);
			else if (Network_status == network_state::playing &&
				(Network_send_objects || VerifyPlayerJoined != -1) && sender_addr == UDP_sync_player.udp_addr)
			{
				const auto joining = VerifyPlayerJoined;
				net_udp_cancel_resync();
				if (joining != -1)
					multi_disconnect_player(joining);
			}
			break;
		case upid::sync:
			if (multi_i_am_master() || length > upid_length<upid::game_info> || Network_status != network_state::waiting)
				break;
			net_udp_read_sync_packet(buf, sender_addr);
			break;
		case upid::object_data:
			if (multi_i_am_master() || length > UPID_MAX_SIZE || Network_status != network_state::waiting)
				break;
			net_udp_read_object_packet(LevelSharedRobotInfoState, buf, sender_addr);
			break;
		case upid::ping:
			if (multi_i_am_master())
				break;
			if (const auto s = build_upid_rspan<upid::ping>(buf))
				net_udp_process_ping(*s, sender_addr);
			break;
		case upid::pong:
			if (!multi_i_am_master())
				break;
			if (const auto s = build_upid_rspan<upid::pong>(buf))
				net_udp_process_pong(*s, sender_addr);
			break;
		case upid::endlevel_h:
			if ((!multi_i_am_master()) && (Network_status == network_state::endlevel || Network_status == network_state::playing))
				net_udp_read_endlevel_packet(buf, sender_addr);
			break;
		case upid::endlevel_c:
			if ((multi_i_am_master()) && (Network_status == network_state::endlevel || Network_status == network_state::playing))
				net_udp_read_endlevel_packet(buf, sender_addr);
			break;
		case upid::pdata:
			if (const auto s = build_upid_rspan<upid::pdata>(buf))
				net_udp_process_pdata(*s, sender_addr);
			break;
		case upid::mdata_pnorm:
			net_udp_process_mdata(LevelSharedRobotInfoState, buf, sender_addr, 0);
			break;
		case upid::mdata_pneedack:
			net_udp_process_mdata(LevelSharedRobotInfoState, buf, sender_addr, 1);
			break;
		case upid::mdata_ack:
			net_udp_noloss_got_ack(buf, sender_addr);
			break;
		case upid::change_mission:
			net_udp_process_change_mission(buf, sender_addr);
			break;
		case upid::vote_state:
			net_udp_process_vote_state(buf, sender_addr);
			break;
		case upid::vote_cast:
			net_udp_process_vote_cast(buf, sender_addr);
			break;
		case upid::server_notice:
			net_udp_process_server_notice(buf, sender_addr);
			break;
		case upid::spectate_request:
			if (!multi_i_am_master() || !net_udp_allow_request(sender_addr, udp_packet::request_kind::spectate))
				break;
			if (const auto s = build_upid_rspan<upid::spectate_request>(buf))
				if (const auto request = udp_packet::read_spectate_request(*s))
					net_udp_handle_spectate_request(sender_addr, *request);
			break;
		case upid::spectate_state:
		{
			if (multi_i_am_master())
				break;
			/* Only a client that asked to spectate may act on spectator state. */
			if (!UDP_requested_spectator)
				break;
			const auto state = udp_packet::read_spectate_state(buf);
			if (!state)
				break;
			if (state->status == udp_packet::spectate_status::joined)
			{
				UDP_client_spectating = true;
				::dcx::Spectator_camera.spectators = state->spectators;
				::dcx::Spectator_camera.max_spectators = state->max_spectators;
			}
			else
			{
				UDP_client_spectating = false;
				/* A spectator that is turned away mid-session (the server
				 * shrank its cap, or the match moved to a state that cannot
				 * stream) must drop the camera; otherwise the client keeps
				 * rendering stale geometry from the previous level. */
				::dsx::multi_spectator_end();
				/* Stop waiting promptly; the join menu otherwise retries the
				 * request until its own timeout. */
				Network_status = network_state::menu;
				con_printf(CON_URGENT, "Spectate refused: server has no room or does not allow spectators");
			}
			break;
		}
		case upid::spectate_keepalive:
			/* A host does not send this; a spectator client sends it. */
			break;
#if DXX_USE_TRACKER
		case upid::tracker_gameinfo:
			udp_tracker_process_game(buf, sender_addr);
			break;
		case upid::tracker_ack:
			if (!multi_i_am_master())
				break;
			udp_tracker_process_ack( data, length, sender_addr );
			break;
		case upid::tracker_holepunch:
			udp_tracker_process_holepunch( data, length, sender_addr );
			break;
#endif
	}
}

}
}

namespace {

// Packet for end of level syncing
void net_udp_read_endlevel_packet(const std::span<const uint8_t> data, const _sockaddr &sender_addr)
{
	const bool from_host = !multi_i_am_master();
	if (!udp_packet::valid_endlevel(data, from_host, N_players))
		return;
	auto &LevelUniqueControlCenterState = LevelUniqueObjectState.ControlCenterState;
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	std::size_t len{0};
	ubyte tmpvar{0};
	
	if (!from_host)
	{
		playernum_t pnum = data[1];

		if (Netgame.players[pnum].protocol.udp.addr != sender_addr ||
			vcplayerptr(pnum)->connected == player_connection_status::disconnected)
			return;
		if (data[2] > underlying_value(player_connection_status::end_menu))
			return;
#if DXX_DEDICATED
		// Results come from the server's scoring. Only use this packet for
		// departures and completed escapes.
		if (data[2] == underlying_value(player_connection_status::disconnected))
			multi_disconnect_player(pnum);
		else if (vcplayerptr(pnum)->connected != player_connection_status::waiting &&
			data[2] == underlying_value(player_connection_status::end_menu))
		{
			vmplayerptr(pnum)->connected = player_connection_status::end_menu;
			Netgame.players[pnum].LastPacketTime = timer_query();
		}
		return;
#endif

		len += 2;

		if (player_connection_status{data[len]} == player_connection_status::disconnected)
			multi_disconnect_player(pnum);
		vmplayerptr(pnum)->connected = player_connection_status{data[len]};					len++;
		tmpvar = data[len];							len++;
		if (Network_status != network_state::playing && vcplayerptr(pnum)->connected == player_connection_status::playing && tmpvar < LevelUniqueControlCenterState.Countdown_seconds_left)
			LevelUniqueControlCenterState.Countdown_seconds_left = tmpvar;
		auto &objp = *vmobjptr(vcplayerptr(pnum)->objnum);
		auto &player_info = objp.ctype.player_info;
		player_info.net_kills_total = GET_INTEL_SHORT(&data[len]);
		len += 2;
		player_info.net_killed_total = GET_INTEL_SHORT(&data[len]);
		len += 2;

		range_for (auto &i, kill_matrix[pnum])
		{
			i = GET_INTEL_SHORT(&(data[len]));		len += 2;
		}
		if (vcplayerptr(pnum)->connected != player_connection_status::disconnected)
			Netgame.players[pnum].LastPacketTime = timer_query();
	}
	else
	{
		if (Netgame.players[0].protocol.udp.addr != sender_addr)
			return;
		for (unsigned i = 0; i < std::min(N_players, MAX_PLAYERS); ++i)
			if (data[2 + i * 5] > underlying_value(i == 0 ? player_connection_status::dedicated_host : player_connection_status::end_menu))
				return;

		len++;

		tmpvar = data[len];							len++;
		if (Network_status != network_state::playing && tmpvar < LevelUniqueControlCenterState.Countdown_seconds_left)
			LevelUniqueControlCenterState.Countdown_seconds_left = tmpvar;

		for (playernum_t i = 0; i < MAX_PLAYERS; i++)
		{
			if (i == Player_num || i >= N_players)
			{
				len += 5;
				continue;
			}

			if (player_connection_status{data[len]} == player_connection_status::disconnected)
				multi_disconnect_player(i);
			auto &objp = *vmobjptr(vcplayerptr(i)->objnum);
			auto &player_info = objp.ctype.player_info;
			vmplayerptr(i)->connected = player_connection_status{data[len]};				len++;
			player_info.net_kills_total = GET_INTEL_SHORT(&data[len]);
			len += 2;
			player_info.net_killed_total = GET_INTEL_SHORT(&data[len]);
			len += 2;

			if (vcplayerptr(i)->connected != player_connection_status::disconnected)
				Netgame.players[i].LastPacketTime = timer_query();
		}

		for (playernum_t i = 0; i < MAX_PLAYERS; i++)
		{
			for (playernum_t j = 0; j < MAX_PLAYERS; j++)
			{
				if (i != Player_num && i < N_players && j < N_players)
				{
					kill_matrix[i][j] = GET_INTEL_SHORT(&(data[len]));
				}
											len += 2;
			}
		}
		if (multi_has_dedicated_host(Netgame) && tmpvar == 0)
			get_local_player().connected = player_connection_status::end_menu;
	}
}

/*
 * Polling loop waiting for sync packet to start game after having sent request
 */
static int net_udp_sync_poll(newmenu *, const d_event &event, char *const text)
{
	static fix64 t1 = 0;
	int rval{0};

	if (event.type != event_type::window_draw)
		return 0;
	net_udp_listen();

	// Leave if Host disconnects
	if (Netgame.players[0].connected == player_connection_status::disconnected)
		rval = -2;

	if (Network_status != network_state::waiting)	// Status changed to playing, exit the menu
		rval = -2;

	if (UDP_client_start_held)
		std::strcpy(text, "Waiting for other players...");
	if (Network_status != network_state::menu && (!Network_rejoined || UDP_client_start_held) && (timer_query() > t1+F1_0*2))
	{
		// Poll time expired, re-send request
		
		t1 = timer_query();

		if (!net_udp_send_request())
			rval = -2;
	}
	
	return rval;
}

static int net_udp_start_poll(newmenu *, const d_event &event, start_poll_menu_items *const items)
{
	if (event.type != event_type::window_draw)
		return 0;
	assert(Network_status == network_state::starting);

	auto &menus = items->m;
	const unsigned nitems = menus.size();
	menus[0].value = 1;
	range_for (auto &i, partial_range(menus, N_players, nitems))
		i.value = 0;

	const auto predicate = [](const newmenu_item &i) {
		return i.value;
	};
	const auto nm = std::count_if(menus.begin(), std::next(menus.begin(), nitems), predicate);
	if ( nm > Netgame.max_numplayers ) {
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "%s %d %s", TXT_SORRY_ONLY, Netgame.max_numplayers, TXT_NETPLAYERS_IN);
		// Turn off the last player highlighted
		for (int i = N_players; i > 0; i--)
			if (menus[i].value == 1) 
			{
				menus[i].value = 0;
				break;
			}
	}

	net_udp_listen();

	for (unsigned i = 0; i < N_players; ++i) // fill this in always in case players change but not their numbers
	{
		const auto &&rankstr = GetRankStringWithSpace(Netgame.players[i].rank);
		snprintf(menus[i].text, 45, "%u. %s%s%-20s", i+1, rankstr.first, rankstr.second, static_cast<const char *>(Netgame.players[i].callsign));
	}

	const unsigned players_last_poll = items->get_player_count();
	if (players_last_poll == Netgame.numplayers)
		return 0;
	items->set_player_count(Netgame.numplayers);
	// A new player
	if (players_last_poll < Netgame.numplayers)
	{
		digi_play_sample (sound_effect::SOUND_HUD_MESSAGE,F1_0);
		if (N_players <= Netgame.max_numplayers)
			menus[N_players-1].value = 1;
	} 
	else	// One got removed...
	{
		digi_play_sample (sound_effect::SOUND_HUD_KILL,F1_0);
  
		const auto j = std::min(N_players, static_cast<unsigned>(Netgame.max_numplayers));
		/* Reset all the user's choices, since there is insufficient
		 * integration to move the checks based on the position of the
		 * departed player(s).  Without this reset, names would move up
		 * one line, but checkboxes would not.
		 */
		range_for (auto &i, partial_range(menus, j))
			i.value = 1;
		range_for (auto &i, partial_range(menus, j, N_players))
			i.value = 0;
		range_for (auto &i, partial_range(menus, N_players, players_last_poll))
		{
			/* The default format string is "%d. "
			 * For single digit numbers, [3] is the first character
			 * after the space.  For double digit numbers, [3] is the
			 * space.  Users cannot see the trailing space or its
			 * absence, so always overwrite [3].  This would break if
			 * the menu allowed more than 99 players.
			 */
			i.text[3] = 0;
			i.value = 0;
		}
	}
	return 0;
}

#if DXX_USE_TRACKER
#define DXX_UDP_MENU_TRACKER_OPTION(VERB)	\
	DXX_MENUITEM(VERB, CHECK, "Track this game on", opt_tracker, Netgame.Tracker) \
	DXX_MENUITEM(VERB, TEXT, tracker_addr_txt, opt_tracker_addr)	\
	DXX_MENUITEM(VERB, CHECK, "Enable tracker NAT hole punch", opt_tracker_nathp, TrackerNATWarned)	\

#else
#define DXX_UDP_MENU_TRACKER_OPTION(VERB)
#endif

#if DXX_BUILD_DESCENT == 1
#define D2X_UDP_MENU_OPTIONS(VERB)	\

#elif DXX_BUILD_DESCENT == 2
#define D2X_UDP_MENU_OPTIONS(VERB)	\
	DXX_MENUITEM(VERB, CHECK, "Allow Marker camera views", opt_marker_view, Netgame.Allow_marker_view)	\
	DXX_MENUITEM(VERB, CHECK, "Indestructible lights", opt_light, Netgame.AlwaysLighting)	\
	DXX_MENUITEM(VERB, CHECK, "Remove Thief at level start", opt_thief_presence, thief_absent)	\
	DXX_MENUITEM(VERB, CHECK, "Prevent Thief Stealing Energy Weapons", opt_thief_steal_energy, thief_cannot_steal_energy_weapons)	\
	DXX_MENUITEM(VERB, CHECK, "Allow Guidebot (coop only; experimental)", opt_guidebot_enabled, Netgame.AllowGuidebot)	\

#endif

constexpr std::integral_constant<unsigned, F1_0 * 60> reactor_invul_time_mini_scale{};
constexpr std::integral_constant<unsigned, 5 * reactor_invul_time_mini_scale> reactor_invul_time_scale{};

#if DXX_BUILD_DESCENT == 1
#define D2X_DUPLICATE_POWERUP_OPTIONS(VERB)	                           \

#elif DXX_BUILD_DESCENT == 2
#define D2X_DUPLICATE_POWERUP_OPTIONS(VERB)	                           \
	DXX_MENUITEM(VERB, SLIDER, extraAccessory, opt_extra_accessory, accessory, 0, (1 << packed_netduplicate_items::accessory_width) - 1)	\

#endif

#define DXX_DUPLICATE_POWERUP_OPTIONS(VERB)	                           \
	DXX_MENUITEM(VERB, SLIDER, extraPrimary, opt_extra_primary, primary, 0, (1 << packed_netduplicate_items::primary_width) - 1)	\
	DXX_MENUITEM(VERB, SLIDER, extraSecondary, opt_extra_secondary, secondary, 0, (1 << packed_netduplicate_items::secondary_width) - 1)	\
	D2X_DUPLICATE_POWERUP_OPTIONS(VERB)                                

#define DXX_UDP_MENU_OPTIONS(VERB)	                                    \
	DXX_MENUITEM(VERB, TEXT, "Game Options", game_label)	                     \
	DXX_MENUITEM(VERB, SLIDER, get_annotated_difficulty_string(Netgame.difficulty), opt_difficulty, difficulty, underlying_value(Difficulty_level_type::_0), underlying_value(Difficulty_level_type::_4))	\
	DXX_MENUITEM(VERB, SCALE_SLIDER, srinvul, opt_cinvul, Netgame.control_invul_time, 0, 10, reactor_invul_time_scale)	\
	DXX_MENUITEM(VERB, SLIDER, PlayText, opt_playtime, PlayTimeAllowed, 0, 12)	\
	DXX_MENUITEM(VERB, SLIDER, KillText, opt_killgoal, Netgame.KillGoal, 0, 20)	\
	DXX_MENUITEM(VERB, TEXT, "", blank_1)                                     \
	DXX_MENUITEM(VERB, TEXT, "Duplicate Powerups", duplicate_label)	          \
	DXX_DUPLICATE_POWERUP_OPTIONS(VERB)		                              \
	DXX_MENUITEM(VERB, TEXT, "", blank_5)                                     \
	DXX_MENUITEM(VERB, TEXT, "Spawn Options", spawn_label)	                   \
	DXX_MENUITEM(VERB, SLIDER, SecludedSpawnText, opt_secluded_spawns, Netgame.SecludedSpawns, 0, MAX_PLAYERS - 1)	\
	DXX_MENUITEM(VERB, SLIDER, SpawnInvulnerableText, opt_start_invul, Netgame.InvulAppear, 0, 8)	\
	DXX_MENUITEM(VERB, TEXT, "", blank_2)                                     \
	DXX_MENUITEM(VERB, TEXT, "Object Options", powerup_label)	                \
	DXX_MENUITEM(VERB, CHECK, "Shuffle powerups in anarchy games", opt_shuffle_powerups, Netgame.ShufflePowerupSeed)	\
	DXX_MENUITEM(VERB, MENU, "Set Objects allowed...", opt_setpower)	         \
	DXX_MENUITEM(VERB, MENU, "Set Objects granted at spawn...", opt_setgrant)	\
	DXX_MENUITEM(VERB, TEXT, "", blank_3)                                     \
	DXX_MENUITEM(VERB, TEXT, "Misc. Options", misc_label)	                    \
	DXX_MENUITEM(VERB, CHECK, TXT_SHOW_ON_MAP, opt_show_on_map, game_flag_show_all_players_on_automap)	\
	DXX_MENUITEM(VERB, CHECK, "No powerup markers on Automap", opt_no_powerup_markers, game_flag_no_automap_powerup_markers)	\
	D2X_UDP_MENU_OPTIONS(VERB)	                                        \
	DXX_MENUITEM(VERB, CHECK, "Bright player ships", opt_bright, Netgame.BrightPlayers)	\
	DXX_MENUITEM(VERB, CHECK, "Show enemy names on HUD", opt_show_names, Netgame.ShowEnemyNames)	\
	DXX_MENUITEM(VERB, CHECK, "No friendly fire (Team, Coop)", opt_ffire, Netgame.NoFriendlyFire)	\
	DXX_MENUITEM(VERB, FCHECK, game_is_cooperative ? "Allow coop mouselook" : "Allow anarchy mouselook", opt_mouselook, Netgame.MouselookFlags, MouselookMPFlag(game_is_cooperative))	\
	DXX_MENUITEM(VERB, FCHECK, game_is_cooperative ? "Release coop pitch lock" : "Release anarchy pitch lock", opt_pitch_lock, Netgame.PitchLockFlags, MouselookMPFlag(game_is_cooperative))  \
	DXX_MENUITEM(VERB, TEXT, "", blank_4)                                     \
	DXX_MENUITEM_AUTOSAVE_LABEL_INPUT(VERB)	\
	DXX_MENUITEM(VERB, TEXT, "", blank_6)                                     \
	DXX_MENUITEM(VERB, TEXT, "Network Options", network_label)	               \
	DXX_MENUITEM(VERB, TEXT, "Packets per second (" DXX_STRINGIZE_PPS(MIN_PPS) " - " DXX_STRINGIZE_PPS(MAX_PPS) ")", opt_label_pps)	\
	DXX_MENUITEM(VERB, INPUT, packstring, opt_packets)	\
	DXX_MENUITEM(VERB, TEXT, "Network port", opt_label_port)	\
	DXX_MENUITEM(VERB, INPUT, portstring, opt_port)	\
	DXX_UDP_MENU_TRACKER_OPTION(VERB)

#define DXX_STRINGIZE_PPS2(X)	#X
#define DXX_STRINGIZE_PPS(X)	DXX_STRINGIZE_PPS2(X)

struct netgame_powerups_allowed_menu_items
{
	std::array<newmenu_item, multi_allow_powerup_text.size()> m;
	netgame_powerups_allowed_menu_items()
	{
		const auto AllowedItems{underlying_value(Netgame.AllowedItems)};
		for (auto &&[i, t, mi] : enumerate(zip(multi_allow_powerup_text, m)))
			nm_set_item_checkbox(mi, t, AllowedItems & (1u << i));
	}
};

struct netgame_powerups_allowed_menu : netgame_powerups_allowed_menu_items, newmenu
{
	netgame_powerups_allowed_menu(grs_canvas &src) :
		newmenu(menu_title{nullptr}, menu_subtitle{"Objects to allow"}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore, adjusted_citem::create(m, 0), src)
	{
	}
	virtual window_event_result event_handler(const d_event &event) override;
};

window_event_result netgame_powerups_allowed_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::window_close:
			{
				typename std::underlying_type<netflag_flag>::type AllowedItems = 0;
				for (auto &&[i, mi] : enumerate(m))
					if (mi.value)
						AllowedItems |= (1 << i);
				Netgame.AllowedItems = netflag_flag{AllowedItems};
				break;
			}
		default:
			break;
	}
	return newmenu::event_handler(event);
}

static void net_udp_set_power (void)
{
	auto menu = window_create<netgame_powerups_allowed_menu>(grd_curscreen->sc_canvas);
	(void)menu;
}

#if DXX_BUILD_DESCENT == 1
#define D2X_GRANT_POWERUP_MENU(VERB)
#elif DXX_BUILD_DESCENT == 2
#define D2X_GRANT_POWERUP_MENU(VERB)	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_GAUSS, opt_gauss, menu_bit_wrapper<netgrant_flag::NETGRANT_GAUSS>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_HELIX, opt_helix, menu_bit_wrapper<netgrant_flag::NETGRANT_HELIX>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_PHOENIX, opt_phoenix, menu_bit_wrapper<netgrant_flag::NETGRANT_PHOENIX>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_OMEGA, opt_omega, menu_bit_wrapper<netgrant_flag::NETGRANT_OMEGA>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_AFTERBURNER, opt_afterburner, menu_bit_wrapper<netgrant_flag::NETGRANT_AFTERBURNER>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_AMMORACK, opt_ammo_rack, menu_bit_wrapper<netgrant_flag::NETGRANT_AMMORACK>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_CONVERTER, opt_converter, menu_bit_wrapper<netgrant_flag::NETGRANT_CONVERTER>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_HEADLIGHT, opt_headlight, menu_bit_wrapper<netgrant_flag::NETGRANT_HEADLIGHT>(flags))	\

#endif

#define DXX_GRANT_POWERUP_MENU(VERB)	\
	DXX_MENUITEM(VERB, NUMBER, "Laser level", opt_laser_level, menu_number_bias_wrapper<1>(laser_level), static_cast<unsigned>(laser_level::_1) + 1, static_cast<unsigned>(DXX_MAXIMUM_LASER_LEVEL) + 1)	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_QUAD, opt_quad_lasers, menu_bit_wrapper<netgrant_flag::NETGRANT_QUAD>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_VULCAN, opt_vulcan, menu_bit_wrapper<netgrant_flag::NETGRANT_VULCAN>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_SPREAD, opt_spreadfire, menu_bit_wrapper<netgrant_flag::NETGRANT_SPREAD>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_PLASMA, opt_plasma, menu_bit_wrapper<netgrant_flag::NETGRANT_PLASMA>(flags))	\
	DXX_MENUITEM(VERB, CHECK, NETFLAG_LABEL_FUSION, opt_fusion, menu_bit_wrapper<netgrant_flag::NETGRANT_FUSION>(flags))	\
	D2X_GRANT_POWERUP_MENU(VERB)

class more_game_options_menu_items
{
protected:
	const unsigned game_is_cooperative;
	std::array<char, sizeof("99")> packstring;
	std::array<char, sizeof("65535")> portstring;
	/* Reactor life and Maximum time are stored in a uint32_t, and have
	 * a theoretical maximum of 1092 after converting from internal game
	 * time (seconds in fixed point) to minutes.  User input limitations
	 * prevent setting a value higher than 50 minutes.  Even if the code
	 * is modified to verify a maximum value of 50 immediately before
	 * formatting it, the gcc value range propagation pass fails to
	 * detect the reduced range and issues a warning as if the value
	 * could be 1092.  Eliminate the bogus warning by using a buffer
	 * large enough for the theoretical maximum.
	 */
	char srinvul[sizeof("Reactor life: 1092 min")];
	char PlayText[sizeof("Max time: 1092 min")];
	char SpawnInvulnerableText[sizeof("Invul. Time: 0.0 sec")];
	char SecludedSpawnText[sizeof("Use 0 Furthest Sites")];
	char KillText[sizeof("Kill goal: 000 kills")];
	char extraPrimary[sizeof("Primaries: 0")];
	char extraSecondary[sizeof("Secondaries: 0")];
#if DXX_BUILD_DESCENT == 2
	char extraAccessory[sizeof("Accessories: 0")];
#endif
#if DXX_USE_TRACKER
        char tracker_addr_txt[sizeof("65535") + 28];
#endif
	human_readable_mmss_time<decltype(d_gameplay_options::AutosaveInterval)::rep> AutosaveInterval;
	using menu_array = std::array<newmenu_item, DXX_UDP_MENU_OPTIONS(COUNT)>;
	DXX_UDP_MENU_OPTIONS(DECL);
	menu_array m;
	static const char *get_annotated_difficulty_string(const Difficulty_level_type d)
	{
		static constexpr enumerated_array<char[20], 5, Difficulty_level_type> text{{{
			"Difficulty: Trainee",
			"Difficulty: Rookie",
			"Difficulty: Hotshot",
			"Difficulty: Ace",
			"Difficulty: Insane"
		}}};
		switch (d)
		{
			case Difficulty_level_type::_0:
			case Difficulty_level_type::_1:
			case Difficulty_level_type::_2:
			case Difficulty_level_type::_3:
			case Difficulty_level_type::_4:
				return text[d];
			default:
				// Empty string at the end of `Ace`
				return &text[Difficulty_level_type::_3][16];
		}
	}
	static int handler(newmenu *, const d_event &event, more_game_options_menu_items *items);
public:
	menu_array &get_menu_items()
	{
		return m;
	}
	void update_difficulty_string(const Difficulty_level_type difficulty)
	{
		/* Cast away const because newmenu_item uses `char *text` even
		 * for fields where text is treated as `const char *`.
		 */
		m[opt_difficulty].text = const_cast<char *>(get_annotated_difficulty_string(difficulty));
	}
	void update_extra_primary_string(unsigned primary)
	{
		snprintf(extraPrimary, sizeof(extraPrimary), "Primaries: %u", primary);
	}
	void update_extra_secondary_string(unsigned secondary)
	{
		snprintf(extraSecondary, sizeof(extraSecondary), "Secondaries: %u", secondary);
	}
#if DXX_BUILD_DESCENT == 2
	void update_extra_accessory_string(unsigned accessory)
	{
		snprintf(extraAccessory, sizeof(extraAccessory), "Accessories: %u", accessory);
	}
#endif
	void update_packstring()
	{
		const unsigned PacketsPerSec{Netgame.PacketsPerSec};
		cf_assert(PacketsPerSec <= MAX_PPS);
		snprintf(packstring.data(), packstring.size(), "%u", PacketsPerSec);
	}
	void update_portstring()
	{
		snprintf(portstring.data(), portstring.size(), "%hu", UDP_MyPort);
	}
	void update_reactor_life_string(unsigned t)
	{
		snprintf(srinvul, sizeof(srinvul), "%s: %u %s", TXT_REACTOR_LIFE, t, TXT_MINUTES_ABBREV);
	}
	void update_max_play_time_string()
	{
		snprintf(PlayText, sizeof(PlayText), "Max time: %d %s", Netgame.PlayTimeAllowed.count() / (F1_0 * 60), TXT_MINUTES_ABBREV);
	}
	void update_spawn_invuln_string()
	{
		snprintf(SpawnInvulnerableText, sizeof(SpawnInvulnerableText), "Invul. Time: %1.1f sec", static_cast<float>(Netgame.InvulAppear) / 2);
	}
	void update_secluded_spawn_string()
	{
		const unsigned SecludedSpawns = Netgame.SecludedSpawns;
		cf_assert(SecludedSpawns < MAX_PLAYERS);
		snprintf(SecludedSpawnText, sizeof(SecludedSpawnText), "Use %u Furthest Sites", SecludedSpawns + 1);
	}
	void update_kill_goal_string()
	{
		snprintf(KillText, sizeof(KillText), "Kill Goal: %3d", Netgame.KillGoal * 5);
	}
	enum
	{
		DXX_UDP_MENU_OPTIONS(ENUM)
	};
	more_game_options_menu_items(const unsigned game_is_cooperative) :
		game_is_cooperative(game_is_cooperative),
		AutosaveInterval{build_human_readable_time(Netgame.MPGameplayOptions.AutosaveInterval)}
	{
		const auto edifficulty{Netgame.difficulty};
		const auto difficulty = underlying_value(edifficulty);
		update_difficulty_string(edifficulty);
		update_packstring();
		update_portstring();
		update_reactor_life_string(Netgame.control_invul_time / reactor_invul_time_mini_scale);
		update_max_play_time_string();
		update_spawn_invuln_string();
		update_secluded_spawn_string();
		update_kill_goal_string();
		auto primary = Netgame.DuplicatePowerups.get_primary_count();
		auto secondary = Netgame.DuplicatePowerups.get_secondary_count();
#if DXX_BUILD_DESCENT == 2
		auto accessory = Netgame.DuplicatePowerups.get_accessory_count();
		const auto thief_absent = Netgame.ThiefModifierFlags & ThiefModifier::Absent;
		const auto thief_cannot_steal_energy_weapons = Netgame.ThiefModifierFlags & ThiefModifier::NoEnergyWeapons;
		update_extra_accessory_string(accessory);
#endif
		update_extra_primary_string(primary);
		update_extra_secondary_string(secondary);
#if DXX_USE_TRACKER
		const unsigned TrackerNATWarned = Netgame.TrackerNATWarned == TrackerNATHolePunchWarn::UserEnabledHP;
#endif
		const unsigned PlayTimeAllowed = std::chrono::duration_cast<std::chrono::duration<int, netgame_info::play_time_allowed_abi_ratio>>(Netgame.PlayTimeAllowed).count();
		const auto game_flag_show_all_players_on_automap{underlying_value(Netgame.game_flag & netgame_rule_flags::show_all_players_on_automap)};
		const auto game_flag_no_automap_powerup_markers{underlying_value(Netgame.game_flag & netgame_rule_flags::no_automap_powerup_markers)};
		DXX_UDP_MENU_OPTIONS(ADD);
#if DXX_USE_TRACKER
		const auto &tracker_addr = CGameArg.MplTrackerAddr;
		if (tracker_addr.empty())
                {
			nm_set_item_text(m[opt_tracker], "Tracker use disabled");
                        nm_set_item_text(m[opt_tracker_addr], "<Tracker address not set>");
                }
		else
                {
			snprintf(tracker_addr_txt, sizeof(tracker_addr_txt), "%s:%u", tracker_addr.c_str(), CGameArg.MplTrackerPort);
                }
#endif
	}
	void read() const
	{
		unsigned primary, secondary;
#if DXX_BUILD_DESCENT == 2
		unsigned accessory;
		uint8_t thief_absent;
		uint8_t thief_cannot_steal_energy_weapons;
#endif
		uint8_t difficulty;
#if DXX_USE_TRACKER
		unsigned TrackerNATWarned;
#endif
		unsigned PlayTimeAllowed;
		uint8_t game_flag_show_all_players_on_automap;
		uint8_t game_flag_no_automap_powerup_markers;
		DXX_UDP_MENU_OPTIONS(READ);
		Netgame.difficulty = cast_clamp_difficulty(difficulty);
		Netgame.PlayTimeAllowed = std::chrono::duration<int, netgame_info::play_time_allowed_abi_ratio>(PlayTimeAllowed);
		if (game_flag_show_all_players_on_automap)
			Netgame.game_flag |= netgame_rule_flags::show_all_players_on_automap;
		else
			Netgame.game_flag &= ~netgame_rule_flags::show_all_players_on_automap;
		if (game_flag_no_automap_powerup_markers)
			Netgame.game_flag |= netgame_rule_flags::no_automap_powerup_markers;
		else
			Netgame.game_flag &= ~netgame_rule_flags::no_automap_powerup_markers;
		auto &items = Netgame.DuplicatePowerups;
		items.set_primary_count(primary);
		items.set_secondary_count(secondary);
#if DXX_BUILD_DESCENT == 2
		items.set_accessory_count(accessory);
		Netgame.ThiefModifierFlags =
			(thief_absent ? ThiefModifier::Absent : 0) |
			(thief_cannot_steal_energy_weapons ? ThiefModifier::NoEnergyWeapons : 0);
#endif
		char *p;
		auto pps = strtol(packstring.data(), &p, 10);
		if (!*p)
			Netgame.PacketsPerSec = pps;
#if DXX_USE_TRACKER
		Netgame.TrackerNATWarned = TrackerNATWarned ? TrackerNATHolePunchWarn::UserEnabledHP : TrackerNATHolePunchWarn::UserRejectedHP;
#endif
		convert_text_portstring(portstring, UDP_MyPort, false, false);
		parse_human_readable_time(Netgame.MPGameplayOptions.AutosaveInterval, AutosaveInterval);
	}
};

struct more_game_options_menu : more_game_options_menu_items, newmenu
{
	more_game_options_menu(unsigned game_is_cooperative, grs_canvas &);
	static void net_udp_more_game_options(unsigned game_is_cooperative);
	virtual window_event_result event_handler(const d_event &event) override;
};

more_game_options_menu::more_game_options_menu(const unsigned game_is_cooperative, grs_canvas &canvas) :
	more_game_options_menu_items(game_is_cooperative),
	newmenu(menu_title{nullptr}, menu_subtitle{"Advanced netgame options"}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore, adjusted_citem::create(m, 0), canvas)
{
}

class grant_powerup_menu_items
{
public:
	enum
	{
		DXX_GRANT_POWERUP_MENU(ENUM)
	};
	std::array<newmenu_item, DXX_GRANT_POWERUP_MENU(COUNT)> m;
	grant_powerup_menu_items(const laser_level level, const packed_spawn_granted_items p)
	{
		auto &flags = p.mask;
		auto laser_level{static_cast<uint8_t>(level)};
		DXX_GRANT_POWERUP_MENU(ADD);
	}
	void read(packed_spawn_granted_items &p) const
	{
		uint8_t laser_level{};
		typename std::underlying_type<netgrant_flag>::type flags{};
		DXX_GRANT_POWERUP_MENU(READ);
		flags |= laser_level;
		p.mask = netgrant_flag{flags};
	}
};

struct grant_powerup_menu : grant_powerup_menu_items, newmenu
{
	grant_powerup_menu(const laser_level level, const packed_spawn_granted_items p, grs_canvas &src) :
		grant_powerup_menu_items(level, p),
		newmenu(menu_title{nullptr}, menu_subtitle{"Powerups granted at player spawn"}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore, adjusted_citem::create(m, 0), src)
	{
	}
	virtual window_event_result event_handler(const d_event &event) override;
};

window_event_result grant_powerup_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::window_close:
			read(Netgame.SpawnGrantedItems);
			break;
		default:
			break;
	}
	return newmenu::event_handler(event);
}

static void net_udp_set_grant_power()
{
	const auto SpawnGrantedItems{Netgame.SpawnGrantedItems};
	auto menu = window_create<grant_powerup_menu>(map_granted_flags_to_laser_level(SpawnGrantedItems), SpawnGrantedItems, grd_curscreen->sc_canvas);
	(void)menu;
}

void more_game_options_menu::net_udp_more_game_options(const unsigned game_is_cooperative)
{
	auto menu = window_create<more_game_options_menu>(game_is_cooperative, grd_curscreen->sc_canvas);
	(void)menu;
}

window_event_result more_game_options_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::newmenu_changed:
		{
			auto &citem = static_cast<const d_change_event &>(event).citem;
			auto &menus = m;
			if (citem == opt_difficulty)
			{
				Netgame.difficulty = cast_clamp_difficulty(menus[opt_difficulty].value);
				update_difficulty_string(Netgame.difficulty);
			}
			else if (citem == opt_cinvul)
				update_reactor_life_string(menus[opt_cinvul].value * (reactor_invul_time_scale / reactor_invul_time_mini_scale));
			else if (citem == opt_playtime)
			{
				if (game_is_cooperative)
				{
					nm_messagebox_str(menu_title{TXT_SORRY}, nm_messagebox_tie(TXT_OK), menu_subtitle{"You can't change those for coop!"});
					menus[opt_playtime].value=0;
					return window_event_result::ignored;
				}
				Netgame.PlayTimeAllowed = std::chrono::duration<int, netgame_info::play_time_allowed_abi_ratio>(menus[opt_playtime].value);
				update_max_play_time_string();
			}
			else if (citem == opt_killgoal)
			{
				if (game_is_cooperative)
				{
					nm_messagebox_str(menu_title{TXT_SORRY}, nm_messagebox_tie(TXT_OK), menu_subtitle{"You can't change those for coop!"});
					menus[opt_killgoal].value=0;
					return window_event_result::ignored;
				}
				Netgame.KillGoal=menus[opt_killgoal].value;
				update_kill_goal_string();
			}
			else if(citem == opt_extra_primary)
			{
				auto primary = menus[opt_extra_primary].value;
				update_extra_primary_string(primary);
			}
			else if(citem == opt_extra_secondary)
			{
				auto secondary = menus[opt_extra_secondary].value;
				update_extra_secondary_string(secondary);
			}
#if DXX_BUILD_DESCENT == 2
			else if(citem == opt_extra_accessory)
			{
				auto accessory = menus[opt_extra_accessory].value;
				update_extra_accessory_string(accessory);
			}
#endif
			else if (citem == opt_start_invul)
			{
				Netgame.InvulAppear = menus[opt_start_invul].value;
				update_spawn_invuln_string();
			}
			else if (citem == opt_secluded_spawns)
			{
				Netgame.SecludedSpawns = menus[opt_secluded_spawns].value;
				update_secluded_spawn_string();
			}
			break;
		}
		case event_type::newmenu_selected:
		{
			auto &citem = static_cast<const d_select_event &>(event).citem;
			if (citem == opt_setpower)
				net_udp_set_power();
			else if (citem == opt_setgrant)
				net_udp_set_grant_power();
			else
				break;
			return window_event_result::handled;
		}
		case event_type::window_close:
			read();
			if (Netgame.PacketsPerSec > MAX_PPS)
			{
				Netgame.PacketsPerSec = MAX_PPS;
				nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Packet value out of range\nSetting value to %i", MAX_PPS);
			}
			else if (Netgame.PacketsPerSec < MIN_PPS)
			{
				Netgame.PacketsPerSec = MIN_PPS;
				nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Packet value out of range\nSetting value to %i", MIN_PPS);
			}
			GameUniqueState.Difficulty_level = Netgame.difficulty;
			break;
		default:
			break;
	}
	return newmenu::event_handler(event);
}

struct param_opt
{
	enum {
		name = 2,
		label_level,
		level,
	};
	int start_game, mode, mode_end, moreopts;
	int closed, refuse, maxnet, anarchy, team_anarchy, robot_anarchy, coop, bounty;
#if DXX_BUILD_DESCENT == 2
	int capture, hoard, team_hoard;
#endif
	std::array<char, sizeof("S100")> slevel{{"1"}};
	char srmaxnet[sizeof("Maximum players: 99")];
	ntstring<NM_MAX_TEXT_LEN> max_numplayers_saved_text;
	std::array<newmenu_item, 22> m;
	void update_netgame_max_players()
	{
		Netgame.max_numplayers = m[maxnet].value + 2;
		update_max_players_string();
	}
	void update_max_players_string()
	{
		const unsigned max_numplayers = Netgame.max_numplayers;
		cf_assert(max_numplayers <= multi_max_netgame_slots(Netgame));
		snprintf(srmaxnet, sizeof(srmaxnet), "Maximum players: %u", max_numplayers);
	}
};

static int net_udp_game_param_handler( newmenu *menu,const d_event &event, param_opt *opt )
{
	newmenu_item *menus = newmenu_get_items(menu);
	switch (event.type)
	{
		case event_type::newmenu_changed:
		{
			auto &citem = static_cast<const d_change_event &>(event).citem;
#if DXX_BUILD_DESCENT == 1
			if (citem == opt->team_anarchy)
			{
				menus[opt->closed].value = 1;
				menus[opt->closed-1].value = 0;
				menus[opt->closed+1].value = 0;
			}
#elif DXX_BUILD_DESCENT == 2
			if (((HoardEquipped() != hoard_availability_state::Missing && (citem == opt->team_hoard)) || ((citem == opt->team_anarchy) || (citem == opt->capture))) && !menus[opt->closed].value && !menus[opt->refuse].value)
			{
				menus[opt->refuse].value = 1;
				menus[opt->refuse-1].value = 0;
				menus[opt->refuse-2].value = 0;
			}
#endif
			
			if (menus[opt->coop].value)
			{
				/* In cooperative games, always show all players on the map,
				 * regardless of what the host requested.
				 */
				Netgame.game_flag |= netgame_rule_flags::show_all_players_on_automap;

				Netgame.PlayTimeAllowed = {};
				Netgame.KillGoal = 0;
			}
			if (citem == opt->level)
			{
				auto &slevel = opt->slevel;
#if DXX_BUILD_DESCENT == 1
				if (tolower(static_cast<unsigned>(slevel[0])) == 's')
					Netgame.levelnum = -strtol(&slevel[1], 0, 0);
				else
#endif
					Netgame.levelnum = strtol(slevel.data(), 0, 0);
			}
			
			if (citem == opt->maxnet)
			{
				opt->update_netgame_max_players();
			}

			if ((citem >= opt->mode) && (citem <= opt->mode_end))
			{
				if ( menus[opt->anarchy].value )
					Netgame.gamemode = network_game_type::anarchy;
				
				else if (menus[opt->team_anarchy].value) {
					Netgame.gamemode = network_game_type::team_anarchy;
				}
#if DXX_BUILD_DESCENT == 2
				else if (menus[opt->capture].value)
					Netgame.gamemode = network_game_type::capture_flag;
				else if (const auto hoard{HoardEquipped()}; hoard != hoard_availability_state::Missing && menus[opt->hoard].value)
					Netgame.gamemode = network_game_type::hoard;
				else if (hoard != hoard_availability_state::Missing && menus[opt->team_hoard].value)
					Netgame.gamemode = network_game_type::team_hoard;
#endif
				else if( menus[opt->bounty].value )
					Netgame.gamemode = network_game_type::bounty;
		 		else if (ANARCHY_ONLY_MISSION) {
					int i{0};
		 			nm_messagebox_str(menu_title{nullptr}, nm_messagebox_tie(TXT_OK), menu_subtitle{TXT_ANARCHY_ONLY_MISSION});
					for (i = opt->mode; i <= opt->mode_end; i++)
						menus[i].value = 0;
					menus[opt->anarchy].value = 1;
		 			return 0;
		 		}
				else if ( menus[opt->robot_anarchy].value ) 
					Netgame.gamemode = network_game_type::robot_anarchy;
				else if ( menus[opt->coop].value ) 
					Netgame.gamemode = network_game_type::cooperative;
				else Int3(); // Invalid mode -- see Rob
			}

			if (menus[opt->closed].value)
				Netgame.game_flag |= netgame_rule_flags::closed;
			else
				Netgame.game_flag &= ~netgame_rule_flags::closed;
			Netgame.RefusePlayers=menus[opt->refuse].value;
			break;
		}
		case event_type::newmenu_selected:
		{
			auto &citem = static_cast<const d_select_event &>(event).citem;
#if DXX_BUILD_DESCENT == 1
			if (Netgame.levelnum < Current_mission->last_secret_level || Netgame.levelnum > Current_mission->last_level || Netgame.levelnum == 0)
#elif DXX_BUILD_DESCENT == 2
			if (Netgame.levelnum < 1 || Netgame.levelnum > Current_mission->last_level)
#endif
			{
				auto &slevel = opt->slevel;
				strcpy(slevel.data(), "1");
				window_create<passive_messagebox>(menu_title{TXT_ERROR}, menu_subtitle{TXT_LEVEL_OUT_RANGE}, TXT_OK, grd_curscreen->sc_canvas);
				return 1;
			}

			if (citem==opt->moreopts)
			{
				more_game_options_menu::net_udp_more_game_options(menus[opt->coop].value);
				return 1;
			}
			if (citem==opt->start_game)
				return !net_udp_start_game();
			return 1;
		}
		default:
			break;
	}
	
	return 0;
}

}

namespace dsx {

window_event_result net_udp_setup_game(const d_select_event &)
{
	if (!net_udp_check_local_callsign())
		return window_event_result::handled;
	param_opt opt;
	auto &m = opt.m;
	char level_text[32];

	net_udp_init();

	multi_new_game();

	change_playernum_to(0);

	{
		const player *const self = &get_local_player();
		range_for (auto &i, Players)
			if (&i != self)
				i.callsign = {};
	}

	/* Slot 0 is the local host, who plays, so only the playable slots exist. */
	Netgame.max_numplayers = udp_packet::max_netgame_slots(false);
	Netgame.KillGoal=0;
	Netgame.PlayTimeAllowed = {};
#if DXX_BUILD_DESCENT == 1
	Netgame.RefusePlayers=0;
#elif DXX_BUILD_DESCENT == 2
	Netgame.Allow_marker_view=1;
	Netgame.ThiefModifierFlags = 0;
#endif
	Netgame.difficulty=PlayerCfg.DefaultDifficulty;
	snprintf(Netgame.game_name.data(), Netgame.game_name.size(), "%s%s", static_cast<const char *>(InterfaceUniqueState.PilotName), TXT_S_GAME);
	reset_UDP_MyPort();
	Netgame.ShufflePowerupSeed = 0;
	Netgame.BrightPlayers = 1;
	Netgame.InvulAppear = 4;
	Netgame.SecludedSpawns = MAX_PLAYERS - 1;
	Netgame.AllowedItems = Netgame.MaskAllKnownAllowedItems;
	Netgame.PacketLossPrevention = 1;
	Netgame.NoFriendlyFire = 0;
	Netgame.MouselookFlags = 0;
	Netgame.PitchLockFlags = 0;

#if DXX_USE_TRACKER
	Netgame.Tracker = 1;
#endif

	read_netgame_profile(&Netgame);

#if DXX_BUILD_DESCENT == 2
	if (HoardEquipped() == hoard_availability_state::Missing && (Netgame.gamemode == network_game_type::hoard || Netgame.gamemode == network_game_type::team_hoard)) // did we restore a hoard mode but don't have hoard installed right now? then fall back to anarchy!
		Netgame.gamemode = network_game_type::anarchy;
#endif

	Netgame.mission_name.copy_if(&*Current_mission->filename, Netgame.mission_name.size());
	/* The hash is computed when a mission is offered for download.  Until then,
	 * the all-zero value tells clients that no hash is available.
	 */
	Netgame.mission_sha256 = {};
	Netgame.mission_title = Current_mission->mission_name;

	Netgame.levelnum = 1;

	unsigned optnum{0};
	opt.start_game=optnum;
	nm_set_item_menu(  m[optnum], "Start Game"); optnum++;
	nm_set_item_text(m[optnum], TXT_DESCRIPTION); optnum++;

	nm_set_item_input(m[optnum], Netgame.game_name); optnum++;

#define DXX_LEVEL_FORMAT_LEADER	"%s (1-%d"
#define DXX_LEVEL_FORMAT_TRAILER	")"
#if DXX_BUILD_DESCENT == 1
	if (Current_mission->last_secret_level == -1)
		/* Exactly one secret level */
		snprintf(level_text, sizeof(level_text), DXX_LEVEL_FORMAT_LEADER ", S1" DXX_LEVEL_FORMAT_TRAILER, TXT_LEVEL_, Current_mission->last_level);
	else if (Current_mission->last_secret_level)
		/* More than one secret level */
		snprintf(level_text, sizeof(level_text), DXX_LEVEL_FORMAT_LEADER ", S1-S%d" DXX_LEVEL_FORMAT_TRAILER, TXT_LEVEL_, Current_mission->last_level, -Current_mission->last_secret_level);
	else
		/* No secret levels */
#endif
		snprintf(level_text, sizeof(level_text), DXX_LEVEL_FORMAT_LEADER DXX_LEVEL_FORMAT_TRAILER, TXT_LEVEL_, Current_mission->last_level);
#undef DXX_LEVEL_FORMAT_TRAILER
#undef DXX_LEVEL_FORMAT_LEADER

	nm_set_item_text(m[optnum], level_text); optnum++;

	nm_set_item_input(m[optnum], opt.slevel); optnum++;
	nm_set_item_text(m[optnum], TXT_OPTIONS); optnum++;

	opt.mode = optnum;
	nm_set_item_radio(m[optnum], TXT_ANARCHY, Netgame.gamemode == network_game_type::anarchy, 0); opt.anarchy=optnum; optnum++;
	nm_set_item_radio(m[optnum], TXT_TEAM_ANARCHY, Netgame.gamemode == network_game_type::team_anarchy, 0); opt.team_anarchy=optnum; optnum++;
	nm_set_item_radio(m[optnum], TXT_ANARCHY_W_ROBOTS, Netgame.gamemode == network_game_type::robot_anarchy, 0); opt.robot_anarchy=optnum; optnum++;
	nm_set_item_radio(m[optnum], TXT_COOPERATIVE, Netgame.gamemode == network_game_type::cooperative, 0); opt.coop=optnum; optnum++;
#if DXX_BUILD_DESCENT == 2
	nm_set_item_radio(m[optnum], "Capture the flag", Netgame.gamemode == network_game_type::capture_flag, 0); opt.capture=optnum; optnum++;

	if (HoardEquipped() != hoard_availability_state::Missing)
	{
		nm_set_item_radio(m[optnum], "Hoard", Netgame.gamemode == network_game_type::hoard, 0); opt.hoard=optnum; optnum++;
		nm_set_item_radio(m[optnum], "Team Hoard", Netgame.gamemode == network_game_type::team_hoard, 0); opt.team_hoard=optnum; optnum++;
	}
	else
	{
		opt.hoard = opt.team_hoard = 0; // NOTE: Make sure if you use these, use them in connection with HoardEquipped() only!
	}
#endif
	nm_set_item_radio(m[optnum], "Bounty", Netgame.gamemode == network_game_type::bounty, 0); opt.mode_end=opt.bounty=optnum; optnum++;

	nm_set_item_text(m[optnum], ""); optnum++;

	const auto closed{underlying_value(Netgame.game_flag & netgame_rule_flags::closed)};
	nm_set_item_radio(m[optnum], "Open game", !Netgame.RefusePlayers && closed, 1); optnum++;
	opt.closed = optnum;
	nm_set_item_radio(m[optnum], TXT_CLOSED_GAME, closed, 1); optnum++;
	opt.refuse = optnum;
	nm_set_item_radio(m[optnum], "Restricted Game              ",Netgame.RefusePlayers,1); optnum++;

	opt.maxnet = optnum;
	opt.update_max_players_string();
	nm_set_item_slider(m[optnum], opt.srmaxnet, Netgame.max_numplayers - 2, 0, Netgame.max_numplayers - 2, opt.max_numplayers_saved_text); optnum++;
	
	opt.moreopts=optnum;
	nm_set_item_menu(  m[optnum], "Advanced Options"); optnum++;

	Assert(optnum <= 20);

#if DXX_USE_TRACKER
	if (Netgame.TrackerNATWarned == TrackerNATHolePunchWarn::Unset)
	{
		const unsigned choice = nm_messagebox_str(menu_title{"NAT Hole Punch"}, nm_messagebox_tie("Yes, let Internet users join", "No, I will configure my router"),
menu_subtitle{"Rebirth now supports automatic\n"
"NAT hole punch through the\n"
"tracker.\n\n"
"This allows Internet users to\n"
"join your game, even if you do\n"
"not configure your router for\n"
"hosting.\n\n"
"Do you want to use this feature?"});
		if (choice <= 1)
			Netgame.TrackerNATWarned = static_cast<TrackerNATHolePunchWarn>(choice + 1);
	}
#endif

	const int i = newmenu_do2(menu_title{nullptr}, menu_subtitle{TXT_NETGAME_SETUP}, unchecked_partial_range(m, optnum), net_udp_game_param_handler, &opt, opt.start_game);

	if (i < 0)
		net_udp_close();

	write_netgame_profile(&Netgame);

	return (i >= 0) ? window_event_result::close : window_event_result::handled;
}

namespace {

static void net_udp_set_game_mode(const network_game_type gamemode)
{
	Show_kill_list = show_kill_list_mode::_1;

	if (gamemode == network_game_type::anarchy)
		Game_mode = game_mode_flags::anarchy_no_robots;
	else if (gamemode == network_game_type::robot_anarchy)
		Game_mode = game_mode_flags::anarchy_with_robots;
	else if (gamemode == network_game_type::cooperative) 
		Game_mode = game_mode_flags::cooperative;
#if DXX_BUILD_DESCENT == 2
	else if (gamemode == network_game_type::capture_flag)
		{
		 Game_mode = game_mode_flags::capture_flag;
		Show_kill_list = show_kill_list_mode::team_kills;
		}
	else if (const auto hoard{HoardEquipped()}; hoard != hoard_availability_state::Missing && gamemode == network_game_type::hoard)
		Game_mode = game_mode_flags::hoard;
	else if (hoard != hoard_availability_state::Missing && gamemode == network_game_type::team_hoard)
		 {
		Game_mode = game_mode_flags::team_hoard;
 		Show_kill_list = show_kill_list_mode::team_kills;
		 }
#endif
	else if (gamemode == network_game_type::bounty)
		Game_mode = game_mode_flags::bounty;
	else if (gamemode == network_game_type::team_anarchy)
	{
		Game_mode = game_mode_flags::team_anarchy_no_robots;
		Show_kill_list = show_kill_list_mode::team_kills;
	}
	else
		Int3();
}

static void net_udp_spectator_rebind_players()
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	for (objnum_t i = 0; i <= Highest_object_index; ++i)
	{
		const auto &obj = *vmobjptr(i);
		if (obj.type != object_type::OBJ_PLAYER && obj.type != object_type::OBJ_GHOST)
			continue;
		const auto id = get_player_id(obj);
		if (!id || id >= N_players)
			continue;
		/* The spectator snapshot carries ships named by their player slot.
		 * Point the player table at the snapshot ship so subsequent pdata
		 * frames move it. */
		vmplayerptr(id)->objnum = i;
		/* object_rw does not carry player_info, so seed the scoreboard fields
		 * the HUD reads from the authoritative sync roster. */
		auto &player_info = vmobjptr(i)->ctype.player_info;
		player_info.mission.score = Netgame.player_score[id];
		player_info.net_kills_total = Netgame.player_kills[id];
		player_info.net_killed_total = Netgame.killed[id];
	}
}

void net_udp_read_sync_packet(const std::span<const uint8_t> data, const _sockaddr &sender_addr)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	auto &vmobjptridx = Objects.vmptridx;
	if (!data.empty() && !net_udp_process_game_info_heavy(data, sender_addr, true))
		return;
	/* The host's self-sync passes empty data, so it can never be a spectator
	 * session.  A client's spectate slot arrives in the heavy game info. */
	const bool spectator_session = !data.empty() &&
		Netgame.protocol.udp.your_spectator != ::dcx::spectator_no_slot;
	if (!spectator_session && rejoin_objects == rejoin_object_phase::fixed_slots && Network_rejoined)
	{
		// The final sync can arrive before the checksum packet on UDP.
		special_reset_objects(LevelUniqueObjectState, LevelSharedRobotInfoState.Robot_info);
		rejoin_objects = rejoin_object_phase::complete;
	}

	N_players = Netgame.numplayers;
	GameUniqueState.Difficulty_level = Netgame.difficulty;
	Network_status = Netgame.game_status;

	if (Netgame.segments_checksum != my_segments_checksum)
	{
		Network_status = network_state::menu;
		net_udp_close();
		nm_messagebox_str(menu_title{TXT_ERROR}, nm_messagebox_tie(TXT_OK), menu_subtitle{TXT_NETLEVEL_NMATCH});
		throw multi::level_checksum_mismatch();
	}

	// Discover my player number

	auto &temp_callsign = InterfaceUniqueState.PilotName;
	
	Player_num = spectator_session ? 0 : MULTI_PNUM_UNDEF;

	for (unsigned i = 0; i < N_players; ++i)
	{
		if (!spectator_session && i == Netgame.protocol.udp.your_index && Netgame.players[i].callsign == temp_callsign)
		{
			if (Player_num!=MULTI_PNUM_UNDEF) {
				Int3(); // Hey, we've found ourselves twice
				Network_status = network_state::menu;
				return; 
			}
			change_playernum_to(i);
		}
		auto &plr = *vmplayerptr(i);
		plr.callsign = Netgame.players[i].callsign;
		plr.connected = Netgame.players[i].connected;
		/* The host is authoritative for the roster.  A slot is a compacted
		 * hole only when it is disconnected *and* its callsign has been
		 * cleared by pruning.  Sync this here, because a dedicated level
		 * change does not call multi_new_game() and the slot may have been
		 * pruned while this client stayed connected across the transition. */
		plr.vacated = multi_rejoin::observed_slot_is_vacated(multi_rejoin::roster_source::sync,
			Netgame.players[i].connected == player_connection_status::disconnected,
			Netgame.players[i].callsign[0u] == '\0');
		auto &objp = *vmobjptr(plr.objnum);
		auto &player_info = objp.ctype.player_info;
		player_info.net_kills_total = Netgame.player_kills[i];
		player_info.net_killed_total = Netgame.killed[i];
		if ((Network_rejoined) || spectator_session || (i != Player_num))
			player_info.mission.score = Netgame.player_score[i];
	}
	/* Slots beyond the transmitted roster are unused; never leave a stale
	 * compacted-hole flag on them. */
	for (unsigned i = N_players; i < MAX_PLAYERS; ++i)
		vmplayerptr(i)->vacated = false;
	kill_matrix = Netgame.kills;

	if (spectator_session)
	{
		/* Slot 0 is the dedicated host and stays a virtual, non-playing slot.
		 * A spectator has no player object, ship, score, or team. */
		get_local_player().connected = player_connection_status::dedicated_host;
		Netgame.players[0].connected = player_connection_status::dedicated_host;
		UDP_client_spectating = true;
		Network_rejoined = 0;
		rejoin_objects = rejoin_object_phase::complete;
		/* Bind the snapshot ships to the player table before the camera
		 * follows one of them. */
		net_udp_spectator_rebind_players();
		multi_spectator_begin(Netgame.protocol.udp.your_spectator, Netgame.num_spectators, Netgame.max_spectators);
		net_udp_clear_delayed_pdata();
		Network_status = network_state::playing;
		multi_sort_kill_list();
		return;
	}

	if (Player_num >= MAX_PLAYERS)
	{
		Network_status = network_state::menu;
		throw multi::local_player_not_playing();
	}

#if DXX_BUILD_DESCENT == 1
	{
		auto &player_info = get_local_plrobj().ctype.player_info;
		PlayerCfg.NetlifeKills -= player_info.net_kills_total;
		PlayerCfg.NetlifeKilled -= player_info.net_killed_total;
	}
#endif

	auto &plr = get_local_player();
	if (Network_rejoined)
	{
		net_udp_process_monitor_vector(Netgame.monitor_vector);
		plr.time_level = Netgame.level_time;
	}

	team_kills = Netgame.team_kills;
	plr.connected = player_connection_status::playing;
	Netgame.players[Player_num].connected = player_connection_status::playing;
	Netgame.players[Player_num].rank=GetMyNetRanking();

	if (!Network_rejoined)
	{
		for (unsigned i = 0; i < NumNetPlayerPositions; ++i)
		{
			const auto &&o = vmobjptridx(vcplayerptr(i)->objnum);
			const auto &p = Player_init[Netgame.locations[i]];
			o->pos = p.pos;
			o->orient = p.orient;
			obj_relink(vmobjptr, vmsegptr, o, vmsegptridx(p.segnum));
		}
	}

	/* The server assigns this pilot's first spawn in the sync data.  Always
	 * obey it; the only fallback is a missing or invalid assignment (an older
	 * server), where start 0 belongs to a dedicated host that never plays.
	 */
	Network_assigned_start = -1;
	if (const auto assigned = Netgame.locations[Player_num]; assigned < NumNetPlayerPositions && (assigned != 0 || !multi_has_dedicated_host(Netgame)))
		Network_assigned_start = assigned;
	/* Without a rejoin, the loop above already placed this ship on its assigned
	 * start.  Do not leave the assignment behind for a later respawn to find.
	 */
	if (!Network_rejoined)
		Network_assigned_start = -1;

	get_local_plrobj().type = object_type::OBJ_PLAYER;

	net_udp_clear_delayed_pdata();
	Network_status = network_state::playing;
	multi_sort_kill_list();
}

}
}

namespace {

static int net_udp_send_sync(void)
{
	const auto supported_start_positions_on_level{NumNetPlayerPositions};
	// Without a dedicated host in slot 0, every slot needs a start position
	Netgame.max_numplayers = std::min<unsigned>(Netgame.max_numplayers, multi_max_netgame_slots(Netgame));
	// Check if there are enough starting positions
	if (supported_start_positions_on_level < Netgame.max_numplayers)
	{
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "Not enough start positions\n(set %d got %d)\nNetgame aborted", Netgame.max_numplayers, supported_start_positions_on_level);
		// Tell everyone we're bailing
		Netgame.numplayers = 0;
		for (unsigned i = 1; i < N_players; ++i)
		{
			if (vcplayerptr(i)->connected == player_connection_status::disconnected)
				continue;
			const auto &addr = Netgame.players[i].protocol.udp.addr;
			multi::udp::dispatch->kick_player(addr, kick_player_reason::aborted);
			net_udp_send_game_info(addr, &addr, upid::game_info);
		}
		net_udp_broadcast_game_info(upid::game_info_lite);
		return -1;
	}

	// Randomize their starting locations...
	d_srand(static_cast<fix>(timer_query()));
	for (auto &plr : partial_range(Players, supported_start_positions_on_level))
		if (auto &connected = plr.connected; player_connection_is_participant(connected))
			connected = player_connection_status::playing; // Get rid of endlevel connect statuses
	Netgame.locations = {};
	auto &&locations = partial_range(Netgame.locations, supported_start_positions_on_level);
	std::iota(locations.begin(), locations.end(), 0);
	if (!(Game_mode & GM_MULTI_COOP))
	{
		/* In cooperative games, use the locations in sequential order.
		 * In non-cooperative games, shuffle.
		 *
		 * High quality randomness is not required here.  Anything that
		 * seems random to users replaying a level should suffice.
		 */
		std::minstd_rand mrd(timer_query());
		std::shuffle(locations.begin(), locations.end(), mrd);
	}

	// Push current data into the sync packet

	net_udp_update_netgame();
	Netgame.game_status = network_state::playing;
	Netgame.segments_checksum = my_segments_checksum;

	for (unsigned i = 0; i < N_players; ++i)
	{
		if (vcplayerptr(i)->connected == player_connection_status::disconnected || i == Player_num)
			continue;
		const auto &addr = Netgame.players[i].protocol.udp.addr;
		net_udp_send_game_info(addr, &addr, upid::sync);
	}

	net_udp_read_sync_packet({}, Netgame.players[0].protocol.udp.addr); // Read it myself, as if I had sent it
	return 0;
}

}

namespace dsx {
namespace {
static int net_udp_select_players()
{
	int j;
	char text[MAX_PLAYERS+4][45];
	char subtitle[50];
	unsigned save_nplayers;              //how may people would like to join

	if (Netgame.ShufflePowerupSeed)
	{
		unsigned seed{0};
		try {
			seed = std::random_device()();
			if (!seed)
				/* random_device can return any number, including zero.
				 * Rebirth treats zero specially, interpreting it as a
				 * request not to shuffle.  Prevent a zero from
				 * random_device being interpreted as a request not to
				 * shuffle.
				 */
				seed = 1;
		} catch (const std::exception &e) {
			con_printf(CON_URGENT, "Failed to generate random number: %s", e.what());
			/* Fall out without setting `seed`, so that the option is
			 * disabled until the user notices the message and
			 * resolves the problem.
			 */
		}
		Netgame.ShufflePowerupSeed = seed;
	}

	net_udp_add_player(UDP_sequence_request_packet{GetMyNetRanking(), InterfaceUniqueState.PilotName, 0}, {});
	start_poll_menu_items spd;
		
	for (unsigned i = 0; i < MAX_PLAYERS + 4; ++i) {
		snprintf(text[i], sizeof(text[i]), "%u. ", i + 1);
		nm_set_item_checkbox(spd.m[i], text[i], 0);
	}

	spd.m[0].value = 1;                         // Assume server will play...

	const auto &&rankstr = GetRankStringWithSpace(Netgame.players[Player_num].rank);
	snprintf( text[0], sizeof(text[0]), "%d. %s%s%-20s", 1, rankstr.first, rankstr.second, static_cast<const char *>(get_local_player().callsign));

	snprintf(subtitle, sizeof(subtitle), "%s %d %s", TXT_TEAM_SELECT, Netgame.max_numplayers, TXT_TEAM_PRESS_ENTER);

#if DXX_USE_TRACKER
	if (udp_tracker_enabled())
	{
		TrackerAckStatus = TrackerAckState::TACK_NOCONNECTION;
		TrackerAckTime = timer_query();
		udp_tracker_register();
	}
#endif

GetPlayersAgain:
	j = newmenu_do2(menu_title{nullptr}, menu_subtitle{subtitle}, spd.m, net_udp_start_poll, &spd, 1);

	save_nplayers = N_players;

	if (j<0) 
	{
		// Aborted!
		// Dump all players and go back to menu mode
abort:
		// Tell everyone we're bailing
		Netgame.numplayers = 0;
		for (unsigned i = 1; i < save_nplayers; ++i)
		{
			if (vcplayerptr(i)->connected == player_connection_status::disconnected)
				continue;
			const auto &addr = Netgame.players[i].protocol.udp.addr;
			multi::udp::dispatch->kick_player(addr, kick_player_reason::aborted);
			net_udp_send_game_info(addr, &addr, upid::game_info);
		}
		net_udp_broadcast_game_info(upid::game_info_lite);
		Netgame.numplayers = save_nplayers;

		Network_status = network_state::menu;
#if DXX_USE_TRACKER
		if (udp_tracker_enabled())
			udp_tracker_unregister();
#endif
		return(0);
	}
	// Count number of players chosen

	N_players = 0;
	range_for (auto &i, partial_const_range(spd.m, save_nplayers))
	{
		if (i.value)
			N_players++;
	}
	
	if ( N_players > Netgame.max_numplayers) {
		nm_messagebox(menu_title{TXT_ERROR}, {TXT_OK}, "%s %d %s", TXT_SORRY_ONLY, Netgame.max_numplayers, TXT_NETPLAYERS_IN);
		N_players = save_nplayers;
		goto GetPlayersAgain;
	}

// Let host join without Client available. Let's see if our players like that
	// Remove players that aren't marked.
	N_players = 0;
	for (unsigned i = 0; i < save_nplayers; ++i)
	{
		if (spd.m[i].value) 
		{
			if (std::cmp_greater(i, N_players))
			{
				Netgame.players[N_players].callsign = Netgame.players[i].callsign;
				Netgame.players[N_players].rank=Netgame.players[i].rank;
			}
			vmplayerptr(N_players)->connected = player_connection_status::playing;
			N_players++;
		}
		else
		{
			multi::udp::dispatch->kick_player(Netgame.players[i].protocol.udp.addr, kick_player_reason::dork);
		}
	}

	range_for (auto &i, partial_range(Netgame.players, N_players, Netgame.players.size()))
	{
		i.callsign = {};
		i.rank = netplayer_info::player_rank::None;
	}

#if DXX_BUILD_DESCENT == 1
	if (Netgame.gamemode == network_game_type::team_anarchy)
#elif DXX_BUILD_DESCENT == 2
	if (Netgame.gamemode == network_game_type::team_anarchy ||
	    Netgame.gamemode == network_game_type::capture_flag ||
		Netgame.gamemode == network_game_type::team_hoard)
#endif
		 if (run_blocking_newmenu<net_udp_select_teams_menu>(N_players, *grd_curcanv) == -1)
			goto abort;
	return(1);
}
}
}

namespace {

static int net_udp_start_game()
{
	int i;

	i = udp_open_socket(slot_udp_game, UDP_MyPort);

	if (i != 0)
		return 0;
	
	if (UDP_MyPort != UDP_PORT_DEFAULT)
		i = udp_open_socket(slot_udp_default, UDP_PORT_DEFAULT); // Default port open for Broadcasts

	if (i != 0)
		return 0;

	d_srand(static_cast<fix>(timer_query()));
	Netgame.protocol.udp.GameID=d_rand();

	N_players = 0;
	Netgame.game_status = network_state::starting;
	Netgame.numplayers = 0;

	Network_status = network_state::starting;
	net_udp_cancel_resync();
	UDP_request_limits = {};

	net_udp_set_game_mode(Netgame.gamemode);

	Netgame.protocol.udp.your_index = 0; // I am Host. I need to know that y'know? For syncing later.
	Netgame.protocol.udp.your_spectator = ::dcx::spectator_no_slot;
	
	if (!net_udp_select_players()
		|| StartNewLevel(Netgame.levelnum) == window_event_result::close)
	{
		Game_mode = {};
		return 0;	// see if we want to tweak the game we setup
	}
	state_set_next_autosave(GameUniqueState, Netgame.MPGameplayOptions.AutosaveInterval);
	net_udp_broadcast_game_info(upid::game_info_lite); // game started. broadcast our current status to everyone who wants to know

	return 1;	// don't keep params menu or mission listbox (may want to join a game next time)
}

static int net_udp_wait_for_sync(void)
{
	char text[60];
	int choice{0};
	
	Network_status = network_state::waiting;
	rejoin_objects = rejoin_object_phase::waiting;
	Network_rejoined = 0;
	Network_assigned_start = -1;
	UDP_client_start_held = false;

	std::array<newmenu_item, 2> m{{
		newmenu_item::nm_item_text{text},
		newmenu_item::nm_item_text{TXT_NET_LEAVE},
	}};
	if (!net_udp_send_request())
	{
		Network_status = network_state::menu;
		return(-1);
	}

	snprintf(text, sizeof(text), "%s\n'%s' %s", TXT_NET_WAITING, static_cast<const char *>(Netgame.players.front().callsign), TXT_NET_TO_ENTER );

	while (choice > -1)
	{
		timer_update();
		choice = newmenu_do2(menu_title{nullptr}, menu_subtitle{TXT_WAIT}, m, net_udp_sync_poll, static_cast<char *>(text));
	}

	if (Network_status != network_state::playing)
	{
		const std::array<uint8_t, 1> buf{{
			underlying_value(upid::quit_joining)
		}};
		dxx_sendto(buf, Netgame.players[0].protocol.udp.addr);
		N_players = 0;
		Game_mode = {};
		return(-1);     // they cancelled
	}
	return(0);
}

static int net_udp_request_poll( newmenu *,const d_event &event, const unused_newmenu_userdata_t *)
{
	// Polling loop for waiting-for-requests menu
	int num_ready{0};

	if (event.type != event_type::window_draw)
		return 0;
	net_udp_listen();
	net_udp_timeout_check(timer_query());

	range_for (auto &i, partial_const_range(Players, N_players))
	{
		if (i.connected == player_connection_status::playing || i.connected == player_connection_status::disconnected)
			num_ready++;
	}

	if (std::cmp_equal(num_ready, N_players)) // All players have checked in or are disconnected
	{
		timer_delay_ms(50);
		return -2;
	}
	
	return 0;
}

static int net_udp_wait_for_requests(void)
{
	// Wait for other players to load the level before we send the sync
	int choice;
	std::array<newmenu_item, 1> m{{
		newmenu_item::nm_item_text{TXT_NET_LEAVE},
	}};
	Network_status = network_state::waiting;
	net_udp_flush();

	get_local_player().connected = player_connection_status::playing;

menu:
	choice = newmenu_do2(menu_title{nullptr}, menu_subtitle{TXT_WAIT}, m, net_udp_request_poll, unused_newmenu_userdata);

	if (choice == -1)
	{
		// User aborted
		choice = nm_messagebox_str(menu_title{nullptr}, nm_messagebox_tie(TXT_YES, TXT_NO, TXT_START_NOWAIT), menu_subtitle{TXT_QUITTING_NOW});
		if (choice == 2) {
			N_players = 1;
			return 0;
		}
		if (choice != 0)
			goto menu;
		
		// User confirmed abort
		
		for (unsigned i = 0; i < N_players; ++i)
		{
			if (vcplayerptr(i)->connected != player_connection_status::disconnected && i != Player_num)
			{
				multi::udp::dispatch->kick_player(Netgame.players[i].protocol.udp.addr, kick_player_reason::aborted);
			}
		}
		return -1;
	}
	else if (choice != -2)
		goto menu;

	return 0;
}

}

namespace dsx {
#ifdef __EMSCRIPTEN__
namespace {
bool solo_anarchy = false;
}

window_event_result net_udp_start_solo_anarchy()
{
	net_udp_init(); // Calls multi_new_game(), which resets objects and initializes player stats.
	InitPlayerObject();
	solo_anarchy = true;
	Netgame.gamemode = network_game_type::anarchy;
	Netgame.MouselookFlags = MouselookMode::MPAnarchy;
	Netgame.PitchLockFlags = MouselookMode::MPAnarchy;
	Netgame.difficulty = PlayerCfg.DefaultDifficulty;
	Netgame.AllowedItems = Netgame.MaskAllKnownAllowedItems;
	Netgame.levelnum = 1;
	Netgame.max_numplayers = MAX_PLAYABLE_PLAYERS;
	Netgame.numplayers = N_players = 1;
	Netgame.game_status = Network_status = network_state::playing;
	Netgame.players[0].callsign = get_local_player().callsign = InterfaceUniqueState.PilotName;
	Netgame.players[0].connected = get_local_player().connected = player_connection_status::playing;
	GameUniqueState.Difficulty_level = Netgame.difficulty;
	net_udp_set_game_mode(Netgame.gamemode);
	return StartNewLevel(1);
}
#endif
namespace multi {
namespace udp {
/* Do required syncing after each level, before starting new one */
window_event_result dispatch_table::level_sync() const
{
#ifdef __EMSCRIPTEN__
	if (solo_anarchy)
	{
		Network_assigned_start = 0;
		Network_rejoined = 1; // StartLevel(1) applies the assigned initial spawn.
		return window_event_result::handled;
	}
#endif
#if DXX_DEDICATED
	dedicated_level_ready();
	return window_event_result::handled;
#endif
	int result{0};

	UDP_MData = {};
	net_udp_noloss_init_mdata_queue();
	if (multi_i_am_master())
		net_udp_cancel_resync();

	net_udp_flush(); // Flush any old packets

	if (N_players == 0)
		result = net_udp_wait_for_sync();
	else if (multi_i_am_master())
	{
		result = net_udp_wait_for_requests();
		if (!result)
			result = net_udp_send_sync();
	}
	else
		result = net_udp_wait_for_sync();

	if (result)
	{
		get_local_player().connected = player_connection_status::disconnected;
		dispatch->send_endlevel_packet();
		show_menus();
		net_udp_close();
		return window_event_result::close;
	}
	return window_event_result::handled;
}
}
}

namespace {

int net_udp_do_join_game()
{
	if (Netgame.game_status == network_state::endlevel)
	{
		struct error_game_between_levels : passive_messagebox
		{
			error_game_between_levels() :
				passive_messagebox(menu_title{TXT_SORRY}, menu_subtitle{TXT_NET_GAME_BETWEEN2}, TXT_OK, grd_curscreen->sc_canvas)
				{
				}
		};
		run_blocking_newmenu<error_game_between_levels>();
		return 0;
	}

	// Check for valid mission name
	{
		mission_entry_predicate mission_predicate;
		mission_predicate.filesystem_name = multi_has_dedicated_host(Netgame)
			? dedicated_mission_name(Netgame.mission_name) : static_cast<const char *>(Netgame.mission_name);
#ifdef __EMSCRIPTEN__
		/* Fetch a missing server mission before looking it up; the menu may block. */
		if (multi_has_dedicated_host(Netgame) && *mission_predicate.filesystem_name && !mission_file_exists(mission_predicate.filesystem_name))
			/* Netgame carries no mission SHA-256 (only the name), so the
			 * manifest's per-file SHA-256 digests are the integrity check. */
			dxx_web_download_mission(mission_predicate.filesystem_name, "");
#endif
#if DXX_BUILD_DESCENT == 2
		/* FIXME: This should be set to true and the version set
		 * accordingly.  However, currently the host does not provide
		 * the mission version to the guests.
		 */
		mission_predicate.check_version = false;
#endif
	if (const auto errstr = load_mission_by_name(mission_predicate, mission_name_type::guess))
	{
		struct error_mission_not_found :
			std::array<char, 96>,
			passive_messagebox
		{
			error_mission_not_found(const char *errstr) :
				passive_messagebox(menu_title{nullptr}, menu_subtitle{prepare_subtitle(*this, errstr)}, TXT_OK, grd_curscreen->sc_canvas)
				{
				}
			static const char *prepare_subtitle(std::array<char, 96> &b, const char *errstr)
			{
				auto r = b.data();
				std::snprintf(r, b.size(), "%s\n\n%s", TXT_MISSION_NOT_FOUND, errstr);
				return r;
			}
		};
		run_blocking_newmenu<error_mission_not_found>(errstr);
		return 0;
	}
	}

#if DXX_BUILD_DESCENT == 2
	if (is_D2_OEM)
	{
		if (Netgame.levelnum>8)
		{
			struct error_using_oem_data : passive_messagebox
			{
				error_using_oem_data() :
					passive_messagebox(menu_title{nullptr}, menu_subtitle{"You are using OEM game data.  You can only play the first 8 levels."}, TXT_OK, grd_curscreen->sc_canvas)
					{
					}
			};
			run_blocking_newmenu<error_using_oem_data>();
			return 0;
		}
	}

	if (is_MAC_SHARE)
	{
		if (Netgame.levelnum > 4)
		{
			struct error_using_mac_shareware : passive_messagebox
			{
				error_using_mac_shareware() :
					passive_messagebox(menu_title{nullptr}, menu_subtitle{"You are using Mac shareware data.  You can only play the first 4 levels."}, TXT_OK, grd_curscreen->sc_canvas)
					{
					}
			};
			run_blocking_newmenu<error_using_mac_shareware>();
			return 0;
		}
	}

	if (HoardEquipped() == hoard_availability_state::Missing && (Netgame.gamemode == network_game_type::hoard || Netgame.gamemode == network_game_type::team_hoard))
	{
		struct error_hoard_not_available : passive_messagebox
		{
			error_hoard_not_available() :
				passive_messagebox(menu_title{TXT_SORRY}, menu_subtitle{"That is a hoard game.\nYou do not have HOARD.HAM installed.\nYou cannot join."}, TXT_OK, grd_curscreen->sc_canvas)
				{
				}
		};
		run_blocking_newmenu<error_hoard_not_available>();
		return 0;
	}

	Network_status = network_state::browsing; // We are looking at a game menu
#endif

	if (net_udp_can_join_netgame(&Netgame) == join_netgame_status_code::game_in_disallowed_state)
	{
		struct error_cannot_join_game : passive_messagebox
		{
			error_cannot_join_game() :
				passive_messagebox(menu_title{TXT_SORRY}, menu_subtitle{Netgame.numplayers == Netgame.max_numplayers ? TXT_GAME_FULL : TXT_IN_PROGRESS}, TXT_OK, grd_curscreen->sc_canvas)
				{
				}
		};
		run_blocking_newmenu<error_cannot_join_game>();
		return 0;
	}

	// Choice is valid, prepare to join in
	if (Netgame.levelnum < Current_mission->last_secret_level || Netgame.levelnum > Current_mission->last_level)
	{
		nm_messagebox_str(menu_title{TXT_ERROR}, nm_messagebox_tie(TXT_OK), menu_subtitle{TXT_NETLEVEL_NMATCH});
		return 0;
	}
	GameUniqueState.Difficulty_level = Netgame.difficulty;
	change_playernum_to(1);

	net_udp_set_game_mode(Netgame.gamemode);

	return StartNewLevel(Netgame.levelnum) == window_event_result::handled;     // look ma, we're in a game!!! (If level syncing didn't fail -kreatordxx)
}

}

namespace multi {
namespace udp {
void dispatch_table::leave_game() const
{
	int nsave;

	dispatch->do_protocol_frame(1, 1);

	if (multi_i_am_master())
	{
		net_udp_cancel_resync();

		Netgame.numplayers = 0;
		nsave=N_players;
		N_players=0;
		for (unsigned i = 1; std::cmp_less(i, nsave); ++i)
		{
			if (vcplayerptr(i)->connected == player_connection_status::disconnected)
				continue;
			const auto &addr = Netgame.players[i].protocol.udp.addr;
			net_udp_send_game_info(addr, &addr, upid::game_info);
		}
		net_udp_broadcast_game_info(upid::game_info_lite);
		N_players=nsave;
#if DXX_USE_TRACKER
		if (udp_tracker_enabled())
			udp_tracker_unregister();
#endif
	}

	get_local_player().connected = player_connection_status::disconnected;
	change_playernum_to(0);
#if DXX_BUILD_DESCENT == 2
	write_player_file();
#endif

	net_udp_flush();
	net_udp_close();
}
}
}
}

namespace dcx {
namespace {

static void net_udp_flush(const transport_slot slot)
{
	if (!UDP_Transport.is_open(slot))
		return;
	unsigned i{0};
	struct _sockaddr sender_addr{};
	std::array<uint8_t, UPID_MAX_SIZE> packet;
	while (i < UDP_PACKETS_PER_LISTEN && udp_receive_packet(slot, packet, sender_addr) >= 0)
		++i;
	if (i)
		con_printf(CON_VERBOSE, "Flushed %u datagrams from transport %u", i, static_cast<unsigned>(slot));
}

void net_udp_flush()
{
	for (unsigned i = 0; i != slot_count; ++i)
		net_udp_flush(static_cast<transport_slot>(i));
}

}
}

namespace {

void net_udp_listen()
{
	_sockaddr sender_addr{};
	std::array<uint8_t, UPID_MAX_SIZE> packet;
	std::array<bool, slot_count> drained{};
	unsigned remaining = UDP_PACKETS_PER_LISTEN;
	while (remaining)
	{
		bool received = false;
		// Share the budget across sockets so traffic on either port can be serviced.
		for (unsigned i = 0; remaining && i < slot_count; ++i)
		{
			if (drained[i])
				continue;
			sender_addr = {};
			const auto size = udp_receive_packet(static_cast<transport_slot>(i), packet, sender_addr);
			if (size < 0)
			{
				drained[i] = true;
				continue;
			}
			received = true;
			UDP_CurrentReceiveSlot = static_cast<transport_slot>(i);
			--remaining;
			if (size)
				net_udp_process_packet(LevelSharedRobotInfoState, std::span{packet}.first(size), sender_addr);
		}
		if (!received)
			break;
	}
	net_udp_release_delayed_pdata();
}

}

namespace dsx {
namespace multi {
namespace udp {

void dispatch_table::send_data(const std::span<const uint8_t> buf, const multiplayer_data_priority priority) const
{
#ifdef __EMSCRIPTEN__
	if (solo_anarchy)
		return;
#endif
	assert(Game_mode & GM_MULTI);
	const auto len = buf.size();
#if DXX_HAVE_POISON_VALGRIND
	DXX_CHECK_MEM_IS_DEFINED(buf);
#endif

	/* Build a span describing the region of UDP_MData.mbuf that is available
	 * to be written, by skipping over any bytes already queued.
	 */
	auto outspan{std::span{UDP_MData.mbuf}.subspan(UDP_MData.mbuf_size)};
	if (outspan.size() < len)
	{
		/* The remaining space is too small to write the new message.  Force an
		 * early send, which should clear the buffer.
		 */
#ifndef NDEBUG
		const auto check{buf[0]};
#endif
		net_udp_send_mdata(0, timer_query());
		if (UDP_MData.mbuf_size != 0)
			Int3();
#ifndef NDEBUG
		assert(check == buf[0]);
#endif
		outspan = {UDP_MData.mbuf /* mbuf_size == 0, so no need to call subspan() to adjust the pointer */};
	}
	/* Build a subspan of `outspan` for the side effect of causing the standard
	 * library to check that `len <= outspan.size()` is satisfied.  Debugging
	 * implementations may report an assertion failure if the check is
	 * unsatisfied, which is better than allowing memory corruption.
	 */
	std::ranges::copy(buf, outspan.subspan(0, len).data());
	UDP_MData.mbuf_size += len;

	if (priority != multiplayer_data_priority::_0)
		net_udp_send_mdata(priority == multiplayer_data_priority::_2 ? 1 : 0, timer_query());
}

}
}
}

namespace {

void net_udp_timeout_check(fix64 time)
{
	static fix64 last_timeout_time = 0;
	if (time>=last_timeout_time+F1_0)
	{
		// Check for player timeouts
		for (playernum_t i = 0; i < N_players; i++)
		{
			if (i != Player_num && vcplayerptr(i)->connected != player_connection_status::disconnected)
			{
				if ((Netgame.players[i].LastPacketTime == 0) || (Netgame.players[i].LastPacketTime > time))
				{
					Netgame.players[i].LastPacketTime = time;
				}
				else if ((time - Netgame.players[i].LastPacketTime) > UDP_TIMEOUT)
				{
					multi_disconnect_player(i);
				}
			}
		}
		last_timeout_time = time;
	}
	for (unsigned i = 0; i != UDP_spectators.size(); ++i)
	{
		auto &s = UDP_spectators[i];
		if (!s.active)
			continue;
		if (s.last_packet == 0 || s.last_packet > time)
			s.last_packet = time;
		else if (time - s.last_packet > UDP_TIMEOUT)
			net_udp_remove_spectator(i);
	}
}

}

namespace dsx {
namespace multi {
namespace udp {
void dispatch_table::send_position_update() const
{
	if (!(Game_mode & GM_NETWORK) || !UDP_Transport.active() || !Netgame.PacketsPerSec)
		return;

	using clock = std::chrono::steady_clock;
	const auto now = clock::now();
	const auto interval = std::chrono::duration_cast<clock::duration>(std::chrono::seconds{1}) / Netgame.PacketsPerSec;
	static auto last_pdata_time = now - interval;
	const auto elapsed_intervals = (now - last_pdata_time) / interval;
	if (!elapsed_intervals)
		return;

	// Skip missed slots after a stall. Send only the current simulation state.
	last_pdata_time += interval * elapsed_intervals;
	net_udp_send_pdata();
#if DXX_BUILD_DESCENT == 2
	multi_send_thief_frame();
#endif
}

void dispatch_table::do_protocol_frame(int force, int listen) const
{
	auto &LevelUniqueControlCenterState = LevelUniqueObjectState.ControlCenterState;
	static fix64 last_mdata_time = 16, last_endlevel_time = 32, last_bcast_time = 48, last_resync_time = 64;

	if (!(Game_mode&GM_NETWORK) || !UDP_Transport.active())
		return;

	const fix64 time = timer_update();

	// Relay ready datagrams before timers, retries and join maintenance.
	if (DXX_DEDICATED && listen)
		net_udp_listen();

	if (WaitForRefuseAnswer && time>(RefuseTimeLimit+(F1_0*12)))
		WaitForRefuseAnswer=0;

	if (force || (time >= (last_mdata_time+(F1_0/10))))
	{
		last_mdata_time = time;
		multi_send_robot_frame();
		net_udp_send_mdata(0, time);
	}

	net_udp_noloss_process_queue(time);

	if ((Network_send_objects || VerifyPlayerJoined != -1) && time >= UDP_sync_deadline)
	{
		const auto address = UDP_sync_player.udp_addr;
		net_udp_cancel_resync();
		kick_player(address, kick_player_reason::pkttimeout);
	}
	else if (VerifyPlayerJoined != -1 && time >= last_resync_time + F1_0)
	{
		last_resync_time = time;
		net_udp_resend_sync_due_to_packet_loss(UDP_sync_player.udp_addr);
	}
#if DXX_DEDICATED
	if (listen)
	{
		const auto now = timer_query();
		net_udp_tick_start_hold(now);
		if (now >= UDP_start_sync_retry)
		{
			UDP_start_sync_retry = now + F1_0;
			for (unsigned i = 1; i < N_players; ++i)
				if (UDP_start_sync_pending[i])
					net_udp_resend_sync_due_to_packet_loss(Netgame.players[i].protocol.udp.addr);
		}
	}
#endif

	if (!DXX_DEDICATED && time >= last_endlevel_time + F1_0 && LevelUniqueControlCenterState.Control_center_destroyed)
	{
		last_endlevel_time = time;
		dispatch->send_endlevel_packet();
	}

	// broadcast lite_info every 10 seconds
	if (multi_i_am_master() && time>=last_bcast_time+(F1_0*10))
	{
		last_bcast_time = time;
		net_udp_broadcast_game_info(upid::game_info_lite);
#if DXX_USE_TRACKER
		if (udp_tracker_enabled())
			udp_tracker_register();
#endif
	}

	net_udp_ping_frame(time);
	if (UDP_client_spectating && !multi_i_am_master() && time > UDP_last_spectator_keepalive + F1_0)
	{
		UDP_last_spectator_keepalive = time;
		const auto wire = udp_packet::write_spectate_keepalive();
		dxx_sendto(wire, Netgame.players[0].protocol.udp.addr);
	}
#if DXX_USE_TRACKER
	udp_tracker_verify_ack_timeout();
#endif

	if (listen)
	{
		net_udp_timeout_check(time);
		if (!DXX_DEDICATED)
			net_udp_listen();
		if (Network_send_objects)
			net_udp_send_objects(network_player_added);
		if (Network_sending_extras && VerifyPlayerJoined==-1)
			net_udp_send_extras();
		net_udp_send_spectator_objects();
	}

	udp_traffic_stat();
}
}
}
}

namespace {

/* CODE FOR PACKET LOSS PREVENTION - START */
/* This code tries to make sure that packets with opcode upid::mdata_pneedack aren't lost and sent and received in order. */
static void net_udp_noloss_compact_queue()
{
	const auto begin = UDP_mdata_queue.begin();
	const auto end = begin + UDP_mdata_queue_highest;
	const auto next = std::remove_if(begin, end, [](const UDP_mdata_store &packet) {
		return packet.player_ack.all();
	});
	UDP_mdata_queue_highest = std::distance(begin, next);
}

static void net_udp_noloss_client_failed()
{
	Netgame.PacketLossPrevention = 0;
	const auto g{Game_wind};
	if (g)
		g->set_visible(0);
	nm_messagebox_str(menu_title{nullptr}, nm_messagebox_tie(TXT_OK), menu_subtitle{"You left the game. You failed\nsending important packets.\nSorry."});
	if (g)
		g->set_visible(1);
	multi_quit_game = 1;
	game_leave_menus();
}

static UDP_mdata_store *net_udp_noloss_add_queue_pkt(const fix64 time, const std::span<const uint8_t> data, const playernum_t origin, const player_acknowledgement_mask &player_ack)
{
	if (UDP_mdata_queue_highest == UDP_MDATA_STOR_QUEUE_SIZE)
		net_udp_noloss_compact_queue();
	if (UDP_mdata_queue_highest == UDP_MDATA_STOR_QUEUE_SIZE)
	{
		// On the host, every live entry counts against at least one recipient's quota.
		Assert(!multi_i_am_master());
		if (!multi_i_am_master())
			net_udp_noloss_client_failed();
		return nullptr;
	}

	auto &packet = UDP_mdata_queue[UDP_mdata_queue_highest++];
	packet.pkt_initial_timestamp = time;
	packet.Player_num = origin;
	packet.player_ack = player_ack;
	packet.data_size = data.size();
	std::ranges::copy(data, packet.data.begin());
	for (unsigned i = 0; i < MAX_PLAYERS; ++i)
	{
		if (player_ack[i])
			continue;
		packet.pkt_timestamp[i] = time;
		auto &sequence = UDP_mdata_trace[i].pkt_num_tosend;
		packet.pkt_num[i] = sequence;
		sequence = sequence == UDP_MDATA_PKT_NUM_MAX ? UDP_MDATA_PKT_NUM_MIN : sequence + 1;
	}
	return &packet;
}

/*
 * We have received a MDATA packet. Send ACK response to sender!
 * Make sure this packet has the expected packet number so we get them all in order. If not, reject it and await further packets.
 * Also check in our UDP_mdata_trace list, if we got this packet already. If yes, return 0 so do not process it!
 */
static int net_udp_noloss_validate_mdata(uint32_t pkt_num, ubyte sender_pnum, const _sockaddr &sender_addr)
{
	if (pkt_num < UDP_MDATA_PKT_NUM_MIN || pkt_num > UDP_MDATA_PKT_NUM_MAX)
		return 0;
	ubyte pkt_sender_pnum = sender_pnum;
	std::size_t len{0};

	// If we are a client, we get all our packets from the host.
	if (!multi_i_am_master())
		sender_pnum = 0;

	// Check if this comes from a valid IP
	if (sender_addr != Netgame.players[sender_pnum].protocol.udp.addr)
		return 0;

        // Prepare the ACK (but do not send, yet)
	std::array<uint8_t, udp_packet::mdata_ack_size> buf;
        buf[len] = underlying_value(upid::mdata_ack);											len++;
        buf[len] = Player_num;												len++;
        buf[len] = pkt_sender_pnum;											len++;
	PUT_INTEL_INT(&buf[len], pkt_num);										len += 4;

        // Make sure this is the packet we are expecting!
        if (UDP_mdata_trace[sender_pnum].pkt_num_torecv != pkt_num)
        {
                range_for (auto &i, partial_const_range(UDP_mdata_trace[sender_pnum].pkt_num, UDP_MDATA_STOR_QUEUE_SIZE))
                {
                        if (pkt_num == i) // We got this packet already - need to REsend ACK
                        {
                                con_printf(CON_VERBOSE, "P#%u: Resending MData ACK for pkt %i we already got by pnum %i",Player_num, pkt_num, sender_pnum);
                                dxx_sendto(buf, sender_addr);
                                return 0;
                        }
                }
                con_printf(CON_VERBOSE, "P#%u: Rejecting MData pkt %i - expected %i by pnum %i",Player_num, pkt_num, UDP_mdata_trace[sender_pnum].pkt_num_torecv, sender_pnum);
                return 0; // Not the right packet and we haven't gotten it, yet either. So bail out and wait for the right one.
        }

	con_printf(CON_VERBOSE, "P#%u: Sending MData ACK for pkt %i by pnum %i",Player_num, pkt_num, sender_pnum);
	dxx_sendto(buf, sender_addr);

	UDP_mdata_trace[sender_pnum].cur_slot++;
	if (std::cmp_greater_equal(UDP_mdata_trace[sender_pnum].cur_slot, UDP_MDATA_STOR_QUEUE_SIZE))
		UDP_mdata_trace[sender_pnum].cur_slot = 0;
	UDP_mdata_trace[sender_pnum].pkt_num[UDP_mdata_trace[sender_pnum].cur_slot] = pkt_num;
	UDP_mdata_trace[sender_pnum].pkt_num_torecv++;
	if (UDP_mdata_trace[sender_pnum].pkt_num_torecv > UDP_MDATA_PKT_NUM_MAX)
		UDP_mdata_trace[sender_pnum].pkt_num_torecv = UDP_MDATA_PKT_NUM_MIN;
	return 1;
}

/* We got an ACK by a player. Set this player slot to positive! */
void net_udp_noloss_got_ack(const std::span<const uint8_t> data, const _sockaddr &sender_addr)
{
	const auto ack = udp_packet::read_mdata_ack(data, Player_num);
	if (!ack || sender_addr != Netgame.players[ack->sender].protocol.udp.addr)
		return;

	for (unsigned i = 0; i < UDP_mdata_queue_highest; ++i)
	{
		auto &packet = UDP_mdata_queue[i];
		if (!packet.player_ack[ack->sender] && ack->sequence == packet.pkt_num[ack->sender] && ack->origin == packet.Player_num)
		{
			con_printf(CON_VERBOSE, "P#%u: Got MData ACK for pkt_num %u from pnum %u for pnum %u", Player_num, ack->sequence, ack->sender, ack->origin);
			packet.player_ack[ack->sender] = 1;
			break;
		}
	}
}

/* Init/Free the queue. Call at start and end of a game or level. */
void net_udp_noloss_init_mdata_queue(void)
{
	UDP_mdata_queue_highest=0;
	con_printf(CON_VERBOSE, "P#%u: Clearing MData store/trace list",Player_num);
	UDP_mdata_queue = {};
	for (unsigned i = 0; i < MAX_PLAYERS; ++i)
		net_udp_noloss_clear_mdata_trace(i);
}

/* Reset the trace list for given player when (dis)connect happens */
void net_udp_noloss_clear_mdata_trace(ubyte player_num)
{
	con_printf(CON_VERBOSE, "P#%u: Clearing trace list for %i",Player_num, player_num);
	multi_reset_position_sequence(player_num);
	::dcx::anticheat::runtime::respawned(player_num);
	for (auto &packet : std::span{UDP_mdata_queue}.first(UDP_mdata_queue_highest))
		packet.player_ack[player_num] = 1;
	UDP_plp_ingress[player_num] = {};
	UDP_mdata_trace[player_num].pkt_num = {};
	UDP_mdata_trace[player_num].cur_slot = 0;
	UDP_mdata_trace[player_num].pkt_num_torecv = UDP_MDATA_PKT_NUM_MIN;
	UDP_mdata_trace[player_num].pkt_num_tosend = UDP_MDATA_PKT_NUM_MIN;
}

/*
 * The main queue-process function.
 * Check if we can remove a packet from queue, and check if there are packets in queue which we need to re-send
 */
void net_udp_noloss_process_queue(const fix64 time)
{
	if (!(Game_mode & GM_NETWORK) || !UDP_Transport.active() || !Netgame.PacketLossPrevention)
		return;

	std::size_t resent_bytes = 0;
	player_acknowledgement_mask timed_out;
	for (auto &packet : std::span{UDP_mdata_queue}.first(UDP_mdata_queue_highest))
	{
		if (packet.player_ack.all())
			continue;
		for (unsigned player = 0; player < MAX_PLAYERS; ++player)
		{
			if (packet.player_ack[player])
				continue;
			if (!multi_slot_accepts_mdata(player, vcplayerptr(player)->connected, multi_i_am_master()))
			{
				packet.player_ack[player] = 1;
				continue;
			}
			if (time >= packet.pkt_initial_timestamp + UDP_TIMEOUT)
			{
				timed_out[player] = 0;
				continue;
			}
			if (resent_bytes >= UPID_MAX_SIZE / 2 || time < packet.pkt_timestamp[player] + F1_0 / 4)
				continue;

			packet.pkt_timestamp[player] = time;
			std::array<uint8_t, 6 + UPID_MDATA_BUF_SIZE> buf;
			buf[0] = underlying_value(upid::mdata_pneedack);
			buf[1] = packet.Player_num;
			PUT_INTEL_INT(&buf[2], packet.pkt_num[player]);
			std::ranges::copy(std::span{packet.data}.first(packet.data_size), buf.begin() + 6);
			const auto wire = std::span{buf}.first(6 + packet.data_size);
			dxx_sendto(wire, Netgame.players[player].protocol.udp.addr);
			resent_bytes += wire.size();
		}
	}

	net_udp_noloss_compact_queue();
	if (!multi_i_am_master())
	{
		if (!timed_out.all())
			net_udp_noloss_client_failed();
		return;
	}
	for (unsigned player = 1; player < N_players; ++player)
		if (!timed_out[player] && vcplayerptr(player)->connected == player_connection_status::playing)
			multi::udp::dispatch->kick_player(Netgame.players[player].protocol.udp.addr, kick_player_reason::pkttimeout);
}

}
/* CODE FOR PACKET LOSS PREVENTION - END */

namespace {

bool net_udp_send_mdata_to(const std::span<const uint8_t> payload, const playernum_t origin,
	const bool reliable, const fix64 time, player_acknowledgement_mask recipients)
{
	if (recipients.all() || payload.empty() || payload.size() > UPID_MDATA_BUF_SIZE)
		return true;

	player_acknowledgement_mask over_quota;
	if (reliable && multi_i_am_master())
	{
		per_player_array<unsigned> recipient_pending{};
		for (const auto &packet : std::span{UDP_mdata_queue}.first(UDP_mdata_queue_highest))
		{
			if (packet.player_ack.all())
				continue;
			for (unsigned i = 1; i < N_players; ++i)
				recipient_pending[i] += !packet.player_ack[i];
		}

		for (unsigned i = 1; i < N_players; ++i)
		{
			if (!recipients[i] && recipient_pending[i] >= UDP_MDATA_RECIPIENT_QUOTA)
			{
				recipients[i] = 1;
				over_quota[i] = 0;
			}
		}
	}

	if (!recipients.all())
	{
		// Reserve sequence numbers and store the payload before sending any copies.
		const auto packet = reliable ? net_udp_noloss_add_queue_pkt(time, payload, origin, recipients) : nullptr;
		if (reliable && !packet)
			return false;

		std::array<uint8_t, 6 + UPID_MDATA_BUF_SIZE> buf;
		const auto header = udp_packet::mdata_header_size(reliable);
		buf[0] = underlying_value(reliable ? upid::mdata_pneedack : upid::mdata_pnorm);
		buf[1] = origin;
		std::ranges::copy(payload, buf.begin() + header);
		for (unsigned i = 0; i < N_players; ++i)
		{
			if (recipients[i])
				continue;
			if (packet)
				PUT_INTEL_INT(&buf[2], packet->pkt_num[i]);
			dxx_sendto(std::span{buf}.first(header + payload.size()), Netgame.players[i].protocol.udp.addr);
		}
	}

	for (unsigned i = 1; i < N_players; ++i)
		if (!over_quota[i] && vcplayerptr(i)->connected == player_connection_status::playing)
			multi::udp::dispatch->kick_player(Netgame.players[i].protocol.udp.addr, kick_player_reason::pkttimeout);
	return true;
}

bool net_udp_send_mdata_to_spectators(const std::span<const uint8_t> payload, const playernum_t origin)
{
	if (payload.empty() || payload.size() > UPID_MDATA_BUF_SIZE)
		return true;
	std::array<uint8_t, 6 + UPID_MDATA_BUF_SIZE> buf;
	const auto header = udp_packet::mdata_header_size(false);
	buf[0] = underlying_value(upid::mdata_pnorm);
	buf[1] = static_cast<uint8_t>(origin);
	std::ranges::copy(payload, buf.begin() + header);
	net_udp_send_to_spectators(std::span{buf}.first(header + payload.size()));
	return true;
}

void net_udp_route_mdata(const d_level_shared_robot_info_state &robot_state, std::span<const uint8_t> payload,
	const playernum_t origin, const bool reliable, const fix64 time)
{
	struct player_payload
	{
		std::array<uint8_t, UPID_MDATA_BUF_SIZE> bytes;
		std::size_t size = 0;
	};
	per_player_array<player_payload> routed;
	std::array<uint8_t, UPID_MDATA_BUF_SIZE> spectator_bytes;
	std::size_t spectator_size = 0;
	const bool from_client = origin != Player_num;
	const auto allowed = multi_get_allowed_fire_items(Netgame);
	const auto granted_level = map_granted_flags_to_laser_level(Netgame.SpawnGrantedItems);
	bool can_score = false;
#if DXX_BUILD_DESCENT == 2
	if (from_client && (game_mode_capture_flag(Game_mode) || game_mode_hoard(Game_mode)))
	{
		const auto &obj = *LevelUniqueObjectState.Objects.vcptr(vcplayerptr(origin)->objnum);
		can_score = +(obj.ctype.player_info.powerup_flags & player_flag::has_team_flag);
	}
#endif
	while (!payload.empty())
	{
		const auto command = read_multiplayer_command(payload);
		if (!command)
			return;
#if DXX_DEDICATED
		// A frozen match still carries chat and quits; nothing else mutates the game.
		if (from_client && UDP_match_frozen && !::dcx::match_over_allows_command(command->type))
			continue;
#endif
		if (from_client && !authorize_client_command(*command, origin, allowed, granted_level, Game_mode, can_score))
			continue;
		/* Weapon fire is additionally checked against the server's shadow
		 * inventory and per-weapon refire intervals.  Only the authoritative
		 * server does this.
		 */
		if (from_client && multi_i_am_master())
		{
			using ::dcx::anticheat::runtime::check_primary_fire;
			using ::dcx::anticheat::runtime::check_secondary_fire;
			const auto type = command->type;
			if (type == multiplayer_command_t::MULTI_FIRE || type == multiplayer_command_t::MULTI_FIRE_TRACK || type == multiplayer_command_t::MULTI_FIRE_BOMB)
			{
				const auto raw = command->bytes[2];
				const auto now = static_cast<double>(timer_query()) / static_cast<double>(F1_0);
				::dcx::anticheat::runtime::fire_result fire_result;
				if (raw == FLARE_ADJUST)
				{
					/* Flares are not inventory items. */
				}
				else if (raw >= MISSILE_ADJUST)
				{
					const auto index = static_cast<unsigned>(raw - MISSILE_ADJUST);
					if (index < MAX_SECONDARY_WEAPONS)
					{
						const auto weapon = static_cast<secondary_weapon_index>(index);
						const auto wait = ::dcx::anticheat::fix_to_units(Weapon_info[Secondary_weapon_to_weapon_info[weapon]].fire_wait);
						const auto interval = std::max(0.05, wait * ::dcx::anticheat::runtime::settings().fire_interval_scale);
						fire_result = check_secondary_fire(origin, weapon, interval, now);
					}
				}
				else if (raw < MAX_PRIMARY_WEAPONS)
				{
					const auto weapon = static_cast<primary_weapon_index>(raw);
					const auto wait = ::dcx::anticheat::fix_to_units(Weapon_info[Primary_weapon_to_weapon_info[weapon]].fire_wait);
					const auto interval = std::max(0.05, wait * ::dcx::anticheat::runtime::settings().fire_interval_scale);
					fire_result = check_primary_fire(origin, weapon, interval, now);
				}
				if (!fire_result.allowed)
					continue;
				replay_note_weapon_fire(origin, raw);
			}
		}

#if DXX_BUILD_DESCENT == 2
		// Only the host may resolve a final boss defeat.
		if (from_client && command->type == multiplayer_command_t::MULTI_ROBOT_EXPLODE &&
			!multi_client_can_explode_robot(robot_state.Robot_info,
				command->bytes.first<command_length<multiplayer_command_t::MULTI_ROBOT_EXPLODE>>()))
			continue;
		if (command->type == multiplayer_command_t::MULTI_CAPTURE_BONUS || command->type == multiplayer_command_t::MULTI_ORB_BONUS)
			can_score = false;
#endif

		std::bitset<MAX_PLAYERS> chat_recipients;
		chat_recipients.set();
		bool stream_to_spectators = true;
		if (command->type == multiplayer_command_t::MULTI_MESSAGE)
		{
			std::array<char, MAX_MESSAGE_LEN + 1> message;
			copy_multiplayer_display_text(command->bytes.subspan(2), message);
			const auto addressee = multi_chat_addressee(message.data());
			chat_recipients = multi_chat_recipients(addressee, origin);
			/* Private lines stay private.  A spectator sees public chat only. */
			stream_to_spectators = addressee.empty();
#if DXX_DEDICATED
			// /admin lines (including their passwords) are handled here and never relayed,
			// not even to the server's own chat display or to an addressed player.
			if (from_client && ::dcx::admin::is_admin_chat(message.data()))
			{
				dedicated_admin_chat(origin, message.data());
				continue;
			}
			// The dedicated server consumes map vote commands instead of relaying them.
			if (mapvote::is_vote_command(message.data()))
			{
				chat_recipients.reset();
				chat_recipients.set(Player_num);
				stream_to_spectators = false;
			}
			else if (from_client && dedicated_admin_is_muted(origin))
				continue;
			else if (from_client && addressee.empty())
				// Stream the public line to a waiting lobby.  Addressed chat
				// stays private, and the engine-side hook sanitizes and
				// rate-limits the line before the gateway sees it.
				dedicated_chat_observe(origin, message.data());
			if (from_client && stream_to_spectators)
				replay_note_chat(origin, message.data());
#endif
		}

		if (stream_to_spectators && spectator_size + command->bytes.size() <= spectator_bytes.size())
		{
			std::ranges::copy(command->bytes, spectator_bytes.begin() + spectator_size);
			spectator_size += command->bytes.size();
		}

		for (unsigned i = 0; i < N_players; ++i)
		{
			if (i == origin || (i != Player_num && vcplayerptr(i)->connected != player_connection_status::playing) ||
				!chat_recipients[i])
				continue;
			auto &target = routed[i];
			std::ranges::copy(command->bytes, target.bytes.begin() + target.size);
			target.size += command->bytes.size();
		}
	}

	// Peers with identical payloads can share one retransmit entry.
	for (unsigned i = 1; i < N_players; ++i)
	{
		const auto bytes = std::span{routed[i].bytes}.first(routed[i].size);
		if (bytes.empty() || vcplayerptr(i)->connected != player_connection_status::playing)
			continue;
		player_acknowledgement_mask recipients;
		recipients[i] = 0;
		for (unsigned j = i + 1; j < N_players; ++j)
		{
			if (vcplayerptr(j)->connected == player_connection_status::playing &&
				std::ranges::equal(bytes, std::span{routed[j].bytes}.first(routed[j].size)))
			{
				recipients[j] = 0;
				routed[j].size = 0;
			}
		}
		if (!net_udp_send_mdata_to(bytes, origin, reliable, time, recipients))
			return;
	}
	if (spectator_size)
		net_udp_send_mdata_to_spectators(std::span{spectator_bytes}.first(spectator_size), origin);
	if (from_client)
		multi_process_bigdata(robot_state, origin, std::span{routed[Player_num].bytes}.first(routed[Player_num].size));
}

}

namespace dsx {
namespace multi {
namespace udp {

void dispatch_table::send_data_direct(const std::span<const uint8_t> data, const playernum_t pnum, const int needack) const
{
	if (!(Game_mode & GM_NETWORK) || !UDP_Transport.active() || pnum >= N_players ||
		!multi_slot_accepts_mdata(pnum, vcplayerptr(pnum)->connected, multi_i_am_master()))
		return;

	if (!multi_i_am_master() && pnum != 0)
		Error("Client sent direct data to non-Host in net_udp_send_mdata_direct()!\n");

	player_acknowledgement_mask recipients;
	recipients[pnum] = 0;
	net_udp_send_mdata_to(data, Player_num, needack && Netgame.PacketLossPrevention, timer_query(), recipients);
}

}
}
}

namespace {

void net_udp_send_mdata(const int needack, const fix64 time)
{
	if (!(Game_mode & GM_NETWORK) || !UDP_Transport.active() || !UDP_MData.mbuf_size)
		return;

	// A send may disconnect a peer and queue a new multiplayer command.
	const auto outgoing = UDP_MData;
	UDP_MData.mbuf_size = 0;
	const auto payload = std::span{outgoing.mbuf}.first(outgoing.mbuf_size);
	const bool reliable = needack && Netgame.PacketLossPrevention;
	if (multi_i_am_master())
		net_udp_route_mdata(LevelSharedRobotInfoState, payload, Player_num, reliable, time);
	else
	{
		player_acknowledgement_mask recipients;
		recipients[0] = 0;
		net_udp_send_mdata_to(payload, Player_num, reliable, time, recipients);
	}
}

void net_udp_process_mdata(const d_level_shared_robot_info_state &robot_state, const std::span<const uint8_t> data, const _sockaddr &sender_addr, const bool needack)
{
	if (!udp_packet::valid_mdata_size(data, needack) || (needack && !Netgame.PacketLossPrevention))
		return;
	const auto pnum = data[1];
	if (!udp_packet::valid_player(pnum, N_players) || (pnum == Player_num && !multi_spectator_active()))
		return;
#if DXX_DEDICATED
	const bool voting = Network_status == network_state::endlevel && UDP_vote_state &&
		UDP_vote_state->phase == udp_packet::vote_phase::voting;
	if (Network_status != network_state::playing && !voting)
		return;
#else
	if (Network_status != network_state::playing && Network_status != network_state::endlevel && Network_status != network_state::waiting)
		return;
#endif

	const bool host = multi_i_am_master();
	if (sender_addr != Netgame.players[host ? pnum : 0].protocol.udp.addr ||
		(host && (DXX_DEDICATED ? vcplayerptr(pnum)->connected != player_connection_status::playing :
			vcplayerptr(pnum)->connected == player_connection_status::disconnected)))
		return;
	if (needack && !net_udp_noloss_validate_mdata(GET_INTEL_INT(&data[2]), pnum, sender_addr))
		return;

	const auto payload = data.subspan(udp_packet::mdata_header_size(needack));
	const auto time = timer_query();
	// Charge only new reliable packets, independently of other peers' ACKs.
	if (host && needack && !UDP_plp_ingress[pnum].allow(time, UDP_MDATA_ORIGIN_INTERVAL, UDP_MDATA_ORIGIN_BURST))
	{
		multi::udp::dispatch->kick_player(sender_addr, kick_player_reason::pkttimeout);
		return;
	}
#if DXX_DEDICATED
	if (voting)
	{
		// Accept ballot chat during intermission without dispatching gameplay commands.
		auto commands = payload;
		while (const auto command = read_multiplayer_command(commands))
			if (command->type == multiplayer_command_t::MULTI_MESSAGE && command->bytes[1] == pnum)
			{
				std::array<char, MAX_MESSAGE_LEN + 1> message;
				copy_multiplayer_display_text(command->bytes.subspan(2), message);
				dedicated_mapvote_handle_chat(pnum, message.data());
			}
		return;
	}
#endif
	if (host)
		net_udp_route_mdata(robot_state, payload, pnum, needack, time);
	else
		multi_process_bigdata(robot_state, pnum, payload);
}

void net_udp_send_pdata()
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptr = Objects.vmptr;
	std::array<uint8_t, upid_length<upid::pdata>> buf;

	if (!(Game_mode&GM_NETWORK) || !UDP_Transport.active())
		return;
	auto &plr = get_local_player();
	/* A dedicated host has connected == dedicated_host, so it never sends a
	 * position of its own.
	 */
	if (plr.connected != player_connection_status::playing)
		return;
	if (!(Network_status == network_state::playing || Network_status == network_state::endlevel))
		return;

	udp_packet::write_pdata_v2(buf, udp_packet::pdata_v2{
		.player = static_cast<uint8_t>(Player_num),
		.status = plr.connected,
		.qpp = build_quaternionpos(vmobjptr(plr.objnum)),
		.seq = static_cast<uint16_t>(multi_next_position_sequence()),
		.sender_ms = static_cast<uint32_t>((timer_query() * 1000) / F1_0),
	});

	if (multi_i_am_master())
	{
		for (unsigned i = 1; i < MAX_PLAYERS; ++i)
			if (vcplayerptr(i)->connected != player_connection_status::disconnected)
				dxx_sendto(buf, Netgame.players[i].protocol.udp.addr);
	}
	else
	{
		dxx_sendto(buf, Netgame.players[0].protocol.udp.addr);
	}
}

/* Position packets held back by -net-sim-lag and -net-sim-jitter.  Jitter is
 * independent per packet, so the queue is not delivered in arrival order.
 */
struct delayed_pdata
{
	double release_time;
	std::array<uint8_t, udp_packet::pdata_v2_size> data;
	_sockaddr sender_addr;
};

constexpr std::size_t max_delayed_pdata = 1024;
std::vector<delayed_pdata> Delayed_pdata;

void net_udp_process_pdata(const upid_rspan<upid::pdata> data, const _sockaddr &sender_addr)
{
	if (DXX_DEDICATED || !net_sim_config().enabled())
		return net_udp_process_pdata_now(data, sender_addr);
	const double now = static_cast<double>(timer_query()) / static_cast<double>(F1_0);
	const auto release = net_sim_schedule(now);
	if (!release || Delayed_pdata.size() >= max_delayed_pdata)
		return;
	delayed_pdata d{*release, {}, sender_addr};
	std::copy(data.begin(), data.end(), d.data.begin());
	Delayed_pdata.push_back(std::move(d));
}

/* Packets still held back belong to the level or game that is ending; drop them
 * instead of releasing them into the next one.
 */
void net_udp_clear_delayed_pdata()
{
	Delayed_pdata.clear();
}

void net_udp_release_delayed_pdata()
{
	if (Delayed_pdata.empty())
		return;
	const double now = static_cast<double>(timer_query()) / static_cast<double>(F1_0);
	const auto first_not_due = std::stable_partition(Delayed_pdata.begin(), Delayed_pdata.end(), [now](const delayed_pdata &d) { return d.release_time <= now; });
	std::vector<delayed_pdata> due(std::make_move_iterator(Delayed_pdata.begin()), std::make_move_iterator(first_not_due));
	Delayed_pdata.erase(Delayed_pdata.begin(), first_not_due);
	std::stable_sort(due.begin(), due.end(), [](const delayed_pdata &a, const delayed_pdata &b) { return a.release_time < b.release_time; });
	for (const auto &d : due)
		net_udp_process_pdata_now(d.data, d.sender_addr);
}

void net_udp_process_pdata_now(const upid_rspan<upid::pdata> data, const _sockaddr &sender_addr)
{
	if (!(+(Game_mode & GM_NETWORK) && (Network_status == network_state::playing || Network_status == network_state::endlevel)))
		return;
#if DXX_DEDICATED
	// A frozen match accepts no movement.
	if (UDP_match_frozen)
		return;
#endif

	const auto packet = udp_packet::read_pdata_v2(data);
	if (!packet)
		return;
	const playernum_t playernum = packet->player;
	if (!udp_packet::valid_player(playernum, N_players) || playernum == Player_num)
		return;
	/* The virtual host in slot 0 of a dedicated game has no ship. */
	if (vcplayerptr(playernum)->connected == player_connection_status::dedicated_host)
		return;
	if (sender_addr != Netgame.players[multi_i_am_master() ? playernum : 0].protocol.udp.addr)
		return;
	if (packet->status != player_connection_status::playing)
		return;
	if (DXX_DEDICATED && vcplayerptr(playernum)->connected != player_connection_status::playing)
		return;

	UDP_frame_info pd{};
	pd.Player_num = playernum;
	pd.connected = packet->status;
	pd.qpp = packet->qpp;
	const auto segment = static_cast<uint16_t>(packet->qpp.segment);
	if (const auto s = vmsegidx_t::check_nothrow_index(segment); s && segment < Segments.get_count())
		pd.qpp.segment = *s;
	else
		return;
	pd.sequence = packet->seq;
	pd.sender_ms = packet->sender_ms;

	/* Anti-cheat: only the authoritative server judges positions.  The check
	 * runs before relaying so that a rejected or clamped position never
	 * propagates to the other clients.
	 */
	std::span<const uint8_t> relay_data{data};
	std::array<uint8_t, udp_packet::pdata_v2_size> clamped_wire;
	if (multi_i_am_master())
	{
		const auto now = static_cast<double>(timer_query()) / static_cast<double>(F1_0);
		const auto verdict = ::dcx::anticheat::runtime::check_position(playernum, ::dcx::anticheat::movement_sample{
			.pos = pd.qpp.pos,
			.vel = pd.qpp.vel,
			.segment = segment,
			.time = now,
		});
		if (verdict.reject)
			return;
		if (verdict.clamped)
		{
			pd.qpp.pos = verdict.pos;
			pd.qpp.vel = verdict.vel;
			auto wire = *packet;
			wire.qpp.pos = verdict.pos;
			wire.qpp.vel = verdict.vel;
			udp_packet::write_pdata_v2(clamped_wire, wire);
			relay_data = clamped_wire;
		}
	}

	if (multi_i_am_master()) // I am host - must relay this packet to others!
	{
		const unsigned ppn = pd.Player_num;
		if (ppn > 0 && ppn < N_players && vcplayerptr(ppn)->connected == player_connection_status::playing)
		{
			for (unsigned i = 1; i < MAX_PLAYERS; ++i)
			{
				// not to sender or disconnected/waiting players - right.
				if (i == ppn)
					continue;
				auto &iplr = *vcplayerptr(i);
				if (iplr.connected != player_connection_status::disconnected && iplr.connected != player_connection_status::waiting)
					dxx_sendto(relay_data, Netgame.players[i].protocol.udp.addr);
			}
			net_udp_send_to_spectators(relay_data);
		}
	}

	net_udp_read_pdata_packet (&pd);
}

void net_udp_read_pdata_packet(UDP_frame_info *pd)
{
	auto &Objects = LevelUniqueObjectState.Objects;
	auto &vmobjptridx = Objects.vmptridx;
	const unsigned TheirPlayernum = pd->Player_num;
	auto &tplr = *vmplayerptr(TheirPlayernum);
	const auto TheirObjnum{tplr.objnum};

	if (multi_i_am_master())
	{
		if (tplr.connected == player_connection_status::disconnected)
			return;
#if DXX_DEDICATED
		UDP_start_sync_pending[TheirPlayernum] = false;
#endif
		// A position update confirms the late joiner's sync.
		if (std::cmp_equal(TheirPlayernum, VerifyPlayerJoined))
			VerifyPlayerJoined = -1;
	}
	else
	{
		// only by reading pdata a client can know if a player reconnected. So do that here.
		// NOTE: we might do this somewhere else - maybe with a sync packet like when adding a fresh player.
		if (tplr.connected == player_connection_status::disconnected && pd->connected == player_connection_status::playing)
		{
			tplr.connected = player_connection_status::playing;
			/* A pdata frame from a live player proves the slot is no longer
			 * a compacted hole.  Without this, a slot pruned on a public
			 * server before a level change could stay hidden forever. */
			tplr.vacated = multi_rejoin::observed_slot_is_vacated(multi_rejoin::roster_source::live_packet, false, false);

			if (Newdemo_state == ND_STATE_RECORDING)
				newdemo_record_multi_reconnect(TheirPlayernum);

			digi_play_sample( sound_effect::SOUND_HUD_MESSAGE, F1_0);
			const auto &&rankstr = GetRankStringWithSpace(Netgame.players[TheirPlayernum].rank);
			HUD_init_message(HM_MULTI, "%s%s'%s' %s", rankstr.first, rankstr.second, static_cast<const char *>(vcplayerptr(TheirPlayernum)->callsign), TXT_REJOIN);

			multi_send_score();

			net_udp_noloss_clear_mdata_trace(TheirPlayernum);
		}
	}

	if (vcplayerptr(TheirPlayernum)->connected != player_connection_status::playing || TheirPlayernum == Player_num)
		return;

	const auto TheirObj = vmobjptridx(TheirObjnum);
	Netgame.players[TheirPlayernum].LastPacketTime = timer_query();

	// do not read the packet unless the level is loaded.
	if (vcplayerptr(Player_num)->connected == player_connection_status::disconnected || vcplayerptr(Player_num)->connected == player_connection_status::waiting)
                return;
	if (!multi_accept_pdata_sequence(TheirPlayernum, pd->sequence))
		return;
	//------------ Read the player's ship's object info ----------------------
	extract_quaternionpos(Objects.vmptr, vmsegptr, TheirObj, pd->qpp);
	if (TheirObj->movement_source == object::movement_type::physics)
		set_thrust_from_velocity(TheirObj);
	/* The object keeps the authoritative pose, which hit detection and
	 * muzzle checks use.  The smoother only affects how the ship is drawn.
	 */
	net_smooth_on_pdata(TheirPlayernum, TheirObj, pd->sequence, pd->sender_ms);
}

}

#if DXX_BUILD_DESCENT == 2
namespace dsx {
namespace {

static bool net_udp_send_smash_lights(const playernum_t pnum)
{
	rejoin_mdata_batch batch{pnum};
	for (; UDP_sync_light_segment < Segments.get_count(); ++UDP_sync_light_segment)
	{
		const auto segp = vcsegptridx(static_cast<segnum_t>(UDP_sync_light_segment));
		if (const auto light_subtracted = segp->unique_segment::light_subtracted;
			light_subtracted != sidemask_t{} && !batch.append(multi_build_light(segp, light_subtracted)))
			break;
	}
	batch.flush();
	return UDP_sync_light_segment == Segments.get_count();
}

static void net_udp_send_fly_thru_triggers(const playernum_t pnum)
{
	rejoin_mdata_batch batch{pnum};
	range_for (const auto &&t, LevelUniqueWallSubsystemState.Triggers.vcptridx)
		if (+(t->flags & trigger_behavior_flags::disabled))
			batch.add(multi_build_start_trigger(t));
	batch.flush();
}

static void net_udp_send_player_flags()
 {
	for (playernum_t i=0;i<N_players;i++)
	multi_send_flags(i);
 }

}
}
#endif

namespace {

// Send the ping list in regular intervals
void net_udp_ping_frame(fix64 time)
{
	static fix64 PingTime = 0;
	
	if ((PingTime + F1_0) < time)
	{
		std::array<uint8_t, upid_length<upid::ping>> buf{};
		std::size_t len{0};
		
		buf[0] = underlying_value(upid::ping);							len++;
		memcpy(&buf[len], &time, 8);						len += 8;
		range_for (auto &i, partial_const_range(Netgame.players, 1u, MAX_PLAYERS))
		{
			PUT_INTEL_INT(&buf[len], i.ping);		len += 4;
		}
		
		for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		{
			if (vcplayerptr(i)->connected == player_connection_status::disconnected)
				continue;
			dxx_sendto(buf, Netgame.players[i].protocol.udp.addr);
		}
		PingTime = time;
	}
}

// Got a PING from host. Apply the pings to our players and respond to host.
void net_udp_process_ping(const upid_rspan<upid::ping> data, const _sockaddr &sender_addr)
{
	std::array<uint8_t, upid_length<upid::pong>> buf;

	if (Netgame.players[0].protocol.udp.addr != sender_addr)
		return;
	if (multi_has_dedicated_host(Netgame))
		Netgame.players[0].LastPacketTime = timer_query();

	const auto ping = ::dcx::read_ping_packet(data);
	memcpy(&buf[2], &ping.time, 8);
	unsigned index = 1;
	range_for (auto &i, partial_range(Netgame.players, 1u, MAX_PLAYERS))
	{
		i.ping = ping.player_pings[index++];
	}
	
	buf[0] = underlying_value(upid::pong);
	buf[1] = Player_num;
	dxx_sendto(buf, sender_addr);
}

// Got a PONG from a client. Check the time and add it to our players.
void net_udp_process_pong(const upid_rspan<upid::pong> data, const _sockaddr &sender_addr)
{
	const auto pong = ::dcx::read_pong_packet(data);
	const unsigned playernum = pong.player;
	if (playernum >= MAX_PLAYERS || playernum < 1)
		return;
	if (sender_addr != Netgame.players[playernum].protocol.udp.addr)
		return;
	if (DXX_DEDICATED && playernum < N_players &&
		vcplayerptr(playernum)->connected != player_connection_status::disconnected)
		Netgame.players[playernum].LastPacketTime = timer_query();
	fix64 client_pong_time = pong.time;
	const fix64 delta64 = timer_update() - client_pong_time;
	const fix delta = static_cast<fix>(delta64);
	fix result;
	if (likely(delta64 == static_cast<fix64>(delta)))
	{
		result = f2i(fixmul64(delta, i2f(1000)));
		const fix lower_bound = 0;
		const fix upper_bound = 9999;
		if (unlikely(result < lower_bound))
			result = lower_bound;
		else if (unlikely(result > upper_bound))
			result = upper_bound;
	}
	else
		result = 0;
	Netgame.players[playernum].ping = result;
}

}

namespace dsx {
namespace {

void net_udp_do_refuse_stuff(const UDP_sequence_request_packet &their, const struct _sockaddr &peer_addr)
{
	int new_player_num;
	
	for (unsigned i = 0; i < MAX_PLAYERS; ++i)
	{
		if (!d_stricmp(vcplayerptr(i)->callsign, their.callsign) && peer_addr == Netgame.players[i].protocol.udp.addr)
		{
			net_udp_welcome_player(their, peer_addr);
			return;
		}
	}

	if (!WaitForRefuseAnswer)
	{
#if DXX_BUILD_DESCENT == 1
		digi_play_sample (sound_effect::SOUND_CONTROL_CENTER_WARNING_SIREN,F1_0*2);
#elif DXX_BUILD_DESCENT == 2
		digi_play_sample (sound_effect::SOUND_HUD_JOIN_REQUEST,F1_0*2);
#endif
	
		const auto &&rankstr = GetRankStringWithSpace(their.rank);
		if (+(Game_mode & GM_TEAM))
		{
			HUD_init_message(HM_MULTI, "%s%s'%s' wants to join", rankstr.first, rankstr.second, their.callsign.operator const char *());
			HUD_init_message(HM_MULTI, "Alt-1 assigns to team %s. Alt-2 to team %s", Netgame.team_name[team_number::blue].operator const char *(), Netgame.team_name[team_number::red].operator const char *());
		}
		else
		{
			HUD_init_message(HM_MULTI, "%s%s'%s' wants to join (accept: F6)", rankstr.first, rankstr.second, their.callsign.operator const char *());
		}
	
		RefusePlayerName = their.callsign;
		RefuseTimeLimit=timer_query();
		RefuseThisPlayer=0;
		WaitForRefuseAnswer=1;
	}
	else
	{
		if (RefusePlayerName != their.callsign)
			return;
	
		if (RefuseThisPlayer)
		{
			RefuseTimeLimit=0;
			RefuseThisPlayer=0;
			WaitForRefuseAnswer=0;
			if (+(Game_mode & GM_TEAM))
			{
				new_player_num=net_udp_get_new_player_num ();
	
				Assert (RefuseTeam==1 || RefuseTeam==2);        
			
				if (RefuseTeam==1)      
					Netgame.team_vector &=(~multi_team_bit(new_player_num, multi_has_dedicated_host(Netgame)));
				else
					Netgame.team_vector |=multi_team_bit(new_player_num, multi_has_dedicated_host(Netgame));
				net_udp_welcome_player(their, peer_addr);
				net_udp_send_netgame_update();
			}
			else
			{
				net_udp_welcome_player(their, peer_addr);
			}
			return;
		}

		if ((timer_query()) > RefuseTimeLimit+REFUSE_INTERVAL)
		{
			RefuseTimeLimit=0;
			RefuseThisPlayer=0;
			WaitForRefuseAnswer=0;
			if (RefusePlayerName == their.callsign)
				multi::udp::dispatch->kick_player(peer_addr, kick_player_reason::dork);
			return;
		}
	}
}
}
}

namespace {

static int net_udp_get_new_player_num ()
{
	if ( N_players < Netgame.max_numplayers)
		return (N_players);

	else
	{
		// Slots are full but game is open, see if anyone is
		// disconnected and replace the oldest player with this new one

		int oldest_player = -1;
		fix64 oldest_time = timer_query();

		Assert(N_players == Netgame.max_numplayers);

		for (unsigned i = 0; i < N_players; ++i)
		{
			if (vcplayerptr(i)->connected == player_connection_status::disconnected && Netgame.players[i].LastPacketTime < oldest_time)
			{
				oldest_time = Netgame.players[i].LastPacketTime;
				oldest_player = i;
			}
		}
		return (oldest_player);
	}
}

}

namespace dsx {
namespace {

void net_udp_send_extras ()
{
	static fix64 last_send_time = 0;
	
	if (last_send_time + UDP_JOIN_SEND_INTERVAL > timer_query())
		return;
	last_send_time = timer_query();

	Assert (Player_joining_extras>-1);

#if DXX_BUILD_DESCENT == 1
	if (Network_sending_extras == 4)
		net_udp_send_door_updates(Player_joining_extras);
	if (Network_sending_extras==3 && (Netgame.PlayTimeAllowed.count() || Netgame.KillGoal))
#elif DXX_BUILD_DESCENT == 2
	if (Network_sending_extras==9)
		net_udp_send_fly_thru_triggers(Player_joining_extras);
	if (Network_sending_extras==8)
		net_udp_send_door_updates(Player_joining_extras);
	if (Network_sending_extras==7)
		multi_send_markers();
	if (Network_sending_extras==6 && +(Game_mode & GM_MULTI_ROBOTS))
		multi_send_stolen_items();
	if (Network_sending_extras==5 && (Netgame.PlayTimeAllowed.count() || Netgame.KillGoal))
#endif
		multi_send_kill_goal_counts();
#if DXX_BUILD_DESCENT == 2
	if (Network_sending_extras == 4 && !net_udp_send_smash_lights(Player_joining_extras))
		return;
	if (Network_sending_extras==3)
		net_udp_send_player_flags();    
#endif
	if (!DXX_DEDICATED && Network_sending_extras==2)
		multi_send_player_inventory(multiplayer_data_priority::_1);
	if (Network_sending_extras==1 && +(Game_mode & GM_BOUNTY))
		multi_send_bounty();

	if (!Network_sending_extras)
		return; // A send can disconnect the joining player.
	Network_sending_extras--;
	if (!Network_sending_extras)
		Player_joining_extras=-1;
}

struct show_game_info_menu : std::array<newmenu_item, 2>, std::array<char, 512>, passive_newmenu
{
	const netgame_info &netgame;
	show_game_info_menu(grs_canvas &canvas, const netgame_info &netgame) :
		std::array<newmenu_item, 2>{{
			newmenu_item::nm_item_menu{"JOIN GAME"},
			newmenu_item::nm_item_menu{"GAME INFO"},
		}},
		passive_newmenu(menu_title{"WELCOME"}, menu_subtitle{(setup_subtitle_text(*this, netgame).data())}, menu_filename{nullptr}, tiny_mode_flag::normal, tab_processing_flag::ignore, adjusted_citem::create(static_cast<std::array<newmenu_item, 2> &>(*this), 0), canvas),
		netgame(netgame)
	{
	}
	virtual window_event_result event_handler(const d_event &event) override;
	static const std::array<char, 512> &setup_subtitle_text(std::array<char, 512> &, const netgame_info &);
};

window_event_result show_game_info_menu::event_handler(const d_event &event)
{
	switch (event.type)
	{
		case event_type::newmenu_selected:
		{
			auto &citem = static_cast<const d_select_event &>(event).citem;
			switch (citem)
			{
				case 0:
				default:
					return window_event_result::close;
				case 1:
					show_netgame_info(netgame);
					return window_event_result::handled;
			}
		}
		default:
			return newmenu::event_handler(event);
	}
}

const std::array<char, 512> &show_game_info_menu::setup_subtitle_text(std::array<char, 512> &rinfo, const netgame_info &netgame)
{
#if DXX_BUILD_DESCENT == 1
#define DXX_SECRET_LEVEL_FORMAT	"%s"
#define DXX_SECRET_LEVEL_PARAMETER	(netgame.levelnum >= 0 ? "" : "S"), \
	netgame.levelnum < 0 ? -netgame.levelnum :	/* else portion provided by invoker */
#elif DXX_BUILD_DESCENT == 2
#define DXX_SECRET_LEVEL_FORMAT
#define DXX_SECRET_LEVEL_PARAMETER
#endif
	const auto gamemode{netgame.gamemode};
	const unsigned
#if DXX_BUILD_DESCENT == 1
	players = netgame.numplayers;
#elif DXX_BUILD_DESCENT == 2
	players = netgame.numconnected;
#endif
#define GAME_INFO_FORMAT_TEXT(F)	\
	F("\nConnected to\n\"%." DXX_STRINGIZE(NETGAME_NAME_LEN) "s\"\n", netgame.game_name.data())	\
	F("%." DXX_STRINGIZE(MISSION_NAME_LEN) "s", netgame.mission_title.data())	\
	F(" - Lvl " DXX_SECRET_LEVEL_FORMAT "%i", DXX_SECRET_LEVEL_PARAMETER netgame.levelnum)	\
	F("\n\nDifficulty: %s", MENU_DIFFICULTY_TEXT(netgame.difficulty))	\
	F("\nGame Mode: %s", GMNames.valid_index(gamemode) ? GMNames[gamemode] : "INVALID")	\
	F("\nPlayers: %u/%i", players, netgame.max_numplayers)
#define EXPAND_FORMAT(A,B,...)	A
#define EXPAND_ARGUMENT(A,B,...)	, B, ## __VA_ARGS__
	std::snprintf(rinfo.data(), rinfo.size(), GAME_INFO_FORMAT_TEXT(EXPAND_FORMAT) GAME_INFO_FORMAT_TEXT(EXPAND_ARGUMENT));
#undef GAME_INFO_FORMAT_TEXT
	return rinfo;
}

direct_join::connect_type net_udp_show_game_info(const netgame_info &Netgame)
{
	switch (run_blocking_newmenu<show_game_info_menu>(*grd_curcanv, Netgame))
	{
		case 0:
		default:
			return direct_join::connect_type::request_join;
		case 1:
			return direct_join::connect_type::idle;
	}
}

}
}

/* Tracker stuff, begin! */
#if DXX_USE_TRACKER
namespace {

/* Tracker initialization */
static int udp_tracker_init()
{
	if (CGameArg.MplTrackerAddr.empty())
		return 0;

	TrackerAckStatus = TrackerAckState::TACK_NOCONNECTION;
	TrackerAckTime = timer_query();

	const char *tracker_addr = CGameArg.MplTrackerAddr.c_str();

	// Fill the address
	if (udp_dns_filladdr(TrackerSocket, tracker_addr, CGameArg.MplTrackerPort, false, true) < 0)
		return -1;

	// Yay
	return 0;
}

/* Compares sender to tracker. Returns 1 if address matches, Returns 2 is address and port matches. */
static int sender_is_tracker(const _sockaddr &sender, const _sockaddr &tracker)
{
	uint16_t sf, tf, sp, tp;

	sf = sender.sin.sin_family;
	tf = tracker.sin.sin_family;

#if DXX_USE_IPv6
	if (sf == AF_INET6)
	{
		if (tf == AF_INET)
		{
			constexpr std::array<uint8_t, 12> v4_mapped_prefix{{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff}};
			const std::span sender_bytes{sender.sin6.sin6_addr.s6_addr};
			if (std::ranges::equal(v4_mapped_prefix, sender_bytes.first<v4_mapped_prefix.size()>()))
			{
				if (memcmp(sender_bytes.last<4>().data(), &tracker.sin.sin_addr, sizeof(tracker.sin.sin_addr)))
					return 0;
				tp = tracker.sin.sin_port;
			}
			else
				return 0;
		}
		else if (tf == AF_INET6)
		{
			if (memcmp(&sender.sin6.sin6_addr, &tracker.sin6.sin6_addr, sizeof(sender.sin6.sin6_addr)))
				return 0;
			tp = tracker.sin6.sin6_port;
		}
		else
			return 0;
		sp = sender.sin6.sin6_port;
	}
	else
#endif
	if (sf == AF_INET)
	{
		if (sf != tf)
			return 0;
		if (memcmp(&sender.sin.sin_addr, &tracker.sin.sin_addr, sizeof(sender.sin.sin_addr)))
			return 0;
		sp = sender.sin.sin_port;
		tp = tracker.sin.sin_port;
	}
	else
		return 0;

	if (tp == sp)
		return 2;
	else
		return 1;
}

/* Unregister from the tracker */
static int udp_tracker_unregister()
{
	std::array<uint8_t, 1> pBuf;
	pBuf[0] = UPID_TRACKER_REMOVE;
	return dxx_sendto(pBuf, TrackerSocket);
}

}

namespace dsx {
namespace {
/* Register or update (i.e. keep alive) a game on the tracker */
static int udp_tracker_register()
{
	net_udp_update_netgame();

	game_info_light light;
	std::size_t len = 1;
	const auto light_span = net_udp_prepare_light_game_info(LevelUniqueObjectState.ControlCenterState, Netgame, light.buf);
	std::array<uint8_t, 2 + sizeof("b=") + sizeof(UDP_REQ_ID) + sizeof("00000.00000.00000.00000,z=") + upid_length<upid::game_info_lite>> pBuf{};

	pBuf[0] = UPID_TRACKER_REGISTER;
	len += snprintf(reinterpret_cast<char *>(&pBuf[1]), sizeof(pBuf)-1, "b=" UDP_REQ_ID DXX_VERSION_STR ".%hu,z=", MULTI_PROTO_VERSION );
	memcpy(&pBuf[len], light_span.data(), light_span.size());		len += light_span.size();

	return dxx_sendto(std::span(pBuf).first(len), TrackerSocket);
}

/* Ask the tracker to send us a list of games */
static int udp_tracker_reqgames()
{
	std::array<uint8_t, 2 + sizeof(UDP_REQ_ID) + sizeof("00000.00000.00000.00000")> pBuf{};
	unsigned len{1};

	pBuf[0] = UPID_TRACKER_REQGAMES;
	len += snprintf(reinterpret_cast<char *>(&pBuf[1]), sizeof(pBuf)-1, UDP_REQ_ID DXX_VERSION_STR ".%hu", MULTI_PROTO_VERSION );

	return dxx_sendto(std::span(pBuf).first(len), TrackerSocket);
}
}
}

namespace {

/* The tracker has sent us a game.  Let's list it. */
static int udp_tracker_process_game(const std::span<const uint8_t> buf, const _sockaddr &sender_addr)
{
	if (!sender_is_tracker(sender_addr, TrackerSocket) || Network_status != network_state::browsing)
		return -1;

	const auto game = udp_packet::read_tracker_game(buf);
	if (!game)
		return -1;
	std::array<char, INET6_ADDRSTRLEN> address{};
	std::ranges::copy(game->address, address.begin());
	_sockaddr game_addr{};
	if (udp_dns_filladdr(game_addr, address.data(), game->port, true, true) < 0)
		return -1;

	net_udp_process_game_info_light(game->game_info, game_addr, game->id);
	return 0;
}

/* Process ACK's from tracker. We will get up to 5, each internal and external */
static void udp_tracker_process_ack(const uint8_t *const data, int data_len, const _sockaddr &sender_addr)
{
	if (!udp_tracker_enabled())
		return;
	if (data_len != 2)
		return;
	int addr_check = sender_is_tracker(sender_addr, TrackerSocket);

	switch (data[1])
	{
		case 0: // ack coming from the same socket we are already talking with the tracker
			if (TrackerAckStatus == TrackerAckState::TACK_NOCONNECTION && addr_check == 2)
			{
				TrackerAckStatus = TrackerAckState::TACK_INTERNAL;
				con_puts(CON_VERBOSE, "[Tracker] Got internal ACK. Your game is hosted!");
			}
			break;
		case 1: // ack from another socket (same IP, different port) to see if we're reachable from the outside
			if (TrackerAckStatus <= TrackerAckState::TACK_INTERNAL && addr_check)
			{
				TrackerAckStatus = TrackerAckState::TACK_EXTERNAL;
				con_puts(CON_VERBOSE, "[Tracker] Got external ACK. Your game is hosted and game port is reachable!");
			}
			break;
	}
}

/* 10 seconds passed since we registered our game. If we have not received all ACK's, yet, tell user about that! */
static void udp_tracker_verify_ack_timeout()
{
	if (!udp_tracker_enabled() || !multi_i_am_master() || TrackerAckTime + F1_0*10 > timer_query() || TrackerAckStatus == TrackerAckState::TACK_SEQCOMPL)
		return;
	if (TrackerAckStatus == TrackerAckState::TACK_NOCONNECTION)
	{
		TrackerAckStatus = TrackerAckState::TACK_SEQCOMPL; // set this now or we'll run into an endless loop if nm_messagebox triggers.
		if (Network_status == network_state::playing)
			HUD_init_message_literal(HM_MULTI, "No ACK from tracker. Please check game log.");
		else
			nm_messagebox_str(menu_title{TXT_WARNING}, nm_messagebox_tie(TXT_OK), menu_subtitle{"No ACK from tracker.\nPlease check game log."});
		con_puts(CON_URGENT, "[Tracker] No response from game tracker. Tracker address may be invalid or Tracker may be offline or otherwise unreachable.");
	}
	else if (TrackerAckStatus == TrackerAckState::TACK_INTERNAL)
	{
		con_puts(CON_NORMAL, "[Tracker] No external signal from game tracker.  Your game port does not seem to be reachable.");
		con_puts(CON_NORMAL, Netgame.TrackerNATWarned == TrackerNATHolePunchWarn::UserEnabledHP ? std::span<const char>("Clients will attempt hole-punching to join your game.") : std::span<const char>("Clients will only be able to join your game if specifically configured in your router."));
	}
	TrackerAckStatus = TrackerAckState::TACK_SEQCOMPL;
}

/* We don't seem to be able to connect to a game. Ask Tracker to send hole punch request to host. */
static void udp_tracker_request_holepunch(const tracker_game_id id)
{
	std::array<uint8_t, 3> pBuf;

	pBuf[0] = underlying_value(upid::tracker_holepunch);
	const uint16_t TrackerGameID = underlying_value(id);
	PUT_INTEL_SHORT(&pBuf[1], TrackerGameID);

	con_printf(CON_VERBOSE, "[Tracker] Sending hole-punch request for game [%i] to tracker.", TrackerGameID);
	dxx_sendto(pBuf, TrackerSocket);
}

/* Tracker sent us an address from a client requesting hole punching.
 * We'll simply reply with another hole punch packet and wait for them to request our game info properly. */
static void udp_tracker_process_holepunch(uint8_t *const data, const unsigned data_len, const _sockaddr &sender_addr)
{
	if (data_len == 1 && !multi_i_am_master())
	{
		con_puts(CON_VERBOSE, "[Tracker] Received hole-punch pong from a host.");
		return;
	}
	if (!udp_tracker_enabled() || !sender_is_tracker(sender_addr, TrackerSocket) || !multi_i_am_master())
		return;
	if (Netgame.TrackerNATWarned != TrackerNATHolePunchWarn::UserEnabledHP)
	{
		con_puts(CON_NORMAL, "Ignoring tracker hole-punch request because user disabled hole punch.");
		return;
	}
	if (!data_len || data[data_len - 1])
		return;

	const auto target = ::dcx::tracker::read_holepunch_request(std::span{data, data_len});
	if (!target)
		return;

	// Get the DNS stuff
	struct _sockaddr sAddr{};
	if(udp_dns_filladdr(sAddr, target->address.c_str(), target->port, true, true) < 0)
		return;

	const std::array<uint8_t, 1> pBuf{{
		underlying_value(upid::tracker_holepunch)
	}};
	dxx_sendto(pBuf, sAddr);
}

}
#endif /* USE_TRACKER */

#if DXX_DEDICATED
namespace dsx {
namespace {
int dedicated_admin_fd = -1;
}

bool dedicated_udp_open(const uint16_t port, const int admin_fd, const std::string_view gateway_socket, const uint16_t gateway_port, const std::string_view udp_bind_address)
{
	net_udp_init();
	UDP_MyPort = port;
	if (udp_open_socket(slot_udp_game, port, udp_bind_address))
	{
		net_udp_close();
		return false;
	}
	/* The gateway link carries web clients next to the native UDP clients.
	 * It is optional: it is opened only when the configuration names an
	 * endpoint.
	 */
	if (!gateway_socket.empty() || gateway_port)
	{
		auto gateway = net_transport::make_gateway_ipc_transport({
			.unix_path = std::string{gateway_socket},
			.tcp_port = gateway_port,
		});
		UDP_Transport.install(slot_gateway, std::move(gateway));
		if (!UDP_Transport.open(slot_gateway, 0))
		{
			con_printf(CON_URGENT, "Cannot listen for dxx-gateway on %s", gateway_socket.empty() ? "loopback TCP" : std::string{gateway_socket}.c_str());
			net_udp_close();
			return false;
		}
	}
	dedicated_admin_fd = admin_fd;
	UDP_request_limits = {};
	N_players = 1;
	d_srand(static_cast<fix>(timer_update()));
	Netgame.protocol.udp.GameID = d_rand();
	Netgame.protocol.udp.your_index = 0;
	Netgame.max_spectators = static_cast<uint8_t>(UDP_max_spectators);
	Netgame.protocol.udp.your_spectator = ::dcx::spectator_no_slot;
	Netgame.players[0].connected = get_local_player().connected = player_connection_status::dedicated_host;
	get_local_player().callsign = "Server";
	Netgame.players[0].callsign = get_local_player().callsign;
	return true;
}

void dedicated_udp_wait(const int milliseconds)
{
	/* Wait on every open transport (native UDP, and the gateway listener and
	 * connection) and the admin socket.  The set is small, so poll is simpler
	 * than maintaining an epoll registration as the gateway connection comes
	 * and goes.
	 */
	std::array<int, 4> fds;
	const auto count = UDP_Transport.mux.poll_fds(fds);
	if (!count)
	{
		std::this_thread::sleep_for(std::chrono::milliseconds(milliseconds));
		return;
	}
	int result;
#ifdef _WIN32
	std::array<WSAPOLLFD, 4> sockets;
	for (std::size_t i = 0; i != count; ++i)
		sockets[i] = {static_cast<SOCKET>(fds[i]), POLLRDNORM, 0};
	result = WSAPoll(sockets.data(), static_cast<ULONG>(count), milliseconds);
	if (result == SOCKET_ERROR && WSAGetLastError() == WSAEINTR)
		return;
#else
	std::array<pollfd, 5> sockets;
	std::size_t n = 0;
	for (std::size_t i = 0; i != count; ++i)
		sockets[n++] = {fds[i], POLLIN, 0};
	if (dedicated_admin_fd >= 0)
		sockets[n++] = {dedicated_admin_fd, POLLIN, 0};
	result = poll(sockets.data(), n, milliseconds);
#endif
	if (result < 0
#ifndef _WIN32
		&& errno != EINTR
#endif
	)
		throw std::runtime_error("Dedicated socket poll failed");
}

void dedicated_udp_configure_disconnected_players(const bool prune, const unsigned grace_seconds)
{
	UDP_prune_disconnected_players = prune;
	UDP_reconnect_grace_ticks = static_cast<fix64>(grace_seconds) * F1_0;
}

void dedicated_udp_configure_join_in_progress(const bool allow)
{
	UDP_allow_join_in_progress = allow;
}

void dedicated_udp_configure_spectators(const unsigned max_spectators)
{
	UDP_max_spectators = std::min<unsigned>(max_spectators, max_spectator_slots);
	UDP_spectator_roster.limit = UDP_max_spectators;
	Netgame.max_spectators = static_cast<uint8_t>(UDP_max_spectators);
	for (unsigned i = UDP_max_spectators; i < max_spectator_slots; ++i)
	{
		/* A live cap reduction revokes the extra slots.  Tell those clients
		 * immediately so they tear down the camera instead of freezing on
		 * stale world state until the keepalive timeout. */
		if (UDP_spectators[i].active)
			net_udp_send_spectate_state(UDP_spectators[i].addr, udp_packet::spectate_status::denied_disabled, ::dcx::spectator_no_slot);
		net_udp_remove_spectator(i);
	}
}

unsigned dedicated_udp_spectator_count()
{
	return UDP_spectator_roster.count();
}

unsigned dedicated_udp_max_spectators()
{
	return UDP_max_spectators;
}

void dedicated_udp_configure_join_roster(const std::span<const uint64_t> identities,
	const std::span<const uint64_t> expected, const unsigned hold_seconds)
{
	UDP_join_roster.assign(identities.begin(), identities.end());
	UDP_start_hold.configure(expected, fix64{hold_seconds} * F1_0);
}

unsigned dedicated_udp_expected_players()
{
	return UDP_start_hold.expected();
}

unsigned dedicated_udp_held_players()
{
	return UDP_held_start_joins.size();
}

void dedicated_udp_set_match_live(const bool live)
{
	UDP_match_live = live;
}

namespace {

/* On a public server, a slot that has stayed disconnected past its grace
 * window is compacted out of the active scoreboard and becomes reusable by a
 * new player.  Private rooms never call this.
 */
static void net_udp_prune_disconnected_players(const fix64 now)
{
	if (!UDP_prune_disconnected_players)
		return;
	bool pruned = false;
	for (unsigned i = 1; i < N_players; ++i)
	{
		auto &plr = *vmplayerptr(i);
		if (plr.vacated || plr.connected != player_connection_status::disconnected)
			continue;
		if (UDP_disconnected_at[i] <= 0)
			UDP_disconnected_at[i] = now;
		if (!multi_rejoin::prune_disconnected_slot(multi_rejoin::slot_state::disconnected, false,
			UDP_disconnected_at[i], now, UDP_reconnect_grace_ticks, true))
			continue;
		/* The ghost is no longer a retained player: clear the identifying
		 * data and hide it from the scoreboard.  The slot itself stays
		 * allocated until a new player reuses it, so object and kill-matrix
		 * indices remain valid.
		 */
		plr.vacated = true;
		plr.callsign.a = {};
		Netgame.players[i].callsign.a = {};
		Netgame.players[i].protocol.udp.addr = {};
		Netgame.players[i].identity = 0;
		Netgame.players[i].account = 0;
		Netgame.players[i].connected = player_connection_status::disconnected;
		::dcx::dedicated_gateway_player[i] = net_transport::invalid_peer;
		UDP_disconnected_at[i] = 0;
		pruned = true;
	}
	/* The roster is authoritative on the host.  Push the compacted slot to
	 * every connected client so their scoreboards drop the ghost too. */
	if (pruned)
		net_udp_send_netgame_update();
}

}

void dedicated_udp_pump()
{
	dedicated_votekick_tick();
	net_udp_prune_disconnected_players(timer_query());
	multi::udp::dispatch->do_protocol_frame(0, 1);
}

void dedicated_udp_reset_level()
{
	Network_status = network_state::endlevel;
	net_udp_set_game_mode(Netgame.gamemode);
	net_udp_cancel_resync();
	UDP_sync_player = {};
	net_udp_clear_delayed_pdata();
	net_udp_noloss_init_mdata_queue();
	UDP_MData = {};
	net_udp_flush();
	/* Spectator slots outlive the level, but their snapshot image does not.
	 * Keep the roster and mark each slot so the next mission announcement is
	 * sent to it; a fresh spectate_request then starts a clean transfer. */
	for (unsigned i = 0; i != UDP_spectators.size(); ++i)
	{
		UDP_spectator_syncs[i] = {};
		if (UDP_spectators[i].active)
			UDP_spectators[i].state.level_reset();
	}
	for (unsigned i = 1; i < N_players; ++i)
		if (auto &connected = vmplayerptr(i)->connected; connected != player_connection_status::disconnected)
			connected = player_connection_status::waiting;
}

void dedicated_level_ready()
{
	Netgame.segments_checksum = my_segments_checksum;
	Netgame.level_time = 0;
	Netgame.locations = {};
	/* Slot 0 is the dedicated host and keeps start 0.  Every player slot gets
	 * a distinct start, so players released into the match in the same tick
	 * never choose their own (identical) spawn.  Cooperative games stay
	 * sequential.
	 */
	{
		const auto positions = std::min<unsigned>(NumNetPlayerPositions, Netgame.locations.size());
		std::minstd_rand mrd(static_cast<unsigned>(timer_query()));
		const auto assigned = std::span(Netgame.locations).first(positions);
		start_assign::assign_starts(assigned, !(Game_mode & GM_MULTI_COOP), mrd);
		if (!(Game_mode & GM_MULTI_COOP) && positions > 1)
		{
			const fix clearance = net_udp_start_clearance(1);
			start_assign::separate_starts(assigned, 1, [clearance](const unsigned a, const unsigned b) {
				return net_udp_starts_conflict(a, b, clearance);
			});
		}
		Network_start_claimed = {};
		auto &Objects = LevelUniqueObjectState.Objects;
		for (unsigned i = 0; i < positions; ++i)
		{
			const auto &&o = Objects.vmptridx(vcplayerptr(i)->objnum);
			const auto &p = Player_init[Netgame.locations[i]];
			o->pos = p.pos;
			o->orient = p.orient;
			obj_relink(Objects.vmptr, vmsegptr, o, vmsegptridx(p.segnum));
		}
	}
	kill_matrix = {};
	team_kills = {};
	for (unsigned i = 0; i < NumNetPlayerPositions; ++i)
		init_player_stats_game(i);
	::dcx::anticheat::runtime::reset();
	for (unsigned i = 1; i < MAX_PLAYERS; ++i)
		if (vcplayerptr(i)->connected != player_connection_status::disconnected)
			::dcx::anticheat::runtime::respawned(i);
}

bool dedicated_udp_join_in_progress()
{
	return Network_send_objects || VerifyPlayerJoined != -1 || Network_sending_extras || !UDP_held_start_joins.empty();
}

unsigned dedicated_udp_match_player_count()
{
	return std::ranges::count_if(partial_const_range(Players, 1u, N_players), dedicated_udp_is_match_player, &player::connected);
}

unsigned dedicated_udp_occupancy_player_count()
{
	return dedicated_udp_held_players() + std::ranges::count_if(partial_const_range(Players, 1u, N_players), [](const auto status) {
		return status != player_connection_status::disconnected;
	}, &player::connected);
}

bool dedicated_udp_match_ever_occupied()
{
	return dedicated_match_had_player;
}

bool dedicated_udp_round_ever_occupied()
{
	return dedicated_round_had_player;
}

void dedicated_udp_reset_round_occupancy()
{
	dedicated_round_had_player = false;
}

bool dedicated_udp_all_players_finished()
{
	bool finished = false;
	for (const auto &player : partial_const_range(Players, 1u, N_players))
	{
		const auto status = player.connected;
		if (!dedicated_udp_is_match_player(status))
			continue;
		if (status != player_connection_status::end_menu)
			return false;
		finished = true;
	}
	return finished;
}

void dedicated_udp_announce_level()
{
	const udp_packet::change_mission_packet packet{Netgame.mission_name.data(), Current_level_num,
		Netgame.mission_sha256, underlying_value(Game_mode)};
	std::array<uint8_t, udp_packet::change_mission_max_size> buf;
	if (const auto length = udp_packet::write_change_mission(buf, packet))
	{
		for (unsigned i = 1; i < N_players; ++i)
			if (vcplayerptr(i)->connected == player_connection_status::waiting &&
				Netgame.players[i].protocol.udp.addr != UDP_sync_player.udp_addr)
				dxx_sendto(std::span{buf}.first(*length), Netgame.players[i].protocol.udp.addr);
		/* A spectator is not in the player roster, so it is not covered by
		 * the waiting-slot loop above.  Announce until its fresh
		 * spectate_request acknowledges the new level. */
		for (const auto &s : UDP_spectators)
			if (s.active && s.state.wants_mission())
				dxx_sendto(std::span{buf}.first(*length), s.addr);
	}
}

void dedicated_udp_reset_votes()
{
	UDP_vote_state.reset();
#ifdef __EMSCRIPTEN__
	dxx_web_close_vote_overlay();
#endif
	UDP_vote_choice.fill(udp_packet::vote_no_selection);
}

void dedicated_udp_tally_votes(udp_packet::vote_state_packet &packet)
{
	for (auto &option : packet.options)
		option.vote_count = 0;
	for (unsigned i = 1; i < N_players; ++i)
		if (const auto choice = UDP_vote_choice[i]; choice < packet.options.size() &&
			dedicated_udp_is_match_player(vcplayerptr(i)->connected))
			++packet.options[choice].vote_count;
}

static bool dedicated_session_complete;

void dedicated_udp_session_complete()
{
	dedicated_session_complete = true;
}

void dedicated_udp_set_match_frozen(const bool frozen)
{
	UDP_match_frozen = frozen;
}

void dedicated_udp_send_match_over(const udp_packet::match_over_packet &packet)
{
	std::array<uint8_t, udp_packet::match_over_max_size> buf;
	const auto length = udp_packet::write_match_over(buf, packet);
	if (!length)
		return;
	const auto wire = std::span{buf}.first(*length);
	for (unsigned i = 1; i < N_players; ++i)
	{
		const auto connected = vcplayerptr(i)->connected;
		if (connected != player_connection_status::disconnected && connected != player_connection_status::dedicated_host)
			dxx_sendto(wire, Netgame.players[i].protocol.udp.addr);
	}
	net_udp_send_to_spectators(wire);
}

void dedicated_udp_close()
{
	if (!UDP_Transport.active())
		return;
	net_udp_cancel_resync();
	if (!dedicated_session_complete)
	for (unsigned i = 1; i < N_players; ++i)
		if (vcplayerptr(i)->connected != player_connection_status::disconnected)
			multi::udp::dispatch->kick_player(Netgame.players[i].protocol.udp.addr, kick_player_reason::aborted);
	for (unsigned i = 0; i != UDP_spectators.size(); ++i)
		net_udp_remove_spectator(i);
	UDP_spectator_syncs.fill({});
	net_udp_close();
}

}
#endif
