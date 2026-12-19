# 文件传输的连接状态与选路

信令 WS 负责配对和交换连接信息。文件数据使用 WebRTC 数据通道或 WS 中转。WebRTC 可能选中直连，也可能选中 TURN。页面将连接阶段、实际线路、文件进度分开展示。

## 首次配对

```mermaid
sequenceDiagram
    participant S as 发送端
    participant W as 信令服务
    participant R as 接收端
    S->>W: 加入房间
    W-->>S: session-ready
    R->>W: 加入房间
    W-->>R: session-ready
    W-->>S: peer-joined (preferHost)
    W-->>S: network-hint
    W-->>R: network-hint (preferHost)
    S->>W: offer
    W-->>R: offer
    R->>W: answer
    W-->>S: answer
    Note over S,R: 协商期间经信令增量交换 ICE 候选
    alt WebRTC 数据通道打开
        S->>R: DataChannel
    else 首次建连失败且允许中转
        S->>W: relay-request
        W-->>R: relay-request
        Note over S,R: 双方连接 WS 中转服务，等待配对就绪
    end
```

- 信令 WebSocket 打开后，收到服务端的 `session-ready` 才表示房间注册成功。发送方负责发起初次协商，发送方重连后也由发送方发起。
- 同一配对复用正在创建的 PeerConnection。收到 offer 时应处于 `stable`，收到 answer 时应处于 `have-local-offer`。远端描述尚未设置时缓存当前连接的候选，设置成功后依次添加。旧连接的异步结果不能更新新连接。
- 文件房间首次配对时，服务端根据完整可信的公网出口或双方直接访问内网服务的证据决定 `preferHost`。打码后的 IP、速度和 RTT 都不参与判定。
- 启用时关闭候选预收集池，通过独立信令发送候选。浏览器照常采集和检查。首个候选出现后立即发送 host（含 mDNS），暂存映射候选、TURN 候选和结束标记。约 650 毫秒后放行，ICE 连通或失败时提前放行。浏览器后台计时器可能延迟。
- 其他情况和重新加入沿用普通 ICE。应用不强制选定候选对，不为测速或改变线路重启 ICE。

## 页面状态

| 阶段 | 页面提示 | 判断依据 |
| --- | --- | --- |
| `idle` | 未连接或已断开 | 没有可用会话 |
| `signaling` | 正在加入房间 | 等待服务端确认 |
| `waiting-peer` | 等待发送方或接收方 | 已注册，尚未配对或对端离开 |
| `negotiating` | 正在协商连接 | 创建连接并交换 SDP |
| `ice-checking` | 正在检测网络 | ICE 检查或连接建立中 |
| `opening-data` | 正在建立数据通道 | PeerConnection 已连接，DataChannel 尚未打开 |
| `p2p-ready` | WebRTC 已连接、P2P 直连或 TURN 中转 | 数据通道已打开，根据选中的候选对展示线路 |
| `relay-connecting` | 正在连接 WS 中转 | 等待中转配对 |
| `relay-ready` | WS 中转已连接或具体中转范围 | 中转通道就绪 |
| `recovering` | 正在重连 | 连接中断，等待恢复 |

数据通道仍可用时，信令中断单独提示。监控中的出口关系、疑似局域网和 NAT 回环判定见[后台说明](docs/dashboard.md)。

## 超时与恢复

以下事件触发策略检查。实际动作还取决于当前连接是否恢复、是否已选定传输通道、中转开关与房间类型。

| 事件 | 检查时机 |
| --- | --- |
| `ice-failed`、`connection-failed` | 失败后留 3 秒恢复 |
| `ice-disconnected-timeout` | ICE 断开持续 8 秒 |
| `p2p-connecting-timeout` | 连接建立持续 10 秒 |
| `peer-connected-timeout` | 收到 peer-joined 并完成建连准备后 15 秒仍未就绪 |
| `datachannel-error`、`datachannel-close` | 打开过的通道异常，留 3 秒恢复 |
| `peer-relay-request` | 收到对端的中转请求 |

- 仅在首次建连失败且策略允许时尝试 WS 中转。桌面共享不使用 WS 数据中转。WS 接管后忽略迟到的 WebRTC 事件。
- 已成功建立 WebRTC 的房间保持原传输方式。同一房间断线重试时，接收端从有效检查点恢复。发送方的文件和会话凭据依赖原页面。
- 心跳、房间释放与传输进度是独立的时钟。信令每 30 秒发 Ping，90 秒未收到 Pong 判离线。仅发送方意外掉线且接收方还在时，保留 2 分钟。发送方在线时接收端可重新加入。双方都掉线则释放已接入过的房间。

## 代码入口

- [服务端配对](internal/services/session_policy.go) 和 [出口判定](internal/services/network_scope.go)
- [信令与连接生命周期](chuan-next/src/hooks/connection/useWebRTCConnectionCore.ts)、[SDP 协商](chuan-next/src/hooks/connection/remoteNegotiation.ts)、[ICE 候选发送](chuan-next/src/hooks/connection/hostFirstIce.ts)
- [超时配置](chuan-next/src/hooks/connection/connectionPolicy.ts)、[连接状态文案](chuan-next/src/hooks/connection/connectionStatusView.ts)、[线路采样](chuan-next/src/hooks/connection/networkRoute.ts)
