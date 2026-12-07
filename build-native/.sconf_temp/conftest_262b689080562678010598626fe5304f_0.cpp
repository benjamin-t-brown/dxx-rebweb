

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

#include <cstdint>
#include <png.h>

namespace {
struct d_screenshot
{
	png_struct *png_ptr;
	png_info *info_ptr = nullptr;
	static void png_error_cb(png_struct *, const char *) {}
	static void png_warn_cb(png_struct *, const char *) {}
	static void png_write_cb(png_struct *, uint8_t *, png_size_t) {}
	static void png_flush_cb(png_struct *) {}
};
}


#undef main	/* avoid -Dmain=SDL_main from libSDL (and, on some platforms, from libSDL2) */

int main(int argc,char**argv)
{
	(void)argc;(void)argv;

	d_screenshot ss;
	ss.png_ptr = png_create_write_struct(PNG_LIBPNG_VER_STRING, &ss, &d_screenshot::png_error_cb, &d_screenshot::png_warn_cb);
	png_set_write_fn(ss.png_ptr, &ss, &d_screenshot::png_write_cb, &d_screenshot::png_flush_cb);
	ss.info_ptr = png_create_info_struct(ss.png_ptr);
#ifdef PNG_tIME_SUPPORTED
	png_time pt;
	pt.year = 2018;
	pt.month = 1;
	pt.day = 1;
	pt.hour = 1;
	pt.minute = 1;
	pt.second = 1;
	png_set_tIME(ss.png_ptr, ss.info_ptr, &pt);
#endif
#if DXX_USE_OGL
	const auto color_type{PNG_COLOR_TYPE_RGB};
#else
	png_set_PLTE(ss.png_ptr, ss.info_ptr, reinterpret_cast<const png_color *>(&ss), 256 * 3);
	const auto color_type{PNG_COLOR_TYPE_PALETTE};
#endif
	png_set_IHDR(ss.png_ptr, ss.info_ptr, 1, 1, 8, color_type, PNG_INTERLACE_NONE, PNG_COMPRESSION_TYPE_BASE, PNG_FILTER_TYPE_BASE);
#ifdef PNG_TEXT_SUPPORTED
	png_text text_fields[1] = {};
	png_set_text(ss.png_ptr, ss.info_ptr, text_fields, 1);
#endif
	png_write_info(ss.png_ptr, ss.info_ptr);
	png_byte *row_pointers[1024]{};
	png_write_rows(ss.png_ptr, row_pointers, 1024);
	png_write_end(ss.png_ptr, ss.info_ptr);
	png_destroy_write_struct(&ss.png_ptr, &ss.info_ptr);

;
}

