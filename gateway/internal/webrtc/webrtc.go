// Package webrtc provides the gateway's optional, single-port datagram path.
package webrtc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
	"sync"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const (
	ChannelLabel    = "dxx-unreliable"
	ChannelID       = 0
	MaxDatagramSize = 1024
)

// Unreliable identifies v17 pdata and mdata_pnorm in common/main/net_udp_v17.h.
func Unreliable(pkt []byte) bool {
	return len(pkt) != 0 && (pkt[0] == 16 || pkt[0] == 17)
}

// Signal is a JSON text message on the authenticated game WebSocket.
type Signal struct {
	Type      string                   `json:"type"`
	SDP       string                   `json:"sdp,omitempty"`
	Candidate *webrtc.ICECandidateInit `json:"candidate,omitempty"`
}

type Server struct {
	mux *ice.UDPMuxDefault
	api *webrtc.API
}

type Config struct {
	Port     int
	PublicIP string
	ListenIP string // empty binds the wildcard address
}

// Listen validates the advertised address and binds the sole ICE port.
// Zero disables WebRTC.
func Listen(cfg Config) (*Server, error) {
	var publicIP netip.Addr
	if cfg.PublicIP != "" {
		ip, err := netip.ParseAddr(cfg.PublicIP)
		publicIP = ip.Unmap()
		if err != nil || ip.Zone() != "" || publicIP.IsUnspecified() || publicIP.IsMulticast() {
			return nil, fmt.Errorf("invalid webrtc_public_ip %q", cfg.PublicIP)
		}
	}
	if cfg.Port == 0 {
		return nil, nil
	}
	if cfg.Port < 0 || cfg.Port > 65535 {
		return nil, errors.New("webrtc_udp_port must be between 0 and 65535")
	}
	var listenIP net.IP
	network := "udp"
	if cfg.ListenIP != "" {
		listenIP = net.ParseIP(cfg.ListenIP)
		if listenIP == nil {
			return nil, fmt.Errorf("invalid WebRTC listen IP %q", cfg.ListenIP)
		}
		network = "udp6"
		if listenIP.To4() != nil {
			network = "udp4"
		}
	}
	var settings webrtc.SettingEngine
	settings.SetLite(true)
	settings.SetSCTPMaxMessageSize(MaxDatagramSize)
	// Bound SCTP reassembly across streams while leaving room for bursts.
	settings.SetSCTPMaxReceiveBufferSize(64 * MaxDatagramSize)
	settings.DetachDataChannels()
	networks := []webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6}
	if network == "udp4" {
		networks = []webrtc.NetworkType{webrtc.NetworkTypeUDP4}
	} else if network == "udp6" {
		networks = []webrtc.NetworkType{webrtc.NetworkTypeUDP6}
	}
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if publicIP.IsValid() {
		settings.SetIncludeLoopbackCandidate(publicIP.IsLoopback())
		if network == "udp" {
			networks = []webrtc.NetworkType{webrtc.NetworkTypeUDP4}
			if publicIP.Is6() {
				networks = []webrtc.NetworkType{webrtc.NetworkTypeUDP6}
			}
		}
		if err := settings.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
			External: []string{publicIP.String()}, AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode: webrtc.ICEAddressRewriteReplace,
		}); err != nil {
			return nil, fmt.Errorf("webrtc_public_ip: %w", err)
		}
	}
	if listenIP.IsLoopback() {
		settings.SetIncludeLoopbackCandidate(true)
		settings.SetIPFilter(net.IP.IsLoopback)
	}
	settings.SetNetworkTypes(networks)
	conn, err := net.ListenUDP(network, &net.UDPAddr{IP: listenIP, Port: cfg.Port})
	if err != nil {
		return nil, fmt.Errorf("webrtc_udp_port: %w", err)
	}
	mux := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn})
	settings.SetICEUDPMux(mux)
	return &Server{mux: mux, api: webrtc.NewAPI(webrtc.WithSettingEngine(settings))}, nil
}

func (s *Server) Close() error {
	if s == nil {
		return nil
	}
	return s.mux.Close()
}

type Peer struct {
	pc         *webrtc.PeerConnection
	dc         *webrtc.DataChannel
	opened     chan struct{}
	done       chan struct{}
	once       sync.Once
	candidates int
}

// Answer gathers the mux's host candidates into the SDP answer. The full ICE
// agent in the browser can also trickle candidates over the WebSocket.
func (s *Server) Answer(ctx context.Context, sdp string, receive func([]byte, bool), oversized func()) (*Peer, string, error) {
	offer := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}
	desc, err := offer.Unmarshal()
	if err != nil {
		return nil, "", err
	}
	if len(desc.MediaDescriptions) != 1 || desc.MediaDescriptions[0].MediaName.Media != "application" {
		return nil, "", errors.New("expected a data-only offer")
	}
	// The gateway is ICE Lite. A full ICE client must validate the path
	// before the gateway can send traffic to the remote candidate.
	for _, attr := range desc.Attributes {
		if strings.TrimSpace(attr.Key) == "ice-lite" {
			return nil, "", errors.New("expected a full ICE offer")
		}
	}
	pc, err := s.api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, "", err
	}
	p := &Peer{pc: pc, opened: make(chan struct{}), done: make(chan struct{})}
	dc, err := pc.CreateDataChannel(ChannelLabel, &webrtc.DataChannelInit{
		ID: new(uint16(ChannelID)), Negotiated: new(true), Ordered: new(false), MaxRetransmits: new(uint16),
	})
	if err != nil {
		p.Close()
		return nil, "", err
	}
	p.dc = dc
	dc.OnOpen(func() {
		defer p.fail()
		stream, err := dc.Detach()
		if err != nil {
			return
		}
		close(p.opened)
		// Use a fixed receive buffer at the SCTP stream and report an
		// oversized message before notifying the relay that the path failed.
		var buf [MaxDatagramSize]byte
		for {
			n, isText, err := stream.ReadDataChannel(buf[:])
			if err != nil {
				if errors.Is(err, io.ErrShortBuffer) {
					oversized()
				}
				return
			}
			receive(buf[:n], isText)
		}
	})
	pc.OnDataChannel(func(*webrtc.DataChannel) { p.fail() }) // only the negotiated channel is supported
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateDisconnected, webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
			p.fail()
		}
	})
	if err := pc.SetRemoteDescription(offer); err != nil {
		p.Close()
		return nil, "", err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		p.Close()
		return nil, "", err
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		p.Close()
		return nil, "", err
	}
	select {
	case <-gathered:
		return p, pc.LocalDescription().SDP, nil
	case <-ctx.Done():
		p.Close()
		return nil, "", ctx.Err()
	}
}

func (p *Peer) AddCandidate(c *webrtc.ICECandidateInit) {
	if c != nil && p.candidates < 32 {
		p.candidates++
		// Unsupported candidates (e.g. TCP) can be ignored by this UDP endpoint.
		_ = p.pc.AddICECandidate(*c)
	}
}

func (p *Peer) Opened() <-chan struct{} { return p.opened }
func (p *Peer) Done() <-chan struct{}   { return p.done }
func (p *Peer) fail()                   { p.once.Do(func() { close(p.done) }) }
func (p *Peer) Close() {
	p.fail()
	_ = p.pc.Close()
}

// Send returns false when the datagram should use the WebSocket fallback.
func (p *Peer) Send(pkt []byte) bool {
	select {
	case <-p.done:
		return false
	default:
	}
	if p.dc.ReadyState() != webrtc.DataChannelStateOpen {
		return false
	}
	if p.dc.BufferedAmount() > 64<<10 {
		return true // congested unreliable path, drop the datagram
	}
	if err := p.dc.Send(pkt); err != nil {
		p.fail()
		return false
	}
	return true
}
