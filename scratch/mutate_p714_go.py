import subprocess

f = r'C:\progs\dxx-rebirth-dedicated\gateway\internal\rooms\lobby.go'
orig = open(f, 'rb').read().decode()
muts = [
    ('no-host-check',
     'func (m *Manager) handleHostJoinToken(w http.ResponseWriter, req *http.Request) {\n\tm.mu.Lock()\n\tr, err := m.hostLobbyLocked(req)',
     'func (m *Manager) handleHostJoinToken(w http.ResponseWriter, req *http.Request) {\n\tm.mu.Lock()\n\tr, err := m.rooms[req.PathValue("id")], error(nil)'),
    ('no-code', 'f["code"] = "bad_host_token"', '_ = f'),
]
try:
    for name, a, b in muts:
        assert a in orig, name
        open(f, 'wb').write(orig.replace(a, b).encode())
        r = subprocess.run(['go', 'test', '-count=1', '-run', 'TestLobbyHostTokenReplacesPassword', './internal/rooms/'],
                           cwd=r'C:\progs\dxx-rebirth-dedicated\gateway', capture_output=True, text=True, timeout=200)
        print(name, '->', 'SURVIVED' if r.returncode == 0 else (r.stdout.strip().splitlines() or ['failed'])[0:3])
finally:
    open(f, 'wb').write(orig.encode())
