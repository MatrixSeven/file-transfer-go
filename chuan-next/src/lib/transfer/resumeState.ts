import {
  createEmptyCheckpoint,
  normalizePersistedCheckpoint,
  type ResumeCheckpointV2,
} from './resumeCheckpoint.ts';

const SAFE_GENERATION = /^[A-Za-z0-9_-]{1,128}$/;

export interface DurableResumeState {
  checkpoint: ResumeCheckpointV2;
  generation: string | null;
  completionGeneration: string | null;
}

export interface DurableResumeTransition {
  generation: string;
  expectedGeneration?: string | null;
  allowReset?: boolean;
  resetAwaitingCompletion?: boolean;
}

export type TransferSaveAdmission =
  | { createOnly: true }
  | { expectedGeneration: string | null };

export function isSafeResumeGeneration(value: unknown): value is string {
  return typeof value === 'string' && SAFE_GENERATION.test(value);
}

export function assertTransferSaveAdmission(
  existingGeneration: string | null | undefined,
  admission: TransferSaveAdmission,
): void {
  if ('createOnly' in admission) {
    if (existingGeneration !== undefined) throw new Error('transfer record already exists');
    return;
  }
  if (existingGeneration === undefined || existingGeneration !== admission.expectedGeneration) {
    throw new Error('transfer record generation compare-and-set failed');
  }
}

export function assertTransferDeleteAdmission(
  current: DurableResumeState,
  expectedGeneration: string | null,
  requireAwaitingCompletion: boolean,
): void {
  if (current.generation !== expectedGeneration) {
    throw new Error('delete generation does not match durable checkpoint');
  }
  if (
    requireAwaitingCompletion
    && (
      !current.checkpoint.awaitingCompletion
      || current.completionGeneration !== expectedGeneration
    )
  ) {
    throw new Error('completion generation does not match durable checkpoint');
  }
}

export function normalizeDurableResumeState(
  value: Record<string, unknown>,
  fileSize: number,
): { compatible: boolean; state: DurableResumeState } {
  const normalized = normalizePersistedCheckpoint(value, fileSize);
  const generation = value.generation === null
    ? null
    : isSafeResumeGeneration(value.generation) ? value.generation : null;
  const completionGeneration = value.completionGeneration === null
    ? null
    : isSafeResumeGeneration(value.completionGeneration) ? value.completionGeneration : null;
  const checkpointNeedsOwner = normalized.checkpoint.committedChunks > 0
    || normalized.checkpoint.awaitingCompletion;
  const generationCompatible = (
    (value.generation === null || isSafeResumeGeneration(value.generation))
    && (!checkpointNeedsOwner || generation !== null)
    && (
      normalized.checkpoint.awaitingCompletion
        ? completionGeneration === generation && generation !== null
        : value.completionGeneration === null
    )
  );

  if (!normalized.compatible || !generationCompatible) {
    return {
      compatible: false,
      state: {
        checkpoint: createEmptyCheckpoint(fileSize),
        generation: null,
        completionGeneration: null,
      },
    };
  }

  return {
    compatible: true,
    state: {
      checkpoint: normalized.checkpoint,
      generation,
      completionGeneration,
    },
  };
}

export function transitionDurableResumeState(
  current: DurableResumeState,
  nextCheckpoint: ResumeCheckpointV2,
  fileSize: number,
  transition: DurableResumeTransition,
): DurableResumeState {
  if (!isSafeResumeGeneration(transition.generation)) {
    throw new Error('resume generation is invalid');
  }
  const normalized = normalizePersistedCheckpoint(
    nextCheckpoint as unknown as Record<string, unknown>,
    fileSize,
  );
  if (!normalized.compatible) throw new Error('invalid transfer checkpoint');

  const hasExpectedGeneration = Object.prototype.hasOwnProperty.call(
    transition,
    'expectedGeneration',
  );
  if (hasExpectedGeneration) {
    const expected = transition.expectedGeneration;
    if (expected !== null && !isSafeResumeGeneration(expected)) {
      throw new Error('expected resume generation is invalid');
    }
    if (current.generation !== expected) {
      throw new Error('resume generation compare-and-set failed');
    }
  } else if (current.generation !== null && current.generation !== transition.generation) {
    throw new Error('resume generation does not own the durable checkpoint');
  }

  if (
    normalized.checkpoint.committedChunks < current.checkpoint.committedChunks
    && !transition.allowReset
  ) {
    throw new Error('resume checkpoint cannot regress');
  }
  if (
    !transition.allowReset
    && normalized.checkpoint.committedChunks === current.checkpoint.committedChunks
    && current.checkpoint.committedChunks > 0
    && (
      normalized.checkpoint.committedBytes !== current.checkpoint.committedBytes
      || normalized.checkpoint.integrityHash !== current.checkpoint.integrityHash
    )
  ) {
    throw new Error('checkpoint conflicts with the committed prefix');
  }
  if (current.checkpoint.awaitingCompletion && !normalized.checkpoint.awaitingCompletion) {
    const exactCompletionReset = transition.allowReset
      && transition.resetAwaitingCompletion
      && hasExpectedGeneration
      && transition.expectedGeneration === current.generation;
    if (!exactCompletionReset) {
      throw new Error('awaiting-completion state requires an explicit exact reset');
    }
  }

  return {
    checkpoint: normalized.checkpoint,
    generation: transition.generation,
    completionGeneration: normalized.checkpoint.awaitingCompletion
      ? transition.generation
      : null,
  };
}

interface ResumeGenerationOwner {
  generation: string;
  transportEpoch: number;
  controller: AbortController;
  settled: Promise<unknown>;
  cleanup?: () => Promise<void>;
  stopPromise?: Promise<void>;
}

/**
 * Owns manual resume preparation and any writer lease it installs. Replacement
 * is cooperative: abort first, then await the old async work and exact cleanup.
 */
export class ResumeGenerationRegistry {
  private readonly owners = new Map<string, ResumeGenerationOwner>();
  private readonly transitionTails = new Map<string, Promise<void>>();
  private synchronizedEpoch: number | undefined;

  private async withFileTransition<T>(fileId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.transitionTails.get(fileId);
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.transitionTails.set(fileId, tail);
    if (previous) await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.transitionTails.get(fileId) === tail) this.transitionTails.delete(fileId);
    }
  }

  private stopOwner(fileId: string, owner: ResumeGenerationOwner, reason: unknown): Promise<void> {
    if (owner.stopPromise) return owner.stopPromise;
    owner.controller.abort(reason);
    owner.stopPromise = owner.settled
      .catch(() => undefined)
      .then(async () => { await owner.cleanup?.(); })
      .finally(() => {
        if (this.owners.get(fileId) === owner) this.owners.delete(fileId);
      });
    return owner.stopPromise;
  }

  async begin(
    fileId: string,
    generation: string,
    transportEpoch: number,
    settled: Promise<unknown>,
  ): Promise<AbortController> {
    if (!isSafeResumeGeneration(generation)) throw new Error('resume generation is invalid');
    return this.withFileTransition(fileId, async () => {
      if (this.synchronizedEpoch !== undefined && transportEpoch !== this.synchronizedEpoch) {
        throw new Error('resume generation transport epoch is stale');
      }
      const previous = this.owners.get(fileId);
      if (previous) {
        await this.stopOwner(fileId, previous, new Error('resume generation replaced'));
      }
      if (this.synchronizedEpoch !== undefined && transportEpoch !== this.synchronizedEpoch) {
        throw new Error('resume generation transport epoch is stale');
      }
      const owner: ResumeGenerationOwner = {
        generation,
        transportEpoch,
        controller: new AbortController(),
        settled,
      };
      this.owners.set(fileId, owner);
      return owner.controller;
    });
  }

  attachCleanup(fileId: string, generation: string, cleanup: () => Promise<void>): boolean {
    const owner = this.owners.get(fileId);
    if (!owner || owner.generation !== generation) return false;
    owner.cleanup = cleanup;
    return true;
  }

  async rebind(fileId: string, expectedGeneration: string, generation: string): Promise<boolean> {
    if (!isSafeResumeGeneration(generation)) throw new Error('resume generation is invalid');
    return this.withFileTransition(fileId, async () => {
      const owner = this.owners.get(fileId);
      if (!owner || owner.generation !== expectedGeneration) return false;
      owner.generation = generation;
      return true;
    });
  }

  isCurrent(fileId: string, generation: string, transportEpoch?: number): boolean {
    const owner = this.owners.get(fileId);
    return owner?.generation === generation
      && (transportEpoch === undefined || owner.transportEpoch === transportEpoch);
  }

  finish(fileId: string, generation: string, retainCleanup: boolean = false): boolean {
    const owner = this.owners.get(fileId);
    if (!owner || owner.generation !== generation) return false;
    if (retainCleanup && owner.cleanup) return true;
    this.owners.delete(fileId);
    return true;
  }

  async abort(fileId: string, reason: unknown = new Error('resume generation aborted')): Promise<boolean> {
    return this.withFileTransition(fileId, async () => {
      const owner = this.owners.get(fileId);
      if (!owner) return false;
      await this.stopOwner(fileId, owner, reason);
      return true;
    });
  }

  async abortExact(
    fileId: string,
    generation: string,
    reason: unknown = new Error('resume generation aborted'),
  ): Promise<boolean> {
    return this.withFileTransition(fileId, async () => {
      const owner = this.owners.get(fileId);
      if (!owner || owner.generation !== generation) return false;
      await this.stopOwner(fileId, owner, reason);
      return true;
    });
  }

  async synchronizeTransportEpoch(transportEpoch: number): Promise<void> {
    this.synchronizedEpoch = transportEpoch;
    const stale = [...this.owners.entries()].filter(([, owner]) => (
      owner.transportEpoch !== transportEpoch
    ));
    await Promise.all(stale.map(([fileId]) => this.withFileTransition(fileId, async () => {
      const owner = this.owners.get(fileId);
      if (!owner || owner.transportEpoch === transportEpoch) return;
      await this.stopOwner(fileId, owner, new Error('resume transport epoch changed'));
    })));
  }

  async abortAll(reason: unknown = new Error('resume registry disposed')): Promise<void> {
    const current = [...this.owners.keys()];
    await Promise.all(current.map(fileId => this.withFileTransition(fileId, async () => {
      const owner = this.owners.get(fileId);
      if (owner) await this.stopOwner(fileId, owner, reason);
    })));
  }
}
