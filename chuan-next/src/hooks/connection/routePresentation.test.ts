import assert from 'node:assert/strict';
import test from 'node:test';

import { presentRoute } from './routePresentation.ts';
import type { RouteSnapshot } from './networkRoute.ts';
import type { TransportMode } from '../ui/webRTCStore.ts';

function snapshot(
  kind: RouteSnapshot['kind'],
  confidence: RouteSnapshot['confidence'],
  overrides: Partial<RouteSnapshot> = {},
): RouteSnapshot {
  return {
    kind,
    confidence,
    transportEpoch: 1,
    observedAt: 1_000,
    ...overrides,
  };
}

function assertPresentation(
  route: RouteSnapshot,
  mode: TransportMode,
  expected: {
    statusType: 'connected' | 'connected-relay' | 'connected-unknown';
    label: string;
    detail: string;
    compactLabel: string;
  },
): void {
  assert.deepEqual(presentRoute(route, mode), expected);
}

test('presents a confirmed local P2P route as a ready P2P connection', () => {
  assertPresentation(snapshot('p2p-lan', 'confirmed'), 'p2p', {
    statusType: 'connected',
    label: 'P2P 直连',
    detail: '数据通道已就绪',
    compactLabel: 'P2P',
  });
});

test('does not expose asymmetric likely-LAN evidence in the primary status', () => {
  assertPresentation(snapshot('p2p-lan', 'likely'), 'p2p', {
    statusType: 'connected',
    label: 'P2P 直连',
    detail: '数据通道已就绪',
    compactLabel: 'P2P',
  });
});

test('presents a local relay route as a LAN relay', () => {
  assertPresentation(snapshot('relay-lan', 'likely'), 'relay', {
    statusType: 'connected-relay',
    label: '局域网 WS 中转',
    detail: '数据通道已就绪',
    compactLabel: '局域网中转',
  });
});

test('presents a direct P2P route as a ready P2P connection', () => {
  assertPresentation(snapshot('p2p-direct', 'confirmed'), 'p2p', {
    statusType: 'connected',
    label: 'P2P 直连',
    detail: '数据通道已就绪',
    compactLabel: 'P2P',
  });
});

test('distinguishes TURN from an application WS relay', () => {
  assertPresentation(snapshot('p2p-turn', 'confirmed'), 'p2p', {
    statusType: 'connected-relay',
    label: 'TURN 中转',
    detail: '数据通道已就绪',
    compactLabel: 'TURN 中转',
  });
  assertPresentation(snapshot('relay-wan', 'confirmed'), 'relay', {
    statusType: 'connected-relay',
    label: '公网 WS 中转',
    detail: '数据通道已就绪',
    compactLabel: '公网中转',
  });
});

for (const mode of ['p2p', 'relay'] as const) {
  test(`presents an unknown ${mode} route with neutral wording`, () => {
    const expected = mode === 'p2p'
      ? {
        statusType: 'connected-unknown' as const,
        label: 'WebRTC 已连接',
        detail: '数据通道已就绪，网络范围未知',
        compactLabel: 'WebRTC',
      }
      : {
        statusType: 'connected-unknown' as const,
        label: 'WS 中转已连接',
        detail: '数据通道已就绪，网络范围未知',
        compactLabel: 'WS 中转',
      };

    assertPresentation(snapshot('unknown', 'unknown'), mode, expected);
  });
}

test('does not infer LAN from transport mode or diagnostic metrics', () => {
  assertPresentation(snapshot('unknown', 'unknown', {
    candidateProtocol: 'udp',
    localCandidateType: 'host',
    remoteCandidateType: 'host',
    currentRttMs: 1,
    applicationThroughputBps: 1_000_000_000,
  }), 'p2p', {
    statusType: 'connected-unknown',
    label: 'WebRTC 已连接',
    detail: '数据通道已就绪，网络范围未知',
    compactLabel: 'WebRTC',
  });
});

test('never presents a stale P2P sample as the active WS relay route', () => {
  assertPresentation(snapshot('p2p-lan', 'likely'), 'relay', {
    statusType: 'connected-unknown',
    label: 'WS 中转已连接',
    detail: '数据通道已就绪，网络范围未知',
    compactLabel: 'WS 中转',
  });
});

test('never presents a stale relay sample as the active P2P route', () => {
  assertPresentation(snapshot('relay-lan', 'confirmed'), 'p2p', {
    statusType: 'connected-unknown',
    label: 'WebRTC 已连接',
    detail: '数据通道已就绪，网络范围未知',
    compactLabel: 'WebRTC',
  });
});

test('signaling, negotiation, data readiness, recovery and relay do not contradict one another', async () => {
  const { connectionStatusView } = await import('./connectionStatusView.ts');
  const base = {
    connectionPhase: 'waiting-peer' as const,
    isConnecting: false, isWebSocketConnected: true, isPeerConnected: false,
    canRetry: false, error: null, transportMode: 'p2p' as const,
    routeSnapshot: snapshot('p2p-direct', 'confirmed', { localCandidateType: 'srflx', remoteCandidateType: 'host' }),
    serverNetworkHint: { sameEgress: true, relayScope: 'unknown' as const, confidence: 'likely' as const },
  };
  assert.equal(connectionStatusView(base, 'sender').title, '等待接收方');
  assert.equal(connectionStatusView({ ...base, connectionPhase: 'ice-checking' }, 'receiver').title, '正在检测网络');
  assert.equal(connectionStatusView({ ...base, connectionPhase: 'opening-data' }, 'receiver').title, '正在建立数据通道');
  assert.equal(connectionStatusView({ ...base, connectionPhase: 'recovering', error: '断线' }, 'sender').title, '正在重连');
  const ready = { ...base, isPeerConnected: true };
  assert.equal(connectionStatusView(ready, 'sender').detail, '疑似 NAT 回环');
  assert.equal(connectionStatusView({ ...ready, isWebSocketConnected: false }, 'receiver').title, '数据通道可用');
  assert.equal(connectionStatusView({ ...ready, transportMode: 'relay' }, 'receiver').detail, '');
});
