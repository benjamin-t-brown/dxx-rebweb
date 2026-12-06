#!/usr/bin/env python3
"""Extract the rotating Mega Missile / Earthshaker Missile vclip frames from
retail Descent 2 data (GROUPA.PIG + groupa.256 in DESCENT2.HOG) into looping
transparent GIFs used as the D1X / D2X web launch-screen icons.

Usage: extract_launch_gifs.py [d2x-rebirth-dir] [output-dir]
Requires Pillow.
"""
import os
import struct
import sys

from PIL import Image

BM_FLAG_RLE = 8
BM_FLAG_RLE_BIG = 32
DBM_FLAG_ABM = 64
DBM_FLAG_LARGE = 128
TRANSPARENT = 255
FRAME_MS = 70  # ~15 fps vclip rotation

here = os.path.dirname(os.path.abspath(__file__))
game_dir = sys.argv[1] if len(sys.argv) > 1 else 'C:/Games/d2x-rebirth'
out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(here, 'assets')

TARGETS = (('mmissile', 'd1-mega-missile.gif'), ('erthshkr', 'd2-earthshaker.gif'))


def find_file(directory, name):
    for f in os.listdir(directory):
        if f.lower() == name.lower():
            return os.path.join(directory, f)
    raise FileNotFoundError(name)


def read_palette(hog_path, name='groupa.256'):
    with open(hog_path, 'rb') as f:
        if f.read(3) != b'DHF':
            raise ValueError('not a HOG file')
        while True:
            hdr = f.read(17)
            if len(hdr) < 17:
                raise KeyError(name)
            fname = hdr[:13].split(b'\0')[0].decode('latin1').lower()
            size, = struct.unpack('<I', hdr[13:])
            if fname == name:
                raw = f.read(size)
                break
            f.seek(size, 1)
    pal = []
    for v in raw[:768]:
        v &= 63
        pal.append(v * 4 + (v >> 4))
    return pal


def rle_decode(data, w, h, big):
    # data: row-size table (1 or 2 bytes per row) followed by RLE rows
    pos = h * (2 if big else 1)
    out = bytearray()
    for _ in range(h):
        row = bytearray()
        while len(row) < w:
            c = data[pos]
            pos += 1
            if (c & 0xe0) == 0xe0:
                count = c & 0x1f
                if count == 0:
                    break
                row += bytes([data[pos]]) * count
                pos += 1
            else:
                row.append(c)
        if len(row) != w:
            raise ValueError('RLE row length mismatch')
        out += row
        if data[pos] == 0xe0:  # end-of-row marker
            pos += 1
    return bytes(out)


def read_pig(path):
    with open(path, 'rb') as f:
        blob = f.read()
    ident, ver, n = struct.unpack_from('<3I', blob, 0)
    if ver != 2:
        raise ValueError('unsupported PIG version %d' % ver)
    data_start = 12 + n * 18
    bitmaps = {}
    for i in range(n):
        name, dflags, wl, hl, whx, flags, avg, off = struct.unpack_from('<8sBBBBBBi', blob, 12 + i * 18)
        name = name.split(b'\0')[0].decode('latin1').lower()
        w = wl + ((whx & 0x0f) << 8)
        h = hl + ((whx & 0xf0) << 4)
        if dflags & DBM_FLAG_ABM:
            name = '%s#%d' % (name, dflags & 63)
        p = data_start + off
        if flags & BM_FLAG_RLE:
            size, = struct.unpack_from('<I', blob, p)
            px = rle_decode(blob[p + 4:p + size], w, h, bool(flags & BM_FLAG_RLE_BIG))
        else:
            px = blob[p:p + w * h]
        bitmaps[name] = (w, h, px)
    return bitmaps


def main():
    pal = read_palette(find_file(game_dir, 'DESCENT2.HOG'))
    bitmaps = read_pig(find_file(game_dir, 'GROUPA.PIG'))
    os.makedirs(out_dir, exist_ok=True)
    for base, outname in TARGETS:
        frames = []
        for i in range(15):
            w, h, px = bitmaps['%s#%d' % (base, i)]
            im = Image.frombytes('P', (w, h), px)
            im.putpalette(pal)
            frames.append(im)
        frames[0].save(os.path.join(out_dir, outname), save_all=True, append_images=frames[1:],
                       duration=FRAME_MS, loop=0, transparency=TRANSPARENT, disposal=2, optimize=False)
        print('wrote %s (%d frames, %dx%d)' % (outname, len(frames), frames[0].width, frames[0].height))


main()
