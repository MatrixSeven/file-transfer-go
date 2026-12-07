import { useCallback, useEffect } from 'react';
import type { WebRTCState, WebRTCStateManager } from '../ui/webRTCStore';
import type { WebRTCDataChannelManager } from './useWebRTCDataChannelManager';
import type { ConnectionCoreRuntime } from './connectionCoreRuntime';
import type {
  ActiveSignalingAttempt,
  AuthorizedConnectionRouteEvent,
} from './connectionCoreTypes';
import {
  connectionRouteTransition,
  createRouteShadowLogEntry,
  hasAuthoritativeRelayRoute,
  type ConnectionRouteEvent,
  type ConnectionRouteResetCause,
} from './connectionRouteState';
import { isCurrentSocketEvent } from './socketEventAdmission';

/** Owns route observation and publication for the current signaling attempt. */
export function useConnectionRouteLifecycle(
  runtime: ConnectionCoreRuntime,
  stateManager: WebRTCStateManager,
  dataChannelManager: WebRTCDataChannelManager,
  renderState: Pick<WebRTCState, 'isPeerConnected' | 'transportMode'>,
) {
  const {
    authenticatedRelayWsRef,
    lastRouteShadowLogKeyRef,
    pcRef,
    relayWsRef,
    routeObserver,
    routePublicationAuthority,
    routeUpgradeHandlerRef,
    signalingAttempts,
    wsRef,
  } = runtime;

  const isRelayCandidateReady = useCallback((relayWs: WebSocket | null = relayWsRef.current) => (
    relayWs !== null
    && relayWsRef.current === relayWs
    && authenticatedRelayWsRef.current === relayWs
    && relayWs.readyState === WebSocket.OPEN
  ), [authenticatedRelayWsRef, relayWsRef]);

  const isRelayRouteAuthoritative = useCallback(() => {
    const relayWs = relayWsRef.current;
    return hasAuthoritativeRelayRoute({
      transportMode: stateManager.getState().transportMode,
      relayIsCurrent: relayWs !== null && isCurrentSocketEvent(relayWsRef.current, relayWs),
      relayIsAuthenticated: relayWs !== null && authenticatedRelayWsRef.current === relayWs,
      relayIsOpen: relayWs !== null && relayWs.readyState === WebSocket.OPEN,
    });
  }, [authenticatedRelayWsRef, relayWsRef, stateManager]);

  const applyConnectionRouteEvent = useCallback((event: ConnectionRouteEvent) => {
    const currentState = stateManager.getState();
    const nextState = connectionRouteTransition(currentState, event);
    if (nextState === currentState) return;

    stateManager.updateState(nextState);
    routeUpgradeHandlerRef.current();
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
  }, [lastRouteShadowLogKeyRef, routeUpgradeHandlerRef, stateManager]);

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
    && renderState.isPeerConnected
    && renderState.transportMode === 'p2p'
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
        return signalingAttempts.isCurrent(capturedAttempt, capturedSocket, capturedPeer)
          && routePublicationAuthority.admits(capturedAttempt)
          && wsRef.current === capturedSocket
          && pcRef.current === capturedPeer
          && dataChannelManager.transportEpoch === capturedEpoch
          && capturedPeer.connectionState === 'connected'
          && currentState.isPeerConnected
          && currentState.transportMode === 'p2p'
          && dataChannelManager.getChannelState() === 'open';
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
    isRelayCandidateReady,
    pcRef,
    publishAuthorizedConnectionRoute,
    routeAttempt,
    routeEpoch,
    routeObserver,
    routePeer,
    routePublicationAuthority,
    routeReady,
    routeSocket,
    signalingAttempts,
    stateManager,
    wsRef,
  ]);

  return {
    isRelayCandidateReady,
    isRelayRouteAuthoritative,
    publishAuthorizedConnectionRoute,
    resetConnectionRoute,
    revokeRoutePublication,
  };
}
