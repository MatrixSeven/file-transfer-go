import { useCallback } from 'react';
import type { WebRTCStateManager } from '../ui/webRTCStore';
import type { ConnectionCoreRuntime } from './connectionCoreRuntime';

interface RelayFallbackInitiatorOptions {
  runtime: ConnectionCoreRuntime;
  stateManager: WebRTCStateManager;
  clearPendingRelayFallback(): void;
  connectToRelay(): void;
  canFallbackToRelay(): boolean;
  reportConnectionAudit(action: string, featureType: string): void;
}

/** Coordinates the user policy decision before starting a relay fallback. */
export function useRelayFallbackInitiator({
  runtime,
  stateManager,
  clearPendingRelayFallback,
  connectToRelay,
  canFallbackToRelay,
  reportConnectionAudit,
}: RelayFallbackInitiatorOptions) {
  const initiateRelayFallback = useCallback(async (source: 'local' | 'peer' = 'local') => {
    const {
      currentRoom, isRelayFallbackInProgress, isUserDisconnecting, p2pFailedReported,
      p2pFailureHandled, pcRef, pendingRelayDecision, relayFallbackInterceptorRef,
      signalingAttempts, wsRef,
    } = runtime;
    if (!canFallbackToRelay() || isUserDisconnecting.current || isRelayFallbackInProgress.current
      || p2pFailureHandled.current) return;

    // A crossing peer request shares the open dialog and needs no reply request.
    if (pendingRelayDecision.current) {
      if (source === 'peer') pendingRelayDecision.current = 'peer';
      return;
    }
    const scope = signalingAttempts.capturePeerScope();
    const room = currentRoom.current;
    const decide = relayFallbackInterceptorRef.current;
    if (!room || !decide || !scope || wsRef.current !== scope.socket || pcRef.current !== scope.peer) return;

    clearPendingRelayFallback();
    pendingRelayDecision.current = source;
    stateManager.updateState({ isConnecting: false, error: null, canRetry: false });
    if (source === 'local' && scope.socket.readyState === WebSocket.OPEN) {
      scope.socket.send(JSON.stringify({ type: 'p2p-fallback-notify' }));
    }

    const allowed = await decide().catch(() => false);
    if (!signalingAttempts.isPeerScopeCurrent(scope) || currentRoom.current !== room
      || wsRef.current !== scope.socket || pcRef.current !== scope.peer) return;

    const requestedBy = pendingRelayDecision.current;
    pendingRelayDecision.current = null;
    if (!requestedBy || p2pFailureHandled.current || isUserDisconnecting.current
      || !canFallbackToRelay() || scope.socket.readyState !== WebSocket.OPEN) return;
    if (!allowed) {
      p2pFailureHandled.current = true;
      scope.socket.send(JSON.stringify({ type: 'p2p-failed', payload: { reason: 'relay_denied' } }));
      return;
    }

    if (!p2pFailedReported.current) {
      p2pFailedReported.current = true;
      reportConnectionAudit('p2p_failed', 'webrtc');
    }
    if (requestedBy === 'local') {
      scope.socket.send(JSON.stringify({ type: 'relay-request', payload: { reason: 'P2P连接失败' } }));
    }
    connectToRelay();
  }, [
    canFallbackToRelay, clearPendingRelayFallback, connectToRelay,
    reportConnectionAudit, runtime, stateManager,
  ]);

  runtime.initiateRelayFallbackRef.current = initiateRelayFallback;
  return { initiateRelayFallback };
}
