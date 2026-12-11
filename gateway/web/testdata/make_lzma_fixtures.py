"""Rebuilds the LZMA (ZIP method 14) fixtures used by gateway/web/zip_test.js.

    python gateway/web/testdata/make_lzma_fixtures.py

Writes next to this script:
  lzma_py.zip    Python zipfile ZIP_LZMA (end-of-stream marker, flag bit 1)
  lzma_7z.zip    7-Zip -mm=LZMA, 4 KB dictionary (no end-of-stream marker)
  lzma_manifest.json   name, size, crc32 and sha256 of every file in both archives
The 7-Zip step is skipped (and the committed archive kept) when 7z.exe is missing.
"""
import hashlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import zipfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
SEVEN_ZIP = os.environ.get('SEVENZIP', r'C:\Program Files\7-Zip\7z.exe')


def make_files():
    text = ''.join('Descent retail data line %d: the quick brown fox jumps over the lazy dog.\n' % i for i in range(40))
    # Longer than the 7-Zip fixture's 4 KB dictionary, with repeats that reach back further than it.
    big = ''.join('block %04d %s\n' % (i % 300, 'abcdefghij' * (1 + i % 3)) for i in range(1500))
    return {
        'text.txt': text.encode('ascii'),
        'random.bin': random.Random(20261211).randbytes(2048),
        'empty.bin': b'',
        'big.txt': big.encode('ascii'),
    }


def main():
    files = make_files()
    with zipfile.ZipFile(os.path.join(HERE, 'lzma_py.zip'), 'w', zipfile.ZIP_LZMA) as z:
        for name, data in files.items():
            info = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_LZMA
            z.writestr(info, data)
    if os.path.exists(SEVEN_ZIP):
        tmp = tempfile.mkdtemp()
        try:
            for name, data in files.items():
                with open(os.path.join(tmp, name), 'wb') as f:
                    f.write(data)
            target = os.path.join(HERE, 'lzma_7z.zip')
            if os.path.exists(target):
                os.remove(target)
            subprocess.check_call([SEVEN_ZIP, 'a', '-tzip', '-mm=LZMA', '-md=4k', '-mx=9', '-mtc=off', '-mta=off', '-mtm=off',
                                   target] + list(files), cwd=tmp, stdout=subprocess.DEVNULL)
        finally:
            shutil.rmtree(tmp)
    else:
        print('7-Zip not found; lzma_7z.zip left unchanged', file=sys.stderr)
    manifest = {name: {'size': len(d), 'crc32': zlib.crc32(d), 'sha256': hashlib.sha256(d).hexdigest()}
                for name, d in files.items()}
    with open(os.path.join(HERE, 'lzma_manifest.json'), 'w') as f:
        json.dump(manifest, f, indent=1, sort_keys=True)
        f.write('\n')


if __name__ == '__main__':
    main()
