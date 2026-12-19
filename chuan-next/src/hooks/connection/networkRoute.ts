export type RouteKind =
  | 'p2p-lan'
  | 'p2p-direct'
  | 'p2p-turn'
  | 'relay-lan'
  | 'relay-wan'
  | 'unknown';

export type RouteConfidence = 'confirmed' | 'likely' | 'unknown';

export interface ServerNetworkHint {
  readonly sameEgress: boolean;
  readonly relayScope: 'lan' | 'wan' | 'unknown';
  readonly confidence: RouteConfidence;
}

export interface RouteSnapshot {
  readonly kind: RouteKind;
  readonly confidence: RouteConfidence;
  readonly transportEpoch: number;
  readonly candidateProtocol?: 'udp' | 'tcp';
  readonly localCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  readonly remoteCandidateType?: 'host' | 'srflx' | 'prflx' | 'relay';
  readonly currentRttMs?: number;
  readonly privatePair?: true;
  readonly applicationThroughputBps?: number;
  readonly receiverLagBytes?: number;
  readonly observedAt: number;
}

type CandidateType = NonNullable<RouteSnapshot['localCandidateType']>;
type CandidateProtocol = NonNullable<RouteSnapshot['candidateProtocol']>;

export const UNKNOWN_SERVER_NETWORK_HINT: ServerNetworkHint = Object.freeze({
  sameEgress: false,
  relayScope: 'unknown',
  confidence: 'unknown',
});

export function unknownRouteSnapshot(epoch: number, now = Date.now()): RouteSnapshot {
  return {
    kind: 'unknown',
    confidence: 'unknown',
    transportEpoch: epoch,
    observedAt: now,
  };
}

export function parseServerNetworkHint(value: unknown): ServerNetworkHint {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return UNKNOWN_SERVER_NETWORK_HINT;
  }

  try {
    const { sameEgress, relayScope, confidence } = value as Record<string, unknown>;
    if (
      typeof sameEgress !== 'boolean'
      || !isRelayScope(relayScope)
      || !isRouteConfidence(confidence)
    ) {
      return UNKNOWN_SERVER_NETWORK_HINT;
    }

    return { sameEgress, relayScope, confidence };
  } catch {
    return UNKNOWN_SERVER_NETWORK_HINT;
  }
}

export function classifySelectedCandidatePair(
  reports: Iterable<Record<string, unknown>>,
  epoch: number,
  now: number,
): RouteSnapshot {
  const reportsById = new Map<string, Record<string, unknown>>();
  const candidatePairs: Record<string, unknown>[] = [];
  const selectedPairIds = new Set<string>();
  let hasMalformedTransport = false;

  for (const report of reports) {
    if (!isRecord(report)) continue;

    const id = readString(report, 'id');
    if (id !== undefined) reportsById.set(id, report);

    if (readString(report, 'type') === 'candidate-pair') candidatePairs.push(report);

    if (readString(report, 'type') === 'transport') {
      const selectedPairId = readString(report, 'selectedCandidatePairId');
      if (selectedPairId === undefined) {
        hasMalformedTransport = true;
      } else {
        selectedPairIds.add(selectedPairId);
      }
    }
  }

  if (hasMalformedTransport || selectedPairIds.size > 1) return unknownRouteSnapshot(epoch, now);

  const selectedPair = selectedPairIds.size === 1
    ? reportsById.get(selectedPairIds.values().next().value!)
    : selectFallbackPair(candidatePairs);
  if (!isSucceededPair(selectedPair)) return unknownRouteSnapshot(epoch, now);

  const localCandidate = reportsById.get(readString(selectedPair, 'localCandidateId') ?? '');
  const remoteCandidate = reportsById.get(readString(selectedPair, 'remoteCandidateId') ?? '');
  if (
    readString(localCandidate, 'type') !== 'local-candidate'
    || readString(remoteCandidate, 'type') !== 'remote-candidate'
  ) {
    return unknownRouteSnapshot(epoch, now);
  }
  const localCandidateType = readCandidateType(localCandidate);
  const remoteCandidateType = readCandidateType(remoteCandidate);
  if (localCandidateType === undefined || remoteCandidateType === undefined) {
    return unknownRouteSnapshot(epoch, now);
  }

  const candidateProtocol = resolveProtocol(localCandidate, remoteCandidate);
  if (candidateProtocol === 'inconsistent' || candidateProtocol === 'invalid') {
    return unknownRouteSnapshot(epoch, now);
  }

  const classification = classifyCandidateTypes(
    localCandidateType,
    remoteCandidateType,
    candidateProtocol,
  );
  if (classification === undefined) return unknownRouteSnapshot(epoch, now);

  const currentRttMs = readCurrentRttMs(selectedPair);
  const privatePair = localCandidateType === 'host' && remoteCandidateType === 'host'
    && isPrivateHost(localCandidate) && isPrivateHost(remoteCandidate);
  return {
    kind: classification.kind,
    ...(privatePair ? { privatePair: true as const } : {}),
    confidence: classification.confidence,
    transportEpoch: epoch,
    ...(candidateProtocol === undefined ? {} : { candidateProtocol }),
    localCandidateType,
    remoteCandidateType,
    ...(currentRttMs === undefined ? {} : { currentRttMs }),
    observedAt: now,
  };
}

export function relayRouteSnapshot(
  hint: ServerNetworkHint,
  epoch: number,
  now = Date.now(),
): RouteSnapshot {
  if (hint.relayScope === 'unknown') return unknownRouteSnapshot(epoch, now);

  return {
    kind: hint.relayScope === 'lan' ? 'relay-lan' : 'relay-wan',
    confidence: hint.confidence,
    transportEpoch: epoch,
    observedAt: now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(report: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = report?.[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isSucceededPair(report: Record<string, unknown> | undefined): report is Record<string, unknown> {
  return readString(report, 'type') === 'candidate-pair'
    && readString(report, 'state') === 'succeeded';
}

function selectFallbackPair(
  candidatePairs: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  const nominatedSucceededPairs = candidatePairs.filter(pair =>
    isSucceededPair(pair) && pair.nominated === true,
  );
  return nominatedSucceededPairs.length === 1 ? nominatedSucceededPairs[0] : undefined;
}

function readCandidateType(report: Record<string, unknown> | undefined): CandidateType | undefined {
  const type = readString(report, 'candidateType');
  return isCandidateType(type) ? type : undefined;
}

function isCandidateType(value: unknown): value is CandidateType {
  return value === 'host' || value === 'srflx' || value === 'prflx' || value === 'relay';
}

function resolveProtocol(
  localCandidate: Record<string, unknown> | undefined,
  remoteCandidate: Record<string, unknown> | undefined,
): CandidateProtocol | undefined | 'inconsistent' | 'invalid' {
  const localProtocol = readProtocol(localCandidate);
  const remoteProtocol = readProtocol(remoteCandidate);
  if (localProtocol === 'invalid' || remoteProtocol === 'invalid') return 'invalid';
  if (localProtocol !== undefined && remoteProtocol !== undefined && localProtocol !== remoteProtocol) {
    return 'inconsistent';
  }
  return localProtocol ?? remoteProtocol;
}

function readProtocol(
  report: Record<string, unknown> | undefined,
): CandidateProtocol | undefined | 'invalid' {
  if (report === undefined || !Object.prototype.hasOwnProperty.call(report, 'protocol')) {
    return undefined;
  }

  const protocol = report.protocol;
  return protocol === 'udp' || protocol === 'tcp' ? protocol : 'invalid';
}

// Keep only a boolean. A hidden address or mDNS name is not evidence of a private IP.
function isPrivateHost(candidate: Record<string, unknown> | undefined): boolean {
  const address = readString(candidate, 'address') ?? readString(candidate, 'ip') ?? '';
  if (/^f[cd][a-f0-9]{2}:[a-f0-9:]+$/i.test(address)) return true;
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return false;
  const [a, b, c, d] = address.split('.').map(Number);
  return Math.max(a, b, c, d) <= 255 &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168));
}

function readCurrentRttMs(report: Record<string, unknown>): number | undefined {
  const rttSeconds = report.currentRoundTripTime;
  if (typeof rttSeconds !== 'number' || !Number.isFinite(rttSeconds) || rttSeconds < 0) {
    return undefined;
  }

  const rttMs = rttSeconds * 1_000;
  return Number.isFinite(rttMs) ? rttMs : undefined;
}

function classifyCandidateTypes(
  localCandidateType: CandidateType,
  remoteCandidateType: CandidateType,
  candidateProtocol: CandidateProtocol | undefined,
): { kind: RouteKind; confidence: RouteConfidence } | undefined {
  if (localCandidateType === 'relay' || remoteCandidateType === 'relay') {
    return { kind: 'p2p-turn', confidence: 'confirmed' };
  }

  if (localCandidateType === 'host' && remoteCandidateType === 'host') {
    if (candidateProtocol === 'udp') return { kind: 'p2p-lan', confidence: 'likely' };
    if (candidateProtocol === 'tcp') return { kind: 'p2p-direct', confidence: 'confirmed' };
    return undefined;
  }

  if (localCandidateType === 'srflx' || localCandidateType === 'prflx'
    || remoteCandidateType === 'srflx' || remoteCandidateType === 'prflx') {
    return { kind: 'p2p-direct', confidence: 'confirmed' };
  }

  return undefined;
}

function isRelayScope(value: unknown): value is ServerNetworkHint['relayScope'] {
  return value === 'lan' || value === 'wan' || value === 'unknown';
}

function isRouteConfidence(value: unknown): value is RouteConfidence {
  return value === 'confirmed' || value === 'likely' || value === 'unknown';
}
