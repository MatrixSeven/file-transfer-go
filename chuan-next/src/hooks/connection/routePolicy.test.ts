import assert from 'node:assert/strict';
import test from 'node:test';

import { recommendRoute, type RouteCandidate } from './routePolicy.ts';

function candidate(
  kind: RouteCandidate['kind'],
  health: RouteCandidate['health'] = 'healthy',
  ready = true,
): RouteCandidate {
  return { kind, health, ready };
}

test('selects the highest-ranked ready healthy route', () => {
  const got = recommendRoute(candidate('unknown', 'degraded'), [
    candidate('relay-wan'),
    candidate('p2p-turn'),
    candidate('p2p-direct'),
    candidate('relay-lan'),
    candidate('p2p-lan'),
  ]);

  assert.deepEqual(got, {
    active: 'unknown',
    recommended: 'p2p-lan',
    reason: 'prefer-local-direct',
    wouldSwitch: true,
  });
});

test('coalesces duplicate kinds without depending on input order', () => {
  const alternatives = [
    candidate('p2p-lan', 'degraded'),
    candidate('relay-lan'),
    candidate('p2p-lan', 'healthy', false),
    candidate('p2p-lan'),
  ];
  const reversed = [...alternatives].reverse();

  const first = recommendRoute(candidate('p2p-direct', 'degraded'), alternatives);
  const second = recommendRoute(candidate('p2p-direct', 'degraded'), reversed);

  assert.deepEqual(first, {
    active: 'p2p-direct',
    recommended: 'p2p-lan',
    reason: 'prefer-local-direct',
    wouldSwitch: true,
  });
  assert.deepEqual(second, first);
});

test('reports no ready alternative when the active route is not ready healthy', () => {
  const got = recommendRoute(candidate('p2p-lan', 'degraded'), [
    candidate('relay-lan', 'healthy', false),
    candidate('p2p-direct', 'unknown'),
  ]);

  assert.deepEqual(got, {
    active: 'p2p-lan',
    recommended: 'p2p-lan',
    reason: 'no-ready-alternative',
    wouldSwitch: false,
  });
});

for (const active of ['p2p-direct', 'p2p-turn', 'unknown'] as const) {
  test(`${active} yields to local relay`, () => {
    const got = recommendRoute(
      candidate(active),
      [candidate('relay-lan')],
    );

    assert.equal(got.recommended, 'relay-lan');
    assert.equal(got.reason, 'prefer-local-relay');
    assert.equal(got.wouldSwitch, true);
  });
}

test('keeps a healthy local P2P route over a healthy local relay', () => {
  const got = recommendRoute(candidate('p2p-lan'), [candidate('relay-lan')]);

  assert.deepEqual(got, {
    active: 'p2p-lan',
    recommended: 'p2p-lan',
    reason: 'keep-best-healthy',
    wouldSwitch: false,
  });
});

test('replaces degraded local P2P with a ready healthy local relay', () => {
  const got = recommendRoute(candidate('p2p-lan', 'degraded'), [candidate('relay-lan')]);

  assert.deepEqual(got, {
    active: 'p2p-lan',
    recommended: 'relay-lan',
    reason: 'replace-degraded-local-direct',
    wouldSwitch: true,
  });
});

test('does not replace healthy direct P2P with public relay', () => {
  const got = recommendRoute(candidate('p2p-direct'), [candidate('relay-wan')]);

  assert.deepEqual(got, {
    active: 'p2p-direct',
    recommended: 'p2p-direct',
    reason: 'keep-best-healthy',
    wouldSwitch: false,
  });
});

test('does not let degraded or unknown alternatives displace a healthy active route', () => {
  const got = recommendRoute(candidate('p2p-direct'), [
    candidate('p2p-lan', 'degraded'),
    candidate('relay-lan', 'unknown'),
  ]);

  assert.deepEqual(got, {
    active: 'p2p-direct',
    recommended: 'p2p-direct',
    reason: 'keep-best-healthy',
    wouldSwitch: false,
  });
});
