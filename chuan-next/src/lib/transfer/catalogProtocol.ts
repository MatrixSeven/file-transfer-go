import type { FileInfo, FolderSyncPayload } from '../../types/index.ts';
import {
  assertCatalogEntryCount,
  assertCatalogSerializedSize,
  assertCatalogTotals,
  utf8ByteLength,
} from './catalogLimits.ts';
import { normalizeFolderSyncPayload } from './folderTraversal.ts';
import { validateFileId } from './protocolV2.ts';

export { MAX_CATALOG_ENTRIES } from './catalogLimits.ts';

const MAX_FILE_NAME_BYTES = 1_024;
const MAX_MIME_TYPE_BYTES = 255;

export interface CatalogMessage {
  type: string;
  payload: unknown;
  channel?: string;
}

export interface CatalogDispatchCallbacks {
  onFileList(files: FileInfo[]): void;
  onFolderList(payload: FolderSyncPayload): void;
}

export interface CatalogSendResult {
  ok: boolean;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeLeafFile(value: unknown): FileInfo {
  if (!isRecord(value)) throw new Error('Invalid file catalog entry');
  validateFileId(value.id);
  if (
    typeof value.name !== 'string' ||
    value.name.length === 0 ||
    value.name === '.' ||
    value.name === '..' ||
    value.name.includes('/') ||
    value.name.includes('\\') ||
    value.name.includes('\0') ||
    utf8ByteLength(value.name) > MAX_FILE_NAME_BYTES
  ) {
    throw new Error('File catalog name must be a safe leaf filename');
  }
  if (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new Error('Invalid file catalog size');
  }
  if (
    typeof value.type !== 'string' ||
    value.type.includes('\0') ||
    utf8ByteLength(value.type) > MAX_MIME_TYPE_BYTES
  ) {
    throw new Error('Invalid file catalog MIME type');
  }
  if (
    value.lastModified !== undefined &&
    (typeof value.lastModified !== 'number' || !Number.isSafeInteger(value.lastModified) || value.lastModified < 0)
  ) {
    throw new Error('Invalid file catalog modification time');
  }
  return {
    id: value.id,
    name: value.name,
    size: value.size,
    type: value.type,
    status: 'ready',
    progress: 0,
    lastModified: value.lastModified as number | undefined,
  };
}

export function normalizeFileCatalog(value: unknown): FileInfo[] {
  if (!Array.isArray(value)) throw new Error('File catalog must be an array');
  assertCatalogEntryCount(value.length);
  const ids = new Set<string>();
  let totalNameBytes = 0;
  let aggregateFileBytes = 0;
  const files = value.map(rawFile => {
    const file = normalizeLeafFile(rawFile);
    if (ids.has(file.id)) throw new Error(`Duplicate file catalog ID: ${file.id}`);
    ids.add(file.id);
    totalNameBytes += utf8ByteLength(file.name);
    aggregateFileBytes += file.size;
    if (!Number.isSafeInteger(aggregateFileBytes)) {
      throw new Error('Catalog aggregate file size exceeds the safe integer bound');
    }
    return file;
  });
  assertCatalogTotals(totalNameBytes, aggregateFileBytes);
  assertCatalogSerializedSize(files);
  return files;
}

/** Production catalog dispatcher: callbacks only observe normalized values. */
export function dispatchCatalogMessage(
  message: CatalogMessage,
  callbacks: CatalogDispatchCallbacks,
): boolean {
  if (message.type === 'file-list') {
    callbacks.onFileList(normalizeFileCatalog(message.payload));
    return true;
  }
  if (message.type === 'folder-list') {
    callbacks.onFolderList(normalizeFolderSyncPayload(message.payload));
    return true;
  }
  return false;
}

export function sendValidatedCatalog(
  type: 'file-list' | 'folder-list',
  payload: unknown,
  send: (message: CatalogMessage) => boolean,
): CatalogSendResult {
  try {
    const normalized = type === 'file-list'
      ? normalizeFileCatalog(payload)
      : normalizeFolderSyncPayload(payload);
    if (!send({ type, payload: normalized })) {
      return {
        ok: false,
        error: type === 'file-list'
          ? '文件列表发送失败，请检查连接后重试'
          : '目录列表发送失败，请检查连接后重试',
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function surfaceCatalogSendResult(
  result: CatalogSendResult,
  onError: (message: string) => void,
): boolean {
  if (result.ok) return true;
  onError(result.error || '文件列表发送失败');
  return false;
}
