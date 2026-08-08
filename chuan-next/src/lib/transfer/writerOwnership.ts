export interface DisposableWriter {
  close(): Promise<unknown>;
  abort?(reason?: unknown): Promise<unknown>;
}

export interface WriterOwnership {
  generation: string;
  writer: DisposableWriter;
}

export class WriterOwnershipTransferError extends Error {
  readonly writerHandled = true;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'WriterOwnershipTransferError';
    if (cause !== undefined) this.cause = cause;
  }
}

export async function disposeWriter(writer: DisposableWriter, reason: unknown): Promise<void> {
  if (writer.abort) {
    try {
      await writer.abort(reason);
      return;
    } catch (abortError) {
      try {
        await writer.close();
        return;
      } catch (closeError) {
        throw new AggregateError(
          [abortError, closeError],
          'writer abort and close both failed',
        );
      }
    }
  }
  await writer.close();
}

/** Owns writers through serialized generation and lifecycle transitions. */
export class WriterOwnershipRegistry {
  private readonly owners = new Map<string, WriterOwnership>();
  private readonly retained = new Map<string, WriterOwnership>();
  private transitionTail: Promise<void> = Promise.resolve();
  private lifecycle = 0;
  private closed = false;

  private retainedKey(fileId: string, generation: string): string {
    return `${fileId}\u0000${generation}`;
  }

  private async withTransition<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.transitionTail;
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    this.transitionTail = next;
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async disposeCandidate(
    fileId: string,
    owner: WriterOwnership,
    reason: unknown,
  ): Promise<void> {
    try {
      await disposeWriter(owner.writer, reason);
    } catch (error) {
      this.retained.set(this.retainedKey(fileId, owner.generation), owner);
      throw error;
    }
  }

  captureLifecycle(): number {
    return this.lifecycle;
  }

  reopen(): void {
    this.lifecycle += 1;
    this.closed = false;
  }

  isLifecycleCurrent(lifecycle: number): boolean {
    return !this.closed && lifecycle === this.lifecycle;
  }

  get size(): number {
    return this.owners.size + this.retained.size;
  }

  get(fileId: string): WriterOwnership | undefined {
    return this.owners.get(fileId);
  }

  async take(
    fileId: string,
    generation?: string,
    expectedLifecycle: number = this.lifecycle,
  ): Promise<WriterOwnership | undefined> {
    return this.withTransition(async () => {
      if (!this.isLifecycleCurrent(expectedLifecycle)) return undefined;
      const current = this.owners.get(fileId);
      if (!current || (generation !== undefined && current.generation !== generation)) return undefined;
      this.owners.delete(fileId);
      return current;
    });
  }

  async replace(
    fileId: string,
    generation: string,
    writer: DisposableWriter,
    expectedLifecycle: number = this.lifecycle,
  ): Promise<void> {
    const candidate = { generation, writer };
    return this.withTransition(async () => {
      if (!this.isLifecycleCurrent(expectedLifecycle)) {
        try {
          await this.disposeCandidate(fileId, candidate, new Error('writer lifecycle is stale'));
        } catch (error) {
          throw new WriterOwnershipTransferError('writer lifecycle cleanup failed', error);
        }
        throw new WriterOwnershipTransferError('writer lifecycle is stale');
      }
      const previous = this.owners.get(fileId);
      if (previous) {
        try {
          await disposeWriter(previous.writer, new Error('writer replaced'));
          if (this.owners.get(fileId) === previous) this.owners.delete(fileId);
        } catch (error) {
          try {
            await this.disposeCandidate(fileId, candidate, new Error('replacement installation failed'));
          } catch (candidateError) {
            throw new WriterOwnershipTransferError(
              'writer replacement cleanup failed',
              new AggregateError([error, candidateError], 'writer replacement cleanup failed'),
            );
          }
          throw new WriterOwnershipTransferError('writer replacement failed after candidate cleanup', error);
        }
      }
      if (!this.isLifecycleCurrent(expectedLifecycle)) {
        try {
          await this.disposeCandidate(fileId, candidate, new Error('writer lifecycle changed during replacement'));
        } catch (error) {
          throw new WriterOwnershipTransferError('writer lifecycle cleanup failed', error);
        }
        throw new WriterOwnershipTransferError('writer lifecycle changed during replacement');
      }
      this.owners.set(fileId, candidate);
    });
  }

  async abort(fileId: string, generation?: string, reason: unknown = new Error('writer aborted')): Promise<boolean> {
    return this.withTransition(async () => {
      const current = this.owners.get(fileId);
      if (current && (generation === undefined || current.generation === generation)) {
        await disposeWriter(current.writer, reason);
        if (this.owners.get(fileId) === current) this.owners.delete(fileId);
        return true;
      }
      if (generation !== undefined) {
        const key = this.retainedKey(fileId, generation);
        const retained = this.retained.get(key);
        if (!retained) return false;
        await disposeWriter(retained.writer, reason);
        if (this.retained.get(key) === retained) this.retained.delete(key);
        return true;
      }
      return false;
    });
  }

  async abortAll(
    reason: unknown = new Error('writer registry disposed'),
    close: boolean = false,
  ): Promise<unknown[]> {
    this.lifecycle += 1;
    if (close) this.closed = true;
    return this.withTransition(async () => {
      const entries: Array<{ key: string; owner: WriterOwnership; retained: boolean }> = [
        ...[...this.owners.entries()].map(([key, owner]) => ({ key, owner, retained: false })),
        ...[...this.retained.entries()].map(([key, owner]) => ({ key, owner, retained: true })),
      ];
      const errors: unknown[] = [];
      for (const entry of entries) {
        try {
          await disposeWriter(entry.owner.writer, reason);
          if (entry.retained) {
            if (this.retained.get(entry.key) === entry.owner) this.retained.delete(entry.key);
          } else if (this.owners.get(entry.key) === entry.owner) {
            this.owners.delete(entry.key);
          }
        } catch (error) {
          errors.push(error);
        }
      }
      return errors;
    });
  }
}

/** Tracks a group of registrations until the caller commits or rolls them back. */
export class WriterRegistrationBatch {
  private fileIds: string[] = [];

  record(fileId: string): void {
    this.fileIds.push(fileId);
  }

  commit(): void {
    this.fileIds = [];
  }

  async rollback(unregister: (fileId: string) => Promise<unknown>): Promise<unknown[]> {
    const fileIds = this.fileIds.splice(0).reverse();
    const results = await Promise.allSettled(fileIds.map(fileId => unregister(fileId)));
    return results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
  }
}
