export interface DisposableWriter {
  close(): Promise<unknown>;
  abort?(reason?: unknown): Promise<unknown>;
}

export interface WriterOwnership {
  generation: string;
  writer: DisposableWriter;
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

/**
 * Owns writers by file and generation. Removal happens before awaiting disposal,
 * so a late completion from an old generation cannot delete a replacement.
 */
export class WriterOwnershipRegistry {
  private readonly owners = new Map<string, WriterOwnership>();

  get size(): number {
    return this.owners.size;
  }

  get(fileId: string): WriterOwnership | undefined {
    return this.owners.get(fileId);
  }

  take(fileId: string, generation?: string): WriterOwnership | undefined {
    const current = this.owners.get(fileId);
    if (!current || (generation !== undefined && current.generation !== generation)) return undefined;
    this.owners.delete(fileId);
    return current;
  }

  async replace(fileId: string, generation: string, writer: DisposableWriter): Promise<void> {
    const previous = this.take(fileId);
    if (previous) {
      try {
        await disposeWriter(previous.writer, new Error('writer replaced'));
      } catch (error) {
        await disposeWriter(writer, new Error('replacement installation failed')).catch(() => undefined);
        throw error;
      }
    }
    this.owners.set(fileId, { generation, writer });
  }

  async abort(fileId: string, generation?: string, reason: unknown = new Error('writer aborted')): Promise<boolean> {
    const current = this.take(fileId, generation);
    if (!current) return false;
    await disposeWriter(current.writer, reason);
    return true;
  }

  async abortAll(reason: unknown = new Error('writer registry disposed')): Promise<unknown[]> {
    const current = [...this.owners.values()];
    this.owners.clear();
    const results = await Promise.allSettled(current.map(owner => disposeWriter(owner.writer, reason)));
    return results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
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
