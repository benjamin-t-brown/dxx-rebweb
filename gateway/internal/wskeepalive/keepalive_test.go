package wskeepalive

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestIdleSocketPingsAndClosesOnMissingPong(t *testing.T) {
	cleanedUp := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer close(cleanedUp)
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		go run(r.Context(), c, 10*time.Millisecond, 500*time.Millisecond)
		_, _, _ = c.Read(r.Context())
	}))
	defer s.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	pings := 0
	c, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(s.URL, "http"), &websocket.DialOptions{
		OnPingReceived: func(context.Context, []byte) bool {
			pings++
			return pings < 3
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if _, _, err := c.Read(ctx); err == nil || ctx.Err() != nil || pings != 3 {
		t.Fatalf("idle connection ended after %d pings: %v (context: %v)", pings, err, ctx.Err())
	}
	select {
	case <-cleanedUp:
	case <-ctx.Done():
		t.Fatal("missing pong did not unblock handler cleanup")
	}
}
