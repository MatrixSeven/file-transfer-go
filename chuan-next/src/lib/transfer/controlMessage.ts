import { MAX_CONTROL_TEXT_BYTES, utf8ByteLength } from './catalogLimits.ts';

export { MAX_CONTROL_TEXT_BYTES } from './catalogLimits.ts';

function assertControlTextSize(text: string): void {
  if (utf8ByteLength(text) > MAX_CONTROL_TEXT_BYTES) {
    throw new Error(`Control message exceeds ${MAX_CONTROL_TEXT_BYTES} UTF-8 bytes`);
  }
}

export function parseBoundedControlMessage<T = unknown>(text: string): T {
  assertControlTextSize(text);
  return JSON.parse(text) as T;
}

export function serializeBoundedControlMessage(value: unknown): string {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error('Control message is not JSON serializable');
  assertControlTextSize(serialized);
  return serialized;
}
