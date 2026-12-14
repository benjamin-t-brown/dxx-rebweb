/*
 * This file is part of the DXX-Rebirth project.  See COPYING.txt.
 */
#pragma once

#include <cstdint>
#include <span>
#include <string>
#include <string_view>
#include <vector>
#include "dsx-ns.h"
#include "mapvote.h"

namespace dcx::udp_packet {
struct vote_state_packet;
struct match_over_packet;
}

namespace dcx::admin {
class match_control;
}

namespace dcx {
struct _sockaddr;
}

namespace dsx {

enum class dedicated_match_state
{
	waiting_for_players,
	playing,
	intermission,
	loading_mission,
};

#if DXX_DEDICATED
int run_dedicated_server(char *base_hog);
void dedicated_game_frame(int32_t frametime);
void dedicated_request_intermission();
void dedicated_level_ready();

/* gateway_socket (Unix path) or gateway_port (loopback TCP) enables the dxx-gateway link for web clients. */
bool dedicated_udp_open(uint16_t port, int admin_fd, std::string_view gateway_socket = {}, uint16_t gateway_port = 0, std::string_view udp_bind_address = {});
void dedicated_udp_wait(int milliseconds);
void dedicated_udp_close();
/* The single match is over and its result is published.  The following close
 * skips the "game aborted" dump so clients are not told the game never started. */
void dedicated_udp_session_complete();
void dedicated_udp_reset_level();
/* The match is over and frozen: position and gameplay packets are dropped (chat
 * and quitting still work) and new joins are refused until the process exits. */
void dedicated_udp_set_match_frozen(bool frozen);
/* Tell every pilot that the match is over and who won.  Called repeatedly during the hold. */
void dedicated_udp_send_match_over(const ::dcx::udp_packet::match_over_packet &);
void dedicated_udp_pump();
/* Public always-active servers prune stale disconnected slots after
 * `grace_seconds`; private/player-created rooms pass false and retain them
 * as greyed-out scoreboard entries for the match.
 */
void dedicated_udp_configure_disconnected_players(bool prune, unsigned grace_seconds);
/* New players may enter a live match.  When false, a newcomer is refused with
 * the "game closed" reason; a retained slot still admits its identified owner.
 */
void dedicated_udp_configure_join_in_progress(bool allow);
/* Spectator slots are outside the playable player slots.  A value of 0
 * disables spectating. */
void dedicated_udp_configure_spectators(unsigned max_spectators);
unsigned dedicated_udp_spectator_count();
unsigned dedicated_udp_max_spectators();
/* Names the players the host admitted before the match began, by the stable
 * gateway identity the bridge attaches to their datagrams.  They are part of
 * the round's roster even when their first game connection completes after the
 * first player spawned, so join-in-progress=false does not lock them out of
 * the match they were waiting in the lobby for.
 */
void dedicated_udp_configure_join_roster(std::span<const uint64_t> identities,
	std::span<const uint64_t> expected, unsigned hold_seconds);
unsigned dedicated_udp_expected_players();
unsigned dedicated_udp_held_players();
/* Track whether a round is actually live (playing or intermission).  The
 * dedicated server's Network_status is playing during the waiting-for-players
 * handoff too, so it cannot be used for the join-in-progress gate.
 */
void dedicated_udp_set_match_live(bool live);
void dedicated_udp_announce_level();
void dedicated_udp_send_netgame_update();
bool dedicated_udp_join_in_progress();
unsigned dedicated_udp_match_player_count();
unsigned dedicated_udp_occupancy_player_count();
bool dedicated_udp_match_ever_occupied();
/* Like the match latch, but cleared by dedicated_udp_reset_round_occupancy()
 * whenever a round starts, so it says whether a player connected this round. */
bool dedicated_udp_round_ever_occupied();
void dedicated_udp_reset_round_occupancy();
bool dedicated_udp_all_players_finished();
void dedicated_udp_reset_votes();
void dedicated_udp_tally_votes(::dcx::udp_packet::vote_state_packet &);
/* Send a chat-style notice to one player, or to everyone if pnum is negative. */
void dedicated_udp_send_notice(int pnum, std::string_view text);
bool dedicated_udp_is_voter(unsigned pnum);
void dedicated_udp_set_vote_choice(unsigned pnum, uint8_t choice);

/* Map vote glue (similar/main/mapvote.cpp). */
void dedicated_mapvote_configure(const ::dcx::mapvote::config &, std::vector<::dcx::mapvote::map_entry> pool, uint32_t seed);
::dcx::mapvote::controller &dedicated_mapvote();
/* Handle a chat line from a player.  Returns true if it was a vote command. */
bool dedicated_mapvote_handle_chat(unsigned pnum, std::string_view text);
/* A vote_cast packet arrived from a player. */
void dedicated_mapvote_cast(unsigned pnum, uint8_t option_index);
/* True once after enough players typed /rtv. */
bool dedicated_mapvote_take_rtv();
/* True once after a player's vote changed. */
bool dedicated_mapvote_take_dirty();
/* Discard votes of players that left. */
void dedicated_mapvote_sync_players();
void dedicated_mapvote_notice(std::string_view text);

/* Vote kick glue (similar/main/mapvote.cpp).  Votes last for a short window,
 * every voter has a cooldown, and a successful kick records a temporary
 * session ban under the target's callsign and address. */
bool dedicated_votekick_handle_chat(unsigned pnum, std::string_view text);
bool dedicated_votekick_name_banned(std::string_view name);
bool dedicated_votekick_ingress_banned(const ::dcx::_sockaddr &);
void dedicated_votekick_note_address(const ::dcx::_sockaddr &);
void dedicated_votekick_tick();
/* net_udp.cpp: kick a player by slot, recording the vote-kick session ban. */
void dedicated_udp_kick_player(unsigned pnum);

/* Administration (similar/main/admin_rpc.cpp). */
struct dedicated_admin_settings
{
	std::string socket_path;	// Unix domain socket for the JSON-RPC control server
	uint16_t port = 0;	// loopback TCP port for the same server; 0 disables
	std::string password;	// plain text or "sha256:<hex>"; empty disables /admin login
	std::string state_dir;	// directory that holds bans.json
};
/* Throws std::runtime_error when the listeners or bans.json cannot be set up. */
void dedicated_admin_start(const dedicated_admin_settings &, ::dcx::admin::match_control &);
void dedicated_admin_poll();
void dedicated_admin_stop();
/* The match scoreboard serialized as a JSON array: one row per participant (one
 * join of one slot), holding the last authoritative totals, including pilots who
 * have since left. */
std::string dedicated_admin_scoreboard_json();
/* net_udp.cpp reports a pilot joining, and a pilot leaving before their slot is cleared. */
void dedicated_admin_participant_joined(unsigned pnum);
void dedicated_admin_participant_left(unsigned pnum);
/* A retained slot's owner finished reconnecting: their record resumes. */
void dedicated_admin_participant_resumed(unsigned pnum);
/* multi.cpp reports that a kill has just changed the pilots' totals. */
void dedicated_admin_scores_changed();
/* Forget every participant: a new match starts. */
void dedicated_admin_scoreboard_reset();
/* Start recording participants.  Only single-session servers call this; on any
 * other server the ledger stays empty. */
void dedicated_admin_scoreboard_enable();
/* True if the sender's address is banned; the packet must be dropped. */
bool dedicated_admin_ingress_banned(const ::dcx::_sockaddr &);
bool dedicated_admin_is_muted(unsigned pnum);
/* Handle a /admin chat line from a player.  The line is never relayed. */
void dedicated_admin_chat(unsigned pnum, std::string_view text);
/* Record an in-game chat line for the gateway's post-game lobby bridge. */
void dedicated_chat_observe(unsigned pnum, std::string_view text);
void dedicated_admin_event(std::string_view type, std::string_view message);
/* net_udp.cpp: move a player to a team and tell everyone.  False if not a team game. */
bool dedicated_udp_set_team(unsigned pnum, bool red);
#endif

}
