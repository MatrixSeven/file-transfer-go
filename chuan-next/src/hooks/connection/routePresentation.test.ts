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
    label: '局域网直连',
    detail: '可以开始传输',
    compactLabel: '局域网',
  });
});

test('presents a likely local P2P route without claiming confirmation', () => {
  assertPresentation(snapshot('p2p-lan', 'likely'), 'p2p', {
    statusType: 'connected-unknown',
    label: '疑似局域网直连',
    detail: '路径仍在确认，不影响传输',
    compactLabel: '路径检测中',
  });
});

test('presents a local relay route as high-speed LAN relay', () => {
  assertPresentation(snapshot('relay-lan', 'likely'), 'relay', {
    statusType: 'connected-relay',
    label: '局域网高速中转',
    detail: '可以开始传输',
    compactLabel: '局域网中转',
  });
});

test('presents a direct P2P route as public direct', () => {
  assertPresentation(snapshot('p2p-direct', 'confirmed'), 'p2p', {
    statusType: 'connected',
    label: '公网直连',
    detail: '可以开始传输',
    compactLabel: '公网直连',
  });
});

for (const [kind, mode] of [
  ['p2p-turn', 'p2p'],
  ['relay-wan', 'relay'],
] as const) {
  test(`presents ${kind} as public relay`, () => {
    assertPresentation(snapshot(kind, 'confirmed'), mode, {
      statusType: 'connected-relay',
      label: '公网中转',
      detail: '可以开始传输',
      compactLabel: '公网中转',
    });
  });
}

for (const mode of ['p2p', 'relay'] as const) {
  test(`presents an unknown ${mode} route with neutral wording`, () => {
    const expected = mode === 'p2p'
      ? {
        statusType: 'connected-unknown' as const,
        label: 'P2P 已连接（路径检测中）',
        detail: '路径仍在确认，不影响传输',
        compactLabel: '路径检测中',
      }
      : {
        statusType: 'connected-unknown' as const,
        label: '服务器中转（网络范围未知）',
        detail: '路径仍在确认，不影响传输',
        compactLabel: '网络范围未知',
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
    label: 'P2P 已连接（路径检测中）',
    detail: '路径仍在确认，不影响传输',
    compactLabel: '路径检测中',
  });
});
