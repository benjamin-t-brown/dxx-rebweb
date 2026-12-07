

/* This test is always false.  Use a non-trivial condition to
 * discourage external text scanners from recognizing that the block
 * is never compiled.  This is intended to encourage SCons to generate a new
 * test if any of the tools have changed their version identifier.
 */
#if 1 < -1
6b1124cb
// 'x86_64-w64-mingw32-g++' => 'x86_64-w64-mingw32-g++ (Rev5, Built by MSYS2 project) 16.1.0'
// 'x86_64-w64-mingw32-g++ -g -O2 -ftabstop=4 -Wall -Wformat=2 -Wextra -Wmissing-braces -Wmissing-include-dirs -Wuninitialized -Wundef -Wpointer-arith -Wcast-qual -Wmissing-declarations -Wvla -funsigned-char -fno-lto -mwindows -print-prog-name=as' => b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/as.exe'
// b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/as.exe' => 'GNU assembler (GNU Binutils) 2.46.1'
// 'x86_64-w64-mingw32-g++ -g -O2 -ftabstop=4 -Wall -Wformat=2 -Wextra -Wmissing-braces -Wmissing-include-dirs -Wuninitialized -Wundef -Wpointer-arith -Wcast-qual -Wmissing-declarations -Wvla -funsigned-char -fno-lto -mwindows -print-prog-name=ld' => b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/ld.exe'
// b'C:/progs/msys2/ucrt64/bin/../lib/gcc/x86_64-w64-mingw32/16.1.0/../../../../x86_64-w64-mingw32/bin/ld.exe' => 'GNU ld (GNU Binutils) 2.46.1'

#endif

#define DXX_WORDS_BIGENDIAN 0
#define DXX_WORDS_NEED_ALIGNMENT 0
#define DXX_USE_OGL 1
#define DXX_USE_OGLES 0
#define DXX_USE_OGLES2 0
#define DXX_USE_DEBUG_MEMORY_ALLOCATOR 0
#define DXX_USE_EDITOR 0
#define DXX_USE_IPv6 1
#define DXX_USE_STEREOSCOPIC_RENDER 0
#define DXX_USE_MULTIPLAYER 1
#define DXX_USE_UDP 1
#define DXX_USE_TRACKER 1
#define _WIN32_WINNT 1536
#define DXX_USE_SDLIMAGE 1
#define DXX_USE_SDLMIXER 1
#define dxx_compiler_attribute_error(M) __attribute__((__error__(M)))
#define dxx_compiler_attribute_always_inline() [[gnu::always_inline]]
#define dxx_compiler_attribute_cold [[gnu::cold]]
#define dxx_compiler_attribute_format_arg(A) __attribute__((format_arg(A)))
#define dxx_compiler_attribute_format_printf(A,B) __attribute__((format(printf,A,B)))
#define dxx_compiler_attribute_nonnull(...) __attribute__((nonnull __VA_ARGS__))
#define dxx_compiler_attribute_used __attribute__((used))
#define dxx_compiler_attribute_unused __attribute__((unused))
#define DXX_HAVE_POISON_OVERWRITE 0
#define DXX_HAVE_POISON_VALGRIND 0
#define DXX_HAVE_POISON 0


#ifdef WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <sys/types.h>
#include <sys/socket.h>
#include <netdb.h>
#endif


#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;

	addrinfo *res = nullptr;
	addrinfo hints{};
#ifdef AI_NUMERICSERV
	/* Test that it is defined to a term that can be used with bit-or */
	hints.ai_flags |= AI_NUMERICSERV;
#endif
#if DXX_USE_IPv6
	hints.ai_flags |= AI_V4MAPPED | AI_ALL;
#endif
	int i = getaddrinfo("", "", &hints, &res);
	(void)i;
	freeaddrinfo(res);
	return 0;

;
}

