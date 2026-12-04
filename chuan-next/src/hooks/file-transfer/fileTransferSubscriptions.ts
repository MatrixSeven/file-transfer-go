import type {
  CompletionConfirmedCallback,
  FileFailedCallback,
  FileListReceivedCallback,
  FileProgressCallback,
  FileReceivedCallback,
  FileRequestedCallback,
  FileTransferEvents,
  FolderListReceivedCallback,
  FolderListRequestedCallback,
  ProgressUpdateCallback,
  ResumeAcceptCallback,
  ResumeRejectCallback,
  ResumeRequestCallback,
  TransferKindCallback,
} from './fileTransferEvents';

/** Public event subscriptions exposed by one file-transfer session. */
export function createFileTransferSubscriptions(events: FileTransferEvents) {
  return {
    onFileReceived: (callback: FileReceivedCallback) => events.fileReceived.subscribe(callback),
    onFileRequested: (callback: FileRequestedCallback) => events.fileRequested.subscribe(callback),
    onFileProgress: (callback: FileProgressCallback) => events.fileProgress.subscribe(callback),
    onFileFailed: (callback: FileFailedCallback) => events.fileFailed.subscribe(callback),
    onFileListReceived: (callback: FileListReceivedCallback) => (
      events.fileListReceived.subscribe(callback)
    ),
    onFolderListReceived: (callback: FolderListReceivedCallback) => (
      events.folderListReceived.subscribe(callback)
    ),
    onTransferKind: (callback: TransferKindCallback) => events.transferKind.subscribe(callback),
    onFolderListRequested: (callback: FolderListRequestedCallback) => (
      events.folderListRequested.subscribe(callback)
    ),
    onResumeRequest: (callback: ResumeRequestCallback) => events.resumeRequest.subscribe(callback),
    onResumeAccept: (callback: ResumeAcceptCallback) => events.resumeAccept.subscribe(callback),
    onResumeReject: (callback: ResumeRejectCallback) => events.resumeReject.subscribe(callback),
    onProgressUpdate: (callback: ProgressUpdateCallback) => events.progressUpdate.subscribe(callback),
    onCompletionConfirmed: (callback: CompletionConfirmedCallback) => (
      events.completionConfirmed.subscribe(callback)
    ),
  };
}
