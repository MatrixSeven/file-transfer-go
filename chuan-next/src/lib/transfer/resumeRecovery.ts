import { createEmptyCheckpoint, type ResumeCheckpointV2 } from './resumeCheckpoint.ts';

export interface ResumeRecoveryRecord extends ResumeCheckpointV2 {
  fileSize: number;
}

export interface ResumeRecoveryDependencies {
  readCommittedFile(): Promise<Blob>;
  calculateIntegrity(file: Blob, committedChunks: number): Promise<string>;
}

export async function resolveSafeResumeCheckpoint(
  record: ResumeRecoveryRecord,
  dependencies: ResumeRecoveryDependencies,
): Promise<{ checkpoint: ResumeCheckpointV2; reset: boolean }> {
  // Let read and digest errors reach the retry UI without changing the saved prefix.
  const file = await dependencies.readCommittedFile();
  const verified = file.size >= record.committedBytes
    && await dependencies.calculateIntegrity(file.slice(0, record.committedBytes), record.committedChunks)
      === record.integrityHash;

  if (verified) {
    return {
      reset: false,
      checkpoint: {
        protocolVersion: record.protocolVersion,
        chunkSize: record.chunkSize,
        totalChunks: record.totalChunks,
        committedChunks: record.committedChunks,
        committedBytes: record.committedBytes,
        integrityHash: record.integrityHash,
        awaitingCompletion: record.awaitingCompletion,
      },
    };
  }

  return { checkpoint: createEmptyCheckpoint(record.fileSize, record.chunkSize), reset: true };
}
