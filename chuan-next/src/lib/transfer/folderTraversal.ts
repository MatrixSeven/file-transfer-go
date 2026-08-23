import type { FileInfo, FolderNode, FolderSyncPayload } from '../../types/index.ts';
import {
  MAX_CATALOG_AGGREGATE_FILE_BYTES,
  MAX_CATALOG_ENTRIES,
  MAX_CATALOG_TOTAL_PATH_BYTES,
  assertCatalogEntryCount,
  assertCatalogSerializedSize,
  assertCatalogTotals,
  utf8ByteLength,
} from './catalogLimits.ts';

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

export interface FolderCollectionLimits {
  maxEntries: number;
  maxPathBytes: number;
  maxAggregateFileBytes: number;
}

const DEFAULT_FOLDER_COLLECTION_LIMITS: FolderCollectionLimits = {
  maxEntries: MAX_CATALOG_ENTRIES,
  maxPathBytes: MAX_CATALOG_TOTAL_PATH_BYTES,
  maxAggregateFileBytes: MAX_CATALOG_AGGREGATE_FILE_BYTES,
};

function resolveFolderCollectionLimits(
  overrides: Partial<FolderCollectionLimits> = {},
): FolderCollectionLimits {
  const limits = { ...DEFAULT_FOLDER_COLLECTION_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid folder collection limit: ${name}`);
    }
  }
  return limits;
}

class FolderCollectionBudget {
  private entryCount = 0;
  private totalPathBytes = 0;
  private aggregateFileBytes = 0;
  private readonly limits: FolderCollectionLimits;

  constructor(limits: FolderCollectionLimits) {
    this.limits = limits;
  }

  preflightEntryCount(entryCount: number): void {
    if (!Number.isSafeInteger(entryCount) || entryCount < 0 || entryCount > this.limits.maxEntries) {
      throw new Error(`Catalog entry count exceeds ${this.limits.maxEntries}`);
    }
  }

  reserveEntry(): void {
    const nextCount = this.entryCount + 1;
    this.preflightEntryCount(nextCount);
    this.entryCount = nextCount;
  }

  reservePath(relativePath: string): void {
    const nextTotal = this.totalPathBytes + utf8ByteLength(relativePath);
    if (!Number.isSafeInteger(nextTotal) || nextTotal > this.limits.maxPathBytes) {
      throw new Error(`Catalog path bytes exceed ${this.limits.maxPathBytes}`);
    }
    this.totalPathBytes = nextTotal;
  }

  admitFile(file: File): void {
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      throw new Error('Catalog aggregate file size contains an invalid file size');
    }
    const nextTotal = this.aggregateFileBytes + file.size;
    if (!Number.isSafeInteger(nextTotal) || nextTotal > this.limits.maxAggregateFileBytes) {
      throw new Error('Catalog aggregate file size exceeds the configured bound');
    }
    this.aggregateFileBytes = nextTotal;
  }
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
  budget: FolderCollectionBudget,
): Promise<void> {
  const handle = assertModernHandle(rawHandle);
  const relativePath = appendPath(parentPath, handle.name);
  if (handle.kind === 'file') {
    budget.reserveEntry();
    budget.reservePath(relativePath);
    const file = await handle.getFile();
    budget.admitFile(file);
    output.push({ file, relativePath });
    return;
  }
  for await (const child of handle.values()) {
    await traverseModernHandle(child, relativePath, output, budget);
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
  budget: FolderCollectionBudget,
): Promise<void> {
  const entry = assertWebkitEntry(rawEntry);
  const relativePath = appendPath(parentPath, entry.name);
  if (entry.isFile) {
    budget.reserveEntry();
    budget.reservePath(relativePath);
    const file = await readWebkitFile(entry);
    budget.admitFile(file);
    output.push({ file, relativePath });
    return;
  }

  const reader = entry.createReader();
  while (true) {
    const batch = await readWebkitEntries(reader);
    if (batch.length === 0) break;
    for (const child of batch) {
      await traverseWebkitEntry(child, relativePath, output, budget);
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
  assertNoFileAncestorCollisions(paths);
}

interface PathTrieNode {
  terminal: boolean;
  children: Map<string, PathTrieNode>;
}

function assertNoFileAncestorCollisions(paths: Iterable<string>): void {
  const root: PathTrieNode = { terminal: false, children: new Map() };
  for (const path of paths) {
    let current = root;
    for (const segment of path.split('/')) {
      if (current.terminal) {
        folderPathError(`file ancestor collision at ${path}`);
      }
      let child = current.children.get(segment);
      if (!child) {
        child = { terminal: false, children: new Map() };
        current.children.set(segment, child);
      }
      current = child;
    }
    if (current.children.size > 0) {
      folderPathError(`file ancestor collision at ${path}`);
    }
    current.terminal = true;
  }
}

/** Recursively collect dropped directories without falling back to flat DataTransfer.files. */
export async function collectDroppedFolderFiles(
  items: Iterable<DroppedFolderItem>,
  limitOverrides: Partial<FolderCollectionLimits> = {},
): Promise<FolderFileSelection[]> {
  type CapturedItem = {
    modern?: Promise<{ value?: unknown; error?: unknown }>;
    webkitEntry?: unknown;
    webkitError?: unknown;
  };
  const captured: CapturedItem[] = [];
  for (const item of items) {
    if (item.kind !== undefined && item.kind !== 'file') continue;
    const capture: CapturedItem = {};
    if (typeof item.getAsFileSystemHandle === 'function') {
      try {
        capture.modern = Promise.resolve(item.getAsFileSystemHandle()).then(
          value => ({ value }),
          error => ({ error }),
        );
      } catch (error) {
        capture.modern = Promise.resolve({ error });
      }
    }
    if (typeof item.webkitGetAsEntry === 'function') {
      try {
        capture.webkitEntry = item.webkitGetAsEntry();
      } catch (error) {
        capture.webkitError = error;
      }
    }
    captured.push(capture);
  }

  const output: FolderFileSelection[] = [];
  const budget = new FolderCollectionBudget(resolveFolderCollectionLimits(limitOverrides));
  let usedTraversalApi = false;
  for (const item of captured) {
    let modernError: unknown;
    if (item.modern) {
      const result = await item.modern;
      modernError = result.error;
      if (result.value) {
        usedTraversalApi = true;
        await traverseModernHandle(result.value, '', output, budget);
        continue;
      }
    }
    if (item.webkitEntry) {
      usedTraversalApi = true;
      await traverseWebkitEntry(item.webkitEntry, '', output, budget);
      continue;
    }
    if (modernError) throw modernError;
    if (item.webkitError) throw item.webkitError;
    throw new DirectoryTraversalUnsupportedError();
  }
  if (!usedTraversalApi) throw new DirectoryTraversalUnsupportedError();
  output.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  assertUniqueRelativePaths(output);
  return output;
}

/** Convert a directory input FileList to the same explicit payload used by drag/drop. */
export function directoryInputSelections(
  files: Iterable<File>,
  limitOverrides: Partial<FolderCollectionLimits> = {},
): FolderFileSelection[] {
  const budget = new FolderCollectionBudget(resolveFolderCollectionLimits(limitOverrides));
  if (typeof files === 'object' && files !== null && 'length' in files) {
    budget.preflightEntryCount((files as Iterable<File> & { length: number }).length);
  }

  const output: FolderFileSelection[] = [];
  for (const file of files) {
    budget.reserveEntry();
    const relativePath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    if (!relativePath) throw new Error('Directory input file is missing an explicit relative path');
    const normalizedPath = normalizeRelativePath(relativePath);
    budget.reservePath(normalizedPath);
    budget.admitFile(file);
    output.push({ file, relativePath: normalizedPath });
  }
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
    const path = segments.length > 1 ? segments.slice(0, -1).join('/') : '';
    const name = path === '' ? ROOT_FOLDER_LABEL : segments[segments.length - 2];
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
  assertCatalogEntryCount(entries.length);
  const fileMap = new Map<string, File>();
  const paths = new Set<string>();
  let totalPathBytes = 0;
  let aggregateFileBytes = 0;
  const files = entries.map(entry => {
    const relativePath = normalizeRelativePath(entry.relativePath);
    if (paths.has(relativePath)) folderPathError(`duplicate destination path: ${relativePath}`);
    paths.add(relativePath);
    totalPathBytes += utf8ByteLength(relativePath);
    aggregateFileBytes += entry.file.size;
    if (!Number.isSafeInteger(aggregateFileBytes)) {
      throw new Error('Catalog aggregate file size exceeds the safe integer bound');
    }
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
  assertNoFileAncestorCollisions(paths);
  assertCatalogTotals(totalPathBytes, aggregateFileBytes);
  const payload = { folders: buildFolderNodes(files), files };
  assertCatalogSerializedSize(payload);
  return { payload, fileMap };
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
  assertCatalogEntryCount(value.files.length);
  const ids = new Set<string>();
  const paths = new Set<string>();
  let totalPathBytes = 0;
  let aggregateFileBytes = 0;
  const files = value.files.map(rawFile => {
    const file = normalizePeerFile(rawFile);
    if (ids.has(file.id)) throw new Error(`Duplicate folder file ID: ${file.id}`);
    if (paths.has(file.name)) folderPathError(`duplicate destination path: ${file.name}`);
    ids.add(file.id);
    paths.add(file.name);
    totalPathBytes += utf8ByteLength(file.name);
    aggregateFileBytes += file.size;
    if (!Number.isSafeInteger(aggregateFileBytes)) {
      throw new Error('Catalog aggregate file size exceeds the safe integer bound');
    }
    return file;
  });
  assertNoFileAncestorCollisions(paths);
  assertCatalogTotals(totalPathBytes, aggregateFileBytes);
  const payload = { files, folders: buildFolderNodes(files) };
  assertCatalogSerializedSize(payload);
  return payload;
}

/** Match a validated directory by path segments and derive safe destinations below it. */
export function selectFolderFiles(value: unknown, folderPath: string | null): SelectedFolderFile[] {
  const payload = normalizeFolderSyncPayload(value);
  if (folderPath === null) {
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
