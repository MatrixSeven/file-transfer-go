import type { IdleDrainOptions } from '@/lib/transfer/transportEpoch';
import type { MonitorReport } from '@/lib/transfer/monitorProgress';
import type { TransportMode } from '../ui/webRTCStore';
import type { RouteSnapshot, ServerNetworkHint } from './networkRoute';
import type { RouteRecommendation } from './routePolicy';

export const WEBRTC_PROTOCOL_VERSION = 2 as const;

export interface WebRTCSessionReadyPayload {
  protocolVersion: typeof WEBRTC_PROTOCOL_VERSION;
  relayToken: string;
  resumeToken?: string;
  networkHint?: ServerNetworkHint;
}

// ────────────────────────────────────────────
// 基础类型
// ────────────────────────────────────────────

/** 清理函数 / 取消订阅 */
export type Unsubscribe = () => void;

/** WebRTC JSON 消息 */
export interface WebRTCMessage {
  type: string;
  // Channel-specific handlers validate this untrusted protocol boundary.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
  channel?: string;
}

// ────────────────────────────────────────────
// 处理器类型
// ────────────────────────────────────────────

/** JSON 消息处理器 */
export type MessageHandler = (message: WebRTCMessage) => void | Promise<void>;

/** 二进制数据处理器 */
export type DataHandler = (data: ArrayBuffer) => void | Promise<void>;

/** 媒体轨道事件处理器 */
export type TrackHandler = (event: RTCTrackEvent) => void;

// ────────────────────────────────────────────
// WebRTC 连接统一接口
// 所有业务模块（文件传输 / 文本传输 / 桌面共享 / 语音通话）
// 都通过此接口与底层通信，不直接依赖具体实现
// ────────────────────────────────────────────

export interface WebRTCConnection {
  // ── 只读状态 ──
  /** 当前应用数据传输世代；多消息传输必须捕获一次并在后续调用中传回 */
  readonly transportEpoch: number;
  readonly isConnected: boolean;
  readonly isConnecting: boolean;
  readonly isWebSocketConnected: boolean;
  readonly isPeerConnected: boolean;
  readonly error: string | null;
  readonly canRetry: boolean;
  readonly closedRoomCode: string | null;
  readonly transportMode: TransportMode;
  readonly transferActive: boolean;
  readonly currentRoom: { code: string; role: 'sender' | 'receiver' } | null;
  readonly routeSnapshot: RouteSnapshot;
  readonly serverNetworkHint: ServerNetworkHint;
  readonly routeRecommendation: RouteRecommendation | null;

  // ── 连接管理 ──
  connect(roomCode: string, role: 'sender' | 'receiver'): Promise<void>;
  disconnect(): void;
  retry(): Promise<void>;
  isConnectedToRoom(roomCode: string, role: 'sender' | 'receiver'): boolean;
  reportProgress?(progress: MonitorReport): void;
  setTransferActivity(active: boolean): void;
  noteResumeProgress(expectedEpoch: number): void;
  /** Media-only rooms must not select WS even during initial connection setup. */
  setRelayFallbackAllowed(allowed: boolean): void;

  // ── 数据通道（DataChannel / Relay 透明切换）──
  sendMessage(message: WebRTCMessage, channel?: string, expectedEpoch?: number): boolean;
  sendData(data: ArrayBuffer, expectedEpoch?: number): boolean;
  registerMessageHandler(channel: string, handler: MessageHandler): Unsubscribe;
  registerDataHandler(channel: string, handler: DataHandler): Unsubscribe;
  getChannelState(): RTCDataChannelState;
  /** 当前双方/中继协商出的单条二进制消息上限；Infinity 表示 SCTP 不限。 */
  getMaxMessageSize(): number | null;
  getBufferedAmount(): number;
  /** 读取截至当前入队位置的剩余字节，通道失效时返回 0。仅用于观测进度。 */
  captureBufferedSend(): () => number;
  waitForBufferDrain(threshold?: number, expectedEpoch?: number, idle?: IdleDrainOptions): Promise<void>;

  // ── 媒体轨道（支持多监听器） ──
  addTrack(track: MediaStreamTrack, stream: MediaStream): RTCRtpSender | null;
  removeTrack(sender: RTCRtpSender): void;
  /**
   * 注册轨道事件处理器
   * - 支持多个消费者同时注册（桌面共享 + 语音通话）
   * - 返回清理函数，组件卸载时调用
   * @param key 唯一标识符，如 'desktop-share' / 'voice-chat'
   */
  registerTrackHandler(key: string, handler: TrackHandler): Unsubscribe;
  getPeerConnection(): RTCPeerConnection | null;
  createOfferNow(): Promise<boolean>;

  // ── 中继降级拦截 ──
  /**
   * 设置中继降级拦截器
   * P2P 失败时，在开始 WS 中继之前调用此拦截器
   * 返回 true 允许降级，返回 false 阻止降级
   */
  setRelayFallbackInterceptor(interceptor: (() => Promise<boolean>) | null): void;
  /**
   * 设置 P2P 失败通知回调
   * 当收到对方的 P2P 降级通知时直接调用，用于在接收方也弹出对应弹窗
   * @param reason 'fallback-notify' - 对方正在决定是否降级; 'p2p-failed' - 对方已拒绝降级
   */
  setP2PFailedNotify(callback: ((reason: 'fallback-notify' | 'p2p-failed') => void) | null): void;
}
