import type { TransportMode } from '../ui/webRTCStore';
import type { RouteSnapshot } from './networkRoute';

export interface RoutePresentation {
  readonly statusType: 'connected' | 'connected-relay' | 'connected-unknown';
  readonly label: string;
  readonly detail: string;
  readonly compactLabel: string;
}

const READY_DETAIL = '可以开始传输';
const DETECTING_DETAIL = '路径仍在确认，不影响传输';

export function presentRoute(snapshot: RouteSnapshot, mode: TransportMode): RoutePresentation {
  switch (snapshot.kind) {
    case 'p2p-lan':
      if (snapshot.confidence === 'confirmed') {
        return connected('局域网直连', READY_DETAIL, '局域网');
      }
      if (snapshot.confidence === 'likely') {
        return unknown('疑似局域网直连', DETECTING_DETAIL, '路径检测中');
      }
      return unknownP2P();
    case 'relay-lan':
      return relay('局域网高速中转', READY_DETAIL, '局域网中转');
    case 'p2p-direct':
      return connected('公网直连', READY_DETAIL, '公网直连');
    case 'p2p-turn':
    case 'relay-wan':
      return relay('公网中转', READY_DETAIL, '公网中转');
    case 'unknown':
      return mode === 'relay' ? unknownRelay() : unknownP2P();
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
  return unknown('P2P 已连接（路径检测中）', DETECTING_DETAIL, '路径检测中');
}

function unknownRelay(): RoutePresentation {
  return unknown('服务器中转（网络范围未知）', DETECTING_DETAIL, '网络范围未知');
}
