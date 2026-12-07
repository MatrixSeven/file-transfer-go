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
import { decideLanRelayUpgrade } from './routeUpgradePolicy';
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

export type RelayConnectionIntent = 'fallback' | 'route-upgrade';

export interface RelayConnectionController {
  connectToRelay(intent?: RelayConnectionIntent): void;
  cancelRelayRouteUpgrade(): void;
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
    activateRelayCandidateRef,
    currentRoom,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    protocolVersionRef,
    relayConnectTimeoutRef,
    relayConnectionIntentRef,
    relayMaxMessageBytesRef,
    relayNetworkHintRef,
    relayPeerReadyRef,
    relayRequestSent,
    relayRouteAttemptRef,
    relayTokenRef,
    relayUpgradeRetryAfterRef,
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

  const activateRelayCandidate = useCallback((): boolean => {
    const relayWs = relayWsRef.current;
    const relayRouteAttempt = relayRouteAttemptRef.current;
    if (
      !relayRouteAttempt
      || relayWs === null
      || !relayPeerReadyRef.current
      || !isRelayCandidateReady(relayWs)
    ) return false;

    const intent = relayConnectionIntentRef.current;
    if (!intent) return false;
    if (intent === 'route-upgrade') {
      const state = stateManager.getState();
      const decision = decideLanRelayUpgrade({
        transportMode: state.transportMode,
        isPeerConnected: state.isPeerConnected,
        transferActive: state.transferActive,
        activeRoute: state.routeSnapshot.kind,
        networkHint: state.serverNetworkHint,
      });
      if (decision !== 'connect') return false;
    }

    if (relayConnectTimeoutRef.current) {
      clearTimeout(relayConnectTimeoutRef.current);
      relayConnectTimeoutRef.current = null;
    }
    if (!dataChannelManager.switchToRelay(
      relayWs,
      typeof relayMaxMessageBytesRef.current === 'number'
        ? relayMaxMessageBytesRef.current
        : undefined,
    )) {
      const wasRouteUpgrade = intent === 'route-upgrade';
      if (wasRouteUpgrade) relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
      shutdownRelaySocket(relayWs, wasRouteUpgrade ? 'preserve' : 'failure');
      isRelayFallbackInProgress.current = false;
      relayRequestSent.current = false;
      if (wasRouteUpgrade) {
        console.warn('[ConnectionCore] 局域网中继候选未就绪，继续使用当前 P2P');
      } else {
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          isConnected: false,
          isConnecting: false,
          isPeerConnected: false,
          error: '中继通道未就绪，请重试连接',
          canRetry: true,
        });
      }
      return false;
    }

    routeObserver.stop();
    relayConnectionIntentRef.current = null;
    isRelayFallbackInProgress.current = false;
    relayRequestSent.current = false;
    setConnectionPhase('relay-ready');
    stateManager.updateState({
      isConnected: true,
      isConnecting: false,
      isPeerConnected: true,
      error: null,
      canRetry: false,
      transportMode: 'relay',
    });
    publishAuthorizedConnectionRoute(relayRouteAttempt, {
      type: 'relay-authority',
      admitted: isRelayCandidateReady(relayWs),
      value: relayNetworkHintRef.current,
      transportEpoch: dataChannelManager.transportEpoch,
      observedAt: Date.now(),
    });
    if (intent === 'route-upgrade') {
      relayUpgradeRetryAfterRef.current = 0;
      reportConnectionAudit('lan_relay_upgrade', 'relay');
      console.info('[ConnectionCore] 🚀 已自动切换到局域网 WS 中继');
    } else if (!wsFallbackSuccessReported.current) {
      wsFallbackSuccessReported.current = true;
      reportConnectionAudit('ws_fallback_success', 'relay');
    }
    return true;
  }, [
    dataChannelManager,
    isRelayCandidateReady,
    isRelayFallbackInProgress,
    publishAuthorizedConnectionRoute,
    relayConnectTimeoutRef,
    relayConnectionIntentRef,
    relayMaxMessageBytesRef,
    relayNetworkHintRef,
    relayPeerReadyRef,
    relayRequestSent,
    relayRouteAttemptRef,
    relayUpgradeRetryAfterRef,
    relayWsRef,
    reportConnectionAudit,
    routeObserver,
    setConnectionPhase,
    shutdownRelaySocket,
    stateManager,
    wsFallbackSuccessReported,
  ]);
  activateRelayCandidateRef.current = activateRelayCandidate;

  const cancelRelayRouteUpgrade = useCallback(() => {
    if (relayConnectionIntentRef.current !== 'route-upgrade') return;
    const relayWs = relayWsRef.current;
    if (relayWs) shutdownRelaySocket(relayWs, 'preserve');
    isRelayFallbackInProgress.current = false;
    relayConnectionIntentRef.current = null;
  }, [
    isRelayFallbackInProgress,
    relayConnectionIntentRef,
    relayWsRef,
    shutdownRelaySocket,
  ]);

  const connectToRelay = useCallback((intent: RelayConnectionIntent = 'fallback') => {
    const room = currentRoom.current;
    if (!room) {
      console.warn('[ConnectionCore] 没有房间信息，无法连接中继');
      return;
    }
    const relayRouteAttempt = signalingAttempts.capture();

    if (intent === 'route-upgrade') {
      const state = stateManager.getState();
      if (
        Date.now() < relayUpgradeRetryAfterRef.current
        || decideLanRelayUpgrade({
          transportMode: state.transportMode,
          isPeerConnected: state.isPeerConnected,
          transferActive: state.transferActive,
          activeRoute: state.routeSnapshot.kind,
          networkHint: state.serverNetworkHint,
        }) !== 'connect'
      ) return;
    }

    if (isRelayFallbackInProgress.current) {
      if (
        intent === 'fallback'
        && relayConnectionIntentRef.current === 'route-upgrade'
      ) {
        relayConnectionIntentRef.current = 'fallback';
        setConnectionPhase('relay-connecting');
        stateManager.updateState({ error: null, isConnecting: true, canRetry: false });
        activateRelayCandidateRef.current();
        return;
      }
      if (intent === 'route-upgrade') activateRelayCandidateRef.current();
      console.log('[ConnectionCore] ⏭️ 中继连接已在进行中，跳过');
      return;
    }
    if (isUserDisconnecting.current) {
      console.log('[ConnectionCore] 用户正在主动断开，跳过中继');
      return;
    }
    if (stateManager.getState().transportMode === 'relay') {
      console.log('[ConnectionCore] ⏭️ 中继已经是当前传输通道');
      return;
    }

    const existingRelay = relayWsRef.current;
    if (existingRelay) {
      if (
        existingRelay.readyState === WebSocket.CONNECTING
        || existingRelay.readyState === WebSocket.OPEN
      ) {
        if (intent === 'fallback') relayConnectionIntentRef.current = 'fallback';
        activateRelayCandidateRef.current();
        console.log('[ConnectionCore] ⏭️ 已有有效中继连接，跳过重复创建');
        return;
      }
      shutdownRelaySocket(existingRelay, 'failure');
    }

    clearPendingRelayFallback();
    isRelayFallbackInProgress.current = true;
    relayConnectionIntentRef.current = intent;
    relayRouteAttemptRef.current = relayRouteAttempt;
    relayPeerReadyRef.current = false;
    relayNetworkHintRef.current = null;
    relayMaxMessageBytesRef.current = null;
    if (intent === 'fallback') {
      setConnectionPhase('relay-connecting');
      stateManager.updateState({ error: null, isConnecting: true, canRetry: false });
    }

    const baseWsUrl = getWsUrl();
    if (!baseWsUrl) {
      isRelayFallbackInProgress.current = false;
      relayConnectionIntentRef.current = null;
      if (intent === 'route-upgrade') {
        relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
      } else {
        stateManager.updateState({
          error: '中继连接失败：无法获取服务器地址',
          isConnecting: false,
          canRetry: true,
        });
      }
      return;
    }

    const relayToken = relayTokenRef.current;
    const protocolVersion = protocolVersionRef.current;
    if (!relayToken || protocolVersion !== WEBRTC_PROTOCOL_VERSION) {
      isRelayFallbackInProgress.current = false;
      relayConnectionIntentRef.current = null;
      if (intent === 'route-upgrade') {
        relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
      } else {
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          error: '中继连接凭据无效，请刷新页面后重试',
          isConnecting: false,
          canRetry: true,
        });
      }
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
        const wasRouteUpgrade = relayConnectionIntentRef.current === 'route-upgrade';
        if (wasRouteUpgrade) relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
        shutdownRelaySocket(relayWs, wasRouteUpgrade ? 'preserve' : 'failure');
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false;
        if (wasRouteUpgrade) {
          console.info('[ConnectionCore] 局域网中继探测超时，继续使用当前 P2P');
        } else {
          stateManager.updateState({
            error: 'WS 中继连接超时，请重试',
            isConnecting: false,
            canRetry: true,
          });
        }
      }, RELAY_CONNECT_TIMEOUT_MS);

      const publishRelayReady = (
        networkHint: unknown,
        maxMessageBytes: unknown,
        peerConnected: boolean,
      ) => {
        authenticatedRelayWsRef.current = relayWs;
        relayNetworkHintRef.current = networkHint;
        relayMaxMessageBytesRef.current = maxMessageBytes;
        relayPeerReadyRef.current = peerConnected;
        publishAuthorizedConnectionRoute(relayRouteAttempt, {
          type: 'network-hint',
          source: 'relay',
          admitted: isRelayCandidateReady(relayWs),
          value: networkHint,
          relayReady: isRelayCandidateReady(relayWs),
        });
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
              publishRelayReady(
                message.network_hint,
                message.max_message_bytes,
                message.peer_connected === true,
              );
              if (message.peer_connected) {
                activateRelayCandidateRef.current();
              }
              return;
            }
            if (message.type === 'relay-peer-joined') {
              if (!isRelayCandidateReady(relayWs)) return;
              relayPeerReadyRef.current = true;
              relayNetworkHintRef.current = message.network_hint;
              relayMaxMessageBytesRef.current = message.max_message_bytes;
              publishAuthorizedConnectionRoute(relayRouteAttempt, {
                type: 'network-hint',
                source: 'relay',
                admitted: true,
                value: message.network_hint,
                relayReady: true,
              });
              activateRelayCandidateRef.current();
              return;
            }
            if (message.type === 'relay-peer-left') {
              if (relayConnectionIntentRef.current === 'route-upgrade') {
                relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
                shutdownRelaySocket(relayWs, 'preserve');
                isRelayFallbackInProgress.current = false;
                return;
              }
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
              const wasRouteUpgrade = relayConnectionIntentRef.current === 'route-upgrade';
              if (wasRouteUpgrade) relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
              shutdownRelaySocket(relayWs, wasRouteUpgrade ? 'preserve' : 'failure');
              isRelayFallbackInProgress.current = false;
              relayRequestSent.current = false;
              if (wasRouteUpgrade) {
                console.info('[ConnectionCore] 局域网中继不可用，继续使用当前 P2P');
              } else {
                setConnectionPhase('waiting-peer');
                stateManager.updateState({
                  error: `中继连接失败: ${String(message.error || '')}`,
                  isConnecting: false,
                  canRetry: true,
                });
              }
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
        const wasRouteUpgrade = relayConnectionIntentRef.current === 'route-upgrade';
        if (wasRouteUpgrade) {
          console.info('[ConnectionCore] 局域网中继探测失败，继续使用当前 P2P');
        } else {
          console.error('[ConnectionCore] ❌ 中继 WebSocket 错误:', error);
        }
        isRelayFallbackInProgress.current = false;
        relayRequestSent.current = false;
        if (wasRouteUpgrade) relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
        shutdownRelaySocket(relayWs, wasRouteUpgrade ? 'preserve' : 'failure');
        if (!wasRouteUpgrade) {
          setConnectionPhase('waiting-peer');
          stateManager.updateState({
            error: 'WS 中继连接失败，请重试',
            isConnecting: false,
            canRetry: true,
          });
        }
      };

      relayWs.onclose = event => {
        if (!isCurrentSocketEvent(relayWsRef.current, relayWs)) return;
        console.log('[ConnectionCore] 🔌 中继 WebSocket 关闭:', event.code, event.reason);
        const wasRouteUpgrade = relayConnectionIntentRef.current === 'route-upgrade';
        if (wasRouteUpgrade) relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
        const relayShutdown = shutdownRelaySocket(
          relayWs,
          wasRouteUpgrade ? 'preserve' : 'failure',
        );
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
      const wasRouteUpgrade = relayConnectionIntentRef.current === 'route-upgrade';
      if (wasRouteUpgrade) {
        console.info('[ConnectionCore] 无法创建局域网中继候选，继续使用当前 P2P');
      } else {
        console.error('[ConnectionCore] 创建中继连接失败:', error);
      }
      isRelayFallbackInProgress.current = false;
      relayRequestSent.current = false;
      relayConnectionIntentRef.current = null;
      if (wasRouteUpgrade) {
        relayUpgradeRetryAfterRef.current = Date.now() + 30_000;
      } else {
        setConnectionPhase('waiting-peer');
        stateManager.updateState({
          error: '无法建立中继连接，请重试',
          isConnecting: false,
          canRetry: true,
        });
      }
    }
  }, [
    activateRelayCandidateRef,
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
    relayConnectionIntentRef,
    relayMaxMessageBytesRef,
    relayNetworkHintRef,
    relayPeerReadyRef,
    relayRequestSent,
    relayRouteAttemptRef,
    relayTokenRef,
    relayUpgradeRetryAfterRef,
    relayWsRef,
    resetConnectionRoute,
    setConnectionPhase,
    shutdownRelaySocket,
    signalingAttempts,
    stateManager,
  ]);

  return { connectToRelay, cancelRelayRouteUpgrade };
}
