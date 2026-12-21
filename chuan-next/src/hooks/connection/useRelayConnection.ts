import { useCallback } from 'react';
import { getWsUrl } from '@/lib/config';
import { parseBoundedControlMessage } from '@/lib/transfer/controlMessage';
import type { WebRTCStateManager } from '../ui/webRTCStore';
import type { WebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import type { ConnectionCoreRuntime } from './connectionCoreRuntime';
import type { ConnectionPhase, RelayShutdownResult } from './connectionCoreTypes';
import type { RelayShutdownCause } from '@/lib/transfer/transportEpoch';
import { RELAY_CONNECT_TIMEOUT_MS, RELAY_PEER_WAIT_MS } from './connectionPolicy';
import { WEBRTC_PROTOCOL_VERSION } from './types';
import { isCurrentSocketEvent } from './socketEventAdmission';
import { isReservedServerControlType, isTrustedServerControlMessage } from './serverControl';
import type { useConnectionRouteLifecycle } from './useConnectionRouteLifecycle';

interface RelayConnectionOptions {
  runtime: ConnectionCoreRuntime;
  stateManager: WebRTCStateManager;
  dataChannelManager: WebRTCDataChannelManager;
  route: Pick<ReturnType<typeof useConnectionRouteLifecycle>,
    'isRelayCandidateReady' | 'publishAuthorizedConnectionRoute' | 'resetConnectionRoute'>;
  clearPendingRelayFallback(): void;
  setConnectionPhase(phase: ConnectionPhase): void;
  shutdownRelaySocket(expectedRelay?: WebSocket, cause?: RelayShutdownCause): RelayShutdownResult;
  reportConnectionAudit(action: string, featureType: string): void;
}

/** Initial connection fallback only. Established P2P is never replaced here. */
export function useRelayConnection({
  runtime, stateManager, dataChannelManager, route, clearPendingRelayFallback,
  setConnectionPhase, shutdownRelaySocket, reportConnectionAudit,
}: RelayConnectionOptions) {
  const {
    authenticatedRelayWsRef, currentRoom, isRelayFallbackInProgress, isUserDisconnecting,
    protocolVersionRef, relayConnectTimeoutRef, relayMaxMessageBytesRef,
    relayNetworkHintRef, relayPeerReadyRef, relayRouteAttemptRef,
    relayTokenRef, relayWsRef, routeObserver, signalingAttempts, wsFallbackSuccessReported, wsRef,
  } = runtime;
  const { isRelayCandidateReady, publishAuthorizedConnectionRoute, resetConnectionRoute } = route;

  const activateRelayCandidate = useCallback((): boolean => {
    const ws = relayWsRef.current;
    const attempt = relayRouteAttemptRef.current;
    if (!ws || !attempt || !relayPeerReadyRef.current || !isRelayCandidateReady(ws)) return false;

    // Recheck at admission: P2P may have opened during relay authentication.
    if (stateManager.getState().transportMode !== 'relay' && !dataChannelManager.canFallbackToRelay()) {
      shutdownRelaySocket(ws, 'preserve');
      isRelayFallbackInProgress.current = false;
      return false;
    }
    if (!dataChannelManager.switchToRelay(ws,
      typeof relayMaxMessageBytesRef.current === 'number' ? relayMaxMessageBytesRef.current : undefined,
    )) return false;

    if (relayConnectTimeoutRef.current) clearTimeout(relayConnectTimeoutRef.current);
    relayConnectTimeoutRef.current = null;
    routeObserver.stop();
    isRelayFallbackInProgress.current = false;
    setConnectionPhase('relay-ready');
    stateManager.updateState({
      isConnected: true, isConnecting: false, isPeerConnected: true,
      error: null, canRetry: false, transportMode: 'relay',
    });
    publishAuthorizedConnectionRoute(attempt, {
      type: 'relay-authority', admitted: true, value: relayNetworkHintRef.current,
      transportEpoch: dataChannelManager.transportEpoch, observedAt: Date.now(),
    });
    if (!wsFallbackSuccessReported.current) {
      wsFallbackSuccessReported.current = true;
      reportConnectionAudit('ws_fallback_success', 'relay');
    }
    return true;
  }, [dataChannelManager, isRelayCandidateReady, isRelayFallbackInProgress,
    publishAuthorizedConnectionRoute, relayConnectTimeoutRef, relayMaxMessageBytesRef,
    relayNetworkHintRef, relayPeerReadyRef, relayRouteAttemptRef,
    relayWsRef, reportConnectionAudit, routeObserver, setConnectionPhase,
    shutdownRelaySocket, stateManager, wsFallbackSuccessReported]);

  const connectToRelay = useCallback(() => {
    if (isUserDisconnecting.current || !dataChannelManager.canFallbackToRelay()) return;
    const room = currentRoom.current;
    const attempt = signalingAttempts.capture();
    if (!room || !attempt) return;
    const existingRelay = relayWsRef.current;
    if (existingRelay && existingRelay.readyState < WebSocket.CLOSING) {
      activateRelayCandidate();
      return;
    }
    if (existingRelay) shutdownRelaySocket(existingRelay, 'failure');

    const baseUrl = getWsUrl();
    const token = relayTokenRef.current;
    if (!baseUrl || !token || protocolVersionRef.current !== WEBRTC_PROTOCOL_VERSION) {
      isRelayFallbackInProgress.current = false;
      stateManager.updateState({ error: '中继连接凭据无效，请重新连接', isConnecting: false, canRetry: true });
      return;
    }

    clearPendingRelayFallback();
    isRelayFallbackInProgress.current = true;
    relayRouteAttemptRef.current = attempt;
    relayPeerReadyRef.current = false;
    relayNetworkHintRef.current = null;
    relayMaxMessageBytesRef.current = null;
    setConnectionPhase('relay-connecting');
    stateManager.updateState({ error: null, isConnecting: true, canRetry: false });

    const fail = (ws: WebSocket, message: string, timedOut = false) => {
      if (!isCurrentSocketEvent(relayWsRef.current, ws)) return;
      const preserveP2P = stateManager.getState().transportMode === 'p2p'
        && !dataChannelManager.canFallbackToRelay();
      shutdownRelaySocket(ws, preserveP2P ? 'preserve' : 'failure');
      isRelayFallbackInProgress.current = false;
      if (preserveP2P || isUserDisconnecting.current) return;
      setConnectionPhase('waiting-peer');
      stateManager.updateState({
        error: message, isConnecting: false, isConnected: false, isPeerConnected: false, canRetry: true,
      });
      // 单端占位超时，通知仍在等确认的对方撤回本轮请求。信令和房间保留。
      if (timedOut && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'p2p-failed', payload: { reason: 'relay_timeout' } }));
      }
    };

    try {
      const query = new URLSearchParams({ code: room.code, role: room.role,
        protocol: String(protocolVersionRef.current), token });
      const ws = new WebSocket(`${baseUrl}/api/ws/relay?${query.toString()}`);
      relayWsRef.current = ws;
      authenticatedRelayWsRef.current = null;
      ws.binaryType = 'arraybuffer';
      const armTimeout = (ms: number, message: string) => {
        if (relayConnectTimeoutRef.current) clearTimeout(relayConnectTimeoutRef.current);
        const timer = setTimeout(() => {
          if (relayConnectTimeoutRef.current === timer) fail(ws, message, true);
        }, ms);
        relayConnectTimeoutRef.current = timer;
      };
      armTimeout(RELAY_CONNECT_TIMEOUT_MS, '中继连接超时，请重试');

      ws.onmessage = (event: MessageEvent) => {
        if (!isCurrentSocketEvent(relayWsRef.current, ws)) return;
        if (typeof event.data === 'string') {
          try {
            const message = parseBoundedControlMessage<Record<string, unknown>>(event.data);
            if (isReservedServerControlType(message.type, 'relay')
              && !isTrustedServerControlMessage(message, 'relay')) return;
            if (message.type === 'relay-ready' || message.type === 'relay-peer-joined') {
              if (message.type === 'relay-ready') {
                if (authenticatedRelayWsRef.current === ws) return;
                authenticatedRelayWsRef.current = ws;
                relayPeerReadyRef.current = message.peer_connected === true;
                // 鉴权完成后，另一端可能还在等待用户确认。
                if (!relayPeerReadyRef.current && dataChannelManager.canFallbackToRelay()) {
                  setConnectionPhase('relay-waiting-peer');
                  armTimeout(RELAY_PEER_WAIT_MS, '等待对方加入中转超时，请重试');
                }
              } else {
                if (!isRelayCandidateReady(ws)) return;
                relayPeerReadyRef.current = true;
              }
              relayNetworkHintRef.current = message.network_hint;
              relayMaxMessageBytesRef.current = message.max_message_bytes;
              publishAuthorizedConnectionRoute(attempt, {
                type: 'network-hint', source: 'relay', admitted: isRelayCandidateReady(ws),
                value: message.network_hint, relayReady: isRelayCandidateReady(ws),
              });
              activateRelayCandidate();
              return;
            }
            if (message.type === 'relay-peer-left') {
              relayPeerReadyRef.current = false;
              if (stateManager.getState().transportMode !== 'relay') {
                fail(ws, '对方尚未连接中继，请重试');
              } else {
                resetConnectionRoute('disconnect');
                stateManager.updateState({
                  isPeerConnected: false, isConnected: false, error: '对方已离开房间', canRetry: true,
                });
              }
              return;
            }
            if (message.type === 'error') {
              fail(ws, `中继连接失败: ${String(message.error || '')}`);
              return;
            }
          } catch {
            // Bounded data-channel parsing handles non-server application text.
          }
        }
        dataChannelManager.handleRelayMessage(event, ws);
      };
      ws.onerror = () => fail(ws, 'WS 中继连接失败，请重试');
      ws.onclose = () => fail(ws, '中继连接断开，请重试');
    } catch {
      isRelayFallbackInProgress.current = false;
      stateManager.updateState({ error: '无法建立中继连接，请重试', isConnecting: false, canRetry: true });
    }
  }, [activateRelayCandidate, authenticatedRelayWsRef, clearPendingRelayFallback,
    currentRoom, dataChannelManager, isRelayCandidateReady, isRelayFallbackInProgress,
    isUserDisconnecting, protocolVersionRef, publishAuthorizedConnectionRoute,
    relayConnectTimeoutRef, relayMaxMessageBytesRef, relayNetworkHintRef,
    relayPeerReadyRef, relayRouteAttemptRef, relayTokenRef, relayWsRef,
    resetConnectionRoute, setConnectionPhase, shutdownRelaySocket, signalingAttempts, stateManager, wsRef]);

  return { connectToRelay };
}
