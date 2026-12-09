cd C:\progs\dxx-rebirth-dedicated
$steps = "scratch\p713f-check-steps.txt"
"start $(Get-Date -Format s)" | Out-File -Encoding ascii $steps
scons sdl2=1 lto=0 register_runtime_test_link_targets=1 builddir=build-tests -j8 check *> scratch\p713f-check.log
"check exit=$LASTEXITCODE $(Get-Date -Format s)" | Out-File -Append -Encoding ascii $steps
