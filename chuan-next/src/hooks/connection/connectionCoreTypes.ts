import type { ConnectionRouteEvent } from './connectionRouteState';
import type { SignalingAttempt } from './signalingAttempt';
import type { WebRTCMessage } from './types';

export type ConnectionPhase =
  | 'idle'
  | 'signaling'
  | 'waiting-peer'
  | 'recovering'
  | 'negotiating'
  | 'ice-checking'
  | 'opening-data'
  | 'p2p-ready'
  | 'relay-connecting'
  | 'relay-ready';

export type SignalingMessage = WebRTCMessage & {
  preferHost?: boolean;
  code?: string;
  error?: string;
};

export type FallbackReason =
  | 'ice-failed'
  | 'connection-failed'
  | 'ice-disconnected-timeout'
  | 'p2p-connecting-timeout'
  | 'peer-connected-timeout'
  | 'datachannel-error'
  | 'datachannel-close'
  | 'peer-relay-request';

export interface RelayShutdownResult {
  readonly shutdown: boolean;
  readonly wasPublished: boolean;
}

export type ActiveSignalingAttempt = SignalingAttempt<
  WebSocket,
  RTCPeerConnection,
  RTCIceCandidateInit
>;

export type AuthorizedConnectionRouteEvent = Exclude<ConnectionRouteEvent, { type: 'reset' }>;

export type RelayFallbackInterceptor = () => Promise<boolean>;

export interface WebRTCConnectionCore {
  readonly protocolVersion: number;
  readonly transportEpoch: number;
  connect: (roomCode: string, role: 'sender' | 'receiver') => Promise<void>;
  disconnect: (shouldNotifyDisconnect?: boolean) => void;
  retry: () => Promise<void>;
  getPeerConnection: () => RTCPeerConnection | null;
  getWebSocket: () => WebSocket | null;
  getCurrentRoom: () => { code: string; role: 'sender' | 'receiver' } | null;
  setRelayFallbackInterceptor: (interceptor: RelayFallbackInterceptor | null) => void;
  setP2PFailedNotify: (
    callback: ((reason: 'fallback-notify' | 'p2p-failed') => void) | null,
  ) => void;
}
