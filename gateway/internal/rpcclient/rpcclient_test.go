package rpcclient

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func serve(t *testing.T, l net.Listener, handler func(method string) (any, *Error)) {
	t.Helper()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				line, err := bufio.NewReader(c).ReadBytes('\n')
				if err != nil {
					return
				}
				var req struct {
					ID     int64  `json:"id"`
					Method string `json:"method"`
				}
				_ = json.Unmarshal(line, &req)
				res, rerr := handler(req.Method)
				out := map[string]any{"jsonrpc": "2.0", "id": req.ID}
				if rerr != nil {
					out["error"] = rerr
				} else {
					out["result"] = res
				}
				b, _ := json.Marshal(out)
				_, _ = c.Write(append(b, '\n'))
			}()
		}
	}()
}

func handler(method string) (any, *Error) {
	if method == "status" {
		return map[string]any{"game": "d2x", "players": 3}, nil
	}
	return nil, &Error{Code: -32601, Message: "no such method"}
}

func TestCallTCP(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	serve(t, l, handler)
	c := New(Endpoint("tcp:" + l.Addr().String()))
	var out struct {
		Game    string `json:"game"`
		Players int    `json:"players"`
	}
	if err := c.Call(context.Background(), "status", nil, &out); err != nil {
		t.Fatal(err)
	}
	if out.Game != "d2x" || out.Players != 3 {
		t.Fatalf("unexpected %+v", out)
	}
	err = c.Call(context.Background(), "nope", nil, nil)
	if re, ok := err.(*Error); !ok || re.Code != -32601 {
		t.Fatalf("expected rpc error, got %v", err)
	}
	// bare host:port form
	c2 := New(Endpoint(l.Addr().String()))
	if err := c2.Call(context.Background(), "status", nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestCallUnix(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix sockets exercised on Linux; Windows uses loopback TCP")
	}
	path := filepath.Join(t.TempDir(), "rpc.sock")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Skipf("unix sockets unavailable: %v", err)
	}
	defer l.Close()
	serve(t, l, handler)
	c := New(Endpoint("unix:" + path))
	if err := c.Call(context.Background(), "status", nil, nil); err != nil {
		t.Fatal(err)
	}
}

func TestEndpointParse(t *testing.T) {
	for _, bad := range []string{"unix:", "tcp:example.com:80", "8.8.8.8:80", "garbage", "tcp:[2001:db8::1]:9"} {
		if _, _, err := Endpoint(bad).Parse(); err == nil {
			t.Errorf("%q should be rejected", bad)
		}
	}
	for _, good := range []string{"unix:/tmp/x", "tcp:127.0.0.1:1", "127.0.0.1:2", "localhost:3", "tcp:[::1]:4"} {
		if _, _, err := Endpoint(good).Parse(); err != nil {
			t.Errorf("%q should parse: %v", good, err)
		}
	}
}

func TestTimeout(t *testing.T) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			_ = c // never answer
		}
	}()
	c := New(Endpoint(l.Addr().String()))
	c.Timeout = 100 * time.Millisecond
	if err := c.Call(context.Background(), "status", nil, nil); err == nil {
		t.Fatal("expected timeout")
	}
}
