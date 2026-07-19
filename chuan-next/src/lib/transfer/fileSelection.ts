export interface FileSelection {
  id: string;
  file: File;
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
