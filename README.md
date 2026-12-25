<div align="center">
  <img src="docs/images/swift.svg" width="112" alt="文件快传 · 折纸雨燕">

# 文件快传 File&nbsp;Transfer&nbsp;Go

**手机和电脑互传文件，双方只需浏览器。**

无需注册，优先直连。把服务部署在自己的 NAS 上，直连失败时还可用它中转。

[**在线体验**](https://transfer.52python.cn/) · [下载](https://github.com/MatrixSeven/file-transfer-go/releases) · [官网](https://transfer.52python.cn/official/) · [帮助](https://transfer.52python.cn/official/help/) · [反馈](https://github.com/MatrixSeven/file-transfer-go/issues)

**简体中文** · [English](README.en.md)

<img src="docs/images/receiving.png" width="760" alt="接收方通过 P2P 直连传输文件，页面显示连接状态和实时进度">
</div>

> [!TIP]
> **一个面板管理多台服务器上的 Nginx 和域名**
>
> 我们新开源了 [**SuperNGP**](https://github.com/MatrixSeven/SuperNGP)。一条命令接入服务器，无需逐台登录改配置。按域名就能查到请求经过哪台机器、转发到哪个后端，还能查看各站点的流量。HTTPS 证书自动续签并分发到各台服务器。

## 第一次传文件

1. **发送方**打开[文件快传](https://transfer.52python.cn/)，[拖入文件或选择文件夹](docs/images/transfer.png)，点击「生成取件码」。
2. **接收方**扫码或打开分享链接。也可以在同一站点选择「接收文件」，输入 6 位取件码。
3. **接收方**选择需要的文件并开始传输。保存完成前，双方都要保持页面打开。

> 文件由接收方保存。即使使用中转，服务端也不留存供离线下载的副本。启用审计后，数据库可能记录文件名、大小和 IP 等信息。

| 你想做什么 | 如何使用 |
| --- | --- |
| 在家里或办公室搭一个快传站 | [在 NAS 上部署](#nas-私有部署)。一个 Go 程序内嵌传输页和后台，设置保存在 SQLite。 |
| 跨网络发送一整个文件夹 | [查看传输路径](#直连与中转)。保留目录结构，首次直连失败时可按策略中转。 |
| 传到一半断网了 | [从检查点续传](#大文件与断点续传)。接收端需要支持直接写盘。 |
| 控制公网服务器费用 | 在[管理后台](#管理后台)限制 WS 中转的带宽、每日流量和并发房间数。 |

还可以双向发送文字、粘贴图片，或通过 WebRTC 共享屏幕。

## NAS 私有部署

在同一局域网内互传文件，无需向公网开放端口。x86-64 和 ARM64 NAS 均可使用 Docker Compose 或单文件程序。

### Docker Compose · x86-64 和 ARM64

可直接拉取双架构镜像 `docker pull matrixseven/file-transfer-go:v2.0.0`。

如需从源码构建，将本版本源码放到 NAS，在含有 [docker-compose.yml](docker-compose.yml) 的目录运行以下命令。Compose 会从当前源码构建镜像，首次构建需要联网下载依赖。

```bash
docker compose up -d --build
docker compose ps
```

默认端口为 `8080`。假设 NAS 地址是 `192.168.1.10`，在同一局域网的手机或电脑上打开以下地址。

| 入口 | 地址 |
| --- | --- |
| 文件快传 | `http://192.168.1.10:8080/` |
| 管理后台 | `http://192.168.1.10:8080/dashboard/` |

首次登录使用 `admin`。可以在首次启动前设置环境变量 `CHUAN_ADMIN_PASSWORD`（12–72 字节，首尾不能有空白）。未设置时会生成随机密码，仅在可信终端查看并在登录后改密。

```bash
docker compose exec file-transfer-go cat /app/data/initial-admin-password
```

**升级前先备份。** Compose 使用命名卷 `chuan-data` 挂载到 `/app/data`。请停止服务后备份整个数据目录，保留账号、策略及日志。`docker compose down -v` 会删除数据卷。详见[部署与升级检查](docs/deployment.md)。

<details>
<summary>单文件部署 · ARM64 NAS 等平台</summary>

ARM64 NAS 可直接运行 Linux ARM64 二进制文件。可从[发布页](https://github.com/MatrixSeven/file-transfer-go/releases)选择对应版本，或按[本地开发](#本地开发)从源码构建。旧版本功能可能有所不同。

```bash
chmod +x ./file-transfer-server-linux-arm64
CHUAN_OPEN_BROWSER=false ./file-transfer-server-linux-arm64 -port 8080
```

程序启动时会列出可用的本机和局域网地址。默认数据目录为工作目录下的 `data/`，随机初始密码位于 `data/initial-admin-password`。可用 `CHUAN_DATA_DIR` 指定持久化目录，更多选项见 [环境变量示例](.chuan.env.example)。

</details>

<details>
<summary>内网地址自动匹配、反向代理与扫码排查</summary>

生产环境默认沿用浏览器访问的协议、主机名和端口。换 NAS、改映射端口或接入 HTTPS 域名时，通常无需重新编译前端。

例如，将 Compose 端口映射改成 `"18080:8080"`，再运行 `docker compose up -d` 应用新映射。用手机也能访问的 NAS 地址打开首页，生成的分享链接、二维码和 WebSocket 地址会一起使用外部端口。

| 用途 | 地址示例 |
| --- | --- |
| 浏览器入口 | `http://192.168.1.10:18080/` |
| 分享链接与二维码 | `http://192.168.1.10:18080/s/<短码>` |
| WebRTC 信令 | `ws://192.168.1.10:18080/api/ws/webrtc` |
| WS 数据中转 | `ws://192.168.1.10:18080/api/ws/relay` |

- **手机扫码打不开**时，先检查分享地址。`localhost` 指向扫码设备自己，容器内部地址通常也无法从手机访问。请从 NAS 局域网地址重新生成链接。外部端口建议避开开发环境使用的 `3000`、`3001`。
- **使用反向代理**时，建议将服务挂在域名根路径 `/`，保留 `/s/` 和 `/api/`，为上表两个 WebSocket 路径启用 Upgrade。HTTPS 页面会自动使用 `wss://`。

</details>

## 直连与中转

两端通过 Go 服务交换连接信息。下图展示文件数据可能经过的三条路径，每次传输使用其中一条。

```mermaid
flowchart LR
    A[发送设备] -->|WebRTC 直连| B[接收设备]
    A -->|WebRTC| C[TURN 服务器] -->|WebRTC| B
    A -->|WS| D[自建 Go 服务] -->|WS| B
```

| 通道 | 何时使用 | 谁承担文件流量 |
| --- | --- | --- |
| WebRTC 直连 | 两端可直接建立连接 | 两端设备，Go 服务负责信令 |
| WebRTC 经 TURN | 配置了 TURN，且 ICE 选中中继路径 | TURN 服务器 |
| WebSocket 中转 | 文件或文本房间首次建立 WebRTC 连接失败，且后台允许中转 | 运行 Go 服务的 NAS 或公网服务器 |

在「功能管理 → 中继设置」中，可以选择自动回退到 WS、先询问用户或关闭中转。关闭数据中转后，WebRTC 建连仍需要 WebSocket 信令。桌面共享只走 WebRTC。

浏览器通过 ICE 协商 WebRTC 连接。应用结合实际选中的 ICE 候选对和服务端网络信息判断传输路径。两台设备即使共用一个公网出口，也可能经过中继。

## 大文件与断点续传

- **传输前**，建议通过 HTTPS 打开页面。若浏览器支持直接写盘，请选择保存位置。仅用内存接收时，单个文件上限为 **256 MiB**。
- **传输时**，文件按块发送并逐块校验 SHA-256，完成后由接收端确认。内网 HTTP 也能校验文件，但浏览器可能限制写盘、剪贴板和屏幕捕获。
- **断线后**，保持发送页打开。接收方重新加入原房间，写盘权限仍有效时可从已确认的落盘检查点继续。关闭或刷新页面后无法保证恢复。

已建立的 WebRTC 传输中断后会尝试重连，途中不会自动切换到 WS。已使用 WS 的会话也不会被稍后建立的 WebRTC 接管。

## 管理后台

从站点的 `/dashboard/` 进入。家庭自用可以只开启文件传输，并为创建文件房间设置密码。对外提供服务时，还可以单独限制 WS 出站流量。

![管理后台的数据概览、历史趋势与实时连接](docs/images/dashboard.png)

<details>
<summary>查看后台各菜单和统计口径</summary>

| 菜单 | 可查看或配置的内容 |
| --- | --- |
| 数据概览 | 前台在线浏览器数、访问量、独立访客、完成文件数、WebRTC 文件流量和 WS 出站流量，支持 7、30、90 天趋势。 |
| 传输监控 | 查看房间类型、双方连接、通道、进度和速度，必要时关闭房间并使取件码失效。 |
| 功能管理 | 分别开关文件传输、文本传输和桌面共享入口。可配置全局 STUN/TURN、WS 回退策略和中转单文件上限。 |
| 功能管理 → 安全设置 | 控制创建房间时的密码验证。独立密码优先，留空则沿用全局密码。两者都为空时可免密创建，加入房间无需输入创建密码。 |
| 流量与安全 | WS 合计出站限速、每日配额、并发中转房间数，以及 IP 允许或拒绝名单和访问频率限制。 |
| 运行日志 | 按房间和日期查看审计记录，文件名、房间码和 IP 打码显示。可开关审计，按天数和 SQLite 容量目标清理旧日志。 |
| 站点外观 | 更换 Logo、自定义三色渐变和页脚。 |

WS 配额按北京时间零点重置，不计算直连或 TURN 流量。SQLite 容量目标仅用于清理旧审计记录，其他数据仍会占用空间。详见[后台配置与统计口径](docs/dashboard.md)。

</details>

## 本地开发

准备 Go 1.26+、Node.js 22、Yarn Classic 1.22、Make 和 Bash。前端使用 Next.js 15、React 19、TypeScript 和 Tailwind CSS 4。

```bash
make install-deps
make install-dev-tools
make dev
```

运行 `make dev` 前，确保 `air` 在 `PATH` 中。默认前端端口为 `3000`，Go 服务为 `8080`。端口被占用时可改用 `PORT=18080 FRONTEND_PORT=13000 make dev`。

**测试与构建**

```bash
go test ./...
go vet ./...
(cd chuan-next && yarn test && yarn typecheck && yarn lint)
./build-fullstack.sh
```

构建脚本将前端嵌入 Go 程序，在 `dist/` 下输出 Linux、macOS 和 Windows 版本。从 [Go 入口](cmd/)、[后端服务](internal/services/) 或 [前端源码](chuan-next/src/) 开始阅读代码。

[官网与帮助文档](https://github.com/MatrixSeven/file-transfer-go-website) 独立构建和部署。自建传输服务无需构建官网，设置 `CHUAN_WEBSITE_URL` 即可将官网和帮助入口指向自己的站点。

## 双授权

文件快传采用双授权。遵守 AGPL 即可商用，无需另购商业授权。

### 开源授权

[AGPL-3.0-only](LICENSE) 允许个人自用、NAS 部署、企业使用和收费运营。分发软件时，请按许可证要求保留相关声明并提供对应源码。如果你修改了程序并通过网络提供服务，须按第 13 条在显著位置提供入口，让所有与修改版远程交互的用户都能免费获取该版本的对应源码。

### 商业授权

如果你需要闭源分发修改版，或希望运营修改版但不向远程用户提供对应源码，请查看[商业授权说明](COMMERCIAL.md)并[联系作者](https://x.com/_MatrixSeven)另行签约。

此前按 MIT 发布的版本仍适用原许可。第三方组件保留各自的许可证。

---

[AGPL-3.0 原文](LICENSE) · [商业授权](COMMERCIAL.md) · [更新记录](https://github.com/MatrixSeven/file-transfer-go/releases) · [关注作者](https://x.com/_MatrixSeven) · [Logo SVG](docs/images/swift.svg) · [PNG](docs/images/swift.png)
