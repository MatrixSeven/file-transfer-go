import { useCallback, useRef } from 'react';
import { advanceFolderAfterFailure, LazyFolderQueue } from '@/lib/transfer/lazyFolderQueue';
import { normalizeRelativePath } from '@/lib/transfer/folderTraversal';
import { runWriterTransaction } from '@/lib/transfer/writerTransaction';
import type { PersistedResumeIdentity } from '@/lib/transfer/resumeCheckpoint';
import type { FileInfo } from '@/types';

export interface FolderDownloadDescriptor {
  id: string;
  fileInfo: FileInfo;
  rootHandle: FileSystemDirectoryHandle;
  relativePath: string;
}

interface UseFolderDownloadQueueOptions {
  mode: 'send' | 'receive';
  initTransfer: (
    fileId: string,
    fileName: string,
    fileSize: number,
    fileType: string,
    handle: FileSystemFileHandle,
  ) => Promise<PersistedResumeIdentity>;
  registerStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
    handle: FileSystemFileHandle,
    expected: PersistedResumeIdentity,
  ) => Promise<string>;
  unregisterStreamWriter: (fileId: string, ownerGeneration?: string) => Promise<void>;
  retainFailedStreamWriter: (
    fileId: string,
    writer: FileSystemWritableFileStream,
  ) => Promise<void>;
  discardTransfer: (fileId: string, generation: string | null) => Promise<void>;
  requestFile: (fileId: string) => boolean;
  updateFileStatus: (
    fileId: string,
    status: FileInfo['status'],
    progress?: number,
  ) => void;
  showToast: (message: string, type: 'success' | 'error') => void;
}

async function ensureNestedDirectory(
  root: FileSystemDirectoryHandle,
  segments: string[],
) {
  let current = root;
  for (const segment of segments) {
    normalizeRelativePath(segment);
    current = await current.getDirectoryHandle(segment, { create: true });
  }
  return current;
}

export function useFolderDownloadQueue({
  mode,
  initTransfer,
  registerStreamWriter,
  unregisterStreamWriter,
  retainFailedStreamWriter,
  discardTransfer,
  requestFile,
  updateFileStatus,
  showToast,
}: UseFolderDownloadQueueOptions) {
  const queueRef = useRef(new LazyFolderQueue<FolderDownloadDescriptor>());

  const startNext = useCallback(async () => {
    if (mode !== 'receive') return;
    while (!queueRef.current.active) {
      const descriptor = queueRef.current.takeNext();
      if (!descriptor) return;
      const { fileInfo, rootHandle, relativePath } = descriptor;
      const assertDescriptorActive = () => {
        if (queueRef.current.active !== descriptor) {
          throw new Error('目录下载任务已取消');
        }
      };
      let expected: PersistedResumeIdentity | undefined;
      let destinationHandle: FileSystemFileHandle | undefined;
      try {
        const safeRelativePath = normalizeRelativePath(relativePath);
        await runWriterTransaction({
          persist: async () => {
            assertDescriptorActive();
            const parts = safeRelativePath.split('/');
            const filename = parts.pop();
            if (!filename) throw new Error('目录文件路径缺少文件名');
            const directory = await ensureNestedDirectory(rootHandle, parts);
            destinationHandle = await directory.getFileHandle(filename, { create: true });
            assertDescriptorActive();
            expected = await initTransfer(
              fileInfo.id,
              filename,
              fileInfo.size,
              fileInfo.type,
              destinationHandle,
            );
          },
          createWriter: async () => {
            assertDescriptorActive();
            if (!destinationHandle) throw new Error('目录文件句柄未初始化');
            return destinationHandle.createWritable({ keepExistingData: true });
          },
          prepareWriter: async writer => {
            assertDescriptorActive();
            await writer.truncate(0);
            await writer.seek(0);
          },
          registerWriter: async writer => {
            assertDescriptorActive();
            if (!expected || !destinationHandle) throw new Error('目录文件传输记录未初始化');
            return registerStreamWriter(fileInfo.id, writer, destinationHandle, expected);
          },
          sendRequest: () => {
            assertDescriptorActive();
            return requestFile(fileInfo.id);
          },
          unregisterWriter: ownerGeneration => unregisterStreamWriter(fileInfo.id, ownerGeneration),
          retainFailedWriter: writer => retainFailedStreamWriter(fileInfo.id, writer),
          rollbackPersistence: async () => {
            if (expected) await discardTransfer(fileInfo.id, expected.checkpointGeneration);
          },
        });
        return;
      } catch (error) {
        console.error('目录文件初始化失败:', fileInfo.name, error);
        if (queueRef.current.fail(fileInfo.id)) {
          updateFileStatus(fileInfo.id, 'ready', 0);
          showToast(`目录文件初始化失败: ${fileInfo.name}`, 'error');
          continue;
        }
        return;
      }
    }
  }, [
    discardTransfer,
    initTransfer,
    mode,
    registerStreamWriter,
    requestFile,
    retainFailedStreamWriter,
    showToast,
    unregisterStreamWriter,
    updateFileStatus,
  ]);

  const enqueue = useCallback((descriptors: FolderDownloadDescriptor[]) => {
    queueRef.current.enqueue(descriptors);
    void startNext();
  }, [startNext]);

  const complete = useCallback((fileId: string) => {
    if (queueRef.current.complete(fileId)) void startNext();
  }, [startNext]);

  const fail = useCallback((fileId: string) => {
    advanceFolderAfterFailure(queueRef.current, fileId, () => {
      void startNext();
    });
  }, [startNext]);

  const clear = useCallback(() => {
    queueRef.current.clear();
  }, []);

  return { enqueue, complete, fail, clear };
}
