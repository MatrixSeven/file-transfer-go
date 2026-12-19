# 部署与升级检查

## 版本和构建

先确认 `git status --short --branch`。仓库 Compose 构建当前工作目录，镜像为 `chuan:local`，不再拉取远程 `latest` 充当当前版本。使用 Docker Compose v2：

```sh
docker compose up -d --build
docker compose ps
docker compose logs --tail=50 file-transfer-go
```

构建会运行前端测试、类型检查、lint、静态导出，以及 Go 测试、vet 和编译。未通过即停止构建。线上应使用 Go 内嵌静态前端，不使用 Next.js 开发服务器。

可在发布前运行 `node scripts/smoke-container.mjs chuan:local`（Node.js 22+）。它只使用指定的本地镜像，在临时容器、独立数据卷和随机本机端口中检查启动、健康检查、后台登录、改密与重建持久化，结束后清理测试容器和测试卷，不接触现有部署数据。

如果构建环境访问 Go 官方代理超时，可以显式使用可访问的代理，例如 `docker compose build --build-arg GOPROXY=https://goproxy.cn,direct`，随后使用 `docker compose up -d --no-build --pull never` 启动已构建的镜像；不需要关闭依赖校验。

## 先保留数据，再升级

数据库、后台密码、功能设置、ICE 配置和日志都在数据目录，不是无状态配置。原有部署升级时：

1. 先结束正在进行的传输，停止旧服务后备份整个数据目录（包含 SQLite 的 WAL/SHM 文件）。
2. 二进制部署继续使用原 `CHUAN_DATA_DIR`，默认仍是工作目录下的 `data`。
3. Docker 部署把原数据复制到新服务使用的卷，并让容器 UID/GID `10001:10001` 能读写。检查实际卷名：`docker compose config --volumes`，不要假设命名卷与宿主机 `./data` 自动互通。
4. 启动后确认原有后台配置、账号和日志还在，再恢复对外访问。不要运行 `docker compose down -v`，它会删除命名卷。

空卷只适用于新安装。不要让容器以 root 运行来掩盖数据目录权限问题；镜像已预建并授权 `/app/data`。

## 管理员初始化

- 账号为 `admin`。新装不再使用 `admin/admin`。
- 可在首次启动前设置 `CHUAN_ADMIN_PASSWORD`（12–72 字节，首尾不能有空白）。密码不会写入日志或公开 API，也不会在每次重启时覆盖已修改的密码。
- 未设置时生成 192 位随机密码，保存为数据目录的 `initial-admin-password`，权限为 `0600`。在容器中通过 `docker compose exec file-transfer-go cat /app/data/initial-admin-password` 查看，仅在可信本机使用此命令。
- 旧数据库仍为 `admin/admin` 时会自动更换密码，同时注销旧管理员会话；已有非默认密码保持不变。
- 随机密码文件只记录初始密码，后台改密后不会更新。妥善保管数据目录和备份，不要把它们公开、提交 Git 或打进镜像。

## 网络与恢复行为

- 文件房间首次配对时，如果双方直接通过内网 IP 访问服务，或服务端确认双方公网出口相同，优先交换本地 ICE 候选。其他候选继续收集，约 650 毫秒后放行，连接成功或失败时可提前放行。重新加入和续传不增加这段等待。
- 反向代理部署时，仅将实际可信的代理地址段加入 `TRUSTED_PROXY_CIDRS`。边缘代理应覆盖客户端提交的 `X-Forwarded-For` 和 `X-Real-IP`，确保首个地址可信。无法确认来源时按出口未知处理，仍可正常协商。详见[连接时序](../P2P_WS_FALLBACK_TIMELINE.md)。
- 初始 P2P 建连失败时，文件/文本可根据中继设置使用 WS。
- P2P 一旦成功，当前房间锁定 P2P；传输中或空闲时均不自动改为 WS。断线时暂停，重连后由接收端从已确认、已落盘的检查点恢复。没有持久化文件写入能力时不能保证跨页面恢复。
- 同一房间重试不会解除 P2P 锁；主动退出后重新建连才是新一次通道选择。
- 已使用 WS 的会话不会被迟到的 P2P 接管。不在传输过程中自动双向换路。
- 桌面共享不使用 WS 数据中继，也不会因内网路径提示而改成 WS。
- LAN HTTP 可以生成文件 ID、执行 SHA-256/链式完整性校验。浏览器对桌面共享、直接落盘、剪贴板等安全上下文的限制仍然存在；对外部署及大文件持久化接收推荐 HTTPS。

正式发布前至少验证：小文件/文件夹/文本收发、P2P 中途断线并重连续传、初始 P2P 不可用时 WS 收发、容器重建后配置和密码保留。

## 官网与帮助文档

应用发布包仅内嵌传输页和管理后台。官网与帮助单独部署，详见[静态站点说明](https://github.com/MatrixSeven/file-transfer-go-website)。自建官网时，在 Go 服务或 Compose 环境中设置 `CHUAN_WEBSITE_URL` 指向官网根地址。仅修改该地址时，重启服务或重建容器即可，无需重新编译前端。
