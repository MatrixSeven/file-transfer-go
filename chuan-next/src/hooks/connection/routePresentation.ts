import type { TransportMode } from '../ui/webRTCStore';
import type { RouteSnapshot } from './networkRoute';

export interface RoutePresentation {
  readonly statusType: 'connected' | 'connected-relay' | 'connected-unknown';
  readonly label: string;
  readonly detail: string;
  readonly compactLabel: string;
}

const READY_DETAIL = '数据通道已就绪';
const UNKNOWN_SCOPE_DETAIL = '数据通道已就绪，网络范围未知';

export function presentRoute(snapshot: RouteSnapshot, mode: TransportMode): RoutePresentation {
  // A route sample from the previous transport may remain for one render while
  // the transport epoch is being published. Never describe relay as P2P (or
  // vice versa) during that transition.
  if (mode === 'relay') return presentRelayRoute(snapshot);
  return presentP2PRoute(snapshot);
}

function presentP2PRoute(snapshot: RouteSnapshot): RoutePresentation {
  switch (snapshot.kind) {
    case 'p2p-lan':
    case 'p2p-direct':
      return connected('P2P 直连', READY_DETAIL, 'P2P');
    case 'unknown':
      return unknownP2P();
    case 'p2p-turn':
      return relay('TURN 中转', READY_DETAIL, 'TURN 中转');
    case 'relay-lan':
    case 'relay-wan':
      return unknownP2P();
  }
}

function presentRelayRoute(snapshot: RouteSnapshot): RoutePresentation {
  switch (snapshot.kind) {
    case 'relay-lan':
      return relay('局域网 WS 中转', READY_DETAIL, '局域网中转');
    case 'relay-wan':
      return relay('公网 WS 中转', READY_DETAIL, '公网中转');
    case 'p2p-lan':
    case 'p2p-direct':
    case 'p2p-turn':
    case 'unknown':
      return unknownRelay();
  }
}

function connected(label: string, detail: string, compactLabel: string): RoutePresentation {
  return { statusType: 'connected', label, detail, compactLabel };
}

function relay(label: string, detail: string, compactLabel: string): RoutePresentation {
  return { statusType: 'connected-relay', label, detail, compactLabel };
}

function unknown(label: string, detail: string, compactLabel: string): RoutePresentation {
  return { statusType: 'connected-unknown', label, detail, compactLabel };
}

function unknownP2P(): RoutePresentation {
  return { statusType: 'connected-unknown', label: 'WebRTC 已连接', detail: UNKNOWN_SCOPE_DETAIL, compactLabel: 'WebRTC' };
}

function unknownRelay(): RoutePresentation {
  return unknown('WS 中转已连接', UNKNOWN_SCOPE_DETAIL, 'WS 中转');
}
