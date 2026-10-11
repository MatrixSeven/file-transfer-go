import type { RouteKind } from './networkRoute.ts';

export type RouteHealth = 'healthy' | 'degraded' | 'unknown';

export interface RouteCandidate {
  readonly kind: RouteKind;
  readonly health: RouteHealth;
  readonly ready: boolean;
}

export interface RouteRecommendation {
  readonly active: RouteKind;
  readonly recommended: RouteKind;
  readonly reason:
    | 'keep-best-healthy'
    | 'prefer-local-direct'
    | 'prefer-local-relay'
    | 'replace-degraded-local-direct'
    | 'no-ready-alternative';
  readonly wouldSwitch: boolean;
}

const ROUTE_RANK: Readonly<Record<RouteKind, number>> = {
  'p2p-lan': 5,
  'relay-lan': 4,
  'p2p-direct': 3,
  'p2p-turn': 2,
  'relay-wan': 1,
  unknown: 0,
};

export function recommendRoute(
  active: RouteCandidate,
  alternatives: readonly RouteCandidate[],
): RouteRecommendation {
  const bestAlternative = selectBestReadyHealthy(alternatives);
  const activeIsReadyHealthy = isReadyHealthy(active);

  if (!activeIsReadyHealthy && bestAlternative === undefined) {
    return recommendation(active.kind, active.kind, 'no-ready-alternative');
  }

  if (
    activeIsReadyHealthy
    && (bestAlternative === undefined || ROUTE_RANK[bestAlternative] <= ROUTE_RANK[active.kind])
  ) {
    return recommendation(active.kind, active.kind, 'keep-best-healthy');
  }

  const recommended = bestAlternative!;
  return recommendation(active.kind, recommended, reasonFor(active, recommended));
}

function selectBestReadyHealthy(alternatives: readonly RouteCandidate[]): RouteKind | undefined {
  let best: RouteKind | undefined;

  for (const alternative of alternatives) {
    if (!isReadyHealthy(alternative)) continue;
    if (best === undefined || ROUTE_RANK[alternative.kind] > ROUTE_RANK[best]) {
      best = alternative.kind;
    }
  }

  return best;
}

function isReadyHealthy(candidate: RouteCandidate): boolean {
  return candidate.ready && candidate.health === 'healthy';
}

function reasonFor(
  active: RouteCandidate,
  recommended: RouteKind,
): RouteRecommendation['reason'] {
  if (recommended === 'p2p-lan') return 'prefer-local-direct';
  if (recommended === 'relay-lan') {
    return active.kind === 'p2p-lan' && !isReadyHealthy(active)
      ? 'replace-degraded-local-direct'
      : 'prefer-local-relay';
  }
  return 'keep-best-healthy';
}

function recommendation(
  active: RouteKind,
  recommended: RouteKind,
  reason: RouteRecommendation['reason'],
): RouteRecommendation {
  return {
    active,
    recommended,
    reason,
    wouldSwitch: recommended !== active,
  };
}
