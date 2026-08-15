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
