import assert from 'node:assert/strict';
import test from 'node:test';

import { AttemptScopedSingleFlight } from './attemptScopedSingleFlight.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

test('concurrent work for one signaling attempt shares exactly one operation', async () => {
  const singleFlight = new AttemptScopedSingleFlight<object, object>();
  const attempt = {};
  const result = deferred<object>();
  let operationCount = 0;

  const first = singleFlight.run(attempt, async () => {
    operationCount += 1;
    return result.promise;
  });
  const second = singleFlight.run(attempt, async () => {
    operationCount += 1;
    return {};
  });

  await Promise.resolve();
  assert.equal(operationCount, 1);
  assert.equal(first, second);

  const value = {};
  result.resolve(value);
  assert.equal(await first, value);
  assert.equal(await second, value);
});

test('clearing stale work cannot remove a replacement attempt', async () => {
  const singleFlight = new AttemptScopedSingleFlight<object, string>();
  const staleAttempt = {};
  const replacementAttempt = {};
  const stale = deferred<string>();
  const replacement = deferred<string>();

  const stalePromise = singleFlight.run(staleAttempt, () => stale.promise);
  singleFlight.clear(staleAttempt);
  const replacementPromise = singleFlight.run(replacementAttempt, () => replacement.promise);

  stale.resolve('stale');
  assert.equal(await stalePromise, 'stale');
  assert.equal(singleFlight.isCurrent(replacementAttempt), true);

  replacement.resolve('replacement');
  assert.equal(await replacementPromise, 'replacement');
  assert.equal(singleFlight.isCurrent(replacementAttempt), false);
});
