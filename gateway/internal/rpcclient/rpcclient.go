// Package rpcclient talks to dxx-dedicated over its local sockets.
//
// An endpoint is "unix:/path/to.sock" (Linux/Docker) or "tcp:127.0.0.1:port"
// (Windows development).  A bare "host:port" is treated as TCP.  The same
// dialer carries both the newline-delimited JSON-RPC admin control socket and
// the binary gateway IPC stream.
package rpcclient

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync/atomic"
	"time"
)

// Endpoint names a local socket.
type Endpoint string

// MaxResponseBytes bounds a single JSON-RPC response line.
const MaxResponseBytes = 1 << 20

// Parse splits an endpoint into a network and address, refusing anything that
// is not a Unix socket or a loopback TCP address.
func (e Endpoint) Parse() (network, address string, err error) {
	s := string(e)
	switch {
	case strings.HasPrefix(s, "unix:"):
		network, address = "unix", strings.TrimPrefix(s, "unix:")
		if address == "" {
			return "", "", errors.New("rpcclient: empty unix socket path")
		}
		return network, address, nil
	case strings.HasPrefix(s, "tcp:"):
		address = strings.TrimPrefix(s, "tcp:")
	default:
		address = s
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return "", "", fmt.Errorf("rpcclient: bad endpoint %q: %w", s, err)
	}
	if host != "localhost" {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return "", "", fmt.Errorf("rpcclient: endpoint %q must be loopback", s)
		}
	}
	return "tcp", address, nil
}

// Dial opens a connection to the endpoint.
func Dial(ctx context.Context, e Endpoint, timeout time.Duration) (net.Conn, error) {
	network, address, err := e.Parse()
	if err != nil {
		return nil, err
	}
	d := net.Dialer{Timeout: timeout}
	return d.DialContext(ctx, network, address)
}

// Error is a JSON-RPC error object returned by the server.
type Error struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *Error) Error() string { return fmt.Sprintf("rpc error %d: %s", e.Code, e.Message) }

// Client issues JSON-RPC calls, one short-lived connection per call.
type Client struct {
	Endpoint Endpoint
	Timeout  time.Duration
	nextID   atomic.Int64
}

// New returns a client with a default 3 second timeout.
func New(e Endpoint) *Client { return &Client{Endpoint: e, Timeout: 3 * time.Second} }

type request struct {
	JSONRPC string `json:"jsonrpc"`
	ID      int64  `json:"id"`
	Method  string `json:"method"`
	Params  any    `json:"params,omitempty"`
}

type response struct {
	ID     json.RawMessage `json:"id"`
	Result json.RawMessage `json:"result"`
	Error  *Error          `json:"error"`
}

// Call invokes method with params (nil or a struct/map) and decodes the result
// into out (which may be nil).
func (c *Client) Call(ctx context.Context, method string, params, out any) error {
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, err := Dial(ctx, c.Endpoint, timeout)
	if err != nil {
		return err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	_ = conn.SetDeadline(deadline)

	if params == nil {
		params = struct{}{}
	}
	line, err := json.Marshal(request{JSONRPC: "2.0", ID: c.nextID.Add(1), Method: method, Params: params})
	if err != nil {
		return err
	}
	if _, err := conn.Write(append(line, '\n')); err != nil {
		return err
	}
	resp, err := readLine(bufio.NewReader(conn))
	if err != nil {
		return err
	}
	var r response
	if err := json.Unmarshal(resp, &r); err != nil {
		return fmt.Errorf("rpcclient: bad response: %w", err)
	}
	if r.Error != nil {
		return r.Error
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(r.Result, out)
}

func readLine(r *bufio.Reader) ([]byte, error) {
	var buf []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			if errors.Is(err, io.EOF) && len(buf) > 0 {
				return buf, nil
			}
			return nil, err
		}
		buf = append(buf, chunk...)
		if len(buf) > MaxResponseBytes {
			return nil, errors.New("rpcclient: response too large")
		}
		if !isPrefix {
			return buf, nil
		}
	}
}
