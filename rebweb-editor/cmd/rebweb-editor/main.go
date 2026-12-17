package main

import (
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/dxx-rebirth/rebweb-editor/internal/server"
)

func main() {
	repo := ".."
	web := "web"
	if _, err := os.Stat(filepath.Join("rebweb-editor", "web", "index.html")); err == nil {
		repo, web = ".", filepath.Join("rebweb-editor", "web")
	}
	addr := flag.String("listen", "127.0.0.1:8081", "loopback HTTP listen address")
	cfg := server.Config{}
	flag.StringVar(&cfg.WebDir, "web-dir", web, "editor web source directory")
	flag.StringVar(&cfg.AssetsDir, "assets-dir", filepath.Join(repo, "gateway", "web", "play"), "gateway play scripts and assets directory")
	flag.StringVar(&cfg.WasmDir, "wasm-dir", filepath.Join(repo, "build-wasm"), "WASM game directory")
	flag.StringVar(&cfg.SharewareDir, "shareware-dir", filepath.Join(repo, "shareware-data"), "shareware files directory")
	flag.StringVar(&cfg.D1RetailDir, "d1-retail-dir", "", "optional local D1 retail data directory")
	flag.StringVar(&cfg.D2RetailDir, "d2-retail-dir", "", "optional local D2 retail data directory")
	flag.StringVar(&cfg.MapsDir, "maps-dir", "./maps", "local editor map directory")
	flag.StringVar(&cfg.MissionsDir, "missions-dir", filepath.Join(repo, "data", "missions"), "gateway mission directory")
	flag.Parse()

	if !server.LoopbackAddress(*addr) {
		log.Fatal("-listen must specify a loopback IP and numeric port")
	}
	listener, err := net.Listen("tcp", *addr)
	if err != nil {
		log.Fatal(err)
	}
	log.Printf("Editor listening at http://%s", listener.Addr())
	httpServer := http.Server{
		Handler: server.New(cfg), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 60 * time.Second, WriteTimeout: 60 * time.Second, IdleTimeout: 60 * time.Second,
	}
	log.Fatal(httpServer.Serve(listener))
}
