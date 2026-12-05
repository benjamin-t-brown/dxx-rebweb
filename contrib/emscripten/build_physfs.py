#!/usr/bin/env python3
"""Fetch and cross-compile a static wasm32 libphysfs.a (PhysicsFS 3.2.0).

Requires an activated emsdk (emcmake/emcc on PATH) and cmake.  Works on
Windows and Linux.  Output is installed to <prefix> (default
build-wasm/physfs-install) as:

	<prefix>/lib/libphysfs.a
	<prefix>/include/physfs.h

Usage: python contrib/emscripten/build_physfs.py [--prefix DIR] [--workdir DIR] [--force]
"""
import argparse
import io
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile

PHYSFS_VERSION = '3.2.0'
PHYSFS_URL = f'https://github.com/icculus/physfs/archive/refs/tags/release-{PHYSFS_VERSION}.zip'

CMAKE_OPTIONS = (
	'PHYSFS_BUILD_STATIC=ON',
	'PHYSFS_BUILD_SHARED=OFF',
	'PHYSFS_BUILD_TEST=OFF',
	'PHYSFS_BUILD_DOCS=OFF',
	'PHYSFS_ARCHIVE_HOG=ON',
	'PHYSFS_ARCHIVE_MVL=ON',
	'PHYSFS_ARCHIVE_ZIP=ON',
)


def run(cmd, **kw):
	print('+', ' '.join(cmd), flush=True)
	subprocess.run(cmd, check=True, **kw)


def main():
	root = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
	p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
	p.add_argument('--prefix', default=os.path.join(root, 'build-wasm', 'physfs-install'))
	p.add_argument('--workdir', default=os.path.join(root, 'build-wasm', 'physfs-work'))
	p.add_argument('--force', action='store_true', help='rebuild even if libphysfs.a exists')
	args = p.parse_args()
	prefix = os.path.abspath(args.prefix)
	workdir = os.path.abspath(args.workdir)
	lib = os.path.join(prefix, 'lib', 'libphysfs.a')
	if os.path.exists(lib) and not args.force:
		print(f'{lib} already exists; use --force to rebuild')
		return 0

	emcmake = shutil.which('emcmake')
	if not emcmake:
		sys.exit('emcmake not found on PATH; activate emsdk first (emsdk_env.sh / emsdk_env.ps1)')
	if not shutil.which('cmake'):
		sys.exit('cmake not found on PATH')

	src = os.path.join(workdir, f'physfs-release-{PHYSFS_VERSION}')
	if not os.path.isdir(src):
		os.makedirs(workdir, exist_ok=True)
		print(f'Downloading {PHYSFS_URL}', flush=True)
		with urllib.request.urlopen(PHYSFS_URL) as r:
			data = r.read()
		with zipfile.ZipFile(io.BytesIO(data)) as z:
			z.extractall(workdir)
		if not os.path.isdir(src):
			sys.exit(f'unexpected archive layout; {src} missing')

	bld = os.path.join(workdir, 'build')
	shutil.rmtree(bld, ignore_errors=True)
	os.makedirs(bld)
	cmd = [emcmake, 'cmake', src, '-DCMAKE_BUILD_TYPE=Release', f'-DCMAKE_INSTALL_PREFIX={prefix}']
	# Both PhysFS 3.2.0's minimum cmake version and newer cmake releases
	# need this to accept the old cmake_minimum_required.
	cmd.append('-DCMAKE_POLICY_VERSION_MINIMUM=3.5')
	if shutil.which('ninja'):
		cmd += ['-G', 'Ninja']
	elif os.name == 'nt' and shutil.which('mingw32-make'):
		cmd += ['-G', 'MinGW Makefiles']
	cmd += [f'-D{o}' for o in CMAKE_OPTIONS]
	run(cmd, cwd=bld)
	run(['cmake', '--build', bld, '--parallel'])
	run(['cmake', '--install', bld])
	if not os.path.exists(lib):
		sys.exit(f'build finished but {lib} is missing')
	print(f'Built {lib}')
	return 0


if __name__ == '__main__':
	sys.exit(main())
