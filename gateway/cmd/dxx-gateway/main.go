// Command dxx-gateway is the edge service in front of dxx-dedicated: it
// bridges browser WebSockets to the dedicated server, serves the server
// browser API and distributes validated community missions.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/admin"
	"github.com/dxx-rebirth/dxx-gateway/internal/auth"
	"github.com/dxx-rebirth/dxx-gateway/internal/bans"
	"github.com/dxx-rebirth/dxx-gateway/internal/bridge"
	"github.com/dxx-rebirth/dxx-gateway/internal/joinauth"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/replays"
	"github.com/dxx-rebirth/dxx-gateway/internal/rooms"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
	"github.com/dxx-rebirth/dxx-gateway/internal/webrtc"
	"github.com/dxx-rebirth/dxx-gateway/internal/webshell"
	"github.com/dxx-rebirth/dxx-gateway/web"
)

// fileConfig is the JSON configuration file.
//
//	{
//	  "listen": "127.0.0.1:8080",
//	  "missions_dir": "/data/missions",
//	  "mission_sources": [{"dir": "/data/missions/retail", "pack": "retail"}],
//	  "public_ws_base": "wss://play.example.com",
//	  "webrtc_udp_port": 8443,
//	  "webrtc_public_ip": "203.0.113.10",
//	  "webrtc_public_ip_env": "DXX_WEBRTC_PUBLIC_IP",
//	  "allowed_origins": ["play.example.com"],
//	  "trusted_proxies": ["172.31.10.1/32"],
//	  "heartbeat_token_env": "DXX_GATEWAY_HEARTBEAT_TOKEN",
//	  "admin": {"enabled": true, "listen": "127.0.0.1:8081",
//	            "password_hash_env": "DXX_ADMIN_PASSWORD_HASH",
//	            "api_token_env": "DXX_ADMIN_API_TOKEN",
//	            "audit_log": "/var/log/dxx/admin-audit.jsonl", "secure_cookies": true},
//	  "web": {"wasm_dir": "build-wasm", "shareware_dir": "shareware-data",
//	          "shareware_urls": {"d1": [{"name":"descent.hog","url":"https://cdn.example/descent.hog","sha256":"..."}]}},
//	  "replays": {"dir": "/var/lib/dxx/replays", "max_file_bytes": 134217728,
//	              "retention_count": 64, "retention_mb": 512},
//	  "servers": [{"id":"d2-1","game":"d2x","name":"D2 FFA","shareware":true,
//	               "rpc":"unix:/run/dxx/d2-rpc.sock","ipc":"unix:/run/dxx/d2-ipc.sock",
//	               "join_password_env":"DXX_D2_JOIN_PASSWORD"}],
//	  "rooms": {"enabled": true, "d1x_bin": "/opt/dxx/d1x-dedicated", "d2x_bin": "/opt/dxx/d2x-dedicated",
//	            "d1_data_dir": "/data/d1", "d2_data_dir": "/data/d2", "work_dir": "/var/lib/dxx/rooms"},
//	  "bans_file": "/var/lib/dxx/bans.json",
//	  "datacenter_blocklist": "/etc/dxx/datacenter-cidrs.txt",
//	  "session_secret_env": "DXX_SESSION_SECRET", "secure_cookies": true,
//	  "discord": {"enabled": true, "client_id_env": "DXX_DISCORD_CLIENT_ID",
//	              "client_secret_env": "DXX_DISCORD_CLIENT_SECRET",
//	              "redirect_url": "https://play.example.com/auth/discord/callback",
//	              "min_account_age_days": 7}
//	}
//
// Endpoints are "unix:/path" or "tcp:127.0.0.1:port".
// If the environment variable named by webrtc_public_ip_env is non-empty,
// its value overrides webrtc_public_ip.
// For host Caddy through Docker NAT, trust the Compose network gateway address
// and have Caddy set X-Forwarded-For from the verified client address.
type fileConfig struct {
	Admin       *adminConfig `json:"admin,omitempty"`
	Web         *webConfig   `json:"web,omitempty"`
	Listen      string       `json:"listen"`
	MissionsDir string       `json:"missions_dir"`
	// MissionSources are optional extra mission folders, each tagged with a
	// pack so the browser can segment the catalog.  MissionsDir is always
	// scanned first as the "default" pack.  A missing extra folder is skipped.
	MissionSources    []missions.Source       `json:"mission_sources,omitempty"`
	MaxMissionBytes   int64                   `json:"max_mission_file_bytes"`
	PublicWSBase      string                  `json:"public_ws_base"`
	WebRTCUDPPort     int                     `json:"webrtc_udp_port"`  // zero disables WebRTC
	WebRTCPublicIP    string                  `json:"webrtc_public_ip"` // optional advertised address for NAT
	WebRTCPublicIPEnv string                  `json:"webrtc_public_ip_env"`
	AllowedOrigins    []string                `json:"allowed_origins"`
	AllowEmptyOrigin  bool                    `json:"allow_empty_origin"`
	TrustedProxies    []string                `json:"trusted_proxies"`
	HeartbeatTokenEnv string                  `json:"heartbeat_token_env"`
	MaxConns          int                     `json:"max_ws_conns"`
	MaxConnsPerIP     int                     `json:"max_ws_conns_per_ip"`
	PacketsPerSecond  float64                 `json:"packets_per_second"`
	PacketBurst       int                     `json:"packet_burst"`
	Servers           []registry.ServerConfig `json:"servers"`
	// Rooms enables player-created dedicated rooms (see rooms.Config).
	Rooms *rooms.Config `json:"rooms,omitempty"`
	// Replays indexes the dedicated recorder's replay directory.  Nil disables
	// the replay browser and admin replay controls.
	Replays *replays.Config `json:"replays,omitempty"`
	// BansFile persists gateway-wide IP/CIDR/session bans.  Empty keeps them
	// in memory for the process lifetime.
	BansFile string `json:"bans_file"`
	// DatacenterBlocklist is an optional CIDR-per-line VPN/hosting blocklist
	// that applies only to public servers.
	DatacenterBlocklist string `json:"datacenter_blocklist"`
	// SessionSecretEnv names the variable holding the browser session signing
	// key.  Empty uses a random per-process key.
	SessionSecretEnv string `json:"session_secret_env"`
	// SecureCookies marks the session and login cookies Secure.
	SecureCookies bool `json:"secure_cookies"`
	// Discord enables the optional account gate.
	Discord *discordConfig `json:"discord,omitempty"`
}

// discordConfig enables Discord OAuth2 sign-in.  Secrets come from the named
// environment variables.  A server or room with require_login then demands a
// verified account.
type discordConfig struct {
	Enabled           bool   `json:"enabled"`
	ClientIDEnv       string `json:"client_id_env"`
	ClientSecretEnv   string `json:"client_secret_env"`
	RedirectURL       string `json:"redirect_url"`
	MinAccountAgeDays int    `json:"min_account_age_days"`
	SecureCookies     bool   `json:"secure_cookies"`
}

// adminConfig enables the Web Admin dashboard under /admin/.  When Listen is
// set it is served only on that address (keep it on loopback or a management
// network) and is not exposed on the public listener.  The password hash
// (Argon2id, see -hash-password) and API token are read from the named
// environment variables so secrets stay out of the config file.
type adminConfig struct {
	Enabled         bool   `json:"enabled"`
	Listen          string `json:"listen"`
	PasswordHashEnv string `json:"password_hash_env"`
	APITokenEnv     string `json:"api_token_env"`
	AuditLog        string `json:"audit_log"`
	SecureCookies   bool   `json:"secure_cookies"`
}

// webConfig enables the player-facing browser shell at "/".  wasm_dir is the
// scons builddir holding d1x-rebirth/d1x-rebirth.js and d2x-rebirth/...;
// shareware_dir holds d1/ and d2/ shareware packs that the shell offers as a
// one-click download; shareware_urls replaces them with CDN files.
// local_retail_dir (local testing only, empty in production) holds retail .zip
// files served read-only under /local-retail/ for pasting into the Game Data modal.
type webConfig struct {
	Enabled        bool                                `json:"enabled"`
	WasmDir        string                              `json:"wasm_dir"`
	SharewareDir   string                              `json:"shareware_dir"`
	SharewareURLs  map[string][]webshell.SharewareFile `json:"shareware_urls"`
	LocalRetailDir string                              `json:"local_retail_dir"`
}

func loadConfig(path string) (fileConfig, error) {
	cfg := fileConfig{Listen: "127.0.0.1:8080", MissionsDir: "/data/missions"}
	if path == "" {
		return cfg, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return cfg, err
	}
	defer f.Close()
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return cfg, fmt.Errorf("%s: %w", path, err)
	}
	return cfg, nil
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	cfgPath := flag.String("config", "", "path to JSON config file")
	listen := flag.String("listen", "", "override listen address")
	missionsDir := flag.String("missions", "", "override missions directory")
	hashPassword := flag.Bool("hash-password", false, "read a password from stdin, print its Argon2id hash and exit")
	flag.Parse()
	if *hashPassword {
		line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		hash, err := admin.HashPassword(strings.TrimRight(line, "\r\n"), admin.DefaultPasswordParams)
		if err != nil {
			return err
		}
		fmt.Println(hash)
		return nil
	}

	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		return err
	}
	if *listen != "" {
		cfg.Listen = *listen
	}
	if *missionsDir != "" {
		cfg.MissionsDir = *missionsDir
	}

	app, err := buildApp(cfg)
	if err != nil {
		return err
	}
	handler, reg := app.public, app.reg
	defer app.webrtc.Close()
	if app.replays != nil {
		defer app.replays.Close()
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go reg.Run(ctx)
	if app.bans != nil {
		go func() {
			t := time.NewTicker(time.Minute)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					app.bans.Purge()
				}
			}
		}()
	}
	if app.rooms != nil {
		go app.rooms.Run(ctx)
		// Rooms are child processes: stop them even if the HTTP servers exit first.
		defer app.rooms.Close()
	}

	servers := []*http.Server{newHTTPServer(cfg.Listen, handler)}
	if app.admin != nil {
		servers = append(servers, newHTTPServer(cfg.Admin.Listen, app.admin))
	}
	return serveHTTP(ctx, servers, app.bridge, reg.CloseStreams)
}

func newHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
}

func serveHTTP(ctx context.Context, servers []*http.Server, br *bridge.Bridge, closeStreams func()) error {
	serveErrors := make(chan error, len(servers))
	for _, server := range servers {
		go func() {
			log.Printf("dxx-gateway listening on %s", server.Addr)
			serveErrors <- server.ListenAndServe()
		}()
	}
	var serveErr error
	select {
	case <-ctx.Done():
	case serveErr = <-serveErrors:
	}
	closeStreams()

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var shutdown sync.WaitGroup
	shutdown.Go(func() {
		// HTTP shutdown excludes upgraded game connections. Give their
		// close handshakes and cleanup time within Compose's 15s grace period.
		gameCtx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		if err := br.Shutdown(gameCtx); err != nil {
			log.Printf("dxx-gateway game session shutdown: %v", err)
		}
	})
	for _, server := range servers {
		shutdown.Go(func() {
			if err := server.Shutdown(shutdownCtx); err != nil {
				log.Printf("dxx-gateway shutdown on %s: %v", server.Addr, err)
				_ = server.Close()
			}
		})
	}
	shutdown.Wait()
	if errors.Is(serveErr, http.ErrServerClosed) {
		return nil
	}
	return serveErr
}

// app is the wired gateway: the public handler plus, when the admin UI is
// configured with its own listener, the separate admin handler.
type app struct {
	public  http.Handler
	admin   http.Handler // non-nil only when served on admin.listen
	reg     *registry.Registry
	bridge  *bridge.Bridge
	rooms   *rooms.Manager // nil unless rooms are enabled
	replays *replays.Store // nil unless a replay directory is configured
	webrtc  *webrtc.Server
	bans    *bans.Table
}

// build wires the catalog, registry and bridge into one handler.
func build(cfg fileConfig) (http.Handler, *registry.Registry, error) {
	a, err := buildApp(cfg)
	if err != nil {
		return nil, nil, err
	}
	return a.public, a.reg, nil
}

func buildApp(cfg fileConfig) (result *app, err error) {
	sources := make([]missions.Source, 0, 1+len(cfg.MissionSources))
	if cfg.MissionsDir != "" {
		sources = append(sources, missions.Source{Dir: cfg.MissionsDir, Pack: missions.DefaultPack})
	}
	sources = append(sources, cfg.MissionSources...)
	cat, err := missions.ScanSources(sources, missions.Options{MaxFileSize: cfg.MaxMissionBytes})
	if err != nil {
		return nil, fmt.Errorf("scan missions: %w", err)
	}
	log.Printf("mission catalog: %d missions from %d source(s)", len(cat.List()), len(sources))
	for _, s := range cat.Skipped {
		log.Printf("mission catalog: skipped %s: %s", s.Name, s.Reason)
	}

	var replayStore *replays.Store
	if cfg.Replays != nil {
		replayStore, err = replays.Open(*cfg.Replays)
		if err != nil {
			return nil, err
		}
		defer func() {
			if result == nil {
				_ = replayStore.Close()
			}
		}()
		log.Printf("replay library: %s", replayStore.Dir())
	}

	bc := bridge.Config{
		AllowedOrigins: cfg.AllowedOrigins, AllowEmptyOrigin: cfg.AllowEmptyOrigin,
		MaxConns: cfg.MaxConns, MaxConnsPerIP: cfg.MaxConnsPerIP,
		PacketsPerSecond: cfg.PacketsPerSecond, PacketBurst: cfg.PacketBurst,
	}
	targets := map[string]rpcclient.Endpoint{}
	seen := map[string]bool{}
	auth := joinauth.New(joinauth.Options{})
	banTable, err := bans.New(bans.Options{Path: cfg.BansFile, BlocklistPath: cfg.DatacenterBlocklist})
	if err != nil {
		return nil, err
	}
	sessionSecret := ""
	if cfg.SessionSecretEnv != "" {
		sessionSecret = os.Getenv(cfg.SessionSecretEnv)
		if sessionSecret == "" {
			log.Printf("session secret variable %s is empty; browser sessions reset on restart", cfg.SessionSecretEnv)
		}
	}
	sessions := bans.NewSessionCodec(sessionSecret)
	login, err := buildLogin(cfg)
	if err != nil {
		return nil, err
	}
	bc.Bans, bc.Sessions, bc.SecureCookies, bc.Login = banTable, sessions, cfg.SecureCookies, login
	for _, p := range cfg.TrustedProxies {
		pre, err := netip.ParsePrefix(p)
		if err != nil {
			return nil, fmt.Errorf("trusted_proxies %q: %w", p, err)
		}
		bc.TrustedProxies = append(bc.TrustedProxies, pre)
	}
	servers := make([]registry.ServerConfig, 0, len(cfg.Servers))
	for _, s := range cfg.Servers {
		if s.ID == "" || seen[s.ID] {
			return nil, fmt.Errorf("server id %q is empty or duplicated", s.ID)
		}
		seen[s.ID] = true
		if s.RequireLogin && login == nil {
			return nil, fmt.Errorf("server %s requires login but Discord OAuth is not configured", s.ID)
		}
		for _, ep := range []rpcclient.Endpoint{s.RPC, s.IPC} {
			if ep == "" {
				continue
			}
			if _, _, err := ep.Parse(); err != nil {
				return nil, fmt.Errorf("server %s: %w", s.ID, err)
			}
		}
		if s.IPC != "" {
			targets[s.ID] = s.IPC
		}
		if s.JoinPasswordEnv != "" {
			s.JoinPassword = os.Getenv(s.JoinPasswordEnv)
			if len(s.JoinPassword) > joinauth.MaxPasswordLen {
				return nil, fmt.Errorf("server %s: join password exceeds %d characters", s.ID, joinauth.MaxPasswordLen)
			}
			if s.JoinPassword == "" {
				log.Printf("server %s: %s is empty; the server is open", s.ID, s.JoinPasswordEnv)
			}
		}
		servers = append(servers, s)
	}

	var token string
	if cfg.HeartbeatTokenEnv != "" {
		if token = os.Getenv(cfg.HeartbeatTokenEnv); token == "" {
			log.Printf("heartbeat token variable %s is empty; heartbeats disabled", cfg.HeartbeatTokenEnv)
		}
	}
	bc.Auth = auth
	var admitJoin func(id string, r *http.Request, ip netip.Addr, sid, account string) error
	bc.AdmitJoin = func(id string, r *http.Request, ip netip.Addr, sid, account string) error {
		if admitJoin == nil {
			return nil
		}
		return admitJoin(id, r, ip, sid, account)
	}
	var publicLookup func(string) bool
	bc.Public = func(id string) bool {
		if publicLookup == nil {
			return true
		}
		return publicLookup(id)
	}
	publicIP := cfg.WebRTCPublicIP
	if envIP := os.Getenv(cfg.WebRTCPublicIPEnv); envIP != "" {
		publicIP = envIP
	}
	rtc, err := webrtc.Listen(webrtc.Config{Port: cfg.WebRTCUDPPort, PublicIP: publicIP})
	if err != nil {
		return nil, err
	}
	defer func() {
		if result == nil {
			_ = rtc.Close()
		}
	}()
	bc.WebRTC = rtc
	br := bridge.New(bc, targets)
	clientIP := func(r *http.Request) string {
		if ip, ok := br.ClientIP(r); ok {
			return ip.String()
		}
		return r.RemoteAddr
	}
	reg := registry.New(registry.Options{
		Servers: servers, PublicWSBase: cfg.PublicWSBase, HeartbeatToken: token,
		Auth: auth, ClientIP: clientIP, Bans: banTable, Login: login,
		Session: func(r *http.Request) string { return sessions.Session(r) },
		MissionSHA: func(slug string) (string, bool) {
			if m, ok := cat.Get(slug); ok {
				return m.SHA256, true
			}
			return "", false
		},
	})

	mux := http.NewServeMux()
	cat.Register(mux)
	reg.Register(mux)
	br.Register(mux)
	if login != nil {
		login.Register(mux)
	}
	if replayStore != nil {
		replayStore.Register(mux)
	}

	out := &app{public: mux, reg: reg, bridge: br, replays: replayStore, webrtc: rtc, bans: banTable}
	if cfg.Rooms != nil && cfg.Rooms.Enabled {
		roomCfg := *cfg.Rooms
		if roomCfg.MissionsDir == "" {
			roomCfg.MissionsDir = cfg.MissionsDir
		}
		/* Player-created rooms record into the gateway's indexed replay
		 * directory, not a per-room work directory.  The room process runs
		 * with its work dir as cwd, so the path must be absolute. */
		if cfg.Replays != nil {
			roomCfg.ReplayDir = replayStore.Dir()
			if abs, err := filepath.Abs(roomCfg.ReplayDir); err == nil {
				roomCfg.ReplayDir = abs
			}
			roomCfg.MaxReplays = cfg.Replays.RetentionCount
			roomCfg.MaxReplayMB = int(cfg.Replays.RetentionMB)
			if cfg.Replays.MaxFileBytes > 0 {
				roomCfg.MaxReplayFileMB = int(cfg.Replays.MaxFileBytes >> 20)
			}
		}
		rm, err := rooms.New(roomCfg, rooms.Deps{
			Registry: reg, Bridge: br, Auth: auth, PublicWSBase: cfg.PublicWSBase, ClientIP: clientIP,
			Missions: cat.List, Bans: banTable, Login: login, Sessions: sessions, SecureCookies: cfg.SecureCookies,
		})
		if err != nil {
			return nil, err
		}
		rm.Register(mux)
		out.rooms = rm
		publicLookup = rm.Public
		admitJoin = func(id string, _ *http.Request, ip netip.Addr, sid, account string) error {
			/* Every game socket gets the normal join gates; there is no
			 * separate admission path. */
			who := rooms.Requester{IP: ip.String(), Session: sid, Account: account}
			return rm.AdmitJoin(id, who)
		}
	}

	if cfg.Web != nil && cfg.Web.Enabled {
		assets, err := fs.Sub(web.Play, "play")
		if err != nil {
			return nil, err
		}
		wc := webshell.Config{
			Assets: assets, WasmDir: cfg.Web.WasmDir,
			SharewareDir: cfg.Web.SharewareDir, SharewareURLs: cfg.Web.SharewareURLs,
			LocalRetailDir: cfg.Web.LocalRetailDir,
			LoginEnabled:   login != nil && login.Enabled(),
		}
		if out.rooms != nil {
			wc.Rooms = out.rooms.Options()
		}
		if err := webshell.Register(mux, wc); err != nil {
			return nil, fmt.Errorf("web shell: %w", err)
		}
	}

	if cfg.Admin != nil && cfg.Admin.Enabled {
		ah, err := buildAdmin(cfg, cat, clientIP, auth, banTable, out.rooms, replayStore)
		if err != nil {
			return nil, err
		}
		if cfg.Admin.Listen != "" {
			amux := http.NewServeMux()
			ah.Register(amux)
			out.admin = amux
		} else {
			ah.Register(mux)
		}
	}
	banTable.OnAdd(func(e bans.Entry) {
		match := func(ip netip.Addr, sid, account string, public bool) bool {
			if banTable.Matches(e, ip, sid, public) {
				return true
			}
			return account != "" && banTable.Matches(e, ip, account, public)
		}
		br.DisconnectMatching(match)
		if out.rooms != nil {
			out.rooms.DisconnectMatching(match)
		}
	})
	out.public = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sid := sessions.Ensure(w, r, cfg.SecureCookies)
		mux.ServeHTTP(w, r.WithContext(bans.WithSession(r.Context(), sid)))
	})
	return out, nil
}

// buildLogin constructs the optional Discord gate.  No configuration leaves
// it nil, so every route, cookie and check stays off.
func buildLogin(cfg fileConfig) (*auth.Gate, error) {
	if cfg.Discord == nil || !cfg.Discord.Enabled {
		return nil, nil
	}
	dc := cfg.Discord
	id := os.Getenv(dc.ClientIDEnv)
	secret := os.Getenv(dc.ClientSecretEnv)
	if id == "" || secret == "" || dc.RedirectURL == "" {
		return nil, errors.New("discord login is enabled but its client id/secret environment variables or redirect_url are missing")
	}
	return auth.New(auth.Config{
		ClientID: id, ClientSecret: secret, RedirectURL: dc.RedirectURL,
		MinAccountAge: time.Duration(dc.MinAccountAgeDays) * 24 * time.Hour,
		SecureCookies: dc.SecureCookies || cfg.SecureCookies,
	})
}

func buildAdmin(cfg fileConfig, cat *missions.Catalog, clientIP func(*http.Request) string, auth *joinauth.Store, banTable *bans.Table, rm *rooms.Manager, replayStore *replays.Store) (*admin.Admin, error) {
	ac := cfg.Admin
	acfg := admin.Config{
		Missions:      cat.List,
		SecureCookies: ac.SecureCookies,
		Passwords:     auth,
		Bans:          banTable,
		Replays:       replayStore,
		ClientIP:      clientIP,
	}
	if rm != nil {
		acfg.Source = func() []admin.Server {
			var out []admin.Server
			for _, s := range rm.Servers() {
				out = append(out, admin.Server{ID: s.ID, Name: s.Name, Game: s.Game, Caller: rpcclient.New(s.RPC)})
			}
			return out
		}
	}
	if ac.PasswordHashEnv != "" {
		acfg.PasswordHash = os.Getenv(ac.PasswordHashEnv)
	}
	if ac.APITokenEnv != "" {
		acfg.APIToken = os.Getenv(ac.APITokenEnv)
	}
	if acfg.PasswordHash == "" && acfg.APIToken == "" {
		return nil, errors.New("admin enabled but neither password_hash_env nor api_token_env provides a secret")
	}
	if ac.AuditLog != "" {
		f, err := os.OpenFile(ac.AuditLog, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return nil, fmt.Errorf("admin audit log: %w", err)
		}
		acfg.Audit = f
	}
	for _, s := range cfg.Servers {
		if s.RPC == "" {
			continue
		}
		acfg.Servers = append(acfg.Servers, admin.Server{ID: s.ID, Name: s.Name, Game: s.Game, Caller: rpcclient.New(s.RPC)})
	}
	return admin.New(acfg)
}
