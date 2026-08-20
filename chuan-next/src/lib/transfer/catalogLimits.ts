export const MAX_CATALOG_ENTRIES = 2_048;
export const MAX_CATALOG_SERIALIZED_BYTES = 192 * 1024;
export const MAX_CATALOG_TOTAL_PATH_BYTES = 128 * 1024;
export const MAX_CATALOG_AGGREGATE_FILE_BYTES = Number.MAX_SAFE_INTEGER;
export const MAX_CONTROL_TEXT_BYTES = 224 * 1024;

export function utf8ByteLength(value: string): number {
  let length = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codePoint = value.charCodeAt(index);
    if (codePoint < 0x80) {
      length += 1;
    } else if (codePoint < 0x800) {
      length += 2;
    } else if (codePoint >= 0xd800 && codePoint <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else {
        length += 3;
      }
    } else {
      length += 3;
    }
  }
  return length;
}

export function assertCatalogEntryCount(entryCount: number): void {
  if (!Number.isSafeInteger(entryCount) || entryCount < 0 || entryCount > MAX_CATALOG_ENTRIES) {
    throw new Error(`Catalog entry count exceeds ${MAX_CATALOG_ENTRIES}`);
  }
}

export function assertCatalogSerializedSize(value: unknown): void {
  const serialized = JSON.stringify(value);
  if (serialized === undefined || utf8ByteLength(serialized) > MAX_CATALOG_SERIALIZED_BYTES) {
    throw new Error(`Catalog serialized size exceeds ${MAX_CATALOG_SERIALIZED_BYTES} bytes`);
  }
}

export function assertCatalogTotals(totalPathBytes: number, aggregateFileBytes: number): void {
  if (
    !Number.isSafeInteger(totalPathBytes) ||
    totalPathBytes < 0 ||
    totalPathBytes > MAX_CATALOG_TOTAL_PATH_BYTES
  ) {
    throw new Error(`Catalog path bytes exceed ${MAX_CATALOG_TOTAL_PATH_BYTES}`);
  }
  if (
    !Number.isSafeInteger(aggregateFileBytes) ||
    aggregateFileBytes < 0 ||
    aggregateFileBytes > MAX_CATALOG_AGGREGATE_FILE_BYTES
  ) {
    throw new Error('Catalog aggregate file size exceeds the safe integer bound');
  }
}
