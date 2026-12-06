#!/usr/bin/env python3
"""Fetch and cross-compile a static wasm32 libADLMIDI.a.

Requires an activated emsdk and CMake. Works on Windows and Linux.
Installs lib/libADLMIDI.a and include/adlmidi.h under the selected prefix.
"""
import argparse
import hashlib
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

ADLMIDI_VERSION = '1.6.2.1'
ADLMIDI_URL = f'https://codeload.github.com/Wohlstand/libADLMIDI/zip/refs/tags/v{ADLMIDI_VERSION}'
ADLMIDI_SHA256 = '3e6be553ccc86eab9c459319b838f15fe5a33c74ab26ea1dca72aac0b68e73cc'

CMAKE_OPTIONS = (
	'libADLMIDI_STATIC=ON',
	'libADLMIDI_SHARED=OFF',
	'WITH_MIDI_SEQUENCER=ON',
	'WITH_EMBEDDED_BANKS=ON',
	'WITH_HQ_RESAMPLER=OFF',
	'USE_DOSBOX_EMULATOR=ON',
	'USE_NUKED_EMULATOR=OFF',
	'USE_OPAL_EMULATOR=OFF',
	'USE_JAVA_EMULATOR=OFF',
	'USE_ESFMU_EMULATOR=OFF',
	'USE_MAME_EMULATOR=OFF',
	'USE_YMFM_EMULATOR=OFF',
	'WITH_GENADLDATA=OFF',
	'WITH_MIDIPLAY=OFF',
	'WITH_ADLMIDI2=OFF',
	'WITH_VLC_PLUGIN=OFF',
	'WITH_OLD_UTILS=OFF',
	'WITH_MUS2MID=OFF',
	'WITH_XMI2MID=OFF',
	'WITH_MIDIDUMP=OFF',
	'EXAMPLE_SDL2_AUDIO=OFF',
	'WITH_UNIT_TESTS=OFF',
)


def run(command):
	print('+', ' '.join(map(str, command)), flush=True)
	subprocess.run(command, check=True)


def main():
	root = Path(__file__).resolve().parents[2]
	parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
	parser.add_argument('--prefix', type=Path, default=root / 'build-wasm/adlmidi-install')
	parser.add_argument('--workdir', type=Path, default=root / 'build-wasm/adlmidi-work')
	parser.add_argument('--force', action='store_true', help='rebuild an existing installation')
	args = parser.parse_args()
	prefix = args.prefix.resolve()
	workdir = args.workdir.resolve()
	library = prefix / 'lib/libADLMIDI.a'
	header = prefix / 'include/adlmidi.h'
	if library.is_file() and header.is_file() and not args.force:
		print(f'{library} and {header} already exist. Use --force to rebuild.')
		return

	emcmake = shutil.which('emcmake.bat' if sys.platform == 'win32' else 'emcmake')
	if not emcmake:
		sys.exit('emcmake not found on PATH. Activate emsdk first (emsdk_env.sh or emsdk_env.ps1).')
	if not shutil.which('cmake'):
		sys.exit('cmake not found on PATH')

	workdir.mkdir(parents=True, exist_ok=True)
	archive = workdir / f'adlmidi-v{ADLMIDI_VERSION}.zip'
	if archive.is_file():
		data = archive.read_bytes()
	else:
		print(f'Downloading {ADLMIDI_URL}', flush=True)
		with urllib.request.urlopen(ADLMIDI_URL, timeout=60) as response:
			data = response.read()
	if hashlib.sha256(data).hexdigest() != ADLMIDI_SHA256:
		sys.exit(f'libADLMIDI archive checksum mismatch. Check or remove {archive}.')
	if not archive.is_file():
		archive.write_bytes(data)

	with tempfile.TemporaryDirectory(prefix='build-', dir=workdir) as temp:
		with zipfile.ZipFile(io.BytesIO(data)) as release:
			release.extractall(temp)
		source = Path(temp) / f'libADLMIDI-{ADLMIDI_VERSION}'
		build = Path(temp) / 'build'
		command = [
			emcmake, 'cmake', '-S', source, '-B', build,
			'-DCMAKE_BUILD_TYPE=Release', f'-DCMAKE_INSTALL_PREFIX={prefix}',
		]
		if shutil.which('ninja'):
			command += ['-G', 'Ninja']
		elif sys.platform == 'win32' and shutil.which('mingw32-make'):
			command += ['-G', 'MinGW Makefiles']
		command += [f'-D{option}' for option in CMAKE_OPTIONS]
		run(command)
		run(['cmake', '--build', build, '--parallel'])
		run(['cmake', '--install', build])
	if not library.is_file() or not header.is_file():
		sys.exit(f'Expected {library} and {header} after installation')
	print(f'Installed {library} and {header}')


if __name__ == '__main__':
	main()
