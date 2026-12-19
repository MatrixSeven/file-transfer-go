import type { FileReceiveTransferState } from './fileTransferState';

// Never put a path or the unmasked filename in a monitoring message.
export function maskedFileName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/\p{C}/gu, '');
  const ext = base.match(/^[\s\S]+(\.[a-zA-Z0-9]{1,8})$/)?.[1] ?? '';
  const chars = Array.from(base.slice(0, base.length - ext.length));
  // Match services.MaskFileName, including its limit of four visible characters.
  if (chars.length <= 2) return '*'.repeat(Math.max(1, chars.length)) + ext;
  if (chars.length === 3) return chars[0] + '**' + ext;
  if (chars.length <= 8) return chars[0] + '*'.repeat(chars.length - 2) + chars[chars.length - 1] + ext;
  return chars.slice(0, 16).map((ch, i) => i % 4 === 0 ? ch : '*').join('') + ext;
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

// Forward only known codes. Peer-supplied messages can contain filenames or paths.
export function abortIssue(value: unknown) {
  switch (value) {
    case 'send-timeout':
    case 'ack-timeout':
      return value;
    default:
      return 'sender-abort';
  }
}

export type MonitorReport = ReturnType<typeof monitorProgress>
  | {
      id: string;
      status: 'reconnecting' | 'failed';
      issue?: ReturnType<typeof abortIssue> | 'integrity' | 'retry-limit' | 'receive-failed' | 'recovery-failed';
    };
