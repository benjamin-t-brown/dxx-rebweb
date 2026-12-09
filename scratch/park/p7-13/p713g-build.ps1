cd C:\progs\dxx-rebirth-dedicated
$steps = "scratch\p713g-steps.txt"
"start $(Get-Date -Format s)" | Out-File -Encoding ascii $steps
scons -j8 host_platform=emscripten sdl2=1 opengles=1 use_udp=1 lto=0 builddir=build-wasm *> scratch\p713g-wasm.log
"wasm exit=$LASTEXITCODE $(Get-Date -Format s)" | Out-File -Append -Encoding ascii $steps
scons -j8 CHOST=x86_64-w64-mingw32 RC=windres dedicated=1 lto=0 builddir=build-dedicated *> scratch\p713g-ded.log
"ded exit=$LASTEXITCODE $(Get-Date -Format s)" | Out-File -Append -Encoding ascii $steps
