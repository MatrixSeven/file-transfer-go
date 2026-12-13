import type { RouteKind, ServerNetworkHint } from './networkRoute.ts';

export type LanRelayUpgradeDecision = 'connect' | 'cancel' | 'none';

export interface LanRelayUpgradeState {
  readonly transportMode: 'p2p' | 'relay';
  readonly isPeerConnected: boolean;
  readonly transferActive: boolean;
  readonly activeRoute: RouteKind;
  readonly networkHint: ServerNetworkHint;
}

/**
 * A local relay is preferable only when the server can prove that it is on the
 * LAN and the currently selected P2P route leaves that LAN. Unknown evidence
 * never changes a healthy transport.
 */
export function decideLanRelayUpgrade(
  state: LanRelayUpgradeState,
): LanRelayUpgradeDecision {
  if (state.transportMode !== 'p2p' || !state.isPeerConnected) return 'cancel';
  if (
    state.networkHint.relayScope !== 'lan'
    || state.networkHint.confidence !== 'confirmed'
  ) {
    return 'cancel';
  }
  if (state.activeRoute === 'p2p-lan') return 'cancel';
  if (state.transferActive) return 'none';
  return state.activeRoute === 'p2p-direct' || state.activeRoute === 'p2p-turn'
    ? 'connect'
    : 'none';
}
