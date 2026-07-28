import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CompletionReceiptRegistry,
  CompletionResponderRegistry,
} from './completionHandshake.ts';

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

    assert.equal(await registry.confirm('file-1', 'generation-old', async () => { deleted = true; }), undefined);
    assert.equal(deleted, false);
    assert.equal(registry.get('file-1'), receipt);
  });

  it('retains the receipt and retries durable deletion after the first confirmation fails', async () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);
    let attempts = 0;

    await assert.rejects(() => registry.confirm('file-1', 'generation-1', async () => {
      attempts += 1;
      throw new Error('delete failed');
    }), /delete failed/);
    assert.equal(registry.get('file-1'), receipt);
    assert.equal(registry.isCommitted('file-1', 'generation-1'), false);

    assert.equal(await registry.confirm('file-1', 'generation-1', async () => {
      attempts += 1;
    }), receipt);
    assert.equal(attempts, 2);
    assert.equal(registry.isCommitted('file-1', 'generation-1'), true);
  });

  it('retains a committed tombstone and does not repeat durable deletion for duplicate confirmed messages', async () => {
    const registry = new CompletionReceiptRegistry<Receipt>();
    registry.set(receipt);
    const committed: string[] = [];

    assert.equal(await registry.confirm('file-1', 'generation-1', async (fileId, generation) => {
      committed.push(`${fileId}:${generation}`);
    }), receipt);
    assert.equal(await registry.confirm('file-1', 'generation-1', async () => {
      committed.push('duplicate-delete');
    }), receipt);
    assert.deepEqual(committed, ['file-1:generation-1']);
    assert.equal(registry.get('file-1'), receipt);
    assert.equal(registry.remove('file-1', 'generation-old'), undefined);
    assert.equal(registry.remove('file-1', 'generation-1'), receipt);
    assert.equal(registry.get('file-1'), undefined);
  });
});

interface Responder {
  fileId: string;
  generation: string;
  expiresAt: number;
  confirmation: { type: 'file-complete-confirmed' };
}

function responder(generation: string, expiresAt: number = 1_000): Responder {
  return {
    fileId: 'file-1',
    generation,
    expiresAt,
    confirmation: { type: 'file-complete-confirmed' },
  };
}

describe('completed outgoing responder registry', () => {
  it('responds to a duplicate exact ACK after active flow state is gone', () => {
    const registry = new CompletionResponderRegistry<Responder>();
    const current = responder('generation-1');
    registry.set(current);

    assert.equal(registry.getExact('file-1', 'generation-1'), current);
    assert.equal(registry.getExact('file-1', 'generation-old'), undefined);
  });

  it('ignores a stale final ACK without deleting a replacement', () => {
    const registry = new CompletionResponderRegistry<Responder>();
    const old = responder('generation-old');
    const replacement = responder('generation-new');
    registry.set(old);
    assert.equal(registry.set(replacement), old);

    assert.equal(registry.acknowledgeFinal('file-1', 'generation-old'), undefined);
    assert.equal(registry.getExact('file-1', 'generation-new'), replacement);
  });

  it('removes the exact responder after final ACK', () => {
    const registry = new CompletionResponderRegistry<Responder>();
    const current = responder('generation-1');
    registry.set(current);

    assert.equal(registry.acknowledgeFinal('file-1', 'generation-1'), current);
    assert.equal(registry.getExact('file-1', 'generation-1'), undefined);
  });

  it('expires responders only at their bounded TTL', () => {
    const registry = new CompletionResponderRegistry<Responder>();
    const early = responder('generation-early', 100);
    const later = { ...responder('generation-later', 300), fileId: 'file-2' };
    registry.set(early);
    registry.set(later);

    assert.deepEqual(registry.expire(99), []);
    assert.deepEqual(registry.expire(100), [early]);
    assert.equal(registry.getExact('file-2', 'generation-later'), later);
    assert.deepEqual(registry.expire(300), [later]);
  });
});
