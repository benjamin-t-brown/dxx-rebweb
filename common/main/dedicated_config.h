/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */
#pragma once

#include <stdexcept>
#include <string>
#include <json/json.h>
#include "multi.h"

namespace dsx {

inline bool read_dedicated_config_bool(const Json::Value &root, const char *key, const bool fallback)
{
	if (!root.isMember(key))
		return fallback;
	const auto &value = root[key];
	if (!value.isBool())
		throw std::runtime_error(std::string(key) + " must be a boolean");
	return value.asBool();
}

inline constexpr netgame_rule_flags dedicated_reactor_rule(const netgame_rule_flags rules, const network_game_type mode, const bool enabled)
{
	return enabled && mode != network_game_type::cooperative
		? rules | netgame_rule_flags::reactor_invincible
		: rules & ~netgame_rule_flags::reactor_invincible;
}

}
