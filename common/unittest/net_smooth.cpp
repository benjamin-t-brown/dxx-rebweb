/*
 * This file is part of the DXX-Rebirth project.
 * See COPYING.txt for license terms.
 */

#include "net_smooth.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <numbers>
#include <ostream>
#include <vector>

#undef main
#define BOOST_TEST_DYN_LINK
#define BOOST_TEST_MODULE Rebirth remote ship smoothing
#include <boost/test/unit_test.hpp>

namespace dcx::net_smooth {

// So that Boost.Test can print the values that it compares.
inline std::ostream &operator<<(std::ostream &o, const smooth_vec3 &v)
{
	return o << '(' << v.x << ", " << v.y << ", " << v.z << ')';
}

inline std::ostream &operator<<(std::ostream &o, const smooth_quat &q)
{
	return o << '(' << q.w << ", " << q.x << ", " << q.y << ", " << q.z << ')';
}

}

using namespace dcx::net_smooth;

namespace {

constexpr double pi = std::numbers::pi;

/* A level that is one big room, with a wall at x == wall_x that blocks any
 * move from x < wall_x to x >= wall_x.
 */
struct plane_world
{
	double wall_x{1e9};
	smooth_trace_result operator()(const smooth_vec3 &from, const uint32_t segment, const smooth_vec3 &to) const
	{
		if (to.x < wall_x)
			return {to, segment, false};
		const double span = to.x - from.x;
		const double f = span > 0 ? std::max(0.0, (wall_x - 0.01 - from.x) / span) : 0.0;
		return {from + (to - from) * f, segment, true};
	}
};

smooth_sample make_sample(const uint16_t sequence, const uint32_t sender_ms, const smooth_vec3 &position = {}, const smooth_vec3 &velocity = {}, const smooth_quat &q = {})
{
	return smooth_sample{
		.sequence = sequence,
		.sender_ms = sender_ms,
		.position = position,
		.velocity = velocity,
		.orientation = q,
		.angular_velocity = {},
		.segment = 7,
	};
}

smooth_quat about_y(const double degrees)
{
	return quat_from_axis_angle({0, 1, 0}, degrees * pi / 180.0);
}

#define CHECK_VEC_CLOSE(a, b, tol) do { \
	BOOST_CHECK_SMALL((a).x - (b).x, tol); \
	BOOST_CHECK_SMALL((a).y - (b).y, tol); \
	BOOST_CHECK_SMALL((a).z - (b).z, tol); \
} while (0)

}

BOOST_AUTO_TEST_SUITE(sequence)

BOOST_AUTO_TEST_CASE(serial_number_arithmetic)
{
	BOOST_TEST(sequence_is_newer(2, 1));
	BOOST_TEST(!sequence_is_newer(1, 1));
	BOOST_TEST(!sequence_is_newer(1, 2));
	BOOST_TEST(sequence_is_newer(1, 65535));
	BOOST_TEST(!sequence_is_newer(65535, 1));
	// Ahead by less than half the range is newer; by half or more is behind.
	BOOST_TEST(sequence_is_newer(0x7fff, 0));
	BOOST_TEST(!sequence_is_newer(0x8000, 0));
	BOOST_TEST(!sequence_is_newer(0x8001, 0));
}

BOOST_AUTO_TEST_CASE(out_of_order_and_duplicates_are_rejected)
{
	RemoteShipSmoother s;
	const plane_world world;
	BOOST_TEST((s.on_packet(make_sample(10, 0), 0.0, world) == smooth_packet_result::snapped));
	BOOST_TEST((s.on_packet(make_sample(11, 50, {1, 0, 0}), 0.05, world) == smooth_packet_result::accepted));
	const auto before_target = s.target();
	const auto before_error = s.position_error();
	const auto before_jitter = s.jitter_ms();

	// A packet that overtook another on the way, and a duplicate.
	BOOST_TEST((s.on_packet(make_sample(9, 100, {50, 0, 0}), 0.10, world) == smooth_packet_result::rejected));
	BOOST_TEST((s.on_packet(make_sample(11, 120, {60, 0, 0}), 0.12, world) == smooth_packet_result::rejected));
	BOOST_TEST(s.stats().rejected == 2u);
	BOOST_TEST(s.stats().accepted == 2u);
	// Rejection changes nothing, including the jitter estimate.
	BOOST_TEST(s.target().position == before_target.position);
	BOOST_TEST(s.position_error() == before_error);
	BOOST_TEST(s.jitter_ms() == before_jitter);

	// A gap is fine: it is only the order that matters.
	BOOST_TEST((s.on_packet(make_sample(14, 200, {2, 0, 0}), 0.2, world) != smooth_packet_result::rejected));
	BOOST_TEST(s.latest_sequence() == 14u);
}

BOOST_AUTO_TEST_CASE(sequence_wraps)
{
	RemoteShipSmoother s;
	const plane_world world;
	BOOST_TEST((s.on_packet(make_sample(65534, 0), 0.0, world) == smooth_packet_result::snapped));
	BOOST_TEST((s.on_packet(make_sample(65535, 50), 0.05, world) != smooth_packet_result::rejected));
	BOOST_TEST((s.on_packet(make_sample(0, 100), 0.10, world) != smooth_packet_result::rejected));
	BOOST_TEST((s.on_packet(make_sample(1, 150), 0.15, world) != smooth_packet_result::rejected));
	// Having wrapped, a pre-wrap packet is old.
	BOOST_TEST((s.on_packet(make_sample(65535, 160), 0.16, world) == smooth_packet_result::rejected));
}

// A MULTI_POSITION snap carries no pdata sequence; it must not poison ordering.
BOOST_AUTO_TEST_CASE(snap_before_first_packet_accepts_any_sequence)
{
	RemoteShipSmoother s;
	const plane_world world;
	s.snap(make_sample(0, 0, {3, 0, 0}), 0.0, false);
	BOOST_TEST(s.has_pose());
	BOOST_TEST((s.on_packet(make_sample(40000, 50, {3, 0, 0}), 0.05, world) == smooth_packet_result::accepted));
	BOOST_TEST(s.latest_sequence() == 40000u);
	// Once pdata has supplied a sequence, ordering is enforced as usual.
	BOOST_TEST((s.on_packet(make_sample(39999, 60), 0.06, world) == smooth_packet_result::rejected));
	BOOST_TEST((s.on_packet(make_sample(40001, 80), 0.08, world) != smooth_packet_result::rejected));
}

BOOST_AUTO_TEST_CASE(snap_without_sequence_keeps_existing_ordering)
{
	RemoteShipSmoother s;
	const plane_world world;
	BOOST_TEST((s.on_packet(make_sample(500, 0), 0.0, world) == smooth_packet_result::snapped));
	s.snap(make_sample(0, 20, {1, 0, 0}), 0.02, false);
	BOOST_TEST(s.latest_sequence() == 500u);
	BOOST_TEST((s.on_packet(make_sample(499, 40), 0.04, world) == smooth_packet_result::rejected));
	BOOST_TEST((s.on_packet(make_sample(501, 60), 0.06, world) != smooth_packet_result::rejected));
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_SUITE(jitter)

BOOST_AUTO_TEST_CASE(steady_stream_has_no_jitter)
{
	RemoteShipSmoother s;
	const plane_world world;
	for (unsigned i = 0; i != 40; ++i)
		(void)s.on_packet(make_sample(static_cast<uint16_t>(i), i * 50), i * 0.05, world);
	BOOST_CHECK_SMALL(s.jitter_ms(), 1e-6);
	BOOST_CHECK_CLOSE(s.tau_ms(), 60.0, 1e-6);
}

BOOST_AUTO_TEST_CASE(rfc3550_ewma)
{
	RemoteShipSmoother s;
	const plane_world world;
	(void)s.on_packet(make_sample(0, 0), 0.0, world);
	// Arrives 16 ms late relative to its spacing: D = 16, J = 0 + (16 - 0) / 16 = 1.
	(void)s.on_packet(make_sample(1, 50), 0.066, world);
	BOOST_CHECK_CLOSE(s.jitter_ms(), 1.0, 1e-6);
	// Back on schedule relative to the previous packet's lateness: D = |(0.100 - 0.066) - 0.050| = 16.
	(void)s.on_packet(make_sample(2, 100), 0.100, world);
	// J = 1 + (16 - 1) / 16
	BOOST_CHECK_CLOSE(s.jitter_ms(), 1.0 + 15.0 / 16.0, 1e-6);
}

BOOST_AUTO_TEST_CASE(sender_clock_offset_is_irrelevant)
{
	RemoteShipSmoother a, b;
	const plane_world world;
	const uint32_t offset = 0xfffffff0u;	// also wraps the 32-bit millisecond counter
	for (unsigned i = 0; i != 20; ++i)
	{
		const double arrival = i * 0.05 + (i % 2 ? 0.007 : 0.0);
		(void)a.on_packet(make_sample(static_cast<uint16_t>(i), i * 50), arrival, world);
		(void)b.on_packet(make_sample(static_cast<uint16_t>(i), offset + i * 50), arrival, world);
	}
	BOOST_CHECK_CLOSE(a.jitter_ms(), b.jitter_ms(), 1e-9);
	BOOST_TEST(a.jitter_ms() > 0.0);
}

BOOST_AUTO_TEST_CASE(tau_is_adaptive_and_clamped)
{
	const smooth_config c;
	BOOST_CHECK_CLOSE(smoothing_tau_ms(c, 0.0), 60.0, 1e-9);
	BOOST_CHECK_CLOSE(smoothing_tau_ms(c, 10.0), 75.0, 1e-9);
	BOOST_CHECK_CLOSE(smoothing_tau_ms(c, 1000.0), 120.0, 1e-9);
	smooth_config low = c;
	low.base_smooth_ms = 0;
	BOOST_CHECK_CLOSE(smoothing_tau_ms(low, 0.0), 30.0, 1e-9);
	low.base_smooth_ms = -50;
	BOOST_CHECK_CLOSE(smoothing_tau_ms(low, 0.0), 30.0, 1e-9);
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_SUITE(position_error)

namespace {

// Two packets, 50 ms apart, whose positions differ by `jump` along x.
RemoteShipSmoother make_with_error(const double jump, const plane_world &world)
{
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0), 0.0, world);
	(void)s.on_packet(make_sample(2, 50, {jump, 0, 0}), 0.05, world);
	return s;
}

}

BOOST_AUTO_TEST_CASE(render_pose_is_continuous_across_a_packet)
{
	const plane_world world;
	const auto s = make_with_error(1.0, world);
	BOOST_TEST(s.stats().snaps == 1u);	// only the first packet
	CHECK_VEC_CLOSE(s.position_error(), (smooth_vec3{-1, 0, 0}), 1e-12);
	CHECK_VEC_CLOSE(s.render().position, (smooth_vec3{0, 0, 0}), 1e-12);
	CHECK_VEC_CLOSE(s.target().position, (smooth_vec3{1, 0, 0}), 1e-12);
}

BOOST_AUTO_TEST_CASE(error_decays_exponentially)
{
	const plane_world world;
	auto s = make_with_error(1.0, world);
	const double tau_s = s.tau_ms() * 1e-3;
	BOOST_CHECK_CLOSE(tau_s, 0.060, 1e-6);

	// After one time constant the error is 1/e of its initial value.
	s.update(0.05 + tau_s, world);
	BOOST_CHECK_CLOSE(s.position_error().x, -std::exp(-1.0), 1e-6);
	BOOST_CHECK_CLOSE(s.render().position.x, 1.0 - std::exp(-1.0), 1e-6);

	// Decay is independent of how the time is divided into frames.
	auto t = make_with_error(1.0, world);
	for (unsigned i = 1; i <= 6; ++i)
		t.update(0.05 + i * (tau_s / 6.0), world);
	BOOST_CHECK_CLOSE(t.position_error().x, s.position_error().x, 1e-6);

	/* And it converges.  A single update is capped at max_step_s, so a long
	 * wait is taken in frame-sized steps.
	 */
	for (unsigned i = 1; i <= 100; ++i)
		s.update(0.05 + tau_s + i * 0.01, world);
	BOOST_CHECK_SMALL(s.position_error().x, 1e-3);
	BOOST_CHECK_SMALL(s.render().position.x - 1.0, 1e-3);
}

BOOST_AUTO_TEST_CASE(repeated_update_at_the_same_time_changes_nothing)
{
	const plane_world world;
	auto s = make_with_error(1.0, world);
	s.update(0.08, world);
	const auto e = s.position_error();
	s.update(0.08, world);
	s.update(0.08, world);
	BOOST_TEST(s.position_error() == e);
}

BOOST_AUTO_TEST_CASE(jitter_widens_the_time_constant)
{
	const plane_world world;
	RemoteShipSmoother steady;
	RemoteShipSmoother jittery;
	for (unsigned i = 0; i != 40; ++i)
	{
		(void)steady.on_packet(make_sample(static_cast<uint16_t>(i), i * 50), i * 0.05, world);
		(void)jittery.on_packet(make_sample(static_cast<uint16_t>(i), i * 50), i * 0.05 + (i % 2 ? 0.030 : 0.0), world);
	}
	BOOST_TEST(jittery.jitter_ms() > 5.0);
	BOOST_TEST(jittery.tau_ms() > steady.tau_ms());
	BOOST_TEST(jittery.tau_ms() <= 120.0);
}

BOOST_AUTO_TEST_CASE(teleport_snaps)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0), 0.0, world);
	const auto r = s.on_packet(make_sample(2, 50, {100, 0, 0}), 0.05, world);
	BOOST_TEST((r == smooth_packet_result::snapped));
	BOOST_TEST(s.position_error() == smooth_vec3{});
	BOOST_TEST(s.orientation_error() == smooth_quat{});
	BOOST_TEST(s.render().position == s.target().position);
	BOOST_TEST(s.stats().wall_snaps == 0u);

	// Just under the threshold is smoothed.
	RemoteShipSmoother t;
	(void)t.on_packet(make_sample(1, 0), 0.0, world);
	BOOST_TEST((t.on_packet(make_sample(2, 50, {19.9, 0, 0}), 0.05, world) == smooth_packet_result::accepted));
	RemoteShipSmoother u;
	(void)u.on_packet(make_sample(1, 0), 0.0, world);
	BOOST_TEST((u.on_packet(make_sample(2, 50, {20.1, 0, 0}), 0.05, world) == smooth_packet_result::snapped));
}

BOOST_AUTO_TEST_CASE(wall_between_drawn_pose_and_target_snaps)
{
	plane_world world;
	world.wall_x = 5;
	RemoteShipSmoother s;
	// Both are in the room, on opposite sides of the wall: less than the teleport distance apart.
	(void)s.on_packet(make_sample(1, 0, {4, 0, 0}), 0.0, plane_world{});
	// The wall is between where the ship is drawn (x = 4) and where it now is (x = 8).
	const auto r = s.on_packet(make_sample(2, 50, {8, 0, 0}), 0.05, world);
	BOOST_TEST((r == smooth_packet_result::snapped));
	BOOST_TEST(s.stats().wall_snaps == 1u);
	BOOST_TEST(s.position_error() == smooth_vec3{});
	CHECK_VEC_CLOSE(s.render().position, (smooth_vec3{8, 0, 0}), 1e-12);

	// With a clear path the same movement is smoothed.
	RemoteShipSmoother t;
	(void)t.on_packet(make_sample(1, 0, {4, 0, 0}), 0.0, plane_world{});
	BOOST_TEST((t.on_packet(make_sample(2, 50, {8, 0, 0}), 0.05, plane_world{}) == smooth_packet_result::accepted));
}

BOOST_AUTO_TEST_CASE(drawn_position_never_enters_a_wall)
{
	plane_world world;
	world.wall_x = 5;
	RemoteShipSmoother s;
	// Heading straight at the wall at 100 units/s.
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {100, 0, 0}), 0.0, world);
	for (unsigned i = 1; i <= 30; ++i)
	{
		s.update(i * 0.01, world);
		BOOST_REQUIRE_LT(s.render().position.x, world.wall_x);
		BOOST_REQUIRE_LT(s.target().position.x, world.wall_x);
	}
	// It stopped at the wall rather than tunnelling.
	BOOST_TEST(s.target().position.x > 4.5);
	BOOST_TEST(s.target_velocity_now() == smooth_vec3{});
}

BOOST_AUTO_TEST_CASE(error_that_would_push_the_drawn_pose_through_a_wall_is_clamped)
{
	plane_world world;
	world.wall_x = 5;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {4.9, 0, 0}), 0.0, world);
	// The drawn pose is at x = 4.9 and is about to be replaced by a target at x = 4.0; err = +0.9.
	(void)s.on_packet(make_sample(2, 50, {4.0, 0, 0}), 0.05, world);
	BOOST_CHECK_CLOSE(s.position_error().x, 0.9, 1e-9);
	// Force a pathological error beyond the wall by moving the wall in.
	world.wall_x = 4.5;
	s.update(0.06, world);
	BOOST_REQUIRE_LT(s.render().position.x, 4.5);
	// The error was reduced to what is actually drawn, so that it decays from there.
	BOOST_CHECK_CLOSE(s.position_error().x, s.render().position.x - s.target().position.x, 1e-9);
}

BOOST_AUTO_TEST_CASE(explicit_snap_discards_error)
{
	const plane_world world;
	auto s = make_with_error(1.0, world);
	s.snap(make_sample(3, 100, {3, 0, 0}), 0.1);
	BOOST_TEST(s.position_error() == smooth_vec3{});
	BOOST_TEST(s.render().position == (smooth_vec3{3, 0, 0}));
}

BOOST_AUTO_TEST_CASE(reset_forgets_everything)
{
	const plane_world world;
	auto s = make_with_error(1.0, world);
	s.reset();
	BOOST_TEST(!s.has_pose());
	// The next packet is a first packet, whatever its sequence number.
	BOOST_TEST((s.on_packet(make_sample(1, 0), 0.0, world) == smooth_packet_result::snapped));
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_SUITE(dead_reckoning)

BOOST_AUTO_TEST_CASE(constant_velocity_extrapolates)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {10, 0, 0}), 0.0, world);
	s.update(0.1, world);
	BOOST_CHECK_CLOSE(s.target().position.x, 1.0, 1e-6);
	s.update(0.3, world);
	BOOST_CHECK_CLOSE(s.target().position.x, 3.0, 1e-6);
}

BOOST_AUTO_TEST_CASE(extrapolation_stops_after_the_limit)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {10, 0, 0}), 0.0, world);
	for (unsigned i = 1; i <= 40; ++i)
		s.update(i * 0.1, world);
	// 0.5 s of prediction at 10 u/s, then it holds, instead of flying off.
	BOOST_TEST(s.target().position.x <= 5.0 + 1e-6);
	BOOST_TEST(s.target().position.x >= 4.0);
}

BOOST_AUTO_TEST_CASE(acceleration_from_consecutive_velocities)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {0, 0, 0}), 0.0, world);
	// 100 ms later the velocity is 10 u/s higher: a = 100 u/s^2.
	(void)s.on_packet(make_sample(2, 100, {0.5, 0, 0}, {10, 0, 0}), 0.1, world);
	CHECK_VEC_CLOSE(s.acceleration(), (smooth_vec3{100, 0, 0}), 1e-9);
	// It is used: x = 0.5 + 10 * 0.05 + 0.5 * 100 * 0.05^2
	s.update(0.15, world);
	BOOST_CHECK_CLOSE(s.target().position.x, 0.5 + 0.5 + 0.125, 1e-6);
}

BOOST_AUTO_TEST_CASE(acceleration_is_clamped)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {0, 0, 0}), 0.0, world);
	(void)s.on_packet(make_sample(2, 10, {0, 0, 0}, {0, 500, 0}), 0.01, world);
	BOOST_CHECK_CLOSE(s.acceleration().length(), s.get_config().max_acceleration, 1e-9);
	BOOST_CHECK_CLOSE(s.acceleration().y, s.get_config().max_acceleration, 1e-9);
}

BOOST_AUTO_TEST_CASE(acceleration_is_zeroed_when_stale)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {0, 0, 0}), 0.0, world);
	// One second between samples: the velocities are not related.
	(void)s.on_packet(make_sample(2, 1000, {0, 0, 0}, {10, 0, 0}), 1.0, world);
	BOOST_TEST(s.acceleration() == smooth_vec3{});
	// Duplicated timestamps give no usable dt either.
	(void)s.on_packet(make_sample(3, 1000, {0, 0, 0}, {30, 0, 0}), 1.001, world);
	BOOST_TEST(s.acceleration() == smooth_vec3{});
}

BOOST_AUTO_TEST_CASE(acceleration_is_zeroed_on_teleport)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {0, 0, 0}, {0, 0, 0}), 0.0, world);
	(void)s.on_packet(make_sample(2, 50, {200, 0, 0}, {10, 0, 0}), 0.05, world);
	BOOST_TEST(s.acceleration() == smooth_vec3{});
}

BOOST_AUTO_TEST_CASE(angular_velocity_advances_orientation_in_the_ships_frame)
{
	const plane_world world;
	RemoteShipSmoother s;
	auto sample = make_sample(1, 0);
	sample.angular_velocity = {0, 0, pi};	// half a turn per second about the ship's forward axis
	(void)s.on_packet(sample, 0.0, world);
	s.update(0.25, world);
	BOOST_CHECK_CLOSE(quat_angle(s.target().orientation), pi / 4, 1e-6);
	const auto axes = axes_from_quat(s.target().orientation);
	// Rolled about forward: forward is unchanged.
	CHECK_VEC_CLOSE(axes.forward, (smooth_vec3{0, 0, 1}), 1e-9);
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_SUITE(orientation_error)

BOOST_AUTO_TEST_CASE(slerp_basics)
{
	const smooth_quat identity;
	const auto q = about_y(90);
	BOOST_CHECK_SMALL(quat_angle(slerp(identity, q, 0.0)), 1e-9);
	BOOST_CHECK_CLOSE(quat_angle(slerp(identity, q, 0.5)), pi / 4, 1e-6);
	BOOST_CHECK_CLOSE(quat_angle(slerp(identity, q, 1.0)), pi / 2, 1e-6);
	// Constant angular speed along the arc.
	BOOST_CHECK_CLOSE(quat_angle(slerp(identity, q, 0.25)), pi / 8, 1e-6);
	// Result is unit length.
	const auto m = slerp(identity, q, 0.37);
	BOOST_CHECK_CLOSE(dot(m, m), 1.0, 1e-9);
}

BOOST_AUTO_TEST_CASE(slerp_takes_the_short_way)
{
	const smooth_quat identity;
	const auto q = about_y(90);
	const smooth_quat negated{-q.w, -q.x, -q.y, -q.z};	// the same rotation
	BOOST_CHECK_CLOSE(quat_angle(slerp(identity, negated, 0.5)), pi / 4, 1e-6);
}

BOOST_AUTO_TEST_CASE(slerp_of_nearly_equal_quaternions)
{
	const smooth_quat identity;
	const auto q = about_y(0.001);
	const auto m = slerp(identity, q, 0.5);
	BOOST_CHECK_CLOSE(dot(m, m), 1.0, 1e-9);
	BOOST_CHECK_CLOSE(quat_angle(m), 0.5 * 0.001 * pi / 180.0, 1e-3);
}

BOOST_AUTO_TEST_CASE(error_across_the_seam_is_the_short_arc)
{
	const plane_world world;
	RemoteShipSmoother s;
	// Drawn at +170 degrees; the new target is at -170 degrees, which is 20 degrees away, not 340.
	(void)s.on_packet(make_sample(1, 0, {}, {}, about_y(170)), 0.0, world);
	(void)s.on_packet(make_sample(2, 50, {}, {}, about_y(-170)), 0.05, world);
	BOOST_CHECK_CLOSE(quat_angle(s.orientation_error()), 20.0 * pi / 180.0, 1e-6);
	BOOST_TEST(s.orientation_error().w >= 0.0);
	// What is drawn is unchanged by the arrival of the packet.
	BOOST_CHECK_SMALL(quat_angle(s.render().orientation * conjugate(about_y(170))), 1e-6);
}

BOOST_AUTO_TEST_CASE(negated_target_quaternion_is_the_same_rotation)
{
	const plane_world world;
	RemoteShipSmoother s;
	const auto q = about_y(100);
	(void)s.on_packet(make_sample(1, 0, {}, {}, q), 0.0, world);
	// q and -q are one rotation, and the wire format does not canonicalize the sign.
	(void)s.on_packet(make_sample(2, 50, {}, {}, smooth_quat{-q.w, -q.x, -q.y, -q.z}), 0.05, world);
	BOOST_CHECK_SMALL(quat_angle(s.orientation_error()), 1e-6);
}

BOOST_AUTO_TEST_CASE(orientation_error_converges_exponentially)
{
	const plane_world world;
	RemoteShipSmoother s;
	(void)s.on_packet(make_sample(1, 0, {}, {}, about_y(0)), 0.0, world);
	(void)s.on_packet(make_sample(2, 50, {}, {}, about_y(40)), 0.05, world);
	// Drawn at 0 degrees, target is 40, so the error is 40 degrees the other way.
	const double initial = quat_angle(s.orientation_error());
	BOOST_CHECK_CLOSE(initial, 40.0 * pi / 180.0, 1e-6);
	const double tau_s = s.tau_ms() * 1e-3;
	s.update(0.05 + tau_s, world);
	BOOST_CHECK_CLOSE(quat_angle(s.orientation_error()), initial * std::exp(-1.0), 1e-6);
	// The drawn orientation moves monotonically toward the target.
	double previous = quat_angle(s.render().orientation * conjugate(about_y(40)));
	for (unsigned i = 1; i <= 20; ++i)
	{
		s.update(0.05 + tau_s + i * 0.01, world);
		const double remaining = quat_angle(s.render().orientation * conjugate(about_y(40)));
		BOOST_REQUIRE_LE(remaining, previous + 1e-12);
		previous = remaining;
	}
	BOOST_CHECK_SMALL(previous, 0.02);
}

BOOST_AUTO_TEST_CASE(axes_quaternion_round_trip)
{
	for (const double degrees : {0.0, 10.0, 90.0, 179.0, -135.0})
	{
		for (const smooth_vec3 axis : {smooth_vec3{0, 1, 0}, smooth_vec3{1, 0, 0}, smooth_vec3{0, 0, 1}, smooth_vec3{1, 2, 3}})
		{
			const auto q = quat_from_axis_angle(axis, degrees * pi / 180.0);
			const auto axes = axes_from_quat(q);
			// Orthonormal, right-handed.
			BOOST_CHECK_CLOSE(axes.right.length(), 1.0, 1e-9);
			BOOST_CHECK_SMALL(dot(axes.right, axes.up), 1e-9);
			BOOST_CHECK_SMALL(dot(axes.up, axes.forward), 1e-9);
			CHECK_VEC_CLOSE(cross(axes.right, axes.up), axes.forward, 1e-9);
			const auto back = quat_from_axes(axes);
			BOOST_CHECK_SMALL(quat_angle(back * conjugate(q)), 1e-6);
		}
	}
}

BOOST_AUTO_TEST_SUITE_END()

BOOST_AUTO_TEST_SUITE(impairment)

BOOST_AUTO_TEST_CASE(disabled_by_default)
{
	PacketImpairment p;
	BOOST_TEST(!p.get_config().enabled());
	const auto r = p.schedule(5.0);
	BOOST_REQUIRE(r);
	BOOST_TEST(*r == 5.0);
}

BOOST_AUTO_TEST_CASE(fixed_lag)
{
	PacketImpairment p({.lag_ms = 80, .jitter_ms = 0, .loss_percent = 0});
	for (unsigned i = 0; i != 100; ++i)
	{
		const auto r = p.schedule(i);
		BOOST_REQUIRE(r);
		BOOST_CHECK_CLOSE(*r, i + 0.080, 1e-9);
	}
}

BOOST_AUTO_TEST_CASE(jitter_is_bounded_and_can_reorder)
{
	PacketImpairment p({.lag_ms = 50, .jitter_ms = 40, .loss_percent = 0});
	bool reordered = false;
	double previous_release = -1;
	for (unsigned i = 0; i != 2000; ++i)
	{
		const double now = i * 0.01;
		const auto r = p.schedule(now);
		BOOST_REQUIRE(r);
		BOOST_REQUIRE_GE(*r, now + 0.010 - 1e-9);
		BOOST_REQUIRE_LE(*r, now + 0.090 + 1e-9);
		if (*r < previous_release)
			reordered = true;
		previous_release = *r;
	}
	BOOST_TEST(reordered);
}

BOOST_AUTO_TEST_CASE(jitter_never_delivers_early)
{
	PacketImpairment p({.lag_ms = 0, .jitter_ms = 100, .loss_percent = 0});
	for (unsigned i = 0; i != 2000; ++i)
	{
		const auto r = p.schedule(10.0);
		BOOST_REQUIRE(r);
		BOOST_REQUIRE_GE(*r, 10.0);
	}
}

BOOST_AUTO_TEST_CASE(loss)
{
	PacketImpairment all({.lag_ms = 0, .jitter_ms = 0, .loss_percent = 100});
	for (unsigned i = 0; i != 100; ++i)
		BOOST_TEST(!all.schedule(0));

	PacketImpairment third({.lag_ms = 0, .jitter_ms = 0, .loss_percent = 33});
	unsigned dropped = 0;
	constexpr unsigned n = 50000;
	for (unsigned i = 0; i != n; ++i)
		dropped += !third.schedule(0);
	BOOST_TEST(dropped > n * 0.31);
	BOOST_TEST(dropped < n * 0.35);
}

BOOST_AUTO_TEST_CASE(same_seed_same_sequence)
{
	const impairment_config c{.lag_ms = 30, .jitter_ms = 30, .loss_percent = 10};
	PacketImpairment a(c, 1234), b(c, 1234);
	for (unsigned i = 0; i != 100; ++i)
	{
		const auto x = a.schedule(i), y = b.schedule(i);
		BOOST_REQUIRE_EQUAL(x.has_value(), y.has_value());
		if (x)
			BOOST_REQUIRE_EQUAL(*x, *y);
	}
}

/* The whole path: a stream through lag, jitter and loss still leaves the
 * smoother consistent, and rejects whatever arrives out of order.
 */
BOOST_AUTO_TEST_CASE(smoother_survives_an_impaired_stream)
{
	PacketImpairment impair({.lag_ms = 60, .jitter_ms = 50, .loss_percent = 15}, 99);
	RemoteShipSmoother s;
	const plane_world world;
	struct pending
	{
		double release;
		smooth_sample sample;
	};
	std::vector<pending> queue;
	for (unsigned i = 0; i != 400; ++i)
	{
		const double sent = i * 0.05;
		if (const auto release = impair.schedule(sent))
			queue.push_back({*release, make_sample(static_cast<uint16_t>(i), i * 50, {i * 0.5, 0, 0}, {10, 0, 0})});
	}
	std::stable_sort(queue.begin(), queue.end(), [](const pending &a, const pending &b) { return a.release < b.release; });
	double last_x = -1;
	for (const auto &p : queue)
	{
		s.update(p.release, world);
		(void)s.on_packet(p.sample, p.release, world);
		// The drawn position never jumps by more than it could have moved.
		if (s.has_pose() && last_x >= 0)
			BOOST_REQUIRE_LT(std::abs(s.render().position.x - last_x), 20.0);
		last_x = s.render().position.x;
	}
	BOOST_TEST(s.stats().rejected > 0u);
	BOOST_TEST(s.stats().accepted > 100u);
	BOOST_TEST(s.stats().accepted + s.stats().rejected == queue.size());
	BOOST_TEST(s.jitter_ms() > 0.0);
}

BOOST_AUTO_TEST_CASE(smoothing_reduces_rms_jerk_near_a_wall)
{
	// Sample at 100 Hz and estimate jerk with the third finite difference.
	struct jerk_meter
	{
		std::array<smooth_vec3, 4> positions{};
		std::array<double, 4> angles{};
		unsigned frames{};
		double linear_squared{}, angular_squared{};

		void add(const smooth_pose &pose)
		{
			// The fixture rotates only around Y and stays within +/- pi.
			const auto angle = 2 * std::atan2(pose.orientation.y, pose.orientation.w);
			std::rotate(positions.begin(), positions.begin() + 1, positions.end());
			std::rotate(angles.begin(), angles.begin() + 1, angles.end());
			positions.back() = pose.position;
			angles.back() = angle;
			if (++frames < 4)
				return;
			const auto linear = (positions[3] - positions[0] - (positions[2] - positions[1]) * 3.0).length() * 1e6;
			const auto angular = (angles[3] - angles[0] - 3 * (angles[2] - angles[1])) * 1e6;
			linear_squared += linear * linear;
			angular_squared += angular * angular;
		}
	};

	for (const double jitter_ms : {30.0, 45.0, 60.0})
	{
		BOOST_TEST_CONTEXT("jitter amplitude " << jitter_ms << " ms")
		{
			PacketImpairment impairment({.lag_ms = 60, .jitter_ms = jitter_ms, .loss_percent = 3}, 99);
			RemoteShipSmoother smoother;
			const plane_world wall{5.0};
			unsigned wall_hits = 0;
			const auto trace = [&](const auto &from, const auto segment, const auto &to) {
				const auto result = wall(from, segment, to);
				wall_hits += result.hit_wall;
				return result;
			};
			struct event
			{
				double arrival;
				smooth_sample sample;
			};
			std::vector<event> arrivals;
			const auto pose_at = [](const unsigned sequence) {
				const auto t = sequence * 0.05;
				// Reverse just before the wall. A delayed reversal leaves the
				// predictor temporarily heading toward the wall.
				const auto approach = std::fmod(t + 0.025, 4.0) - 2.0;
				auto sample = make_sample(static_cast<uint16_t>(sequence), sequence * 50,
					{4.99 - 2 * std::abs(approach), t * 2, 0}, {approach < 0 ? 2.0 : -2.0, 2, 0},
					quat_from_axis_angle({0, 1, 0}, std::sin(t * 1.3)));
				sample.angular_velocity = {0, 1.3 * std::cos(t * 1.3), 0};
				return sample;
			};
			constexpr unsigned packets = 600;
			for (unsigned i = 0; i < packets; ++i)
				if (const auto arrival = impairment.schedule(i * 0.05))
					arrivals.push_back({*arrival, pose_at(i)});
			BOOST_REQUIRE_LT(arrivals.size(), packets);
			std::ranges::sort(arrivals, {}, &event::arrival);

			jerk_meter smooth, snap;
			smooth_pose raw{};
			auto next = arrivals.begin();
			for (unsigned frame = 0; frame < 3000; ++frame)
			{
				const auto time = frame * 0.01;
				while (next != arrivals.end() && next->arrival <= time)
				{
					const auto &sample = next->sample;
					if (smoother.on_packet(sample, next->arrival, trace) != smooth_packet_result::rejected)
						raw = {sample.position, sample.orientation, sample.segment};
					++next;
				}
				smoother.update(time, trace);
				if (frame < 100)
					continue;
				BOOST_REQUIRE_LT(smoother.render().position.x, wall.wall_x);
				BOOST_REQUIRE_LT(smoother.target().position.x, wall.wall_x);
				BOOST_REQUIRE_EQUAL(smoother.render().segment, raw.segment);
				smooth.add(smoother.render());
				snap.add(raw);
			}
			BOOST_TEST(wall_hits > 0u);
			const auto linear_rms_ratio = std::sqrt(smooth.linear_squared / snap.linear_squared);
			const auto angular_rms_ratio = std::sqrt(smooth.angular_squared / snap.angular_squared);
			BOOST_TEST_MESSAGE("RMS jerk ratios (position, orientation): " << linear_rms_ratio << ", " << angular_rms_ratio);
			BOOST_TEST(linear_rms_ratio < 0.65);
			BOOST_TEST(angular_rms_ratio < 0.65);
		}
	}
}

BOOST_AUTO_TEST_SUITE_END()
