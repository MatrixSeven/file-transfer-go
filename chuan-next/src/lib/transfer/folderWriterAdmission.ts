import type { FileInfo } from '../../types/index.ts';
import { normalizeRelativePath } from './folderTraversal.ts';
import { runWriterTransaction } from './writerTransaction.ts';
import type { DisposableWriter } from './writerOwnership.ts';

interface FolderWritable extends DisposableWriter {
  truncate(size: number): Promise<void>;
  seek(offset: number): Promise<void>;
}

interface FolderFileHandle<TWriter extends FolderWritable> {
  createWritable(options?: { keepExistingData?: boolean }): Promise<TWriter>;
}

interface AdmitFolderFileWriterOptions<
  TExpected,
  TWriter extends FolderWritable,
  THandle extends FolderFileHandle<TWriter>,
> {
  fileInfo: Pick<FileInfo, 'id' | 'name' | 'size' | 'type'>;
  catalogPath: string;
  handle: THandle;
  initTransfer(
    fileId: string,
    senderFileName: string,
    size: number,
    type: string,
    handle: THandle,
  ): Promise<TExpected>;
  registerWriter(writer: TWriter, handle: THandle, expected: TExpected): Promise<string>;
  requestFile(ownerGeneration: string): boolean | Promise<boolean>;
  unregisterWriter(ownerGeneration: string): Promise<void>;
  rollbackTransfer(expected: TExpected): Promise<void>;
  retainFailedWriter?(writer: TWriter): Promise<void>;
}

export function folderLeafFileName(catalogPath: string): string {
  const normalized = normalizeRelativePath(catalogPath);
  const leafName = normalized.split('/').at(-1);
  if (!leafName) throw new Error('Folder catalog path is missing a leaf filename');
  return leafName;
}

/**
 * Admit one chosen folder file into the existing writer transaction. The
 * transfer identity uses the sender's File.name (the leaf), while catalogPath
 * remains display/destination metadata only.
 */
export async function admitFolderFileWriter<
  TExpected,
  TWriter extends FolderWritable,
  THandle extends FolderFileHandle<TWriter>,
>(options: AdmitFolderFileWriterOptions<TExpected, TWriter, THandle>): Promise<{ ownerGeneration: string }> {
  const senderFileName = folderLeafFileName(options.catalogPath);
  let expected: TExpected | undefined;
  return runWriterTransaction({
    persist: async () => {
      expected = await options.initTransfer(
        options.fileInfo.id,
        senderFileName,
        options.fileInfo.size,
        options.fileInfo.type,
        options.handle,
      );
    },
    createWriter: () => options.handle.createWritable({ keepExistingData: true }),
    prepareWriter: async writer => {
      await writer.truncate(0);
      await writer.seek(0);
    },
    registerWriter: writer => {
      if (expected === undefined) throw new Error('Folder transfer record was not initialized');
      return options.registerWriter(writer, options.handle, expected);
    },
    sendRequest: options.requestFile,
    unregisterWriter: options.unregisterWriter,
    rollbackPersistence: async () => {
      if (expected !== undefined) await options.rollbackTransfer(expected);
    },
    retainFailedWriter: options.retainFailedWriter
      ? writer => options.retainFailedWriter!(writer)
      : undefined,
  });
}
