import type { MutableRefObject } from 'react';
import { WEBRTC_PROTOCOL_VERSION } from './types';
import { initialSignalingLifecycleState } from './signalingLifecycle';
import { SignalingAttemptController } from './signalingAttempt';
import { SessionIceConfigController } from './sessionIceConfig';
import { AttemptScopedSingleFlight } from './attemptScopedSingleFlight';
import { createRouteObserver } from './routeObserver';
import { RoutePublicationAuthority } from './connectionRouteState';
import type {
  ActiveSignalingAttempt,
  ConnectionPhase,
  FallbackReason,
  RelayFallbackInterceptor,
} from './connectionCoreTypes';
import type { SignalingOpenWaiter } from './signalingOpenWaiter';

function ref<T>(current: T): MutableRefObject<T> {
  return { current };
}

/** Mutable ownership for exactly one mounted connection-core instance. */
export function createConnectionCoreRuntime() {
  return {
    wsRef: ref<WebSocket | null>(null),
    pcRef: ref<RTCPeerConnection | null>(null),
    signalingOpenWaiterRef: ref<SignalingOpenWaiter | null>(null),
    relayTokenRef: ref<string | null>(null),
    protocolVersionRef: ref(WEBRTC_PROTOCOL_VERSION),
    signalingLifecycleRef: ref(initialSignalingLifecycleState()),
    signalingAttempts: new SignalingAttemptController<
      WebSocket,
      RTCPeerConnection,
      RTCIceCandidateInit
    >(),
    sessionIceConfigs: new SessionIceConfigController<ActiveSignalingAttempt>(),
    peerConnectionCreations: new AttemptScopedSingleFlight<
      ActiveSignalingAttempt,
      RTCPeerConnection
    >(),
    routeObserver: createRouteObserver(),
    routePublicationAuthority: new RoutePublicationAuthority<ActiveSignalingAttempt>(),
    lastRouteShadowLogKeyRef: ref<string | null>(null),
    routeUpgradeHandlerRef: ref<() => void>(() => {}),
    currentRoom: ref<{ code: string; role: 'sender' | 'receiver' } | null>(null),
    isUserDisconnecting: ref(false),
    relayWsRef: ref<WebSocket | null>(null),
    authenticatedRelayWsRef: ref<WebSocket | null>(null),
    relayConnectionIntentRef: ref<'fallback' | 'route-upgrade' | null>(null),
    relayRouteAttemptRef: ref<ActiveSignalingAttempt | null>(null),
    relayPeerReadyRef: ref(false),
    relayNetworkHintRef: ref<unknown>(null),
    relayMaxMessageBytesRef: ref<unknown>(null),
    relayUpgradeRetryAfterRef: ref(0),
    activateRelayCandidateRef: ref<() => boolean>(() => false),
    isRelayFallbackInProgress: ref(false),
    p2pFailureTimeout: ref<ReturnType<typeof setTimeout> | null>(null),
    iceDisconnectedTimeout: ref<ReturnType<typeof setTimeout> | null>(null),
    relayRequestSent: ref(false),
    initiateRelayFallbackRef: ref<() => void>(() => {}),
    doRelayFallbackRef: ref<() => void>(() => {}),
    relayFallbackInterceptorRef: ref<RelayFallbackInterceptor | null>(null),
    p2pFailedNotifyRef: ref<((reason: 'fallback-notify' | 'p2p-failed') => void) | null>(null),
    p2pFailureHandled: ref(false),
    peerConnectedTimeout: ref<ReturnType<typeof setTimeout> | null>(null),
    p2pSuccessReported: ref(false),
    p2pFailedReported: ref(false),
    wsFallbackSuccessReported: ref(false),
    phaseRef: ref<ConnectionPhase>('idle'),
    fallbackGraceTimeoutRef: ref<ReturnType<typeof setTimeout> | null>(null),
    relayConnectTimeoutRef: ref<ReturnType<typeof setTimeout> | null>(null),
    pendingFallbackReasonRef: ref<FallbackReason | null>(null),
  };
}

export type ConnectionCoreRuntime = ReturnType<typeof createConnectionCoreRuntime>;
