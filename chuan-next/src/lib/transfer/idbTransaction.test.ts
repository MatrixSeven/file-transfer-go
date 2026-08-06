import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  createTransactionSettlement,
  waitForTransaction,
  type AbortableTransactionEventTarget,
  type TransactionEventTarget,
} from './idbTransaction.ts';

function fakeTransaction(): TransactionEventTarget {
  return { oncomplete: null, onerror: null, onabort: null, error: null };
}

function fakeAbortableTransaction(): AbortableTransactionEventTarget & { abortCalls: number } {
  return {
    ...fakeTransaction(),
    abortCalls: 0,
    abort() { this.abortCalls += 1; },
  };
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


  it('keeps a domain validation failure pending until the abort event settles the transaction', async () => {
    const transaction = fakeAbortableTransaction();
    const settlement = createTransactionSettlement(transaction, () => 'never');
    let rejected = false;
    const promise = settlement.promise.catch(error => {
      rejected = true;
      throw error;
    });

    settlement.abortWith(new Error('generation compare-and-set failed'));
    await Promise.resolve();
    assert.equal(transaction.abortCalls, 1);
    assert.equal(rejected, false);

    transaction.onabort?.(new Event('abort'));
    await assert.rejects(() => promise, /compare-and-set failed/);
  });

  it('settles a request failure only through the transaction abort event', async () => {
    const transaction = fakeAbortableTransaction();
    const settlement = createTransactionSettlement(transaction, () => 'never');
    let rejected = false;
    const promise = settlement.promise.catch(error => {
      rejected = true;
      throw error;
    });

    settlement.abortWith(new Error('request failed'));
    await Promise.resolve();
    assert.equal(rejected, false);
    transaction.onabort?.(new Event('abort'));
    await assert.rejects(() => promise, /request failed/);
  });
});
