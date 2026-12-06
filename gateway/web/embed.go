// Package web embeds the static browser assets served by dxx-gateway.
package web

import "embed"

// Admin is the Web Admin dashboard (index.html, admin.css, admin.js).
//
//go:embed admin
var Admin embed.FS
