import assert from 'node:assert/strict';
import test from 'node:test';

import {
  UNKNOWN_SERVER_NETWORK_HINT,
  classifySelectedCandidatePair,
  parseServerNetworkHint,
  relayRouteSnapshot,
  unknownRouteSnapshot,
} from './networkRoute.ts';
import { INITIAL_CONNECTION_ROUTE_STATE } from './connectionRouteState.ts';

function selectedPairReports(options: {
  local: string;
  remote: string;
  protocol?: string;
  selectedPairId?: string;
  extraPairs?: number;
  state?: string;
  nominated?: boolean;
  rtt?: unknown;
}): Array<Record<string, unknown>> {
  const pairId = options.selectedPairId ?? 'pair-1';
  const reports: Array<Record<string, unknown>> = [
    { id: 'transport-1', type: 'transport', selectedCandidatePairId: pairId },
    {
      id: pairId,
      type: 'candidate-pair',
      localCandidateId: 'local-1',
      remoteCandidateId: 'remote-1',
      state: options.state ?? 'succeeded',
      nominated: options.nominated ?? true,
      currentRoundTripTime: options.rtt ?? 0.012,
      localAddress: '192.0.2.1',
      remoteAddress: '198.51.100.2',
    },
    {
      id: 'local-1',
      type: 'local-candidate',
      candidateType: options.local,
      protocol: options.protocol,
      address: '192.0.2.1',
      port: 1234,
      url: 'turn:private.example.test',
    },
    {
      id: 'remote-1',
      type: 'remote-candidate',
      candidateType: options.remote,
      protocol: options.protocol,
      address: '198.51.100.2',
      port: 5678,
      url: 'stun:private.example.test',
    },
  ];

  for (let index = 0; index < (options.extraPairs ?? 0); index += 1) {
    reports.push({
      id: `pair-extra-${index}`,
      type: 'candidate-pair',
      localCandidateId: 'local-1',
      remoteCandidateId: 'remote-1',
      state: 'succeeded',
      nominated: true,
    });
  }

  return reports;
}

test('parses a complete server hint while discarding unrecognized address fields', () => {
  const hint = parseServerNetworkHint(JSON.parse(JSON.stringify({
    sameEgress: true,
    relayScope: 'lan',
    confidence: 'confirmed',
    address: '203.0.113.99',
    ip: '203.0.113.99',
    port: 3478,
    url: 'turn:private.example.test',
  })));

  assert.deepEqual(hint, {
    sameEgress: true,
    relayScope: 'lan',
    confidence: 'confirmed',
  });
  assert.deepEqual(Object.keys(hint).sort(), ['confidence', 'relayScope', 'sameEgress']);
  assert.equal('address' in hint, false);
  assert.equal('ip' in hint, false);
  assert.equal('port' in hint, false);
  assert.equal('url' in hint, false);
});

test('rejects a server hint with missing required fields', () => {
  assert.equal(
    parseServerNetworkHint({ sameEgress: true, relayScope: 'lan' }),
    UNKNOWN_SERVER_NETWORK_HINT,
  );
});

test('rejects a server hint with invalid known fields', () => {
  assert.equal(
    parseServerNetworkHint({ sameEgress: true, relayScope: 'internet', confidence: 'confirmed' }),
    UNKNOWN_SERVER_NETWORK_HINT,
  );
});

test('rejects truthy non-boolean sameEgress values', () => {
  assert.equal(
    parseServerNetworkHint({ sameEgress: 'true', relayScope: 'lan', confidence: 'likely' }),
    UNKNOWN_SERVER_NETWORK_HINT,
  );
});

test('unknown server hint is frozen and invalid input returns its exact value', () => {
  assert.equal(Object.isFrozen(UNKNOWN_SERVER_NETWORK_HINT), true);
  assert.equal(parseServerNetworkHint(null), UNKNOWN_SERVER_NETWORK_HINT);
  assert.equal(parseServerNetworkHint([]), UNKNOWN_SERVER_NETWORK_HINT);
});

test('initial published route values are frozen, deterministic, and address-free', () => {
  assert.equal(Object.isFrozen(INITIAL_CONNECTION_ROUTE_STATE), true);
  assert.equal(Object.isFrozen(INITIAL_CONNECTION_ROUTE_STATE.routeSnapshot), true);
  assert.equal(Object.isFrozen(INITIAL_CONNECTION_ROUTE_STATE.serverNetworkHint), true);
  assert.deepEqual(INITIAL_CONNECTION_ROUTE_STATE, {
    routeSnapshot: {
      kind: 'unknown',
      confidence: 'unknown',
      transportEpoch: 0,
      observedAt: 0,
    },
    serverNetworkHint: {
      sameEgress: false,
      relayScope: 'unknown',
      confidence: 'unknown',
    },
    routeRecommendation: null,
  });
  assert.deepEqual(Object.keys(INITIAL_CONNECTION_ROUTE_STATE.routeSnapshot).sort(), [
    'confidence',
    'kind',
    'observedAt',
    'transportEpoch',
  ]);
});

test('host candidates using UDP classify as likely LAN P2P', () => {
  const route = classifySelectedCandidatePair(selectedPairReports({
    local: 'host', remote: 'host', protocol: 'udp',
  }), 7, 1_000);

  assert.deepEqual(route, {
    kind: 'p2p-lan',
    confidence: 'likely',
    transportEpoch: 7,
    candidateProtocol: 'udp',
    localCandidateType: 'host',
    remoteCandidateType: 'host',
    currentRttMs: 12,
    observedAt: 1_000,
  });
});

test('relay on either side classifies TURN without retaining network addresses', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'relay', protocol: 'udp' });
  const route = classifySelectedCandidatePair(reports, 7, 1_000);

  assert.equal(route.kind, 'p2p-turn');
  assert.equal(route.confidence, 'confirmed');
  assert.equal(route.transportEpoch, 7);
  assert.equal(route.currentRttMs, 12);
  assert.deepEqual(Object.keys(route).sort(), [
    'candidateProtocol',
    'confidence',
    'currentRttMs',
    'kind',
    'localCandidateType',
    'observedAt',
    'remoteCandidateType',
    'transportEpoch',
  ]);
});

test('server-reflexive and peer-reflexive candidates classify as direct P2P', () => {
  const route = classifySelectedCandidatePair(selectedPairReports({
    local: 'srflx', remote: 'prflx', protocol: 'udp',
  }), 2, 500);

  assert.equal(route.kind, 'p2p-direct');
  assert.equal(route.confidence, 'confirmed');
});

test('host candidates using TCP classify as direct P2P', () => {
  const route = classifySelectedCandidatePair(selectedPairReports({
    local: 'host', remote: 'host', protocol: 'tcp',
  }), 3, 600);

  assert.equal(route.kind, 'p2p-direct');
  assert.equal(route.confidence, 'confirmed');
  assert.equal(route.candidateProtocol, 'tcp');
});

test('prefers the selected transport pair over another nominated pair', () => {
  const reports = selectedPairReports({
    local: 'host', remote: 'host', protocol: 'udp', extraPairs: 1,
  });
  const route = classifySelectedCandidatePair(reports, 4, 700);

  assert.equal(route.kind, 'p2p-lan');
});

test('uses exactly one nominated succeeded pair when no transport selection exists', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' })
    .filter(report => report.type !== 'transport');
  const route = classifySelectedCandidatePair(reports, 4, 700);

  assert.equal(route.kind, 'p2p-lan');
});

test('returns unknown for disagreement between selected transport pairs', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' });
  reports.push({ id: 'transport-2', type: 'transport', selectedCandidatePairId: 'pair-2' });
  reports.push({
    id: 'pair-2', type: 'candidate-pair', localCandidateId: 'local-1', remoteCandidateId: 'remote-1',
    state: 'succeeded', nominated: true,
  });

  assert.deepEqual(classifySelectedCandidatePair(reports, 4, 700), unknownRouteSnapshot(4, 700));
});

test('returns unknown when any transport report lacks a selected pair ID', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' });
  reports.push({ id: 'transport-redacted', type: 'transport' });

  assert.deepEqual(classifySelectedCandidatePair(reports, 4, 700), unknownRouteSnapshot(4, 700));
});

test('returns unknown when fallback finds multiple nominated succeeded pairs', () => {
  const reports = selectedPairReports({
    local: 'host', remote: 'host', protocol: 'udp', extraPairs: 1,
  }).filter(report => report.type !== 'transport');

  assert.deepEqual(classifySelectedCandidatePair(reports, 4, 700), unknownRouteSnapshot(4, 700));
});

test('returns unknown for missing, redacted, or failed selected-pair reports', () => {
  const missing = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' })
    .filter(report => report.id !== 'remote-1');
  const redacted = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' });
  delete redacted[2].candidateType;
  const failed = selectedPairReports({
    local: 'host', remote: 'host', protocol: 'udp', state: 'failed',
  });

  assert.deepEqual(classifySelectedCandidatePair(missing, 5, 800), unknownRouteSnapshot(5, 800));
  assert.deepEqual(classifySelectedCandidatePair(redacted, 5, 800), unknownRouteSnapshot(5, 800));
  assert.deepEqual(classifySelectedCandidatePair(failed, 5, 800), unknownRouteSnapshot(5, 800));
});

test('returns unknown when selected pair IDs do not resolve to candidate reports', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' });
  reports[2].type = 'candidate-pair';

  assert.deepEqual(classifySelectedCandidatePair(reports, 5, 800), unknownRouteSnapshot(5, 800));
});

test('returns unknown for an unsupported explicit candidate protocol', () => {
  const reports = selectedPairReports({ local: 'host', remote: 'relay', protocol: 'quic' });

  assert.deepEqual(classifySelectedCandidatePair(reports, 5, 800), unknownRouteSnapshot(5, 800));
});

test('omits non-finite and negative RTT values', () => {
  for (const rtt of [Number.NaN, Number.POSITIVE_INFINITY, -0.001]) {
    const route = classifySelectedCandidatePair(selectedPairReports({
      local: 'host', remote: 'host', protocol: 'udp', rtt,
    }), 6, 900);
    assert.equal(route.currentRttMs, undefined);
  }
});

test('maps relay hint scope without inventing confidence', () => {
  const lan = relayRouteSnapshot({ sameEgress: true, relayScope: 'lan', confidence: 'likely' }, 8, 1_100);
  const wan = relayRouteSnapshot({ sameEgress: false, relayScope: 'wan', confidence: 'confirmed' }, 8, 1_100);
  const unknown = relayRouteSnapshot(UNKNOWN_SERVER_NETWORK_HINT, 8, 1_100);

  assert.equal(lan.kind, 'relay-lan');
  assert.equal(lan.confidence, 'likely');
  assert.equal(wan.kind, 'relay-wan');
  assert.equal(wan.confidence, 'confirmed');
  assert.deepEqual(unknown, unknownRouteSnapshot(8, 1_100));
});

test('recognizes two private host addresses without publishing them or mistaking mDNS for private IP', () => {
  const pair = selectedPairReports({ local: 'host', remote: 'host', protocol: 'udp' });
  pair[2].address = '192.168.1.2';
  pair[3].address = '192.168.1.3';
  const sample = classifySelectedCandidatePair(pair, 1, 1000);
  assert.equal(sample.privatePair, true);
  assert.ok(!JSON.stringify(sample).includes('192.168.'));
  for (const address of ['unknown.local', '172.32.1.1', '2001:db8::1', undefined]) {
    pair[3].address = address;
    assert.equal(classifySelectedCandidatePair(pair, 1, 1000).privatePair, undefined);
  }
});
