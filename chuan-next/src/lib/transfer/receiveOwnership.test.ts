import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  captureReceiveOwner,
  isCurrentReceiveOwner,
} from './receiveOwnership.ts';

describe('receive operation ownership', () => {
  it('rejects an old async operation after the file owner is replaced', () => {
    const oldOwner = { generation: 'g1' };
    const replacement = { generation: 'g2' };
    const scope = captureReceiveOwner('file', oldOwner, 7, oldOwner.generation);

    assert.equal(isCurrentReceiveOwner(replacement, 7, scope, replacement.generation), false);
  });

  it('rejects an operation after its transport epoch changes', () => {
    const owner = { generation: 'g1' };
    const scope = captureReceiveOwner('file', owner, 7, owner.generation);

    assert.equal(isCurrentReceiveOwner(owner, 8, scope, owner.generation), false);
    assert.equal(isCurrentReceiveOwner(owner, 7, scope, owner.generation), true);
  });
});
