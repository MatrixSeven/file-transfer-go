package main

import (
	"log"
	"os"

	"chuan/internal/database"
	authMw "chuan/internal/middleware"
)

func main() {
	// 检查是否需要显示帮助
	if len(os.Args) > 1 && (os.Args[1] == "-h" || os.Args[1] == "--help") {
		showHelp()
		return
	}

	// 加载配置
	config := loadConfig()

	// 记录配置信息
	logConfig(config)

	// 设置演示模式
	authMw.DemoModeEnabled = config.DemoMode
	if config.DemoMode {
		log.Println("⚠️ 当前为演示环境，管理后台只读")
	}

	// 初始化数据库
	if err := database.Init(config.DataDir); err != nil {
		log.Fatalf("❌ 数据库初始化失败: %v", err)
	}
	defer database.Close()

	// 设置路由
	router, stopOperations := setupRouter()
	defer stopOperations()

	// 运行服务器（包含启动和优雅关闭）
	RunServer(config, router)
}
