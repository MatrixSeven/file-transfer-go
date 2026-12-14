import { randomUUID } from './browserCrypto.ts';

export interface FileSelection {
  id: string;
  file: File;
}

export interface FileProgressSelection {
  id: string;
  status: 'ready' | 'downloading' | 'completed';
  progress: number;
  speed?: number;
  eta?: number;
}

const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function defaultFileId(): string {
  return randomUUID();
}

function generateUniqueFileId(createId: () => string, usedIds: Set<string>): string {
  for (let attempt = 0; attempt < 128; attempt += 1) {
    const id = createId();
    if (!SAFE_FILE_ID.test(id)) throw new Error('Generated file ID is not protocol safe');
    if (!usedIds.has(id)) return id;
  }
  throw new Error('Unable to generate a unique file ID');
}

/** Reconcile the browser selection into the protocol's authoritative ID map. */
export function reconcileFileSelectionMap(
  previous: ReadonlyMap<string, File>,
  nextFiles: readonly File[],
  createId: () => string = defaultFileId,
): Map<string, File> {
  const previousIdByFile = new Map<File, string>();
  previous.forEach((file, id) => previousIdByFile.set(file, id));
  const usedIds = new Set<string>();
  const next = new Map<string, File>();
  for (const file of nextFiles) {
    const previousId = previousIdByFile.get(file);
    const id = previousId && !usedIds.has(previousId)
      ? previousId
      : generateUniqueFileId(createId, usedIds);
    usedIds.add(id);
    next.set(id, file);
  }
  return next;
}

/**
 * Reconcile selected browser File objects without using mutable attributes such
 * as name or size as identity. Two distinct File objects may legitimately have
 * exactly the same metadata.
 */
export function reconcileFileSelections(
  previous: readonly FileSelection[],
  nextFiles: readonly File[],
  createId: () => string,
): FileSelection[] {
  const previousByFile = new Map<File, FileSelection>();
  previous.forEach(selection => previousByFile.set(selection.file, selection));

  return nextFiles.map(file => previousByFile.get(file) ?? { id: createId(), file });
}

/** Apply transfer progress strictly by protocol file ID. Display names are not identity. */
export function updateFileProgressById<T extends FileProgressSelection>(
  files: T[],
  fileId: string,
  progress: number,
  speed?: number,
  eta?: number,
): T[] {
  const nextStatus = progress >= 100 ? 'completed' : 'downloading';
  let changed = false;
  const next = files.map(file => {
    if (file.id !== fileId) return file;
    const nextSpeed = nextStatus === 'completed' ? undefined : (speed ?? file.speed);
    const nextEta = nextStatus === 'completed' ? undefined : (eta ?? file.eta);
    if (
      file.progress === progress &&
      file.status === nextStatus &&
      file.speed === nextSpeed &&
      file.eta === nextEta
    ) {
      return file;
    }
    changed = true;
    return {
      ...file,
      progress,
      status: nextStatus,
      speed: nextSpeed,
      eta: nextEta,
    } as T;
  });
  return changed ? next : files;
}
