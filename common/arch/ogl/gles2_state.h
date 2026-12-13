/*
 * This file is part of the DXX-Rebirth project <https://github.com/dxx-rebirth/dxx-rebirth/>.
 * It is copyright by its individual contributors, as recorded in the
 * project's Git history.  See COPYING.txt at the top level for license
 * terms and a link to the Git history.
 */

/* OpenGL ES 2.0 / WebGL 1.0 renderer state.
 *
 * OpenGL ES 2.0 has no fixed-function pipeline, no matrix stack, no client
 * side vertex arrays and no alpha test.  This module provides the minimum
 * replacement that the renderer needs:
 *
 * - two GLSL ES 1.00 programs (textured and untextured),
 * - a small matrix stack for the projection and modelview matrices,
 * - streaming vertex buffers that take the place of client arrays.
 *
 * The renderer keeps the call structure of the fixed-function code.  The
 * compatibility macros at the end of this file map the fixed-function entry
 * points that the draw functions use onto this module.
 */

#pragma once

#include "dxxsconf.h"

#if DXX_USE_OGLES2

#include <GLES2/gl2.h>

/* Legacy enumerants that GLES2/gl2.h does not define.  They are only used
 * as selectors for the functions below and are never passed to GL.
 */
#ifndef GL_MODELVIEW
#define GL_MODELVIEW	0x1700
#endif
#ifndef GL_PROJECTION
#define GL_PROJECTION	0x1701
#endif
#ifndef GL_VERTEX_ARRAY
#define GL_VERTEX_ARRAY	0x8074
#endif
#ifndef GL_COLOR_ARRAY
#define GL_COLOR_ARRAY	0x8076
#endif
#ifndef GL_TEXTURE_COORD_ARRAY
#define GL_TEXTURE_COORD_ARRAY	0x8078
#endif

namespace dcx {

namespace gles2 {

/* Initialize the renderer for the current GL context.  Requires a current
 * GL context.  Safe to call more than once.
 */
void init();
void shutdown();
#ifdef __EMSCRIPTEN__
/* Advance the streaming buffer pool at the presentation boundary. */
void finish_frame();
#endif

/* Matrix stack.  `matrix_mode` selects the projection or modelview stack.
 * The transform functions post-multiply the top of the selected stack, as
 * the fixed-function equivalents do.
 */
void matrix_mode(GLenum mode);
void load_identity();
void load_matrix(const GLfloat *m);
void push_matrix();
void pop_matrix();
void translate(GLfloat x, GLfloat y, GLfloat z);
void scale(GLfloat x, GLfloat y, GLfloat z);
void ortho(double left, double right, double bottom, double top, double near_plane, double far_plane);
void frustum(double left, double right, double bottom, double top, double near_plane, double far_plane);
void perspective(double fovy_degrees, double aspect, double near_plane, double far_plane);

/* Fragment state */
void enable_TEXTURE_2D();
void disable_TEXTURE_2D();
/* Fragments with alpha below the threshold are discarded.  A threshold of
 * zero disables the test.
 */
void set_alpha_threshold(float threshold);
/* Constant color used while the color array is disabled */
void set_color(GLfloat r, GLfloat g, GLfloat b, GLfloat a);
void set_point_size(GLfloat size);

/* Vertex array state.  Only tightly packed GL_FLOAT arrays are supported.
 * The data is copied to the streaming buffer by `draw_arrays`, so the
 * pointers must remain valid until the draw call returns.
 */
void enable_client_state(GLenum array);
void disable_client_state(GLenum array);
void vertex_pointer(GLint size, GLenum type, GLsizei stride, const void *pointer);
void color_pointer(GLint size, GLenum type, GLsizei stride, const void *pointer);
void texcoord_pointer(GLint size, GLenum type, GLsizei stride, const void *pointer);
void draw_arrays(GLenum mode, GLint first, GLsizei count);

/* Report any pending GL error to the console.  Intended for debug builds. */
void check_errors(const char *where);

}

}

#ifndef DXX_GLES2_NO_COMPAT_MACROS
#define glMatrixMode(M)	::dcx::gles2::matrix_mode(M)
#define glLoadIdentity()	::dcx::gles2::load_identity()
#define glLoadMatrixf(M)	::dcx::gles2::load_matrix(M)
#define glPushMatrix()	::dcx::gles2::push_matrix()
#define glPopMatrix()	::dcx::gles2::pop_matrix()
#define glTranslatef(X,Y,Z)	::dcx::gles2::translate(X, Y, Z)
#define glScalef(X,Y,Z)	::dcx::gles2::scale(X, Y, Z)
#define glOrthof(L,R,B,T,N,F)	::dcx::gles2::ortho(L, R, B, T, N, F)
#define glFrustumf(L,R,B,T,N,F)	::dcx::gles2::frustum(L, R, B, T, N, F)
#define glColor4f(R,G,B,A)	::dcx::gles2::set_color(R, G, B, A)
#define glPointSize(S)	::dcx::gles2::set_point_size(S)
#define glEnableClientState(A)	::dcx::gles2::enable_client_state(A)
#define glDisableClientState(A)	::dcx::gles2::disable_client_state(A)
#define glVertexPointer(N,T,S,P)	::dcx::gles2::vertex_pointer(N, T, S, P)
#define glColorPointer(N,T,S,P)	::dcx::gles2::color_pointer(N, T, S, P)
#define glTexCoordPointer(N,T,S,P)	::dcx::gles2::texcoord_pointer(N, T, S, P)
#define glDrawArrays(M,F,C)	::dcx::gles2::draw_arrays(M, F, C)
#endif

#endif
