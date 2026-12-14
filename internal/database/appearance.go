package database

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf8"
)

var gradientColors = regexp.MustCompile(`^#[a-fA-F0-9]{6}(,#[a-fA-F0-9]{6}){2}$`)

type Appearance struct {
	Logo       string `json:"logo"`
	Footer     bool   `json:"footer"`
	FooterText string `json:"footer_text"`
	Gradient   string `json:"gradient"`
}

func (a *Appearance) Validate() error {
	a.Logo = strings.TrimSpace(a.Logo)
	a.FooterText = strings.TrimSpace(a.FooterText)
	if utf8.RuneCountInString(a.FooterText) > 200 {
		return fmt.Errorf("页脚限 200 个字符")
	}
	if a.Gradient != "" && !gradientColors.MatchString(a.Gradient) {
		return fmt.Errorf("渐变配色需要三个六位十六进制色值")
	}
	if a.Logo == "" {
		return nil
	}
	if strings.HasPrefix(a.Logo, "data:") {
		prefix, raw, _ := strings.Cut(a.Logo, ",")
		img, err := base64.StdEncoding.DecodeString(raw)
		if err == nil && len(img) <= 512*1024 {
			mime := http.DetectContentType(img)
			if (mime == "image/png" || mime == "image/jpeg" || mime == "image/webp") && prefix == "data:"+mime+";base64" {
				return nil
			}
		}
		return fmt.Errorf("请上传不超过 512 KiB 的 PNG、JPEG 或 WebP 图片")
	}
	u, err := url.Parse(a.Logo)
	if err != nil || len(a.Logo) > 2048 || u.User != nil || strings.ContainsAny(a.Logo, "\\\n\r") || !((u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" || strings.HasPrefix(a.Logo, "/") && !strings.HasPrefix(a.Logo, "//")) {
		return fmt.Errorf("Logo 请使用 HTTP(S) 链接或站内绝对路径")
	}
	return nil
}
func ReadAppearance() (Appearance, error) {
	var a Appearance
	err := DB.QueryRow("SELECT logo,show_footer,footer_text,gradient FROM ui_configs WHERE id=1").Scan(&a.Logo, &a.Footer, &a.FooterText, &a.Gradient)
	return a, err
}
func SaveAppearance(a Appearance) error {
	_, err := DB.Exec("UPDATE ui_configs SET logo=?,show_footer=?,footer_text=?,gradient=? WHERE id=1", a.Logo, a.Footer, a.FooterText, a.Gradient)
	return err
}
