import type { FileMetadataV2 } from './protocolV2.ts';
import {
  validateCheckpointAgainstMetadata,
  type PersistedResumeIdentity,
  type ResumeCheckpointV2,
} from './resumeCheckpoint.ts';
import type { TrackedResumeRequest } from './resumeRequestTracking.ts';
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

export interface CompletionOnlyReceiptMetadataOptions {
  metadata: FileMetadataV2;
  request: TrackedResumeRequest<PersistedResumeIdentity> | undefined;
  senderGeneration: string;
  checkpoint: ResumeCheckpointV2;
  persist(
    fileId: string,
    checkpoint: ResumeCheckpointV2,
    senderGeneration: string,
    expectedGeneration: string,
  ): Promise<void>;
}

export async function claimCompletionOnlyReceiptMetadata(
  options: CompletionOnlyReceiptMetadataOptions,
): Promise<string> {
  const request = options.request;
  if (
    !request
    || !request.checkpoint.awaitingCompletion
    || request.checkpoint.committedChunks !== request.checkpoint.totalChunks
    || typeof request.checkpoint.checkpointGeneration !== 'string'
  ) {
    throw new Error('completion-only metadata requires an exact tracked durable owner');
  }
  validateCheckpointAgainstMetadata(request.checkpoint, options.metadata);
  const expectedGeneration = request.checkpoint.checkpointGeneration;
  await options.persist(
    options.metadata.id,
    options.checkpoint,
    options.senderGeneration,
    expectedGeneration,
  );
  return expectedGeneration;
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
