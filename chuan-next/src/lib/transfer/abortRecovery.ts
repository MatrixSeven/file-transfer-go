import type { DisposableWriter } from './writerOwnership.ts';
import { runWriterTransaction } from './writerTransaction.ts';

// Count only consecutive automatic attempts against the same durable offset.
const MAX_SAME_CHECKPOINT_RETRIES = 3;
class RetryLimitReached extends Error {}

export interface AbortRecoveryOptions<TWriter extends DisposableWriter> {
  retriesAtCheckpoint?: number;
  isCurrent(): boolean;
  disposeReceiveOwner(): Promise<void>;
  persistCheckpoint(): Promise<void>;
  createWriter(): Promise<TWriter>;
  prepareWriter(writer: TWriter): Promise<void>;
  registerWriter(writer: TWriter): Promise<string>;
  sendRequest(ownerGeneration: string): boolean | Promise<boolean>;
  unregisterWriter(ownerGeneration: string): Promise<void>;
  onFailure(error: Error): Promise<void>;
}

export type AbortRecoveryResult = 'stale' | 'requested' | 'failed' | 'paused';

export async function runAbortRecovery<TWriter extends DisposableWriter>(
  options: AbortRecoveryOptions<TWriter>,
): Promise<AbortRecoveryResult> {
  if (!options.isCurrent()) return 'stale';
  try {
    await options.disposeReceiveOwner();
    if ((options.retriesAtCheckpoint ?? 0) >= MAX_SAME_CHECKPOINT_RETRIES) {
      await options.persistCheckpoint();
      throw new RetryLimitReached(`同一断点已自动重试 ${MAX_SAME_CHECKPOINT_RETRIES} 次，已保留进度，请手动续传`);
    }
    await runWriterTransaction({
      persist: options.persistCheckpoint,
      createWriter: options.createWriter,
      prepareWriter: options.prepareWriter,
      registerWriter: options.registerWriter,
      sendRequest: options.sendRequest,
      unregisterWriter: options.unregisterWriter,
    });
    return 'requested';
  } catch (error) {
    const recoveryError = error instanceof Error ? error : new Error(String(error));
    await options.onFailure(recoveryError);
    return recoveryError instanceof RetryLimitReached ? 'paused' : 'failed';
  }
}
