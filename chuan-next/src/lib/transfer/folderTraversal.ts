import type { FileInfo, FolderNode, FolderSyncPayload } from '../../types/index.ts';

const MAX_PATH_SEGMENT_BYTES = 255;
const SAFE_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ROOT_FOLDER_LABEL = '(根目录)';

export interface FolderFileSelection {
  file: File;
  relativePath: string;
}

export interface FolderPayloadBuildResult {
  payload: FolderSyncPayload;
  fileMap: Map<string, File>;
}

export interface SelectedFolderFile {
  fileInfo: FileInfo;
  relativePath: string;
}

interface ModernFileHandleLike {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}

interface ModernDirectoryHandleLike {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<ModernHandleLike>;
}

type ModernHandleLike = ModernFileHandleLike | ModernDirectoryHandleLike;

interface WebkitFileEntryLike {
  isFile: true;
  isDirectory: false;
  name: string;
  file(success: (file: File) => void, error?: (cause: unknown) => void): void;
}

interface WebkitDirectoryReaderLike {
  readEntries(success: (entries: WebkitEntryLike[]) => void, error?: (cause: unknown) => void): void;
}

interface WebkitDirectoryEntryLike {
  isFile: false;
  isDirectory: true;
  name: string;
  createReader(): WebkitDirectoryReaderLike;
}

type WebkitEntryLike = WebkitFileEntryLike | WebkitDirectoryEntryLike;

export interface DroppedFolderItem {
  kind?: string;
  getAsFileSystemHandle?(): Promise<unknown>;
  webkitGetAsEntry?(): unknown;
}

export class DirectoryTraversalUnsupportedError extends Error {
  constructor() {
    super('This browser does not expose a supported directory traversal API');
    this.name = 'DirectoryTraversalUnsupportedError';
  }
}

function folderPathError(message: string): never {
  throw new Error(`Invalid relative folder path: ${message}`);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/** Validate an untrusted relative file path without silently repairing aliases. */
export function normalizeRelativePath(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    folderPathError('path must be a non-empty string');
  }
  if (value.includes('\0') || value.includes('\\')) {
    folderPathError('NUL and backslash separators are forbidden');
  }
  if (value.startsWith('/') || /^[A-Za-z]:\//.test(value)) {
    folderPathError('absolute paths are forbidden');
  }

  const segments = value.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      folderPathError('empty, dot, and dot-dot segments are forbidden');
    }
    if (utf8ByteLength(segment) > MAX_PATH_SEGMENT_BYTES) {
      folderPathError('each segment must contain at most 255 UTF-8 bytes');
    }
  }
  return segments.join('/');
}

function appendPath(parentPath: string, name: unknown): string {
  if (typeof name !== 'string') folderPathError('entry name must be a string');
  return normalizeRelativePath(parentPath ? `${parentPath}/${name}` : name);
}

function assertModernHandle(value: unknown): ModernHandleLike {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid File System handle');
  }
  const candidate = value as Partial<ModernHandleLike>;
  if (candidate.kind === 'file' && typeof candidate.name === 'string' && typeof candidate.getFile === 'function') {
    return candidate as ModernFileHandleLike;
  }
  if (candidate.kind === 'directory' && typeof candidate.name === 'string' && typeof candidate.values === 'function') {
    return candidate as ModernDirectoryHandleLike;
  }
  throw new Error('Invalid File System handle');
}

async function traverseModernHandle(
  rawHandle: unknown,
  parentPath: string,
  output: FolderFileSelection[],
): Promise<void> {
  const handle = assertModernHandle(rawHandle);
  const relativePath = appendPath(parentPath, handle.name);
  if (handle.kind === 'file') {
    const file = await handle.getFile();
    output.push({ file, relativePath });
    return;
  }
  for await (const child of handle.values()) {
    await traverseModernHandle(child, relativePath, output);
  }
}

function assertWebkitEntry(value: unknown): WebkitEntryLike {
  if (!value || typeof value !== 'object') throw new Error('Invalid WebKit file entry');
  const candidate = value as Partial<WebkitEntryLike>;
  if (
    candidate.isFile === true &&
    candidate.isDirectory === false &&
    typeof candidate.name === 'string' &&
    typeof candidate.file === 'function'
  ) {
    return candidate as WebkitFileEntryLike;
  }
  if (
    candidate.isFile === false &&
    candidate.isDirectory === true &&
    typeof candidate.name === 'string' &&
    typeof candidate.createReader === 'function'
  ) {
    return candidate as WebkitDirectoryEntryLike;
  }
  throw new Error('Invalid WebKit file entry');
}

function readWebkitFile(entry: WebkitFileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

function readWebkitEntries(reader: WebkitDirectoryReaderLike): Promise<WebkitEntryLike[]> {
  return new Promise((resolve, reject) => reader.readEntries(resolve, reject));
}

async function traverseWebkitEntry(
  rawEntry: unknown,
  parentPath: string,
  output: FolderFileSelection[],
): Promise<void> {
  const entry = assertWebkitEntry(rawEntry);
  const relativePath = appendPath(parentPath, entry.name);
  if (entry.isFile) {
    const file = await readWebkitFile(entry);
    output.push({ file, relativePath });
    return;
  }

  const reader = entry.createReader();
  while (true) {
    const batch = await readWebkitEntries(reader);
    if (batch.length === 0) break;
    for (const child of batch) {
      await traverseWebkitEntry(child, relativePath, output);
    }
  }
}

function assertUniqueRelativePaths(files: readonly FolderFileSelection[]): void {
  const paths = new Set<string>();
  for (const entry of files) {
    if (paths.has(entry.relativePath)) {
      folderPathError(`duplicate destination path: ${entry.relativePath}`);
    }
    paths.add(entry.relativePath);
  }
}

/** Recursively collect dropped directories without falling back to flat DataTransfer.files. */
export async function collectDroppedFolderFiles(
  items: Iterable<DroppedFolderItem>,
): Promise<FolderFileSelection[]> {
  const output: FolderFileSelection[] = [];
  let usedTraversalApi = false;
  for (const item of items) {
    if (item.kind !== undefined && item.kind !== 'file') continue;
    if (typeof item.getAsFileSystemHandle === 'function') {
      const handle = await item.getAsFileSystemHandle();
      if (handle) {
        usedTraversalApi = true;
        await traverseModernHandle(handle, '', output);
        continue;
      }
    }
    if (typeof item.webkitGetAsEntry === 'function') {
      const entry = item.webkitGetAsEntry();
      if (entry) {
        usedTraversalApi = true;
        await traverseWebkitEntry(entry, '', output);
        continue;
      }
    }
    throw new DirectoryTraversalUnsupportedError();
  }
  if (!usedTraversalApi) throw new DirectoryTraversalUnsupportedError();
  output.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  assertUniqueRelativePaths(output);
  return output;
}

/** Convert a directory input FileList to the same explicit payload used by drag/drop. */
export function directoryInputSelections(files: Iterable<File>): FolderFileSelection[] {
  const output = Array.from(files, file => {
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    if (!relativePath) throw new Error('Directory input file is missing an explicit relative path');
    return { file, relativePath: normalizeRelativePath(relativePath) };
  });
  assertUniqueRelativePaths(output);
  return output;
}

function defaultFileId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `folder_${crypto.randomUUID()}`;
  }
  return `folder_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function validateFileId(fileId: unknown): asserts fileId is string {
  if (typeof fileId !== 'string' || !SAFE_FILE_ID.test(fileId)) {
    throw new Error('Invalid folder file ID');
  }
}

function buildFolderNodes(files: readonly FileInfo[]): FolderNode[] {
  const folderMap = new Map<string, FolderNode>();
  for (const file of files) {
    const segments = file.name.split('/');
    const path = segments.length > 1 ? segments.slice(0, -1).join('/') : ROOT_FOLDER_LABEL;
    const name = path === ROOT_FOLDER_LABEL ? path : segments[segments.length - 2];
    const current = folderMap.get(path) ?? { path, name, fileCount: 0, totalSize: 0 };
    current.fileCount += 1;
    current.totalSize += file.size;
    folderMap.set(path, current);
  }
  return Array.from(folderMap.values()).sort((left, right) => left.path.localeCompare(right.path));
}

/** Build the wire payload from explicit traversed paths; file.name is never a fallback. */
export function buildFolderSyncPayload(
  entries: readonly FolderFileSelection[],
  createId: () => string = defaultFileId,
): FolderPayloadBuildResult {
  const fileMap = new Map<string, File>();
  const paths = new Set<string>();
  const files = entries.map(entry => {
    const relativePath = normalizeRelativePath(entry.relativePath);
    if (paths.has(relativePath)) folderPathError(`duplicate destination path: ${relativePath}`);
    paths.add(relativePath);
    const id = createId();
    validateFileId(id);
    if (fileMap.has(id)) throw new Error(`Duplicate folder file ID: ${id}`);
    fileMap.set(id, entry.file);
    return {
      id,
      name: relativePath,
      size: entry.file.size,
      type: entry.file.type,
      status: 'ready' as const,
      progress: 0,
      lastModified: entry.file.lastModified,
    };
  });
  return { payload: { folders: buildFolderNodes(files), files }, fileMap };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePeerFile(value: unknown): FileInfo {
  if (!isRecord(value)) throw new Error('Invalid folder file metadata');
  validateFileId(value.id);
  const name = normalizeRelativePath(value.name);
  if (typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new Error('Invalid folder file size');
  }
  if (typeof value.type !== 'string' || value.type.includes('\0') || utf8ByteLength(value.type) > 255) {
    throw new Error('Invalid folder file MIME type');
  }
  if (
    value.lastModified !== undefined &&
    (typeof value.lastModified !== 'number' || !Number.isSafeInteger(value.lastModified) || value.lastModified < 0)
  ) {
    throw new Error('Invalid folder file modification time');
  }
  return {
    id: value.id,
    name,
    size: value.size,
    type: value.type,
    status: 'ready',
    progress: 0,
    lastModified: value.lastModified as number | undefined,
  };
}

/** Validate and copy a peer folder list before it reaches React state or directory APIs. */
export function normalizeFolderSyncPayload(value: unknown): FolderSyncPayload {
  if (!isRecord(value) || !Array.isArray(value.files) || !Array.isArray(value.folders)) {
    throw new Error('Invalid folder sync payload');
  }
  const ids = new Set<string>();
  const paths = new Set<string>();
  const files = value.files.map(rawFile => {
    const file = normalizePeerFile(rawFile);
    if (ids.has(file.id)) throw new Error(`Duplicate folder file ID: ${file.id}`);
    if (paths.has(file.name)) folderPathError(`duplicate destination path: ${file.name}`);
    ids.add(file.id);
    paths.add(file.name);
    return file;
  });
  return { files, folders: buildFolderNodes(files) };
}

/** Match a validated directory by path segments and derive safe destinations below it. */
export function selectFolderFiles(value: unknown, folderPath: string): SelectedFolderFile[] {
  const payload = normalizeFolderSyncPayload(value);
  if (folderPath === ROOT_FOLDER_LABEL) {
    return payload.files
      .filter(file => !file.name.includes('/'))
      .map(fileInfo => ({ fileInfo, relativePath: normalizeRelativePath(fileInfo.name) }));
  }
  const selectedPath = normalizeRelativePath(folderPath);
  const prefix = `${selectedPath}/`;
  return payload.files.flatMap(fileInfo => {
    if (!fileInfo.name.startsWith(prefix)) return [];
    return [{ fileInfo, relativePath: normalizeRelativePath(fileInfo.name.slice(prefix.length)) }];
  });
}
