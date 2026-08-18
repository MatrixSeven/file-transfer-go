import { utf8ByteLength } from './catalogLimits.ts';

export const MAX_CHAT_TEXT_BYTES = 100 * 1024;
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_INBOUND_IMAGE_ASSEMBLIES = 4;
export const CHAT_IMAGE_ASSEMBLY_TIMEOUT_MS = 30_000;
export const CHAT_ACK_TIMEOUT_MS = 30_000;
export const CHAT_IMAGE_CHUNK_RAW_BYTES = 60 * 1024;
export const CHAT_IMAGE_CHUNK_ENCODED_BYTES = 4 * Math.ceil(CHAT_IMAGE_CHUNK_RAW_BYTES / 3);

const MAX_CHAT_FILE_NAME_BYTES = 255;
const MAX_CHAT_MIME_BYTES = 255;
const MAX_ACK_ERROR_BYTES = 1_024;
const MAX_REMEMBERED_MESSAGE_IDS = 4_096;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface ChatClock {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

const systemClock: ChatClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: timer => clearTimeout(timer),
};

export interface ChatTextPayload {
  id: string;
  content: string;
  timestamp: number;
}

export interface ChatImageStartPayload {
  id: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  encodedBytes: number;
  totalChunks: number;
  timestamp: number;
}

export interface ChatImageChunkPayload {
  id: string;
  chunkIndex: number;
  totalChunks: number;
  encodedBytes: number;
  data: string;
}

export interface ChatAckPayload {
  id: string;
  success: boolean;
  error?: string;
}

export type ChatDeliveryKind = 'text' | 'image';
export type ChatDeliveryStatus = 'sending' | 'sent' | 'failed';

export class BlobUrlRegistry {
  private readonly urls = new Set<string>();
  private readonly revoke: (url: string) => void;

  constructor(revoke: (url: string) => void = url => URL.revokeObjectURL(url)) {
    this.revoke = revoke;
  }

  get size(): number {
    return this.urls.size;
  }

  add(url: string): void {
    this.urls.add(url);
  }

  revokeAll(): void {
    for (const url of this.urls) this.revoke(url);
    this.urls.clear();
  }
}

interface ImageAssembly {
  readonly start: ChatImageStartPayload;
  readonly transportEpoch: number;
  readonly chunks: Map<number, string>;
  encodedBytes: number;
  readonly timeout: ReturnType<typeof setTimeout>;
}

export interface CompletedImage {
  readonly start: ChatImageStartPayload;
  readonly bytes: Uint8Array;
}

function protocolError(message: string): never {
  throw new Error(`Invalid chat payload: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateTimestamp(value: unknown): asserts value is number {
  if (!isSafeNonNegativeInteger(value)) protocolError('timestamp must be a non-negative safe integer');
}

export function validateChatMessageId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !SAFE_ID_PATTERN.test(value)) {
    protocolError('message ID must contain 1-128 safe identifier characters');
  }
}

function expectedBase64Bytes(rawBytes: number): number {
  return 4 * Math.ceil(rawBytes / 3);
}

export function validateChatTextPayload(value: unknown): ChatTextPayload {
  if (!isRecord(value)) protocolError('text payload must be an object');
  validateChatMessageId(value.id);
  if (typeof value.content !== 'string' || utf8ByteLength(value.content) > MAX_CHAT_TEXT_BYTES) {
    protocolError('text exceeds the 100 KiB UTF-8 limit');
  }
  if (value.content.length === 0) protocolError('text must not be empty');
  validateTimestamp(value.timestamp);
  return { id: value.id, content: value.content, timestamp: value.timestamp };
}

export function validateChatImageStartPayload(value: unknown): ChatImageStartPayload {
  if (!isRecord(value)) protocolError('image start payload must be an object');
  validateChatMessageId(value.id);
  if (
    typeof value.fileName !== 'string' ||
    value.fileName.length === 0 ||
    value.fileName === '.' ||
    value.fileName === '..' ||
    value.fileName.includes('/') ||
    value.fileName.includes('\\') ||
    value.fileName.includes('\0') ||
    utf8ByteLength(value.fileName) > MAX_CHAT_FILE_NAME_BYTES
  ) {
    protocolError('image file name is invalid');
  }
  if (!isSafeNonNegativeInteger(value.fileSize) || value.fileSize === 0) {
    protocolError('image size must be a positive safe integer');
  }
  if (value.fileSize > MAX_CHAT_IMAGE_BYTES) protocolError('image exceeds the 5 MiB limit');
  if (
    typeof value.mimeType !== 'string' ||
    !value.mimeType.startsWith('image/') ||
    value.mimeType.includes('\0') ||
    utf8ByteLength(value.mimeType) > MAX_CHAT_MIME_BYTES
  ) {
    protocolError('image MIME type is invalid');
  }
  if (!isSafeNonNegativeInteger(value.encodedBytes) || value.encodedBytes !== expectedBase64Bytes(value.fileSize)) {
    protocolError('image encoded byte count is inconsistent with its raw size');
  }
  if (
    !isSafeNonNegativeInteger(value.totalChunks) ||
    value.totalChunks === 0 ||
    value.totalChunks !== Math.ceil(value.encodedBytes / CHAT_IMAGE_CHUNK_ENCODED_BYTES)
  ) {
    protocolError('image chunk count is inconsistent with its encoded size');
  }
  validateTimestamp(value.timestamp);
  return {
    id: value.id,
    fileName: value.fileName,
    fileSize: value.fileSize,
    mimeType: value.mimeType,
    encodedBytes: value.encodedBytes,
    totalChunks: value.totalChunks,
    timestamp: value.timestamp,
  };
}

export function validateChatAckPayload(value: unknown): ChatAckPayload {
  if (!isRecord(value)) protocolError('ACK payload must be an object');
  validateChatMessageId(value.id);
  if (typeof value.success !== 'boolean') protocolError('ACK success must be a boolean');
  if (
    value.error !== undefined &&
    (typeof value.error !== 'string' || utf8ByteLength(value.error) > MAX_ACK_ERROR_BYTES)
  ) {
    protocolError('ACK error is invalid');
  }
  return {
    id: value.id,
    success: value.success,
    ...(typeof value.error === 'string' ? { error: value.error } : {}),
  };
}

function validateChunkAgainstAssembly(
  value: unknown,
  assembly: Pick<ImageAssembly, 'start'>,
): ChatImageChunkPayload {
  if (!isRecord(value)) protocolError('image chunk payload must be an object');
  validateChatMessageId(value.id);
  if (value.id !== assembly.start.id) protocolError('image chunk ID does not match its assembly');
  if (!isSafeNonNegativeInteger(value.chunkIndex) || value.chunkIndex >= assembly.start.totalChunks) {
    protocolError('image chunk index is outside the declared range');
  }
  if (value.totalChunks !== assembly.start.totalChunks) protocolError('image chunk count does not match its assembly');
  const expectedLength = Math.min(
    CHAT_IMAGE_CHUNK_ENCODED_BYTES,
    assembly.start.encodedBytes - value.chunkIndex * CHAT_IMAGE_CHUNK_ENCODED_BYTES,
  );
  if (!isSafeNonNegativeInteger(value.encodedBytes) || value.encodedBytes !== expectedLength) {
    protocolError('image chunk encoded byte count is invalid');
  }
  if (
    typeof value.data !== 'string' ||
    value.data.length !== value.encodedBytes ||
    value.data.length > CHAT_IMAGE_CHUNK_ENCODED_BYTES ||
    !BASE64_PATTERN.test(value.data)
  ) {
    protocolError('image chunk base64 data is invalid');
  }
  return {
    id: value.id,
    chunkIndex: value.chunkIndex,
    totalChunks: value.totalChunks,
    encodedBytes: value.encodedBytes,
    data: value.data,
  };
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : 'rejected';
  return message.slice(0, MAX_ACK_ERROR_BYTES);
}

function safePayloadId(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || !SAFE_ID_PATTERN.test(value.id)) return undefined;
  return value.id;
}

export interface InboundChatRegistryOptions {
  readonly clock?: ChatClock;
  readonly onImageTimeout?: (id: string, transportEpoch: number) => void;
}

export class InboundChatRegistry {
  private readonly clock: ChatClock;
  private readonly onImageTimeout?: (id: string, transportEpoch: number) => void;
  private readonly rememberedIds = new Map<string, true>();
  private readonly assemblies = new Map<string, ImageAssembly>();

  constructor(options: InboundChatRegistryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.onImageTimeout = options.onImageTimeout;
  }

  get assemblyCount(): number {
    return this.assemblies.size;
  }

  hasImageAssembly(id: string): boolean {
    return this.assemblies.has(id);
  }

  acceptText(value: unknown): ChatTextPayload {
    const payload = validateChatTextPayload(value);
    this.remember(payload.id);
    return payload;
  }

  startImage(value: unknown, transportEpoch: number): ChatImageStartPayload {
    const start = validateChatImageStartPayload(value);
    if (this.rememberedIds.has(start.id) || this.assemblies.has(start.id)) {
      protocolError('duplicate message ID');
    }
    if (this.assemblies.size >= MAX_INBOUND_IMAGE_ASSEMBLIES) {
      protocolError('at most four concurrent inbound image assemblies are allowed');
    }
    if (!isSafeNonNegativeInteger(transportEpoch)) protocolError('transport epoch is invalid');

    const timeout = this.clock.setTimeout(() => {
      const assembly = this.assemblies.get(start.id);
      if (!assembly) return;
      this.assemblies.delete(start.id);
      this.onImageTimeout?.(start.id, assembly.transportEpoch);
    }, CHAT_IMAGE_ASSEMBLY_TIMEOUT_MS);
    this.assemblies.set(start.id, {
      start,
      transportEpoch,
      chunks: new Map(),
      encodedBytes: 0,
      timeout,
    });
    this.rememberNew(start.id);
    return start;
  }

  addImageChunk(value: unknown, transportEpoch: number): CompletedImage | undefined {
    const id = safePayloadId(value);
    if (!id) protocolError('image chunk ID is invalid');
    const assembly = this.assemblies.get(id);
    if (!assembly) protocolError('image chunk has no active assembly');
    if (assembly.transportEpoch !== transportEpoch) {
      this.abortImage(id);
      protocolError('image cannot cross a transport epoch');
    }
    const chunk = validateChunkAgainstAssembly(value, assembly);
    if (assembly.chunks.has(chunk.chunkIndex)) protocolError('duplicate chunk is not allowed');
    if (assembly.encodedBytes + chunk.encodedBytes > assembly.start.encodedBytes) {
      protocolError('image assembly exceeds its declared encoded byte count');
    }
    assembly.chunks.set(chunk.chunkIndex, chunk.data);
    assembly.encodedBytes += chunk.encodedBytes;
    if (assembly.chunks.size !== assembly.start.totalChunks) return undefined;
    if (assembly.encodedBytes !== assembly.start.encodedBytes) {
      this.abortImage(id);
      protocolError('complete image encoded byte count is inconsistent');
    }
    const ordered: string[] = [];
    for (let index = 0; index < assembly.start.totalChunks; index += 1) {
      const data = assembly.chunks.get(index);
      if (data === undefined) protocolError('image chunks are not contiguous');
      ordered.push(data);
    }
    let bytes: Uint8Array;
    try {
      bytes = decodeBase64(ordered.join(''));
    } catch {
      this.abortImage(id);
      protocolError('image base64 data cannot be decoded');
    }
    if (bytes.byteLength !== assembly.start.fileSize) {
      this.abortImage(id);
      protocolError('decoded image size does not match metadata');
    }
    this.clock.clearTimeout(assembly.timeout);
    this.assemblies.delete(id);
    return { start: assembly.start, bytes };
  }

  abortImage(id: string): boolean {
    const assembly = this.assemblies.get(id);
    if (!assembly) return false;
    this.clock.clearTimeout(assembly.timeout);
    this.assemblies.delete(id);
    return true;
  }

  abortChangedEpoch(currentEpoch: number): string[] {
    const aborted: string[] = [];
    for (const [id, assembly] of this.assemblies) {
      if (assembly.transportEpoch === currentEpoch) continue;
      this.clock.clearTimeout(assembly.timeout);
      this.assemblies.delete(id);
      aborted.push(id);
    }
    return aborted;
  }

  clear(): void {
    for (const assembly of this.assemblies.values()) this.clock.clearTimeout(assembly.timeout);
    this.assemblies.clear();
    this.rememberedIds.clear();
  }

  private remember(id: string): void {
    if (this.rememberedIds.has(id) || this.assemblies.has(id)) protocolError('duplicate message ID');
    this.rememberNew(id);
  }

  private rememberNew(id: string): void {
    this.rememberedIds.delete(id);
    this.rememberedIds.set(id, true);
    while (this.rememberedIds.size > MAX_REMEMBERED_MESSAGE_IDS) {
      const oldest = this.rememberedIds.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.rememberedIds.delete(oldest);
    }
  }
}

export interface InboundCommitOptions<T> {
  readonly commit: (payload: T) => void;
  readonly acknowledge: (ack: ChatAckPayload) => void;
}

export function receiveText(
  value: unknown,
  registry: InboundChatRegistry,
  options: InboundCommitOptions<ChatTextPayload>,
): boolean {
  try {
    const payload = registry.acceptText(value);
    options.commit(payload);
    options.acknowledge({ id: payload.id, success: true });
    return true;
  } catch (error) {
    const id = safePayloadId(value);
    if (id) options.acknowledge({ id, success: false, error: errorText(error) });
    return false;
  }
}

export interface InboundImageCommitOptions {
  readonly commit: (start: ChatImageStartPayload, bytes: Uint8Array) => void;
  readonly acknowledge: (ack: ChatAckPayload) => void;
  readonly reject: (id: string, error: string) => void;
}

export function receiveImageChunk(
  value: unknown,
  transportEpoch: number,
  registry: InboundChatRegistry,
  options: InboundImageCommitOptions,
): boolean | undefined {
  const id = safePayloadId(value);
  const hadActiveAssembly = id ? registry.hasImageAssembly(id) : false;
  try {
    const completed = registry.addImageChunk(value, transportEpoch);
    if (!completed) return undefined;
    options.commit(completed.start, completed.bytes);
    options.acknowledge({ id: completed.start.id, success: true });
    return true;
  } catch (error) {
    if (id) {
      registry.abortImage(id);
      const message = errorText(error);
      if (hadActiveAssembly) options.reject(id, message);
      options.acknowledge({ id, success: false, error: message });
    }
    return false;
  }
}

interface AckWaiter {
  readonly kind: ChatDeliveryKind;
  readonly transportEpoch: number;
  readonly resolve: (success: boolean) => void;
  readonly timeout: ReturnType<typeof setTimeout>;
}

export interface ChatAckWaiterRegistryOptions {
  readonly clock?: ChatClock;
  readonly timeoutMs?: number;
}

export class ChatAckWaiterRegistry {
  private readonly clock: ChatClock;
  private readonly timeoutMs: number;
  private readonly waiters = new Map<string, AckWaiter>();

  constructor(options: ChatAckWaiterRegistryOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.timeoutMs = options.timeoutMs ?? CHAT_ACK_TIMEOUT_MS;
  }

  get size(): number {
    return this.waiters.size;
  }

  begin(kind: ChatDeliveryKind, id: string, transportEpoch: number): Promise<boolean> {
    validateChatMessageId(id);
    if (!isSafeNonNegativeInteger(transportEpoch)) protocolError('transport epoch is invalid');
    if (this.waiters.has(id)) protocolError('duplicate outbound message ID');
    return new Promise<boolean>(resolve => {
      const timeout = this.clock.setTimeout(() => this.settle(id, false), this.timeoutMs);
      this.waiters.set(id, { kind, transportEpoch, resolve, timeout });
    });
  }

  acknowledge(kind: ChatDeliveryKind, value: unknown, currentEpoch: number): boolean {
    let ack: ChatAckPayload;
    try {
      ack = validateChatAckPayload(value);
    } catch {
      return false;
    }
    const waiter = this.waiters.get(ack.id);
    if (!waiter || waiter.kind !== kind) return false;
    const success = ack.success && waiter.transportEpoch === currentEpoch;
    this.settle(ack.id, success);
    return success;
  }

  fail(id: string): boolean {
    return this.settle(id, false);
  }

  failChangedEpoch(currentEpoch: number): string[] {
    const failed: string[] = [];
    for (const [id, waiter] of this.waiters) {
      if (waiter.transportEpoch === currentEpoch) continue;
      this.settle(id, false);
      failed.push(id);
    }
    return failed;
  }

  clear(): void {
    for (const id of [...this.waiters.keys()]) this.settle(id, false);
  }

  private settle(id: string, success: boolean): boolean {
    const waiter = this.waiters.get(id);
    if (!waiter) return false;
    this.waiters.delete(id);
    this.clock.clearTimeout(waiter.timeout);
    waiter.resolve(success);
    return true;
  }
}

export interface ChatWireMessage {
  readonly type: string;
  readonly payload: unknown;
}

interface DeliveryDependencies {
  readonly transportEpoch: number;
  readonly getTransportEpoch: () => number;
  readonly waiters: ChatAckWaiterRegistry;
  readonly sendMessage: (message: ChatWireMessage, expectedEpoch: number) => boolean;
  readonly onStatus: (status: ChatDeliveryStatus) => void;
  readonly isActive?: () => boolean;
}

export interface DeliverChatTextOptions extends DeliveryDependencies {
  readonly payload: ChatTextPayload;
}

function deliveryStillCurrent(options: DeliveryDependencies): boolean {
  return (options.isActive?.() ?? true) && options.getTransportEpoch() === options.transportEpoch;
}

export async function deliverChatText(options: DeliverChatTextOptions): Promise<boolean> {
  const payload = validateChatTextPayload(options.payload);
  options.onStatus('sending');
  const acknowledged = options.waiters.begin('text', payload.id, options.transportEpoch);
  try {
    if (!deliveryStillCurrent(options) || !options.sendMessage({ type: 'chat-text', payload }, options.transportEpoch)) {
      options.waiters.fail(payload.id);
    }
  } catch {
    options.waiters.fail(payload.id);
  }
  const success = await acknowledged;
  const committed = success && deliveryStillCurrent(options);
  options.onStatus(committed ? 'sent' : 'failed');
  return committed;
}

export interface DeliverChatImageOptions extends DeliveryDependencies {
  readonly start: ChatImageStartPayload;
  readonly chunks: readonly ChatImageChunkPayload[];
  readonly waitForBufferDrain: (threshold: number, expectedEpoch: number) => Promise<void>;
}

function validateOutboundImageChunks(
  start: ChatImageStartPayload,
  values: readonly ChatImageChunkPayload[],
): void {
  if (values.length !== start.totalChunks) protocolError('outbound image chunks are not contiguous');
  const chunks: string[] = [];
  let encodedBytes = 0;
  for (let index = 0; index < values.length; index += 1) {
    const chunk = validateChunkAgainstAssembly(values[index], { start });
    if (chunk.chunkIndex !== index) protocolError('outbound image chunks are not contiguous');
    chunks.push(chunk.data);
    encodedBytes += chunk.encodedBytes;
  }
  if (encodedBytes !== start.encodedBytes) protocolError('outbound image encoded byte count is inconsistent');
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(chunks.join(''));
  } catch {
    protocolError('outbound image base64 data cannot be decoded');
  }
  if (bytes.byteLength !== start.fileSize) protocolError('outbound decoded image size is inconsistent');
}

export async function deliverChatImage(options: DeliverChatImageOptions): Promise<boolean> {
  const start = validateChatImageStartPayload(options.start);
  options.onStatus('sending');
  try {
    validateOutboundImageChunks(start, options.chunks);
  } catch {
    options.onStatus('failed');
    return false;
  }
  const acknowledged = options.waiters.begin('image', start.id, options.transportEpoch);
  try {
    if (!deliveryStillCurrent(options) || !options.sendMessage({ type: 'chat-image-start', payload: start }, options.transportEpoch)) {
      options.waiters.fail(start.id);
    } else {
      for (let index = 0; index < options.chunks.length; index += 1) {
        if (!deliveryStillCurrent(options)) throw new Error('transport epoch changed');
        await options.waitForBufferDrain(256 * 1024, options.transportEpoch);
        if (!deliveryStillCurrent(options)) throw new Error('transport epoch changed');
        const chunk = options.chunks[index];
        if (!options.sendMessage({ type: 'chat-image-chunk', payload: chunk }, options.transportEpoch)) {
          throw new Error('image chunk send failed');
        }
      }
    }
  } catch {
    options.waiters.fail(start.id);
  }
  const success = await acknowledged;
  const committed = success && deliveryStillCurrent(options);
  options.onStatus(committed ? 'sent' : 'failed');
  return committed;
}

export function encodeImageBytes(bytes: Uint8Array): string {
  const batches: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 8_192) {
    batches.push(String.fromCharCode(...bytes.subarray(offset, offset + 8_192)));
  }
  return btoa(batches.join(''));
}

export function buildChatImagePayloads(
  id: string,
  file: { readonly name: string; readonly size: number; readonly type: string },
  bytes: Uint8Array,
  timestamp: number,
): { start: ChatImageStartPayload; chunks: ChatImageChunkPayload[] } {
  if (file.size !== bytes.byteLength) protocolError('image bytes do not match the file size');
  const encoded = encodeImageBytes(bytes);
  const totalChunks = Math.ceil(encoded.length / CHAT_IMAGE_CHUNK_ENCODED_BYTES);
  const start = validateChatImageStartPayload({
    id,
    fileName: file.name,
    fileSize: file.size,
    mimeType: file.type,
    encodedBytes: encoded.length,
    totalChunks,
    timestamp,
  });
  const chunks: ChatImageChunkPayload[] = [];
  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    const data = encoded.slice(
      chunkIndex * CHAT_IMAGE_CHUNK_ENCODED_BYTES,
      (chunkIndex + 1) * CHAT_IMAGE_CHUNK_ENCODED_BYTES,
    );
    chunks.push({ id, chunkIndex, totalChunks, encodedBytes: data.length, data });
  }
  return { start, chunks };
}

export function generateChatMessageId(prefix: 'msg' | 'img'): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  const random = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}_${random}`;
}
