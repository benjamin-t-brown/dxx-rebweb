package bridge

import (
	"encoding/binary"
	"errors"
	"net/netip"
)

// Gateway IPC framing shared with dxx-dedicated (common/main/net_transport.h):
//
//	u16 length | u8 type | u8 family | u32 session | u8[16] ip | u16 port |
//	u64 identity | u64 account | payload
//
// All integers are little-endian; length counts the bytes after itself.
const (
	FrameData  byte = 1
	FrameOpen  byte = 2
	FrameClose byte = 3

	FamilyIPv4 byte = 1
	FamilyIPv6 byte = 2

	lengthSize    = 2
	HeaderSize    = 42
	MaxIPCPayload = 1500
	maxFrameSize  = HeaderSize + MaxIPCPayload
)

// Frame is one decoded IPC frame.
type Frame struct {
	Type     byte
	Family   byte
	Session  uint32
	IP       [16]byte
	Port     uint16
	Identity uint64
	Account  uint64
	Payload  []byte
}

// EncodeFrame serialises a frame without a stable identity.  It is kept for
// callers that do not have one, such as synthetic test fixtures.
func EncodeFrame(typ byte, session uint32, ip netip.Addr, port uint16, payload []byte) ([]byte, error) {
	return EncodeFrameIdentity(typ, session, ip, port, 0, 0, payload)
}

// EncodeFrameIdentity serialises a frame carrying the client's stable signed
// session identity and verified account id (both zero when unknown).
func EncodeFrameIdentity(typ byte, session uint32, ip netip.Addr, port uint16, identity, account uint64, payload []byte) ([]byte, error) {
	if len(payload) > MaxIPCPayload {
		return nil, errors.New("bridge: payload too large")
	}
	if typ != FrameData && len(payload) != 0 {
		return nil, errors.New("bridge: only data frames carry payload")
	}
	b := make([]byte, HeaderSize+len(payload))
	binary.LittleEndian.PutUint16(b[0:], uint16(len(b)-lengthSize))
	b[2] = typ
	ip = ip.Unmap()
	switch {
	case ip.Is4():
		b[3] = FamilyIPv4
		a := ip.As4()
		copy(b[8:], a[:])
	case ip.Is6():
		b[3] = FamilyIPv6
		a := ip.As16()
		copy(b[8:], a[:])
	default:
		return nil, errors.New("bridge: invalid client address")
	}
	binary.LittleEndian.PutUint32(b[4:], session)
	binary.LittleEndian.PutUint16(b[24:], port)
	binary.LittleEndian.PutUint64(b[26:], identity)
	binary.LittleEndian.PutUint64(b[34:], account)
	copy(b[HeaderSize:], payload)
	return b, nil
}

// ErrCorrupt means the IPC stream can no longer be trusted.
var ErrCorrupt = errors.New("bridge: corrupt IPC stream")

// Decode returns the first frame in buf and the bytes consumed.  consumed is 0
// with a nil error if more bytes are needed.  The payload aliases buf.
func Decode(buf []byte) (f Frame, consumed int, err error) {
	if len(buf) < lengthSize {
		return f, 0, nil
	}
	length := int(binary.LittleEndian.Uint16(buf))
	if length < HeaderSize-lengthSize || length > maxFrameSize-lengthSize {
		return f, 0, ErrCorrupt
	}
	total := lengthSize + length
	if len(buf) < total {
		return f, 0, nil
	}
	f.Type, f.Family = buf[2], buf[3]
	if f.Type < FrameData || f.Type > FrameClose || f.Family > FamilyIPv6 {
		return f, 0, ErrCorrupt
	}
	f.Session = binary.LittleEndian.Uint32(buf[4:])
	copy(f.IP[:], buf[8:24])
	f.Port = binary.LittleEndian.Uint16(buf[24:])
	f.Identity = binary.LittleEndian.Uint64(buf[26:])
	f.Account = binary.LittleEndian.Uint64(buf[34:])
	f.Payload = buf[HeaderSize:total]
	if f.Type != FrameData && len(f.Payload) != 0 {
		return f, 0, ErrCorrupt
	}
	return f, total, nil
}
