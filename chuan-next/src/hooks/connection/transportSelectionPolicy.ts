export interface RelaySelectionState {
  readonly p2pEstablished: boolean;
  readonly transferActive: boolean;
  readonly relayAllowed: boolean;
  readonly transportMode: 'p2p' | 'relay';
}

/** WS is an initial connection fallback, never a replacement for established P2P. */
export function maySelectRelay(state: RelaySelectionState): boolean {
  return state.relayAllowed
    && !state.p2pEstablished
    && !state.transferActive
    && state.transportMode === 'p2p';
}
