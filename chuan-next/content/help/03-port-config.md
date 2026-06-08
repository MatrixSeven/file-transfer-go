---
title: 端口配置
icon: Settings
order: 3
---

## 修改服务端口

以 Linux 为例，将服务绑定到 18080 端口：

```bash
./file-transfer-server-linux-amd64 -port 18080
```

## Docker 端口映射

使用 Docker 时修改端口映射：

```bash
docker run -d -p 18080:8080 matrixseven/file-transfer-go:latest
```

> **端口选择建议**
> - 避免使用系统保留端口（1-1024）
> - 确保选择的端口未被其他服务占用
> - 防火墙需要开放对应端口
> - 建议使用 8080, 3000, 8000 等常用端口
