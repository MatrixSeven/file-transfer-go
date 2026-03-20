# P2P / WS Fallback State Machine

本文档对应当前代码实现，覆盖：

- P2P 建立流程
- WS relay 降级流程
- `connectionPhase` 状态机
- `fallbackReason` 触发条件
- relay 接管与回切规则
- 用户界面文案如何由内部状态映射出来

当前实现的关键前提：

- 已移除 `network_hint`
- 已取消人工 `host-only` 候选延迟
- ICE candidate 完全按浏览器原生优先级参与竞争
- P2P 失败后不是立刻切 relay，而是按触发类型进入宽限期再评估

## Actors

- `Sender`：发送端浏览器
- `Receiver`：接收端浏览器
- `Signal WS`：`/api/ws/webrtc`
- `Relay WS`：`/api/ws/relay`
- `PC`：`RTCPeerConnection`
- `DC`：`RTCDataChannel(shared-channel)`

## End-To-End Sequence

```mermaid
sequenceDiagram
    autonumber
    participant S as Sender
    participant SIG as Signal WS
    participant R as Receiver
    participant RELAY as Relay WS

    S->>SIG: connect(code, sender)
    SIG-->>S: ws open
    Note over S: phase = waiting-peer

    R->>SIG: connect(code, receiver)
    SIG-->>R: ws open
    SIG-->>S: peer-joined(role=receiver)
    SIG-->>R: peer-joined(role=sender)
    Note over S,R: phase = negotiating

    S->>S: createPeerConnection()
    S->>S: createDataChannel(shared-channel)
    S->>S: createOffer + setLocalDescription
    S->>SIG: offer

    R->>R: createPeerConnection()
    SIG-->>R: offer
    R->>R: setRemoteDescription(offer)
    R->>R: createAnswer + setLocalDescription
    R->>SIG: answer
    SIG-->>S: answer
    S->>S: setRemoteDescription(answer)

    par ICE trickle
        S->>SIG: ice-candidate(host / srflx / prflx)
        R->>SIG: ice-candidate(host / srflx / prflx)
    and Remote candidate handling
        SIG-->>S: remote ice-candidate
        SIG-->>R: remote ice-candidate
        Note over S,R: remoteDescription 未准备好时先缓存\nsetRemoteDescription 后再 flush
    end

    alt P2P 成功
        S->>S: ice connected/completed
        R->>R: ice connected/completed
        S->>S: connectionState = connected
        R->>R: connectionState = connected
        R-->>S: ondatachannel(shared-channel)
        S->>S: dataChannel open
        R->>R: dataChannel open
        Note over S,R: transportMode = p2p\nphase = p2p-ready
    else P2P 超时 / 失败 / 中断
        S->>S: requestRelayFallback(reason)
        Note over S: failed 类事件先进入宽限期
        S->>SIG: relay-request
        S->>RELAY: connect /api/ws/relay
        SIG-->>R: relay-request
        R->>RELAY: connect /api/ws/relay
        RELAY-->>S: relay-ready / relay-peer-joined
        RELAY-->>R: relay-ready / relay-peer-joined
        Note over S,R: transportMode = relay\nphase = relay-ready
    end
```

## Connection Phase State Machine

`connectionPhase` 是前端 store 里的显式阶段字段，用来代替之前分散的隐式状态判断。

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> signaling: connect()
    signaling --> waiting_peer: Signal WS open
    waiting_peer --> negotiating: peer-joined
    negotiating --> ice_checking: offer / answer / ICE checking
    ice_checking --> p2p_ready: PC connected / DC open
    ice_checking --> relay_connecting: fallback timeout or failed after grace
    waiting_peer --> relay_connecting: peer relay-request
    negotiating --> relay_connecting: peer relay-request
    relay_connecting --> relay_ready: relay-ready / relay-peer-joined
    relay_ready --> p2p_ready: relay已接管但尚未开始传输，晚到P2P成功
    p2p_ready --> waiting_peer: peer disconnection
    relay_ready --> waiting_peer: relay peer left / peer rejoin
    waiting_peer --> idle: disconnect / ws close
    p2p_ready --> idle: disconnect / ws close
    relay_ready --> idle: disconnect / ws close
```

## Phase Definitions

| `connectionPhase` | 含义 | 典型入口事件 | 典型出口事件 |
| --- | --- | --- | --- |
| `idle` | 无活动连接 | 初始状态、主动断开、WS 关闭 | `connect()` |
| `signaling` | 正在连接信令服务器 | `connect()` | `ws.onopen` |
| `waiting-peer` | 信令已连通，等待对方 | `ws.onopen`、对方离开后回到等待 | `peer-joined`、`relay-request` |
| `negotiating` | 已检测到对方，开始 PC/SDP 协商 | `peer-joined` | `offer/answer` 交换后进入 `ice-checking`，或收到 `relay-request` |
| `ice-checking` | 正在尝试建立 P2P | ICE checking、`connectionState=connecting` | `p2p-ready` 或 `relay-connecting` |
| `p2p-ready` | P2P 已建立，可直接传输 | `connectionState=connected`、`DC open` | 对方断开、主动断开 |
| `relay-connecting` | 已决定切 relay，正在连中继 | 宽限期结束后触发降级，或对方要求 relay | `relay-ready`、relay 失败 |
| `relay-ready` | relay 已接管主通道 | `relay-ready` / `relay-peer-joined` | 对方离开、主动断开、或“未开始传输前晚到的 P2P 回切成功” |

## Fallback Reason Definitions

`fallbackReason` 记录“最近一次为什么准备或已经走向 relay”。

| `fallbackReason` | 含义 | 触发来源 |
| --- | --- | --- |
| `ice-failed` | ICE 失败 | `iceConnectionState = failed` |
| `connection-failed` | WebRTC 连接失败 | `connectionState = failed` |
| `ice-disconnected-timeout` | ICE 断开后长时间未恢复 | `iceConnectionState = disconnected` 持续超时 |
| `p2p-connecting-timeout` | P2P 建连时间过长 | `connectionState = connecting` 超时 |
| `peer-connected-timeout` | 对方已加入，但长时间未建立对等连接 | `peer-joined` 后保底超时 |
| `datachannel-error` | DataChannel 已打开后出现错误 | `DC.onerror` |
| `datachannel-close` | DataChannel 已打开后意外关闭 | `DC.onclose` |
| `peer-relay-request` | 对方已先决定切 relay | 收到 `relay-request` |

## Timed Triggers

当前定时策略如下：

- `iceConnectionState = failed`
  不是立刻切 relay，而是进入 `3s` 宽限期
- `connectionState = failed`
  不是立刻切 relay，而是进入 `3s` 宽限期
- `iceConnectionState = disconnected`
  持续 `8s` 未恢复则切 relay
- `connectionState = connecting`
  持续 `10s` 仍未连通则切 relay
- `peer-joined`
  后 `15s` 仍未 `isPeerConnected` 则切 relay
- `DataChannel.onerror` / `DataChannel.onclose`
  只有这个 DataChannel 之前真正 `open` 过，才进入 `3s` 宽限期评估 relay

## Fallback Decision Rules

`requestRelayFallback(reason)` 是统一降级入口。它会先做这些判断：

1. 如果已经发过 `relay-request`，忽略重复触发
2. 如果 relay 已在接管中，忽略重复触发
3. 如果当前是用户主动断开，忽略触发
4. 如果当前已经稳定处于 `p2p-ready`，忽略过时触发
5. 如果配置了宽限期，先记录 `fallbackReason`，宽限期结束后再二次检查是否还需要切 relay

宽限期结束时会再次检查：

- 是否已经 `isPeerConnected = true`
- 是否已经 `transportMode = relay`
- 是否正在主动断开

如果这些条件说明连接已经恢复，就取消本次 relay 切换。

## DataChannel Rules

当前 DataChannel 相关规则与之前相比有两个关键变化：

### 1. 早期 `onerror/onclose` 不再误降级

DataChannel 增加了 `openedOnce` 守卫：

- 如果 `DC` 从未成功 `open`
- 那么早期 `onerror` / `onclose` 只记日志
- 不直接推动 relay fallback

这样可以避免“P2P 还在建立中，但旧 DC 或早期 DC 先抖一下，就立刻切 relay”的问题。

### 2. relay 接管后的回切规则

relay 接管后，不是永远锁死。

规则分两种：

- 如果 relay 已接管，但业务传输还没有开始
  晚到的 P2P `DC open` 允许把主通道切回 `p2p`
- 如果 relay 已接管，并且文件传输已经开始
  晚到的 P2P `DC open` 不再切回，继续保持 relay

这条规则的目的：

- 建连阶段尽量给 P2P 更优路径一次机会
- 传输阶段避免 `relay -> p2p -> relay` 抖动

## Transport Selection Rules

当前发送路径不是简单“有 P2P 就用 P2P”，而是：

1. 如果 `relayLocked = true` 且 relay 可用
   优先走 relay
2. 否则如果 `DC.readyState = open`
   走 P2P
3. 否则如果 relay 可用
   走 relay
4. 两边都不可用
   发送失败

对应的状态来源：

- `relayLocked`
  由 relay 接管时置为 `true`
- `transferActive`
  由文件传输业务层在 `isTransferring` 时置为 `true`

## User-Facing Status Mapping

UI 不再直接显示 `connectionPhase` 字段，而是把内部状态整合成更自然的提示文案。

当前文案映射大致如下：

| 内部状态 | 用户看到的提示 |
| --- | --- |
| `signaling` | `正在连接 · 正在连接服务器` |
| `waiting-peer` | `等待对方连接 · 房间已就绪，等待对方加入后自动建立连接` |
| `negotiating` | `正在连接 · 已检测到对方，正在协商连接` |
| `ice-checking` | `正在连接 · 正在尝试建立直连` |
| `relay-connecting` | `正在切换连接方式 · 直连暂不可用，正在切换到更稳定的连接方式` |
| `transportMode = p2p && isPeerConnected = true` | `已连接 · 当前为点对点直连，速度更快` |
| `transportMode = relay && isPeerConnected = true` | `已连接 · 当前通过服务器中继传输，连接更稳定` |
| `error + fallbackReason` | `连接失败 · xxx（直连建立失败 / 传输通道异常 / ...）` |

## Current Root Cause Summary

之前“其实 P2P 可通，但很快就降级到 WS”的核心原因，已经被拆解并修正为以下几类：

1. 人工 `host-only` 候选延迟
   已移除
2. `failed` 类事件立刻触发 relay
   已改为进入宽限期后二次判断
3. DataChannel 未真正建立前的 `onerror/onclose` 误判
   已加 `openedOnce` 守卫
4. relay 已接管后，晚到的 P2P 抢回主通道导致抖动
   已改为“只在未开始传输前允许回切”

## Remaining Limits

当前仍有这些边界：

1. 默认 ICE 服务器仍以 STUN 为主，没有 TURN 时，复杂 NAT 环境仍可能只能走 relay
2. 文档中的状态机是“当前实现抽象”，不是严格单一 reducer/FSM 驱动
3. 发送端续传仍依赖内存中的发送文件映射，跨刷新恢复能力有限

## Related Files

- `chuan-next/src/hooks/connection/useWebRTCConnectionCore.ts`
- `chuan-next/src/hooks/connection/useWebRTCDataChannelManager.ts`
- `chuan-next/src/hooks/file-transfer/useFileTransferBusiness.ts`
- `chuan-next/src/hooks/ui/webRTCStore.ts`
- `chuan-next/src/components/ConnectionStatus.tsx`
