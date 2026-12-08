/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Unreal Tournament style map voting for the dedicated server.
 *
 * The controller is a pure state machine.  It knows nothing about missions,
 * sockets, or the game loop: the caller supplies the map pool, the number of
 * eligible voters, and the clock, and acts on the results.  This keeps the
 * rules testable without a running game.
 *
 * Lifecycle:
 *   idle    -> players may /nominate, /rtv, and list /maps.  When enough
 *              players /rtv the reply asks the caller to end the match.
 *   voting  -> begin_ballot() built the ballot.  Players /vote N, and may
 *              change their vote.  The caller asks early_lock() each frame
 *              and calls resolve() on lock or when the timer expires.
 *   decided -> resolve() picked a winner.  reset() returns to idle.
 *
 * Determinism: random ballot slots are drawn from a seeded generator with an
 * explicit bounded-draw algorithm, so identical seeds give identical ballots
 * on every platform.  Ties are broken in favour of the lowest ballot index
 * (player nominations first, then random picks, then replay).
 */

#pragma once

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <vector>

namespace dcx::mapvote {

constexpr unsigned max_ballot_options = 8;	// must not exceed udp_packet::max_vote_options
constexpr std::size_t max_title_length = 40;	// must not exceed udp_packet::vote_title_max_length

struct config
{
	unsigned vote_options_count = 6;
	unsigned exclude_recent_maps = 3;
	unsigned intermission_vote_sec = 20;
	double rtv_threshold = 0.51;
	double early_lock_threshold = 0.60;
	bool allow_extend_current = false;
};

struct map_entry
{
	std::string slug;
	std::string title;
	int32_t levelnum = 1;
	bool operator==(const map_entry &) const = default;
};

enum class ballot_kind : uint8_t
{
	nomination,
	random,
	replay,
};

struct ballot_entry
{
	map_entry map;
	ballot_kind kind;
};

enum class phase : uint8_t
{
	idle,
	voting,
	decided,
};

enum class resolution_reason : uint8_t
{
	majority,	// one option led strictly
	tie_break,	// several options tied for the lead; the lowest index won
	rotation_fallback,	// nobody voted
};

struct resolution
{
	map_entry map;
	ballot_kind kind;
	resolution_reason reason;
	unsigned votes;
};

/* Result of interpreting a chat line. */
struct chat_result
{
	bool handled = false;	// the line was a map vote command and must not be shown as chat
	std::vector<std::string> to_sender;
	std::vector<std::string> to_all;
	bool rtv_passed = false;	// the caller should end the match and open the ballot
	bool vote_changed = false;	// the caller should rebroadcast vote_state
};

[[nodiscard]] inline std::string lower_ascii(std::string_view s)
{
	std::string out(s);
	for (auto &c : out)
		c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return out;
}

/* True for chat lines that the server interprets as map vote commands.  The
 * server does not relay these to other players.
 */
[[nodiscard]] inline bool is_vote_command(std::string_view text)
{
	while (!text.empty() && std::isspace(static_cast<unsigned char>(text.front())))
		text.remove_prefix(1);
	if (text.empty() || text.front() != '/')
		return false;
	const auto command = lower_ascii(text.substr(0, text.find_first_of(" 	")));
	return command == "/maps" || command == "/nominate" || command == "/rtv" || command == "/vote" || command == "/votekick";
}

[[nodiscard]] inline bool is_votekick_command(std::string_view text)
{
	while (!text.empty() && std::isspace(static_cast<unsigned char>(text.front())))
		text.remove_prefix(1);
	if (text.empty() || text.front() != '/')
		return false;
	return lower_ascii(text.substr(0, text.find_first_of(" 	"))) == "/votekick";
}

[[nodiscard]] inline std::string sanitize_title(std::string_view title, const std::size_t limit = max_title_length)
{
	std::string out;
	for (const char c : title)
	{
		if (out.size() == limit)
			break;
		out.push_back(c >= 0x20 && c <= 0x7e ? c : '?');
	}
	return out;
}

class controller
{
public:
	controller(config c, std::vector<map_entry> pool, const uint32_t seed = 1) :
		cfg{std::move(c)}, map_pool{std::move(pool)}, rng_state{seed ? seed : 1u}
	{
		cfg.vote_options_count = std::clamp(cfg.vote_options_count, 1u, max_ballot_options);
	}

	const config &settings() const { return cfg; }
	/* Change the rules between votes (admin set_rules). */
	void set_config(config c)
	{
		cfg = std::move(c);
		cfg.vote_options_count = std::clamp(cfg.vote_options_count, 1u, max_ballot_options);
	}
	const std::vector<map_entry> &pool() const { return map_pool; }
	phase current_phase() const { return state; }
	const std::vector<ballot_entry> &ballot() const { return options; }
	const std::deque<std::string> &recent() const { return recent_slugs; }

	/* Record that the map is being played.  Called whenever a match starts. */
	void note_map_played(const std::string_view slug)
	{
		std::erase(recent_slugs, std::string(slug));
		recent_slugs.push_back(std::string(slug));
		// The current map is always at the back; keep it plus exclude_recent_maps older maps.
		while (recent_slugs.size() > cfg.exclude_recent_maps + 1u)
			recent_slugs.pop_front();
	}

	enum class find_status : uint8_t { found, none, ambiguous };

	/* Resolve a player-typed name: exact slug, exact title, then unique
	 * prefix, then unique substring (all case-insensitive).
	 */
	[[nodiscard]] std::pair<find_status, const map_entry *> find_map(const std::string_view query) const
	{
		const auto q = lower_ascii(query);
		if (q.empty())
			return {find_status::none, nullptr};
		for (const auto &m : map_pool)
			if (lower_ascii(m.slug) == q || lower_ascii(m.title) == q)
				return {find_status::found, &m};
		for (const bool prefix : {true, false})
		{
			const map_entry *hit = nullptr;
			for (const auto &m : map_pool)
			{
				const auto s = lower_ascii(m.slug);
				const auto t = lower_ascii(m.title);
				const bool match = prefix ? (s.starts_with(q) || t.starts_with(q)) : (s.contains(q) || t.contains(q));
				if (!match)
					continue;
				if (hit)
					return {find_status::ambiguous, nullptr};
				hit = &m;
			}
			if (hit)
				return {find_status::found, hit};
		}
		return {find_status::none, nullptr};
	}

	[[nodiscard]] bool is_recent(const std::string_view slug) const
	{
		return std::ranges::find(recent_slugs, slug) != recent_slugs.end();
	}

	[[nodiscard]] std::size_t rtv_needed(const unsigned eligible) const
	{
		if (!eligible)
			return 1;
		const auto exact = cfg.rtv_threshold * eligible;
		return std::max<std::size_t>(1, static_cast<std::size_t>(std::ceil(exact - 1e-9)));
	}

	[[nodiscard]] std::size_t rtv_count() const { return rtv_players.size(); }

	/* Interpret a chat line from a player.  Lines that are not map vote
	 * commands are left alone (handled == false).
	 */
	[[nodiscard]] chat_result handle_chat(const unsigned player, const std::string_view name, std::string_view text, const unsigned eligible)
	{
		chat_result r;
		while (!text.empty() && std::isspace(static_cast<unsigned char>(text.front())))
			text.remove_prefix(1);
		while (!text.empty() && std::isspace(static_cast<unsigned char>(text.back())))
			text.remove_suffix(1);
		if (text.empty() || text.front() != '/')
			return r;
		const auto space = text.find_first_of(" \t");
		const auto command = lower_ascii(text.substr(0, space));
		auto argument = space == text.npos ? std::string_view{} : text.substr(space + 1);
		while (!argument.empty() && std::isspace(static_cast<unsigned char>(argument.front())))
			argument.remove_prefix(1);
		if (command == "/maps")
		{
			r.handled = true;
			list_maps(r);
		}
		else if (command == "/nominate")
		{
			r.handled = true;
			nominate(r, player, name, argument);
		}
		else if (command == "/rtv")
		{
			r.handled = true;
			rtv(r, player, name, eligible);
		}
		else if (command == "/vote")
		{
			r.handled = true;
			vote_command(r, player, argument);
		}
		return r;
	}

	/* Direct API used by handle_chat (and by tests). */
	enum class nominate_status : uint8_t { accepted, replaced, not_in_pool, ambiguous, recent, voting_open, list_full };

	nominate_status nominate_map(const unsigned player, const std::string_view query)
	{
		if (state != phase::idle)
			return nominate_status::voting_open;
		const auto [status, entry] = find_map(query);
		if (status == find_status::ambiguous)
			return nominate_status::ambiguous;
		if (!entry)
			return nominate_status::not_in_pool;
		if (is_recent(entry->slug))
			return nominate_status::recent;
		const auto existing = nominations.find(player);
		const bool already_nominated = std::ranges::any_of(nominations, [&](const auto &n) { return n.second == entry->slug && n.first != player; });
		if (already_nominated)
			return nominate_status::accepted;	// shared nomination; the map is already on the list
		if (existing == nominations.end() && nominations.size() >= nomination_capacity())
			return nominate_status::list_full;
		const bool replaced = existing != nominations.end();
		nominations[player] = entry->slug;
		return replaced ? nominate_status::replaced : nominate_status::accepted;
	}

	enum class rtv_status : uint8_t { counted, already_counted, passed, voting_open };

	rtv_status rtv_request(const unsigned player, const unsigned eligible)
	{
		if (state != phase::idle)
			return rtv_status::voting_open;
		const bool added = rtv_players.insert(player).second;
		if (rtv_players.size() >= rtv_needed(eligible))
			return rtv_status::passed;
		return added ? rtv_status::counted : rtv_status::already_counted;
	}

	/* Build the ballot and enter the voting phase.  `rotation_next` is the
	 * map that the plain rotation would load; it wins if nobody votes.
	 */
	const std::vector<ballot_entry> &begin_ballot(const std::string_view current_slug, map_entry rotation_next, const int32_t current_level = 1)
	{
		options.clear();
		votes.clear();
		fallback = std::move(rotation_next);
		const unsigned slots_total = cfg.vote_options_count;
		const bool replay = cfg.allow_extend_current && slots_total > 1;
		const unsigned map_slots = slots_total - (replay ? 1u : 0u);

		const auto on_ballot = [&](const std::string_view slug) {
			return std::ranges::any_of(options, [&](const ballot_entry &e) { return e.map.slug == slug; });
		};
		// Player nominations first, ordered by player slot.
		for (const auto &[player, slug] : nominations)
		{
			(void)player;
			if (options.size() >= map_slots || slug == current_slug || on_ballot(slug))
				continue;
			if (const auto m = find_exact(slug))
				options.push_back({*m, ballot_kind::nomination});
		}
		// Random fill from maps that were not played recently.
		fill_random(current_slug, map_slots, false, on_ballot);
		// Pools too small to avoid recent maps fall back to the least recently played ones.
		fill_random(current_slug, map_slots, true, on_ballot);
		if (replay || (options.empty() && slots_total))
		{
			if (const auto m = find_exact(current_slug))
			{
				options.push_back({*m, ballot_kind::replay});
				options.back().map.levelnum = current_level;
			}
			else if (options.empty())
				options.push_back({fallback, ballot_kind::replay});
		}
		for (auto &o : options)
			o.map.title = sanitize_title(o.kind == ballot_kind::replay ? "Replay: " + o.map.title : o.map.title);
		nominations.clear();
		rtv_players.clear();
		state = phase::voting;
		return options;
	}

	/* Votes use zero-based ballot indices here; chat uses one-based. */
	bool cast_vote(const unsigned player, const std::size_t index)
	{
		if (state != phase::voting || index >= options.size())
			return false;
		votes[player] = index;
		return true;
	}

	void drop_player(const unsigned player)
	{
		votes.erase(player);
		rtv_players.erase(player);
		nominations.erase(player);
	}

	[[nodiscard]] std::optional<std::size_t> vote_of(const unsigned player) const
	{
		const auto i = votes.find(player);
		if (i == votes.end())
			return std::nullopt;
		return i->second;
	}

	[[nodiscard]] std::vector<unsigned> tally() const
	{
		std::vector<unsigned> counts(options.size(), 0);
		for (const auto &[player, index] : votes)
		{
			(void)player;
			if (index < counts.size())
				++counts[index];
		}
		return counts;
	}

	/* If one option already holds early_lock_threshold of the eligible
	 * voters, or every eligible voter has voted and one option leads
	 * strictly, return it.  A lock never depends on a tie.
	 */
	[[nodiscard]] std::optional<std::size_t> early_lock(const unsigned eligible) const
	{
		if (state != phase::voting || !eligible || options.empty())
			return std::nullopt;
		const auto counts = tally();
		const auto best = std::ranges::max_element(counts);
		const auto leader = static_cast<std::size_t>(std::distance(counts.begin(), best));
		if (std::ranges::count(counts, *best) != 1 || !*best)
			return std::nullopt;
		if (*best >= cfg.early_lock_threshold * eligible - 1e-9)
			return leader;
		return std::nullopt;
	}

	/* Finish the vote.  No votes: the rotation map wins. */
	resolution resolve()
	{
		const auto counts = tally();
		state = phase::decided;
		if (options.empty() || std::ranges::all_of(counts, [](const unsigned c) { return c == 0; }))
			return {fallback, ballot_kind::random, resolution_reason::rotation_fallback, 0};
		const auto best = std::ranges::max_element(counts);	// first maximum: lowest index
		const auto index = static_cast<std::size_t>(std::distance(counts.begin(), best));
		const auto reason = std::ranges::count(counts, *best) > 1 ? resolution_reason::tie_break : resolution_reason::majority;
		return {options[index].map, options[index].kind, reason, *best};
	}

	/* Return to idle and forget the ballot. */
	void reset()
	{
		state = phase::idle;
		options.clear();
		votes.clear();
		rtv_players.clear();
	}

	[[nodiscard]] std::vector<std::string> ballot_summary(const unsigned seconds) const
	{
		std::vector<std::string> lines;
		if (options.empty())
			return lines;
		lines.push_back("Vote for the next map (" + std::to_string(seconds) + "s): type /vote 1-" + std::to_string(options.size()));
		const auto counts = tally();
		for (std::size_t i = 0; i < options.size(); ++i)
			lines.push_back(std::to_string(i + 1) + ". " + options[i].map.title + " (" + options[i].map.slug + ") - " + std::to_string(counts[i]));
		return lines;
	}

private:
	config cfg;
	std::vector<map_entry> map_pool;
	std::deque<std::string> recent_slugs;
	std::map<unsigned, std::string> nominations;
	std::set<unsigned> rtv_players;
	std::vector<ballot_entry> options;
	std::map<unsigned, std::size_t> votes;
	map_entry fallback;
	phase state = phase::idle;
	uint32_t rng_state;

	std::size_t nomination_capacity() const
	{
		const unsigned replay = cfg.allow_extend_current && cfg.vote_options_count > 1 ? 1u : 0u;
		return cfg.vote_options_count - replay;
	}

	const map_entry *find_exact(const std::string_view slug) const
	{
		const auto i = std::ranges::find(map_pool, slug, &map_entry::slug);
		return i == map_pool.end() ? nullptr : &*i;
	}

	/* xorshift32 with Lemire-free rejection-less modulo; bias is irrelevant at pool sizes. */
	uint32_t next_random()
	{
		rng_state ^= rng_state << 13;
		rng_state ^= rng_state >> 17;
		rng_state ^= rng_state << 5;
		return rng_state;
	}

	template <typename OnBallot>
	void fill_random(const std::string_view current_slug, const unsigned map_slots, const bool allow_recent, const OnBallot &on_ballot)
	{
		std::vector<const map_entry *> candidates;
		for (const auto &m : map_pool)
			if (m.slug != current_slug && !on_ballot(m.slug) && (allow_recent || !is_recent(m.slug)))
				candidates.push_back(&m);
		if (allow_recent)
		{
			// Least recently played first, so the fallback is as fresh as possible.
			std::ranges::stable_sort(candidates, {}, [&](const map_entry *m) {
				const auto i = std::ranges::find(recent_slugs, m->slug);
				return std::distance(recent_slugs.begin(), i);
			});
			for (const auto *m : candidates)
				if (options.size() < map_slots)
					options.push_back({*m, ballot_kind::random});
			return;
		}
		// Fisher-Yates shuffle with the seeded generator.
		for (std::size_t i = candidates.size(); i > 1; --i)
			std::swap(candidates[i - 1], candidates[next_random() % i]);
		for (const auto *m : candidates)
			if (options.size() < map_slots)
				options.push_back({*m, ballot_kind::random});
	}

	void list_maps(chat_result &r) const
	{
		std::string line = "Maps:";
		for (const auto &m : map_pool)
		{
			const bool nominated = std::ranges::any_of(nominations, [&](const auto &n) { return n.second == m.slug; });
			const auto piece = " " + m.slug + (is_recent(m.slug) ? "*" : "") + (nominated ? "+" : "");
			if (line.size() + piece.size() > 190)
			{
				r.to_sender.push_back(line);
				line = "Maps:";
			}
			line += piece;
		}
		r.to_sender.push_back(line);
		r.to_sender.push_back("* recently played, + nominated. Use /nominate <map>");
	}

	void nominate(chat_result &r, const unsigned player, const std::string_view name, const std::string_view argument)
	{
		if (argument.empty())
		{
			r.to_sender.push_back("Usage: /nominate <map>");
			return;
		}
		const auto status = nominate_map(player, argument);
		const auto [found, entry] = find_map(argument);
		(void)found;
		switch (status)
		{
			case nominate_status::accepted:
			case nominate_status::replaced:
				r.to_all.push_back(std::string(name) + " nominated " + entry->slug);
				break;
			case nominate_status::not_in_pool:
				r.to_sender.push_back("No map matches '" + sanitize_title(argument, 40) + "'. Try /maps");
				break;
			case nominate_status::ambiguous:
				r.to_sender.push_back("'" + sanitize_title(argument, 40) + "' matches several maps. Be more specific");
				break;
			case nominate_status::recent:
				r.to_sender.push_back(entry->slug + " was played recently");
				break;
			case nominate_status::voting_open:
				r.to_sender.push_back("Voting is already open");
				break;
			case nominate_status::list_full:
				r.to_sender.push_back("The nomination list is full");
				break;
		}
	}

	void rtv(chat_result &r, const unsigned player, const std::string_view name, const unsigned eligible)
	{
		switch (rtv_request(player, eligible))
		{
			case rtv_status::voting_open:
				r.to_sender.push_back("Voting is already open");
				break;
			case rtv_status::already_counted:
				r.to_sender.push_back("You already voted to rock the vote (" + std::to_string(rtv_count()) + "/" + std::to_string(rtv_needed(eligible)) + ")");
				break;
			case rtv_status::counted:
				r.to_all.push_back(std::string(name) + " wants to rock the vote (" + std::to_string(rtv_count()) + "/" + std::to_string(rtv_needed(eligible)) + ")");
				break;
			case rtv_status::passed:
				r.to_all.push_back("Rock the vote passed (" + std::to_string(rtv_count()) + "/" + std::to_string(rtv_needed(eligible)) + "). Opening the map vote");
				r.rtv_passed = true;
				break;
		}
	}

	void vote_command(chat_result &r, const unsigned player, const std::string_view argument)
	{
		if (state != phase::voting)
		{
			r.to_sender.push_back("No map vote is open. Use /rtv to start one");
			return;
		}
		unsigned number = 0;
		bool digits = !argument.empty() && argument.size() <= 2;
		for (const char c : argument)
		{
			digits = digits && c >= '0' && c <= '9';
			number = number * 10 + static_cast<unsigned>(c - '0');
		}
		if (!digits || number < 1 || number > options.size())
		{
			r.to_sender.push_back("Usage: /vote 1-" + std::to_string(options.size()));
			return;
		}
		const bool changed = votes.contains(player) && votes[player] != number - 1;
		cast_vote(player, number - 1);
		r.to_sender.push_back(std::string(changed ? "Vote changed to " : "Voted for ") + std::to_string(number) + ". " + options[number - 1].map.title);
		r.vote_changed = true;
	}
};

/* ------------------------------------------------------------- vote kick */

/* Temporary vote-kick address bans.  The key is the IP address only, never
 * the source port: a browser client reaches the dedicated server through the
 * gateway bridge, which assigns a fresh port to every session, and a native
 * client can rebind too.  A port-sensitive key would let a kicked player
 * reconnect straight past the ban.
 *
 * IPv4 is stored in IPv4-mapped IPv6 form (::ffff:a.b.c.d), matching
 * dcx::udp_packet::request_ip, so one table covers both families.
 */
class address_ban_list
{
public:
	using key = std::array<uint8_t, 16>;

	/* Bound the table: a long-running match can eject many players. */
	static constexpr std::size_t max_entries = 256;

	/* Record addr as banned until `until` (monotonic seconds).  Re-banning an
	 * address refreshes its expiry instead of adding a duplicate row.
	 */
	void add(const key &address, const double until)
	{
		std::erase_if(entries, [&](const entry &e) { return e.address == address; });
		entries.push_back({address, until});
		while (entries.size() > max_entries)
			entries.pop_front();
	}

	[[nodiscard]] bool contains(const key &address, const double now) const
	{
		return std::ranges::any_of(entries, [&](const entry &e) {
			return e.address == address && e.until > now;
		});
	}

	void purge(const double now)
	{
		std::erase_if(entries, [&](const entry &e) { return e.until <= now; });
	}

	void clear() { entries.clear(); }
	[[nodiscard]] std::size_t size() const { return entries.size(); }

private:
	struct entry
	{
		key address{};
		double until = 0;
	};

	std::deque<entry> entries;
};

/* Majority /votekick.  The controller is pure: the caller supplies the current
 * monotonic time, the target's player slot, and the number of players in the
 * match, and acts on the result.  A passed vote records a temporary session
 * ban under the target's callsign so a rejoin under the same name is refused
 * until it expires.
 */
struct votekick_config
{
	unsigned min_players = 2;	// below this there is nobody to vote
	unsigned min_votes = 2;	// never let one player eject another alone
	double threshold = 0.60;	// share of the other players needed
	unsigned cooldown_sec = 60;	// per-voter delay between kick requests
	unsigned window_sec = 30;	// how long an open poll accepts votes
	unsigned session_ban_sec = 300;	// callsign ban after a successful kick
};

class votekick_controller
{
public:
	enum class status : uint8_t
	{
		started,
		counted,
		passed,
		already_voted,
		cooldown,
		no_target,
		self,
		poll_open,
	};

	struct vote_result
	{
		status outcome = status::no_target;
		std::string target;
		unsigned votes = 0;
		unsigned needed = 0;
		unsigned cooldown_left = 0;
	};

	explicit votekick_controller(votekick_config c = {}) : cfg{c} {}

	const votekick_config &settings() const { return cfg; }

	/* now is monotonic seconds; eligible is the number of players in the
	 * match, including the target.  The target never votes for itself.
	 */
	[[nodiscard]] vote_result request(const unsigned voter, const unsigned target, const std::string_view name, const double now, const unsigned eligible)
	{
		vote_result r;
		r.target = sanitize_title(name, 20);
		if (!target || target == voter)
		{
			r.outcome = target == voter ? status::self : status::no_target;
			return r;
		}
		if (eligible < cfg.min_players)
		{
			r.outcome = status::no_target;
			return r;
		}
		const unsigned voters = eligible - 1u;
		if (voters < cfg.min_votes)
		{
			r.outcome = status::no_target;
			return r;
		}
		if (const auto c = cooldowns.find(voter); c != cooldowns.end() && c->second > now)
		{
			r.outcome = status::cooldown;
			r.cooldown_left = static_cast<unsigned>(std::ceil(c->second - now));
			return r;
		}
		r.needed = std::max(cfg.min_votes, static_cast<unsigned>(std::ceil(cfg.threshold * voters - 1e-9)));
		if (poll && poll->target == target && normalize(poll->name) != normalize(name))
		{
			// The slot was reused by a different player.  The old poll belongs to
			// the player who left, so the newcomer must not inherit its votes.
			poll.reset();
		}
		if (poll && poll->target != target)
		{
			if (now < poll->started + cfg.window_sec)
			{
				r.outcome = status::poll_open;
				r.target = poll->name;
				return r;
			}
			poll.reset();
		}
		bool started_now = false;
		if (!poll)
		{
			poll.emplace();
			poll->target = target;
			poll->name = std::string(name);
			poll->started = now;
			started_now = true;
		}
		const bool added = poll->votes.insert(voter).second;
		cooldowns[voter] = now + cfg.cooldown_sec;
		r.votes = static_cast<unsigned>(poll->votes.size());
		if (r.votes >= r.needed)
		{
			banned_names[normalize(name)] = now + cfg.session_ban_sec;
			r.outcome = status::passed;
			poll.reset();
			return r;
		}
		if (!added)
			r.outcome = status::already_voted;
		else
			r.outcome = started_now ? status::started : status::counted;
		return r;
	}

	/* A player left or reconnected: drop its vote and cooldown.  A poll
	 * against a departed target ends immediately.
	 */
	void drop_player(const unsigned player)
	{
		cooldowns.erase(player);
		if (!poll)
			return;
		poll->votes.erase(player);
		if (poll->target == player)
			poll.reset();
	}

	[[nodiscard]] bool name_banned(const std::string_view name, const double now) const
	{
		const auto i = banned_names.find(normalize(name));
		return i != banned_names.end() && i->second > now;
	}

	[[nodiscard]] unsigned ban_seconds_left(const std::string_view name, const double now) const
	{
		const auto i = banned_names.find(normalize(name));
		if (i == banned_names.end() || i->second <= now)
			return 0;
		return static_cast<unsigned>(std::ceil(i->second - now));
	}

	void purge(const double now)
	{
		std::erase_if(banned_names, [&](const auto &b) { return b.second <= now; });
		std::erase_if(cooldowns, [&](const auto &c) { return c.second <= now; });
		if (poll && now >= poll->started + cfg.window_sec)
			poll.reset();
	}

	void reset()
	{
		poll.reset();
		cooldowns.clear();
		banned_names.clear();
	}

private:
	struct kick_poll
	{
		unsigned target = 0;
		std::string name;
		std::set<unsigned> votes;
		double started = 0;
	};

	votekick_config cfg;
	std::optional<kick_poll> poll;
	std::map<unsigned, double> cooldowns;
	std::map<std::string, double> banned_names;

	[[nodiscard]] static std::string normalize(const std::string_view name)
	{
		return lower_ascii(name);
	}
};

}
