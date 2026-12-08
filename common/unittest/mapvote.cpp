/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "dxxsconf.h"
#include "mapvote.h"
#include "sha256.h"
#if DXX_USE_UDP
#include "multi.h"
#include "net_udp_rate_limit.h"
#endif
#include <algorithm>
#include <optional>
#include <ostream>
#include <set>
#include <string>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth map vote
#include <boost/test/unit_test.hpp>

namespace dcx::mapvote {

// So that Boost.Test can print the values that it compares.
inline std::ostream &operator<<(std::ostream &o, const ballot_kind v) { return o << static_cast<unsigned>(v); }
inline std::ostream &operator<<(std::ostream &o, const resolution_reason v) { return o << static_cast<unsigned>(v); }
inline std::ostream &operator<<(std::ostream &o, const phase v) { return o << static_cast<unsigned>(v); }
inline std::ostream &operator<<(std::ostream &o, const votekick_controller::status v) { return o << static_cast<unsigned>(v); }

}

using namespace dcx::mapvote;

namespace {

std::vector<map_entry> make_pool(const unsigned n)
{
	std::vector<map_entry> pool;
	for (unsigned i = 0; i < n; ++i)
		pool.push_back({"map" + std::to_string(i), "Map Title " + std::to_string(i), 1});
	return pool;
}

bool on_ballot(const controller &c, const std::string &slug)
{
	return std::ranges::any_of(c.ballot(), [&](const ballot_entry &e) { return e.map.slug == slug; });
}

}

BOOST_AUTO_TEST_CASE(sha256_vectors)
{
	const auto hex = [](const dcx::sha256::digest &d) {
		std::string s;
		for (const auto b : d)
		{
			constexpr char digits[] = "0123456789abcdef";
			s += digits[b >> 4];
			s += digits[b & 15];
		}
		return s;
	};
	BOOST_TEST(hex(dcx::sha256::compute("")) == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
	BOOST_TEST(hex(dcx::sha256::compute("abc")) == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	BOOST_TEST(hex(dcx::sha256::compute("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")) == "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
	dcx::sha256::hasher h;
	const std::string chunk(1000, 'a');
	for (unsigned i = 0; i < 1000; ++i)
		h.update(chunk);
	BOOST_TEST(hex(h.finish()) == "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
}

BOOST_AUTO_TEST_CASE(ballot_excludes_recent_and_current)
{
	controller c({}, make_pool(12), 7);
	c.note_map_played("map1");
	c.note_map_played("map2");
	c.note_map_played("map3");
	c.note_map_played("map4");	// current; map1 falls out of the window (3 recent + current)
	const auto &b = c.begin_ballot("map4", {"map5", "Map Title 5", 1});
	BOOST_TEST(b.size() == 6u);
	BOOST_TEST(!on_ballot(c, "map4"));
	BOOST_TEST(!on_ballot(c, "map3"));
	BOOST_TEST(!on_ballot(c, "map2"));
	std::set<std::string> unique;
	for (const auto &e : b)
		unique.insert(e.map.slug);
	BOOST_TEST(unique.size() == b.size());
}

BOOST_AUTO_TEST_CASE(ballot_same_seed_is_deterministic)
{
	controller a({}, make_pool(20), 99), b({}, make_pool(20), 99);
	const auto &x = a.begin_ballot("map0", {"map1", "t", 1});
	const auto &y = b.begin_ballot("map0", {"map1", "t", 1});
	BOOST_TEST(x.size() == y.size());
	for (std::size_t i = 0; i < x.size(); ++i)
		BOOST_TEST(x[i].map.slug == y[i].map.slug);
}

BOOST_AUTO_TEST_CASE(small_pool_relaxes_recent_exclusion)
{
	controller c({}, make_pool(4), 3);
	for (const char *s : {"map0", "map1", "map2", "map3"})
		c.note_map_played(s);
	const auto &b = c.begin_ballot("map3", {"map0", "t", 1});
	BOOST_TEST(b.size() == 3u);	// everything but the current map
	BOOST_TEST(b.front().map.slug == "map0");	// least recently played first
}

BOOST_AUTO_TEST_CASE(nominations_and_replay)
{
	config cfg;
	cfg.allow_extend_current = true;
	cfg.vote_options_count = 4;
	controller c(cfg, make_pool(10), 5);
	c.note_map_played("map0");
	auto r = c.handle_chat(1, "Alice", "/nominate map7", 3);
	BOOST_TEST(r.handled);
	BOOST_TEST(r.to_all.size() == 1u);
	r = c.handle_chat(2, "Bob", "/nominate title 8", 3);	// substring of title "Map Title 8"
	BOOST_TEST(r.to_all.size() == 1u);
	r = c.handle_chat(2, "Bob", "/nominate map0", 3);	// current map is recent
	BOOST_TEST(r.to_sender.size() == 1u);
	r = c.handle_chat(2, "Bob", "/nominate map", 3);	// ambiguous
	BOOST_TEST(r.to_sender.size() == 1u);
	r = c.handle_chat(2, "Bob", "/nominate zzz", 3);
	BOOST_TEST(r.to_sender.size() == 1u);
	const auto &b = c.begin_ballot("map0", {"map1", "t", 1});
	BOOST_TEST(b.size() == 4u);
	BOOST_TEST(b[0].kind == ballot_kind::nomination);
	BOOST_TEST(b[1].kind == ballot_kind::nomination);
	BOOST_TEST(b[0].map.slug == "map7");
	BOOST_TEST(b[1].map.slug == "map8");
	BOOST_TEST(b.back().kind == ballot_kind::replay);
	BOOST_TEST(b.back().map.slug == "map0");
	// Nominations are consumed.
	BOOST_TEST(c.handle_chat(1, "Alice", "/nominate map5", 3).to_sender.size() == 1u);	// voting open
}

BOOST_AUTO_TEST_CASE(maps_command_lists_pool)
{
	controller c({}, make_pool(5), 1);
	c.note_map_played("map2");
	const auto r = c.handle_chat(1, "A", "/maps", 1);
	BOOST_TEST(r.handled);
	BOOST_REQUIRE(r.to_sender.size() >= 2u);
	BOOST_TEST(r.to_sender[0].find("map2*") != std::string::npos);
	BOOST_TEST(!c.handle_chat(1, "A", "hello there", 1).handled);
	BOOST_TEST(!c.handle_chat(1, "A", "/unknown", 1).handled);
}

BOOST_AUTO_TEST_CASE(rtv_threshold)
{
	controller c({}, make_pool(5), 1);	// 0.51
	BOOST_TEST(c.rtv_needed(1) == 1u);
	BOOST_TEST(c.rtv_needed(2) == 2u);
	BOOST_TEST(c.rtv_needed(4) == 3u);
	BOOST_TEST(c.rtv_needed(10) == 6u);
	auto r = c.handle_chat(1, "A", "/rtv", 4);
	BOOST_TEST(!r.rtv_passed);
	r = c.handle_chat(1, "A", "/rtv", 4);	// duplicate does not count twice
	BOOST_TEST(!r.rtv_passed);
	BOOST_TEST(c.rtv_count() == 1u);
	r = c.handle_chat(2, "B", "/rtv", 4);
	BOOST_TEST(!r.rtv_passed);
	r = c.handle_chat(3, "C", "/rtv", 4);
	BOOST_TEST(r.rtv_passed);
	// A leaving player no longer counts.
	controller d({}, make_pool(5), 1);
	(void)d.handle_chat(1, "A", "/rtv", 4);
	d.drop_player(1);
	BOOST_TEST(d.rtv_count() == 0u);
}

BOOST_AUTO_TEST_CASE(vote_changing)
{
	controller c({}, make_pool(8), 2);
	c.begin_ballot("map0", {"map1", "t", 1});
	BOOST_TEST(c.handle_chat(1, "A", "/vote 2", 4).vote_changed);
	BOOST_TEST(c.tally()[1] == 1u);
	const auto r = c.handle_chat(1, "A", "/vote 3", 4);
	BOOST_TEST(r.to_sender.at(0).starts_with("Vote changed"));
	BOOST_TEST(c.tally()[1] == 0u);
	BOOST_TEST(c.tally()[2] == 1u);
	BOOST_REQUIRE(c.vote_of(1).has_value());
	BOOST_TEST(*c.vote_of(1) == 2u);
	BOOST_TEST(!c.handle_chat(1, "A", "/vote 9", 4).vote_changed);	// out of range
	BOOST_TEST(!c.handle_chat(1, "A", "/vote 0", 4).vote_changed);
	BOOST_TEST(!c.handle_chat(1, "A", "/vote x", 4).vote_changed);
	BOOST_TEST(c.tally()[2] == 1u);
	c.drop_player(1);
	BOOST_TEST(c.tally()[2] == 0u);
}

BOOST_AUTO_TEST_CASE(vote_requires_open_ballot)
{
	controller c({}, make_pool(8), 2);
	const auto r = c.handle_chat(1, "A", "/vote 1", 4);
	BOOST_TEST(r.handled);
	BOOST_TEST(!r.vote_changed);
}

BOOST_AUTO_TEST_CASE(early_lock)
{
	controller c({}, make_pool(8), 2);	// 0.60
	c.begin_ballot("map0", {"map1", "t", 1});
	BOOST_TEST(!c.early_lock(5));
	c.cast_vote(1, 2);
	c.cast_vote(2, 2);
	BOOST_TEST(!c.early_lock(5));	// 2/5 = 0.4
	c.cast_vote(3, 2);
	BOOST_REQUIRE(c.early_lock(5).has_value());	// 3/5 = 0.6
	BOOST_TEST(*c.early_lock(5) == 2u);
	BOOST_TEST(!c.early_lock(6));	// 3/6 = 0.5
	c.cast_vote(3, 1);	// vote moves away
	BOOST_TEST(!c.early_lock(5));
}

BOOST_AUTO_TEST_CASE(tie_break_lowest_index)
{
	controller c({}, make_pool(8), 2);
	c.begin_ballot("map0", {"map1", "t", 1});
	c.cast_vote(1, 3);
	c.cast_vote(2, 1);
	c.cast_vote(3, 3);
	c.cast_vote(4, 1);
	const auto expected = c.ballot()[1].map.slug;
	const auto result = c.resolve();
	BOOST_TEST(result.reason == resolution_reason::tie_break);
	BOOST_TEST(result.map.slug == expected);
	BOOST_TEST(result.votes == 2u);
	BOOST_TEST(c.current_phase() == phase::decided);
}

BOOST_AUTO_TEST_CASE(plurality_winner)
{
	controller c({}, make_pool(8), 2);
	c.begin_ballot("map0", {"map1", "t", 1});
	c.cast_vote(1, 4);
	c.cast_vote(2, 4);
	c.cast_vote(3, 0);
	const auto expected = c.ballot()[4].map.slug;
	const auto result = c.resolve();
	BOOST_TEST(result.reason == resolution_reason::majority);
	BOOST_TEST(result.map.slug == expected);
}

BOOST_AUTO_TEST_CASE(zero_votes_use_rotation)
{
	controller c({}, make_pool(8), 2);
	c.begin_ballot("map0", {"map6", "Map Title 6", 3});
	const auto result = c.resolve();
	BOOST_TEST(result.reason == resolution_reason::rotation_fallback);
	BOOST_TEST(result.map.slug == "map6");
	BOOST_TEST(result.map.levelnum == 3);
	c.reset();
	BOOST_TEST(c.current_phase() == phase::idle);
}

BOOST_AUTO_TEST_CASE(single_map_pool_offers_replay)
{
	controller c({}, make_pool(1), 2);
	c.note_map_played("map0");
	const auto &b = c.begin_ballot("map0", {"map0", "Map Title 0", 1});
	BOOST_REQUIRE(b.size() == 1u);
	BOOST_TEST(b[0].kind == ballot_kind::replay);
}

BOOST_AUTO_TEST_CASE(ballot_summary_is_printable_and_short)
{
	controller c({}, make_pool(8), 2);
	c.begin_ballot("map0", {"map1", "t", 1});
	const auto lines = c.ballot_summary(20);
	BOOST_REQUIRE(lines.size() == 7u);
	for (const auto &l : lines)
		BOOST_TEST(l.size() <= 200u);
}

/* ------------------------------------------------------------- vote kick */

BOOST_AUTO_TEST_CASE(votekick_majority_kicks_and_bans_name)
{
	votekick_controller k;
	// Four players: the target plus three voters.  60% of three rounds up to two.
	auto r = k.request(1, 2, "Troll", 100.0, 4);
	BOOST_TEST(r.outcome == votekick_controller::status::started);
	BOOST_TEST(r.votes == 1u);
	BOOST_TEST(r.needed == 2u);
	BOOST_TEST(!k.name_banned("Troll", 101.0));
	r = k.request(3, 2, "Troll", 101.0, 4);
	BOOST_TEST(r.outcome == votekick_controller::status::passed);
	BOOST_TEST(r.votes == 2u);
	BOOST_TEST(k.name_banned("Troll", 102.0));
	BOOST_TEST(k.name_banned("troll", 102.0));	// case-insensitive
	// The temporary session ban expires on its own.
	BOOST_TEST(!k.name_banned("Troll", 101.0 + 300.0 + 1));
}

BOOST_AUTO_TEST_CASE(votekick_refuses_unilateral_duel_kick)
{
	votekick_controller k;
	// In a two-player match the only voter would be the target's opponent:
	// the minimum of two votes protects against a unilateral eject.
	auto r = k.request(1, 2, "Troll", 10.0, 2);
	BOOST_TEST(r.outcome == votekick_controller::status::no_target);
	BOOST_TEST(!k.name_banned("Troll", 11.0));
}

BOOST_AUTO_TEST_CASE(votekick_guards_self_nobody_and_duplicates)
{
	votekick_controller k;
	BOOST_TEST(k.request(1, 1, "Me", 10.0, 4).outcome == votekick_controller::status::self);
	BOOST_TEST(k.request(1, 0, "", 10.0, 4).outcome == votekick_controller::status::no_target);
	BOOST_TEST(k.request(1, 2, "Troll", 10.0, 1).outcome == votekick_controller::status::no_target);
	BOOST_TEST(k.request(1, 2, "Troll", 10.0, 2).outcome == votekick_controller::status::no_target);
	auto r = k.request(1, 2, "Troll", 11.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::started);
	// The initiator cannot vote twice.
	r = k.request(1, 2, "Troll", 12.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::cooldown);
	BOOST_TEST(r.cooldown_left > 0u);
	// Another player joining the same poll counts.
	r = k.request(3, 2, "Troll", 13.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::counted);
	BOOST_TEST(r.votes == 2u);
}

BOOST_AUTO_TEST_CASE(votekick_cooldown_and_single_poll)
{
	votekick_controller k;
	BOOST_TEST(k.request(1, 2, "Troll", 20.0, 8).outcome == votekick_controller::status::started);
	// A different target cannot open a second poll while one is live.
	auto r = k.request(3, 4, "Other", 21.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::poll_open);
	BOOST_TEST(r.target == "Troll");
	// After the poll window a new target is accepted by a voter off cooldown.
	r = k.request(3, 4, "Other", 20.0 + 30.0 + 1, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::started);
}

BOOST_AUTO_TEST_CASE(votekick_drop_target_ends_poll)
{
	votekick_controller k;
	BOOST_TEST(k.request(1, 2, "Troll", 30.0, 8).outcome == votekick_controller::status::started);
	k.drop_player(2);
	// With the old poll gone and the target replaced by a fresh player, a new
	// vote starts instead of inheriting the old votes.
	auto r = k.request(3, 4, "Other", 31.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::started);
	BOOST_TEST(r.votes == 1u);
}

BOOST_AUTO_TEST_CASE(votekick_purge_expires_bans)
{
	votekick_controller k({.session_ban_sec = 10});
	// Three players: two voters, both must agree.
	BOOST_TEST(k.request(1, 2, "Troll", 40.0, 3).outcome == votekick_controller::status::started);
	BOOST_TEST(k.request(3, 2, "Troll", 40.5, 3).outcome == votekick_controller::status::passed);
	BOOST_TEST(k.name_banned("Troll", 41.0));
	k.purge(55.0);
	BOOST_TEST(!k.name_banned("Troll", 55.0));
}

BOOST_AUTO_TEST_CASE(votekick_slot_reuse_does_not_inherit_poll)
{
	votekick_controller k;
	BOOST_TEST(k.request(1, 2, "OldTroll", 200.0, 8).outcome == votekick_controller::status::started);
	// The target left and a new player took the same slot inside the poll
	// window.  The newcomer must not inherit the open poll's votes.
	auto r = k.request(3, 2, "NewPlayer", 201.0, 8);
	BOOST_TEST(r.outcome == votekick_controller::status::started);
	BOOST_TEST(r.votes == 1u);
}

#if DXX_USE_UDP
BOOST_AUTO_TEST_CASE(votekick_address_ban_ignores_source_port)
{
	using dcx::_sockaddr;
	using dcx::udp_packet::request_ip;

	address_ban_list bans;
	_sockaddr kicked{};
	kicked.sin.sin_family = AF_INET;
	kicked.sin.sin_addr.s_addr = 0x0100007f;	// 127.0.0.1 in network byte order
	kicked.sin.sin_port = 40001;
	const auto kicked_key = request_ip(kicked);
	BOOST_REQUIRE(kicked_key.has_value());
	bans.add(*kicked_key, 100.0);

	// The gateway bridge gives every browser session a fresh source port, so a
	// rejoin from the same address arrives on a different port.
	_sockaddr rejoined = kicked;
	rejoined.sin.sin_port = 40002;
	BOOST_REQUIRE((rejoined != kicked));	// a different source port, same host
	const auto rejoined_key = request_ip(rejoined);
	BOOST_REQUIRE(rejoined_key.has_value());
	BOOST_TEST((rejoined_key == kicked_key));	// the key deliberately drops the port
	BOOST_TEST(bans.contains(*rejoined_key, 99.0));
	BOOST_TEST(bans.contains(*rejoined_key, 99.999));

	// A different address is unaffected.
	_sockaddr other = kicked;
	other.sin.sin_addr.s_addr = 0x0200007f;	// 127.0.0.2
	const auto other_key = request_ip(other);
	BOOST_REQUIRE(other_key.has_value());
	BOOST_TEST(!bans.contains(*other_key, 99.0));

	// The ban is temporary: expiry clears it.
	bans.purge(100.0);
	BOOST_TEST(!bans.contains(*rejoined_key, 100.0));
	BOOST_TEST(!bans.contains(*kicked_key, 100.0));
}
#endif
