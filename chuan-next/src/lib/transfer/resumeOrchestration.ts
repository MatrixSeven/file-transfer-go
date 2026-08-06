import type { ResumeCheckpointV2 } from './resumeCheckpoint.ts';
import {
  runWriterTransaction,
  type WriterTransactionOptions,
} from './writerTransaction.ts';
import type { DisposableWriter } from './writerOwnership.ts';

export interface ExactGenerationDeletionOptions {
  fileId: string;
  generation: string;
  deleteDurable(fileId: string, generation: string): Promise<void>;
  abortOwner(fileId: string, generation: string): Promise<boolean>;
}

export async function deleteDurableGenerationThenAbortOwner(
  options: ExactGenerationDeletionOptions,
): Promise<void> {
  await options.deleteDurable(options.fileId, options.generation);
  await options.abortOwner(options.fileId, options.generation);
}

export interface ResumeSetupOptions<TWriter extends DisposableWriter> {
  checkpoint: ResumeCheckpointV2;
  completionOwnerGeneration: string;
  sendCompletionOnly(ownerGeneration: string): boolean | Promise<boolean>;
  writer: WriterTransactionOptions<TWriter>;
}

export async function runResumeSetup<TWriter extends DisposableWriter>(
  options: ResumeSetupOptions<TWriter>,
): Promise<{ ownerGeneration: string; completionOnly: boolean }> {
  const completionOnly = options.checkpoint.awaitingCompletion
    && options.checkpoint.committedChunks === options.checkpoint.totalChunks;
  if (completionOnly) {
    if (!await options.sendCompletionOnly(options.completionOwnerGeneration)) {
      throw new Error('completion-only resume request send failed');
    }
    return {
      ownerGeneration: options.completionOwnerGeneration,
      completionOnly: true,
    };
  }
  return {
    ...await runWriterTransaction(options.writer),
    completionOnly: false,
  };
}
