// Package wskeepalive keeps browser WebSockets open through idle proxies.
package wskeepalive

import (
	"context"
	"time"

	"github.com/coder/websocket"
)

const (
	interval = 30 * time.Second
	timeout  = 5 * time.Second
)

// Run sends periodic WebSocket pings until ctx ends. The caller must keep
// reading the socket so Ping can receive pongs. Closing the socket on a ping
// failure unblocks that reader and lets the handler run its usual cleanup.
func Run(ctx context.Context, c *websocket.Conn) {
	run(ctx, c, interval, timeout)
}

func run(ctx context.Context, c *websocket.Conn, interval, timeout time.Duration) {
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			pingCtx, cancel := context.WithTimeout(ctx, timeout)
			err := c.Ping(pingCtx)
			cancel()
			if err != nil {
				_ = c.CloseNow()
				return
			}
		}
	}
}
