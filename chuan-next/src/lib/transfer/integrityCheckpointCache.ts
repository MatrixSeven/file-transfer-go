import { ZERO_INTEGRITY_HASH } from './fileTransferState.ts';

export interface IntegrityCheckpoint {
  readonly chunkIndex: number;
  readonly integrityHash: string;
}

/** Sparse sender-side chain hashes, isolated by negotiated chunk layout. */
export class IntegrityCheckpointCache {
  private readonly layouts = new Map<number, Map<number, string>>();

  record(chunkSize: number, chunkIndex: number, integrityHash: string): void {
    let checkpoints = this.layouts.get(chunkSize);
    if (!checkpoints) {
      checkpoints = new Map([[0, ZERO_INTEGRITY_HASH]]);
      this.layouts.set(chunkSize, checkpoints);
    }
    checkpoints.set(chunkIndex, integrityHash);
  }

  nearest(chunkSize: number, targetChunk: number): IntegrityCheckpoint {
    const checkpoints = this.layouts.get(chunkSize);
    if (!checkpoints) return { chunkIndex: 0, integrityHash: ZERO_INTEGRITY_HASH };

    let nearestChunk = 0;
    let nearestHash = checkpoints.get(0) ?? ZERO_INTEGRITY_HASH;
    for (const [chunkIndex, integrityHash] of checkpoints) {
      if (chunkIndex <= targetChunk && chunkIndex >= nearestChunk) {
        nearestChunk = chunkIndex;
        nearestHash = integrityHash;
      }
    }
    return { chunkIndex: nearestChunk, integrityHash: nearestHash };
  }

  count(chunkSize: number): number {
    return this.layouts.get(chunkSize)?.size ?? 0;
  }
}
