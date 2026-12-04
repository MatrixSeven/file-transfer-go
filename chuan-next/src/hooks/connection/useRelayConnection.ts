import { useCallback } from 'react';
import { getWsUrl } from '@/lib/config';
import { parseBoundedControlMessage } from '@/lib/transfer/controlMessage';
import type { WebRTCStateManager } from '../ui/webRTCStore';
import type { WebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import type { ConnectionCoreRuntime } from './connectionCoreRuntime';
import type { ConnectionPhase, RelayShutdownResult } from './connectionCoreTypes';
import type { RelayShutdownCause } from '@/lib/transfer/transportEpoch';
import { RELAY_CONNECT_TIMEOUT_MS } from './connectionPolicy';
import { WEBRTC_PROTOCOL_VERSION } from './types';
import { isCurrentSocketEvent } from './socketEventAdmission';
import {
  isReservedServerControlType,
  isTrustedServerControlMessage,
} from './serverControl';
import type { useConnectionRouteLifecycle } from './useConnectionRouteLifecycle';

type RouteLifecycle = Pick<
  ReturnType<typeof useConnectionRouteLifecycle>,
  'isRelayCandidateReady' | 'publishAuthorizedConnectionRoute' | 'resetConnectionRoute'
>;

interface RelayConnectionOptions {
  runtime: ConnectionCoreRuntime;
  stateManager: WebRTCStateManager;
  dataChannelManager: WebRTCDataChannelManager;
  route: RouteLifecycle;
  clearPendingRelayFallback(): void;
  setConnectionPhase(phase: ConnectionPhase): void;
  shutdownRelaySocket(
    expectedRelay?: WebSocket,
    cause?: RelayShutdownCause,
  ): RelayShutdownResult;
  reportConnectionAudit(action: string, featureType: string): void;
}

/** Establishes and authenticates the relay WebSocket before publishing it. */
export function useRelayConnection({
  runtime,
  stateManager,
  dataChannelManager,
  route,
  clearPendingRelayFallback,
  setConnectionPhase,
  shutdownRelaySocket,
  reportConnectionAudit,
}: RelayConnectionOptions) {
  const {
    authenticatedRelayWsRef,
    currentRoom,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    protocolVersionRef,
    relayConnectTimeoutRef,
    relayRequestSent,
    relayTokenRef,
    relayWsRef,
    routeObserver,
    signalingAttempts,
    wsFallbackSuccessReported,
  } = runtime;
  const {
    isRelayCandidateReady,
    publishAuthorizedConnectionRoute,
    resetConnectionRoute,
  } = route;

  return useCallback(() => {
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
      if (
        existingRelay.readyState === WebSocket.CONNECTING
        || existingRelay.readyState === WebSocket.OPEN
      ) {
        console.log('[ConnectionCore] ⏭️ 已有有效中继连接，跳过重复创建');
        return;
      }
      shutdownRelaySocket(existingRelay, 'failure');
    }

    clearPendingRelayFallback();
    isRelayFallbackInProgress.current = true;
    setConnectionPhase('relay-connecting');
    stateManager.updateState({ error: null, isConnecting: true, canRetry: false });

    const baseWsUrl = getWsUrl();
    if (!baseWsUrl) {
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

    try {
      const relayWs = new WebSocket(relayUrl);
      relayWsRef.current = relayWs;
      authenticatedRelayWsRef.current = null;
      relayWs.binaryType = 'arraybuffer';

      relayWs.onopen = () => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.log('[ConnectionCore] ✅ 中继 WebSocket 连接已建立');
      };

      if (relayConnectTimeoutRef.current) clearTimeout(relayConnectTimeoutRef.current);
      relayConnectTimeoutRef.current = setTimeout(() => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        if (isUserDisconnecting.current) return;
        shutdownRelaySocket(relayWs, 'failure');
        stateManager.updateState({
          error: 'WS 中继连接超时，请重试',
          isConnecting: false,
          canRetry: true,
        });
      }, RELAY_CONNECT_TIMEOUT_MS);

      const publishRelayReady = (networkHint: unknown) => {
        authenticatedRelayWsRef.current = relayWs;
        publishAuthorizedConnectionRoute(relayRouteAttempt, {
          type: 'network-hint',
          source: 'relay',
          admitted: isRelayCandidateReady(relayWs),
          value: networkHint,
          relayReady: isRelayCandidateReady(relayWs),
        });
      };

      const activateRelay = (networkHint: unknown, maxMessageBytes: unknown): boolean => {
        if (relayConnectTimeoutRef.current) {
          clearTimeout(relayConnectTimeoutRef.current);
          relayConnectTimeoutRef.current = null;
        }
        routeObserver.stop();
        if (!dataChannelManager.switchToRelay(
          relayWs,
          typeof maxMessageBytes === 'number' ? maxMessageBytes : undefined,
        )) {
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
          return false;
        }

        isRelayFallbackInProgress.current = false;
        setConnectionPhase('relay-ready');
        publishAuthorizedConnectionRoute(relayRouteAttempt, {
          type: 'relay-authority',
          admitted: isRelayCandidateReady(relayWs),
          value: networkHint,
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
        return true;
      };

      relayWs.onmessage = (event: MessageEvent) => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        if (typeof event.data === 'string') {
          try {
            const message = parseBoundedControlMessage<Record<string, unknown>>(event.data);
            if (
              isReservedServerControlType(message.type, 'relay')
              && !isTrustedServerControlMessage(message, 'relay')
            ) {
              console.warn('[ConnectionCore] 忽略缺少服务端来源标记的中继控制消息');
              return;
            }

            if (message.type === 'relay-ready') {
              publishRelayReady(message.network_hint);
              if (message.peer_connected) {
                activateRelay(message.network_hint, message.max_message_bytes);
              }
              return;
            }
            if (message.type === 'relay-peer-joined') {
              if (!isRelayCandidateReady(relayWs)) return;
              publishAuthorizedConnectionRoute(relayRouteAttempt, {
                type: 'network-hint',
                source: 'relay',
                admitted: true,
                value: message.network_hint,
                relayReady: true,
              });
              activateRelay(message.network_hint, message.max_message_bytes);
              return;
            }
            if (message.type === 'relay-peer-left') {
              resetConnectionRoute('disconnect');
              stateManager.updateState({
                isPeerConnected: false,
                isConnected: false,
                error: '对方已离开房间',
                canRetry: true,
              });
              return;
            }
            if (message.type === 'error') {
              shutdownRelaySocket(relayWs, 'failure');
              isRelayFallbackInProgress.current = false;
              relayRequestSent.current = false;
              setConnectionPhase('waiting-peer');
              stateManager.updateState({
                error: `中继连接失败: ${String(message.error || '')}`,
                isConnecting: false,
                canRetry: true,
              });
              return;
            }
          } catch {
            // Non-control text belongs to the file data channel.
          }
        }
        dataChannelManager.handleRelayMessage(event, relayWs);
      };

      relayWs.onerror = error => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.error('[ConnectionCore] ❌ 中继 WebSocket 错误:', error);
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false;
        shutdownRelaySocket(relayWs, 'failure');
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          error: 'WS 中继连接失败，请重试',
          isConnecting: false,
          canRetry: true,
        });
      };

      relayWs.onclose = event => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.log('[ConnectionCore] 🔌 中继 WebSocket 关闭:', event.code, event.reason);
        const relayShutdown = shutdownRelaySocket(relayWs, 'failure');
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false;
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
      relayRequestSent.current = false;
      setConnectionPhase('waiting-peer');
      stateManager.updateState({
        error: '无法建立中继连接，请重试',
        isConnecting: false,
        canRetry: true,
      });
    }
  }, [
    authenticatedRelayWsRef,
    clearPendingRelayFallback,
    currentRoom,
    dataChannelManager,
    isRelayCandidateReady,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    protocolVersionRef,
    publishAuthorizedConnectionRoute,
    relayConnectTimeoutRef,
    relayRequestSent,
    relayTokenRef,
    relayWsRef,
    reportConnectionAudit,
    resetConnectionRoute,
    routeObserver,
    setConnectionPhase,
    shutdownRelaySocket,
    signalingAttempts,
    stateManager,
    wsFallbackSuccessReported,
  ]);
}
