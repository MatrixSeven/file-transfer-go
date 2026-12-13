import { useCallback } from 'react';
import type { WebRTCStateManager } from '../ui/webRTCStore';
import type { ConnectionCoreRuntime } from './connectionCoreRuntime';
import type { RelayConnectionIntent } from './useRelayConnection';

interface RelayFallbackInitiatorOptions {
  runtime: ConnectionCoreRuntime;
  stateManager: WebRTCStateManager;
  clearPendingRelayFallback(): void;
  connectToRelay(intent?: RelayConnectionIntent): void;
  reportConnectionAudit(action: string, featureType: string): void;
}

/** Coordinates the user policy decision before starting a relay fallback. */
export function useRelayFallbackInitiator({
  runtime,
  stateManager,
  clearPendingRelayFallback,
  connectToRelay,
  reportConnectionAudit,
}: RelayFallbackInitiatorOptions) {
  const {
    currentRoom,
    doRelayFallbackRef,
    initiateRelayFallbackRef,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    p2pFailedReported,
    p2pFailureHandled,
    pcRef,
    relayFallbackInterceptorRef,
    relayConnectionIntentRef,
    relayRequestSent,
    signalingAttempts,
    wsRef,
  } = runtime;

  const initiateRelayFallback = useCallback(() => {
    const onlyProbingLanRelay = isRelayFallbackInProgress.current
      && relayConnectionIntentRef.current === 'route-upgrade';
    if (
      relayRequestSent.current
      || (isRelayFallbackInProgress.current && !onlyProbingLanRelay)
      || p2pFailureHandled.current
    ) {
      console.log('[ConnectionCore] ⏭️ 中继降级已发起/进行中/已处理，跳过');
      return;
    }
    if (!currentRoom.current || isUserDisconnecting.current) return;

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

    const interceptor = relayFallbackInterceptorRef.current;
    if (!interceptor) {
      clearPendingRelayFallback();
      doRelayFallbackRef.current();
      return;
    }

    clearPendingRelayFallback();
    relayRequestSent.current = true;
    stateManager.updateState({ isConnecting: false, error: null, canRetry: false });
    const fallbackRoom = currentRoom.current;
    if (isCurrentFallbackScope() && fallbackScope.socket.readyState === WebSocket.OPEN) {
      fallbackScope.socket.send(JSON.stringify({ type: 'p2p-fallback-notify' }));
    }

    interceptor().then(allowed => {
      if (
        !isCurrentFallbackScope()
        || currentRoom.current !== fallbackRoom
        || isUserDisconnecting.current
      ) return;
      if (allowed) {
        relayRequestSent.current = false;
        doRelayFallbackRef.current();
        return;
      }

      relayRequestSent.current = false;
      p2pFailureHandled.current = true;
      if (fallbackScope.socket.readyState === WebSocket.OPEN) {
        fallbackScope.socket.send(JSON.stringify({
          type: 'p2p-failed',
          payload: { reason: 'relay_denied' },
        }));
      }
    }).catch(() => {
      if (isCurrentFallbackScope() && currentRoom.current === fallbackRoom) {
        relayRequestSent.current = false;
      }
    });
  }, [
    clearPendingRelayFallback,
    currentRoom,
    doRelayFallbackRef,
    isRelayFallbackInProgress,
    isUserDisconnecting,
    p2pFailureHandled,
    pcRef,
    relayFallbackInterceptorRef,
    relayConnectionIntentRef,
    relayRequestSent,
    signalingAttempts,
    stateManager,
    wsRef,
  ]);

  const doRelayFallback = useCallback(() => {
    const onlyProbingLanRelay = isRelayFallbackInProgress.current
      && relayConnectionIntentRef.current === 'route-upgrade';
    if (relayRequestSent.current || (isRelayFallbackInProgress.current && !onlyProbingLanRelay)) {
      return;
    }

    clearPendingRelayFallback();
    relayRequestSent.current = true;
    if (!p2pFailedReported.current) {
      p2pFailedReported.current = true;
      reportConnectionAudit('p2p_failed', 'webrtc');
    }

    const signalingSocket = wsRef.current;
    if (signalingSocket?.readyState === WebSocket.OPEN) {
      signalingSocket.send(JSON.stringify({
        type: 'relay-request',
        payload: { reason: 'P2P连接失败' },
      }));
    }
    connectToRelay('fallback');
  }, [
    clearPendingRelayFallback,
    connectToRelay,
    isRelayFallbackInProgress,
    p2pFailedReported,
    relayRequestSent,
    relayConnectionIntentRef,
    reportConnectionAudit,
    wsRef,
  ]);

  doRelayFallbackRef.current = doRelayFallback;
  initiateRelayFallbackRef.current = initiateRelayFallback;

  return { initiateRelayFallback, doRelayFallback };
}
