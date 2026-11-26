
import { useRef, useCallback, useEffect, useMemo } from 'react';
import { getWsUrl } from '@/lib/config';
import { reportAudit } from '@/lib/audit-report';
import { getIceServersConfig } from '../settings/useIceServersConfig';
import { WebRTCStateManager } from '../ui/webRTCStore';
import { WebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import { WebRTCTrackManager } from './useWebRTCTrackManager';
import {
  WEBRTC_PROTOCOL_VERSION,
  type WebRTCMessage,
  type WebRTCSessionReadyPayload,
} from './types';
import {
  initialSignalingLifecycleState,
  transitionSignalingLifecycle,
} from './signalingLifecycle';
import {
  FAILED_FALLBACK_GRACE_MS,
  ICE_DISCONNECTED_GRACE_MS,
  P2P_CONNECTING_TIMEOUT_MS,
  PEER_CONNECTED_GUARD_MS,
  RELAY_CONNECT_TIMEOUT_MS,
  SIGNALING_CONNECT_TIMEOUT_MS,
} from './connectionPolicy';
import { isCurrentSocketEvent } from './socketEventAdmission';
import {
  SessionIceConfigController,
  StaleSessionIceConfigError,
} from './sessionIceConfig';
import { AttemptScopedSingleFlight } from './attemptScopedSingleFlight';
import {
  SignalingAttemptController,
  type SignalingAttempt,
} from './signalingAttempt';
import {
  relayShutdownPublicationPatch,
  shutdownCurrentTransport,
  type RelayShutdownCause,
} from '../../lib/transfer/transportEpoch';
import { parseBoundedControlMessage } from '../../lib/transfer/controlMessage';
import { createRouteObserver, type RouteObserver } from './routeObserver';
import {
  RoutePublicationAuthority,
  createRouteShadowLogEntry,
  connectionRouteTransition,
  hasAuthoritativeRelayRoute,
  type ConnectionRouteEvent,
  type ConnectionRouteResetCause,
} from './connectionRouteState';
import {
  isReservedServerControlType,
  isTrustedServerControlMessage,
} from './serverControl';
import {
  SignalingAttemptCancelledError,
  SignalingOpenWaiter,
} from './signalingOpenWaiter';

type ConnectionPhase =
  | 'idle'
  | 'signaling'
  | 'waiting-peer'
  | 'negotiating'
  | 'ice-checking'
  | 'p2p-ready'
  | 'relay-connecting'
  | 'relay-ready';

type SignalingMessage = WebRTCMessage & {
  code?: string;
  error?: string;
};

type FallbackReason =
  | 'ice-failed'
  | 'connection-failed'
  | 'ice-disconnected-timeout'
  | 'p2p-connecting-timeout'
  | 'peer-connected-timeout'
  | 'datachannel-error'
  | 'datachannel-close'
  | 'peer-relay-request';

interface RelayShutdownResult {
  readonly shutdown: boolean;
  readonly wasPublished: boolean;
}

type ActiveSignalingAttempt = SignalingAttempt<
  WebSocket,
  RTCPeerConnection,
  RTCIceCandidateInit
>;

type AuthorizedConnectionRouteEvent = Exclude<ConnectionRouteEvent, { type: 'reset' }>;

/**
 * WebRTC 核心连接管理器
 * 负责基础的 WebRTC 连接管理，支持 P2P → WS Relay 自动降级
 */
/**
 * 中继降级拦截器
 * 返回 true 表示允许降级到 WS 中继，false 表示阻止
 */
export type RelayFallbackInterceptor = () => Promise<boolean>;

export interface WebRTCConnectionCore {
  readonly protocolVersion: number;
  readonly transportEpoch: number;

  // 连接到房间
  connect: (roomCode: string, role: 'sender' | 'receiver') => Promise<void>;
  
  // 断开连接
  disconnect: (shouldNotifyDisconnect?: boolean) => void;
  
  // 重试连接
  retry: () => Promise<void>;
  
  // 获取 PeerConnection 实例
  getPeerConnection: () => RTCPeerConnection | null;
  
  // 获取 WebSocket 实例
  getWebSocket: () => WebSocket | null;
  
  // 获取当前房间信息
  getCurrentRoom: () => { code: string; role: 'sender' | 'receiver' } | null;

  // 设置中继降级拦截器
  setRelayFallbackInterceptor: (interceptor: RelayFallbackInterceptor | null) => void;

  // 设置 P2P 失败通知回调
  setP2PFailedNotify: (callback: ((reason: 'fallback-notify' | 'p2p-failed') => void) | null) => void;
}

/**
 * WebRTC 核心连接管理 Hook
 * 负责基础的 WebRTC 连接管理，包括 WebSocket 连接、PeerConnection 创建和管理
 */
export function useWebRTCConnectionCore(
  stateManager: WebRTCStateManager,
  dataChannelManager: WebRTCDataChannelManager,
  trackManager: WebRTCTrackManager
): WebRTCConnectionCore {
  const wsRef = useRef<WebSocket | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const signalingOpenWaiterRef = useRef<SignalingOpenWaiter | null>(null);
  const relayTokenRef = useRef<string | null>(null);
  const protocolVersionRef = useRef<number>(WEBRTC_PROTOCOL_VERSION);
  const signalingLifecycleRef = useRef(initialSignalingLifecycleState());
  const signalingAttemptsRef = useRef<SignalingAttemptController<
    WebSocket,
    RTCPeerConnection,
    RTCIceCandidateInit
  > | null>(null);
  if (!signalingAttemptsRef.current) {
    signalingAttemptsRef.current = new SignalingAttemptController();
  }
  const signalingAttempts = signalingAttemptsRef.current;
  const sessionIceConfigsRef = useRef<SessionIceConfigController<ActiveSignalingAttempt> | null>(null);
  if (!sessionIceConfigsRef.current) {
    sessionIceConfigsRef.current = new SessionIceConfigController();
  }
  const sessionIceConfigs = sessionIceConfigsRef.current;
  const peerConnectionCreationsRef = useRef<AttemptScopedSingleFlight<ActiveSignalingAttempt, RTCPeerConnection> | null>(null);
  if (!peerConnectionCreationsRef.current) {
    peerConnectionCreationsRef.current = new AttemptScopedSingleFlight();
  }
  const peerConnectionCreations = peerConnectionCreationsRef.current;
  const routeObserverRef = useRef<RouteObserver | null>(null);
  if (!routeObserverRef.current) {
    routeObserverRef.current = createRouteObserver();
  }
  const routeObserver = routeObserverRef.current;
  const routePublicationAuthorityRef = useRef<RoutePublicationAuthority<ActiveSignalingAttempt> | null>(null);
  if (!routePublicationAuthorityRef.current) {
    routePublicationAuthorityRef.current = new RoutePublicationAuthority();
  }
  const routePublicationAuthority = routePublicationAuthorityRef.current;
  const lastRouteShadowLogKeyRef = useRef<string | null>(null);

  // 当前连接的房间信息
  const currentRoom = useRef<{ code: string; role: 'sender' | 'receiver' } | null>(null);
  
  // 用于跟踪是否是用户主动断开连接
  const isUserDisconnecting = useRef<boolean>(false);
  
  // 中继降级相关
  const relayWsRef = useRef<WebSocket | null>(null);
  const authenticatedRelayWsRef = useRef<WebSocket | null>(null);
  const isRelayFallbackInProgress = useRef<boolean>(false);
  const p2pFailureTimeout = useRef<NodeJS.Timeout | null>(null);
  const iceDisconnectedTimeout = useRef<NodeJS.Timeout | null>(null);
  // 标记是否已经发送过 relay-request（避免重复发送）
  const relayRequestSent = useRef<boolean>(false);
  // 通过 ref 避免闭包捕获过时的 initiateRelayFallback
  const initiateRelayFallbackRef = useRef<() => void>(() => {});
  const doRelayFallbackRef = useRef<() => void>(() => {});
  // 中继降级拦截器（由外层组件设置，用于弹窗确认等）
  const relayFallbackInterceptorRef = useRef<RelayFallbackInterceptor | null>(null);
  // P2P 失败通知回调（由外层组件设置，收到对方通知时直接触发弹窗）
  const p2pFailedNotifyRef = useRef<((reason: 'fallback-notify' | 'p2p-failed') => void) | null>(null);
  // 标记 P2P 失败已处理（防止 p2p-failed 信号在双方之间循环）
  const p2pFailureHandled = useRef<boolean>(false);
  // 全局保底超时：peer-joined 后 N 秒内 isPeerConnected 仍为 false 则降级
  const peerConnectedTimeout = useRef<NodeJS.Timeout | null>(null);
  const p2pSuccessReported = useRef<boolean>(false);
  const p2pFailedReported = useRef<boolean>(false);
  const wsFallbackSuccessReported = useRef<boolean>(false);
  const phaseRef = useRef<ConnectionPhase>('idle');
  const fallbackGraceTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const relayConnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pendingFallbackReasonRef = useRef<FallbackReason | null>(null);

  const isRelayCandidateReady = useCallback((relayWs: WebSocket | null = relayWsRef.current) => (
    relayWs !== null
    && relayWsRef.current === relayWs
    && authenticatedRelayWsRef.current === relayWs
    && relayWs.readyState === WebSocket.OPEN
  ), []);

  const isRelayRouteAuthoritative = useCallback(() => {
    const relayWs = relayWsRef.current;
    return hasAuthoritativeRelayRoute({
      transportMode: stateManager.getState().transportMode,
      relayIsCurrent: relayWs !== null && isCurrentSocketEvent(relayWsRef.current, relayWs),
      relayIsAuthenticated: relayWs !== null && authenticatedRelayWsRef.current === relayWs,
      relayIsOpen: relayWs !== null && relayWs.readyState === WebSocket.OPEN,
    });
  }, [stateManager]);

  const applyConnectionRouteEvent = useCallback((event: ConnectionRouteEvent) => {
    const currentState = stateManager.getState();
    const nextState = connectionRouteTransition(currentState, event);
    if (nextState === currentState) return;

    stateManager.updateState(nextState);
    const recommendation = nextState.routeRecommendation;
    if (!recommendation) return;

    const logEntry = createRouteShadowLogEntry(
      lastRouteShadowLogKeyRef.current,
      nextState.routeSnapshot,
      recommendation,
    );
    if (!logEntry) return;
    lastRouteShadowLogKeyRef.current = logEntry.key;
    console.info('[RouteShadow]', logEntry.details);
  }, [stateManager]);

  const publishAuthorizedConnectionRoute = useCallback((
    attempt: ActiveSignalingAttempt | null,
    event: AuthorizedConnectionRouteEvent,
  ) => {
    applyConnectionRouteEvent({
      ...event,
      admitted: event.admitted && routePublicationAuthority.admits(attempt),
    } as AuthorizedConnectionRouteEvent);
  }, [applyConnectionRouteEvent, routePublicationAuthority]);

  const revokeRoutePublication = useCallback((attempt?: ActiveSignalingAttempt) => {
    const revoked = routePublicationAuthority.revoke(attempt);
    if (revoked) routeObserver.stop();
    return revoked;
  }, [routeObserver, routePublicationAuthority]);

  const resetConnectionRoute = useCallback((cause: ConnectionRouteResetCause) => {
    applyConnectionRouteEvent({
      type: 'reset',
      cause,
      transportEpoch: dataChannelManager.transportEpoch,
    });
  }, [applyConnectionRouteEvent, dataChannelManager]);

  const routeState = stateManager.getState();
  const routeScope = signalingAttempts.capturePeerScope();
  const routeAttempt = routeScope?.attempt ?? null;
  const routePeer = routeScope?.peer ?? null;
  const routeSocket = routeScope?.socket ?? null;
  const routeEpoch = dataChannelManager.transportEpoch;
  const routeReady = Boolean(
    routeScope
    && routePeer
    && routeSocket
    && routePublicationAuthority.admits(routeAttempt)
    && routePeer === pcRef.current
    && routeSocket === wsRef.current
    && routePeer.connectionState === 'connected'
    && routeState.isPeerConnected
    && routeState.transportMode === 'p2p'
    && dataChannelManager.getChannelState() === 'open'
  );

  useEffect(() => {
    if (!routeReady || !routeAttempt || !routePeer || !routeSocket) {
      routeObserver.stop();
      return;
    }

    const capturedAttempt = routeAttempt;
    const capturedPeer = routePeer;
    const capturedSocket = routeSocket;
    const capturedEpoch = routeEpoch;
    routeObserver.start({
      peer: capturedPeer,
      transportEpoch: capturedEpoch,
      isCurrent: () => {
        const currentState = stateManager.getState();
        return signalingAttempts.isCurrent(
          capturedAttempt,
          capturedSocket,
          capturedPeer,
        )
        && routePublicationAuthority.admits(capturedAttempt)
        && wsRef.current === capturedSocket
        && pcRef.current === capturedPeer
        && dataChannelManager.transportEpoch === capturedEpoch
        && capturedPeer.connectionState === 'connected'
        && currentState.isPeerConnected
        && currentState.transportMode === 'p2p'
        && dataChannelManager.getChannelState() === 'open'
      },
      isTransferActive: dataChannelManager.isTransferActive,
      publish: snapshot => {
        const currentState = stateManager.getState();
        const admitted = signalingAttempts.isCurrent(
          capturedAttempt,
          capturedSocket,
          capturedPeer,
        )
        && wsRef.current === capturedSocket
        && pcRef.current === capturedPeer
        && dataChannelManager.transportEpoch === capturedEpoch
        && capturedPeer.connectionState === 'connected'
        && currentState.isPeerConnected
        && currentState.transportMode === 'p2p'
        && dataChannelManager.getChannelState() === 'open';
        publishAuthorizedConnectionRoute(capturedAttempt, {
          type: 'route-snapshot',
          admitted,
          snapshot,
          relayReady: isRelayCandidateReady(),
        });
      },
    });

    return () => routeObserver.stop();
  }, [
    dataChannelManager,
    routeAttempt,
    routeEpoch,
    routeObserver,
    routePeer,
    routeReady,
    routeSocket,
    signalingAttempts,
    stateManager,
    isRelayCandidateReady,
    publishAuthorizedConnectionRoute,
    routePublicationAuthority,
  ]);

  const setConnectionPhase = useCallback((phase: ConnectionPhase) => {
    phaseRef.current = phase;
  }, []);

  const clearPendingRelayFallback = useCallback(() => {
    if (fallbackGraceTimeoutRef.current) {
      clearTimeout(fallbackGraceTimeoutRef.current);
      fallbackGraceTimeoutRef.current = null;
    }
    pendingFallbackReasonRef.current = null;
  }, []);

  const requestRelayFallback = useCallback((reason: FallbackReason, graceMs: number = 0) => {
    const relayActive =
      (relayWsRef.current && relayWsRef.current.readyState === WebSocket.OPEN) ||
      stateManager.getState().transportMode === 'relay';

    if (relayRequestSent.current || isRelayFallbackInProgress.current || p2pFailureHandled.current) {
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
    if (currentState.isPeerConnected && phaseRef.current === 'p2p-ready') {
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
        const latestRelayActive =
          (relayWsRef.current && relayWsRef.current.readyState === WebSocket.OPEN) ||
          stateManager.getState().transportMode === 'relay';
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
  }, [signalingAttempts, stateManager]);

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
  }, []);

  const isRelayActive = useCallback(() => {
    const relayWs = relayWsRef.current;
    if (relayWs && relayWs.readyState === WebSocket.OPEN) {
      return true;
    }
    return stateManager.getState().transportMode === 'relay';
  }, [stateManager]);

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
    publishAuthorizedConnectionRoute,
    resetConnectionRoute,
    revokeRoutePublication,
    signalingAttempts,
    stateManager,
  ]);

  // 清理连接
  const cleanup = useCallback((shouldNotifyDisconnect: boolean = false) => {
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

    // 先清除降级回调，防止后续 PC.close() 触发旧 DataChannel 的 onclose 误触发降级
    dataChannelManager.setFallbackCallback(null);

    // 清理 DataChannel（移除事件处理器），防止 PC.close() 触发旧 DC 的 onerror/onclose
    dataChannelManager.cleanupChannel();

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

    // 在清理 WebSocket 之前发送断开通知
    if (shouldNotifyDisconnect && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ 
          type: 'disconnection', 
          payload: { reason: '用户主动断开' }
        }));
        console.log('[ConnectionCore] 📤 清理时已通知对方断开连接');
      } catch (error) {
        console.warn('[ConnectionCore] 清理时发送断开通知失败:', error);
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
    phaseRef.current = 'idle';
    resetConnectionRoute('teardown');
    stateManager.updateState({
      transferActive: false,
    });
    // cleanup 已使尝试失效并解除旧 socket/peer 事件；标志由调用方同步收尾。
  }, [dataChannelManager, peerConnectionCreations, resetConnectionRoute, revokeRoutePublication, routeObserver, sessionIceConfigs, shutdownRelaySocket, signalingAttempts, stateManager, trackManager]);

  // ===== 连接到中继服务器（实际的 WS 连接逻辑） =====
  const connectToRelay = useCallback(() => {
    const room = currentRoom.current;
    if (!room) {
      console.warn('[ConnectionCore] 没有房间信息，无法连接中继');
      return;
    }
    const relayRouteAttempt = signalingAttempts.capture();

    if (isRelayFallbackInProgress.current) {
      console.log('[ConnectionCore] ⏭️ 中继连接已在进行中，跳过');
      return;
    }

    if (isUserDisconnecting.current) {
      console.log('[ConnectionCore] 用户正在主动断开，跳过中继');
      return;
    }

    const existingRelay = relayWsRef.current;
    if (existingRelay) {
      if (existingRelay.readyState === WebSocket.CONNECTING || existingRelay.readyState === WebSocket.OPEN) {
        console.log('[ConnectionCore] ⏭️ 已有有效中继连接，跳过重复创建');
        return;
      }
      shutdownRelaySocket(existingRelay, 'failure');
    }

    clearPendingRelayFallback();

    isRelayFallbackInProgress.current = true;
    setConnectionPhase('relay-connecting');
    console.log('[ConnectionCore] 🔄 连接到中继服务器...');
    
    // 更新状态：正在降级
    stateManager.updateState({
      error: null,
      isConnecting: true,
      canRetry: false,
    });

    const baseWsUrl = getWsUrl();
    if (!baseWsUrl) {
      console.error('[ConnectionCore] 无法获取 WS URL，中继连接失败');
      isRelayFallbackInProgress.current = false;
      stateManager.updateState({
        error: '中继连接失败：无法获取服务器地址',
        isConnecting: false,
        canRetry: true,
      });
      return;
    }

    const relayToken = relayTokenRef.current;
    const protocolVersion = protocolVersionRef.current;
    if (!relayToken || protocolVersion !== WEBRTC_PROTOCOL_VERSION) {
      console.error('[ConnectionCore] 缺少有效的中继会话凭据');
      isRelayFallbackInProgress.current = false;
      setConnectionPhase('waiting-peer');
      stateManager.updateState({
        error: '中继连接凭据无效，请刷新页面后重试',
        isConnecting: false,
        canRetry: true,
      });
      return;
    }

    const relayQuery = new URLSearchParams({
      code: room.code,
      role: room.role,
      protocol: String(protocolVersion),
      token: relayToken,
    });
    const relayUrl = `${baseWsUrl}/api/ws/relay?${relayQuery.toString()}`;
    console.log('[ConnectionCore] 🌐 使用当前会话凭据连接中继服务器');

    try {
      const relayWs = new WebSocket(relayUrl);
      relayWsRef.current = relayWs;
      authenticatedRelayWsRef.current = null;

      relayWs.binaryType = 'arraybuffer';

      relayWs.onopen = () => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.log('[ConnectionCore] ✅ 中继 WebSocket 连接已建立');
      };

      if (relayConnectTimeoutRef.current) {
        clearTimeout(relayConnectTimeoutRef.current);
      }
      relayConnectTimeoutRef.current = setTimeout(() => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        if (!isUserDisconnecting.current) {
          console.error('[ConnectionCore] ⏰ 中继连接超时');
          shutdownRelaySocket(relayWs, 'failure');
          stateManager.updateState({
            error: 'WS 中继连接超时，请重试',
            isConnecting: false,
            canRetry: true,
          });
        }
      }, RELAY_CONNECT_TIMEOUT_MS);

      // 统一的消息处理器：控制消息在这里处理，数据消息转发给 dataChannelManager
      relayWs.onmessage = (event: MessageEvent) => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        // 文本消息：先检查是否是中继控制消息
        if (typeof event.data === 'string') {
          try {
            const msg = parseBoundedControlMessage<Record<string, unknown>>(event.data);
            if (
              isReservedServerControlType(msg.type, 'relay')
              && !isTrustedServerControlMessage(msg, 'relay')
            ) {
              console.warn('[ConnectionCore] 忽略缺少服务端来源标记的中继控制消息');
              return;
            }
            
            // 中继服务的控制消息
            if (msg.type === 'relay-ready') {
              authenticatedRelayWsRef.current = relayWs;
              publishAuthorizedConnectionRoute(relayRouteAttempt, {
                type: 'network-hint',
                source: 'relay',
                admitted: isRelayCandidateReady(relayWs),
                value: msg.network_hint,
                relayReady: isRelayCandidateReady(relayWs),
              });
              console.log('[ConnectionCore] 📡 中继已就绪, 对方在线:', msg.peer_connected);
              if (msg.peer_connected) {
                if (relayConnectTimeoutRef.current) {
                  clearTimeout(relayConnectTimeoutRef.current);
                  relayConnectTimeoutRef.current = null;
                }
                console.log('[ConnectionCore] 🎉 双方已通过中继连接，切换传输通道');
                routeObserver.stop();
                if (!dataChannelManager.switchToRelay(
                  relayWs,
                  typeof msg.max_message_bytes === 'number' ? msg.max_message_bytes : undefined,
                )) {
                  console.error('[ConnectionCore] 中继通道接管失败，终止当前中继尝试');
                  shutdownRelaySocket(relayWs, 'failure');
                  isRelayFallbackInProgress.current = false;
                  relayRequestSent.current = false;
                  setConnectionPhase('waiting-peer');
                  stateManager.updateState({
                    isConnected: false,
                    isConnecting: false,
                    isPeerConnected: false,
                    error: '中继通道未就绪，请重试连接',
                    canRetry: true,
                  });
                  return;
                }
                isRelayFallbackInProgress.current = false;
                setConnectionPhase('relay-ready');
                publishAuthorizedConnectionRoute(relayRouteAttempt, {
                  type: 'relay-authority',
                  admitted: isRelayCandidateReady(relayWs),
                  value: msg.network_hint,
                  transportEpoch: dataChannelManager.transportEpoch,
                  observedAt: Date.now(),
                });
                stateManager.updateState({
                  isConnected: true,
                  isConnecting: false,
                  isPeerConnected: true,
                  error: null,
                  canRetry: false,
                  transportMode: 'relay',
                });
                if (!wsFallbackSuccessReported.current) {
                  wsFallbackSuccessReported.current = true;
                  reportConnectionAudit('ws_fallback_success', 'relay');
                }
              }
              // peer_connected === false: 等待对方也连接到中继
              return;
            }
            
            if (msg.type === 'relay-peer-joined') {
              if (!isRelayCandidateReady(relayWs)) return;
              publishAuthorizedConnectionRoute(relayRouteAttempt, {
                type: 'network-hint',
                source: 'relay',
                admitted: true,
                value: msg.network_hint,
                relayReady: true,
              });
              if (relayConnectTimeoutRef.current) {
                clearTimeout(relayConnectTimeoutRef.current);
                relayConnectTimeoutRef.current = null;
              }
              console.log('[ConnectionCore] 🎉 对方已加入中继房间，切换传输通道');
              routeObserver.stop();
              if (!dataChannelManager.switchToRelay(
                relayWs,
                typeof msg.max_message_bytes === 'number' ? msg.max_message_bytes : undefined,
              )) {
                console.error('[ConnectionCore] 中继通道接管失败，终止当前中继尝试');
                shutdownRelaySocket(relayWs, 'failure');
                isRelayFallbackInProgress.current = false;
                relayRequestSent.current = false;
                setConnectionPhase('waiting-peer');
                stateManager.updateState({
                  isConnected: false,
                  isConnecting: false,
                  isPeerConnected: false,
                  error: '中继通道未就绪，请重试连接',
                  canRetry: true,
                });
                return;
              }
              isRelayFallbackInProgress.current = false;
              setConnectionPhase('relay-ready');
              publishAuthorizedConnectionRoute(relayRouteAttempt, {
                type: 'relay-authority',
                admitted: isRelayCandidateReady(relayWs),
                value: msg.network_hint,
                transportEpoch: dataChannelManager.transportEpoch,
                observedAt: Date.now(),
              });
              stateManager.updateState({
                isConnected: true,
                isConnecting: false,
                isPeerConnected: true,
                error: null,
                canRetry: false,
                transportMode: 'relay',
              });
              if (!wsFallbackSuccessReported.current) {
                wsFallbackSuccessReported.current = true;
                reportConnectionAudit('ws_fallback_success', 'relay');
              }
              return;
            }

            if (msg.type === 'relay-peer-left') {
              console.log('[ConnectionCore] 🔌 对方离开中继房间');
              resetConnectionRoute('disconnect');
              stateManager.updateState({
                isPeerConnected: false,
                isConnected: false,
                error: '对方已离开房间',
                canRetry: true,
              });
              return;
            }

            if (msg.type === 'error') {
              console.error('[ConnectionCore] 中继服务错误:', msg.error);
              shutdownRelaySocket(relayWs, 'failure');
              isRelayFallbackInProgress.current = false;
              relayRequestSent.current = false;
              setConnectionPhase('waiting-peer');
              stateManager.updateState({
                error: `中继连接失败: ${msg.error}`,
                isConnecting: false,
                canRetry: true,
              });
              return;
            }
          } catch {
            // 不是合法 JSON 或不是控制消息，当作数据消息处理
          }
        }

        // 非控制消息 → 交给 dataChannelManager 分发给业务层
        dataChannelManager.handleRelayMessage(event, relayWs);
      };

      relayWs.onerror = (error) => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.error('[ConnectionCore] ❌ 中继 WebSocket 错误:', error);
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false; // 重置以允许重试
        shutdownRelaySocket(relayWs, 'failure');
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          error: 'WS 中继连接失败，请重试',
          isConnecting: false,
          canRetry: true,
        });
      };

      relayWs.onclose = (event) => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.log('[ConnectionCore] 🔌 中继 WebSocket 关闭:', event.code, event.reason);
        const relayShutdown = shutdownRelaySocket(relayWs, 'failure');
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false; // 重置以允许后续重试

        // 如果不是用户主动断开，且当前是中继模式
        if (!isUserDisconnecting.current && relayShutdown.wasPublished) {
          setConnectionPhase('waiting-peer');
          stateManager.updateState({
            isConnected: false,
            isPeerConnected: false,
            error: '中继连接断开',
            canRetry: true,
          });
        }
      };

    } catch (error) {
      console.error('[ConnectionCore] 创建中继连接失败:', error);
      isRelayFallbackInProgress.current = false;
      relayRequestSent.current = false; // 重置以允许重试
      setConnectionPhase('waiting-peer');
      stateManager.updateState({
        error: '无法建立中继连接，请重试',
        isConnecting: false,
        canRetry: true,
      });
    }
  }, [
    clearPendingRelayFallback,
    dataChannelManager,
    isRelayCandidateReady,
    publishAuthorizedConnectionRoute,
    reportConnectionAudit,
    resetConnectionRoute,
    routeObserver,
    setConnectionPhase,
    shutdownRelaySocket,
    signalingAttempts,
    stateManager,
  ]);

  // ===== 发起中继降级（通知对方 + 自己连接） =====
  const initiateRelayFallback = useCallback(() => {
    if (relayRequestSent.current || isRelayFallbackInProgress.current || p2pFailureHandled.current) {
      console.log('[ConnectionCore] ⏭️ 中继降级已发起/进行中/已处理，跳过');
      return;
    }
    
    const room = currentRoom.current;
    if (!room) {
      console.warn('[ConnectionCore] 没有房间信息，无法降级');
      return;
    }

    if (isUserDisconnecting.current) {
      console.log('[ConnectionCore] 用户正在主动断开，跳过降级');
      return;
    }

    const fallbackScope = signalingAttempts.capturePeerScope();
    if (
      !fallbackScope
      || wsRef.current !== fallbackScope.socket
      || pcRef.current !== fallbackScope.peer
    ) {
      console.log('[ConnectionCore] ⏭️ 没有当前 P2P 生命周期，跳过降级');
      return;
    }

    const isCurrentFallbackScope = () => (
      signalingAttempts.isPeerScopeCurrent(fallbackScope)
      && wsRef.current === fallbackScope.socket
      && pcRef.current === fallbackScope.peer
    );

    // 如果设置了拦截器，先询问外层是否允许降级
    const interceptor = relayFallbackInterceptorRef.current;
    if (interceptor) {
      clearPendingRelayFallback();
      console.log('[ConnectionCore] 🔄 P2P 失败，调用降级拦截器...');
      // 先标记避免重复触发
      relayRequestSent.current = true;
      stateManager.updateState({
        isConnecting: false,
        error: null,
        canRetry: false,
      });
      // 立即通知对方也显示弹窗（不等拦截器结果）
      const fallbackRoom = currentRoom.current;
      if (
        isCurrentFallbackScope()
        && fallbackScope.socket.readyState === WebSocket.OPEN
      ) {
        fallbackScope.socket.send(JSON.stringify({ type: 'p2p-fallback-notify' }));
        console.log('[ConnectionCore] 📤 已通知对方显示降级弹窗');
      }
      interceptor().then((allowed) => {
        if (
          !isCurrentFallbackScope()
          || currentRoom.current !== fallbackRoom
          || isUserDisconnecting.current
        ) {
          return;
        }
        if (allowed) {
          console.log('[ConnectionCore] ✅ 拦截器允许降级，继续 WS 中继');
          relayRequestSent.current = false; // 重置以便 doRelayFallback 重新标记
          doRelayFallbackRef.current();
        } else {
          console.log('[ConnectionCore] ❌ 拦截器阻止降级');
          relayRequestSent.current = false;
          p2pFailureHandled.current = true;
          // 再次通知对方（兼容旧逻辑）
          if (fallbackScope.socket.readyState === WebSocket.OPEN) {
            fallbackScope.socket.send(JSON.stringify({ type: 'p2p-failed', payload: { reason: 'relay_denied' } }));
            console.log('[ConnectionCore] 📤 已通知对方 P2P 失败（中继不可用）');
          }
        }
      }).catch(() => {
        if (
          isCurrentFallbackScope()
          && currentRoom.current === fallbackRoom
        ) {
          relayRequestSent.current = false;
        }
      });
      return;
    }

    // 没有拦截器，直接降级
    clearPendingRelayFallback();
    doRelayFallbackRef.current();
  }, [clearPendingRelayFallback, signalingAttempts, stateManager]);

  // 实际执行降级逻辑（通知对方 + 自己连接）
  const doRelayFallback = useCallback(() => {
    if (relayRequestSent.current || isRelayFallbackInProgress.current) {
      return;
    }

    clearPendingRelayFallback();
    console.log('[ConnectionCore] 🔄 P2P 连接失败，通过信令通知对方切换中继...');
    relayRequestSent.current = true;
    if (!p2pFailedReported.current) {
      p2pFailedReported.current = true;
      reportConnectionAudit('p2p_failed', 'webrtc');
    }

    // 通过信令 WS 通知对方也连接到中继
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({
        type: 'relay-request',
        payload: { reason: 'P2P连接失败' }
      }));
      console.log('[ConnectionCore] 📤 已通过信令通知对方切换中继');
    }

    // 自己也连接到中继
    connectToRelay();
  }, [clearPendingRelayFallback, connectToRelay, reportConnectionAudit]);

  // 保持 ref 同步，避免闭包过时
  doRelayFallbackRef.current = doRelayFallback;
  initiateRelayFallbackRef.current = initiateRelayFallback;

  // 创建 PeerConnection 和相关设置
  const createPeerConnection = useCallback((
    attempt: ActiveSignalingAttempt,
    ws: WebSocket,
    role: 'sender' | 'receiver',
    isReconnect: boolean = false,
  ): Promise<RTCPeerConnection> => peerConnectionCreations.run(attempt, async () => {
    if (!signalingAttempts.isCurrent(attempt, ws)) {
      throw new Error('Cannot create a peer connection for a stale signaling attempt');
    }
    const sessionServers = await sessionIceConfigs.wait(attempt);
    if (!signalingAttempts.isCurrent(attempt, ws) || !sessionIceConfigs.isCurrent(attempt)) {
      throw new StaleSessionIceConfigError();
    }
    clearPendingRelayFallback();
    console.log('[ConnectionCore] 🔧 创建PeerConnection...', { role, isReconnect });
    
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
      iceCandidatePoolSize: 10,
    });
    pcRef.current = pc;
    if (!signalingAttempts.bindPeer(attempt, pc)) {
      pcRef.current = null;
      pc.close();
      throw new Error('Signaling attempt changed while creating peer connection');
    }
    setConnectionPhase('negotiating');

    // 设置轨道接收处理（对于接收方）
    pc.ontrack = (event) => {
      console.log('[ConnectionCore] 🎥 PeerConnection收到轨道:', event.track.kind, event.track.id, '状态:', event.track.readyState);
      console.log('[ConnectionCore] 关联的流数量:', event.streams.length);
      
      // 这里不处理轨道，让业务逻辑的onTrack处理器处理
      // 业务逻辑会在useEffect中设置自己的处理器
      // 这样可以确保重新连接时轨道能够被正确处理
    };

    // PeerConnection 事件处理
    pc.onicecandidate = (event) => {
      if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
      if (event.candidate && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'ice-candidate',
          payload: event.candidate
        }));
        console.log('[ConnectionCore] 📤 发送 ICE 候选:', event.candidate.candidate.substring(0, 50) + '...');
      } else if (!event.candidate) {
        console.log('[ConnectionCore] 🏁 ICE 收集完成');
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
      console.log('[ConnectionCore] 🧊 ICE连接状态变化:', pc.iceConnectionState);

      // relay 已接管时，忽略后续 P2P ICE 失败/断开事件，避免污染中继状态
      if (isRelayActive() && (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected')) {
        console.log('[ConnectionCore] ⏭️ relay 已接管，忽略 P2P ICE 状态:', pc.iceConnectionState);
        return;
      }

      switch (pc.iceConnectionState) {
        case 'checking':
          console.log('[ConnectionCore] 🔍 正在检查ICE连接...');
          setConnectionPhase('ice-checking');
          break;
        case 'connected':
        case 'completed':
          console.log('[ConnectionCore] ✅ ICE连接成功');
          clearPendingRelayFallback();
          setConnectionPhase('ice-checking');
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
          console.error('[ConnectionCore] ❌ ICE连接失败，进入宽限后再评估降级');
          requestRelayFallback('ice-failed', FAILED_FALLBACK_GRACE_MS);
          break;
        case 'disconnected':
          console.log('[ConnectionCore] 🔌 ICE连接断开，设置 8 秒超时保护');
          // ICE disconnected 可能是暂时的（网络抖动），也可能永不恢复
          // 设置超时保护：8 秒后如果仍非 connected/completed 则降级
          if (iceDisconnectedTimeout.current) {
            clearTimeout(iceDisconnectedTimeout.current);
          }
          iceDisconnectedTimeout.current = setTimeout(() => {
            if (!signalingAttempts.isCurrent(attempt, ws, pc) || pcRef.current !== pc) return;
            const iceState = pc.iceConnectionState;
            if (iceState && iceState !== 'connected' && iceState !== 'completed') {
              console.log('[ConnectionCore] ⏰ ICE disconnected 超时（8秒），启动中继降级');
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

      // relay 已接管时，忽略旧 P2P 连接状态（除 connected 仅做日志），防止 isPeerConnected 被回写为 false
      if (isRelayActive()) {
        routeObserver.stop();
        if (pc.connectionState !== 'connected' && !isRelayRouteAuthoritative()) {
          resetConnectionRoute('disconnect');
        }
        if (pc.connectionState === 'connected') {
          console.log('[ConnectionCore] ⓘ️ relay 模式下检测到 P2P connected，保持 relay 模式不切换');
        } else {
          console.log('[ConnectionCore] ⏭️ relay 已接管，忽略 P2P 连接状态:', pc.connectionState);
        }
        return;
      }

      switch (pc.connectionState) {
        case 'connecting':
          routeObserver.stop();
          console.log('[ConnectionCore] 🔄 WebRTC正在连接中...');
          setConnectionPhase('ice-checking');
          stateManager.updateState({ isPeerConnected: false });
          
          // 设置 P2P 连接超时：10 秒后如果还没连上就降级
          if (p2pFailureTimeout.current) {
            clearTimeout(p2pFailureTimeout.current);
          }
          p2pFailureTimeout.current = setTimeout(() => {
            if (
              signalingAttempts.isCurrent(attempt, ws, pc)
              && pcRef.current === pc
              && pc.connectionState !== 'connected'
            ) {
              console.log('[ConnectionCore] ⏰ P2P 连接超时（10秒），启动中继降级');
              requestRelayFallback('p2p-connecting-timeout');
            }
          }, P2P_CONNECTING_TIMEOUT_MS);
          break;
        case 'connected':
          console.log('[ConnectionCore] 🎉 WebRTC P2P连接已完全建立，可以进行媒体传输');
          clearPendingRelayFallback();
          setConnectionPhase('p2p-ready');
          // 清除所有降级定时器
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
          // P2P 已建立，清除降级回调（降级仅在建连阶段生效）
          dataChannelManager.setFallbackCallback(null);
          // 确保所有连接状态都正确更新
          stateManager.updateState({
            isWebSocketConnected: true,
            isConnected: true,
            isPeerConnected: true,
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
            console.log('[ConnectionCore] 启动中继降级');
            stateManager.updateState({ isPeerConnected: false });
            requestRelayFallback('connection-failed', FAILED_FALLBACK_GRACE_MS);
          }
          break;
        case 'disconnected':
          routeObserver.stop();
          resetConnectionRoute('disconnect');
          console.log('[ConnectionCore] 🔌 WebRTC连接已断开');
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

    // 注册降级回调，DataChannel 错误/关闭时自动触发中继降级
    dataChannelManager.setFallbackCallback((reason) => {
      console.log('[ConnectionCore] 📡 收到 DataChannel 降级回调，进入宽限期:', reason);
      requestRelayFallback(reason, FAILED_FALLBACK_GRACE_MS);
    });

    console.log('[ConnectionCore] ✅ PeerConnection创建完成，角色:', role, '是否重新连接:', isReconnect);
    return pc;
  }), [
    dataChannelManager,
    stateManager,
    isRelayActive,
    isRelayRouteAuthoritative,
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
  const connect = useCallback(async (roomCode: string, role: 'sender' | 'receiver') => {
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
    cleanup();
    const attempt = signalingAttempts.begin();
    routePublicationAuthority.enable(attempt);
    resetConnectionRoute(isRoomReplacement ? 'room-replacement' : 'new-attempt');
    currentRoom.current = { code: roomCode, role };
    stateManager.setCurrentRoom({ code: roomCode, role });
    setConnectionPhase('signaling');
    stateManager.updateState({ isConnecting: true, error: null });
    
    // 重置主动断开标志
    isUserDisconnecting.current = false;

    if (!signalingAttempts.isCurrent(attempt) || isUserDisconnecting.current) {
      console.log('[ConnectionCore] ⏭️ 连接尝试已被更新的生命周期取消');
      return;
    }

    let connectingSocket: WebSocket | null = null;
    let openWaiter: SignalingOpenWaiter | null = null;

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
      const wsUrl = `${baseWsUrl}/api/ws/webrtc?${signalingQuery.toString()}`;
      console.log('[ConnectionCore] 🌐 连接WebSocket:', wsUrl);
      const ws = new WebSocket(wsUrl);
      connectingSocket = ws;
      if (!signalingAttempts.bindSocket(attempt, ws)) {
        ws.close();
        return;
      }
      wsRef.current = ws;
      openWaiter = new SignalingOpenWaiter(SIGNALING_CONNECT_TIMEOUT_MS);
      signalingOpenWaiterRef.current = openWaiter;

      const isCurrentAttempt = (peer?: RTCPeerConnection) => (
        signalingAttempts.isCurrent(attempt, ws, peer)
        && isCurrentSocketEvent(wsRef.current, ws)
        && (peer === undefined || pcRef.current === peer)
      );

      // 保存重新连接状态，供后续使用
      const reconnectState = { isReconnect, role };

      // WebSocket 事件处理
      ws.onopen = () => {
        if (!signalingAttempts.isCurrent(attempt, ws) || !isCurrentSocketEvent(wsRef.current, ws)) return;
        console.log('[ConnectionCore] ✅ WebSocket 连接已建立，房间准备就绪');
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          isWebSocketConnected: true,
          isConnecting: false,  // WebSocket连接成功即表示初始连接完成
          isConnected: true     // 可以开始后续操作
        });
        openWaiter?.open();
        if (signalingOpenWaiterRef.current === openWaiter) {
          signalingOpenWaiterRef.current = null;
        }
        
        // 如果是重新连接且是发送方，检查是否有接收方在等待
        if (reconnectState.isReconnect && reconnectState.role === 'sender') {
          console.log('[ConnectionCore] 🔄 发送方重新连接，检查是否有接收方在等待');
          // 这里不需要立即创建PeerConnection，等待接收方加入的通知
        }
      };

      ws.onmessage = async (event) => {
        if (!signalingAttempts.isCurrent(attempt, ws) || !isCurrentSocketEvent(wsRef.current, ws)) return;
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

          switch (message.type) {
            case 'session-ready': {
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
                relayTokenRef.current = null;
                sessionIceConfigs.clear(attempt);
                revokeRoutePublication(attempt);
                resetConnectionRoute('protocol-error');
                stateManager.updateState({
                  error: '会话凭据无效，请刷新页面后重试',
                  isConnecting: false,
                  canRetry: true,
                });
                ws.close();
                break;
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
              console.log('[ConnectionCore] ✅ 信令会话已协商协议版本:', payload.protocolVersion);
              break;
            }

            case 'network-hint':
              publishAuthorizedConnectionRoute(attempt, {
                type: 'network-hint',
                source: 'peer',
                admitted: isCurrentAttempt(),
                value: message.payload,
                relayReady: isRelayCandidateReady(),
              });
              break;

            case 'peer-joined':
              // 对方加入房间的通知
              console.log('[ConnectionCore] 👥 对方已加入房间，角色:', message.payload?.role);
              // 对方（重新）加入，重置断开标志，确保新连接生命周期正常
              isUserDisconnecting.current = false;
              clearPendingRelayFallback();
              setConnectionPhase('negotiating');

              if (role === 'sender' && message.payload?.role === 'receiver') {
                console.log('[ConnectionCore] 🚀 接收方已连接，发送方开始建立P2P连接');

                // 重置所有降级/中继标志（对方重连时必须从干净状态开始）
                isRelayFallbackInProgress.current = false;
                relayRequestSent.current = false;
                p2pFailureHandled.current = false;
                if (p2pFailureTimeout.current) { clearTimeout(p2pFailureTimeout.current); p2pFailureTimeout.current = null; }
                if (iceDisconnectedTimeout.current) { clearTimeout(iceDisconnectedTimeout.current); iceDisconnectedTimeout.current = null; }
                if (peerConnectedTimeout.current) { clearTimeout(peerConnectedTimeout.current); peerConnectedTimeout.current = null; }

                // 标记对方已加入，但 isPeerConnected 在 P2P/Relay 真正连通后才设为 true
                stateManager.updateState({
                  isWebSocketConnected: true,
                  isConnected: true,
                  error: null,               // 清除 '对方已退出共享' 等旧错误
                  transportMode: 'p2p',
                });
                
                // 对方加入后，创建PeerConnection（内部会自动清理旧 PC + DC）
                const pc = await createPeerConnection(attempt, ws, role, reconnectState.isReconnect);
                if (!isCurrentAttempt(pc)) return;
                
                // 设置轨道管理器的引用
                trackManager.setPeerConnection(pc);
                trackManager.setWebSocket(ws);
                
                // 发送方创建offer建立基础P2P连接
                try {
                  console.log('[ConnectionCore] 📡 创建基础P2P连接offer');
                  await trackManager.createOffer(pc, ws);
                  if (!isCurrentAttempt(pc)) return;
                } catch (error) {
                  if (!isCurrentAttempt(pc)) return;
                  console.error('[ConnectionCore] 创建基础P2P连接失败:', error);
                }
              } else if (role === 'receiver' && message.payload?.role === 'sender') {
                console.log('[ConnectionCore] 🚀 发送方已连接，接收方准备接收P2P连接');

                // 重置所有降级/中继标志
                isRelayFallbackInProgress.current = false;
                relayRequestSent.current = false;
                p2pFailureHandled.current = false;
                if (p2pFailureTimeout.current) { clearTimeout(p2pFailureTimeout.current); p2pFailureTimeout.current = null; }
                if (iceDisconnectedTimeout.current) { clearTimeout(iceDisconnectedTimeout.current); iceDisconnectedTimeout.current = null; }
                if (peerConnectedTimeout.current) { clearTimeout(peerConnectedTimeout.current); peerConnectedTimeout.current = null; }

                // 标记对方已加入，但 isPeerConnected 在 P2P/Relay 真正连通后才设为 true
                stateManager.updateState({
                  isWebSocketConnected: true,
                  isConnected: true,
                  error: null,               // 清除旧错误
                  transportMode: 'p2p',
                });
                
                // 对方加入后，立即创建PeerConnection（内部会自动清理旧 PC + DC）
                const pc = await createPeerConnection(attempt, ws, role, reconnectState.isReconnect);
                if (!isCurrentAttempt(pc)) return;
                
                // 设置轨道管理器的引用
                trackManager.setPeerConnection(pc);
                trackManager.setWebSocket(ws);
                
                // 等待一小段时间确保PeerConnection完全初始化
                setTimeout(() => {
                  if (!isCurrentAttempt(pc)) return;
                  console.log('[ConnectionCore] ✅ 接收方PeerConnection已准备就绪');
                }, 100);
              }

              // 全局保底超时：peer-joined 后 15 秒内如果 isPeerConnected 仍为 false，自动降级
              if (peerConnectedTimeout.current) {
                clearTimeout(peerConnectedTimeout.current);
              }
              const guardedPeer = pcRef.current;
              peerConnectedTimeout.current = setTimeout(() => {
                if (!isCurrentAttempt(guardedPeer ?? undefined)) return;
                const currentState = stateManager.getState();
                if (!currentState.isPeerConnected && !isUserDisconnecting.current) {
                  console.log('[ConnectionCore] ⏰ peer-joined 后 15 秒仍未建立对等连接，启动中继降级');
                  requestRelayFallback('peer-connected-timeout');
                }
              }, PEER_CONNECTED_GUARD_MS);
              break;

            case 'offer':
              console.log('[ConnectionCore] 📬 处理offer...');
              // 如果PeerConnection不存在，先创建它
              let pcOffer = pcRef.current;
              if (!pcOffer) {
                console.log('[ConnectionCore] 🔧 PeerConnection不存在，先创建它');
                pcOffer = await createPeerConnection(attempt, ws, role, reconnectState.isReconnect);
                if (!isCurrentAttempt(pcOffer)) return;
                
                // 设置轨道管理器的引用
                trackManager.setPeerConnection(pcOffer);
                trackManager.setWebSocket(ws);
                
                // 等待一小段时间确保PeerConnection完全初始化
                await new Promise(resolve => setTimeout(resolve, 100));
                if (!isCurrentAttempt(pcOffer)) return;
              }
              
              if (pcOffer && isCurrentAttempt(pcOffer) && pcOffer.signalingState === 'stable') {
                await pcOffer.setRemoteDescription(new RTCSessionDescription(message.payload));
                if (!isCurrentAttempt(pcOffer)) return;
                console.log('[ConnectionCore] ✅ 设置远程描述完成');
                await flushPendingRemoteCandidates(attempt, ws, pcOffer);
                if (!isCurrentAttempt(pcOffer)) return;
                
                const answer = await pcOffer.createAnswer();
                if (!isCurrentAttempt(pcOffer)) return;
                await pcOffer.setLocalDescription(answer);
                if (!isCurrentAttempt(pcOffer)) return;
                console.log('[ConnectionCore] ✅ 创建并设置answer完成');
                
                if (ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: 'answer', payload: answer }));
                console.log('[ConnectionCore] 📤 发送 answer');
              } else if (isCurrentAttempt()) {
                console.warn('[ConnectionCore] ⚠️ PeerConnection状态不是stable或不存在:', pcOffer?.signalingState);
              }
              break;

            case 'answer':
              console.log('[ConnectionCore] 📬 处理answer...');
              let pcAnswer = pcRef.current;
              try {
                // 如果PeerConnection不存在，先创建它
                if (!pcAnswer) {
                  console.log('[ConnectionCore] 🔧 PeerConnection不存在，先创建它');
                  pcAnswer = await createPeerConnection(attempt, ws, role, reconnectState.isReconnect);
                  if (!isCurrentAttempt(pcAnswer)) return;
                  
                  // 设置轨道管理器的引用
                  trackManager.setPeerConnection(pcAnswer);
                  trackManager.setWebSocket(ws);
                  
                  // 等待一小段时间确保PeerConnection完全初始化
                  await new Promise(resolve => setTimeout(resolve, 100));
                  if (!isCurrentAttempt(pcAnswer)) return;
                }
                
                if (pcAnswer && isCurrentAttempt(pcAnswer)) {
                  const signalingState = pcAnswer.signalingState;
                  // 如果状态是stable，可能是因为之前的offer已经完成，需要重新创建offer
                  if (signalingState === 'stable') {
                    console.log('[ConnectionCore] 🔄 PeerConnection状态为stable，重新创建offer');
                    try {
                      await trackManager.createOffer(pcAnswer, ws);
                      if (!isCurrentAttempt(pcAnswer)) return;
                      // 等待一段时间让ICE候选收集完成
                      await new Promise(resolve => setTimeout(resolve, 500));
                      if (!isCurrentAttempt(pcAnswer)) return;
                      
                      // 现在状态应该是have-local-offer，可以处理answer
                      if (pcAnswer.signalingState === 'have-local-offer') {
                        await pcAnswer.setRemoteDescription(new RTCSessionDescription(message.payload));
                        if (!isCurrentAttempt(pcAnswer)) return;
                        await flushPendingRemoteCandidates(attempt, ws, pcAnswer);
                        if (!isCurrentAttempt(pcAnswer)) return;
                        console.log('[ConnectionCore] ✅ answer 处理完成');
                      } else {
                        console.warn('[ConnectionCore] ⚠️ 重新创建offer后状态仍然不是have-local-offer:', pcAnswer.signalingState);
                      }
                    } catch (error) {
                      if (!isCurrentAttempt(pcAnswer)) return;
                      console.error('[ConnectionCore] ❌ 重新创建offer失败:', error);
                    }
                  } else if (signalingState === 'have-local-offer') {
                    await pcAnswer.setRemoteDescription(new RTCSessionDescription(message.payload));
                    if (!isCurrentAttempt(pcAnswer)) return;
                    await flushPendingRemoteCandidates(attempt, ws, pcAnswer);
                    if (!isCurrentAttempt(pcAnswer)) return;
                    console.log('[ConnectionCore] ✅ answer 处理完成');
                  } else {
                    console.warn('[ConnectionCore] ⚠️ PeerConnection状态异常:', signalingState);
                  }
                }
              } catch (error) {
                if (!isCurrentAttempt(pcAnswer ?? undefined)) return;
                console.error('[ConnectionCore] ❌ 处理answer失败:', error);
                if (error instanceof Error && error.message.includes('Failed to set local answer sdp')) {
                  console.warn('[ConnectionCore] ⚠️ Answer处理失败，可能是连接状态变化导致的');
                  // 清理连接状态，让客户端重新连接
                  stateManager.updateState({ error: 'WebRTC连接状态异常，请重新连接', isPeerConnected: false });
                }
              }
              break;

            case 'ice-candidate':
              let pcIce = pcRef.current;
              if (!pcIce) {
                console.log('[ConnectionCore] 🔧 PeerConnection不存在，先创建它');
                pcIce = await createPeerConnection(attempt, ws, role, reconnectState.isReconnect);
                if (!isCurrentAttempt(pcIce)) return;
                
                // 等待一小段时间确保PeerConnection完全初始化
                await new Promise(resolve => setTimeout(resolve, 100));
                if (!isCurrentAttempt(pcIce)) return;
              }
              
              if (pcIce && message.payload && isCurrentAttempt(pcIce)) {
                try {
                  if (pcIce.remoteDescription) {
                    await pcIce.addIceCandidate(new RTCIceCandidate(message.payload));
                    if (!isCurrentAttempt(pcIce)) return;
                    console.log('[ConnectionCore] ✅ 添加 ICE 候选成功');
                  } else {
                    queueRemoteIceCandidate(attempt, ws, pcIce, message.payload);
                  }
                } catch (err) {
                  if (!isCurrentAttempt(pcIce)) return;
                  console.warn('[ConnectionCore] ⚠️ 添加 ICE 候选失败:', err);
                }
              } else if (isCurrentAttempt()) {
                console.warn('[ConnectionCore] ⚠️ ICE候选无效或PeerConnection不存在');
              }
              break;

            case 'error':
              console.error('[ConnectionCore] ❌ 信令服务器错误:', message.error);
              signalingLifecycleRef.current = transitionSignalingLifecycle(
                signalingLifecycleRef.current,
                { type: 'server-error', code: message.code, message: message.error },
              );
              if (signalingLifecycleRef.current.protocolMismatch) {
                relayTokenRef.current = null;
                sessionIceConfigs.clear(attempt);
                revokeRoutePublication(attempt);
                resetConnectionRoute('protocol-error');
              }
              stateManager.updateState({
                error: signalingLifecycleRef.current.error,
                isConnecting: false,
                canRetry: true,
              });
              break;

            case 'protocol-version-mismatch':
              relayTokenRef.current = null;
              sessionIceConfigs.clear(attempt);
              revokeRoutePublication(attempt);
              resetConnectionRoute('protocol-error');
              signalingLifecycleRef.current = transitionSignalingLifecycle(
                signalingLifecycleRef.current,
                { type: 'server-error', code: 'protocol-version-mismatch', message: message.error },
              );
              stateManager.updateState({
                error: signalingLifecycleRef.current.error,
                isConnecting: false,
                canRetry: true,
              });
              break;

            case 'relay-request':
              // 对方的 P2P 失败，请求双方都切换到中继模式
              console.log('[ConnectionCore] 📨 收到对方的中继降级请求');
              clearPendingRelayFallback();
              connectToRelay();
              break;

            case 'p2p-fallback-notify':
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
              console.log('[ConnectionCore] 🔌 对方主动断开连接');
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
                isPeerConnected: false,
                isConnected: true,           // WS 仍然连接，保持 true 以便接收 peer-joined
                isWebSocketConnected: true,
                error: '对方已退出共享',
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
          if (!isCurrentAttempt()) return;
          console.error('[ConnectionCore] ❌ 处理信令消息失败:', error);
          stateManager.updateState({ error: '信令处理失败: ' + error, isConnecting: false, canRetry: true });
        }
      };

      ws.onerror = (error) => {
        if (!isCurrentAttempt()) return;
        console.error('[ConnectionCore] ❌ WebSocket 错误:', error);
        setConnectionPhase('idle');
        signalingLifecycleRef.current = transitionSignalingLifecycle(
          signalingLifecycleRef.current,
          { type: 'socket-error' },
        );
        stateManager.updateState({
          error: signalingLifecycleRef.current.error,
          isConnecting: false,
          canRetry: true,
        });
        openWaiter?.fail(new Error(signalingLifecycleRef.current.error || '信令连接失败'));
      };

      ws.onclose = (event) => {
        if (!isCurrentAttempt()) return;
        openWaiter?.fail(new Error(event.reason || '信令连接在建立前关闭'));
        sessionIceConfigs.clear(attempt);
        revokeRoutePublication(attempt);
        signalingAttempts.invalidate(attempt);
        wsRef.current = null;
        trackManager.setWebSocket(null);
        resetConnectionRoute('teardown');
        console.log('[ConnectionCore] 🔌 WebSocket 连接已关闭, 代码:', event.code, '原因:', event.reason);
        setConnectionPhase('idle');
        stateManager.updateState({ isWebSocketConnected: false });

        signalingLifecycleRef.current = transitionSignalingLifecycle(
          signalingLifecycleRef.current,
          { type: 'socket-close', code: event.code, reason: event.reason },
        );
        if (signalingLifecycleRef.current.protocolMismatch) {
          console.log('[ConnectionCore] 协议版本不一致后信令连接关闭，保留刷新提示');
          return;
        }
        
        // 检查是否是主动断开（自己或对方断开触发）
        if (isUserDisconnecting.current) {
          console.log('[ConnectionCore] ✅ 主动断开流程，正常关闭');
          isUserDisconnecting.current = false;
          return;
        }
        
        // 只有在非正常关闭且不是主动断开时才显示错误
        if (event.code !== 1000 && event.code !== 1001) {
          stateManager.updateState({
            error: signalingLifecycleRef.current.error,
            isConnecting: false,
            canRetry: true,
          });
        }
      };

      await openWaiter.promise;

    } catch (error) {
      if (signalingOpenWaiterRef.current === openWaiter) {
        signalingOpenWaiterRef.current = null;
      }
      if (error instanceof SignalingAttemptCancelledError) return;
      if (!signalingAttempts.isCurrent(attempt)) throw error;
      sessionIceConfigs.clear(attempt);
      console.error('[ConnectionCore] 连接失败:', error);
      stateManager.updateState({
        error: error instanceof Error ? error.message : '连接失败',
        isConnecting: false,
        canRetry: true
      });
      if (connectingSocket && connectingSocket.readyState < WebSocket.CLOSING) {
        connectingSocket.close();
      }
      throw error;
    }
  }, [
    dataChannelManager,
    stateManager,
    cleanup,
    createPeerConnection,
    clearPendingRelayFallback,
    connectToRelay,
    flushPendingRemoteCandidates,
    isRelayCandidateReady,
    publishAuthorizedConnectionRoute,
    queueRemoteIceCandidate,
    requestRelayFallback,
    resetConnectionRoute,
    revokeRoutePublication,
    routeObserver,
    routePublicationAuthority,
    sessionIceConfigs,
    setConnectionPhase,
    shutdownRelaySocket,
    signalingAttempts,
    trackManager,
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
  }, [cleanup, resetConnectionRoute, stateManager]);

  // 重试连接
  const retry = useCallback(async () => {
    const room = currentRoom.current;
    if (!room) {
      console.warn('[ConnectionCore] 没有当前房间信息，无法重试');
      stateManager.updateState({ error: '无法重试连接：缺少房间信息', canRetry: false });
      return;
    }
    
    console.log('[ConnectionCore] 🔄 重试连接到房间:', room.code, room.role);
    
    // 清理当前连接
    cleanup();
    
    // 重新连接
    await connect(room.code, room.role);
  }, [cleanup, connect, stateManager]);

  // 获取 PeerConnection 实例
  const getPeerConnection = useCallback(() => {
    return pcRef.current;
  }, []);

  // 获取 WebSocket 实例
  const getWebSocket = useCallback(() => {
    return wsRef.current;
  }, []);

  // 获取当前房间信息
  const getCurrentRoom = useCallback(() => {
    return currentRoom.current;
  }, []);

  // 设置中继降级拦截器
  const setRelayFallbackInterceptor = useCallback((interceptor: RelayFallbackInterceptor | null) => {
    relayFallbackInterceptorRef.current = interceptor;
  }, []);

  // 设置 P2P 失败通知回调
  const setP2PFailedNotify = useCallback((callback: ((reason: 'fallback-notify' | 'p2p-failed') => void) | null) => {
    p2pFailedNotifyRef.current = callback;
  }, []);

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
    retry,
    setP2PFailedNotify,
    setRelayFallbackInterceptor,
  ]);
}
