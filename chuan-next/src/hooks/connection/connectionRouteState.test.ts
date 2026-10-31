import assert from 'node:assert/strict';
import test from 'node:test';

import {
  INITIAL_CONNECTION_ROUTE_STATE,
  RoutePublicationAuthority,
  connectionRouteTransition,
  hasAuthoritativeRelayRoute,
} from './connectionRouteState.ts';
import { UNKNOWN_SERVER_NETWORK_HINT, type RouteSnapshot } from './networkRoute.ts';

const DIRECT_ROUTE: RouteSnapshot = {
  kind: 'p2p-direct',
  confidence: 'confirmed',
  transportEpoch: 7,
  candidateProtocol: 'udp',
  localCandidateType: 'srflx',
  remoteCandidateType: 'srflx',
  observedAt: 1_000,
};

const LAN_HINT = {
  sameEgress: true,
  relayScope: 'lan',
  confidence: 'confirmed',
} as const;

function publishedState() {
  const withRoute = connectionRouteTransition(INITIAL_CONNECTION_ROUTE_STATE, {
    type: 'route-snapshot',
    admitted: true,
    snapshot: DIRECT_ROUTE,
    relayReady: false,
  });
  return connectionRouteTransition(withRoute, {
    type: 'network-hint',
    source: 'peer',
    admitted: true,
    value: LAN_HINT,
    relayReady: true,
  });
}

for (const cause of [
  'new-attempt',
  'disconnect',
  'room-replacement',
  'protocol-error',
  'teardown',
] as const) {
  test(`${cause} resets route, hint, and recommendation`, () => {
    const next = connectionRouteTransition(publishedState(), {
      type: 'reset',
      cause,
      transportEpoch: 8,
    });

    assert.deepEqual(next, {
      routeSnapshot: {
        kind: 'unknown',
        confidence: 'unknown',
        transportEpoch: 8,
        observedAt: 0,
      },
      serverNetworkHint: {
        sameEgress: false,
        relayScope: 'unknown',
        confidence: 'unknown',
      },
      routeRecommendation: null,
    });
    assert.equal(next.serverNetworkHint, UNKNOWN_SERVER_NETWORK_HINT);
    assert.deepEqual(Object.keys(next.routeSnapshot).sort(), [
      'confidence',
      'kind',
      'observedAt',
      'transportEpoch',
    ]);
  });
}

for (const source of ['session', 'peer', 'relay'] as const) {
  test(`accepts a current ${source} network hint`, () => {
    const next = connectionRouteTransition(INITIAL_CONNECTION_ROUTE_STATE, {
      type: 'network-hint',
      source,
      admitted: true,
      value: LAN_HINT,
      relayReady: false,
    });

    assert.deepEqual(next.serverNetworkHint, LAN_HINT);
    assert.equal(next.routeRecommendation, null);
  });
}

test('ignores stale session, peer, and relay hints without changing published state', () => {
  const state = publishedState();

  for (const source of ['session', 'peer', 'relay'] as const) {
    const next = connectionRouteTransition(state, {
      type: 'network-hint',
      source,
      admitted: false,
      value: {
        sameEgress: false,
        relayScope: 'wan',
        confidence: 'confirmed',
      },
      relayReady: true,
    });
    assert.equal(next, state);
  }
});

test('publishes unknown for an admitted invalid hint without disturbing the active route', () => {
  const state = publishedState();
  const next = connectionRouteTransition(state, {
    type: 'network-hint',
    source: 'peer',
    admitted: true,
    value: { sameEgress: 'yes', relayScope: 'private' },
    relayReady: false,
  });

  assert.equal(next.serverNetworkHint, UNKNOWN_SERVER_NETWORK_HINT);
  assert.equal(next.routeSnapshot, state.routeSnapshot);
  assert.deepEqual(next.routeRecommendation, {
    active: 'p2p-direct',
    recommended: 'p2p-direct',
    reason: 'keep-best-healthy',
    wouldSwitch: false,
  });
});

test('ignores a stale observed route publication', () => {
  const state = publishedState();
  const next = connectionRouteTransition(state, {
    type: 'route-snapshot',
    admitted: false,
    snapshot: { ...DIRECT_ROUTE, kind: 'p2p-lan', observedAt: 2_000 },
    relayReady: true,
  });

  assert.equal(next, state);
});

test('relay authority derives the route from its admitted hint and post-switch epoch', () => {
  const next = connectionRouteTransition(publishedState(), {
    type: 'relay-authority',
    admitted: true,
    value: LAN_HINT,
    transportEpoch: 11,
    observedAt: 2_000,
  });

  assert.deepEqual(next.routeSnapshot, {
    kind: 'relay-lan',
    confidence: 'confirmed',
    transportEpoch: 11,
    observedAt: 2_000,
  });
  assert.deepEqual(next.serverNetworkHint, LAN_HINT);
  assert.deepEqual(next.routeRecommendation, {
    active: 'relay-lan',
    recommended: 'relay-lan',
    reason: 'keep-best-healthy',
    wouldSwitch: false,
  });
});

test('invalid relay authority publishes address-free unknown values without throwing', () => {
  const next = connectionRouteTransition(publishedState(), {
    type: 'relay-authority',
    admitted: true,
    value: { relayScope: 'lan', address: '192.0.2.5' },
    transportEpoch: 12,
    observedAt: 3_000,
  });

  assert.equal(next.serverNetworkHint, UNKNOWN_SERVER_NETWORK_HINT);
  assert.deepEqual(next.routeSnapshot, {
    kind: 'unknown',
    confidence: 'unknown',
    transportEpoch: 12,
    observedAt: 3_000,
  });
  assert.deepEqual(next.routeRecommendation, {
    active: 'unknown',
    recommended: 'unknown',
    reason: 'no-ready-alternative',
    wouldSwitch: false,
  });
});

test('ignores relay authority from a stale socket', () => {
  const state = publishedState();
  const next = connectionRouteTransition(state, {
    type: 'relay-authority',
    admitted: false,
    value: LAN_HINT,
    transportEpoch: 11,
    observedAt: 2_000,
  });

  assert.equal(next, state);
});

test('protocol revocation durably rejects later observer and current-socket hint publications', () => {
  const authority = new RoutePublicationAuthority<object>();
  const attempt = {};
  authority.enable(attempt);
  const published = publishedState();

  assert.equal(authority.revoke(attempt), true);
  const reset = connectionRouteTransition(published, {
    type: 'reset',
    cause: 'protocol-error',
    transportEpoch: 8,
  });
  const afterObserver = connectionRouteTransition(reset, {
    type: 'route-snapshot',
    admitted: authority.admits(attempt),
    snapshot: { ...DIRECT_ROUTE, transportEpoch: 8, observedAt: 4_000 },
    relayReady: false,
  });
  const afterHint = connectionRouteTransition(afterObserver, {
    type: 'network-hint',
    source: 'peer',
    admitted: authority.admits(attempt),
    value: LAN_HINT,
    relayReady: false,
  });

  assert.equal(afterObserver, reset);
  assert.equal(afterHint, reset);
  assert.equal(authority.admits(attempt), false);

  const replacementAttempt = {};
  authority.enable(replacementAttempt);
  assert.equal(authority.admits(attempt), false);
  assert.equal(authority.admits(replacementAttempt), true);
});

test('an open relay candidate preserves a lost P2P route only after relay authority publication', () => {
  assert.equal(hasAuthoritativeRelayRoute({
    transportMode: 'p2p',
    relayIsCurrent: true,
    relayIsAuthenticated: true,
    relayIsOpen: true,
  }), false);
  assert.equal(hasAuthoritativeRelayRoute({
    transportMode: 'relay',
    relayIsCurrent: true,
    relayIsAuthenticated: true,
    relayIsOpen: true,
  }), true);
  assert.equal(hasAuthoritativeRelayRoute({
    transportMode: 'relay',
    relayIsCurrent: false,
    relayIsAuthenticated: true,
    relayIsOpen: true,
  }), false);
});
