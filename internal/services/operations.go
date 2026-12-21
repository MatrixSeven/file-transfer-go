package services

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"chuan/internal/database"
)

type Policy struct {
	AuditLimit, Rate, Quota, Rooms, Retention, Requests, Creates, Logins int64
	Allow, Deny                                                          []netip.Prefix
}

func ParsePolicy(c map[string]string) (Policy, error) {
	var p Policy
	for name, dst := range map[string]*int64{
		"relay_kib_s": &p.Rate, "relay_daily_mib": &p.Quota, "relay_rooms": &p.Rooms,
		"audit_max_mib": &p.AuditLimit, "audit_days": &p.Retention, "login_rpm": &p.Logins,
		"ip_rpm": &p.Requests, "create_rpm": &p.Creates,
	} {
		v := c[name]
		if v == "" {
			continue
		}
		n, e := strconv.ParseInt(v, 10, 32)
		if e != nil || n < 0 || (name == "audit_days" && n > 3650) {
			return p, fmt.Errorf("%s 数值无效", name)
		}
		*dst = n
	}
	p.AuditLimit *= 1024 * 1024
	p.Rate *= 1024
	p.Quota *= 1024 * 1024
	for key, dst := range map[string]*[]netip.Prefix{"ip_allow": &p.Allow, "ip_deny": &p.Deny} {
		if len(c[key]) > 16384 {
			return p, fmt.Errorf("IP 列表过长")
		}
		for _, s := range strings.Fields(strings.ReplaceAll(c[key], ",", " ")) {
			prefix, err := netip.ParsePrefix(s)
			if err != nil {
				a, e := netip.ParseAddr(s)
				if e != nil || a.Zone() != "" {
					return p, fmt.Errorf("无效 IP 或 CIDR %q", s)
				}
				a = a.Unmap()
				prefix = netip.PrefixFrom(a, a.BitLen())
			}
			*dst = append(*dst, prefix.Masked())
		}
	}
	if v, ok := c["audit_enabled"]; ok && v != "true" && v != "false" {
		return p, fmt.Errorf("日志开关无效")
	}
	return p, nil
}

type requestWindow struct{ minute, requests, creates, logins int64 }
type Operations struct {
	db                      *sql.DB
	policy                  atomic.Pointer[Policy]
	network                 networkScopeConfig
	mu                      sync.Mutex
	seen                    map[string]map[string]presencePage
	windows                 map[netip.Addr]requestWindow
	traffic                 sync.Mutex
	day                     string
	used, pending, inflight int64
	// Separate pacing from accounting so a sleeping writer cannot block stats.
	pace sync.Mutex

	rates [5]struct{ sec, bytes int64 }
}

func NewOperations(db *sql.DB, network networkScopeConfig) (*Operations, error) {
	c, err := database.GetSiteConfigMap()
	if err != nil {
		return nil, err
	}
	p, err := ParsePolicy(c)
	if err != nil {
		return nil, err
	}
	o := &Operations{db: db, network: network, seen: map[string]map[string]presencePage{}, windows: map[netip.Addr]requestWindow{}}
	o.policy.Store(&p)
	if err = o.rollover(time.Now()); err != nil {
		return nil, err
	}
	return o, nil
}

func (o *Operations) Apply(p Policy) {
	previous := o.policy.Swap(&p)
	if previous.Requests == p.Requests && previous.Logins == p.Logins && previous.Creates == p.Creates {
		return
	}
	o.mu.Lock()
	clear(o.windows)
	o.mu.Unlock()
}

func (o *Operations) Maintain() func() {
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		var cleanup time.Time
		for {
			select {
			case <-stop:
				if err := o.Flush(); err != nil {
					log.Print(err)
				}
				return
			case now := <-tick.C:
				if err := o.Flush(); err != nil {
					log.Print(err)
				}
				if now.After(cleanup) {
					o.prune(now)
					p := o.policy.Load()
					if err := database.PurgeExpired(o.db, now, int(p.Retention), p.AuditLimit); err != nil {
						log.Print(err)
					}
					cleanup = now.Add(time.Minute)
				}
			}
		}
	}()
	return func() { close(stop); <-done }
}

type presencePage struct {
	at                    time.Time
	seq                   uint64
	visitDay              string
	hidden, left, unknown bool
}

type presenceCounts struct {
	foreground, background, unknown int
}

func (o *Operations) prune(now time.Time) presenceCounts {
	o.mu.Lock()
	defer o.mu.Unlock()
	var counts presenceCounts
	for id, pages := range o.seen {
		var visible, hidden, legacy bool
		for tab, page := range pages {
			if now.Sub(page.at) > 65*time.Second {
				delete(pages, tab)
				continue
			}
			if page.left {
				continue
			}
			switch {
			case page.unknown:
				legacy = true
			case page.hidden:
				hidden = true
			default:
				visible = true
			}
		}
		switch {
		case visible:
			counts.foreground++
		case hidden:
			counts.background++
		case legacy:
			counts.unknown++
		}
		if len(pages) == 0 {
			delete(o.seen, id)
		}
	}
	for ip, w := range o.windows {
		if w.minute != now.Unix()/60 {
			delete(o.windows, ip)
		}
	}
	return counts
}

func requestAddress(r *http.Request, cfg networkScopeConfig) netip.Addr {
	addr := parseSocketAddress(r.RemoteAddr)
	if !isTrustedProxy(addr, cfg.TrustedProxies) {
		return addr
	}
	chain := strings.Join(r.Header.Values("X-Forwarded-For"), ",")
	if chain == "" {
		chain = r.Header.Get("X-Real-IP")
	}
	hops := strings.Split(chain, ",")
	for i := len(hops) - 1; i >= 0 && isTrustedProxy(addr, cfg.TrustedProxies); i-- {
		next := parseAddress(hops[i])
		if !next.IsValid() {
			break
		}
		addr = next
	}
	return addr
}

func (o *Operations) Guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		// Keep authenticated administration reachable for policy recovery.
		login := path == "/api/dashboard/login"
		if (!login && strings.HasPrefix(path, "/api/dashboard/")) || path == "/api/demo-mode" || path == "/dashboard" || strings.HasPrefix(path, "/dashboard/") || strings.HasPrefix(path, "/_next/") {
			next.ServeHTTP(w, r)
			return
		}
		ip := requestAddress(r, o.network)
		p := o.policy.Load()
		if !login && (isTrustedProxy(ip, p.Deny) || len(p.Allow) > 0 && !isTrustedProxy(ip, p.Allow)) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(403)
			json.NewEncoder(w).Encode(map[string]any{"success": false, "message": "此 IP 无访问权限"})
			return
		}
		if (p.Requests > 0 || p.Creates > 0 || p.Logins > 0) && (strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/ws/")) {
			now := time.Now().Unix()
			o.mu.Lock()
			v := o.windows[ip]
			if v.minute != now/60 {
				v = requestWindow{minute: now / 60}
			}
			if login {
				v.logins++
			} else {
				v.requests++
			}
			create := path == "/api/create-room"
			if create {
				v.creates++
			}
			o.windows[ip] = v
			o.mu.Unlock()
			loginLimited := login && p.Logins > 0 && v.logins > p.Logins
			publicLimited := !login && p.Requests > 0 && v.requests > p.Requests
			createLimited := create && p.Creates > 0 && v.creates > p.Creates
			if loginLimited || publicLimited || createLimited {
				w.Header().Set("Retry-After", strconv.FormatInt(60-now%60, 10))
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(429)
				json.NewEncoder(w).Encode(map[string]any{"success": false, "message": "请求过于频繁，请稍后再试"})
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

var visitorID = regexp.MustCompile("^[a-zA-Z0-9_-]{16,80}$")

func (o *Operations) Presence(w http.ResponseWriter, r *http.Request) {
	var v struct {
		ID, Tab     string
		View, Leave bool
		Hidden      *bool
		Seq         uint64
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 512)).Decode(&v) != nil || !visitorID.MatchString(v.ID) ||
		(v.Tab != "" && (!visitorID.MatchString(v.Tab) || v.Seq == 0)) {
		w.WriteHeader(400)
		return
	}
	now := time.Now()
	day := database.Day(now)
	page := presencePage{
		at: now, seq: v.Seq, left: v.Leave,
		hidden:  v.Hidden != nil && *v.Hidden,
		unknown: v.Tab == "" || v.Hidden == nil,
	}
	o.mu.Lock()
	pages := o.seen[v.ID]
	if pages == nil {
		pages = make(map[string]presencePage)
		o.seen[v.ID] = pages
	}
	prev := pages[v.Tab]
	// Keep pagehide as a short-lived tombstone. A slow request from the
	// previous tab state must not put a closed page back online.
	fresh := v.Tab == "" || v.Seq > prev.seq
	// Hidden heartbeats can cross midnight without a new visit.
	page.visitDay = prev.visitDay
	visible := fresh && !page.hidden && !page.unknown
	record := !v.Leave && (v.View || (visible && prev.visitDay != day))
	if record {
		page.visitDay = day
	}
	if fresh {
		pages[v.Tab] = page
	}
	o.mu.Unlock()
	if record {
		if err := database.RecordVisit(o.db, day, v.ID, v.View); err != nil {
			w.WriteHeader(500)
			return
		}
	}
	w.WriteHeader(204)
}

func (o *Operations) flushLocked() error {
	if o.pending == 0 {
		return nil
	}
	if err := database.AddUsage(o.db, database.Usage{Day: o.day, WSBytes: o.pending}); err != nil {
		return err
	}
	o.pending = 0
	return nil
}

func (o *Operations) Flush() error {
	o.traffic.Lock()
	defer o.traffic.Unlock()
	return o.flushLocked()
}

func (o *Operations) rollover(now time.Time) error {
	day := database.Day(now)
	if day == o.day {
		return nil
	}
	if err := o.flushLocked(); err != nil {
		return err
	}
	u, err := database.History(o.db, now, 1)
	if err != nil {
		return err
	}
	o.day = day
	o.used = u[0].WSBytes
	o.inflight = 0
	return nil
}

func (o *Operations) paceFrame(n int64, closed <-chan struct{}) bool {
	if o.policy.Load().Rate == 0 {
		return true
	}
	o.pace.Lock()
	defer o.pace.Unlock()
	rate := o.policy.Load().Rate
	if rate == 0 {
		return true
	}
	// Charge in small increments to notice policy changes during long waits.
	remaining := n
	for remaining > 0 {
		rate = o.policy.Load().Rate
		if rate == 0 {
			return true
		}
		quantum := min(remaining, max(1, rate/4))
		wait := time.Duration(quantum * int64(time.Second) / rate)
		select {
		case <-closed:
			return false
		case <-time.After(wait):
		}
		remaining -= quantum
	}
	return true
}

// Reserve before writing so simultaneous rooms cannot exceed the shared cap.
// When capped, persist the debit ahead of delivery, refund a failed write.
func (o *Operations) reserve(n int64) (func(bool), error) {
	o.traffic.Lock()
	defer o.traffic.Unlock()
	if err := o.rollover(time.Now()); err != nil {
		return nil, err
	}
	cap := o.policy.Load().Quota
	if cap > 0 && o.used+o.inflight+n > cap {
		return nil, fmt.Errorf("今日 WS 流量配额已用完")
	}
	day := o.day
	if cap > 0 {
		if err := database.AddUsage(o.db, database.Usage{Day: day, WSBytes: o.pending + n}); err != nil {
			return nil, err
		}
		o.pending = 0
	}
	o.inflight += n
	return func(ok bool) {
		o.traffic.Lock()
		defer o.traffic.Unlock()
		delta := int64(0)
		if cap > 0 {
			delta -= n
		}
		if ok {
			delta += n
			sec := time.Now().Unix()
			bucket := &o.rates[sec%5]
			if bucket.sec != sec {
				bucket.sec = sec
				bucket.bytes = 0
			}
			bucket.bytes += n
		}
		if day == o.day {
			o.inflight -= n
			if ok {
				o.used += n
			}
			o.pending += delta
		} else if delta != 0 {
			if err := database.AddUsage(o.db, database.Usage{Day: day, WSBytes: delta}); err != nil {
				log.Print(err)
			}
		}
	}, nil
}

func (o *Operations) Snapshot(days int) (map[string]any, error) {
	now := time.Now()
	online := o.prune(now)
	o.traffic.Lock()
	defer o.traffic.Unlock()
	if err := o.flushLocked(); err != nil {
		return nil, err
	}
	rows, err := database.History(o.db, now, days)
	if err != nil {
		return nil, err
	}
	// A durable quota debit can include writes that are still in flight.
	if database.Day(now) == o.day {
		rows[len(rows)-1].WSBytes = o.used
	}
	var b int64
	for _, v := range o.rates {
		if now.Unix()-v.sec < 5 {
			b += v.bytes
		}
	}
	p := o.policy.Load()
	return map[string]any{"online": online.foreground, "foreground": online.foreground, "background": online.background, "unknown": online.unknown,
		"history": rows, "bps": b / 5, "quota": p.Quota, "rate": p.Rate, "limit": p.Rooms}, nil
}
