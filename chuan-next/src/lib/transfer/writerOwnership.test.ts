import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  WriterOwnershipRegistry,
  WriterRegistrationBatch,
  type DisposableWriter,
} from './writerOwnership.ts';

function writer(events: string[], name: string, fail = false): DisposableWriter {
  return {
    abort: async () => {
      events.push(`abort:${name}`);
      if (fail) throw new Error('abort failed');
    },
    close: async () => { events.push(`close:${name}`); },
  };
}

describe('stream writer ownership', () => {
  it('settles the old writer before installing a replacement', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'old'));
    await registry.replace('file', 'g2', writer(events, 'new'));

    assert.deepEqual(events, ['abort:old']);
    assert.equal(registry.get('file')?.generation, 'g2');
  });

  it('does not let stale-generation cleanup affect the replacement', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'old'));
    await registry.replace('file', 'g2', writer(events, 'new'));

    assert.equal(await registry.abort('file', 'g1'), false);
    assert.equal(registry.get('file')?.generation, 'g2');
    assert.deepEqual(events, ['abort:old']);
  });

  it('cleans every writer on unmount even if one abort rejects', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('first', 'g1', writer(events, 'first', true));
    await registry.replace('second', 'g2', writer(events, 'second'));

    const errors = await registry.abortAll();

    assert.equal(registry.size, 0);
    assert.equal(errors.length, 0);
    assert.deepEqual(events, ['abort:first', 'abort:second', 'close:first']);
  });

  it('falls back to close when an owned writer cannot abort', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'partial', true));

    assert.equal(await registry.abort('file', 'g1'), true);
    assert.equal(registry.size, 0);
    assert.deepEqual(events, ['abort:partial', 'close:partial']);
  });

  it('installs a replacement only after abort fallback closes the old writer', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'old', true));

    await registry.replace('file', 'g2', writer(events, 'new'));

    assert.equal(registry.get('file')?.generation, 'g2');
    assert.deepEqual(events, ['abort:old', 'close:old']);
  });

  it('releases a pending writer that is unnecessary for a completion-only retry', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'pending-1', writer(events, 'completion-retry'));

    assert.equal(await registry.abort('file', 'pending-1'), true);
    assert.equal(registry.get('file'), undefined);
    assert.deepEqual(events, ['abort:completion-retry']);
  });

  it('rolls back every registered writer after a partial batch failure', async () => {
    const events: string[] = [];
    const batch = new WriterRegistrationBatch();
    batch.record('first');
    batch.record('second');

    const errors = await batch.rollback(async fileId => {
      events.push(`unregister:${fileId}`);
      if (fileId === 'first') throw new Error('first failed');
    });

    assert.deepEqual(events, ['unregister:second', 'unregister:first']);
    assert.equal(errors.length, 1);
  });
});
