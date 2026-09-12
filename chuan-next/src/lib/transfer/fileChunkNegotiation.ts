import {
  FILE_CHUNK_SIZE,
  FILE_CHUNK_SIZE_GRANULARITY,
  MAX_FILE_CHUNK_SIZE,
  isSupportedFileChunkSize,
} from './protocolV2.ts';

/** Generated file-frame headers are bounded well below this reserve. */
export const FILE_CHUNK_FRAME_OVERHEAD_RESERVE = 1024;

/** Convert a negotiated whole-message ceiling into a safe file payload size. */
export function calculateLocalFileChunkLimit(
  maxMessageBytes: number | null | undefined,
): number {
  if (maxMessageBytes === 0 || maxMessageBytes === Number.POSITIVE_INFINITY) {
    return MAX_FILE_CHUNK_SIZE;
  }
  if (
    typeof maxMessageBytes === 'number'
    && Number.isFinite(maxMessageBytes)
    && maxMessageBytes > 0
    && maxMessageBytes < FILE_CHUNK_SIZE + FILE_CHUNK_FRAME_OVERHEAD_RESERVE
  ) {
    throw new RangeError('Transport cannot carry the minimum file frame');
  }
  if (
    typeof maxMessageBytes !== 'number'
    || !Number.isFinite(maxMessageBytes)
    || maxMessageBytes <= 0
  ) {
    return FILE_CHUNK_SIZE;
  }

  const alignedPayload = Math.floor(
    (maxMessageBytes - FILE_CHUNK_FRAME_OVERHEAD_RESERVE)
      / FILE_CHUNK_SIZE_GRANULARITY,
  ) * FILE_CHUNK_SIZE_GRANULARITY;
  return Math.max(FILE_CHUNK_SIZE, Math.min(MAX_FILE_CHUNK_SIZE, alignedPayload));
}

/** Missing/invalid capability means an older peer, so retain the 60 KiB wire contract. */
export function negotiateFileChunkSize(
  localMaxMessageBytes: number | null | undefined,
  peerMaxChunkSize: unknown,
): number {
  const localLimit = calculateLocalFileChunkLimit(localMaxMessageBytes);
  if (!isSupportedFileChunkSize(peerMaxChunkSize)) {
    return Math.min(localLimit, FILE_CHUNK_SIZE);
  }
  return Math.min(
    localLimit,
    peerMaxChunkSize,
  );
}
