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

test('presents a confirmed local P2P route as LAN direct', () => {
  assertPresentation(snapshot('p2p-lan', 'confirmed'), 'p2p', {
    statusType: 'connected',
    label: '局域网 P2P 直连',
    detail: '数据通道已就绪',
    compactLabel: '局域网直连',
  });
});

test('presents a likely local P2P route without claiming confirmation', () => {
  assertPresentation(snapshot('p2p-lan', 'likely'), 'p2p', {
    statusType: 'connected-unknown',
    label: 'P2P 直连（可能为局域网）',
    detail: '连接可用，可能位于同一局域网',
    compactLabel: 'P2P 直连',
  });
});

test('presents a local relay route as high-speed LAN relay', () => {
  assertPresentation(snapshot('relay-lan', 'likely'), 'relay', {
    statusType: 'connected-relay',
    label: '局域网 WS 高速中转',
    detail: '数据通道已就绪',
    compactLabel: '局域网中转',
  });
});

test('presents a direct P2P route as public direct', () => {
  assertPresentation(snapshot('p2p-direct', 'confirmed'), 'p2p', {
    statusType: 'connected',
    label: '公网 P2P 直连',
    detail: '数据通道已就绪',
    compactLabel: '公网直连',
  });
});

test('distinguishes TURN from an application WS relay', () => {
  assertPresentation(snapshot('p2p-turn', 'confirmed'), 'p2p', {
    statusType: 'connected-relay',
    label: '公网 TURN 中转',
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
        label: 'P2P 已连接',
        detail: '数据通道已就绪，网络范围未知',
        compactLabel: 'P2P',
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
    label: 'P2P 已连接',
    detail: '数据通道已就绪，网络范围未知',
    compactLabel: 'P2P',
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
    label: 'P2P 已连接',
    detail: '数据通道已就绪，网络范围未知',
    compactLabel: 'P2P',
  });
});
