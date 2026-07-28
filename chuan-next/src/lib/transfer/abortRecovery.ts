import type { DisposableWriter } from './writerOwnership.ts';
import { runWriterTransaction } from './writerTransaction.ts';

export interface AbortRecoveryOptions<TWriter extends DisposableWriter> {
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

export type AbortRecoveryResult = 'stale' | 'requested' | 'failed';

export async function runAbortRecovery<TWriter extends DisposableWriter>(
  options: AbortRecoveryOptions<TWriter>,
): Promise<AbortRecoveryResult> {
  if (!options.isCurrent()) return 'stale';
  try {
    await options.disposeReceiveOwner();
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
    return 'failed';
  }
}
