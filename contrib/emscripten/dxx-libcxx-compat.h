/* Force-included into every translation unit of an Emscripten build.
 *
 * Emscripten's libc++ is built with _LIBCPP_ABI_VERSION 2, which makes
 * std::array and std::string_view iterators be __wrap_iter<T *> class types
 * instead of raw pointers.  Rebirth's code (valptridx, partial_range, array
 * accessors, PHYSFS and libpng wrappers) assumes that the iterators are plain
 * pointers, as they are with libstdc++.  These iterator typedefs are selected
 * only in headers, so selecting the pointer form here has no effect on
 * the prebuilt libc++.a.
 */
#pragma once
#include <version>
#undef _LIBCPP_ABI_USE_WRAP_ITER_IN_STD_ARRAY
#undef _LIBCPP_ABI_USE_WRAP_ITER_IN_STD_STRING_VIEW
