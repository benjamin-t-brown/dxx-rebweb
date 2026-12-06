// Command dxx-gateway is the edge service in front of dxx-dedicated: it
// bridges browser WebSockets to the dedicated server, serves the server
// browser API and distributes validated community missions.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/bridge"
	"github.com/dxx-rebirth/dxx-gateway/internal/missions"
	"github.com/dxx-rebirth/dxx-gateway/internal/registry"
	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

// fileConfig is the JSON configuration file.
//
//	{
//	  "listen": "127.0.0.1:8080",
//	  "missions_dir": "/data/missions",
//	  "public_ws_base": "wss://play.example.com",
//	  "allowed_origins": ["play.example.com"],
//	  "trusted_proxies": ["127.0.0.1/32"],
//	  "heartbeat_token_env": "DXX_GATEWAY_HEARTBEAT_TOKEN",
//	  "servers": [{"id":"d2-1","game":"d2x","name":"D2 FFA","shareware":true,
//	               "rpc":"unix:/run/dxx/d2-rpc.sock","ipc":"unix:/run/dxx/d2-ipc.sock"}]
//	}
//
// Endpoints are "unix:/path" or "tcp:127.0.0.1:port".
type fileConfig struct {
	Listen            string                  `json:"listen"`
	MissionsDir       string                  `json:"missions_dir"`
	MaxMissionBytes   int64                   `json:"max_mission_file_bytes"`
	PublicWSBase      string                  `json:"public_ws_base"`
	AllowedOrigins    []string                `json:"allowed_origins"`
	AllowEmptyOrigin  bool                    `json:"allow_empty_origin"`
	TrustedProxies    []string                `json:"trusted_proxies"`
	HeartbeatTokenEnv string                  `json:"heartbeat_token_env"`
	MaxConns          int                     `json:"max_ws_conns"`
	MaxConnsPerIP     int                     `json:"max_ws_conns_per_ip"`
	PacketsPerSecond  float64                 `json:"packets_per_second"`
	PacketBurst       int                     `json:"packet_burst"`
	Servers           []registry.ServerConfig `json:"servers"`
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
	cfgPath := flag.String("config", "", "path to JSON config file")
	listen := flag.String("listen", "", "override listen address")
	missionsDir := flag.String("missions", "", "override missions directory")
	flag.Parse()

	cfg, err := loadConfig(*cfgPath)
	if err != nil {
		log.Fatal(err)
	}
	if *listen != "" {
		cfg.Listen = *listen
	}
	if *missionsDir != "" {
		cfg.MissionsDir = *missionsDir
	}

	handler, reg, err := build(cfg)
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go reg.Run(ctx)

	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    16 << 10,
	}
	go func() {
		<-ctx.Done()
		sctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}()
	log.Printf("dxx-gateway listening on %s", cfg.Listen)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}

// build wires the catalog, registry and bridge into one handler.
func build(cfg fileConfig) (http.Handler, *registry.Registry, error) {
	cat, err := missions.Scan(cfg.MissionsDir, missions.Options{MaxFileSize: cfg.MaxMissionBytes})
	if err != nil {
		return nil, nil, fmt.Errorf("scan missions: %w", err)
	}
	log.Printf("mission catalog: %d missions from %s", len(cat.List()), cfg.MissionsDir)
	for _, s := range cat.Skipped {
		log.Printf("mission catalog: skipped %s: %s", s.Name, s.Reason)
	}

	bc := bridge.Config{
		AllowedOrigins: cfg.AllowedOrigins, AllowEmptyOrigin: cfg.AllowEmptyOrigin,
		MaxConns: cfg.MaxConns, MaxConnsPerIP: cfg.MaxConnsPerIP,
		PacketsPerSecond: cfg.PacketsPerSecond, PacketBurst: cfg.PacketBurst,
	}
	for _, p := range cfg.TrustedProxies {
		pre, err := netip.ParsePrefix(p)
		if err != nil {
			return nil, nil, fmt.Errorf("trusted_proxies %q: %w", p, err)
		}
		bc.TrustedProxies = append(bc.TrustedProxies, pre)
	}
	targets := map[string]rpcclient.Endpoint{}
	seen := map[string]bool{}
	for _, s := range cfg.Servers {
		if s.ID == "" || seen[s.ID] {
			return nil, nil, fmt.Errorf("server id %q is empty or duplicated", s.ID)
		}
		seen[s.ID] = true
		for _, ep := range []rpcclient.Endpoint{s.RPC, s.IPC} {
			if ep == "" {
				continue
			}
			if _, _, err := ep.Parse(); err != nil {
				return nil, nil, fmt.Errorf("server %s: %w", s.ID, err)
			}
		}
		if s.IPC != "" {
			targets[s.ID] = s.IPC
		}
	}

	var token string
	if cfg.HeartbeatTokenEnv != "" {
		if token = os.Getenv(cfg.HeartbeatTokenEnv); token == "" {
			log.Printf("heartbeat token variable %s is empty; heartbeats disabled", cfg.HeartbeatTokenEnv)
		}
	}
	reg := registry.New(registry.Options{
		Servers: cfg.Servers, PublicWSBase: cfg.PublicWSBase, HeartbeatToken: token,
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
	bridge.New(bc, targets).Register(mux)
	return mux, reg, nil
}
