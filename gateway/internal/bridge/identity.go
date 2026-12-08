package bridge

import "strconv"

// Identity tokens carried in the IPC open frame.
//
// A player who reconnects through a new WebSocket must be able to reclaim the
// exact dedicated-server slot they left.  The dedicated server can only match
// safely if the gateway supplies a value that survives the reconnect:
//
//   - a verified account id is the strongest identity and is stable across
//     browsers and devices;
//   - otherwise the signed browser-session id (the dxx_sid cookie) is stable
//     for that browser.
//
// Each is folded into a 64-bit token with a namespace prefix, so a session id
// can never collide with an account id.
const (
	fnvOffset64 uint64 = 14695981039346656037
	fnvPrime64  uint64 = 1099511628211
)

func identityHash(prefix, value string) uint64 {
	h := fnvOffset64
	for i := 0; i < len(prefix); i++ {
		h ^= uint64(prefix[i])
		h *= fnvPrime64
	}
	for i := 0; i < len(value); i++ {
		h ^= uint64(value[i])
		h *= fnvPrime64
	}
	return h
}

// clientIdentity derives the stable identity pair sent to the dedicated
// server.  The session identity is kept even when an account is present, so a
// player who signs in or out between reconnects still matches the slot by
// session; the verified account id lets the same account reclaim the slot
// from another browser.  Both are zero when the gateway has neither.
func clientIdentity(sid, account string) (identity, accountID uint64) {
	if account != "" {
		accountID = identityHash("account:", account)
	}
	if sid != "" {
		return identityHash("session:", sid), accountID
	}
	if accountID != 0 {
		return accountID, accountID
	}
	return 0, 0
}

// identityHex is used only in diagnostics and tests.
func identityHex(v uint64) string {
	return "0x" + strconv.FormatUint(v, 16)
}

// Identity derives the stable identity pair the dedicated server receives for a
// browser session or verified account.  Rooms use it to name the players a host
// admitted before the match, so dxx-dedicated can let those players finish
// their first join after the round went live.
func Identity(sid, account string) (identity, accountID uint64) {
	return clientIdentity(sid, account)
}
