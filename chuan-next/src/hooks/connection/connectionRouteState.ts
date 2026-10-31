import {
  UNKNOWN_SERVER_NETWORK_HINT,
  parseServerNetworkHint,
  relayRouteSnapshot,
  unknownRouteSnapshot,
  type RouteSnapshot,
  type ServerNetworkHint,
} from './networkRoute.ts';
import {
  recommendRoute,
  type RouteCandidate,
  type RouteRecommendation,
} from './routePolicy.ts';

export interface ConnectionRouteState {
  readonly routeSnapshot: RouteSnapshot;
  readonly serverNetworkHint: ServerNetworkHint;
  readonly routeRecommendation: RouteRecommendation | null;
}

export interface RouteShadowLogEntry {
  readonly key: string;
  readonly details: {
    readonly transportEpoch: number;
    readonly active: RouteRecommendation['active'];
    readonly recommended: RouteRecommendation['recommended'];
    readonly reason: RouteRecommendation['reason'];
    readonly wouldSwitch: boolean;
  };
}

export interface RelayRouteAuthorityEvidence {
  readonly transportMode: 'p2p' | 'relay';
  readonly relayIsCurrent: boolean;
  readonly relayIsAuthenticated: boolean;
  readonly relayIsOpen: boolean;
}

export class RoutePublicationAuthority<Attempt extends object> {
  private current: Attempt | null = null;

  enable(attempt: Attempt): void {
    this.current = attempt;
  }

  admits(attempt: Attempt | null): boolean {
    return attempt !== null && this.current === attempt;
  }

  revoke(attempt?: Attempt): boolean {
    if (this.current === null || (attempt !== undefined && this.current !== attempt)) {
      return false;
    }
    this.current = null;
    return true;
  }
}

export type ConnectionRouteResetCause =
  | 'new-attempt'
  | 'disconnect'
  | 'room-replacement'
  | 'protocol-error'
  | 'teardown';

export type ConnectionRouteEvent =
  | {
    readonly type: 'reset';
    readonly cause: ConnectionRouteResetCause;
    readonly transportEpoch: number;
  }
  | {
    readonly type: 'network-hint';
    readonly source: 'session' | 'peer' | 'relay';
    readonly admitted: boolean;
    readonly value: unknown;
    readonly relayReady: boolean;
  }
  | {
    readonly type: 'route-snapshot';
    readonly admitted: boolean;
    readonly snapshot: RouteSnapshot;
    readonly relayReady: boolean;
  }
  | {
    readonly type: 'relay-authority';
    readonly admitted: boolean;
    readonly value: unknown;
    readonly transportEpoch: number;
    readonly observedAt: number;
  };

const INITIAL_ROUTE_SNAPSHOT = Object.freeze(unknownRouteSnapshot(0, 0));

export const INITIAL_CONNECTION_ROUTE_STATE: ConnectionRouteState = Object.freeze({
  routeSnapshot: INITIAL_ROUTE_SNAPSHOT,
  serverNetworkHint: UNKNOWN_SERVER_NETWORK_HINT,
  routeRecommendation: null,
});

export function connectionRouteTransition(
  state: ConnectionRouteState,
  event: ConnectionRouteEvent,
): ConnectionRouteState {
  switch (event.type) {
    case 'reset':
      return resetRouteState(event.transportEpoch);
    case 'network-hint': {
      if (!event.admitted) return state;
      const hint = parseServerNetworkHint(event.value);
      return {
        routeSnapshot: state.routeSnapshot,
        serverNetworkHint: hint,
        routeRecommendation: hasPublishedRoute(state.routeSnapshot)
          ? recommendPublishedRoute(state.routeSnapshot, hint, event.relayReady)
          : null,
      };
    }
    case 'route-snapshot':
      if (!event.admitted) return state;
      return {
        routeSnapshot: event.snapshot,
        serverNetworkHint: state.serverNetworkHint,
        routeRecommendation: recommendPublishedRoute(
          event.snapshot,
          state.serverNetworkHint,
          event.relayReady,
        ),
      };
    case 'relay-authority': {
      if (!event.admitted) return state;
      const hint = parseServerNetworkHint(event.value);
      const snapshot = relayRouteSnapshot(hint, event.transportEpoch, event.observedAt);
      return {
        routeSnapshot: snapshot,
        serverNetworkHint: hint,
        routeRecommendation: recommendPublishedRoute(snapshot, hint, true),
      };
    }
  }
}

export function recommendPublishedRoute(
  snapshot: RouteSnapshot,
  hint: ServerNetworkHint,
  relayReady: boolean,
): RouteRecommendation {
  const active = routeCandidate(snapshot.kind, true);
  const relay = relayRouteSnapshot(hint, snapshot.transportEpoch, snapshot.observedAt);
  return recommendRoute(active, [routeCandidate(relay.kind, relayReady)]);
}

export function hasAuthoritativeRelayRoute({
  transportMode,
  relayIsCurrent,
  relayIsAuthenticated,
  relayIsOpen,
}: RelayRouteAuthorityEvidence): boolean {
  return transportMode === 'relay'
    && relayIsCurrent
    && relayIsAuthenticated
    && relayIsOpen;
}

export function createRouteShadowLogEntry(
  previousKey: string | null,
  snapshot: RouteSnapshot,
  recommendation: RouteRecommendation,
): RouteShadowLogEntry | null {
  const key = [
    snapshot.transportEpoch,
    recommendation.active,
    recommendation.recommended,
    recommendation.reason,
  ].join('|');
  if (key === previousKey) return null;

  return {
    key,
    details: {
      transportEpoch: snapshot.transportEpoch,
      active: recommendation.active,
      recommended: recommendation.recommended,
      reason: recommendation.reason,
      wouldSwitch: recommendation.wouldSwitch,
    },
  };
}

function resetRouteState(transportEpoch: number): ConnectionRouteState {
  if (transportEpoch === 0) return INITIAL_CONNECTION_ROUTE_STATE;
  return {
    routeSnapshot: Object.freeze(unknownRouteSnapshot(transportEpoch, 0)),
    serverNetworkHint: UNKNOWN_SERVER_NETWORK_HINT,
    routeRecommendation: null,
  };
}

function hasPublishedRoute(snapshot: RouteSnapshot): boolean {
  return snapshot.observedAt !== 0;
}

function routeCandidate(kind: RouteCandidate['kind'], ready: boolean): RouteCandidate {
  return {
    kind,
    health: kind === 'unknown' ? 'unknown' : 'healthy',
    ready,
  };
}
