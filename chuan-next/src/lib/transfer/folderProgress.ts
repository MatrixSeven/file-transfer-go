interface FolderFileProgress {
  fileName: string;
  progress: number;
  speed?: number;
  eta?: number;
}

/** Summarize started files identically on both sides; 100 means finalized. */
export function getFolderTransferProgress(
  files: readonly { id: string; size: number }[],
  progress: ReadonlyMap<string, FolderFileProgress> | undefined,
) {
  if (!progress?.size) return null;
  let count = 0;
  let totalBytes = 0;
  let completedBytes = 0;
  let speed = 0;
  let eta = 0;
  let hasActive = false;
  let currentFileName = '';
  for (const file of files) {
    const entry = progress.get(file.id);
    if (!entry) continue;
    count++;
    const percent = Math.max(0, Math.min(100, entry.progress));
    totalBytes += file.size;
    completedBytes += (percent / 100) * file.size;
    if (percent < 100) {
      hasActive = true;
      currentFileName = entry.fileName;
      speed = entry.speed ?? 0;
      eta = entry.eta ?? 0;
    }
  }
  if (!count) return null;
  return {
    pct: hasActive ? Math.min(99.9, totalBytes ? completedBytes / totalBytes * 100 : 0) : 100,
    // Progress events are already throttled. Rounding to 100 KiB distorts small
    // files and makes the completed numerator differ from the actual total.
    completedBytes: hasActive ? Math.min(totalBytes, Math.round(completedBytes)) : totalBytes,
    totalBytes, speed, eta, hasActive, currentFileName,
  };
}

export function formatFolderProgress(progress: number): string {
  return progress >= 100 ? '100%' : `${Math.max(0, Math.min(99.9, progress)).toFixed(1)}%`;
}
