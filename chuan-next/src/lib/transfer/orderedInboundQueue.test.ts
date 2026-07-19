import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { OrderedInboundQueue } from './orderedInboundQueue.ts';

describe('ordered inbound transport queue', () => {
  it('preserves metadata, delayed Blob data, and completion order', async () => {
    const seen: string[] = [];
    let releaseBlob!: () => void;
    const blobGate = new Promise<void>(resolve => { releaseBlob = resolve; });
    const queue = new OrderedInboundQueue<number>({
      isCurrent: () => true,
      dispatchText: async text => { seen.push(text); },
      dispatchBinary: async bytes => { seen.push(new TextDecoder().decode(bytes)); },
      onError: error => { throw error; },
    });

    const metadata = queue.enqueue('metadata', 1);
    const data = queue.enqueue({
      arrayBuffer: async () => {
        await blobGate;
        return new TextEncoder().encode('data').buffer;
      },
    }, 1);
    const completion = queue.enqueue('completion', 1);

    await metadata;
    assert.deepEqual(seen, ['metadata']);
    releaseBlob();
    await Promise.all([data, completion]);
    assert.deepEqual(seen, ['metadata', 'data', 'completion']);
  });

  it('rechecks admission after asynchronous Blob conversion', async () => {
    const seen: string[] = [];
    let current = true;
    const queue = new OrderedInboundQueue<number>({
      isCurrent: () => current,
      dispatchText: text => { seen.push(text); },
      dispatchBinary: bytes => { seen.push(String(bytes.byteLength)); },
      onError: error => { throw error; },
    });

    await queue.enqueue({
      arrayBuffer: async () => {
        current = false;
        return new Uint8Array([1]).buffer;
      },
    }, 1);

    assert.deepEqual(seen, []);
  });
});
