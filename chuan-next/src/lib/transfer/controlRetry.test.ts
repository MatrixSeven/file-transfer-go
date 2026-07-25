import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { attemptControlSend, runBoundedControlRetry } from './controlRetry.ts';

describe('control message retry', () => {
  it('converts a buffer-drain rejection into a failed attempt', async () => {
    let sent = false;
    const result = await attemptControlSend({
      waitForDrain: async () => { throw new Error('drain failed'); },
      send: () => { sent = true; return true; },
    });

    assert.equal(result, false);
    assert.equal(sent, false);
  });

  it('retries after rejection and succeeds without exhausting cleanup', async () => {
    let attempts = 0;
    let exhausted = 0;
    const result = await runBoundedControlRetry({
      maxAttempts: 3,
      attempt: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('first failed');
        return true;
      },
      delay: async () => undefined,
      onExhausted: () => { exhausted += 1; },
    });

    assert.equal(result, true);
    assert.equal(attempts, 2);
    assert.equal(exhausted, 0);
  });

  it('bounds failures and invokes exhaustion cleanup once', async () => {
    let attempts = 0;
    let exhausted = 0;
    const result = await runBoundedControlRetry({
      maxAttempts: 3,
      attempt: async () => { attempts += 1; return false; },
      delay: async () => undefined,
      onExhausted: () => { exhausted += 1; },
    });

    assert.equal(result, false);
    assert.equal(attempts, 3);
    assert.equal(exhausted, 1);
  });
});
