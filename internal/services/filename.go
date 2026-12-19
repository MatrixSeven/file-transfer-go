package services

import (
	"path"
	"regexp"
	"strings"
)

var filenameControls = regexp.MustCompile(`\p{C}`)
var filenameExtension = regexp.MustCompile(`^\.[a-zA-Z0-9]{1,8}$`)

// MaskFileName is shared by audit responses and transfer monitoring.
// Keep the rules in sync with maskedFileName in monitorProgress.ts.
func MaskFileName(name string) string {
	if name == "" {
		return ""
	}
	base := filenameControls.ReplaceAllString(name[strings.LastIndexAny(name, "/\\")+1:], "")
	ext := path.Ext(base)
	if base == ext || !filenameExtension.MatchString(ext) {
		ext = ""
	}
	stem := []rune(strings.TrimSuffix(base, ext))
	switch n := len(stem); {
	case n <= 2:
		return strings.Repeat("*", max(n, 1)) + ext
	case n == 3:
		return string(stem[0]) + "**" + ext
	case n <= 8:
		return string(stem[0]) + strings.Repeat("*", n-2) + string(stem[n-1]) + ext
	default:
		// Limit both the number of visible characters and the size of reports.
		stem = stem[:min(n, 16)]
		for i := range stem {
			if i%4 != 0 {
				stem[i] = '*'
			}
		}
		return string(stem) + ext
	}
}
