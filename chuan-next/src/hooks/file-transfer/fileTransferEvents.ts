import type { FileInfo, FolderSyncPayload } from '@/types';
import type {
  PersistedResumeIdentity,
  ResumeCheckpointV2,
} from '@/lib/transfer/resumeCheckpoint';
import type { ResumeRequestOrigin } from '@/lib/transfer/resumeRequestTracking';

type Listener<Args extends unknown[], Result = void> = (...args: Args) => Result;

/** A small typed multicast channel with idempotent unsubscription. */
export class CallbackChannel<Args extends unknown[], Result = void> {
  private readonly listeners = new Set<Listener<Args, Result>>();

  subscribe(listener: Listener<Args, Result>): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(...args: Args): void {
    for (const listener of [...this.listeners]) {
      listener(...args);
    }
  }

  async emitAsync(...args: Args): Promise<void> {
    await Promise.all([...this.listeners].map(listener => listener(...args)));
  }

  clear(): void {
    this.listeners.clear();
  }
}

export type FileReceivedCallback = (fileData: {
  id: string;
  file: File;
  streamed?: boolean;
}) => void;
export type FileRequestedCallback = (fileId: string, fileName: string) => void;
export type FileProgressCallback = (progressInfo: {
  fileId: string;
  fileName: string;
  progress: number;
  speed?: number;
  eta?: number;
  receivedChunks?: number;
  totalChunks?: number;
}) => void;
export type FileListReceivedCallback = (fileList: FileInfo[]) => void;
export type FolderListReceivedCallback = (payload: FolderSyncPayload) => void;
export type TransferKindCallback = (kind: 'file' | 'folder') => void;
export type FolderListRequestedCallback = () => void;

export type ResumeRequestPayload = PersistedResumeIdentity & {
  clientId: string;
  requestGeneration: string;
};
export type ResumeAcceptPayload = PersistedResumeIdentity & {
  requestGeneration: string;
};
export type ResumeRejectPayload = {
  fileId: string;
  reason: string;
  requestGeneration: string;
};
export type ResumeRequestCallback = (payload: ResumeRequestPayload) => void;
export type ResumeAcceptCallback = (payload: ResumeAcceptPayload) => void;
export type ResumeRejectCallback = (
  payload: ResumeRejectPayload & {
    ownerGeneration: string;
    checkpointGeneration: string | null;
    origin: ResumeRequestOrigin;
  },
  phase: 'before-dispose' | 'after-dispose',
) => void | Promise<void>;
export type ProgressUpdateCallback = (
  fileId: string,
  checkpoint: ResumeCheckpointV2,
  allowReset?: boolean,
  generation?: string,
  transition?: { expectedGeneration: string | null; resetAwaitingCompletion?: boolean },
) => void | Promise<void>;
export type CompletionConfirmedCallback = (fileId: string, generation: string) => Promise<void>;
export type FileFailedCallback = (payload: {
  fileId: string;
  generation: string;
  reason: string;
  origin: 'abort-recovery' | 'metadata-restart' | 'automatic-resume-reject';
}) => void | Promise<void>;

/** All outward notifications owned by one file-transfer hook instance. */
export class FileTransferEvents {
  readonly fileReceived = new CallbackChannel<Parameters<FileReceivedCallback>>();
  readonly fileRequested = new CallbackChannel<Parameters<FileRequestedCallback>>();
  readonly fileProgress = new CallbackChannel<Parameters<FileProgressCallback>>();
  readonly fileListReceived = new CallbackChannel<Parameters<FileListReceivedCallback>>();
  readonly folderListReceived = new CallbackChannel<Parameters<FolderListReceivedCallback>>();
  readonly transferKind = new CallbackChannel<Parameters<TransferKindCallback>>();
  readonly folderListRequested = new CallbackChannel<Parameters<FolderListRequestedCallback>>();
  readonly resumeRequest = new CallbackChannel<Parameters<ResumeRequestCallback>>();
  readonly resumeAccept = new CallbackChannel<Parameters<ResumeAcceptCallback>>();
  readonly resumeReject = new CallbackChannel<Parameters<ResumeRejectCallback>, void | Promise<void>>();
  readonly progressUpdate = new CallbackChannel<Parameters<ProgressUpdateCallback>, void | Promise<void>>();
  readonly completionConfirmed = new CallbackChannel<Parameters<CompletionConfirmedCallback>, Promise<void>>();
  readonly fileFailed = new CallbackChannel<Parameters<FileFailedCallback>, void | Promise<void>>();

  clear(): void {
    for (const channel of [
      this.fileReceived,
      this.fileRequested,
      this.fileProgress,
      this.fileListReceived,
      this.folderListReceived,
      this.transferKind,
      this.folderListRequested,
      this.resumeRequest,
      this.resumeAccept,
      this.resumeReject,
      this.progressUpdate,
      this.completionConfirmed,
      this.fileFailed,
    ] as Array<CallbackChannel<never[], unknown>>) {
      channel.clear();
    }
  }
}
