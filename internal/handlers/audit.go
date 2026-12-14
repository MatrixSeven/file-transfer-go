package handlers

import (
	"net/netip"
	"path"
	"regexp"
	"strings"

	"chuan/internal/database"
)

func maskMiddle(text string) string {
	r := []rune(text)
	n := len(r)
	if n < 3 {
		return strings.Repeat("*", n)
	}
	keep := min(2, (n-1)/2)
	return string(r[:keep]) + strings.Repeat("*", min(n-2*keep, 4)) + string(r[n-keep:])
}

var extension = regexp.MustCompile(`^\.[a-zA-Z0-9]{1,8}$`)

func maskName(name string) string {
	if name == "" {
		return ""
	}
	base := path.Base(strings.ReplaceAll(name, "\\", "/"))
	ext := path.Ext(base)
	if !extension.MatchString(ext) || base == ext {
		ext = ""
	}
	return maskMiddle(strings.TrimSuffix(base, ext)) + ext
}
func maskIP(ip string) string {
	addr, err := netip.ParseAddr(ip)
	if err != nil {
		return maskMiddle(ip)
	}
	addr = addr.Unmap()
	if addr.Is4() {
		parts := strings.Split(addr.String(), ".")
		return parts[0] + ".*.*." + parts[3]
	}
	parts := strings.Split(addr.WithZone("").StringExpanded(), ":")
	return parts[0] + ":****:…:" + parts[7]
}

func maskEvent(l *database.AuditLog) {
	l.RoomCode = maskMiddle(l.RoomCode)
	l.ClientIP = maskIP(l.ClientIP)
	l.FileName = maskName(l.FileName)
	// Arbitrary user-supplied MIME strings can also contain filenames.
	l.FileType = ""
	switch l.FeatureType {
	case "file_transfer", "text_transfer", "desktop_share", "webrtc", "relay":
	default:
		l.FeatureType = "unknown"
	}
}
