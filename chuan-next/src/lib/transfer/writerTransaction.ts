import {
  WriterOwnershipTransferError,
  disposeWriter,
  type DisposableWriter,
} from './writerOwnership.ts';

export interface WriterTransactionOptions<TWriter extends DisposableWriter> {
  persist?(): Promise<void>;
  createWriter(): Promise<TWriter>;
  prepareWriter(writer: TWriter): Promise<void>;
  registerWriter(writer: TWriter): Promise<string>;
  sendRequest(ownerGeneration: string): boolean | Promise<boolean>;
  unregisterWriter(ownerGeneration: string): Promise<void>;
  rollbackPersistence?(): Promise<void>;
  retainFailedWriter?(writer: TWriter, cleanupError: unknown): Promise<void>;
}

export async function runWriterTransaction<TWriter extends DisposableWriter>(
  options: WriterTransactionOptions<TWriter>,
): Promise<{ ownerGeneration: string }> {
  let writer: TWriter | undefined;
  let ownerGeneration: string | undefined;
  let persistenceCommitted = options.persist === undefined;
  try {
    await options.persist?.();
    persistenceCommitted = true;
    writer = await options.createWriter();
    await options.prepareWriter(writer);
    ownerGeneration = await options.registerWriter(writer);
    if (!await options.sendRequest(ownerGeneration)) {
      throw new Error('request send failed');
    }
    return { ownerGeneration };
  } catch (error) {
    const cleanupErrors: unknown[] = [];
    if (ownerGeneration) {
      try {
        await options.unregisterWriter(ownerGeneration);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    } else if (writer && !(error instanceof WriterOwnershipTransferError && error.writerHandled)) {
      try {
        await disposeWriter(writer, error);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
        if (options.retainFailedWriter) {
          try {
            await options.retainFailedWriter(writer, cleanupError);
          } catch (retainError) {
            cleanupErrors.push(retainError);
          }
        }
      }
    }
    if (persistenceCommitted && options.rollbackPersistence) {
      try {
        await options.rollbackPersistence();
      } catch (rollbackError) {
        cleanupErrors.push(rollbackError);
      }
    }
    if (cleanupErrors.length > 0) {
      const message = error instanceof Error ? error.message : String(error);
      const aggregate = new AggregateError(cleanupErrors, `writer transaction failed: ${message}`);
      aggregate.cause = error;
      throw aggregate;
    }
    throw error;
  }
}
