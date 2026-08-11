import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdempotentCleanup } from './connectionOwnership.ts';

test('an owner cleanup lease releases its connection exactly once', () => {
  let disconnectCount = 0;
  const cleanup = createIdempotentCleanup(() => {
    disconnectCount += 1;
  });

  cleanup();
  cleanup();

  assert.equal(disconnectCount, 1);
});

test('a Strict Mode effect replay gets a fresh cleanup lease', () => {
  let disconnectCount = 0;
  const disconnect = () => {
    disconnectCount += 1;
  };

  const replayCleanup = createIdempotentCleanup(disconnect);
  replayCleanup();
  replayCleanup();

  const mountedCleanup = createIdempotentCleanup(disconnect);
  mountedCleanup();
  mountedCleanup();

  assert.equal(disconnectCount, 2);
});
