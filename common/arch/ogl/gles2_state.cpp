/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/* OpenGL ES 2.0 / WebGL 1.0 renderer state.  See gles2_state.h. */

#include "dxxsconf.h"

#if DXX_USE_OGLES2

#define DXX_GLES2_NO_COMPAT_MACROS
#include "common/arch/ogl/gles2_state.h"

#include <array>
#include <cassert>
#include <cmath>
#include <cstring>
#include <stdexcept>
#include <vector>

#include "console.h"
#include "dsx-ns.h"

namespace dcx {

namespace gles2 {

namespace {

constexpr GLuint attrib_pos{0};
constexpr GLuint attrib_color{1};
constexpr GLuint attrib_uv{2};

constexpr char vertex_shader_source[] =
	"attribute vec3 a_pos;\n"
	"attribute vec4 a_color;\n"
	"attribute vec2 a_uv;\n"
	"uniform mat4 u_mvp;\n"
	"uniform float u_point_size;\n"
	"varying vec4 v_color;\n"
	"varying vec2 v_uv;\n"
	"void main()\n"
	"{\n"
	"	gl_Position = u_mvp * vec4(a_pos, 1.0);\n"
	"	gl_PointSize = u_point_size;\n"
	"	v_color = a_color;\n"
	"	v_uv = a_uv;\n"
	"}\n";

#define DXX_GLES2_FRAGMENT_PRECISION \
	"#ifdef GL_FRAGMENT_PRECISION_HIGH\n" \
	"precision highp float;\n" \
	"#else\n" \
	"precision mediump float;\n" \
	"#endif\n"

constexpr char fragment_shader_textured_source[] =
	DXX_GLES2_FRAGMENT_PRECISION
	"uniform sampler2D u_tex;\n"
	"uniform float u_alpha_threshold;\n"
	"varying vec4 v_color;\n"
	"varying vec2 v_uv;\n"
	"void main()\n"
	"{\n"
	"	vec4 c = texture2D(u_tex, v_uv) * v_color;\n"
	"	if (c.a < u_alpha_threshold)\n"
	"		discard;\n"
	"	gl_FragColor = c;\n"
	"}\n";

constexpr char fragment_shader_color_source[] =
	DXX_GLES2_FRAGMENT_PRECISION
	"uniform float u_alpha_threshold;\n"
	"varying vec4 v_color;\n"
	"void main()\n"
	"{\n"
	"	vec4 c = v_color;\n"
	"	if (c.a < u_alpha_threshold)\n"
	"		discard;\n"
	"	gl_FragColor = c;\n"
	"}\n";

struct mat4
{
	/* column-major, as expected by glUniformMatrix4fv */
	std::array<GLfloat, 16> m;
	static constexpr mat4 identity()
	{
		return {{{
			1, 0, 0, 0,
			0, 1, 0, 0,
			0, 0, 1, 0,
			0, 0, 0, 1,
		}}};
	}
};

static mat4 operator*(const mat4 &a, const mat4 &b)
{
	mat4 r;
	for (unsigned col = 0; col != 4; ++col)
		for (unsigned row = 0; row != 4; ++row)
		{
			GLfloat sum{0};
			for (unsigned k = 0; k != 4; ++k)
				sum += a.m[k * 4 + row] * b.m[col * 4 + k];
			r.m[col * 4 + row] = sum;
		}
	return r;
}

struct matrix_stack
{
	static constexpr unsigned max_depth{8};
	std::array<mat4, max_depth> stack{{mat4::identity()}};
	unsigned depth{0};
	mat4 &top()
	{
		return stack[depth];
	}
};

struct program_state
{
	GLuint program{0};
	GLint u_mvp{-1};
	GLint u_alpha_threshold{-1};
	GLint u_point_size{-1};
	/* Values most recently sent to this program, so that unchanged state
	 * is not uploaded again.
	 */
	bool mvp_valid{false};
	bool alpha_valid{false};
	bool point_size_valid{false};
};

struct client_array
{
	bool enabled{false};
	GLint size{0};
	const GLfloat *pointer{nullptr};
};

#ifdef __EMSCRIPTEN__
constexpr std::size_t vbo_pool_size{1024};
#else
// Keep the streaming ring on native GLES2. The upload stall was measured on WebGL.
constexpr GLsizeiptr vbo_capacity{1u << 20};
#endif

struct renderer_state
{
	bool initialized{false};
	std::array<program_state, 2> programs;
	/* programs[0] is untextured, programs[1] is textured */
#ifdef __EMSCRIPTEN__
	std::vector<GLuint> vbo_pool;
	std::size_t next_vbo{0};
	std::size_t frame_uploads{0};
	std::size_t previous_frame_uploads{0};
#else
	GLuint vbo{0};
	GLsizeiptr vbo_offset{0};
#endif
	GLuint current_program{0};
	std::array<matrix_stack, 2> matrices;
	matrix_stack *current_matrix{&matrices[0]};
	mat4 mvp;
	bool texture_enabled{false};
	float alpha_threshold{0};
	GLfloat point_size{1};
	std::array<GLfloat, 4> color{{1, 1, 1, 1}};
	client_array vertex, color_array, texcoord;
	std::array<bool, 3> attrib_enabled{};
	std::vector<GLfloat> scratch;
};

renderer_state g_state;

#ifdef __EMSCRIPTEN__
static GLuint next_streaming_vbo(renderer_state &s)
{
	auto &pool = s.vbo_pool;
	// The previous and current frame occupy the slots immediately behind the
	// cursor. Grow at the cursor if advancing would overwrite either frame.
	if (s.previous_frame_uploads + s.frame_uploads == pool.size()) [[unlikely]]
		pool.insert(pool.begin() + s.next_vbo, vbo_pool_size, 0);
	auto &vbo = pool[s.next_vbo];
	if (!vbo)
		glGenBuffers(1, &vbo);
	if (++s.next_vbo == pool.size())
		s.next_vbo = 0;
	++s.frame_uploads;
	return vbo;
}
#endif

[[nodiscard]]
static matrix_stack &matrix_for_mode(const GLenum mode)
{
	return g_state.matrices[mode == GL_PROJECTION ? 0 : 1];
}

static void invalidate_mvp()
{
	for (auto &p : g_state.programs)
		p.mvp_valid = false;
}

static GLuint compile_shader(const GLenum type, const char *const source)
{
	const auto shader = glCreateShader(type);
	glShaderSource(shader, 1, &source, nullptr);
	glCompileShader(shader);
	GLint status{0};
	glGetShaderiv(shader, GL_COMPILE_STATUS, &status);
	if (!status)
	{
		std::array<char, 1024> log;
		log[0] = 0;
		glGetShaderInfoLog(shader, log.size(), nullptr, log.data());
		con_printf(CON_URGENT, "DXX-Rebirth: GLES2: shader compilation failed: %s", log.data());
		glDeleteShader(shader);
		throw std::runtime_error("GLES2 shader compilation failed");
	}
	return shader;
}

static void build_program(program_state &ps, const GLuint vertex_shader, const char *const fragment_source, const bool textured)
{
	const auto fragment_shader = compile_shader(GL_FRAGMENT_SHADER, fragment_source);
	const auto program = glCreateProgram();
	glAttachShader(program, vertex_shader);
	glAttachShader(program, fragment_shader);
	glBindAttribLocation(program, attrib_pos, "a_pos");
	glBindAttribLocation(program, attrib_color, "a_color");
	glBindAttribLocation(program, attrib_uv, "a_uv");
	glLinkProgram(program);
	/* The shader objects are kept alive by the program after this point. */
	glDeleteShader(fragment_shader);
	GLint status{0};
	glGetProgramiv(program, GL_LINK_STATUS, &status);
	if (!status)
	{
		std::array<char, 1024> log;
		log[0] = 0;
		glGetProgramInfoLog(program, log.size(), nullptr, log.data());
		con_printf(CON_URGENT, "DXX-Rebirth: GLES2: program link failed: %s", log.data());
		glDeleteProgram(program);
		throw std::runtime_error("GLES2 program link failed");
	}
	ps = {};
	ps.program = program;
	ps.u_mvp = glGetUniformLocation(program, "u_mvp");
	ps.u_alpha_threshold = glGetUniformLocation(program, "u_alpha_threshold");
	ps.u_point_size = glGetUniformLocation(program, "u_point_size");
	if (textured)
	{
		/* The renderer only ever samples texture unit 0. */
		glUseProgram(program);
		glUniform1i(glGetUniformLocation(program, "u_tex"), 0);
		g_state.current_program = program;
	}
}

static void set_attrib_enabled(const GLuint index, const bool enable)
{
	auto &current = g_state.attrib_enabled[index];
	if (current == enable)
		return;
	current = enable;
	if (enable)
		glEnableVertexAttribArray(index);
	else
		glDisableVertexAttribArray(index);
}

static void select_program(program_state &ps)
{
	if (g_state.current_program != ps.program)
	{
		g_state.current_program = ps.program;
		glUseProgram(ps.program);
	}
	if (!ps.mvp_valid)
	{
		ps.mvp_valid = true;
		glUniformMatrix4fv(ps.u_mvp, 1, GL_FALSE, g_state.mvp.m.data());
	}
	if (!ps.alpha_valid)
	{
		ps.alpha_valid = true;
		glUniform1f(ps.u_alpha_threshold, g_state.alpha_threshold);
	}
	if (!ps.point_size_valid)
	{
		ps.point_size_valid = true;
		glUniform1f(ps.u_point_size, g_state.point_size);
	}
}

static void update_mvp()
{
	g_state.mvp = g_state.matrices[0].top() * g_state.matrices[1].top();
	invalidate_mvp();
}

static void set_pointer(client_array &a, const GLint size, const GLenum type, const GLsizei stride, const void *const pointer)
{
	assert(type == GL_FLOAT);
	assert(stride == 0);
	static_cast<void>(type);
	static_cast<void>(stride);
	a.size = size;
	a.pointer = static_cast<const GLfloat *>(pointer);
}

static client_array *array_for(const GLenum array)
{
	switch (array)
	{
		case GL_VERTEX_ARRAY:
			return &g_state.vertex;
		case GL_COLOR_ARRAY:
			return &g_state.color_array;
		case GL_TEXTURE_COORD_ARRAY:
			return &g_state.texcoord;
		default:
			return nullptr;
	}
}

static void post_multiply(const mat4 &m)
{
	auto &top = g_state.current_matrix->top();
	top = top * m;
	update_mvp();
}

}

void init()
{
	auto &s = g_state;
	if (s.initialized)
		return;
	const auto vertex_shader = compile_shader(GL_VERTEX_SHADER, vertex_shader_source);
	build_program(s.programs[0], vertex_shader, fragment_shader_color_source, false);
	build_program(s.programs[1], vertex_shader, fragment_shader_textured_source, true);
	glDeleteShader(vertex_shader);
#ifndef __EMSCRIPTEN__
	glGenBuffers(1, &s.vbo);
	glBindBuffer(GL_ARRAY_BUFFER, s.vbo);
	glBufferData(GL_ARRAY_BUFFER, vbo_capacity, nullptr, GL_STREAM_DRAW);
	s.vbo_offset = 0;
#endif
	s.matrices = {};
	for (auto &m : s.matrices)
		m.stack[0] = mat4::identity();
	s.current_matrix = &s.matrices[0];
	update_mvp();
	s.initialized = true;
	/* Texture rows are not padded to a multiple of 4 bytes in the buffers
	 * that the renderer builds.
	 */
	glPixelStorei(GL_UNPACK_ALIGNMENT, 1);
}

void shutdown()
{
	auto &s = g_state;
	if (!s.initialized)
		return;
	for (auto &p : s.programs)
		glDeleteProgram(p.program);
#ifdef __EMSCRIPTEN__
	if (!s.vbo_pool.empty())
		glDeleteBuffers(static_cast<GLsizei>(s.vbo_pool.size()), s.vbo_pool.data());
#else
	glDeleteBuffers(1, &s.vbo);
#endif
	s = {};
	/* The default member initializer of `current_matrix` refers to the
	 * temporary that was assigned from, so repoint it.
	 */
	s.current_matrix = &s.matrices[0];
}

#ifdef __EMSCRIPTEN__
void finish_frame()
{
	g_state.previous_frame_uploads = g_state.frame_uploads;
	g_state.frame_uploads = 0;
}
#endif

void matrix_mode(const GLenum mode)
{
	g_state.current_matrix = &matrix_for_mode(mode);
}

void load_identity()
{
	g_state.current_matrix->top() = mat4::identity();
	update_mvp();
}

void load_matrix(const GLfloat *const m)
{
	std::memcpy(g_state.current_matrix->top().m.data(), m, sizeof(GLfloat) * 16);
	update_mvp();
}

void push_matrix()
{
	auto &ms = *g_state.current_matrix;
	assert(ms.depth + 1 < ms.max_depth);
	if (ms.depth + 1 >= ms.max_depth) [[unlikely]]
		return;
	ms.stack[ms.depth + 1] = ms.stack[ms.depth];
	++ms.depth;
}

void pop_matrix()
{
	auto &ms = *g_state.current_matrix;
	assert(ms.depth);
	if (!ms.depth) [[unlikely]]
		return;
	--ms.depth;
	update_mvp();
}

void translate(const GLfloat x, const GLfloat y, const GLfloat z)
{
	auto m = mat4::identity();
	m.m[12] = x;
	m.m[13] = y;
	m.m[14] = z;
	post_multiply(m);
}

void scale(const GLfloat x, const GLfloat y, const GLfloat z)
{
	auto m = mat4::identity();
	m.m[0] = x;
	m.m[5] = y;
	m.m[10] = z;
	post_multiply(m);
}

void ortho(const double left, const double right, const double bottom, const double top, const double near_plane, const double far_plane)
{
	auto m = mat4::identity();
	m.m[0] = static_cast<GLfloat>(2.0 / (right - left));
	m.m[5] = static_cast<GLfloat>(2.0 / (top - bottom));
	m.m[10] = static_cast<GLfloat>(-2.0 / (far_plane - near_plane));
	m.m[12] = static_cast<GLfloat>(-(right + left) / (right - left));
	m.m[13] = static_cast<GLfloat>(-(top + bottom) / (top - bottom));
	m.m[14] = static_cast<GLfloat>(-(far_plane + near_plane) / (far_plane - near_plane));
	post_multiply(m);
}

void frustum(const double left, const double right, const double bottom, const double top, const double near_plane, const double far_plane)
{
	mat4 m{};
	m.m[0] = static_cast<GLfloat>(2.0 * near_plane / (right - left));
	m.m[5] = static_cast<GLfloat>(2.0 * near_plane / (top - bottom));
	m.m[8] = static_cast<GLfloat>((right + left) / (right - left));
	m.m[9] = static_cast<GLfloat>((top + bottom) / (top - bottom));
	m.m[10] = static_cast<GLfloat>(-(far_plane + near_plane) / (far_plane - near_plane));
	m.m[11] = -1;
	m.m[14] = static_cast<GLfloat>(-2.0 * far_plane * near_plane / (far_plane - near_plane));
	post_multiply(m);
}

void perspective(const double fovy_degrees, const double aspect, const double near_plane, const double far_plane)
{
	constexpr double pi{3.14159265358979323846};
	const double ymax = near_plane * std::tan(fovy_degrees * pi / 360.0);
	const double xmax = ymax * aspect;
	frustum(-xmax, xmax, -ymax, ymax, near_plane, far_plane);
}

void enable_TEXTURE_2D()
{
	g_state.texture_enabled = true;
}

void disable_TEXTURE_2D()
{
	g_state.texture_enabled = false;
}

void set_alpha_threshold(const float threshold)
{
	if (g_state.alpha_threshold == threshold)
		return;
	g_state.alpha_threshold = threshold;
	for (auto &p : g_state.programs)
		p.alpha_valid = false;
}

void set_color(const GLfloat r, const GLfloat g, const GLfloat b, const GLfloat a)
{
	g_state.color = {{r, g, b, a}};
}

void set_point_size(const GLfloat size)
{
	if (g_state.point_size == size)
		return;
	g_state.point_size = size;
	for (auto &p : g_state.programs)
		p.point_size_valid = false;
}

void enable_client_state(const GLenum array)
{
	if (const auto a = array_for(array))
		a->enabled = true;
}

void disable_client_state(const GLenum array)
{
	if (const auto a = array_for(array))
		a->enabled = false;
}

void vertex_pointer(const GLint size, const GLenum type, const GLsizei stride, const void *const pointer)
{
	set_pointer(g_state.vertex, size, type, stride, pointer);
}

void color_pointer(const GLint size, const GLenum type, const GLsizei stride, const void *const pointer)
{
	set_pointer(g_state.color_array, size, type, stride, pointer);
}

void texcoord_pointer(const GLint size, const GLenum type, const GLsizei stride, const void *const pointer)
{
	set_pointer(g_state.texcoord, size, type, stride, pointer);
}

void draw_arrays(const GLenum mode, const GLint first, const GLsizei count)
{
	auto &s = g_state;
	if (count <= 0 || !s.vertex.enabled || !s.vertex.pointer) [[unlikely]]
		return;
	const bool use_color_array = s.color_array.enabled && s.color_array.pointer;
	const bool textured = s.texture_enabled && s.texcoord.enabled && s.texcoord.pointer;
	select_program(s.programs[textured ? 1 : 0]);

	/* Interleave the enabled arrays into one buffer: position, color, uv. */
	const unsigned pos_size = s.vertex.size;
	const unsigned color_size = use_color_array ? s.color_array.size : 0;
	const unsigned uv_size = textured ? s.texcoord.size : 0;
	const unsigned floats_per_vertex = pos_size + color_size + uv_size;
	const unsigned ucount = count;
	const unsigned ufirst = first;
	auto &scratch = s.scratch;
	scratch.resize(static_cast<std::size_t>(floats_per_vertex) * ucount);
	auto out = scratch.data();
	for (unsigned i = 0; i != ucount; ++i)
	{
		const auto v = &s.vertex.pointer[(ufirst + i) * pos_size];
		for (unsigned j = 0; j != pos_size; ++j)
			*out++ = v[j];
		if (use_color_array)
		{
			const auto c = &s.color_array.pointer[(ufirst + i) * color_size];
			for (unsigned j = 0; j != color_size; ++j)
				*out++ = c[j];
		}
		if (textured)
		{
			const auto t = &s.texcoord.pointer[(ufirst + i) * uv_size];
			for (unsigned j = 0; j != uv_size; ++j)
				*out++ = t[j];
		}
	}

	const GLsizeiptr bytes = scratch.size() * sizeof(GLfloat);
#ifdef __EMSCRIPTEN__
	// Updating a shared buffer that WebGL is still reading stalls on Adreno.
	glBindBuffer(GL_ARRAY_BUFFER, next_streaming_vbo(s));
	glBufferData(GL_ARRAY_BUFFER, bytes, scratch.data(), GL_STREAM_DRAW);
	std::size_t offset = 0;
#else
	glBindBuffer(GL_ARRAY_BUFFER, s.vbo);
	if (s.vbo_offset + bytes > vbo_capacity)
	{
		/* Orphan the buffer so that the driver need not wait for draws that
		 * are still reading the old storage.
		 */
		glBufferData(GL_ARRAY_BUFFER, vbo_capacity, nullptr, GL_STREAM_DRAW);
		s.vbo_offset = 0;
	}
	glBufferSubData(GL_ARRAY_BUFFER, s.vbo_offset, bytes, scratch.data());
	auto offset = static_cast<std::size_t>(s.vbo_offset);
#endif

	const GLsizei stride = floats_per_vertex * sizeof(GLfloat);
	glVertexAttribPointer(attrib_pos, pos_size, GL_FLOAT, GL_FALSE, stride, reinterpret_cast<const void *>(offset));
	set_attrib_enabled(attrib_pos, true);
	offset += pos_size * sizeof(GLfloat);
	if (use_color_array)
	{
		glVertexAttribPointer(attrib_color, color_size, GL_FLOAT, GL_FALSE, stride, reinterpret_cast<const void *>(offset));
		set_attrib_enabled(attrib_color, true);
		offset += color_size * sizeof(GLfloat);
	}
	else
	{
		set_attrib_enabled(attrib_color, false);
		glVertexAttrib4f(attrib_color, s.color[0], s.color[1], s.color[2], s.color[3]);
	}
	if (textured)
	{
		glVertexAttribPointer(attrib_uv, uv_size, GL_FLOAT, GL_FALSE, stride, reinterpret_cast<const void *>(offset));
		set_attrib_enabled(attrib_uv, true);
	}
	else
		set_attrib_enabled(attrib_uv, false);

	glDrawArrays(mode, 0, count);
#ifndef __EMSCRIPTEN__
	s.vbo_offset += bytes;
#endif
}

void check_errors(const char *const where)
{
	for (unsigned i = 0; i != 8; ++i)
	{
		const auto e = glGetError();
		if (e == GL_NO_ERROR)
			return;
		con_printf(CON_URGENT, "DXX-Rebirth: GLES2: GL error 0x%x at %s", e, where);
	}
}

}

}

#endif
