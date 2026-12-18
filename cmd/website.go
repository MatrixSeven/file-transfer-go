package main

import (
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"

	"github.com/go-chi/chi/v5"
)

const defaultWebsite = "https://transfer.52python.cn/official/"

func websiteURL() string {
	raw := strings.TrimSpace(os.Getenv("CHUAN_WEBSITE_URL"))
	if raw == "" {
		return defaultWebsite
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		log.Print("CHUAN_WEBSITE_URL 无效，使用默认官网地址")
		return defaultWebsite
	}
	return strings.TrimRight(u.String(), "/") + "/"
}

// Keep old bookmarks working without putting the site back into the application bundle.
func setupWebsiteRoutes(r chi.Router) {
	base := websiteURL()
	for _, path := range []string{"/official", "/official/help", "/help"} {
		target := base
		if path != "/official" {
			target += "help/"
		}
		dest, _ := url.Parse(target)
		redirect := func(w http.ResponseWriter, req *http.Request) {
			// A same-host static mount may only match the trailing-slash URL.
			// Fall back only if the proxy sent that exact URL back to the app.
			if strings.EqualFold(req.Host, dest.Host) && req.URL.Path == dest.Path {
				http.Redirect(w, req, "https://github.com/MatrixSeven/file-transfer-go", http.StatusFound)
				return
			}
			// Never forward transfer codes, tokens or other application query parameters.
			http.Redirect(w, req, target, http.StatusFound)
		}
		for _, route := range []string{path, path + "/"} {
			r.Get(route, redirect)
			r.Head(route, redirect)
		}
	}
}
