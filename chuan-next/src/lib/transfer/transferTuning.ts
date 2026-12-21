import { FILE_CHUNK_SIZE } from './protocolV2.ts';
import type { RouteSnapshot } from '../../hooks/connection/networkRoute';

const MIB = 1024 * 1024;
const FLOW_ACK_BYTES_NORMAL = 16 * MIB;
const FLOW_ACK_BYTES_RESUME = 32 * MIB;
const FLOW_WINDOW_BYTES_NORMAL = 64 * MIB;
const FLOW_WINDOW_BYTES_RESUME = 128 * MIB;
const CHECKPOINT_MIN_FILE_BYTES = 64 * MIB;
const CHECKPOINT_MIN_BYTES = 4 * MIB;
const CHECKPOINT_MAX_BYTES = 2 * 1024 * MIB;
const CHECKPOINT_INTERVAL_MS = 60_000;
const GIB = 1024 * MIB;

export function checkpointWaitMs(previousMs = 0): number {
  return Math.min(600_000, Math.max(60_000, Math.ceil(previousMs * 1.5 + 10_000)));
}

export interface FastWindow {
  observedAt: number;
  lowRtt: boolean;
  speed: number;
}

// Keep just three fast windows. An occasional RTT spike should not force
// an expensive reopen, and the same ICE observation must not vote twice.
export function preferFastLan(
  samples: FastWindow[],
  fileSize: number,
  route: RouteSnapshot | undefined,
  sameEgress: boolean,
  epoch: number,
  now: number,
  speed: number | undefined,
): boolean {
  // A fast direct route can skip rotations without relabelling it as LAN.
  const likelyLan = route?.kind === 'p2p-lan' && (route.privatePair || sameEgress);
  const minimum = fileSize > 10 * GIB && likelyLan ? 20 * MIB : 30 * MIB;
  if (!route || (route.kind !== 'p2p-lan' && route.kind !== 'p2p-direct')
    || route.transportEpoch !== epoch || now < route.observedAt || now - route.observedAt > 5000
    || (speed !== undefined && !(speed > minimum))) {
    samples.length = 0;
    return false;
  }
  if (speed !== undefined && samples.at(-1)?.observedAt !== route.observedAt) {
    samples.push({ observedAt: route.observedAt, lowRtt: (route.currentRttMs ?? Infinity) < 5, speed });
    if (samples.length > 3) samples.shift();
  }
  return samples.length === 3 && samples.every(s => s.speed > minimum)
    && samples.filter(s => s.lowRtt).length >= 2;
}

// Each chunk is already written. Only rotate the writer at a complete chunk
// boundary, leaving the final close to the verified completion path.
export function shouldSaveReceiveCheckpoint({
  fileSize, committedBytes, checkpointBytes, elapsedMs,
}: {
  fileSize: number;
  committedBytes: number;
  checkpointBytes: number;
  elapsedMs: number;
}): boolean {
  if (fileSize < CHECKPOINT_MIN_FILE_BYTES || committedBytes >= fileSize) return false;
  const advanced = committedBytes - checkpointBytes;
  // Reopening with keepExistingData may copy the entire saved prefix.
  // Add a minute per saved GiB, capped at five minutes or 2 GiB of new data.
  const interval = CHECKPOINT_INTERVAL_MS * Math.min(5, 1 + Math.floor(checkpointBytes / GIB));
  return advanced >= CHECKPOINT_MAX_BYTES
    || (advanced >= CHECKPOINT_MIN_BYTES && elapsedMs >= interval);
}

// Sparse sender hashes only accelerate re-reading a prefix on resume.
const MEDIUM_FILE_MAX_BYTES = 128 * MIB;
const LARGE_FILE_MAX_BYTES = 2 * 1024 * MIB;
const MEDIUM_HASH_INTERVAL_BYTES = 16 * MIB;
const LARGE_HASH_INTERVAL_BYTES = 64 * MIB;
const HUGE_FILE_MIN_HASH_INTERVAL_BYTES = 256 * MIB;
const MAX_PERIODIC_HASHES = 64;

export interface FileTransferTuning {
  flowAckIntervalChunks: number;
  flowWindowChunks: number;
  integrityCacheIntervalChunks: number;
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

  const hashIntervalBytes = fileSize <= MEDIUM_FILE_MAX_BYTES
    ? MEDIUM_HASH_INTERVAL_BYTES
    : fileSize <= LARGE_FILE_MAX_BYTES
      ? LARGE_HASH_INTERVAL_BYTES
      : Math.max(
          HUGE_FILE_MIN_HASH_INTERVAL_BYTES,
          Math.ceil(fileSize / MAX_PERIODIC_HASHES),
        );

  return {
    flowAckIntervalChunks: chunksForBytes(
      resume ? FLOW_ACK_BYTES_RESUME : FLOW_ACK_BYTES_NORMAL,
    ),
    flowWindowChunks: chunksForBytes(
      resume ? FLOW_WINDOW_BYTES_RESUME : FLOW_WINDOW_BYTES_NORMAL,
    ),
    integrityCacheIntervalChunks: chunksForBytes(hashIntervalBytes),
  };
}
