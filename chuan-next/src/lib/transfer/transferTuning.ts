import { FILE_CHUNK_SIZE } from './protocolV2.ts';

const MIB = 1024 * 1024;
const FLOW_ACK_BYTES_NORMAL = 16 * MIB;
const FLOW_ACK_BYTES_RESUME = 32 * MIB;
const FLOW_WINDOW_BYTES_NORMAL = 64 * MIB;
const FLOW_WINDOW_BYTES_RESUME = 128 * MIB;
const MEDIUM_FILE_MAX_BYTES = 128 * MIB;
const LARGE_FILE_MAX_BYTES = 2 * 1024 * MIB;
const MEDIUM_CHECKPOINT_BYTES = 16 * MIB;
const LARGE_CHECKPOINT_BYTES = 64 * MIB;
const HUGE_FILE_MIN_CHECKPOINT_BYTES = 256 * MIB;
const MAX_DURABLE_CHECKPOINTS = 64;

export interface FileTransferTuning {
  flowAckIntervalChunks: number;
  flowWindowChunks: number;
  checkpointIntervalChunks: number;
}

export function calculateTransferTuning(
  fileSize: number,
  resume: boolean,
  chunkSize: number = FILE_CHUNK_SIZE,
): FileTransferTuning {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    throw new RangeError('file size must be a non-negative safe integer');
  }
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError('chunk size must be a positive safe integer');
  }

  const chunksForBytes = (bytes: number): number => (
    Math.max(1, Math.ceil(bytes / chunkSize))
  );

  const boundedCheckpointBytes = fileSize <= MEDIUM_FILE_MAX_BYTES
    ? MEDIUM_CHECKPOINT_BYTES
    : fileSize <= LARGE_FILE_MAX_BYTES
      ? LARGE_CHECKPOINT_BYTES
      : Math.max(
          HUGE_FILE_MIN_CHECKPOINT_BYTES,
          Math.ceil(fileSize / MAX_DURABLE_CHECKPOINTS),
        );

  return {
    flowAckIntervalChunks: chunksForBytes(
      resume ? FLOW_ACK_BYTES_RESUME : FLOW_ACK_BYTES_NORMAL,
    ),
    flowWindowChunks: chunksForBytes(
      resume ? FLOW_WINDOW_BYTES_RESUME : FLOW_WINDOW_BYTES_NORMAL,
    ),
    checkpointIntervalChunks: chunksForBytes(boundedCheckpointBytes),
  };
}
