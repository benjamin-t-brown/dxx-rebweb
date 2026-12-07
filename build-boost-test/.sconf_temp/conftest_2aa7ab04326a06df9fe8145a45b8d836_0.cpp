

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


static_assert(false||false, "global");
struct A
{
	static const bool value = false||false;
	static_assert(false||false, "class literal");
	static_assert(A::value, "class static");
	A()
	{
		static_assert(false||false, "constructor literal");
		static_assert(value, "constructor static");
	}
};
template <typename>
struct B
{
	static const bool value = false||false;
	static_assert(false||false, "template class literal");
	static_assert(value, "template class static");
	B(A a)
	{
		static_assert(false||false, "constructor literal");
		static_assert(value, "constructor self static");
		static_assert(A::value, "constructor static");
		static_assert(a.value, "constructor member");
	}
	template <typename R>
		B(B<R> &&)
		{
			static_assert(false||false, "template constructor literal");
			static_assert(value, "template constructor self static");
			static_assert(B<R>::value, "template constructor static");
		}
};
template <typename T>
static void f(B<T> b)
{
	static_assert(false||false, "template function literal");
	static_assert(B<T>::value, "template function static");
	static_assert(b.value, "template function member");
}
void f(A a);
void f(A a)
{
	static_assert(false||false, "function literal");
	static_assert(A::value, "function static");
	static_assert(a.value, "function member");
	f(B<long>(B<int>(a)));
}


#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;
f(A());
;
}

