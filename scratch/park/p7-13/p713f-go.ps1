cd C:\progs\dxx-rebirth-dedicated\gateway
go test -race -count=1 ./... *> C:\progs\dxx-rebirth-dedicated\scratch\p713f-go.log
"go exit=$LASTEXITCODE" | Out-File -Encoding ascii C:\progs\dxx-rebirth-dedicated\scratch\p713f-go-steps.txt
