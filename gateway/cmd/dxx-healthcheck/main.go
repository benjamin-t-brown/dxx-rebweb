package main

import (
	"context"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/dxx-rebirth/dxx-gateway/internal/rpcclient"
)

func check(ctx context.Context, target string) error {
	if strings.HasPrefix(target, "unix:") {
		return rpcclient.New(rpcclient.Endpoint(target)).Call(ctx, "status", nil, nil)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("health check returned %s", res.Status)
	}
	return nil
}

func main() {
	if len(os.Args) != 2 {
		log.Fatal("usage: dxx-healthcheck URL|unix:/path")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := check(ctx, os.Args[1]); err != nil {
		log.Fatal(err)
	}
}
