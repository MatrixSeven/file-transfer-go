---
title: 部署指南
icon: Server
order: 1
children:
  - id: docker-deployment
    title: Docker 部署
    icon: Container
  - id: binary-deployment
    title: 二进制部署
    icon: Download
  - id: build-deployment
    title: 自行构建
    icon: Code
---

文件传输工具支持多种部署方式，您可以根据自己的需求选择最适合的部署方案。

## Docker 部署 {#docker-deployment}

### 方法一：使用 Docker Compose（推荐）

```bash
git clone https://github.com/MatrixSeven/file-transfer-go.git
cd file-transfer-go
docker-compose up -d
```

### 方法二：直接使用 Docker 镜像

```bash
docker run -d -p 8080:8080 --name file-transfer-go matrixseven/file-transfer-go:latest
```

> **部署提示**
> - Docker Compose 方式会自动处理依赖和网络配置
> - 服务启动后访问 `http://localhost:8080`
> - 可以通过修改 `docker-compose.yml` 自定义端口

## 二进制部署 {#binary-deployment}

### 下载预编译版本

前往 [GitHub Releases 页面](https://github.com/MatrixSeven/file-transfer-go/releases/) 下载对应系统的二进制包。

**支持的平台：**

- Linux (AMD64/ARM64)
- Windows (AMD64)
- macOS (AMD64/ARM64)

### 启动服务

下载后直接运行可执行文件即可：

```bash
# Linux/macOS
chmod +x file-transfer-server-linux-amd64
./file-transfer-server-linux-amd64

# Windows
file-transfer-server-windows-amd64.exe
```

> **注意**
> - 首次运行可能需要防火墙授权
> - 默认端口为 8080，可通过参数修改
> - 建议在生产环境使用 systemd 等进程管理工具

## 自行构建 {#build-deployment}

### 环境要求

- Go 1.21 或更高版本
- Node.js 18 或更高版本
- Git

### 构建步骤

```bash
git clone https://github.com/MatrixSeven/file-transfer-go.git
cd file-transfer-go
./build-fullstack.sh
./dist/file-transfer-go
```

> **构建注意**
> - 确保网络畅通，需要下载 Go 模块和 npm 包
> - 首次构建可能需要较长时间
> - 构建脚本会自动处理前后端的编译和打包
