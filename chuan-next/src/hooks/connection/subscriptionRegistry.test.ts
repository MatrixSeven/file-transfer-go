import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdentitySafeRegistry } from './subscriptionRegistry.ts';

test('a stale unsubscribe cannot delete a newer handler registered for the same key', () => {
  const registry = createIdentitySafeRegistry<string, () => string>();
  const handlerA = () => 'a';
  const handlerB = () => 'b';

  const unsubscribeA = registry.register('file-transfer', handlerA);
  const unsubscribeB = registry.register('file-transfer', handlerB);

  unsubscribeA();

  assert.equal(registry.get('file-transfer'), handlerB);

  unsubscribeB();
  assert.equal(registry.get('file-transfer'), undefined);
});

test('unsubscribe is idempotent and never removes a replacement handler', () => {
  const registry = createIdentitySafeRegistry<string, () => string>();
  const handlerA = () => 'a';
  const handlerB = () => 'b';

  const unsubscribeA = registry.register('chat', handlerA);
  unsubscribeA();
  unsubscribeA();

  const unsubscribeB = registry.register('chat', handlerB);
  unsubscribeA();

  assert.deepEqual([...registry.values()], [handlerB]);

  unsubscribeB();
  unsubscribeB();
  assert.deepEqual([...registry.values()], []);
});
