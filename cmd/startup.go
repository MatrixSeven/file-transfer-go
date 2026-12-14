package main

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"time"
)

// 官方文档地址
const officialDocsURL = "https://transfer.52python.cn/official/"

// getLocalIPs 获取所有本机可访问IP地址（排除回环、链路本地、down的网卡）
func getLocalIPs() []net.IP {
	if ip := net.ParseIP(os.Getenv("CHUAN_NETWORK_IP")); ip != nil {
		if ip.IsLoopback() {
			return nil
		}
		return []net.IP{ip}
	}
	var ips []net.IP
	interfaces, err := net.Interfaces()
	if err != nil {
		return ips
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil {
				continue
			}
			if ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() {
				continue
			}
			ips = append(ips, ip)
		}
	}
	return ips
}

// formatHTTPURL 根据IP和端口生成 HTTP URL（IPv6 自动加方括号）
func formatHTTPURL(ip net.IP, port int) string {
	if ip.To4() != nil {
		return fmt.Sprintf("http://%s:%d/", ip.String(), port)
	}
	return fmt.Sprintf("http://[%s]:%d/", ip.String(), port)
}

// printStartupBanner 打印 Vite 风格的启动信息
func printStartupBanner(port int) {
	ips := getLocalIPs()

	var ipv4s, ipv6s []net.IP
	for _, ip := range ips {
		if ip.To4() != nil {
			ipv4s = append(ipv4s, ip)
		} else {
			ipv6s = append(ipv6s, ip)
		}
	}

	fmt.Println()
	fmt.Printf("  ➜  Local:   http://localhost:%d/\n", port)
	for _, ip := range ipv4s {
		fmt.Printf("  ➜  Network: %s\n", formatHTTPURL(ip, port))
	}
	for _, ip := range ipv6s {
		fmt.Printf("  ➜  Network: %s\n", formatHTTPURL(ip, port))
	}
	fmt.Println()
	fmt.Println("  ➜  press h + enter to show help")
	fmt.Printf("  📖 官方文档: %s\n", officialDocsURL)
	fmt.Println()
}

// pickBestLANIP 选择最适合打开浏览器的局域网 IP
// 优先私有 IPv4，避免明显的 docker/虚拟桥接地址
func pickBestLANIP() net.IP {
	ips := getLocalIPs()

	// 第一优先级：私有 IPv4 中非 docker 桥接的地址
	for _, ip := range ips {
		v4 := ip.To4()
		if v4 == nil || !ip.IsPrivate() {
			continue
		}
		if isLikelyDockerBridge(v4) {
			continue
		}
		return ip
	}
	// 第二优先级：任意私有 IPv4
	for _, ip := range ips {
		if ip.To4() != nil && ip.IsPrivate() {
			return ip
		}
	}
	// 第三优先级：任意 IPv4
	for _, ip := range ips {
		if ip.To4() != nil {
			return ip
		}
	}
	return nil
}

// isLikelyDockerBridge 粗略判断是否是 Docker 默认桥接网段 (172.17.0.0/16)
func isLikelyDockerBridge(ip net.IP) bool {
	v4 := ip.To4()
	if v4 == nil {
		return false
	}
	// 仅排除 docker0 默认网段 172.17.0.0/16。
	// 不强制排除整个 172.16/12 范围，因为用户可能真在用这个网段
	return v4[0] == 172 && v4[1] == 17
}

// shouldOpenBrowser 允许开发热重载关闭浏览器自动打开，避免每次重启都弹出页面。
func shouldOpenBrowser() bool {
	value, exists := os.LookupEnv("CHUAN_OPEN_BROWSER")
	if !exists {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "0", "false", "no", "off":
		return false
	default:
		return true
	}
}

// openBrowser 跨平台打开默认浏览器
func openBrowser(url string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", url).Start()
	case "darwin":
		return exec.Command("open", url).Start()
	case "linux":
		// Headless 检测：无 DISPLAY 和 WAYLAND_DISPLAY 时认定为无图形环境
		if os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
			return fmt.Errorf("无图形环境 (DISPLAY 未设置)，跳过浏览器自动打开")
		}
		if _, err := exec.LookPath("xdg-open"); err != nil {
			return fmt.Errorf("未找到 xdg-open，无法自动打开浏览器")
		}
		return exec.Command("xdg-open", url).Start()
	}
	return fmt.Errorf("不支持的操作系统: %s", runtime.GOOS)
}

// waitForServerReady 轮询等待端口就绪
func waitForServerReady(port int, timeout time.Duration) bool {
	addr := fmt.Sprintf("localhost:%d", port)
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}

// tryOpenBrowser 尝试打开浏览器，失败则静默忽略
func tryOpenBrowser(url string) {
	_ = openBrowser(url)
}

// startInteractiveListener 后台监听标准输入，按 h + Enter 显示帮助
func startInteractiveListener() {
	go func() {
		scanner := bufio.NewScanner(os.Stdin)
		for scanner.Scan() {
			line := strings.TrimSpace(scanner.Text())
			if line == "h" {
				fmt.Println()
				showHelp()
				fmt.Println()
			}
		}
	}()
}
