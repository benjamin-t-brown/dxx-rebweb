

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


/*
 * Begin `timekeeping.i` from gcc bug #72785, comment #0.  This block
 * provokes gcc-7 into generating a call to ____ilog2_NaN, which then
 * fails to link when ____ilog2_NaN is intentionally undefined.
 *
 * Older versions of gcc declare the expression to be false in
 * this case, and do not generate the call to ____ilog2_NaN.  This looks
 * fragile since b is provably non-zero (`b` = `a` if `a` is not zero,
 * else = `c` = `1`, so `b` is non-zero regardless of the path used in
 * the ternary operator), but the specific non-zero value is not
 * provable.  However, this matches the testcase posted in gcc's
 * Bugzilla and produces the desired results on each of gcc-5 (enable),
 * gcc-6 (enable), and gcc-7 (disable).
 */
int a, b;
int ____ilog2_NaN();
static void by(void) {
	int c = 1;
	b = a ?: c;
	__builtin_constant_p(b) ? b ? ____ilog2_NaN() : 0 : 0;
}
/*
 * End `timekeeping.i`.
 */
int c(int);
static int x(int y){
	return __builtin_constant_p(y) ? 1 : c(y);
}


#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;

	/*
	** Tell the compiler not to make any assumptions about the value of
	** `a`.  In LTO mode, the compiler would otherwise prove that it
	** knows there are no writes to `a` and therefore prove that `a`
	** must be zero.  That proof then causes it to compile `by()` as:
	**
	**		b = 0 ? 0 : 1;
	**		__builtin_constant_p(1) ? 1 ? ____ilog2_NaN() : 0 : 0;
	**
	** That then generates a reference to the intentionally undefined
	** ____ilog2_NaN, causing the test to report failure.  Prevent this
	** by telling the compiler that it cannot prove the value of `a`,
	** forcing it not to propagate a zero `a` into `by()`.
	**/
	asm("" : "=rm" (a));
	by();
	return x(1) + x(2);

;
}

