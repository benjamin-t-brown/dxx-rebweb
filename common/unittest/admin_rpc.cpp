/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "admin_rpc.h"
#include <filesystem>
#include <fstream>
#include <string>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth admin rpc
#include <boost/test/unit_test.hpp>

namespace dcx::admin {
inline std::ostream &operator<<(std::ostream &o, const admin_cmd c) { return o << static_cast<unsigned>(c); }
}

using namespace dcx::admin;

namespace {

ip_range range(const char *text)
{
	const auto r = parse_range(text);
	BOOST_REQUIRE(r.has_value());
	return *r;
}

ip_addr addr(const char *text)
{
	const auto a = parse_ip(text);
	BOOST_REQUIRE(a.has_value());
	return *a;
}

struct fake_players : player_control
{
	struct player
	{
		std::string name, ip;
		bool muted = false;
		bool connected = true;
		int team = 0;
	};
	std::map<unsigned, player> table;
	std::vector<std::string> said, notices, kicked, lobby_said;
	unsigned enforced = 0;

	json::value players() override
	{
		auto list = json::value::make_array();
		for (const auto &[slot, p] : table)
		{
			auto o = json::value::make_object();
			o.set("slot", slot);
			o.set("name", p.name);
			list.push_back(std::move(o));
		}
		return list;
	}
	result resolve_player(const std::string_view q) override
	{
		for (const auto &[slot, p] : table)
			if (std::to_string(slot) == q || p.name == q)
				return result::success(json::value(slot));
		return result::fail("no such player");
	}
	std::string player_name(const unsigned slot) override { return table.contains(slot) ? table[slot].name : "?"; }
	std::string player_ip(const unsigned slot) override { return table.contains(slot) ? table[slot].ip : ""; }
	result kick(const unsigned slot, const std::string_view reason) override
	{
		kicked.push_back(table[slot].name + ":" + std::string(reason));
		table[slot].connected = false;
		return result::success();
	}
	result move_team(const unsigned slot, const team_choice t) override
	{
		table[slot].team = t == team_choice::red;
		return result::success();
	}
	result mute(const unsigned slot, const bool m) override
	{
		table[slot].muted = m;
		return result::success();
	}
	result say(const std::string_view text) override
	{
		said.emplace_back(text);
		return result::success();
	}
	result lobby_say(const std::string_view callsign, const std::string_view text) override
	{
		lobby_said.push_back(std::string(callsign) + ": " + std::string(text));
		return result::success();
	}
	void notify(const unsigned, const std::string_view text) override { notices.emplace_back(text); }
	unsigned enforce_bans(const banlist &b, const int64_t now) override
	{
		unsigned n = 0;
		for (auto &[slot, p] : table)
			if (p.connected && b.find(addr(p.ip.c_str()), now))
			{
				p.connected = false;
				++n;
			}
		enforced += n;
		return n;
	}
};

struct fake_match : match_control
{
	std::string last;
	json::value status() override { auto o = json::value::make_object(); o.set("state", "playing"); return o; }
	json::value maps() override { return json::value::make_array(); }
	json::value rotation() override { return json::value::make_array(); }
	json::value rules() override { return json::value::make_object(); }
	json::value vote_status() override { return json::value::make_object(); }
	result switch_map(const std::string &slug, const int level, const std::optional<std::string> &mode) override
	{
		last = "switch " + slug + " " + std::to_string(level) + " " + mode.value_or("-");
		return slug == "missing" ? result::fail("unknown mission") : result::success();
	}
	result queue_next_map(const std::string &slug, const int level) override
	{
		last = "queue " + slug + " " + std::to_string(level);
		return result::success();
	}
	result set_rotation(const std::vector<rotation_spec> &list) override
	{
		last = "rotation " + std::to_string(list.size());
		return result::success();
	}
	result restart_level() override { last = "restart"; return result::success(); }
	result end_level() override { last = "end"; return result::success(); }
	result set_rules(const json::value &patch) override { last = "rules " + json::dump(patch); return result::success(); }
};

struct harness
{
	fake_players players;
	fake_match match;
	banlist bans;
	event_log events;
	int64_t clock = 1000;
	unsigned persisted = 0;
	admin_core core{match, players, bans, events, [this] { return clock; }, [this] { ++persisted; }};
	rpc_dispatcher rpc{core};

	harness()
	{
		players.table[1] = {"alice", "10.0.0.1"};
		players.table[2] = {"bob", "10.0.0.2"};
	}
	json::value call(const std::string &line)
	{
		const auto r = rpc.handle_line(line);
		const auto v = json::parse(r);
		BOOST_REQUIRE_MESSAGE(v.has_value(), "unparsable reply: " + r);
		return *v;
	}
	static bool is_error(const json::value &v, const int code)
	{
		const auto *e = v.find("error");
		return e && e->find("code")->as_integer() == code;
	}
};

}

BOOST_AUTO_TEST_CASE(json_roundtrip_and_strictness)
{
	const auto v = json::parse(R"({"a":[1,-2,3.5,true,null,"x\n\u00e9"],"b":{"c":"d"}})");
	BOOST_REQUIRE(v);
	BOOST_TEST(v->find("a")->as_array().size() == 6u);
	BOOST_TEST(v->find("a")->as_array()[1].as_integer() == -2);
	BOOST_TEST(v->find("a")->as_array()[5].as_string() == "x\n\xc3\xa9");
	BOOST_TEST(json::dump(*json::parse(json::dump(*v))) == json::dump(*v));
	for (const char *bad : {"", "{", "[1,]", "{\"a\":1,}", "{\"a\":1,\"a\":2}", "01", "1.", "\"\\x\"", "nul", "{} x", "\"a\nb\"", "[\"\\ud800\"]", "-"})
		BOOST_TEST_CONTEXT(bad) BOOST_TEST(!json::parse(bad).has_value());
	std::string deep(100, '[');
	deep += std::string(100, ']');
	BOOST_TEST(!json::parse(deep).has_value());
}

BOOST_AUTO_TEST_CASE(ip_parsing_and_ranges)
{
	BOOST_TEST(range("1.2.3.4").text() == "1.2.3.4");
	BOOST_TEST(range("10.1.2.3/8").text() == "10.0.0.0/8");
	BOOST_TEST(range("2001:db8::1").text() == "2001:db8::1");
	BOOST_TEST(range("2001:DB8:0:0:0:0:0:1").text() == "2001:db8::1");
	BOOST_TEST(range("2001:db8::/32").contains(addr("2001:db8:ffff::5")));
	BOOST_TEST(!range("2001:db8::/32").contains(addr("2001:db9::5")));
	BOOST_TEST(range("::ffff:1.2.3.4").text() == "1.2.3.4");
	BOOST_TEST(range("192.168.1.0/24").contains(addr("192.168.1.200")));
	BOOST_TEST(!range("192.168.1.0/24").contains(addr("192.168.2.1")));
	BOOST_TEST(range("192.168.1.0/25").contains(addr("192.168.1.127")));
	BOOST_TEST(!range("192.168.1.0/25").contains(addr("192.168.1.128")));
	BOOST_TEST((range("1.2.3.4/32") == range("1.2.3.4")));
	for (const char *bad : {"", "1.2.3", "1.2.3.256", "1.2.3.4/0", "1.2.3.4/33", "1.2.3.4/", "1.2.3.4/x", "01.2.3.4", "::1/129",
		"1:2:3", "1::2::3", ":1::2", "abc", "1.2.3.4/024", "1.2.3.4 ", "2001:db8::/0", "12345::1"})
		BOOST_TEST_CONTEXT(bad) BOOST_TEST(!parse_range(bad).has_value());
}

BOOST_AUTO_TEST_CASE(banlist_matching_and_expiry)
{
	banlist b;
	b.add(range("10.0.0.0/8"), 100, 50, "temp");
	b.add(range("1.2.3.4"), 100, 0, "perm");
	BOOST_TEST(b.find(addr("10.9.9.9"), 120) != nullptr);
	BOOST_TEST(b.find(addr("10.9.9.9"), 149) != nullptr);
	BOOST_TEST(b.find(addr("10.9.9.9"), 150) == nullptr);	// expired exactly at the deadline
	BOOST_TEST(b.find(addr("1.2.3.4"), 1000000000) != nullptr);
	BOOST_TEST(b.find(addr("1.2.3.5"), 120) == nullptr);
	BOOST_TEST(b.purge(150));
	BOOST_TEST(b.all().size() == 1u);
	BOOST_TEST(!b.purge(150));
	// Re-adding a range replaces it instead of duplicating.
	b.add(range("1.2.3.4"), 200, 10, "again");
	BOOST_TEST(b.all().size() == 1u);
	BOOST_TEST(b.find(addr("1.2.3.4"), 205) != nullptr);
	BOOST_TEST(b.find(addr("1.2.3.4"), 210) == nullptr);
	BOOST_TEST(b.remove(range("1.2.3.4")));
	BOOST_TEST(!b.remove(range("1.2.3.4")));
	// Reasons are sanitized.
	b.add(range("5.5.5.5"), 0, 0, "bad\nreason\x01");
	BOOST_TEST(b.all().back().reason == "bad?reason?");
}

BOOST_AUTO_TEST_CASE(banlist_persistence)
{
	banlist b;
	b.add(range("10.0.0.0/8"), 100, 1000, "net");
	b.add(range("9.9.9.9"), 100, 0, "perm");
	b.add(range("2001:db8::/32"), 100, 10, "old");
	const auto dir = std::filesystem::temp_directory_path() / "dxx-admin-rpc-test";
	std::filesystem::create_directories(dir);
	const auto file = dir / "bans.json";
	BOOST_REQUIRE(b.save_file(file, 105));
	banlist loaded;
	BOOST_REQUIRE(loaded.load_file(file, 200));
	// The IPv6 ban expired at 110 and is dropped on load.
	BOOST_TEST(loaded.all().size() == 2u);
	BOOST_TEST(loaded.find(addr("10.1.1.1"), 200) != nullptr);
	BOOST_TEST(loaded.find(addr("9.9.9.9"), 5000000) != nullptr);
	BOOST_TEST(loaded.find(addr("2001:db8::1"), 200) == nullptr);
	// A missing file is an empty list; a corrupt file is reported.
	banlist empty;
	BOOST_TEST(empty.load_file(dir / "missing.json", 0));
	{
		std::ofstream(dir / "corrupt.json") << "{not json";
	}
	BOOST_TEST(!empty.load_file(dir / "corrupt.json", 0));
	// Invalid entries are skipped, valid ones kept.
	BOOST_TEST(empty.deserialize(R"({"bans":[{"ip":"nope","expires":0},{"ip":"1.1.1.1","expires":0},{"ip":"2.2.2.2"}]})", 0));
	BOOST_TEST(empty.all().size() == 1u);
	std::filesystem::remove_all(dir);
}

BOOST_AUTO_TEST_CASE(credentials_and_login_guard)
{
	const credential plain("hunter2");
	BOOST_TEST(plain.verify("hunter2"));
	BOOST_TEST(!plain.verify("hunter3"));
	BOOST_TEST(!plain.verify(""));
	BOOST_TEST(!plain.verify("hunter2 "));
	const credential hashed("sha256:" + to_hex(dcx::sha256::compute("hunter2")));
	BOOST_TEST(hashed.verify("hunter2"));
	BOOST_TEST(!hashed.verify("sha256:" + to_hex(dcx::sha256::compute("hunter2"))));
	BOOST_TEST(!credential{}.enabled());
	BOOST_TEST(!credential{}.verify(""));

	login_guard g;
	BOOST_TEST(g.retry_after_ms("a", 0) == 0);
	g.failure("a", 0);
	BOOST_TEST(g.retry_after_ms("a", 0) == 2000);
	BOOST_TEST(g.retry_after_ms("a", 1999) == 1);
	BOOST_TEST(g.retry_after_ms("a", 2000) == 0);
	g.failure("a", 2000);
	BOOST_TEST(g.retry_after_ms("a", 2000) == 4000);
	for (unsigned i = 0; i < 20; ++i)
		g.failure("a", 100000);
	BOOST_TEST(g.retry_after_ms("a", 100000) == 300000);	// capped
	BOOST_TEST(g.retry_after_ms("b", 100000) == 0);	// independent per client
	g.success("a");
	BOOST_TEST(g.failures("a") == 0u);
}

BOOST_AUTO_TEST_CASE(admin_chat_parsing)
{
	BOOST_TEST(is_admin_chat("/admin login secret"));
	BOOST_TEST(is_admin_chat("  /ADMIN login secret"));
	BOOST_TEST(is_admin_chat("/admin"));
	BOOST_TEST(is_admin_chat("bob: /admin login secret"));	// addressed lines must not be relayed either
	BOOST_TEST(!is_admin_chat("/administrator"));
	BOOST_TEST(!is_admin_chat("hello /admin"));
	BOOST_TEST(!is_admin_chat("/rtv"));
	BOOST_TEST(!is_admin_chat("admin login"));

	const auto login = parse_admin_chat("/admin login my pass");
	BOOST_REQUIRE(login);
	BOOST_TEST(login->cmd == admin_cmd::login);
	BOOST_TEST(login->rest == "my pass");

	const auto ban = parse_admin_chat("/Admin   ban  alice  30 cheating a lot");
	BOOST_REQUIRE(ban);
	BOOST_TEST(ban->cmd == admin_cmd::ban);
	BOOST_TEST(ban->args.size() == 5u);
	BOOST_TEST(ban->args[1] == "30");
	BOOST_TEST(parse_admin_chat("/admin frobnicate")->cmd == admin_cmd::unknown);
	BOOST_TEST(parse_admin_chat("/admin")->cmd == admin_cmd::unknown);
	BOOST_TEST(!parse_admin_chat("/admins").has_value());
	for (const auto &[text, cmd] : {std::pair{"/admin map x", admin_cmd::map}, {"/admin nextmap x", admin_cmd::nextmap},
		{"/admin kick x", admin_cmd::kick}, {"/admin move x red", admin_cmd::move}, {"/admin mute x", admin_cmd::mute},
		{"/admin say hi", admin_cmd::say}, {"/admin restart", admin_cmd::restart}, {"/admin endlevel", admin_cmd::endlevel}})
		BOOST_TEST_CONTEXT(text) BOOST_TEST(parse_admin_chat(text)->cmd == cmd);

	// Credentials never survive redaction.
	for (const char *line : {"/admin login hunter2", "bob: /admin login hunter2", "/ADMIN LOGIN hunter2"})
		BOOST_TEST_CONTEXT(line) BOOST_TEST(redact_admin_chat(line).find("hunter2") == std::string::npos);
	BOOST_TEST(redact_admin_chat("hello there") == "hello there");
}

BOOST_AUTO_TEST_CASE(chat_admin_flow)
{
	harness h;
	chat_admin chat(h.core, credential("hunter2"));
	const auto say = [&](const unsigned slot, const std::string_view text, const int64_t t = 0) {
		return chat.handle(slot, h.players.table[slot].ip, text, t);
	};
	// Commands before login are refused and have no effect.
	BOOST_TEST(say(1, "/admin restart").at(0).starts_with("Not logged in"));
	BOOST_TEST(h.match.last.empty());
	// Wrong password, then the lockout refuses even the right password.
	BOOST_TEST(say(1, "/admin login nope", 0).at(0) == "Login failed");
	BOOST_TEST(say(1, "/admin login hunter2", 500).at(0).starts_with("Too many attempts"));
	BOOST_TEST(!chat.authed(1, "10.0.0.1"));
	BOOST_TEST(say(1, "/admin login hunter2", 2500).at(0) == "Admin login successful");
	BOOST_TEST(chat.authed(1, "10.0.0.1"));
	BOOST_TEST(!chat.authed(2, "10.0.0.2"));
	BOOST_TEST(!chat.authed(1, "10.0.0.9"));	// a different address never inherits the session
	for (const auto &e : json::parse(json::dump(h.events.recent(50)))->as_array())
		BOOST_TEST(e.find("message")->as_string().find("hunter2") == std::string::npos);

	BOOST_TEST(say(1, "/admin restart").at(0) == "Restarting the level");
	BOOST_TEST(h.match.last == "restart");
	BOOST_TEST(say(1, "/admin endlevel").at(0) == "Ending the level");
	BOOST_TEST(h.match.last == "end");
	say(1, "/admin map cool 3");
	BOOST_TEST(h.match.last == "switch cool 3 -");
	say(1, "/admin nextmap cool");
	BOOST_TEST(h.match.last == "queue cool 1");
	BOOST_TEST(say(1, "/admin map cool 0").at(0).starts_with("Usage"));
	BOOST_TEST(say(1, "/admin map missing").at(0) == "Error: unknown mission");
	BOOST_TEST(say(1, "/admin mute bob").at(0) == "Muted bob");
	BOOST_TEST(h.players.table[2].muted);
	say(1, "/admin mute bob off");
	BOOST_TEST(!h.players.table[2].muted);
	say(1, "/admin move bob red");
	BOOST_TEST(h.players.table[2].team == 1);
	say(1, "/admin say server restarts soon");
	BOOST_REQUIRE(h.players.said.size() == 1u);
	BOOST_TEST(h.players.said[0] == "server restarts soon");
	say(1, "/admin kick bob being rude");
	BOOST_TEST(h.players.kicked.at(0) == "bob:being rude");

	h.players.table[2].connected = true;
	BOOST_TEST(say(1, "/admin ban 10.0.0.2 5 spam").at(0) == "Banned 10.0.0.2");
	BOOST_TEST(h.players.enforced == 1u);
	BOOST_TEST(h.bans.find(addr("10.0.0.2"), 1000 + 299) != nullptr);
	BOOST_TEST(h.bans.find(addr("10.0.0.2"), 1000 + 300) == nullptr);
	BOOST_TEST(h.persisted == 1u);
	chat.drop_slot(1);
	BOOST_TEST(!chat.authed(1, "10.0.0.1"));

	// Disabled login.
	chat_admin disabled(h.core, credential{});
	BOOST_TEST(disabled.handle(1, "x", "/admin login anything", 0).at(0).starts_with("Admin login is disabled"));
}

BOOST_AUTO_TEST_CASE(rpc_dispatch_reads)
{
	harness h;
	for (const char *method : {"status", "players", "maps", "rotation", "rules", "bans", "vote_status", "recent_events"})
	{
		const auto r = h.call(std::string(R"({"jsonrpc":"2.0","id":7,"method":")") + method + R"("})");
		BOOST_TEST_CONTEXT(method)
		{
			BOOST_TEST(r.find("result") != nullptr);
			BOOST_TEST(r.find("id")->as_integer() == 7);
		}
	}
	BOOST_TEST(h.call(R"({"id":1,"method":"status"})").find("result")->find("state")->as_string() == "playing");
	BOOST_TEST(h.call(R"({"id":1,"method":"players"})").find("result")->as_array().size() == 2u);
	// Reads take no parameters.
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"status","params":{"x":1}})"), rpc_error::invalid_params));
}

BOOST_AUTO_TEST_CASE(rpc_dispatch_errors)
{
	harness h;
	BOOST_TEST(harness::is_error(h.call("{bad"), rpc_error::parse));
	BOOST_TEST(h.call("{bad").find("id")->is_null());
	BOOST_TEST(harness::is_error(h.call("[1]"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1})"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":5})"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"jsonrpc":"1.0","id":1,"method":"status"})"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"id":[1],"method":"status"})"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"status","params":[]})"), rpc_error::invalid_request));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"nope"})"), rpc_error::method_not_found));
	BOOST_TEST(h.call(R"({"id":"abc","method":"nope"})").find("id")->as_string() == "abc");
	BOOST_TEST(harness::is_error(h.call(std::string(max_rpc_line + 1, ' ')), rpc_error::invalid_request));
	// Notifications run but get no response.
	BOOST_TEST(h.rpc.handle_line(R"({"method":"restart_level"})").empty());
	BOOST_TEST(h.match.last == "restart");
}

BOOST_AUTO_TEST_CASE(rpc_dispatch_mutations)
{
	harness h;
	const auto ok = [&](const std::string &line) { return h.call(line).find("result") != nullptr; };
	const auto invalid = [&](const std::string &line) { return harness::is_error(h.call(line), rpc_error::invalid_params); };

	BOOST_TEST(ok(R"({"id":1,"method":"switch_map","params":{"slug":"d2demo","level":2,"mode":"team_anarchy"}})"));
	BOOST_TEST(h.match.last == "switch d2demo 2 team_anarchy");
	BOOST_TEST(ok(R"({"id":1,"method":"switch_map","params":{"slug":"d2demo","level":2}})"));
	BOOST_TEST(h.match.last == "switch d2demo 2 -");
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"../etc","level":2}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"a","level":0}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"a","level":1.5}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"a","level":"1"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"a","level":1,"mode":"chaos"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"slug":"a","level":1,"extra":1}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"switch_map","params":{"level":1}})"));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"switch_map","params":{"slug":"missing","level":1}})"), rpc_error::server));
	BOOST_TEST(ok(R"({"id":1,"method":"queue_next_map","params":{"slug":"a","level":4}})"));
	BOOST_TEST(h.match.last == "queue a 4");
	BOOST_TEST(invalid(R"({"id":1,"method":"queue_next_map","params":{"slug":"a","level":1,"mode":"anarchy"}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"set_rotation","params":{"list":["a",{"slug":"b","level":3}]}})"));
	BOOST_TEST(h.match.last == "rotation 2");
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rotation","params":{"list":[]}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rotation","params":{"list":[5]}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rotation","params":{"list":["bad slug"]}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rotation","params":{"list":"a"}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"restart_level"})"));
	BOOST_TEST(h.match.last == "restart");
	BOOST_TEST(ok(R"({"id":1,"method":"end_level"})"));
	BOOST_TEST(h.match.last == "end");
	BOOST_TEST(invalid(R"({"id":1,"method":"end_level","params":{"x":1}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"kick","params":{"slot_or_name":"alice","reason":"afk"}})"));
	BOOST_TEST(h.players.kicked.at(0) == "alice:afk");
	BOOST_TEST(ok(R"({"id":1,"method":"kick","params":{"slot_or_name":2}})"));
	BOOST_TEST(h.players.kicked.at(1) == "bob:");
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"kick","params":{"slot_or_name":"nobody"}})"), rpc_error::server));
	BOOST_TEST(invalid(R"({"id":1,"method":"kick","params":{"slot_or_name":true}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"kick","params":{"slot_or_name":-1}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"kick","params":{}})"));

	h.players.table[1].connected = h.players.table[2].connected = true;
	auto r = h.call(R"({"id":1,"method":"ban","params":{"slot_or_ip":"10.0.0.0/24","duration_sec":60,"reason":"net"}})");
	BOOST_REQUIRE(r.find("result"));
	BOOST_TEST(r.find("result")->find("kicked")->as_integer() == 2);
	BOOST_TEST(r.find("result")->find("expires")->as_integer() == 1060);
	BOOST_TEST(h.persisted == 1u);
	BOOST_TEST(h.call(R"({"id":1,"method":"bans"})").find("result")->as_array().size() == 1u);
	BOOST_TEST(ok(R"({"id":1,"method":"ban","params":{"slot_or_ip":"alice","duration_sec":0}})"));	// by player name
	BOOST_TEST(h.bans.find(addr("10.0.0.1"), 1e9) != nullptr);
	BOOST_TEST(invalid(R"({"id":1,"method":"ban","params":{"slot_or_ip":"1.2.3.4","duration_sec":-1}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"ban","params":{"slot_or_ip":"1.2.3.4","duration_sec":99999999999}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"ban","params":{"slot_or_ip":"1.2.3.4"}})"));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"ban","params":{"slot_or_ip":"1.2.3.4/0","duration_sec":5}})"), rpc_error::server));
	// Temporary bans lapse.
	h.clock = 1061;
	BOOST_TEST(h.call(R"({"id":1,"method":"bans"})").find("result")->as_array().size() == 1u);	// only the permanent one remains
	BOOST_TEST(ok(R"({"id":1,"method":"unban","params":{"ip":"10.0.0.1"}})"));
	BOOST_TEST(harness::is_error(h.call(R"({"id":1,"method":"unban","params":{"ip":"10.0.0.1"}})"), rpc_error::server));
	BOOST_TEST(invalid(R"({"id":1,"method":"unban","params":{"ip":"nonsense-"}})") == false);	// valid type; rejected by the core
	BOOST_TEST(invalid(R"({"id":1,"method":"unban","params":{"ip":5}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"move_team","params":{"slot_or_name":"bob","team":"red"}})"));
	BOOST_TEST(h.players.table[2].team == 1);
	BOOST_TEST(invalid(R"({"id":1,"method":"move_team","params":{"slot_or_name":"bob","team":"green"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"move_team","params":{"slot_or_name":"bob","team":1}})"));
	BOOST_TEST(ok(R"({"id":1,"method":"mute","params":{"slot_or_name":"bob","muted":true}})"));
	BOOST_TEST(h.players.table[2].muted);
	BOOST_TEST(invalid(R"({"id":1,"method":"mute","params":{"slot_or_name":"bob","muted":"yes"}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"say","params":{"message":"hello all"}})"));
	BOOST_TEST(h.players.said.at(0) == "hello all");
	BOOST_TEST(invalid(R"({"id":1,"method":"say","params":{"message":""}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"say","params":{"message":"line\nbreak"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"say","params":{"message":5}})"));
	BOOST_TEST(ok(R"({"id":1,"method":"lobby_say","params":{"callsign":"alice","text":"one more?"}})"));
	BOOST_TEST(h.players.lobby_said.at(0) == "alice: one more?");
	BOOST_TEST(invalid(R"({"id":1,"method":"lobby_say","params":{"callsign":"","text":"hi"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"lobby_say","params":{"callsign":"alice","text":""}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"lobby_say","params":{"callsign":"a\nb","text":"hi"}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"lobby_say","params":{"callsign":"alice","text":"hi","extra":1}})"));
	// The in-game chat feed resumes from the caller's cursor.
	BOOST_TEST(h.call(R"({"id":1,"method":"chat_feed"})").find("result")->find("seq")->as_integer() == 0);
	h.core.chats.push("alice", "gg");
	h.core.chats.push("bob", "wp");
	auto reply = h.call(R"({"id":1,"method":"chat_feed","params":{"since":1}})");
	const auto *feed = reply.find("result");
	BOOST_REQUIRE(feed);
	BOOST_TEST(feed->find("seq")->as_integer() == 2);
	BOOST_TEST(feed->find("messages")->as_array().size() == 1u);
	BOOST_TEST(feed->find("messages")->as_array()[0].find("from")->as_string() == "bob");
	BOOST_TEST(invalid(R"({"id":1,"method":"chat_feed","params":{"since":-1}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"chat_feed","params":{"since":"0"}})"));

	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"kill_goal":20,"rtv_threshold":0.5,"allow_extend_current":true}}})"));
	BOOST_TEST(h.match.last.starts_with("rules "));
	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"visibility":"private","prune_disconnected_players":false,"reconnect_grace_seconds":30}}})"));
	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"allow_join_in_progress":false}}})"));
	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"team_damage":false}}})"));
	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"reactor_invincible":true}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"kill_goal":-1}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"rtv_threshold":0}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"rtv_threshold":2}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"mode":"anarchy"}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"allow_extend_current":1}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"game_name":""}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"visibility":"friends-only"}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"prune_disconnected_players":"yes"}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"reconnect_grace_seconds":601}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"allow_join_in_progress":"no"}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"team_damage":"no"}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"reactor_invincible":"true"}}})"));
	// Spectating is parked: only max_spectators 0 is accepted.
	BOOST_TEST(ok(R"({"id":1,"method":"set_rules","params":{"patch":{"max_spectators":0}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"max_spectators":1}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"max_spectators":8}}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"set_rules","params":{"patch":{"max_spectators":"0"}}})"));

	// Events record the moderation actions, newest last, and honour the limit.
	const auto events = h.call(R"({"id":1,"method":"recent_events","params":{"limit":3}})");
	BOOST_TEST(events.find("result")->as_array().size() == 3u);
	BOOST_TEST(invalid(R"({"id":1,"method":"recent_events","params":{"limit":0}})"));
	BOOST_TEST(invalid(R"({"id":1,"method":"recent_events","params":{"limit":1000}})"));
}

BOOST_AUTO_TEST_CASE(event_log_is_bounded)
{
	event_log log;
	for (unsigned i = 0; i < event_log::capacity + 25; ++i)
		log.push(i, "t", "m" + std::to_string(i));
	BOOST_TEST(log.size() == event_log::capacity);
	const auto recent = log.recent(2);
	BOOST_TEST(recent.as_array().size() == 2u);
	BOOST_TEST(recent.as_array().back().find("message")->as_string() == "m" + std::to_string(event_log::capacity + 24));
}
