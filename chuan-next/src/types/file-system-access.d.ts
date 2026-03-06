/**
 * File System Access API 类型声明
 * 用于支持流式文件下载（直接写入磁盘，不在内存中累积）
 * 
 * 支持: Chrome 86+, Edge 86+, Opera 72+
 * 不支持: Firefox, Safari (自动回退到内存方案)
 */

interface FileSystemWritableFileStream extends WritableStream {
  write(data: FileSystemWriteChunkType): Promise<void>;
  seek(position: number): Promise<void>;
  truncate(size: number): Promise<void>;
  close(): Promise<void>;
}

type FileSystemWriteChunkType =
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | string
  | {
      type: 'write' | 'seek' | 'truncate';
      data?: ArrayBuffer | ArrayBufferView | Blob | string;
      position?: number;
      size?: number;
    };

interface FileSystemFileHandle {
  kind: 'file';
  name: string;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileStream>;
  getFile(): Promise<File>;
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  excludeAcceptAllOption?: boolean;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
}

interface Window {
  showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
}
