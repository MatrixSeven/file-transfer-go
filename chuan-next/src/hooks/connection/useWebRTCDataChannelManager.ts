import { useRef, useCallback, useMemo } from 'react';
import { WebRTCStateManager } from '../ui/webRTCStore';
import type { WebRTCMessage, MessageHandler, DataHandler, Unsubscribe } from './types';
import {
  TransportEpochController,
  TransportError,
  captureTransportAdmission,
  decideP2POpenAdmission,
  isTransportAdmissionCurrent,
  selectAuthoritativeTransport,
  waitForTransportBufferDrain,
  type TransportAdmission,
  type IdleDrainOptions,
} from '../../lib/transfer/transportEpoch';
import { OrderedInboundQueue } from '../../lib/transfer/orderedInboundQueue';
import { createIdentitySafeRegistry } from './subscriptionRegistry';
import { parseBoundedControlMessage, serializeBoundedControlMessage } from '../../lib/transfer/controlMessage';
import { utf8ByteLength } from '../../lib/transfer/catalogLimits';
import { maySelectRelay } from './transportSelectionPolicy';

// Re-export types for backward compatibility
export type { WebRTCMessage, MessageHandler, DataHandler };

/**
 * WebRTC 数据通道管理器接口
 * 负责数据通道的创建和管理，支持 P2P DataChannel 和 WS Relay 两种传输模式
 */
export interface WebRTCDataChannelManager {
  /** 当前应用数据传输世代，只能由通道生命周期推进 */
  readonly transportEpoch: number;
  readonly hasEstablishedP2P: boolean;
  takeRoomActivity(): boolean;
  noteResumeProgress(expectedEpoch: number): void;
  canFallbackToRelay(): boolean;
  resetTransportSelection(): void;
  setRelayFallbackAllowed(allowed: boolean): void;

  // ── 通道生命周期 ──

  /** 创建 P2P 数据通道 */
  createDataChannel: (pc: RTCPeerConnection, role: 'sender' | 'receiver', isReconnect?: boolean) => void;
  /** 切换到 WS 中继模式（仅设置发送引用）*/
  switchToRelay: (relayWs: WebSocket, maxMessageBytes?: number) => boolean;
  /** 关闭中继连接 */
  closeRelay: (relayWs?: WebSocket) => void;
  /** 清理当前 DataChannel（移除事件处理器 + 关闭 + 解除引用）*/
  cleanupChannel: () => void;
  /** 释放页面级管理器拥有的通道、回调和入站队列 */
  dispose: () => void;

  // ── 消息收发 ──

  /** 通过已选定的通道发送 JSON 消息，不在发送时切换通道 */
  sendMessage: (message: WebRTCMessage, channel?: string, expectedEpoch?: number) => boolean;
  /** 发送二进制数据（自动选择可用通道）*/
  sendData: (data: ArrayBuffer, expectedEpoch?: number, onQueueFull?: () => void) => boolean;
  /** 处理中继收到的数据（由 ConnectionCore 的 onmessage 转发）*/
  handleRelayMessage: (event: MessageEvent, relayWs: WebSocket) => void;

  // ── 处理器注册 ──

  /** 注册 JSON 消息处理器，返回清理函数 */
  registerMessageHandler: (channel: string, handler: MessageHandler) => Unsubscribe;
  /** 注册二进制数据处理器，返回清理函数 */
  registerDataHandler: (channel: string, handler: DataHandler) => Unsubscribe;

  // ── 状态查询 ──

  /** 获取通道状态（综合 P2P + Relay）*/
  getChannelState: () => RTCDataChannelState;
  /** 获取当前权威传输协商出的整条消息上限。 */
  getMaxMessageSize: () => number | null;
  /** 获取当前发送缓冲区大小 */
  getBufferedAmount: () => number;
  captureBufferedSend(): () => number;
  /** 读取业务层当前传输活动状态 */
  isTransferActive: () => boolean;
  /** 等待缓冲区排空到指定阈值以下 */
  waitForBufferDrain: (threshold?: number, expectedEpoch?: number, idle?: IdleDrainOptions) => Promise<void>;

  // ── 降级回调 ──

  /** 通知 ConnectionCore 处理失败：仅首次建连可选 WS，已建立 P2P 只重连 */
  setFallbackCallback: (cb: ((reason: 'datachannel-error' | 'datachannel-close') => void) | null) => void;
  /** 标记是否正处于业务传输中，用于抑制主通道切换抖动 */
  setTransferActivity: (active: boolean) => void;
}

/**
 * WebRTC 数据通道管理 Hook
 *
 * 核心职责：
 * 1. P2P DataChannel 创建（sender createDataChannel / receiver ondatachannel）
 * 2. Relay WebSocket 首次兜底接管，已选通道锁定
 * 3. 统一的消息 / 二进制分发（Map<channel, handler>）
 * 4. 背压控制（bufferedAmount + waitForBufferDrain）
 */
export function useWebRTCDataChannelManager(
  stateManager: WebRTCStateManager
): WebRTCDataChannelManager {
  // Coalesce sends and local checkpoint verification without a timer or extra signaling per chunk.
  const activityEpoch = useRef<number | null>(null);
  const enqueuedBytes = useRef(0);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const relayWsRef = useRef<WebSocket | null>(null);
  const relayMaxMessageBytesRef = useRef<number | null>(null);
  const relayLockedRef = useRef<boolean>(false);
  const activePeerConnectionRef = useRef<RTCPeerConnection | null>(null);
  // Sticky across ICE/PeerConnection retries; reset only when leaving the room.
  const p2pEstablishedRef = useRef(false);
  const relayAllowedRef = useRef(true);
  const resetTransportSelection = useCallback(() => { p2pEstablishedRef.current = false; }, []);
  const setRelayFallbackAllowed = useCallback((allowed: boolean) => { relayAllowedRef.current = allowed; }, []);
  const canFallbackToRelay = useCallback(() => maySelectRelay({
    p2pEstablished: p2pEstablishedRef.current,
    relayAllowed: relayAllowedRef.current,
    transferActive: stateManager.getState().transferActive,
    transportMode: stateManager.getState().transportMode,
  }), [stateManager]);
  const transportEpochControllerRef = useRef<TransportEpochController | null>(null);
  if (transportEpochControllerRef.current === null) {
    transportEpochControllerRef.current = new TransportEpochController();
  }
  const transportEpochController = transportEpochControllerRef.current;

  // 降级回调：由 ConnectionCore 注册
  const fallbackCallbackRef = useRef<((reason: 'datachannel-error' | 'datachannel-close') => void) | null>(null);

  const setFallbackCallback = useCallback((cb: ((reason: 'datachannel-error' | 'datachannel-close') => void) | null) => {
    fallbackCallbackRef.current = cb;
  }, []);

  const setTransferActivity = useCallback((active: boolean) => {
    stateManager.updateState({ transferActive: active });
  }, [stateManager]);

  // 处理器注册表
  const messageHandlers = useRef(createIdentitySafeRegistry<string, MessageHandler>());
  const dataHandlers = useRef(createIdentitySafeRegistry<string, DataHandler>());
  const inboundQueues = useRef<WeakMap<object, OrderedInboundQueue<TransportAdmission>>>(new WeakMap());

  // ────────────────────────────────────────
  // 内部工具
  // ────────────────────────────────────────

  const isRelayMode = useCallback(() => {
    return relayWsRef.current !== null && relayWsRef.current.readyState === WebSocket.OPEN;
  }, []);

  const isSendQueueFullError = useCallback((error: unknown): boolean => {
    if (!(error instanceof DOMException)) return false;
    if (error.name !== 'OperationError') return false;
    return String(error.message || '').toLowerCase().includes('send queue is full');
  }, []);

  const detachAndCloseDataChannel = useCallback((dataChannel: RTCDataChannel) => {
    dataChannel.onopen = null;
    dataChannel.onmessage = null;
    dataChannel.onerror = null;
    dataChannel.onclose = null;
    dataChannel.close();
  }, []);

  // ── 统一消息分发 ──

  const dispatchJsonMessage = useCallback(async (message: WebRTCMessage) => {
    if (message.channel) {
      const handler = messageHandlers.current.get(message.channel);
      if (handler) await handler(message);
    } else {
      // 无 channel 标记则广播给所有处理器
      await Promise.all([...messageHandlers.current.values()].map(handler => handler(message)));
    }
  }, []);

  const dispatchBinaryData = useCallback(async (data: ArrayBuffer) => {
    // 优先分发给 file-transfer 处理器（最常见的二进制消费者）
    const fileHandler = dataHandlers.current.get('file-transfer');
    if (fileHandler) {
      await fileHandler(data);
      return;
    }
    // 降级：分发给第一个注册的处理器
    const firstHandler = dataHandlers.current.values().next().value;
    if (firstHandler) {
      await firstHandler(data);
    }
  }, []);

  /**
   * 统一入站消息处理（P2P 和 Relay 共用）
   */
  const isAdmissionCurrent = useCallback((admission: TransportAdmission): boolean => {
    const sourceIsCurrent = dcRef.current === admission.source || relayWsRef.current === admission.source;
    return isTransportAdmissionCurrent(
      transportEpochController,
      admission,
      sourceIsCurrent,
    );
  }, [transportEpochController]);

  const dispatchIncoming = useCallback((event: MessageEvent, admission: TransportAdmission) => {
    if (!isAdmissionCurrent(admission)) {
      console.log('[DataChannel] ⏭️ 忽略非当前传输来源的数据');
      return;
    }

    let queue = inboundQueues.current.get(admission.source);
    if (!queue) {
      queue = new OrderedInboundQueue<TransportAdmission>({
        isCurrent: isAdmissionCurrent,
        dispatchText: async text => {
          const message = parseBoundedControlMessage<WebRTCMessage>(text);
          await dispatchJsonMessage(message);
        },
        dispatchBinary: dispatchBinaryData,
        onError: error => console.error('[DataChannel] 处理入站消息失败:', error),
      });
      inboundQueues.current.set(admission.source, queue);
    }
    if (typeof event.data === 'string' || event.data instanceof ArrayBuffer || event.data instanceof Blob) {
      void queue.enqueue(event.data, admission);
    }
  }, [dispatchJsonMessage, dispatchBinaryData, isAdmissionCurrent]);

  // ────────────────────────────────────────
  // DataChannel 生命周期（去重 sender/receiver 共享逻辑）
  // ────────────────────────────────────────

  /**
   * 数据通道打开后的统一处理
   */
  const handleChannelOpen = useCallback((
    dataChannel: RTCDataChannel,
    role: string,
    isReconnect: boolean
  ) => {
    if (dcRef.current !== dataChannel) {
      console.log(`[DataChannel] ⏭️ 忽略旧通道的 onopen 事件 (${role})`);
      return;
    }
    console.log(`[DataChannel] 数据通道已打开 (${role})`);

    if (decideP2POpenAdmission(relayLockedRef.current) === 'keep-relay') {
      console.log('[DataChannel] ⏭️ relay 已接管，忽略晚到的 P2P open');
      if (relayWsRef.current?.readyState === WebSocket.OPEN) {
        stateManager.updateState({
          isConnected: true,
          isPeerConnected: true,
          error: null,
          isConnecting: false,
          canRetry: false,
        });
      }
      return;
    }

    p2pEstablishedRef.current = true;
    transportEpochController.activate(dataChannel);

    stateManager.updateState({
      connectionPhase: 'p2p-ready',
      isConnected: true,
      isPeerConnected: true,
      error: null,
      isConnecting: false,
      canRetry: false,
    });

    // 重连后请求数据同步
    if (isReconnect) {
      console.log(`[DataChannel] ${role} 重连，发送数据同步请求`);
      const syncAdmission = captureTransportAdmission(transportEpochController, dataChannel);
      setTimeout(() => {
        if (!isTransportAdmissionCurrent(
          transportEpochController,
          syncAdmission,
          dcRef.current === dataChannel,
        ) || dataChannel.readyState !== 'open') {
          return;
        }
        try {
          // Source-specific check immediately before send prevents this P2P
          // request from being rerouted onto a replacement relay.
          transportEpochController.assertUsable(dataChannel, syncAdmission.epoch);
          const request = JSON.stringify({
            type: 'sync-request',
            payload: { timestamp: Date.now() },
          });
          dataChannel.send(request);
          enqueuedBytes.current += utf8ByteLength(request);
        } catch (error) {
          console.warn('[DataChannel] 跳过失效的重连同步请求:', error);
        }
      }, 300);
    }
  }, [stateManager, transportEpochController]);

  /**
   * 数据通道错误的统一处理
   */
  const handleChannelError = useCallback((
    dataChannel: RTCDataChannel,
    pc: RTCPeerConnection | null,
    role: string
  ) => {
    let errorMessage = '数据通道连接失败';
    let shouldRetry = false;

    switch (dataChannel.readyState) {
      case 'connecting':
        errorMessage = '数据通道正在连接中，请稍候...';
        shouldRetry = true;
        break;
      case 'closing':
        errorMessage = '数据通道正在关闭，连接即将断开';
        break;
      case 'closed':
        errorMessage = '数据通道已关闭，P2P 连接失败';
        shouldRetry = true;
        break;
      default:
        if (pc) {
          switch (pc.connectionState) {
            case 'failed':
              errorMessage = 'P2P 连接失败，可能是网络防火墙阻止了连接';
              shouldRetry = true;
              break;
            case 'disconnected':
              errorMessage = 'P2P 连接已断开，网络可能不稳定';
              shouldRetry = true;
              break;
            default:
              errorMessage = '数据通道连接失败，可能是网络环境受限';
              shouldRetry = true;
          }
        }
    }

    console.error(`[DataChannel] 错误 (${role}) - 状态: ${dataChannel.readyState}, ${errorMessage}`);

    // 已在中继模式则不更新错误状态
    if (!isRelayMode()) {
      stateManager.updateState({
        error: errorMessage,
        isConnecting: false,
        isPeerConnected: false,
        canRetry: shouldRetry,
      });
      // 通知 ConnectionCore 按当前房间的通道锁决定如何恢复
      if (shouldRetry) {
        if (fallbackCallbackRef.current) {
          console.log('[DataChannel] 📡 DataChannel 错误，通知连接层处理');
          fallbackCallbackRef.current('datachannel-error');
        } else {
          console.warn('[DataChannel] ⚠️ DataChannel 错误，但连接失败回调未注册');
        }
      }
    } else {
      console.log('[DataChannel] ⓘ️ 已在中继模式，跳过错误处理');
    }
  }, [stateManager, isRelayMode]);

  /**
   * 为 DataChannel 绑定事件处理器（sender / receiver 共用）
   */
  const setupChannelHandlers = useCallback((
    dataChannel: RTCDataChannel,
    pc: RTCPeerConnection,
    role: string,
    isReconnect: boolean
  ) => {
    let openedOnce = false;
    dataChannel.binaryType = 'arraybuffer';

    dataChannel.onopen = () => {
      openedOnce = true;
      handleChannelOpen(dataChannel, role, isReconnect);
    };
    dataChannel.onmessage = (event) => {
      dispatchIncoming(
        event,
        captureTransportAdmission(transportEpochController, dataChannel),
      );
    };
    dataChannel.onerror = () => {
      // 旧 DataChannel 被替换后其 onerror 仍会异步触发，忽略过时事件
      if (dcRef.current !== dataChannel) {
        console.log(`[DataChannel] ⏭️ 忽略旧通道的 onerror 事件 (${role})`);
        return;
      }
      if (!openedOnce) {
        console.warn(`[DataChannel] ⚠️ 通道未成功打开前触发 onerror，先不降级 (${role})`);
        return;
      }
      handleChannelError(dataChannel, pc, role);
    };
    dataChannel.onclose = () => {
      // 旧 DataChannel 被替换后其 onclose 仍会异步触发，忽略过时事件
      if (dcRef.current !== dataChannel) {
        console.log(`[DataChannel] ⏭️ 忽略旧通道的 onclose 事件 (${role})`);
        return;
      }
      console.log(`[DataChannel] 数据通道已关闭 (${role})`);
      dcRef.current = null;
      transportEpochController.close(dataChannel);
      if (!openedOnce) {
        console.warn(`[DataChannel] ⚠️ 通道未成功打开前触发 onclose，忽略降级 (${role})`);
        return;
      }
      if (!isRelayMode() && fallbackCallbackRef.current) {
        console.log('[DataChannel] 📡 DataChannel 意外关闭，通知连接层处理');
        fallbackCallbackRef.current('datachannel-close');
      }
    };
  }, [handleChannelOpen, dispatchIncoming, handleChannelError, isRelayMode, transportEpochController]);

  // ── 创建数据通道 ──

  const createDataChannel = useCallback((
    pc: RTCPeerConnection,
    role: 'sender' | 'receiver',
    isReconnect: boolean = false,
  ) => {
    console.log('[DataChannel] 创建数据通道...', { role, isReconnect });

    const previousPeerConnection = activePeerConnectionRef.current;
    if (previousPeerConnection && previousPeerConnection !== pc) {
      previousPeerConnection.ondatachannel = null;
    }
    activePeerConnectionRef.current = pc;

    if (role === 'sender') {
      const dc = pc.createDataChannel('shared-channel', { ordered: true });
      const previousChannel = dcRef.current;
      if (previousChannel && previousChannel !== dc) {
        console.log('[DataChannel] 以新数据通道替换旧通道');
        detachAndCloseDataChannel(previousChannel);
      }
      dcRef.current = dc;
      if (decideP2POpenAdmission(relayLockedRef.current) === 'activate-p2p') {
        transportEpochController.activate(dc);
      }
      setupChannelHandlers(dc, pc, '发送方', isReconnect);
    } else {
      if (dcRef.current) {
        console.log('[DataChannel] 关闭旧通道并等待接收新通道');
        const previousChannel = dcRef.current;
        dcRef.current = null;
        transportEpochController.close(previousChannel);
        detachAndCloseDataChannel(previousChannel);
      }
      pc.ondatachannel = (event) => {
        if (activePeerConnectionRef.current !== pc) {
          event.channel.close();
          return;
        }
        const dc = event.channel;
        const previousChannel = dcRef.current;
        if (previousChannel && previousChannel !== dc) {
          detachAndCloseDataChannel(previousChannel);
        }
        dcRef.current = dc;
        if (decideP2POpenAdmission(relayLockedRef.current) === 'activate-p2p') {
          transportEpochController.activate(dc);
        }
        setupChannelHandlers(dc, pc, '接收方', isReconnect);
      };
    }

    console.log('[DataChannel] 数据通道创建完成，角色:', role);
  }, [detachAndCloseDataChannel, setupChannelHandlers, transportEpochController]);

  // ── Relay 管理 ──

  const switchToRelay = useCallback((relayWs: WebSocket, maxMessageBytes?: number) => {
    if (relayWs.readyState !== WebSocket.OPEN) {
      console.warn('[DataChannel] 中继尚未打开或已经关闭，拒绝接管传输');
      return false;
    }
    if (relayLockedRef.current && relayWsRef.current === relayWs) {
      return true;
    }
    if (!canFallbackToRelay()) {
      console.info('[DataChannel] 保持已选通道：传输中、已建立 P2P 或媒体房间不允许切换 WS');
      return false;
    }
    console.log('[DataChannel] 🔄 切换到 WS 中继模式');
    relayLockedRef.current = true;
    relayWsRef.current = relayWs;
    relayMaxMessageBytesRef.current = typeof maxMessageBytes === 'number'
      && Number.isSafeInteger(maxMessageBytes)
      && maxMessageBytes > 0
      ? maxMessageBytes
      : null;
    transportEpochController.activate(relayWs);
    return true;
  }, [canFallbackToRelay, transportEpochController]);

  const closeRelay = useCallback((expectedRelay?: WebSocket) => {
    const activeRelay = relayWsRef.current;
    if (activeRelay && (!expectedRelay || expectedRelay === activeRelay)) {
      console.log('[DataChannel] 关闭中继连接');
      relayWsRef.current = null;
      relayMaxMessageBytesRef.current = null;
      relayLockedRef.current = false;
      transportEpochController.close(activeRelay);
      if (activeRelay.readyState < WebSocket.CLOSING) {
        activeRelay.close();
      }
    }
  }, [transportEpochController]);

  const cleanupChannel = useCallback(() => {
    const activePeerConnection = activePeerConnectionRef.current;
    activePeerConnectionRef.current = null;
    if (activePeerConnection) {
      activePeerConnection.ondatachannel = null;
    }
    if (dcRef.current) {
      console.log('[DataChannel] 清理当前数据通道');
      const dataChannel = dcRef.current;
      dcRef.current = null;
      transportEpochController.close(dataChannel);
      detachAndCloseDataChannel(dataChannel);
    }
  }, [detachAndCloseDataChannel, transportEpochController]);

  const dispose = useCallback(() => {
    fallbackCallbackRef.current = null;
    cleanupChannel();
    closeRelay();
    messageHandlers.current.clear();
    dataHandlers.current.clear();
    inboundQueues.current = new WeakMap();
  }, [cleanupChannel, closeRelay]);

  const handleRelayMessage = useCallback((event: MessageEvent, relayWs: WebSocket) => {
    dispatchIncoming(
      event,
      captureTransportAdmission(transportEpochController, relayWs),
    );
  }, [dispatchIncoming, transportEpochController]);

  // ────────────────────────────────────────
  // 消息发送（遵循已选定的权威通道，不在发送时换路）
  // ────────────────────────────────────────

  const getActiveSendTransport = useCallback((): RTCDataChannel | WebSocket | null => {
    const relay = relayWsRef.current;
    const p2p = dcRef.current;
    return selectAuthoritativeTransport<RTCDataChannel | WebSocket>({
      relayLocked: relayLockedRef.current,
      relay,
      relayUsable: relay?.readyState === WebSocket.OPEN,
      p2p,
      p2pUsable: p2p?.readyState === 'open',
    });
  }, []);

  const sendMessage = useCallback((message: WebRTCMessage, channel?: string, expectedEpoch?: number) => {
    const transport = getActiveSendTransport();
    if (!transport) {
      console.error('[DataChannel] 没有可用的传输通道');
      return false;
    }

    try {
      transportEpochController.assertUsable(transport, expectedEpoch);
    } catch (error) {
      if (error instanceof TransportError) return false;
      throw error;
    }

    const messageWithChannel = channel ? { ...message, channel } : message;
    try {
      const jsonStr = serializeBoundedControlMessage(messageWithChannel);
      // Keep this check adjacent to send: future asynchronous preparation cannot
      // accidentally make an earlier admission decision stale.
      transportEpochController.assertUsable(transport, expectedEpoch);
      transport.send(jsonStr);
      enqueuedBytes.current += utf8ByteLength(jsonStr);
      activityEpoch.current = transportEpochController.current;
      return true;
    } catch (error) {
      if (error instanceof TransportError || isSendQueueFullError(error)) return false;
      console.error('[DataChannel] 发送消息失败:', error);
      return false;
    }
  }, [getActiveSendTransport, isSendQueueFullError, transportEpochController]);

  const sendData = useCallback((data: ArrayBuffer, expectedEpoch?: number, onQueueFull?: () => void) => {
    const transport = getActiveSendTransport();
    if (!transport) {
      console.error('[DataChannel] 没有可用的传输通道');
      return false;
    }

    try {
      transportEpochController.assertUsable(transport, expectedEpoch);
      // Binary payload preparation happens in callers; this final identity check
      // is intentionally immediately adjacent to the browser send operation.
      transportEpochController.assertUsable(transport, expectedEpoch);
      transport.send(data);
      enqueuedBytes.current += data.byteLength;
      activityEpoch.current = transportEpochController.current;
      return true;
    } catch (error) {
      if (isSendQueueFullError(error)) {
        onQueueFull?.();
        return false;
      }
      if (error instanceof TransportError) return false;
      console.error('[DataChannel] 发送数据失败:', error);
      return false;
    }
  }, [getActiveSendTransport, isSendQueueFullError, transportEpochController]);

  // ────────────────────────────────────────
  // 处理器注册
  // ────────────────────────────────────────

  const registerMessageHandler = useCallback((channel: string, handler: MessageHandler): Unsubscribe => {
    return messageHandlers.current.register(channel, handler);
  }, []);

  const registerDataHandler = useCallback((channel: string, handler: DataHandler): Unsubscribe => {
    return dataHandlers.current.register(channel, handler);
  }, []);

  // ────────────────────────────────────────
  // 状态查询与背压控制
  // ────────────────────────────────────────

  const getChannelState = useCallback((): RTCDataChannelState => {
    if (relayLockedRef.current) {
      if (relayWsRef.current?.readyState === WebSocket.OPEN) return 'open';
      if (relayWsRef.current?.readyState === WebSocket.CONNECTING) return 'connecting';
      return 'closed';
    }
    if (dcRef.current?.readyState === 'open') return 'open';
    if (relayWsRef.current?.readyState === WebSocket.OPEN) return 'open';
    if (dcRef.current?.readyState === 'connecting') return 'connecting';
    return dcRef.current?.readyState || 'closed';
  }, []);

  const getBufferedAmount = useCallback((): number => {
    if (relayLockedRef.current) return relayWsRef.current?.bufferedAmount ?? 0;
    if (dcRef.current?.readyState === 'open') return dcRef.current.bufferedAmount;
    if (relayWsRef.current?.readyState === WebSocket.OPEN) return relayWsRef.current.bufferedAmount;
    return 0;
  }, []);

  // Both transports are ordered. Bytes queued after this point sit behind
  // the captured message, even when another file keeps the queue non-empty.
  const captureBufferedSend = useCallback(() => {
    const transport = getActiveSendTransport();
    const epoch = transportEpochController.current;
    const marker = enqueuedBytes.current;
    return () => {
      if (!transport || transportEpochController.current !== epoch || getActiveSendTransport() !== transport) return 0;
      return Math.max(0, transport.bufferedAmount - (enqueuedBytes.current - marker));
    };
  }, [getActiveSendTransport, transportEpochController]);

  const isTransferActive = useCallback((): boolean => {
    return stateManager.getState().transferActive;
  }, [stateManager]);

  const getMaxMessageSize = useCallback((): number | null => {
    if (relayLockedRef.current) {
      return relayWsRef.current?.readyState === WebSocket.OPEN
        ? relayMaxMessageBytesRef.current
        : null;
    }
    if (dcRef.current?.readyState === 'open') {
      const negotiated = activePeerConnectionRef.current?.sctp?.maxMessageSize;
      if (negotiated === 0 || negotiated === Number.POSITIVE_INFINITY) {
        return Number.POSITIVE_INFINITY;
      }
      if (typeof negotiated === 'number' && Number.isFinite(negotiated) && negotiated > 0) {
        return negotiated;
      }
      // RFC 8841 defaults an absent max-message-size attribute to 64 KiB.
      return 64 * 1024;
    }
    if (relayWsRef.current?.readyState === WebSocket.OPEN) {
      return relayMaxMessageBytesRef.current;
    }
    return null;
  }, []);

  const waitForBufferDrain = useCallback((
    threshold: number = 1 * 1024 * 1024,
    expectedEpoch?: number,
    idle?: IdleDrainOptions,
  ): Promise<void> => {
    try {
      transportEpochController.assertExpected(expectedEpoch);
    } catch (error) {
      return Promise.reject(error);
    }
    const transport = getActiveSendTransport();
    if (!transport) {
      return Promise.reject(new TransportError(
        'channel-unavailable',
        '没有可用的传输通道',
      ));
    }

    return waitForTransportBufferDrain({
      epochs: transportEpochController,
      target: {
        identity: transport,
        dataChannel: transport instanceof WebSocket ? undefined : transport,
        isOpen: () => transport instanceof WebSocket
          ? transport.readyState === WebSocket.OPEN
          : transport.readyState === 'open',
        getBufferedAmount: () => transport.bufferedAmount,
      },
      expectedEpoch,
      threshold,
      idle,
    });
  }, [getActiveSendTransport, transportEpochController]);

  return useMemo(() => ({
    get transportEpoch() {
      return transportEpochController.current;
    },
    noteResumeProgress(expectedEpoch: number) {
      if (expectedEpoch === transportEpochController.current) activityEpoch.current = expectedEpoch;
    },
    takeRoomActivity() {
      const active = activityEpoch.current === transportEpochController.current;
      activityEpoch.current = null;
      return active;
    },
    get hasEstablishedP2P() {
      return p2pEstablishedRef.current;
    },
    canFallbackToRelay,
    resetTransportSelection,
    setRelayFallbackAllowed,
    createDataChannel,
    switchToRelay,
    closeRelay,
    cleanupChannel,
    dispose,
    handleRelayMessage,
    sendMessage,
    sendData,
    registerMessageHandler,
    registerDataHandler,
    getChannelState,
    getMaxMessageSize,
    getBufferedAmount,
    captureBufferedSend,
    isTransferActive,
    waitForBufferDrain,
    setFallbackCallback,
    setTransferActivity,
  }), [
    canFallbackToRelay,
    resetTransportSelection,
    setRelayFallbackAllowed,
    captureBufferedSend,
    cleanupChannel,
    closeRelay,
    createDataChannel,
    dispose,
    getBufferedAmount,
    getChannelState,
    getMaxMessageSize,
    handleRelayMessage,
    isTransferActive,
    registerDataHandler,
    registerMessageHandler,
    sendData,
    sendMessage,
    setFallbackCallback,
    setTransferActivity,
    switchToRelay,
    transportEpochController,
    waitForBufferDrain,
  ]);
}
