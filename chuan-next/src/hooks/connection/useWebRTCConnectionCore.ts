
import { useRef, useCallback, useMemo } from 'react';
import { applyRemoteDescription } from './remoteNegotiation';
import { createCandidatePublisher } from './hostFirstIce';
import { getWsUrl } from '@/lib/config';
import { reportAudit } from '@/lib/audit-report';
import { getIceServersConfig } from '../settings/useIceServersConfig';
import { type WebRTCState, WebRTCStateManager } from '../ui/webRTCStore';
import { WebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import { WebRTCTrackManager } from './useWebRTCTrackManager';
import {
  WEBRTC_PROTOCOL_VERSION,
  type WebRTCSessionReadyPayload,
} from './types';
import {
  initialSignalingLifecycleState,
  roomConnectionState,
  transitionSignalingLifecycle,
} from './signalingLifecycle';
import {
  FAILED_FALLBACK_GRACE_MS,
  ICE_DISCONNECTED_GRACE_MS,
  P2P_CONNECTING_TIMEOUT_MS,
  PEER_CONNECTED_GUARD_MS,
  SIGNALING_CONNECT_TIMEOUT_MS,
  SENDER_RECONNECT_WINDOW_MS,
} from './connectionPolicy';
import { isCurrentSocketEvent } from './socketEventAdmission';
import { StaleSessionIceConfigError } from './sessionIceConfig';
import {
  relayShutdownPublicationPatch,
  shutdownCurrentTransport,
  type RelayShutdownCause,
} from '../../lib/transfer/transportEpoch';
import { parseBoundedControlMessage } from '../../lib/transfer/controlMessage';
import {
  isReservedServerControlType,
  isTrustedServerControlMessage,
} from './serverControl';
import {
  SignalingAttemptCancelledError,
  SignalingOpenWaiter,
} from './signalingOpenWaiter';
import { createConnectionCoreRuntime, type ConnectionCoreRuntime } from './connectionCoreRuntime';
import type {
  ActiveSignalingAttempt,
  ConnectionPhase,
  FallbackReason,
  RelayFallbackInterceptor,
  RelayShutdownResult,
  SignalingMessage,
  WebRTCConnectionCore,
} from './connectionCoreTypes';
import { useConnectionRouteLifecycle } from './useConnectionRouteLifecycle';
import { useRelayConnection } from './useRelayConnection';
import { useRelayFallbackInitiator } from './useRelayFallbackInitiator';

export type { RelayFallbackInterceptor, WebRTCConnectionCore } from './connectionCoreTypes';

/**
 * WebRTC 核心连接管理 Hook
 * 负责基础的 WebRTC 连接管理，包括 WebSocket 连接、PeerConnection 创建和管理
 */
export function useWebRTCConnectionCore(
  stateManager: WebRTCStateManager,
  dataChannelManager: WebRTCDataChannelManager,
  trackManager: WebRTCTrackManager,
  routeLifecycleState: Pick<
    WebRTCState,
    'isPeerConnected' | 'transportMode' | 'transferActive'
  >,
): WebRTCConnectionCore {
  // Only the originating page holds this credential. Never put it in a link or persistent storage.
  const senderSession = useRef<{
    token: string;
    deadline: number;
    delay: number;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const cancelCandidates = useRef<(() => void) | null>(null);
  const runtimeRef = useRef<ConnectionCoreRuntime | null>(null);
  if (!runtimeRef.current) runtimeRef.current = createConnectionCoreRuntime();
  const {
    wsRef,
    pcRef,
    signalingOpenWaiterRef,
    relayTokenRef,
    protocolVersionRef,
    signalingLifecycleRef,
    signalingAttempts,
    sessionIceConfigs,
    peerConnectionCreations,
    routeObserver,
    routePublicationAuthority,
    currentRoom,
    isUserDisconnecting,
    relayWsRef,
    authenticatedRelayWsRef,
    relayRouteAttemptRef,
    relayPeerReadyRef,
    relayNetworkHintRef,
    relayMaxMessageBytesRef,
    isRelayFallbackInProgress,
    p2pFailureTimeout,
    iceDisconnectedTimeout,
    relayRequestSent,
    initiateRelayFallbackRef,
    relayFallbackInterceptorRef,
    p2pFailedNotifyRef,
    p2pFailureHandled,
    peerConnectedTimeout,
    p2pSuccessReported,
    p2pFailedReported,
    wsFallbackSuccessReported,
    fallbackGraceTimeoutRef,
    relayConnectTimeoutRef,
    pendingFallbackReasonRef,
  } = runtimeRef.current;

  const {
    isRelayCandidateReady,
    isRelayRouteAuthoritative,
    publishAuthorizedConnectionRoute,
    resetConnectionRoute,
    revokeRoutePublication,
  } = useConnectionRouteLifecycle(
    runtimeRef.current,
    stateManager,
    dataChannelManager,
    routeLifecycleState,
  );

  const setConnectionPhase = useCallback((phase: ConnectionPhase) => {
    if (stateManager.getState().connectionPhase !== phase) stateManager.updateState({ connectionPhase: phase });
  }, [stateManager]);

  const clearPendingRelayFallback = useCallback(() => {
    if (fallbackGraceTimeoutRef.current) {
      clearTimeout(fallbackGraceTimeoutRef.current);
      fallbackGraceTimeoutRef.current = null;
    }
    pendingFallbackReasonRef.current = null;
  }, [fallbackGraceTimeoutRef, pendingFallbackReasonRef]);

  const requestRelayFallback = useCallback((reason: FallbackReason, graceMs: number = 0) => {
    if (!dataChannelManager.canFallbackToRelay()) {
      clearPendingRelayFallback();
      const currentState = stateManager.getState();
      if (currentState.transportMode === 'p2p' && !isUserDisconnecting.current
        && (!currentState.isPeerConnected || dataChannelManager.getChannelState() !== 'open')) {
        stateManager.updateState({
          isConnected: false, isPeerConnected: false, isConnecting: false, canRetry: true,
          error: dataChannelManager.hasEstablishedP2P
            ? 'P2P 连接已中断，传输已暂停；重连后可从已确认的断点恢复'
            : 'P2P 连接未能建立，请重试',
        });
      }
      return;
    }
    const relayActive = stateManager.getState().transportMode === 'relay';

    if (
      relayRequestSent.current
      || isRelayFallbackInProgress.current
      || p2pFailureHandled.current
    ) {
      console.log('[ConnectionCore] ⏭️ 降级已发起/进行中/已处理，跳过:', reason);
      return;
    }
    if (isUserDisconnecting.current || relayActive) {
      console.log('[ConnectionCore] ⏭️ 当前不允许降级，跳过:', reason);
      return;
    }

    const currentState = stateManager.getState();
    if (currentState.transportMode === 'relay') {
      return;
    }
    if (currentState.isPeerConnected && currentState.connectionPhase === 'p2p-ready') {
      console.log('[ConnectionCore] ⏭️ P2P 已稳定连接，忽略降级请求:', reason);
      return;
    }

    const fallbackScope = signalingAttempts.capturePeerScope();
    if (!fallbackScope) {
      console.log('[ConnectionCore] ⏭️ 没有当前 P2P 生命周期，忽略降级请求:', reason);
      return;
    }

    pendingFallbackReasonRef.current = reason;

    if (graceMs > 0) {
      if (fallbackGraceTimeoutRef.current) {
        console.log('[ConnectionCore] ⏳ 已有降级宽限期在等待，沿用当前计划:', pendingFallbackReasonRef.current);
        return;
      }
      console.log(`[ConnectionCore] ⏳ 安排降级宽限期 ${graceMs}ms, reason=${reason}`);
      const fallbackRoom = currentRoom.current;
      fallbackGraceTimeoutRef.current = setTimeout(() => {
        fallbackGraceTimeoutRef.current = null;
        if (
          currentRoom.current !== fallbackRoom
          || !signalingAttempts.isPeerScopeCurrent(fallbackScope)
          || wsRef.current !== fallbackScope.socket
          || pcRef.current !== fallbackScope.peer
        ) return;
        const latestState = stateManager.getState();
        const pendingReason = pendingFallbackReasonRef.current;
        pendingFallbackReasonRef.current = null;

        if (pendingReason !== reason) {
          return;
        }
        const latestRelayActive = stateManager.getState().transportMode === 'relay';
        if (isUserDisconnecting.current || latestRelayActive) {
          return;
        }
        if (latestState.transportMode === 'relay' || latestState.isPeerConnected) {
          console.log('[ConnectionCore] ✅ 宽限期内 P2P 已恢复，取消降级:', reason);
          return;
        }

        console.log('[ConnectionCore] ⏰ 宽限期结束，执行中继降级:', reason);
        initiateRelayFallbackRef.current();
      }, graceMs);
      return;
    }

    console.log('[ConnectionCore] 🚨 立即执行中继降级:', reason);
    initiateRelayFallbackRef.current();
  }, [
    clearPendingRelayFallback,
    dataChannelManager,
    currentRoom,
    fallbackGraceTimeoutRef,
    initiateRelayFallbackRef,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    p2pFailureHandled,
    pcRef,
    pendingFallbackReasonRef,
    relayRequestSent,
    signalingAttempts,
    stateManager,
    wsRef,
  ]);

  const queueRemoteIceCandidate = useCallback((
    attempt: ActiveSignalingAttempt,
    ws: WebSocket,
    pc: RTCPeerConnection,
    candidate: RTCIceCandidateInit,
  ) => {
    if (!signalingAttempts.queueCandidate(attempt, ws, pc, candidate)) return false;
    console.log(`[ConnectionCore] 📝 缓存远端 ICE 候选，等待远端描述: ${attempt.pendingCandidates.length}`);
    return true;
  }, [signalingAttempts]);

  const flushPendingRemoteCandidates = useCallback(async (
    attempt: ActiveSignalingAttempt,
    ws: WebSocket,
    pc: RTCPeerConnection,
  ) => {
    if (!signalingAttempts.isCurrent(attempt, ws, pc) || !pc.remoteDescription) {
      return;
    }

    const pendingCandidates = signalingAttempts.takeCandidates(attempt, ws, pc);
    if (!pendingCandidates.length) {
      return;
    }

    console.log(`[ConnectionCore] 📥 补加缓存的远端 ICE 候选: ${pendingCandidates.length}`);

    for (const candidate of pendingCandidates) {
      if (!signalingAttempts.isCurrent(attempt, ws, pc)) return;
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
        if (!signalingAttempts.isCurrent(attempt, ws, pc)) return;
      } catch (error) {
        if (!signalingAttempts.isCurrent(attempt, ws, pc)) return;
        console.warn('[ConnectionCore] ⚠️ 补加缓存 ICE 候选失败:', error);
      }
    }
  }, [signalingAttempts]);

  const reportConnectionAudit = useCallback((action: string, featureType: string) => {
    const room = currentRoom.current;
    if (!room) return;
    reportAudit({
      room_code: room.code,
      role: room.role,
      feature_type: featureType,
      action,
    });
  }, [currentRoom]);

  const isRelayActive = useCallback(() => {
    return isRelayRouteAuthoritative();
  }, [isRelayRouteAuthoritative]);

  const shutdownRelaySocket = useCallback((
    expectedRelay?: WebSocket,
    cause: RelayShutdownCause = 'preserve',
  ): RelayShutdownResult => {
    const activeRelay = relayWsRef.current;
    const activeRouteAttempt = signalingAttempts.capture();
    const stateBeforeShutdown = stateManager.getState();
    const shutdown = shutdownCurrentTransport(
      relayWsRef,
      expectedRelay,
      (relayWs) => dataChannelManager.closeRelay(relayWs),
      (relayWs) => {
        if (relayWs.readyState < WebSocket.CLOSING) {
          relayWs.close();
        }
      },
      () => {
        if (relayConnectTimeoutRef.current) {
          clearTimeout(relayConnectTimeoutRef.current);
          relayConnectTimeoutRef.current = null;
        }
      },
    );

    if (!shutdown) return { shutdown: false, wasPublished: false };
    const wasAuthenticated = authenticatedRelayWsRef.current === activeRelay;
    if (wasAuthenticated) {
      authenticatedRelayWsRef.current = null;
    }
    relayRouteAttemptRef.current = null;
    relayPeerReadyRef.current = false;
    relayNetworkHintRef.current = null;
    relayMaxMessageBytesRef.current = null;

    if (wasAuthenticated && stateBeforeShutdown.transportMode !== 'relay') {
      publishAuthorizedConnectionRoute(activeRouteAttempt, {
        type: 'network-hint',
        source: 'relay',
        admitted: true,
        value: stateBeforeShutdown.serverNetworkHint,
        relayReady: false,
      });
    }

    const publicationPatch = relayShutdownPublicationPatch(stateBeforeShutdown, cause);
    if (publicationPatch) {
      stateManager.updateState(publicationPatch);
      if (activeRouteAttempt) revokeRoutePublication(activeRouteAttempt);
      resetConnectionRoute('teardown');
    }
    return {
      shutdown: true,
      wasPublished: stateBeforeShutdown.transportMode === 'relay',
    };
  }, [
    dataChannelManager,
    authenticatedRelayWsRef,
    publishAuthorizedConnectionRoute,
    relayConnectTimeoutRef,
    relayMaxMessageBytesRef,
    relayNetworkHintRef,
    relayPeerReadyRef,
    relayRouteAttemptRef,
    relayWsRef,
    resetConnectionRoute,
    revokeRoutePublication,
    signalingAttempts,
    stateManager,
  ]);

  // 清理连接
  const cleanup = useCallback((shouldNotifyDisconnect: boolean = false, preserveTransportSelection = false) => {
    console.log('[ConnectionCore] 清理连接, 是否发送断开通知:', shouldNotifyDisconnect);
    revokeRoutePublication();
    routeObserver.stop();
    signalingAttempts.invalidate();
    sessionIceConfigs.clear();
    peerConnectionCreations.clear();
    signalingOpenWaiterRef.current?.cancel();
    signalingOpenWaiterRef.current = null;
    
    if (p2pFailureTimeout.current) {
      clearTimeout(p2pFailureTimeout.current);
      p2pFailureTimeout.current = null;
    }

    if (iceDisconnectedTimeout.current) {
      clearTimeout(iceDisconnectedTimeout.current);
      iceDisconnectedTimeout.current = null;
    }

    if (peerConnectedTimeout.current) {
      clearTimeout(peerConnectedTimeout.current);
      peerConnectedTimeout.current = null;
    }

    if (fallbackGraceTimeoutRef.current) {
      clearTimeout(fallbackGraceTimeoutRef.current);
      fallbackGraceTimeoutRef.current = null;
    }

    cancelCandidates.current?.();
    // 先清除降级回调，防止后续 PC.close() 触发旧 DataChannel 的 onclose 误触发降级
    dataChannelManager.setFallbackCallback(null);

    // 清理 DataChannel（移除事件处理器），防止 PC.close() 触发旧 DC 的 onerror/onclose
    dataChannelManager.cleanupChannel();
    if (!preserveTransportSelection) dataChannelManager.resetTransportSelection();

    if (pcRef.current) {
      const pc = pcRef.current;
      pcRef.current = null;
      pc.onicecandidate = null;
      pc.oniceconnectionstatechange = null;
      pc.onconnectionstatechange = null;
      pc.ontrack = null;
      pc.close();
    }
    trackManager.setPeerConnection(null);

    // 关闭中继连接
    const relayShutdown = shutdownRelaySocket();
    if (!relayShutdown.shutdown && relayConnectTimeoutRef.current) {
      clearTimeout(relayConnectTimeoutRef.current);
      relayConnectTimeoutRef.current = null;
    }
    isRelayFallbackInProgress.current = false;
    relayRequestSent.current = false;
    relayTokenRef.current = null;
    protocolVersionRef.current = WEBRTC_PROTOCOL_VERSION;
    signalingLifecycleRef.current = initialSignalingLifecycleState();
    p2pFailureHandled.current = false;

    const session = senderSession.current;
    if (session?.timer) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    if (!preserveTransportSelection) senderSession.current = null;

    const room = currentRoom.current;
    if (shouldNotifyDisconnect && room?.role === 'sender') {
      // A retry socket isn't authenticated until session-ready arrives.
      let sent = false;
      if (!session?.deadline && wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'room-close' }));
          sent = true;
        } catch { /* Fall back to an authenticated request during teardown. */ }
      }
      if (!sent && session) {
        void fetch('/api/close-room', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: room.code, resumeToken: session.token }),
          keepalive: true,
        }).catch(() => { /* Offline: server-side heartbeat and grace period still apply. */ });
      }
    }

    if (wsRef.current) {
      const signalingWs = wsRef.current;
      wsRef.current = null;
      signalingWs.onopen = null;
      signalingWs.onmessage = null;
      signalingWs.onerror = null;
      signalingWs.onclose = null;
      signalingWs.close();
    }
    trackManager.setWebSocket(null);

    currentRoom.current = null;
    p2pSuccessReported.current = false;
    p2pFailedReported.current = false;
    wsFallbackSuccessReported.current = false;
    pendingFallbackReasonRef.current = null;
    resetConnectionRoute('teardown');
    stateManager.updateState({
      connectionPhase: 'idle', transferActive: false,
    });
    // cleanup 已使尝试失效并解除旧 socket/peer 事件；标志由调用方同步收尾。
  }, [
    currentRoom,
    dataChannelManager,
    fallbackGraceTimeoutRef,
    iceDisconnectedTimeout,
    isRelayFallbackInProgress,
    p2pFailedReported,
    p2pFailureHandled,
    p2pFailureTimeout,
    p2pSuccessReported,
    pcRef,
    peerConnectedTimeout,
    peerConnectionCreations,
    pendingFallbackReasonRef,
    protocolVersionRef,
    relayConnectTimeoutRef,
    relayRequestSent,
    relayTokenRef,
    resetConnectionRoute,
    revokeRoutePublication,
    routeObserver,
    sessionIceConfigs,
    shutdownRelaySocket,
    signalingAttempts,
    signalingLifecycleRef,
    signalingOpenWaiterRef,
    stateManager,
    trackManager,
    wsFallbackSuccessReported,
    wsRef,
  ]);

  const { connectToRelay } = useRelayConnection({
    runtime: runtimeRef.current,
    stateManager,
    dataChannelManager,
    route: {
      isRelayCandidateReady,
      publishAuthorizedConnectionRoute,
      resetConnectionRoute,
    },
    clearPendingRelayFallback,
    setConnectionPhase,
    shutdownRelaySocket,
    reportConnectionAudit,
  });

  useRelayFallbackInitiator({
    runtime: runtimeRef.current,
    stateManager,
    canFallbackToRelay: dataChannelManager.canFallbackToRelay,
    clearPendingRelayFallback,
    connectToRelay,
    reportConnectionAudit,
  });

  // 创建 PeerConnection 和相关设置
  const createPeerConnection = useCallback((
    attempt: ActiveSignalingAttempt,
    ws: WebSocket,
    role: 'sender' | 'receiver',
    isReconnect: boolean,
    preferHost: boolean,
    isPairCurrent: () => boolean,
  ): Promise<RTCPeerConnection> => peerConnectionCreations.run(attempt, async () => {
    if (!signalingAttempts.isCurrent(attempt, ws)) {
      throw new Error('Cannot create a peer connection for a stale signaling attempt');
    }
    const sessionServers = await sessionIceConfigs.wait(attempt);
    if (!isPairCurrent() || !signalingAttempts.isCurrent(attempt, ws) || !sessionIceConfigs.isCurrent(attempt)) {
      throw new StaleSessionIceConfigError();
    }
    clearPendingRelayFallback();
    console.log('[ConnectionCore] 🔧 创建PeerConnection...', { role, isReconnect });
    
    cancelCandidates.current?.();
    // 如果已经存在PeerConnection，先清理 DataChannel 再关闭 PC
    // 必须先移除 DC 事件处理器，否则 pc.close() 会触发旧 DC 的 onerror/onclose
    if (pcRef.current) {
      console.log('[ConnectionCore] 🔧 清理并关闭已存在的PeerConnection');
      routeObserver.stop();
      dataChannelManager.setFallbackCallback(null);
      dataChannelManager.cleanupChannel();
      const previousPc = pcRef.current;
      pcRef.current = null;
      signalingAttempts.clearPeer(attempt, ws, previousPc);
      previousPc.onicecandidate = null;
      previousPc.oniceconnectionstatechange = null;
      previousPc.onconnectionstatechange = null;
      previousPc.ontrack = null;
      previousPc.close();
      trackManager.setPeerConnection(null);
    }
    
    // 会话下发配置只在内存中存在；拉取失败时合并本地自定义配置与硬编码 STUN 兜底。
    const iceServers = getIceServersConfig(sessionServers);
    console.log('[ConnectionCore] 🧊 已加载当前会话ICE服务器数量:', iceServers.length);
    
    // 创建 PeerConnection
    const pc = new RTCPeerConnection({
      iceServers: iceServers,
      iceCandidatePoolSize: preferHost ? 0 : 10,
    });
    pcRef.current = pc;
    if (!signalingAttempts.bindPeer(attempt, pc)) {
      pcRef.current = null;
      pc.close();
      throw new Error('Signaling attempt changed while creating peer connection');
    }
    setConnectionPhase('negotiating');

    // PeerConnection 事件处理
    const candidates = createCandidatePublisher(preferHost, candidate => {
      if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc
        || ws.readyState !== WebSocket.OPEN || isRelayActive()) return;
      ws.send(JSON.stringify({ type: 'ice-candidate', payload: candidate }));
    });
    cancelCandidates.current = candidates.cancel;
    pc.onicecandidate = ({ candidate }) => {
      if (candidate) candidates.publish(candidate);
    };

    pc.oniceconnectionstatechange = () => {
      if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
      console.log('[ConnectionCore] 🧊 ICE连接状态变化:', pc.iceConnectionState);

      // 中转已接管，后续 ICE 事件不得覆盖中转状态。
      if (isRelayActive()) {
        console.log('[ConnectionCore] ⏭️ relay 已接管，忽略 P2P ICE 状态:', pc.iceConnectionState);
        return;
      }

      if (['connected', 'completed', 'failed'].includes(pc.iceConnectionState)) candidates.release();
      switch (pc.iceConnectionState) {
        case 'checking':
          console.log('[ConnectionCore] 🔍 正在检查ICE连接...');
          if (pc.connectionState !== 'connected') setConnectionPhase('ice-checking');
          break;
        case 'connected':
        case 'completed':
          console.log('[ConnectionCore] ✅ ICE连接成功');
          clearPendingRelayFallback();
          if (pc.connectionState !== 'connected') setConnectionPhase('ice-checking');
          // ICE 连接成功，清除所有降级定时器
          if (p2pFailureTimeout.current) {
            clearTimeout(p2pFailureTimeout.current);
            p2pFailureTimeout.current = null;
          }
          if (iceDisconnectedTimeout.current) {
            clearTimeout(iceDisconnectedTimeout.current);
            iceDisconnectedTimeout.current = null;
          }
          break;
        case 'failed':
          console.error('[ConnectionCore] ❌ ICE连接失败，按通道选择策略处理');
          requestRelayFallback('ice-failed', FAILED_FALLBACK_GRACE_MS);
          break;
        case 'disconnected':
          console.log('[ConnectionCore] 🔌 ICE连接断开，设置 8 秒超时保护');
          // ICE disconnected 可能是暂时的（网络抖动），也可能永不恢复
          // 8 秒后仍未恢复则报错；只有首次建连失败才允许 WS 兜底。
          if (iceDisconnectedTimeout.current) {
            clearTimeout(iceDisconnectedTimeout.current);
          }
          iceDisconnectedTimeout.current = setTimeout(() => {
            if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
            const iceState = pc.iceConnectionState;
            if (iceState && iceState !== 'connected' && iceState !== 'completed') {
              console.log('[ConnectionCore] ⏰ ICE disconnected 超时（8秒），检查恢复策略');
              requestRelayFallback('ice-disconnected-timeout');
            }
          }, ICE_DISCONNECTED_GRACE_MS);
          break;
        case 'closed':
          console.log('[ConnectionCore] 🚫 ICE连接已关闭');
          break;
      }
    };

    pc.onconnectionstatechange = () => {
      if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
      console.log('[ConnectionCore] 🔗 WebRTC连接状态变化:', pc.connectionState);

      // 中转已接管，旧 PC 事件不再影响当前通道。
      if (isRelayActive()) return;

      switch (pc.connectionState) {
        case 'connecting':
          routeObserver.stop();
          console.log('[ConnectionCore] 🔄 WebRTC正在连接中...');
          setConnectionPhase('ice-checking');
          stateManager.updateState({ isPeerConnected: false });
          
          // 10 秒后检查恢复策略，已建立过 P2P 的房间不会降级。
          if (p2pFailureTimeout.current) {
            clearTimeout(p2pFailureTimeout.current);
          }
          p2pFailureTimeout.current = setTimeout(() => {
            if (
              signalingAttempts.isCurrent(attempt, ws, pc)
              && pcRef.current === pc
              && pc.connectionState !== 'connected'
            ) {
              console.log('[ConnectionCore] ⏰ P2P 连接超时（10秒），检查恢复策略');
              requestRelayFallback('p2p-connecting-timeout');
            }
          }, P2P_CONNECTING_TIMEOUT_MS);
          break;
        case 'connected':
          console.log('[ConnectionCore] 🎉 WebRTC P2P连接已完全建立，可以进行媒体传输');
          clearPendingRelayFallback();
          setConnectionPhase(dataChannelManager.getChannelState() === 'open' ? 'p2p-ready' : 'opening-data');
          // 清除所有降级定时器
          if (p2pFailureTimeout.current) {
            clearTimeout(p2pFailureTimeout.current);
            p2pFailureTimeout.current = null;
          }
          if (iceDisconnectedTimeout.current) {
            clearTimeout(iceDisconnectedTimeout.current);
            iceDisconnectedTimeout.current = null;
          }
          // 确保所有连接状态都正确更新
          stateManager.updateState({
            isConnected: true,
            // PeerConnection may become connected just before DataChannel opens.
            // Keep the data path unready until its own onopen event publishes it.
            isPeerConnected: dataChannelManager.getChannelState() === 'open',
            error: null,
            canRetry: false,
            transportMode: 'p2p',
          });
          if (!p2pSuccessReported.current) {
            p2pSuccessReported.current = true;
            reportConnectionAudit('p2p_success', 'webrtc');
          }
          
          // 如果是重新连接，触发数据同步
          if (isReconnect) {
            console.log('[ConnectionCore] 🔄 检测到重新连接，触发数据同步');
            const syncEpoch = dataChannelManager.transportEpoch;
            setTimeout(() => {
              if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
              const sent = dataChannelManager.sendMessage({
                type: 'sync-request',
                payload: { timestamp: Date.now() }
              }, undefined, syncEpoch);
              if (sent) {
                console.log('[ConnectionCore] 📤 发送数据同步请求');
              }
            }, 500);
          }
          break;
        case 'failed':
          routeObserver.stop();
          resetConnectionRoute('disconnect');
          console.error('[ConnectionCore] ❌ WebRTC连接失败');
          if (!isUserDisconnecting.current) {
            console.log('[ConnectionCore] 按房间通道选择策略处理连接失败');
            stateManager.updateState({ isPeerConnected: false });
            requestRelayFallback('connection-failed', FAILED_FALLBACK_GRACE_MS);
          }
          break;
        case 'disconnected':
          routeObserver.stop();
          resetConnectionRoute('disconnect');
          setConnectionPhase('recovering');
          if (!isUserDisconnecting.current) {
            stateManager.updateState({ isPeerConnected: false });
          }
          break;
        case 'closed':
          routeObserver.stop();
          resetConnectionRoute('disconnect');
          console.log('[ConnectionCore] 🚫 WebRTC连接已关闭');
          if (!isUserDisconnecting.current) {
            stateManager.updateState({ isPeerConnected: false });
          }
          break;
      }
    };

    // 创建数据通道
    dataChannelManager.createDataChannel(pc, role, isReconnect);

    // DataChannel 错误/关闭时统一检查恢复策略，已建立的 P2P 不降级。
    dataChannelManager.setFallbackCallback((reason) => {
      console.log('[ConnectionCore] 📡 收到 DataChannel 失败通知，检查恢复策略:', reason);
      requestRelayFallback(reason, FAILED_FALLBACK_GRACE_MS);
    });

    console.log('[ConnectionCore] ✅ PeerConnection创建完成，角色:', role, '是否重新连接:', isReconnect);
    return pc;
  }), [
    iceDisconnectedTimeout,
    isUserDisconnecting,
    p2pFailureTimeout,
    p2pSuccessReported,
    pcRef,
    dataChannelManager,
    stateManager,
    isRelayActive,
    peerConnectionCreations,
    clearPendingRelayFallback,
    reportConnectionAudit,
    resetConnectionRoute,
    requestRelayFallback,
    routeObserver,
    sessionIceConfigs,
    setConnectionPhase,
    signalingAttempts,
    trackManager,
  ]);

  // 连接到房间
  const connect = useCallback(async function openRoom(roomCode: string, role: 'sender' | 'receiver'): Promise<void> {
    console.log('[ConnectionCore] 🚀 开始连接到房间:', roomCode, role);

    // 如果正在连接中，避免重复连接
    const state = stateManager.getState();
    if (state.isConnecting) {
      const room = currentRoom.current;
      const waiter = signalingOpenWaiterRef.current;
      if (room?.code === roomCode && room.role === role && waiter) {
        console.log('[ConnectionCore] ♻️ 复用当前房间的信令连接尝试');
        await waiter.promise;
        return;
      }
      throw new Error('另一个房间正在连接，请等待当前连接完成');
    }

    // 检查是否是重新连接（页面关闭后重新打开）
    const previousRoom = currentRoom.current;
    const isReconnect = previousRoom?.code === roomCode && previousRoom?.role === role;
    const isRoomReplacement = previousRoom !== null && !isReconnect;
    if (isReconnect) {
      console.log('[ConnectionCore] 🔄 检测到重新连接，清理旧连接');
    }

    // 清理之前的连接
    cleanup(isRoomReplacement, isReconnect);
    const resuming = senderSession.current;
    const attempt = signalingAttempts.begin();
    routePublicationAuthority.enable(attempt);
    resetConnectionRoute(isRoomReplacement ? 'room-replacement' : 'new-attempt');
    currentRoom.current = { code: roomCode, role };
    stateManager.setCurrentRoom({ code: roomCode, role });
    setConnectionPhase('signaling');
    stateManager.updateState(roomConnectionState('joining', resuming?.deadline ? '连接中断，正在自动重连…' : null));
    
    // 重置主动断开标志
    isUserDisconnecting.current = false;

    if (!signalingAttempts.isCurrent(attempt) || isUserDisconnecting.current) {
      console.log('[ConnectionCore] ⏭️ 连接尝试已被更新的生命周期取消');
      return;
    }

    const finishRoom = (error: string) => {
      pcRef.current?.getSenders().forEach(sender => sender.track?.stop());
      cleanup(false);
      stateManager.resetToInitial();
      stateManager.updateState({ error, canRetry: false, closedRoomCode: roomCode });
    };

    const scheduleResume = () => {
      const session = senderSession.current;
      if (!session || role !== 'sender' || isUserDisconnecting.current) return false;
      session.deadline ||= Date.now() + SENDER_RECONNECT_WINDOW_MS;
      const remaining = session.deadline - Date.now();
      if (remaining <= 0) {
        finishRoom('发送方重连超时，请重新创建房间');
        return true;
      }
      cleanup(false, true);
      currentRoom.current = { code: roomCode, role };
      stateManager.updateState({ ...roomConnectionState('recovering', '连接中断，正在自动重连…'), connectionPhase: 'recovering' });
      const timer = setTimeout(() => {
        if (senderSession.current !== session || session.timer !== timer) return;
        session.timer = null;
        if (Date.now() >= session.deadline) {
          finishRoom('发送方重连超时，请重新创建房间');
          return;
        }
        void openRoom(roomCode, role).catch(() => {
          if (senderSession.current === session && !session.timer && !wsRef.current) scheduleResume();
        });
      }, Math.min(session.delay, remaining));
      session.timer = timer;
      session.delay = Math.min(session.delay * 2, 8_000);
      return true;
    };


    let openWaiter: SignalingOpenWaiter | null = null;
    const failSession = (error: string) => {
      // Reject first. cleanup also cancels the waiter, but a refused registration
      // must reach the caller as an error, never a successful join.
      openWaiter?.fail(new Error(error));
      cleanup(false, true);
      currentRoom.current = { code: roomCode, role };
      stateManager.updateState(roomConnectionState('offline', error));
    };

    try {
      // 连接 WebSocket - 使用动态URL
      const baseWsUrl = getWsUrl();
      if (!baseWsUrl) {
        throw new Error('WebSocket URL未配置');
      }
      
      // 构建完整的WebSocket URL
      const signalingQuery = new URLSearchParams({
        code: roomCode,
        role,
        channel: 'shared',
        protocol: String(WEBRTC_PROTOCOL_VERSION),
      });
      if (resuming) signalingQuery.set('resume', '1');
      const wsUrl = `${baseWsUrl}/api/ws/webrtc?${signalingQuery.toString()}`;
      console.log('[ConnectionCore] 🌐 连接WebSocket:', wsUrl);
      const ws = new WebSocket(wsUrl);

      if (!signalingAttempts.bindSocket(attempt, ws)) {
        ws.close();
        return;
      }
      wsRef.current = ws;
      openWaiter = new SignalingOpenWaiter(resuming?.deadline
        ? Math.min(SIGNALING_CONNECT_TIMEOUT_MS, resuming.deadline - Date.now())
        : SIGNALING_CONNECT_TIMEOUT_MS);
      signalingOpenWaiterRef.current = openWaiter;

      const isCurrentAttempt = (peer?: RTCPeerConnection) => (
        signalingAttempts.isCurrent(attempt, ws, peer)
        && isCurrentSocketEvent(wsRef.current, ws)
        && (peer === undefined || pcRef.current === peer)
      );

      // Socket open only establishes transport. The server can still reject
      // an expired room, an occupied role or an invalid session.
      let registered = false;
      let preferHost = false;
      let pair = 0;
      const ensurePeer = async () => {
        const generation = pair;
        if (pcRef.current) return isCurrentAttempt(pcRef.current) ? pcRef.current : null;
        const pc = await createPeerConnection(
          attempt, ws, role, isReconnect, preferHost, () => pair === generation,
        );
        if (pair !== generation || !isCurrentAttempt(pc)) return null;
        trackManager.setPeerConnection(pc);
        trackManager.setWebSocket(ws);
        return pc;
      };
      ws.onopen = () => {
        if (!isCurrentAttempt()) return;
        if (resuming) ws.send(JSON.stringify({ type: 'sender-resume', token: resuming.token }));
      };

      ws.onmessage = async (event) => {
        if (!signalingAttempts.isCurrent(attempt, ws) || !isCurrentSocketEvent(wsRef.current, ws)) return;
        const generation = pair;
        try {
          const message = parseBoundedControlMessage<SignalingMessage>(event.data);
          if (
            isReservedServerControlType(message.type, 'signaling')
            && !isTrustedServerControlMessage(message, 'signaling')
          ) {
            console.warn('[ConnectionCore] 忽略缺少服务端来源标记的信令控制消息');
            return;
          }
          console.log('[ConnectionCore] 📨 收到信令消息:', message.type);

          if (!registered && message.type !== 'session-ready' && message.type !== 'error'
            && message.type !== 'protocol-version-mismatch') return;
          switch (message.type) {
            case 'session-ready': {
              if (registered) return;
              const payload = message.payload as Partial<WebRTCSessionReadyPayload> | undefined;
              const room = currentRoom.current;
              if (
                payload?.protocolVersion !== WEBRTC_PROTOCOL_VERSION ||
                typeof payload.relayToken !== 'string' ||
                payload.relayToken.length === 0 ||
                !room ||
                room.code !== roomCode ||
                room.role !== role
              ) {
                failSession('会话凭据无效，请刷新页面后重试');
                return;
              }
              if (role === 'sender' && typeof payload.resumeToken === 'string' && payload.resumeToken) {
                senderSession.current = { token: payload.resumeToken, deadline: 0, delay: 1000, timer: null };
              } else if (resuming) {
                finishRoom('发送方会话已失效，请重新创建房间');
                return;
              }
              protocolVersionRef.current = payload.protocolVersion;
              relayTokenRef.current = payload.relayToken;
              publishAuthorizedConnectionRoute(attempt, {
                type: 'network-hint',
                source: 'session',
                admitted: isCurrentAttempt(),
                value: payload.networkHint,
                relayReady: isRelayCandidateReady(),
              });
              sessionIceConfigs.start(attempt, {
                code: room.code,
                role: room.role,
                protocolVersion: 2,
                relayToken: payload.relayToken,
              });
              registered = true;
              setConnectionPhase('waiting-peer');
              stateManager.updateState(roomConnectionState('registered'));
              openWaiter?.open();
              if (signalingOpenWaiterRef.current === openWaiter) signalingOpenWaiterRef.current = null;
              break;
            }

            case 'network-hint':
              preferHost = !isReconnect && message.preferHost === true;
              publishAuthorizedConnectionRoute(attempt, {
                type: 'network-hint',
                source: 'peer',
                admitted: isCurrentAttempt(),
                value: message.payload,
                relayReady: isRelayCandidateReady(),
              });
              break;

            case 'peer-joined': {
              if (message.payload?.role !== (role === 'sender' ? 'receiver' : 'sender') || pcRef.current) return;
              preferHost = !isReconnect && message.preferHost === true;
              isUserDisconnecting.current = false;
              clearPendingRelayFallback();
              isRelayFallbackInProgress.current = false;
              relayRequestSent.current = false;
              p2pFailureHandled.current = false;
              if (p2pFailureTimeout.current) clearTimeout(p2pFailureTimeout.current);
              if (iceDisconnectedTimeout.current) clearTimeout(iceDisconnectedTimeout.current);
              p2pFailureTimeout.current = iceDisconnectedTimeout.current = null;
              stateManager.updateState({
                ...roomConnectionState('registered'), connectionPhase: 'negotiating', transportMode: 'p2p',
              });

              const pc = await ensurePeer();
              if (!pc) return;
              if (role === 'sender') {
                await trackManager.createOffer(pc, ws, preferHost);
                if (!isCurrentAttempt(pc)) return;
              }

              // 保底超时：15 秒未就绪则检查恢复策略，仅首次建连失败允许 WS。
              if (peerConnectedTimeout.current) {
                clearTimeout(peerConnectedTimeout.current);
              }
              peerConnectedTimeout.current = setTimeout(() => {
                if (!isCurrentAttempt(pc)) return;
                const currentState = stateManager.getState();
                if (!currentState.isPeerConnected && !isUserDisconnecting.current) {
                  console.log('[ConnectionCore] ⏰ peer-joined 后 15 秒仍未连接，检查恢复策略');
                  requestRelayFallback('peer-connected-timeout');
                }
              }, PEER_CONNECTED_GUARD_MS);
              break;
            }

            case 'offer':
            case 'answer': {
              if (message.payload?.type !== message.type) return;
              if (message.type === 'answer' && !pcRef.current) return;
              const pc = await ensurePeer();
              if (!pc) return;
              await applyRemoteDescription(
                pc, message.payload,
                () => isCurrentAttempt(pc) && !isRelayActive(),
                () => flushPendingRemoteCandidates(attempt, ws, pc),
                answer => {
                  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'answer', payload: answer }));
                },
              );
              break;
            }

            case 'ice-candidate': {
              if (!message.payload || isRelayActive()) return;
              const pc = await ensurePeer();
              if (!pc) return;
              if (!pc.remoteDescription) {
                queueRemoteIceCandidate(attempt, ws, pc, message.payload);
              } else {
                try {
                  await pc.addIceCandidate(new RTCIceCandidate(message.payload));
                } catch {
                  if (isCurrentAttempt(pc)) console.warn('[ConnectionCore] 无法添加远端 ICE 候选');
                }
              }
              break;
            }

            case 'error':
            case 'protocol-version-mismatch': {
              const code = message.type === 'error' ? message.code : message.type;
              signalingLifecycleRef.current = transitionSignalingLifecycle(
                signalingLifecycleRef.current,
                { type: 'server-error', code, message: message.error },
              );
              const error = signalingLifecycleRef.current.error || '房间连接失败';
              if (!registered && resuming) {
                // A half-open old socket may own the role until heartbeat timeout.
                if (code === 'role-occupied') scheduleResume();
                else finishRoom(error);
              } else if (!registered || signalingLifecycleRef.current.protocolMismatch) {
                failSession(error);
              } else {
                stateManager.updateState({ error, isConnecting: false, canRetry: true });
              }
              return;
            }

            case 'relay-request':
              // 对方请求首次 WS 兜底，本地仍须通过已建立 P2P/传输活动检查。
              console.log('[ConnectionCore] 📨 收到对方的中继降级请求');
              clearPendingRelayFallback();
              connectToRelay();
              break;

            case 'p2p-fallback-notify':
              if (!dataChannelManager.canFallbackToRelay()) break;
              // 对方已弹出降级弹窗，本地也要显示
              console.log('[ConnectionCore] 📨 收到对方降级弹窗通知');
              if (!p2pFailureHandled.current && !isUserDisconnecting.current) {
                p2pFailureHandled.current = true;
                // 取消中继尝试（可能因配置未加载而误触发）
                shutdownRelaySocket(undefined, 'cancel');
                isRelayFallbackInProgress.current = false;
                relayRequestSent.current = false;
                // 清除所有降级定时器
                if (p2pFailureTimeout.current) { clearTimeout(p2pFailureTimeout.current); p2pFailureTimeout.current = null; }
                if (iceDisconnectedTimeout.current) { clearTimeout(iceDisconnectedTimeout.current); iceDisconnectedTimeout.current = null; }
                if (peerConnectedTimeout.current) { clearTimeout(peerConnectedTimeout.current); peerConnectedTimeout.current = null; }
                // 直接通知组件显示弹窗（绕过 initiateRelayFallback 的各种 guard）
                if (p2pFailedNotifyRef.current) {
                  p2pFailedNotifyRef.current('fallback-notify');
                } else {
                  // 回退：走标准流程
                  p2pFailureHandled.current = false;
                  initiateRelayFallbackRef.current();
                }
              }
              break;

            case 'p2p-failed':
              if (!dataChannelManager.canFallbackToRelay()) break;
              // 对方 P2P 失败且中继被阻止（兼容旧流程）
              console.log('[ConnectionCore] 📨 收到对方 P2P 失败通知');
              if (!p2pFailureHandled.current && !isUserDisconnecting.current) {
                p2pFailureHandled.current = true;
                if (p2pFailedNotifyRef.current) {
                  // 取消中继尝试
                  shutdownRelaySocket(undefined, 'cancel');
                  isRelayFallbackInProgress.current = false;
                  relayRequestSent.current = false;
                  p2pFailedNotifyRef.current('p2p-failed');
                } else {
                  p2pFailureHandled.current = false;
                  initiateRelayFallbackRef.current();
                }
              }
              break;

            case 'disconnection':
              pair++;
              peerConnectionCreations.clear(attempt);
              preferHost = false;
              cancelCandidates.current?.();
              console.log('[ConnectionCore] 🔌 对方断开连接');
              routeObserver.stop();
              // 标记为主动断开，避免后续WS关闭和PC状态变化显示异常错误
              isUserDisconnecting.current = true;

              // 清除所有降级定时器
              if (p2pFailureTimeout.current) { clearTimeout(p2pFailureTimeout.current); p2pFailureTimeout.current = null; }
              if (iceDisconnectedTimeout.current) { clearTimeout(iceDisconnectedTimeout.current); iceDisconnectedTimeout.current = null; }
              if (peerConnectedTimeout.current) { clearTimeout(peerConnectedTimeout.current); peerConnectedTimeout.current = null; }
              clearPendingRelayFallback();

              // 清除降级回调，防止 PC/DC close 事件误触发降级
              dataChannelManager.setFallbackCallback(null);

              // 先清理 DataChannel（移除事件处理器），防止 PC.close() 触发旧 DC 的 onerror/onclose
              dataChannelManager.cleanupChannel();

              // 清理P2P连接
              if (pcRef.current) {
                const disconnectedPeer = pcRef.current;
                pcRef.current = null;
                signalingAttempts.clearPeer(attempt, ws, disconnectedPeer);
                disconnectedPeer.onicecandidate = null;
                disconnectedPeer.oniceconnectionstatechange = null;
                disconnectedPeer.onconnectionstatechange = null;
                disconnectedPeer.ontrack = null;
                disconnectedPeer.close();
              }
              trackManager.setPeerConnection(null);

              // 关闭中继连接（如果存在）并重置 DataChannelManager 中继状态
              shutdownRelaySocket();
              resetConnectionRoute('disconnect');

              // 重置所有中继/降级相关标志，确保对方重新加入时可以重新建连
              isRelayFallbackInProgress.current = false;
              relayRequestSent.current = false;
              p2pFailureHandled.current = false;

              // 对方断开连接的处理（WebSocket 保持连接，等待对方重新加入）
              stateManager.updateState({
                ...roomConnectionState('registered'),
                error: message.payload?.reconnecting
                  ? (role === 'receiver' ? '发送方已断线，等待重连（最多 2 分钟）' : '接收方已断线，保持此页面在线即可等待对方重新加入。')
                  : '对方已退出共享',
                canRetry: false,
                transportMode: 'p2p',        // 重置传输模式
              });
              setConnectionPhase('waiting-peer');
              isUserDisconnecting.current = false;
              break;

            default:
              console.warn('[ConnectionCore] ⚠️ 未知消息类型:', message.type);
          }
        } catch (error) {
          if (!isCurrentAttempt() || generation !== pair) return;
          console.error('[ConnectionCore] ❌ 处理信令消息失败:', error);
          stateManager.updateState({ error: '信令处理失败: ' + error, isConnecting: false, canRetry: true });
        }
      };

      ws.onerror = () => {
        if (!isCurrentAttempt()) return;
        // Browsers follow errors with close. Do not tear down an open data
        // channel or start a second retry from this event.
        if (!registered && !resuming) failSession('WebSocket连接失败');
      };

      ws.onclose = (event) => {
        if (!isCurrentAttempt()) return;
        if (event.code === 4003 || event.code === 4004 || event.code === 4005) {
          const error = event.code === 4003 ? '管理员已关闭房间'
            : event.code === 4005 ? '发送方已关闭房间' : '房间重连超时，请重新创建';
          openWaiter?.fail(new Error(error));
          finishRoom(error);
          return;
        }
        if (scheduleResume()) return;
        if (registered && stateManager.getState().isPeerConnected
          && dataChannelManager.getChannelState() === 'open') {
          // A usable data path owns the ongoing transfer until it too closes.
          // Retire signaling callbacks, but keep the channel and its epoch.
          sessionIceConfigs.clear(attempt);
          revokeRoutePublication(attempt);
          signalingAttempts.invalidate(attempt);
          wsRef.current = null;
          trackManager.setWebSocket(null);
          clearPendingRelayFallback();
          routeObserver.stop();
          if (stateManager.getState().transportMode === 'p2p') {
            // No signaling session remains to negotiate a fallback. Release
            // the peer only when this exact data path stops working.
            const peer = pcRef.current;
            dataChannelManager.setFallbackCallback(() => {
              if (wsRef.current || pcRef.current !== peer || dataChannelManager.getChannelState() === 'open') return;
              failSession('连接已断开，请重新加入房间');
            });
          }
          stateManager.updateState(roomConnectionState('data-only'));
          return;
        }
        const closed = transitionSignalingLifecycle(signalingLifecycleRef.current, {
          type: 'socket-close', code: event.code, reason: event.reason,
        });
        failSession(closed.error || '房间连接已断开，请重新加入');
      };

      await openWaiter.promise;

    } catch (error) {
      if (signalingOpenWaiterRef.current === openWaiter) {
        signalingOpenWaiterRef.current = null;
      }
      if (error instanceof SignalingAttemptCancelledError) return;
      if (!signalingAttempts.isCurrent(attempt)) throw error;
      if (resuming && scheduleResume()) return;
      failSession(error instanceof Error ? error.message : '连接失败');
      throw error;
    }
  }, [
    currentRoom,
    dataChannelManager,
    stateManager,
    cleanup,
    createPeerConnection,
    clearPendingRelayFallback,
    connectToRelay,
    flushPendingRemoteCandidates,
    isRelayCandidateReady,
    isRelayActive,
    iceDisconnectedTimeout,
    initiateRelayFallbackRef,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    p2pFailedNotifyRef,
    p2pFailureHandled,
    p2pFailureTimeout,
    pcRef,
    peerConnectedTimeout,
    peerConnectionCreations,
    protocolVersionRef,
    publishAuthorizedConnectionRoute,
    queueRemoteIceCandidate,
    requestRelayFallback,
    relayRequestSent,
    relayTokenRef,
    resetConnectionRoute,
    revokeRoutePublication,
    routeObserver,
    routePublicationAuthority,
    sessionIceConfigs,
    setConnectionPhase,
    shutdownRelaySocket,
    signalingAttempts,
    signalingLifecycleRef,
    signalingOpenWaiterRef,
    trackManager,
    wsRef,
  ]);

  // 断开连接
  const disconnect = useCallback((shouldNotifyDisconnect: boolean = false) => {
    console.log('[ConnectionCore] 主动断开连接');
    
    // 设置主动断开标志
    isUserDisconnecting.current = true;

    // 清理连接并发送断开通知（cleanup 内部已会清除 fallback 回调）
    cleanup(shouldNotifyDisconnect);
    resetConnectionRoute('disconnect');
    
    // 主动断开时，将状态完全重置为初始状态（没有任何错误或消息）
    stateManager.resetToInitial();
    
    // cleanup 已同步解除旧连接事件处理器并使连接尝试失效。
    isUserDisconnecting.current = false;
    
    console.log('[ConnectionCore] ✅ 连接已断开并清理完成');
  }, [cleanup, isUserDisconnecting, resetConnectionRoute, stateManager]);

  // 重试连接
  const retry = useCallback(async () => {
    const room = currentRoom.current;
    if (!room) {
      console.warn('[ConnectionCore] 没有当前房间信息，无法重试');
      stateManager.updateState({ error: '无法重试连接：缺少房间信息', canRetry: false });
      return;
    }
    
    console.log('[ConnectionCore] 🔄 重试连接到房间:', room.code, room.role);
    
    // connect owns cleanup; retain the room's P2P lock across retries.
    await connect(room.code, room.role);
  }, [connect, currentRoom, stateManager]);

  // 获取 PeerConnection 实例
  const getPeerConnection = useCallback(() => {
    return pcRef.current;
  }, [pcRef]);

  // 获取 WebSocket 实例
  const getWebSocket = useCallback(() => {
    return wsRef.current;
  }, [wsRef]);

  // 获取当前房间信息
  const getCurrentRoom = useCallback(() => {
    return currentRoom.current;
  }, [currentRoom]);

  // 设置中继降级拦截器
  const setRelayFallbackInterceptor = useCallback((interceptor: RelayFallbackInterceptor | null) => {
    relayFallbackInterceptorRef.current = interceptor;
  }, [relayFallbackInterceptorRef]);

  // 设置 P2P 失败通知回调
  const setP2PFailedNotify = useCallback((callback: ((reason: 'fallback-notify' | 'p2p-failed') => void) | null) => {
    p2pFailedNotifyRef.current = callback;
  }, [p2pFailedNotifyRef]);

  return useMemo(() => ({
    get protocolVersion() {
      return protocolVersionRef.current;
    },
    get transportEpoch() {
      return dataChannelManager.transportEpoch;
    },
    connect,
    disconnect,
    retry,
    getPeerConnection,
    getWebSocket,
    getCurrentRoom,
    setRelayFallbackInterceptor,
    setP2PFailedNotify,
  }), [
    connect,
    dataChannelManager,
    disconnect,
    getCurrentRoom,
    getPeerConnection,
    getWebSocket,
    protocolVersionRef,
    retry,
    setP2PFailedNotify,
    setRelayFallbackInterceptor,
  ]);
}
