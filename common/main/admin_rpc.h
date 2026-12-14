/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

/*
 * Administration core for the dedicated server.
 *
 * Everything here is independent of game state, sockets, and the JSON
 * library used by the server config so that it can be unit tested:
 *
 *   json::value / json::parse / json::dump   small strict JSON codec
 *   ip_range, banlist                        persistent IP/CIDR bans with expiry
 *   credential, login_guard                  constant-time password check and
 *                                            per-client brute-force backoff
 *   parse_admin_chat / is_admin_chat         /admin chat command parsing
 *   rpc_dispatcher                           newline-delimited JSON-RPC 2.0
 *   chat_admin                               executes /admin chat commands
 *
 * The game supplies the match_control and player_control interfaces.  The
 * socket server and the hooks into packet handling live in
 * similar/main/admin_rpc.cpp.
 */

#pragma once

#include "sha256.h"

#include <algorithm>
#include <array>
#include <cctype>
#include <charconv>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <initializer_list>
#include <iterator>
#include <map>
#include <optional>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

namespace dcx::admin {

/* ------------------------------------------------------------------ JSON */

namespace json {

class value
{
public:
	using array_type = std::vector<value>;
	using member = std::pair<std::string, value>;
	using object_type = std::vector<member>;
	enum class kind : uint8_t { null, boolean, integer, real, string, array, object };

	value() = default;
	value(std::nullptr_t) {}
	value(const bool v) : data(v) {}
	value(const int v) : data(static_cast<int64_t>(v)) {}
	value(const unsigned v) : data(static_cast<int64_t>(v)) {}
	value(const long v) : data(static_cast<int64_t>(v)) {}
	value(const unsigned long v) : data(static_cast<int64_t>(v)) {}
	value(const long long v) : data(static_cast<int64_t>(v)) {}
	value(const unsigned long long v) : data(static_cast<int64_t>(v)) {}
	value(const double v) : data(v) {}
	value(std::string v) : data(std::move(v)) {}
	value(const char *v) : data(std::string(v)) {}
	value(std::string_view v) : data(std::string(v)) {}

	static value make_array() { value v; v.data = array_type{}; return v; }
	static value make_object() { value v; v.data = object_type{}; return v; }

	kind type() const { return static_cast<kind>(data.index()); }
	bool is_null() const { return type() == kind::null; }
	bool is_bool() const { return type() == kind::boolean; }
	bool is_integer() const { return type() == kind::integer; }
	bool is_number() const { return is_integer() || type() == kind::real; }
	bool is_string() const { return type() == kind::string; }
	bool is_array() const { return type() == kind::array; }
	bool is_object() const { return type() == kind::object; }

	bool as_bool() const { return std::get<bool>(data); }
	int64_t as_integer() const { return std::get<int64_t>(data); }
	double as_number() const { return is_integer() ? static_cast<double>(as_integer()) : std::get<double>(data); }
	const std::string &as_string() const { return std::get<std::string>(data); }
	const array_type &as_array() const { return std::get<array_type>(data); }
	array_type &as_array() { return std::get<array_type>(data); }
	const object_type &as_object() const { return std::get<object_type>(data); }

	void push_back(value v) { std::get<array_type>(data).push_back(std::move(v)); }
	/* Set (or replace) an object member. */
	value &set(std::string key, value v)
	{
		auto &o = std::get<object_type>(data);
		for (auto &m : o)
			if (m.first == key)
			{
				m.second = std::move(v);
				return *this;
			}
		o.emplace_back(std::move(key), std::move(v));
		return *this;
	}
	const value *find(const std::string_view key) const
	{
		if (!is_object())
			return nullptr;
		for (const auto &m : std::get<object_type>(data))
			if (m.first == key)
				return &m.second;
		return nullptr;
	}

private:
	std::variant<std::nullptr_t, bool, int64_t, double, std::string, array_type, object_type> data;
};

constexpr unsigned max_depth = 24;

class parser
{
public:
	explicit parser(const std::string_view t) : text(t) {}
	std::optional<value> run()
	{
		auto v = parse_value(0);
		skip();
		if (!v || pos != text.size())
			return std::nullopt;
		return v;
	}

private:
	std::string_view text;
	std::size_t pos = 0;

	void skip()
	{
		while (pos < text.size() && (text[pos] == ' ' || text[pos] == '\t' || text[pos] == '\n' || text[pos] == '\r'))
			++pos;
	}
	bool literal(const std::string_view word)
	{
		if (text.substr(pos, word.size()) != word)
			return false;
		pos += word.size();
		return true;
	}
	static void utf8(std::string &out, const uint32_t cp)
	{
		if (cp < 0x80)
			out.push_back(static_cast<char>(cp));
		else if (cp < 0x800)
		{
			out.push_back(static_cast<char>(0xc0 | (cp >> 6)));
			out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
		}
		else if (cp < 0x10000)
		{
			out.push_back(static_cast<char>(0xe0 | (cp >> 12)));
			out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
			out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
		}
		else
		{
			out.push_back(static_cast<char>(0xf0 | (cp >> 18)));
			out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3f)));
			out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3f)));
			out.push_back(static_cast<char>(0x80 | (cp & 0x3f)));
		}
	}
	std::optional<uint32_t> hex4()
	{
		if (pos + 4 > text.size())
			return std::nullopt;
		uint32_t v = 0;
		for (unsigned i = 0; i != 4; ++i)
		{
			const char c = text[pos++];
			v <<= 4;
			if (c >= '0' && c <= '9')
				v |= static_cast<uint32_t>(c - '0');
			else if (c >= 'a' && c <= 'f')
				v |= static_cast<uint32_t>(c - 'a' + 10);
			else if (c >= 'A' && c <= 'F')
				v |= static_cast<uint32_t>(c - 'A' + 10);
			else
				return std::nullopt;
		}
		return v;
	}
	std::optional<std::string> parse_string()
	{
		if (pos >= text.size() || text[pos] != '"')
			return std::nullopt;
		++pos;
		std::string out;
		while (pos < text.size())
		{
			const auto c = static_cast<unsigned char>(text[pos++]);
			if (c == '"')
				return out;
			if (c < 0x20)
				return std::nullopt;
			if (c != '\\')
			{
				out.push_back(static_cast<char>(c));
				continue;
			}
			if (pos >= text.size())
				return std::nullopt;
			switch (const char e = text[pos++])
			{
				case '"': out.push_back('"'); break;
				case '\\': out.push_back('\\'); break;
				case '/': out.push_back('/'); break;
				case 'b': out.push_back('\b'); break;
				case 'f': out.push_back('\f'); break;
				case 'n': out.push_back('\n'); break;
				case 'r': out.push_back('\r'); break;
				case 't': out.push_back('\t'); break;
				case 'u':
				{
					auto cp = hex4();
					if (!cp)
						return std::nullopt;
					if (*cp >= 0xd800 && *cp < 0xdc00)
					{
						if (text.substr(pos, 2) != "\\u")
							return std::nullopt;
						pos += 2;
						const auto low = hex4();
						if (!low || *low < 0xdc00 || *low > 0xdfff)
							return std::nullopt;
						cp = 0x10000 + ((*cp - 0xd800) << 10) + (*low - 0xdc00);
					}
					else if (*cp >= 0xdc00 && *cp <= 0xdfff)
						return std::nullopt;
					utf8(out, *cp);
					break;
				}
				default:
					(void)e;
					return std::nullopt;
			}
		}
		return std::nullopt;
	}
	std::optional<value> parse_number()
	{
		const auto start = pos;
		bool real = false;
		if (pos < text.size() && text[pos] == '-')
			++pos;
		const auto digits_begin = pos;
		while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9')
			++pos;
		if (pos == digits_begin || (text[digits_begin] == '0' && pos - digits_begin > 1))
			return std::nullopt;
		if (pos < text.size() && text[pos] == '.')
		{
			real = true;
			++pos;
			const auto f = pos;
			while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9')
				++pos;
			if (pos == f)
				return std::nullopt;
		}
		if (pos < text.size() && (text[pos] == 'e' || text[pos] == 'E'))
		{
			real = true;
			++pos;
			if (pos < text.size() && (text[pos] == '+' || text[pos] == '-'))
				++pos;
			const auto f = pos;
			while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9')
				++pos;
			if (pos == f)
				return std::nullopt;
		}
		const auto token = text.substr(start, pos - start);
		if (!real)
		{
			int64_t v;
			const auto r = std::from_chars(token.data(), token.data() + token.size(), v);
			if (r.ec == std::errc{} && r.ptr == token.data() + token.size())
				return value(v);
		}
		const std::string copy(token);
		char *end = nullptr;
		const double d = std::strtod(copy.c_str(), &end);
		if (!end || *end || !std::isfinite(d))
			return std::nullopt;
		return value(d);
	}
	std::optional<value> parse_value(const unsigned depth)
	{
		if (depth > max_depth)
			return std::nullopt;
		skip();
		if (pos >= text.size())
			return std::nullopt;
		const char c = text[pos];
		if (c == '{')
		{
			++pos;
			auto obj = value::make_object();
			skip();
			if (pos < text.size() && text[pos] == '}')
			{
				++pos;
				return obj;
			}
			for (;;)
			{
				skip();
				auto key = parse_string();
				skip();
				if (!key || pos >= text.size() || text[pos++] != ':')
					return std::nullopt;
				if (obj.find(*key))
					return std::nullopt;	// duplicate keys are ambiguous
				auto v = parse_value(depth + 1);
				if (!v)
					return std::nullopt;
				obj.set(std::move(*key), std::move(*v));
				skip();
				if (pos >= text.size())
					return std::nullopt;
				if (text[pos] == ',')
				{
					++pos;
					continue;
				}
				if (text[pos++] == '}')
					return obj;
				return std::nullopt;
			}
		}
		if (c == '[')
		{
			++pos;
			auto arr = value::make_array();
			skip();
			if (pos < text.size() && text[pos] == ']')
			{
				++pos;
				return arr;
			}
			for (;;)
			{
				auto v = parse_value(depth + 1);
				if (!v)
					return std::nullopt;
				arr.push_back(std::move(*v));
				skip();
				if (pos >= text.size())
					return std::nullopt;
				if (text[pos] == ',')
				{
					++pos;
					continue;
				}
				if (text[pos++] == ']')
					return arr;
				return std::nullopt;
			}
		}
		if (c == '"')
		{
			auto s = parse_string();
			if (!s)
				return std::nullopt;
			return value(std::move(*s));
		}
		if (c == 't')
			return literal("true") ? std::optional<value>(value(true)) : std::nullopt;
		if (c == 'f')
			return literal("false") ? std::optional<value>(value(false)) : std::nullopt;
		if (c == 'n')
			return literal("null") ? std::optional<value>(value()) : std::nullopt;
		return parse_number();
	}
};

[[nodiscard]] inline std::optional<value> parse(const std::string_view text)
{
	return parser(text).run();
}

inline void dump_string(std::string &out, const std::string_view s)
{
	out.push_back('"');
	for (const char ch : s)
	{
		const auto c = static_cast<unsigned char>(ch);
		switch (c)
		{
			case '"': out += "\\\""; break;
			case '\\': out += "\\\\"; break;
			case '\n': out += "\\n"; break;
			case '\r': out += "\\r"; break;
			case '\t': out += "\\t"; break;
			default:
				if (c < 0x20 || c == 0x7f)
				{
					char buf[8];
					std::snprintf(buf, sizeof(buf), "\\u%04x", c);
					out += buf;
				}
				else
					out.push_back(ch);
		}
	}
	out.push_back('"');
}

inline void dump_to(std::string &out, const value &v)
{
	switch (v.type())
	{
		case value::kind::null: out += "null"; break;
		case value::kind::boolean: out += v.as_bool() ? "true" : "false"; break;
		case value::kind::integer: out += std::to_string(v.as_integer()); break;
		case value::kind::real:
		{
			char buf[40];
			std::snprintf(buf, sizeof(buf), "%.9g", v.as_number());
			out += buf;
			break;
		}
		case value::kind::string: dump_string(out, v.as_string()); break;
		case value::kind::array:
		{
			out.push_back('[');
			bool first = true;
			for (const auto &e : v.as_array())
			{
				if (!first)
					out.push_back(',');
				first = false;
				dump_to(out, e);
			}
			out.push_back(']');
			break;
		}
		case value::kind::object:
		{
			out.push_back('{');
			bool first = true;
			for (const auto &m : v.as_object())
			{
				if (!first)
					out.push_back(',');
				first = false;
				dump_string(out, m.first);
				out.push_back(':');
				dump_to(out, m.second);
			}
			out.push_back('}');
			break;
		}
	}
}

[[nodiscard]] inline std::string dump(const value &v)
{
	std::string out;
	dump_to(out, v);
	return out;
}

}

/* Replace anything outside printable ASCII, and clamp the length. */
[[nodiscard]] inline std::string sanitize_text(const std::string_view s, const std::size_t limit = 200)
{
	std::string out;
	for (const char c : s)
	{
		if (out.size() == limit)
			break;
		out.push_back(c >= 0x20 && c <= 0x7e ? c : '?');
	}
	return out;
}

[[nodiscard]] inline bool valid_text(const std::string_view s, const std::size_t limit)
{
	return !s.empty() && s.size() <= limit && std::ranges::all_of(s, [](const char c) { return c >= 0x20 && c <= 0x7e; });
}

[[nodiscard]] inline bool valid_slug(const std::string_view slug)
{
	if (slug.empty() || slug.size() > 32 || slug.front() == '.')
		return false;
	return std::ranges::all_of(slug, [](const char c) {
		return std::isalnum(static_cast<unsigned char>(c)) || c == '.' || c == '_' || c == '-';
	});
}

/* ------------------------------------------------------------ IP / CIDR */

struct ip_addr
{
	std::array<uint8_t, 16> bytes{};	// IPv4 is stored as ::ffff:a.b.c.d
	bool operator==(const ip_addr &) const = default;
};

namespace detail {

inline std::optional<ip_addr> parse_v4(const std::string_view text)
{
	ip_addr out;
	out.bytes[10] = out.bytes[11] = 0xff;
	std::size_t pos = 0;
	for (unsigned part = 0; part != 4; ++part)
	{
		if (part)
		{
			if (pos >= text.size() || text[pos] != '.')
				return std::nullopt;
			++pos;
		}
		const auto begin = pos;
		unsigned v = 0;
		while (pos < text.size() && text[pos] >= '0' && text[pos] <= '9' && pos - begin < 3)
			v = v * 10 + static_cast<unsigned>(text[pos++] - '0');
		if (pos == begin || v > 255 || (pos - begin > 1 && text[begin] == '0'))
			return std::nullopt;
		out.bytes[12 + part] = static_cast<uint8_t>(v);
	}
	return pos == text.size() ? std::optional<ip_addr>(out) : std::nullopt;
}

inline std::optional<ip_addr> parse_v6(std::string_view text)
{
	if (text.size() < 2 || text.size() > 45)
		return std::nullopt;
	std::vector<uint16_t> head, tail;
	bool gap = false;
	std::vector<uint16_t> *dst = &head;
	std::size_t pos = 0;
	if (text.starts_with("::"))
	{
		gap = true;
		dst = &tail;
		pos = 2;
	}
	else if (text.front() == ':')
		return std::nullopt;
	while (pos < text.size())
	{
		const auto end = text.find(':', pos);
		const auto token = text.substr(pos, end == text.npos ? text.npos : end - pos);
		if (token.find('.') != token.npos)
		{
			// Embedded IPv4 in the last 32 bits.
			if (end != text.npos)
				return std::nullopt;
			const auto v4 = parse_v4(token);
			if (!v4)
				return std::nullopt;
			dst->push_back(static_cast<uint16_t>(v4->bytes[12] << 8 | v4->bytes[13]));
			dst->push_back(static_cast<uint16_t>(v4->bytes[14] << 8 | v4->bytes[15]));
			pos = text.size();
			break;
		}
		if (token.empty() || token.size() > 4)
			return std::nullopt;
		unsigned v = 0;
		for (const char c : token)
		{
			v <<= 4;
			if (c >= '0' && c <= '9')
				v |= static_cast<unsigned>(c - '0');
			else if (c >= 'a' && c <= 'f')
				v |= static_cast<unsigned>(c - 'a' + 10);
			else if (c >= 'A' && c <= 'F')
				v |= static_cast<unsigned>(c - 'A' + 10);
			else
				return std::nullopt;
		}
		dst->push_back(static_cast<uint16_t>(v));
		if (end == text.npos)
		{
			pos = text.size();
			break;
		}
		pos = end + 1;
		if (pos < text.size() && text[pos] == ':')
		{
			if (gap)
				return std::nullopt;
			gap = true;
			dst = &tail;
			++pos;
			if (pos == text.size())
				break;
		}
		else if (pos == text.size())
			return std::nullopt;	// trailing single colon
	}
	constexpr std::size_t group_count = 8;
	const auto total = head.size() + tail.size();
	if (gap ? total >= group_count : total != group_count)
		return std::nullopt;
	const auto tail_start = group_count - tail.size();
	ip_addr out;
	for (std::size_t i = 0; i != group_count; ++i)
	{
		uint16_t group = 0;
		if (i < head.size())
			group = head[i];
		else if (i >= tail_start)
			group = tail[i - tail_start];
		out.bytes[i * 2] = static_cast<uint8_t>(group >> 8);
		out.bytes[i * 2 + 1] = static_cast<uint8_t>(group);
	}
	return out;
}

}

[[nodiscard]] inline bool is_v4_mapped(const ip_addr &a)
{
	for (unsigned i = 0; i != 10; ++i)
		if (a.bytes[i])
			return false;
	return a.bytes[10] == 0xff && a.bytes[11] == 0xff;
}

[[nodiscard]] inline std::optional<ip_addr> parse_ip(const std::string_view text)
{
	if (text.find(':') != text.npos)
	{
		auto a = detail::parse_v6(text);
		return a;
	}
	return detail::parse_v4(text);
}

[[nodiscard]] inline std::string format_ip(const ip_addr &a)
{
	if (is_v4_mapped(a))
		return std::to_string(a.bytes[12]) + '.' + std::to_string(a.bytes[13]) + '.' + std::to_string(a.bytes[14]) + '.' + std::to_string(a.bytes[15]);
	std::array<unsigned, 8> g;
	for (unsigned i = 0; i != 8; ++i)
		g[i] = static_cast<unsigned>(a.bytes[i * 2] << 8 | a.bytes[i * 2 + 1]);
	// Compress the longest run (>= 2) of zero groups.
	unsigned best_start = 8, best_len = 0;
	for (unsigned i = 0; i < 8;)
	{
		if (g[i])
		{
			++i;
			continue;
		}
		unsigned j = i;
		while (j < 8 && !g[j])
			++j;
		if (j - i > best_len)
		{
			best_len = j - i;
			best_start = i;
		}
		i = j;
	}
	if (best_len < 2)
		best_start = 8;
	std::string out;
	char buf[8];
	for (unsigned i = 0; i < 8; ++i)
	{
		if (i == best_start)
		{
			out += "::";
			i += best_len - 1;
			continue;
		}
		if (!out.empty() && out.back() != ':')
			out.push_back(':');
		std::snprintf(buf, sizeof(buf), "%x", g[i]);
		out += buf;
	}
	return out;
}

/* A single address or CIDR range.  `prefix` counts bits of the 128-bit form,
 * so an IPv4 /24 has prefix 120 and a single IPv4 address has prefix 128.
 */
struct ip_range
{
	ip_addr base;
	unsigned prefix = 128;
	bool operator==(const ip_range &) const = default;

	[[nodiscard]] bool contains(const ip_addr &a) const
	{
		const unsigned full = prefix / 8;
		for (unsigned i = 0; i != full; ++i)
			if (a.bytes[i] != base.bytes[i])
				return false;
		if (const unsigned rem = prefix % 8)
		{
			const auto mask = static_cast<uint8_t>(0xff << (8 - rem));
			if ((a.bytes[full] & mask) != (base.bytes[full] & mask))
				return false;
		}
		return true;
	}
	[[nodiscard]] std::string text() const
	{
		const bool v4 = is_v4_mapped(base) && prefix >= 96;
		const unsigned shown = v4 ? prefix - 96 : prefix;
		const unsigned whole = v4 ? 32 : 128;
		auto s = format_ip(base);
		if (shown != whole)
			s += '/' + std::to_string(shown);
		return s;
	}
};

/* Accepts "a.b.c.d", "a.b.c.d/n", IPv6 forms, and "addr/n".  A prefix of 0 is
 * rejected, because it would ban every client.
 */
[[nodiscard]] inline std::optional<ip_range> parse_range(const std::string_view text)
{
	const auto slash = text.find('/');
	const auto addr = parse_ip(text.substr(0, slash));
	if (!addr)
		return std::nullopt;
	ip_range r;
	r.base = *addr;
	const bool v4 = is_v4_mapped(*addr) && text.substr(0, slash).find(':') == text.npos;
	r.prefix = 128;
	if (slash != text.npos)
	{
		const auto digits = text.substr(slash + 1);
		unsigned n = 0;
		const auto res = std::from_chars(digits.data(), digits.data() + digits.size(), n);
		if (digits.empty() || digits.size() > 3 || res.ec != std::errc{} || res.ptr != digits.data() + digits.size() ||
			n == 0 || n > (v4 ? 32u : 128u) || (digits.size() > 1 && digits.front() == '0'))
			return std::nullopt;
		r.prefix = v4 ? n + 96 : n;
	}
	// Normalize so that equal ranges compare equal.
	for (unsigned i = 0; i != 16; ++i)
	{
		const unsigned bit = i * 8;
		if (bit >= r.prefix)
			r.base.bytes[i] = 0;
		else if (r.prefix - bit < 8)
			r.base.bytes[i] &= static_cast<uint8_t>(0xff << (8 - (r.prefix - bit)));
	}
	return r;
}

/* --------------------------------------------------------------- banlist */

struct ban_entry
{
	ip_range range;
	int64_t created = 0;
	int64_t expires = 0;	// unix seconds; 0 means permanent
	std::string reason;
	[[nodiscard]] bool active(const int64_t now) const { return !expires || expires > now; }
};

constexpr int64_t max_ban_duration = 10ll * 365 * 24 * 3600;

class banlist
{
public:
	/* duration 0 is permanent.  Replaces an existing ban of the same range. */
	void add(const ip_range &range, const int64_t now, const int64_t duration, const std::string_view reason)
	{
		ban_entry e{range, now, duration ? now + duration : 0, sanitize_text(reason, 120)};
		for (auto &x : entries)
			if (x.range == range)
			{
				x = std::move(e);
				return;
			}
		entries.push_back(std::move(e));
	}
	/* Remove the ban that has exactly this range.  Returns true if found. */
	bool remove(const ip_range &range)
	{
		return std::erase_if(entries, [&](const ban_entry &e) { return e.range == range; }) != 0;
	}
	[[nodiscard]] const ban_entry *find(const ip_addr &addr, const int64_t now) const
	{
		for (const auto &e : entries)
			if (e.active(now) && e.range.contains(addr))
				return &e;
		return nullptr;
	}
	/* Drop expired entries.  Returns true if anything changed. */
	bool purge(const int64_t now)
	{
		return std::erase_if(entries, [&](const ban_entry &e) { return !e.active(now); }) != 0;
	}
	[[nodiscard]] const std::vector<ban_entry> &all() const { return entries; }

	[[nodiscard]] json::value to_json(const int64_t now) const
	{
		auto list = json::value::make_array();
		for (const auto &e : entries)
		{
			if (!e.active(now))
				continue;
			auto o = json::value::make_object();
			o.set("ip", e.range.text());
			o.set("created", e.created);
			o.set("expires", e.expires);
			o.set("reason", e.reason);
			list.push_back(std::move(o));
		}
		return list;
	}
	[[nodiscard]] std::string serialize(const int64_t now) const
	{
		auto root = json::value::make_object();
		root.set("version", 1);
		root.set("bans", to_json(now));
		return json::dump(root) + "\n";
	}
	/* Replace the contents from the text of bans.json.  Invalid entries are
	 * skipped; returns false if the document itself is unusable.
	 */
	bool deserialize(const std::string_view text, const int64_t now)
	{
		const auto root = json::parse(text);
		if (!root || !root->is_object())
			return false;
		const auto *list = root->find("bans");
		if (!list || !list->is_array())
			return false;
		entries.clear();
		for (const auto &item : list->as_array())
		{
			const auto *ip = item.find("ip");
			const auto *expires = item.find("expires");
			const auto *created = item.find("created");
			const auto *reason = item.find("reason");
			if (!ip || !ip->is_string() || !expires || !expires->is_integer())
				continue;
			const auto range = parse_range(ip->as_string());
			if (!range)
				continue;
			ban_entry e{*range, created && created->is_integer() ? created->as_integer() : now, expires->as_integer(),
				reason && reason->is_string() ? sanitize_text(reason->as_string(), 120) : std::string{}};
			if (e.expires < 0 || !e.active(now))
				continue;
			entries.push_back(std::move(e));
		}
		return true;
	}
	/* A missing file is an empty banlist.  Returns false on a corrupt file. */
	bool load_file(const std::filesystem::path &path, const int64_t now)
	{
		std::ifstream f(path, std::ios::binary);
		if (!f)
			return true;
		std::ostringstream ss;
		ss << f.rdbuf();
		return deserialize(ss.str(), now);
	}
	/* Write through a temporary file so a crash never truncates the list. */
	bool save_file(const std::filesystem::path &path, const int64_t now) const
	{
		auto tmp = path;
		tmp += ".tmp";
		{
			std::ofstream f(tmp, std::ios::binary | std::ios::trunc);
			if (!f)
				return false;
			f << serialize(now);
			if (!f.flush())
				return false;
		}
		std::error_code ec;
		std::filesystem::rename(tmp, path, ec);
		if (ec)
		{
			std::filesystem::remove(tmp, ec);
			return false;
		}
		return true;
	}

private:
	std::vector<ban_entry> entries;
};

/* ----------------------------------------------------------- credentials */

[[nodiscard]] inline bool constant_time_equal(const sha256::digest &a, const sha256::digest &b)
{
	uint8_t diff = 0;
	for (std::size_t i = 0; i != a.size(); ++i)
		diff |= static_cast<uint8_t>(a[i] ^ b[i]);
	return diff == 0;
}

[[nodiscard]] inline std::string to_hex(const sha256::digest &d)
{
	std::string out;
	char buf[3];
	for (const auto b : d)
	{
		std::snprintf(buf, sizeof(buf), "%02x", b);
		out += buf;
	}
	return out;
}

/* The configured secret is either plain text or "sha256:<64 hex digits>".
 * Both sides are hashed before comparing, so the comparison takes the same
 * time whatever the candidate's length or content.
 */
class credential
{
public:
	credential() = default;
	explicit credential(const std::string_view configured)
	{
		if (configured.empty())
			return;
		enabled_ = true;
		if (configured.starts_with("sha256:") && configured.size() == 7 + 64)
		{
			sha256::digest d{};
			bool ok = true;
			for (std::size_t i = 0; i != 32 && ok; ++i)
			{
				unsigned v = 0;
				const auto r = std::from_chars(configured.data() + 7 + i * 2, configured.data() + 9 + i * 2, v, 16);
				ok = r.ec == std::errc{} && r.ptr == configured.data() + 9 + i * 2;
				d[i] = static_cast<uint8_t>(v);
			}
			if (ok)
			{
				expected = d;
				return;
			}
		}
		expected = sha256::compute(configured);
	}
	[[nodiscard]] bool enabled() const { return enabled_; }
	[[nodiscard]] bool verify(const std::string_view candidate) const
	{
		const auto got = sha256::compute(candidate);
		return enabled_ & constant_time_equal(got, expected);
	}

private:
	bool enabled_ = false;
	sha256::digest expected{};
};

/* Per-client brute-force limiter.  After the Nth consecutive failure the
 * client is locked out for min(2^N, 300) seconds; attempts during the lockout
 * are refused without examining the password.
 */
class login_guard
{
public:
	static constexpr std::size_t max_clients = 256;
	[[nodiscard]] int64_t retry_after_ms(const std::string &client, const int64_t now_ms) const
	{
		const auto i = state.find(client);
		if (i == state.end() || i->second.locked_until <= now_ms)
			return 0;
		return i->second.locked_until - now_ms;
	}
	void failure(const std::string &client, const int64_t now_ms)
	{
		if (state.size() >= max_clients && !state.contains(client))
			evict(now_ms);
		auto &s = state[client];
		s.failures = std::min(s.failures + 1, 30u);
		s.locked_until = now_ms + 1000ll * std::min<int64_t>(int64_t{1} << std::min(s.failures, 9u), 300);
		s.last = now_ms;
	}
	void success(const std::string &client) { state.erase(client); }
	[[nodiscard]] unsigned failures(const std::string &client) const
	{
		const auto i = state.find(client);
		return i == state.end() ? 0 : i->second.failures;
	}

private:
	struct entry
	{
		unsigned failures = 0;
		int64_t locked_until = 0;
		int64_t last = 0;
	};
	std::map<std::string, entry> state;
	void evict(const int64_t now_ms)
	{
		// Forget clients whose lockout ended; failing that, the stalest.
		if (std::erase_if(state, [&](const auto &p) { return p.second.locked_until <= now_ms; }) || state.empty())
			return;
		state.erase(std::ranges::min_element(state, {}, [](const auto &p) { return p.second.last; }));
	}
};

/* ------------------------------------------------------ /admin chat parse */

enum class admin_cmd : uint8_t
{
	login,
	help,
	map,
	nextmap,
	kick,
	ban,
	move,
	mute,
	say,
	restart,
	endlevel,
	unknown,
};

struct parsed_admin
{
	admin_cmd cmd = admin_cmd::unknown;
	std::vector<std::string> args;	// whitespace separated tokens after the subcommand
	std::string rest;	// everything after the subcommand (verbatim, trimmed)
};

namespace detail {

inline std::string_view trim(std::string_view s)
{
	while (!s.empty() && std::isspace(static_cast<unsigned char>(s.front())))
		s.remove_prefix(1);
	while (!s.empty() && std::isspace(static_cast<unsigned char>(s.back())))
		s.remove_suffix(1);
	return s;
}

inline std::string lower(const std::string_view s)
{
	std::string out(s);
	for (auto &c : out)
		c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
	return out;
}

/* If `text` is a /admin line, return the text from the slash.  A chat line
 * may be addressed ("name: /admin ..."): the server must still consume it,
 * or the password would reach the addressee.
 */
inline std::optional<std::string_view> admin_body(std::string_view text)
{
	const auto is_admin = [](std::string_view t) -> std::optional<std::string_view> {
		t = trim(t);
		if (t.size() < 6 || t.front() != '/' || lower(t.substr(0, 6)) != "/admin")
			return std::nullopt;
		if (t.size() > 6 && !std::isspace(static_cast<unsigned char>(t[6])))
			return std::nullopt;
		return t;
	};
	if (const auto direct = is_admin(text))
		return direct;
	// Mirror multi_chat_addressee(): a ": " within the first CALLSIGN_LEN + 1 characters.
	const auto colon = text.find(": ");
	if (colon != text.npos && colon >= 1 && colon <= 8)
		return is_admin(text.substr(colon + 2));
	return std::nullopt;
}

}

/* True for lines the server must consume instead of relaying. */
[[nodiscard]] inline bool is_admin_chat(const std::string_view text)
{
	return detail::admin_body(text).has_value();
}

/* nullopt when `text` is not a /admin line. */
[[nodiscard]] inline std::optional<parsed_admin> parse_admin_chat(const std::string_view text)
{
	const auto body = detail::admin_body(text);
	if (!body)
		return std::nullopt;
	parsed_admin p;
	auto rest = detail::trim(body->substr(6));
	const auto space = rest.find_first_of(" \t");
	const auto name = detail::lower(rest.substr(0, space));
	rest = space == rest.npos ? std::string_view{} : detail::trim(rest.substr(space));
	static constexpr std::pair<std::string_view, admin_cmd> table[] = {
		{"login", admin_cmd::login}, {"help", admin_cmd::help}, {"map", admin_cmd::map},
		{"nextmap", admin_cmd::nextmap}, {"kick", admin_cmd::kick}, {"ban", admin_cmd::ban},
		{"move", admin_cmd::move}, {"mute", admin_cmd::mute}, {"say", admin_cmd::say},
		{"restart", admin_cmd::restart}, {"endlevel", admin_cmd::endlevel},
	};
	for (const auto &[n, c] : table)
		if (n == name)
			p.cmd = c;
	p.rest = std::string(rest);
	std::size_t pos = 0;
	while (pos < rest.size())
	{
		while (pos < rest.size() && std::isspace(static_cast<unsigned char>(rest[pos])))
			++pos;
		const auto end = rest.find_first_of(" \t", pos);
		if (pos < rest.size())
			p.args.emplace_back(rest.substr(pos, end == rest.npos ? rest.npos : end - pos));
		pos = end == rest.npos ? rest.size() : end;
	}
	return p;
}

/* The line with any credential removed, safe to log or display. */
[[nodiscard]] inline std::string redact_admin_chat(const std::string_view text)
{
	const auto p = parse_admin_chat(text);
	if (!p)
		return std::string(text);
	if (p->cmd == admin_cmd::login)
		return "/admin login ********";
	return sanitize_text(detail::trim(detail::admin_body(text).value()), 60);
}

/* ---------------------------------------------------------- game interface */

struct result
{
	bool ok = true;
	std::string error;
	json::value data;
	static result success(json::value d = {}) { return {true, {}, std::move(d)}; }
	static result fail(std::string e) { return {false, std::move(e), {}}; }
};

enum class team_choice : uint8_t { blue, red };

struct rotation_spec
{
	std::string slug;
	std::optional<int> level;	// default: the first level of the mission
};

/* Players and moderation; implemented against live game state. */
class player_control
{
public:
	virtual ~player_control() = default;
	virtual json::value players() = 0;
	/* Resolve a slot number or callsign.  Error text on failure. */
	virtual result resolve_player(std::string_view slot_or_name) = 0;	// data: slot
	virtual std::string player_name(unsigned slot) = 0;
	/* The IP text of a connected player, or empty. */
	virtual std::string player_ip(unsigned slot) = 0;
	virtual result kick(unsigned slot, std::string_view reason) = 0;
	virtual result move_team(unsigned slot, team_choice) = 0;
	virtual result mute(unsigned slot, bool muted) = 0;
	virtual result say(std::string_view text) = 0;
	/* Show a lobby line in the match's HUD chat, badged with its callsign. */
	virtual result lobby_say(std::string_view callsign, std::string_view text) = 0;
	virtual void notify(unsigned slot, std::string_view text) = 0;
	/* Disconnect every connected player that a ban now covers. */
	virtual unsigned enforce_bans(const banlist &, int64_t now) = 0;
};

/* Match flow; implemented by the server loop. */
class match_control
{
public:
	virtual ~match_control() = default;
	virtual json::value status() = 0;
	virtual json::value maps() = 0;
	virtual json::value rotation() = 0;
	virtual json::value rules() = 0;
	virtual json::value vote_status() = 0;
	virtual result switch_map(const std::string &slug, int level, const std::optional<std::string> &mode) = 0;
	virtual result queue_next_map(const std::string &slug, int level) = 0;
	virtual result set_rotation(const std::vector<rotation_spec> &) = 0;
	virtual result restart_level() = 0;
	virtual result end_level() = 0;
	/* The patch was checked for known keys and value types by the dispatcher. */
	virtual result set_rules(const json::value &patch) = 0;
};

/* ---------------------------------------------------------------- events */

class event_log
{
public:
	static constexpr std::size_t capacity = 200;
	void push(const int64_t now, std::string type, std::string message)
	{
		if (events.size() == capacity)
			events.pop_front();
		events.push_back({++sequence, now, std::move(type), sanitize_text(message, 200)});
	}
	[[nodiscard]] json::value recent(const std::size_t limit) const
	{
		auto list = json::value::make_array();
		const auto begin = events.size() > limit ? events.size() - limit : 0;
		for (auto i = begin; i < events.size(); ++i)
		{
			auto o = json::value::make_object();
			o.set("seq", static_cast<int64_t>(events[i].seq));
			o.set("time", events[i].time);
			o.set("type", events[i].type);
			o.set("message", events[i].message);
			list.push_back(std::move(o));
		}
		return list;
	}
	[[nodiscard]] std::size_t size() const { return events.size(); }

private:
	struct item
	{
		uint64_t seq;
		int64_t time;
		std::string type;
		std::string message;
	};
	std::deque<item> events;
	uint64_t sequence = 0;
};

/* ------------------------------------------------------------- chat feed */

/* In-game chat lines the gateway streams into a waiting lobby.  The engine
 * sanitizes and rate-limits a line before it is pushed; the bounded ring keeps
 * the gateway's poll cheap and lets it resume from the last sequence it saw. */
class chat_log
{
public:
	static constexpr std::size_t capacity = 64;
	void push(std::string from, std::string text)
	{
		if (lines.size() == capacity)
			lines.pop_front();
		lines.push_back({++sequence, std::move(from), std::move(text)});
	}
	[[nodiscard]] json::value since(const int64_t after) const
	{
		auto o = json::value::make_object();
		o.set("seq", static_cast<int64_t>(sequence));
		auto list = json::value::make_array();
		for (const auto &line : lines)
			if (static_cast<int64_t>(line.seq) > after)
			{
				auto m = json::value::make_object();
				m.set("seq", static_cast<int64_t>(line.seq));
				m.set("from", line.from);
				m.set("text", line.text);
				list.push_back(std::move(m));
			}
		o.set("messages", std::move(list));
		return o;
	}
	[[nodiscard]] std::size_t size() const { return lines.size(); }
private:
	struct item
	{
		uint64_t seq;
		std::string from;
		std::string text;
	};
	std::deque<item> lines;
	uint64_t sequence = 0;
};

/* ------------------------------------------------------------ admin core */

/* Operations shared by the RPC socket and the /admin chat commands. */
class admin_core
{
public:
	admin_core(match_control &m, player_control &p, banlist &b, event_log &e, std::function<int64_t()> clock,
		std::function<void()> persist_bans) :
		match(m), players(p), bans(b), events(e), now_seconds(std::move(clock)), persist(std::move(persist_bans))
	{
	}

	match_control &match;
	player_control &players;
	banlist &bans;
	event_log &events;
	chat_log chats;

	result kick(const std::string_view target, const std::string_view reason, const std::string_view actor)
	{
		const auto slot = players.resolve_player(target);
		if (!slot.ok)
			return slot;
		const auto n = static_cast<unsigned>(slot.data.as_integer());
		const auto name = players.player_name(n);
		auto r = players.kick(n, reason);
		if (r.ok)
			log("kick", std::string(actor) + " kicked " + name + (reason.empty() ? "" : ": " + std::string(reason)));
		return r;
	}

	/* `target` is an IP, a CIDR range, a slot number, or a callsign. */
	result ban(const std::string_view target, const int64_t duration, const std::string_view reason, const std::string_view actor)
	{
		if (duration < 0 || duration > max_ban_duration)
			return result::fail("duration_sec must be 0 (permanent) to " + std::to_string(max_ban_duration));
		std::optional<ip_range> range = parse_range(target);
		std::string label(target);
		if (!range)
		{
			const auto slot = players.resolve_player(target);
			if (!slot.ok)
				return result::fail("target is not an IP, CIDR range, slot, or player name");
			const auto n = static_cast<unsigned>(slot.data.as_integer());
			label = players.player_name(n);
			const auto ip = players.player_ip(n);
			range = parse_range(ip);
			if (!range)
				return result::fail("player has no usable address");
		}
		const auto now = now_seconds();
		bans.add(*range, now, duration, reason);
		persist();
		const auto kicked = players.enforce_bans(bans, now);
		log("ban", std::string(actor) + " banned " + range->text() + " (" + label + ")" +
			(duration ? " for " + std::to_string(duration) + "s" : " permanently") +
			(reason.empty() ? "" : ": " + std::string(reason)));
		auto data = json::value::make_object();
		data.set("ip", range->text());
		data.set("kicked", kicked);
		data.set("expires", duration ? now + duration : 0);
		return result::success(std::move(data));
	}

	result unban(const std::string_view target, const std::string_view actor)
	{
		const auto range = parse_range(target);
		if (!range)
			return result::fail("ip must be an IP address or CIDR range");
		if (!bans.remove(*range))
			return result::fail("no ban matches " + range->text());
		persist();
		log("unban", std::string(actor) + " unbanned " + range->text());
		return result::success();
	}

	void log(std::string type, std::string message) { events.push(now_seconds(), std::move(type), std::move(message)); }
	[[nodiscard]] int64_t now() const { return now_seconds(); }

private:
	std::function<int64_t()> now_seconds;
	std::function<void()> persist;
};

/* -------------------------------------------------------------- JSON-RPC */

namespace rpc_error {
constexpr int parse = -32700;
constexpr int invalid_request = -32600;
constexpr int method_not_found = -32601;
constexpr int invalid_params = -32602;
constexpr int server = -32000;
}

constexpr std::size_t max_rpc_line = 16384;

class rpc_dispatcher
{
public:
	explicit rpc_dispatcher(admin_core &c) : core(c) {}

	/* Handle one request line.  The result is the response line without the
	 * trailing newline, or empty for a notification.
	 */
	[[nodiscard]] std::string handle_line(const std::string_view line)
	{
		if (line.size() > max_rpc_line)
			return error_response(json::value(), rpc_error::invalid_request, "request too large");
		const auto parsed = json::parse(line);
		if (!parsed)
			return error_response(json::value(), rpc_error::parse, "parse error");
		if (!parsed->is_object())
			return error_response(json::value(), rpc_error::invalid_request, "request must be an object");
		const auto *id_field = parsed->find("id");
		json::value id;
		if (id_field)
		{
			if (!id_field->is_null() && !id_field->is_string() && !id_field->is_integer())
				return error_response(json::value(), rpc_error::invalid_request, "id must be a string, integer, or null");
			id = *id_field;
		}
		const auto *version = parsed->find("jsonrpc");
		const auto *method = parsed->find("method");
		const auto *params = parsed->find("params");
		const bool valid = (!version || (version->is_string() && version->as_string() == "2.0")) &&
			method && method->is_string() && (!params || params->is_object());
		std::string reply;
		if (!valid)
			reply = error_response(id, rpc_error::invalid_request, "invalid request");
		else
		{
			static const json::value no_params = json::value::make_object();
			const auto out = call(method->as_string(), params ? *params : no_params);
			if (out.ok)
				reply = result_response(id, out.data);
			else
				reply = error_response(id, out.code, out.error);
		}
		return id_field ? reply : std::string{};
	}

	/* Execute a method; also usable without the JSON-RPC envelope. */
	struct outcome
	{
		bool ok = true;
		int code = 0;
		std::string error;
		json::value data;
	};
	[[nodiscard]] outcome call(const std::string &method, const json::value &params)
	{
		const auto bad = [](std::string message) { return outcome{false, rpc_error::invalid_params, std::move(message), {}}; };
		const auto from = [](const result &r) {
			return r.ok ? outcome{true, 0, {}, r.data} : outcome{false, rpc_error::server, r.error, {}};
		};
		const auto success = [](json::value v) { return outcome{true, 0, {}, std::move(v)}; };
		const auto &o = core;
		const auto no_params = [&]() -> std::optional<outcome> {
			if (!params.as_object().empty())
				return bad("method takes no parameters");
			return std::nullopt;
		};
		// Reads.
		if (method == "status" || method == "players" || method == "maps" || method == "rotation" ||
			method == "rules" || method == "vote_status")
		{
			if (const auto e = no_params())
				return *e;
			if (method == "status")
				return success(o.match.status());
			if (method == "players")
				return success(o.players.players());
			if (method == "maps")
				return success(o.match.maps());
			if (method == "rotation")
				return success(o.match.rotation());
			if (method == "rules")
				return success(o.match.rules());
			return success(o.match.vote_status());
		}
		if (method == "bans")
		{
			if (const auto e = no_params())
				return *e;
			core.bans.purge(core.now());
			return success(core.bans.to_json(core.now()));
		}
		if (method == "recent_events")
		{
			if (const auto e = allow_only(params, {"limit"}))
				return bad(*e);
			int64_t limit = 50;
			if (const auto *l = params.find("limit"))
			{
				if (!l->is_integer() || l->as_integer() < 1 || l->as_integer() > static_cast<int64_t>(event_log::capacity))
					return bad("limit must be an integer in 1.." + std::to_string(event_log::capacity));
				limit = l->as_integer();
			}
			return success(core.events.recent(static_cast<std::size_t>(limit)));
		}

		if (method == "chat_feed")
		{
			if (const auto e = allow_only(params, {"since"}))
				return bad(*e);
			int64_t since = 0;
			if (const auto *s = params.find("since"))
			{
				if (!s->is_integer() || s->as_integer() < 0)
					return bad("since must be a nonnegative integer");
				since = s->as_integer();
			}
			return success(core.chats.since(since));
		}

		// Mutations.
		if (method == "switch_map" || method == "queue_next_map")
		{
			const bool is_switch = method == "switch_map";
			if (const auto e = allow_only(params, is_switch ? std::initializer_list<std::string_view>{"slug", "level", "mode"}
				: std::initializer_list<std::string_view>{"slug", "level"}))
				return bad(*e);
			const auto slug = need_slug(params, "slug");
			const auto level = need_int(params, "level", 1, 255);
			if (!slug)
				return bad("slug must be a valid mission slug");
			if (!level)
				return bad("level must be an integer in 1..255");
			std::optional<std::string> mode;
			if (const auto *m = params.find("mode"))
			{
				if (!m->is_string() || !valid_mode(m->as_string()))
					return bad("mode must be one of " + std::string(mode_list));
				mode = m->as_string();
			}
			auto r = is_switch ? core.match.switch_map(*slug, static_cast<int>(*level), mode)
				: core.match.queue_next_map(*slug, static_cast<int>(*level));
			if (r.ok)
				core.log(is_switch ? "switch_map" : "queue_next_map", "rpc: " + method + " " + *slug + " level " + std::to_string(*level));
			return from(r);
		}
		if (method == "set_rotation")
		{
			if (const auto e = allow_only(params, {"list"}))
				return bad(*e);
			const auto *list = params.find("list");
			if (!list || !list->is_array() || list->as_array().empty() || list->as_array().size() > 256)
				return bad("list must be an array of 1..256 entries");
			std::vector<rotation_spec> specs;
			for (const auto &item : list->as_array())
			{
				rotation_spec s;
				if (item.is_string())
				{
					if (!valid_slug(item.as_string()))
						return bad("rotation entries must use valid mission slugs");
					s.slug = item.as_string();
				}
				else if (item.is_object())
				{
					if (const auto e = allow_only(item, {"slug", "level"}))
						return bad("rotation entry: " + *e);
					const auto slug = need_slug(item, "slug");
					if (!slug)
						return bad("rotation entry needs a valid slug");
					s.slug = *slug;
					if (item.find("level"))
					{
						const auto level = need_int(item, "level", 1, 255);
						if (!level)
							return bad("rotation level must be an integer in 1..255");
						s.level = static_cast<int>(*level);
					}
				}
				else
					return bad("rotation entries must be strings or objects");
				specs.push_back(std::move(s));
			}
			auto r = core.match.set_rotation(specs);
			if (r.ok)
				core.log("set_rotation", "rpc: rotation replaced (" + std::to_string(specs.size()) + " entries)");
			return from(r);
		}
		if (method == "restart_level" || method == "end_level")
		{
			if (const auto e = no_params())
				return *e;
			auto r = method == "restart_level" ? core.match.restart_level() : core.match.end_level();
			if (r.ok)
				core.log(method, "rpc: " + method);
			return from(r);
		}
		if (method == "kick")
		{
			if (const auto e = allow_only(params, {"slot_or_name", "reason"}))
				return bad(*e);
			const auto target = need_target(params, "slot_or_name");
			if (!target)
				return bad("slot_or_name must be a slot number or a player name");
			const auto reason = optional_text(params, "reason", 120);
			if (!reason)
				return bad("reason must be printable ASCII of at most 120 characters");
			return from(core.kick(*target, *reason, "rpc"));
		}
		if (method == "ban")
		{
			if (const auto e = allow_only(params, {"slot_or_ip", "duration_sec", "reason"}))
				return bad(*e);
			const auto target = need_target(params, "slot_or_ip");
			if (!target)
				return bad("slot_or_ip must be an IP, CIDR range, slot number, or player name");
			const auto duration = need_int(params, "duration_sec", 0, max_ban_duration);
			if (!duration)
				return bad("duration_sec must be an integer in 0.." + std::to_string(max_ban_duration) + " (0 = permanent)");
			const auto reason = optional_text(params, "reason", 120);
			if (!reason)
				return bad("reason must be printable ASCII of at most 120 characters");
			return from(core.ban(*target, *duration, *reason, "rpc"));
		}
		if (method == "unban")
		{
			if (const auto e = allow_only(params, {"ip"}))
				return bad(*e);
			const auto *ip = params.find("ip");
			if (!ip || !ip->is_string())
				return bad("ip must be a string");
			return from(core.unban(ip->as_string(), "rpc"));
		}
		if (method == "move_team")
		{
			if (const auto e = allow_only(params, {"slot_or_name", "team"}))
				return bad(*e);
			const auto target = need_target(params, "slot_or_name");
			if (!target)
				return bad("slot_or_name must be a slot number or a player name");
			const auto team = params.find("team");
			if (!team || !team->is_string() || (team->as_string() != "blue" && team->as_string() != "red"))
				return bad("team must be \"blue\" or \"red\"");
			const auto slot = core.players.resolve_player(*target);
			if (!slot.ok)
				return from(slot);
			const auto n = static_cast<unsigned>(slot.data.as_integer());
			auto r = core.players.move_team(n, team->as_string() == "blue" ? team_choice::blue : team_choice::red);
			if (r.ok)
				core.log("move_team", "rpc: moved " + core.players.player_name(n) + " to " + team->as_string());
			return from(r);
		}
		if (method == "mute")
		{
			if (const auto e = allow_only(params, {"slot_or_name", "muted"}))
				return bad(*e);
			const auto target = need_target(params, "slot_or_name");
			if (!target)
				return bad("slot_or_name must be a slot number or a player name");
			const auto *muted = params.find("muted");
			if (!muted || !muted->is_bool())
				return bad("muted must be a boolean");
			const auto slot = core.players.resolve_player(*target);
			if (!slot.ok)
				return from(slot);
			const auto n = static_cast<unsigned>(slot.data.as_integer());
			auto r = core.players.mute(n, muted->as_bool());
			if (r.ok)
				core.log("mute", std::string("rpc: ") + (muted->as_bool() ? "muted " : "unmuted ") + core.players.player_name(n));
			return from(r);
		}
		if (method == "set_rules")
		{
			if (const auto e = allow_only(params, {"patch"}))
				return bad(*e);
			const auto *patch = params.find("patch");
			if (!patch || !patch->is_object() || patch->as_object().empty())
				return bad("patch must be a nonempty object");
			if (const auto e = validate_rules_patch(*patch))
				return bad(*e);
			auto r = core.match.set_rules(*patch);
			if (r.ok)
				core.log("set_rules", "rpc: " + json::dump(*patch));
			return from(r);
		}
		if (method == "say")
		{
			if (const auto e = allow_only(params, {"message"}))
				return bad(*e);
			const auto *message = params.find("message");
			if (!message || !message->is_string() || !valid_text(message->as_string(), 180))
				return bad("message must be 1 to 180 printable ASCII characters");
			auto r = core.players.say(message->as_string());
			if (r.ok)
				core.log("say", "rpc: " + message->as_string());
			return from(r);
		}
		if (method == "lobby_say")
		{
			if (const auto e = allow_only(params, {"callsign", "text"}))
				return bad(*e);
			const auto *callsign = params.find("callsign");
			const auto *text = params.find("text");
			if (!callsign || !callsign->is_string() || !valid_text(callsign->as_string(), 20))
				return bad("callsign must be 1 to 20 printable ASCII characters");
			if (!text || !text->is_string() || !valid_text(text->as_string(), 200))
				return bad("text must be 1 to 200 printable ASCII characters");
			auto r = core.players.lobby_say(callsign->as_string(), text->as_string());
			if (r.ok)
				core.log("lobby_say", "rpc: " + callsign->as_string());
			return from(r);
		}
		return outcome{false, rpc_error::method_not_found, "method not found: " + sanitize_text(method, 40), {}};
	}

	static constexpr std::string_view mode_list = "anarchy, team_anarchy, robot_anarchy, cooperative, bounty, capture_flag";
	[[nodiscard]] static bool valid_mode(const std::string_view m)
	{
		return m == "anarchy" || m == "team_anarchy" || m == "robot_anarchy" || m == "cooperative" ||
			m == "bounty" || m == "capture_flag";
	}

	/* Returns an error message if the patch has an unknown key or bad value. */
	[[nodiscard]] static std::optional<std::string> validate_rules_patch(const json::value &patch)
	{
		struct int_rule { std::string_view key; int64_t low, high; };
		static constexpr int_rule int_rules[] = {
			{"max_players", 1, 32}, {"playtime_seconds", 0, 1000000}, {"kill_goal", 0, 32767},
			{"intermission_seconds", 1, 120}, {"vote_seconds", 0, 120}, {"vote_options_count", 1, 8},
			{"reconnect_grace_seconds", 0, 600},
		};
		for (const auto &[key, v] : patch.as_object())
		{
			bool known = false;
			for (const auto &r : int_rules)
				if (r.key == key)
				{
					known = true;
					if (!v.is_integer() || v.as_integer() < r.low || v.as_integer() > r.high)
						return key + " must be an integer in " + std::to_string(r.low) + ".." + std::to_string(r.high);
				}
			if (key == "rtv_threshold" || key == "early_lock_threshold")
			{
				known = true;
				if (!v.is_number() || v.as_number() <= 0.0 || v.as_number() > 1.0)
					return key + " must be a number in (0, 1]";
			}
			else if (key == "allow_extend_current" || key == "prune_disconnected_players" || key == "allow_join_in_progress" ||
				key == "team_damage" || key == "reactor_invincible")
			{
				known = true;
				if (!v.is_bool())
					return key + " must be a boolean";
			}
			else if (key == "max_spectators")
			{
				/* Spectating is parked (P7-13): only 0 is accepted. */
				known = true;
				if (!v.is_integer() || v.as_integer() != 0)
					return "spectating is disabled: max_spectators must be 0";
			}
			else if (key == "visibility")
			{
				known = true;
				if (!v.is_string() || (v.as_string() != "public" && v.as_string() != "private"))
					return "visibility must be public or private";
			}
			else if (key == "game_name")
			{
				known = true;
				if (!v.is_string() || !valid_text(v.as_string(), 24))
					return "game_name must be 1 to 24 printable ASCII characters";
			}
			if (!known)
				return "unknown rule: " + sanitize_text(key, 40);
		}
		return std::nullopt;
	}

	[[nodiscard]] static std::string result_response(const json::value &id, const json::value &data)
	{
		auto o = json::value::make_object();
		o.set("jsonrpc", "2.0");
		o.set("id", id);
		o.set("result", data);
		return json::dump(o);
	}
	[[nodiscard]] static std::string error_response(const json::value &id, const int code, const std::string &message)
	{
		auto e = json::value::make_object();
		e.set("code", code);
		e.set("message", sanitize_text(message, 200));
		auto o = json::value::make_object();
		o.set("jsonrpc", "2.0");
		o.set("id", id);
		o.set("error", std::move(e));
		return json::dump(o);
	}

private:
	admin_core &core;

	static std::optional<std::string> allow_only(const json::value &object, const std::initializer_list<std::string_view> keys)
	{
		for (const auto &[key, v] : object.as_object())
		{
			(void)v;
			if (std::ranges::find(keys, std::string_view(key)) == std::end(keys))
				return "unexpected parameter: " + sanitize_text(key, 40);
		}
		return std::nullopt;
	}
	static std::optional<std::string> need_slug(const json::value &object, const std::string_view key)
	{
		const auto *v = object.find(key);
		if (!v || !v->is_string() || !valid_slug(v->as_string()))
			return std::nullopt;
		return v->as_string();
	}
	static std::optional<int64_t> need_int(const json::value &object, const std::string_view key, const int64_t low, const int64_t high)
	{
		const auto *v = object.find(key);
		if (!v || !v->is_integer() || v->as_integer() < low || v->as_integer() > high)
			return std::nullopt;
		return v->as_integer();
	}
	/* A slot number (integer) or a text target; both become text. */
	static std::optional<std::string> need_target(const json::value &object, const std::string_view key)
	{
		const auto *v = object.find(key);
		if (!v)
			return std::nullopt;
		if (v->is_integer() && v->as_integer() >= 0 && v->as_integer() < 1000)
			return std::to_string(v->as_integer());
		if (v->is_string() && valid_text(v->as_string(), 64))
			return v->as_string();
		return std::nullopt;
	}
	static std::optional<std::string> optional_text(const json::value &object, const std::string_view key, const std::size_t limit)
	{
		const auto *v = object.find(key);
		if (!v)
			return std::string{};
		if (!v->is_string() || (!v->as_string().empty() && !valid_text(v->as_string(), limit)))
			return std::nullopt;
		return v->as_string();
	}
};

/* ------------------------------------------------------------- chat admin */

/* Executes /admin chat commands.  The caller has already removed the line
 * from the chat relay; replies go back to the sender only.
 */
class chat_admin
{
public:
	chat_admin(admin_core &c, credential cred) : core(c), secret(std::move(cred)) {}

	/* `client` identifies the sender for rate limiting (its IP address text).
	 * Returns the lines to show to the sender.
	 */
	std::vector<std::string> handle(const unsigned slot, const std::string &client, const std::string_view text, const int64_t now_ms)
	{
		const auto parsed = parse_admin_chat(text);
		if (!parsed)
			return {};
		if (parsed->cmd == admin_cmd::login)
			return login(slot, client, *parsed, now_ms);
		if (parsed->cmd == admin_cmd::unknown || parsed->cmd == admin_cmd::help)
			return authed(slot, client) || parsed->cmd == admin_cmd::unknown
				? std::vector<std::string>{"Admin: login map nextmap kick ban move mute say restart endlevel"}
				: std::vector<std::string>{"Admin: use /admin login <password>"};
		if (!authed(slot, client))
			return {"Not logged in. Use /admin login <password>"};
		const auto actor = "admin " + core.players.player_name(slot);
		const auto &a = parsed->args;
		const auto report = [](const result &r, const std::string &ok) {
			return std::vector<std::string>{r.ok ? ok : "Error: " + sanitize_text(r.error, 120)};
		};
		const auto level_arg = [&](const std::size_t index, int &level) {
			level = 1;
			if (a.size() <= index)
				return true;
			unsigned v = 0;
			const auto &s = a[index];
			const auto r = std::from_chars(s.data(), s.data() + s.size(), v);
			level = static_cast<int>(v);
			return r.ec == std::errc{} && r.ptr == s.data() + s.size() && v >= 1 && v <= 255;
		};
		switch (parsed->cmd)
		{
			case admin_cmd::map:
			case admin_cmd::nextmap:
			{
				int level;
				if (a.empty() || a.size() > 2 || !valid_slug(a[0]) || !level_arg(1, level))
					return {parsed->cmd == admin_cmd::map ? "Usage: /admin map <mission> [level]" : "Usage: /admin nextmap <mission> [level]"};
				const bool now = parsed->cmd == admin_cmd::map;
				auto r = now ? core.match.switch_map(a[0], level, std::nullopt) : core.match.queue_next_map(a[0], level);
				if (r.ok)
					core.log(now ? "switch_map" : "queue_next_map", actor + ": " + a[0] + " level " + std::to_string(level));
				return report(r, now ? "Switching to " + a[0] : "Next map: " + a[0]);
			}
			case admin_cmd::kick:
			{
				if (a.empty())
					return {"Usage: /admin kick <player> [reason]"};
				const auto reason = sanitize_text(rest_after(parsed->rest, 1), 80);
				return report(core.kick(a[0], reason, actor), "Kicked " + sanitize_text(a[0], 20));
			}
			case admin_cmd::ban:
			{
				// Chat durations are in minutes; 0 is permanent.
				int64_t minutes = 60;
				if (a.empty())
					return {"Usage: /admin ban <player|ip> [minutes] [reason]"};
				std::string reason;
				if (a.size() > 1)
				{
					int64_t v = 0;
					const auto r = std::from_chars(a[1].data(), a[1].data() + a[1].size(), v);
					if (r.ec != std::errc{} || r.ptr != a[1].data() + a[1].size() || v < 0 || v > max_ban_duration / 60)
						return {"Minutes must be 0 (permanent) or more"};
					minutes = v;
					reason = sanitize_text(rest_after(parsed->rest, 2), 80);
				}
				auto r = core.ban(a[0], minutes * 60, reason, actor);
				return report(r, r.ok ? "Banned " + r.data.find("ip")->as_string() : std::string{});
			}
			case admin_cmd::move:
			{
				std::optional<team_choice> team;
				if (a.size() == 2)
				{
					const auto t = detail::lower(a[1]);
					if (t == "blue" || t == "1")
						team = team_choice::blue;
					else if (t == "red" || t == "2")
						team = team_choice::red;
				}
				if (!team)
					return {"Usage: /admin move <player> <blue|red>"};
				const auto slot_result = core.players.resolve_player(a[0]);
				if (!slot_result.ok)
					return report(slot_result, {});
				const auto n = static_cast<unsigned>(slot_result.data.as_integer());
				auto r = core.players.move_team(n, *team);
				if (r.ok)
					core.log("move_team", actor + ": moved " + core.players.player_name(n) + (*team == team_choice::blue ? " to blue" : " to red"));
				return report(r, "Moved " + sanitize_text(a[0], 20));
			}
			case admin_cmd::mute:
			{
				bool muted = true;
				if (a.empty() || a.size() > 2)
					return {"Usage: /admin mute <player> [on|off]"};
				if (a.size() == 2)
				{
					const auto t = detail::lower(a[1]);
					if (t == "off" || t == "0" || t == "false")
						muted = false;
					else if (t != "on" && t != "1" && t != "true")
						return {"Usage: /admin mute <player> [on|off]"};
				}
				const auto slot_result = core.players.resolve_player(a[0]);
				if (!slot_result.ok)
					return report(slot_result, {});
				const auto n = static_cast<unsigned>(slot_result.data.as_integer());
				auto r = core.players.mute(n, muted);
				if (r.ok)
					core.log("mute", actor + (muted ? ": muted " : ": unmuted ") + core.players.player_name(n));
				return report(r, std::string(muted ? "Muted " : "Unmuted ") + sanitize_text(a[0], 20));
			}
			case admin_cmd::say:
			{
				if (parsed->rest.empty() || !valid_text(parsed->rest, 180))
					return {"Usage: /admin say <message>"};
				auto r = core.players.say(parsed->rest);
				if (r.ok)
					core.log("say", actor + ": " + parsed->rest);
				return report(r, "Sent");
			}
			case admin_cmd::restart:
			case admin_cmd::endlevel:
			{
				if (!a.empty())
					return {parsed->cmd == admin_cmd::restart ? "Usage: /admin restart" : "Usage: /admin endlevel"};
				const bool restart = parsed->cmd == admin_cmd::restart;
				auto r = restart ? core.match.restart_level() : core.match.end_level();
				if (r.ok)
					core.log(restart ? "restart_level" : "end_level", actor + (restart ? ": restart" : ": endlevel"));
				return report(r, restart ? "Restarting the level" : "Ending the level");
			}
			default:
				return {};
		}
	}

	[[nodiscard]] bool authed(const unsigned slot, const std::string &client) const
	{
		const auto i = sessions.find(slot);
		return i != sessions.end() && i->second == client;
	}
	void drop_slot(const unsigned slot) { sessions.erase(slot); }
	[[nodiscard]] const login_guard &guard() const { return limiter; }

private:
	admin_core &core;
	credential secret;
	login_guard limiter;
	std::map<unsigned, std::string> sessions;

	/* The text after the first `skip` whitespace-separated words. */
	static std::string rest_after(const std::string_view rest, const unsigned skip)
	{
		std::size_t pos = 0;
		for (unsigned i = 0; i != skip; ++i)
		{
			while (pos < rest.size() && std::isspace(static_cast<unsigned char>(rest[pos])))
				++pos;
			while (pos < rest.size() && !std::isspace(static_cast<unsigned char>(rest[pos])))
				++pos;
		}
		return std::string(detail::trim(rest.substr(pos)));
	}

	std::vector<std::string> login(const unsigned slot, const std::string &client, const parsed_admin &p, const int64_t now_ms)
	{
		if (!secret.enabled())
			return {"Admin login is disabled on this server"};
		if (const auto wait = limiter.retry_after_ms(client, now_ms))
			return {"Too many attempts. Try again in " + std::to_string((wait + 999) / 1000) + "s"};
		// The password is the rest of the line, so it may contain spaces.
		if (p.rest.empty() || !secret.verify(p.rest))
		{
			limiter.failure(client, now_ms);
			core.log("admin_login_failed", "failed /admin login from slot " + std::to_string(slot) + " (" + client + ")");
			return {"Login failed"};
		}
		limiter.success(client);
		sessions[slot] = client;
		core.log("admin_login", "slot " + std::to_string(slot) + " (" + core.players.player_name(slot) + ") logged in as admin");
		return {"Admin login successful"};
	}
};

}
