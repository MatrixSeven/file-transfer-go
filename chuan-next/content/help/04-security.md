---
title: 全局域网部署
icon: Shield
order: 4
---

> **实验性功能**
> 以下方案理论可行，但未经充分验证，请在测试环境中验证后再用于生产。

## 内网部署方案

**1. 部署内网 DNS 服务**

配置内网域名解析，避免直接使用 IP 地址访问

**2. 配置 STUN/TURN 服务**

部署内网 STUN/TURN 服务器，处理 NAT 穿透

**3. 更新服务配置**

在应用设置中配置自定义 STUN/TURN 服务器地址

## STUN/TURN 服务器推荐

- **Coturn**：开源 TURN/STUN 服务器
- **Janus**：WebRTC 网关，包含 STUN/TURN 功能
- **自建方案**：基于 Docker 快速部署

> **配置提示**
> 在应用的设置页面中，可以添加自定义 ICE 服务器：
> - STUN 服务器格式：`stun:your-server.local:3478`
> - TURN 服务器格式：`turn:your-server.local:3478`
> - TURN 服务器需要用户名和密码认证
