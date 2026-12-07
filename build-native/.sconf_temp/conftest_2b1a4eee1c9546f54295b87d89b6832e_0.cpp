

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




#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;

;
}

