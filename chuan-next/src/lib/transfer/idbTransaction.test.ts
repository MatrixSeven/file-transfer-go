import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { waitForTransaction, type TransactionEventTarget } from './idbTransaction.ts';

function fakeTransaction(): TransactionEventTarget {
  return { oncomplete: null, onerror: null, onabort: null, error: null };
}

describe('IndexedDB transaction settlement', () => {
  it('does not resolve on request success before normalized puts commit', async () => {
    const transaction = fakeTransaction();
    const records: string[] = [];
    let settled = false;
    const promise = waitForTransaction(transaction, () => [...records]).then(value => {
      settled = true;
      return value;
    });

    records.push('normalized-put-queued');
    await Promise.resolve();
    assert.equal(settled, false);
    transaction.oncomplete?.(new Event('complete'));
    assert.deepEqual(await promise, ['normalized-put-queued']);
  });

  for (const eventName of ['onerror', 'onabort'] as const) {
    it(`rejects on transaction ${eventName.slice(2)}`, async () => {
      const transaction = fakeTransaction();
      transaction.error = new Error(`${eventName} failed`);
      const promise = waitForTransaction(transaction, () => []);

      transaction[eventName]?.(new Event(eventName.slice(2)));
      await assert.rejects(() => promise, new RegExp(`${eventName} failed`));
    });
  }
});
