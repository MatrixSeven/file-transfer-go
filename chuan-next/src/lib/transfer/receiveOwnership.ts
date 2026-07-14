export interface ReceiveOwnerScope<T extends object> {
  readonly fileId: string;
  readonly owner: T;
  readonly transportEpoch: number;
  readonly generation: string;
}

export function captureReceiveOwner<T extends object>(
  fileId: string,
  owner: T,
  transportEpoch: number,
  generation: string,
): ReceiveOwnerScope<T> {
  return { fileId, owner, transportEpoch, generation };
}

export function isCurrentReceiveOwner<T extends object>(
  currentOwner: T | undefined,
  currentTransportEpoch: number,
  scope: ReceiveOwnerScope<T>,
  currentGeneration: string | undefined,
): boolean {
  return currentOwner === scope.owner
    && currentTransportEpoch === scope.transportEpoch
    && currentGeneration === scope.generation;
}
