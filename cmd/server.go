package main

import (
	"context"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

// Server 服务器结构
type Server struct {
	httpServer *http.Server
	config     *Config
}

// NewServer 创建新的服务器实例
func NewServer(config *Config, handler http.Handler) *Server {
	return &Server{
		httpServer: &http.Server{
			Addr:         fmt.Sprintf(":%d", config.Port),
			Handler:      handler,
			ReadTimeout:  30 * time.Second,
			WriteTimeout: 30 * time.Second,
			IdleTimeout:  120 * time.Second,
		},
		config: config,
	}
}

// Start 启动服务器
func (s *Server) Start() error {
	addr := os.Getenv("CHUAN_NETWORK_IP")
	if addr == "" {
		return s.httpServer.ListenAndServe()
	}
	ip := net.ParseIP(addr)
	if ip == nil || ip.IsUnspecified() {
		return fmt.Errorf("CHUAN_NETWORK_IP 必须是具体的本机 IP")
	}
	if !ip.Equal(net.IPv4(127, 0, 0, 1)) {
		listener, err := net.Listen("tcp", net.JoinHostPort(ip.String(), fmt.Sprint(s.config.Port)))
		if err != nil {
			return err
		}
		defer listener.Close()
		go func() {
			if err := s.httpServer.Serve(listener); err != nil && err != http.ErrServerClosed {
				log.Printf("网络监听失败: %v", err)
			}
		}()
	}
	local, err := net.Listen("tcp4", "127.0.0.1"+s.httpServer.Addr)
	if err != nil {
		return err
	}
	return s.httpServer.Serve(local)
}

// Stop 停止服务器
func (s *Server) Stop(ctx context.Context) error {
	log.Println("🛑 正在关闭服务器...")
	return s.httpServer.Shutdown(ctx)
}

// WaitForShutdown 等待关闭信号并优雅关闭
func (s *Server) WaitForShutdown() {
	// 等待中断信号
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	// 设置关闭超时
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := s.Stop(ctx); err != nil {
		log.Fatal("❌ 服务器强制关闭:", err)
	}

	log.Println("✅ 服务器已退出")
}

// RunServer 运行服务器（包含启动和优雅关闭）
func RunServer(config *Config, handler http.Handler) {
	server := NewServer(config, handler)

	// 启动服务器
	go func() {
		if err := server.Start(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("❌ 服务器启动失败: %v", err)
		}
	}()

	// 等待端口就绪后打印启动横幅并打开浏览器
	if waitForServerReady(config.Port, 5*time.Second) {
		printStartupBanner(config.Port)

		if shouldOpenBrowser() {
			// 选择最佳局域网 IP 打开浏览器
			if ip := pickBestLANIP(); ip != nil {
				tryOpenBrowser(formatHTTPURL(ip, config.Port))
			} else {
				log.Printf("⚠️ 未检测到可用局域网 IP，请手动访问 http://localhost:%d/", config.Port)
			}
		}

		// 启动交互式输入监听（h + enter 显示帮助）
		startInteractiveListener()
	} else {
		log.Printf("⚠️ 服务器启动超时，未打印访问地址")
	}

	// 等待关闭信号
	server.WaitForShutdown()
}
