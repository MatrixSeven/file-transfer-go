import { createEmptyCheckpoint, type ResumeCheckpointV2 } from './resumeCheckpoint.ts';

export interface ResumeRecoveryRecord extends ResumeCheckpointV2 {
  fileSize: number;
}

export interface ResumeRecoveryDependencies {
  readCommittedFile(): Promise<Blob>;
  calculateIntegrity(file: Blob, committedChunks: number): Promise<string>;
  persistReset(checkpoint: ResumeCheckpointV2): Promise<void>;
}

export async function resolveSafeResumeCheckpoint(
  record: ResumeRecoveryRecord,
  dependencies: ResumeRecoveryDependencies,
): Promise<{ checkpoint: ResumeCheckpointV2; reset: boolean }> {
  let verified = false;
  try {
    const committedFile = await dependencies.readCommittedFile();
    if (committedFile.size >= record.committedBytes) {
      const integrityHash = await dependencies.calculateIntegrity(
        committedFile.slice(0, record.committedBytes),
        record.committedChunks,
      );
      verified = integrityHash === record.integrityHash;
    }
  } catch {
    verified = false;
  }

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

  const checkpoint = createEmptyCheckpoint(record.fileSize, record.chunkSize);
  await dependencies.persistReset(checkpoint);
  return { checkpoint, reset: true };
}
