import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { CompletionReceiptRegistry } from './completionHandshake.ts';

interface Receipt {
  fileId: string;
  generation: string;
  transportEpoch: number;
  ack: { success: true };
}

const receipt: Receipt = {
  fileId: 'file-1',
  generation: 'generation-1',
  transportEpoch: 4,
  ack: { success: true },
};

describe('completion confirmation registry', () => {
  it('retains a durable receipt when completion ACK is lost', () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);

    assert.equal(registry.get('file-1'), receipt);
  });

  it('returns the same receipt for duplicate completion before confirmation', () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);

    assert.equal(registry.get('file-1')?.ack, receipt.ack);
    assert.equal(registry.get('file-1')?.ack, receipt.ack);
    assert.equal(registry.size, 1);
  });

  it('ignores a stale generation confirmation', async () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);
    let deleted = false;

    assert.equal(await registry.confirm('file-1', 'generation-old', async () => { deleted = true; }), false);
    assert.equal(deleted, false);
    assert.equal(registry.get('file-1'), receipt);
  });

  it('retains the receipt when durable deletion fails', async () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);

    await assert.rejects(() => registry.confirm('file-1', 'generation-1', async () => {
      throw new Error('delete failed');
    }), /delete failed/);
    assert.equal(registry.get('file-1'), receipt);
  });

  it('clears only after exact durable confirmation succeeds', async () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);
    const committed: string[] = [];

    assert.equal(await registry.confirm('file-1', 'generation-1', async (fileId, generation) => {
      committed.push(`${fileId}:${generation}`);
    }), true);
    assert.deepEqual(committed, ['file-1:generation-1']);
    assert.equal(registry.get('file-1'), undefined);
  });
});
