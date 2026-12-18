import type { FileReceiveTransferState } from './fileTransferState';

// Never put a path or the unmasked filename in a monitoring message.
export function maskedFileName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/\p{C}/gu, '');
  const ext = base.match(/^.+(\.[a-zA-Z0-9]{1,8})$/)?.[1] ?? '';
  const chars = Array.from(base.slice(0, base.length - ext.length));
  const keep = Math.max(0, Math.min(2, Math.floor((chars.length - 1) / 2)));
  const stars = '*'.repeat(Math.max(1, Math.min(4, chars.length - 2 * keep)));
  return chars.slice(0, keep).join('') + stars + chars.slice(chars.length - keep).join('') + ext;
}

export function monitorProgress(state: FileReceiveTransferState, speed: number, done = false) {
  const { metadata, generation, committedBytes } = state;
  return {
    id: metadata.id + ':' + generation,
    maskedName: maskedFileName(metadata.name),
    bytes: committedBytes,
    total: metadata.size,
    start: metadata.startBytes,
    resume: metadata.resume,
    speed: Math.round(speed),
    done,
  };
}

export type MonitorReport = ReturnType<typeof monitorProgress>
  | { id: string; status: 'reconnecting' | 'failed' };
