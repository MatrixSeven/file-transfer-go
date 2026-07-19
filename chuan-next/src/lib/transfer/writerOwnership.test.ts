import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { WriterOwnershipRegistry, type DisposableWriter } from './writerOwnership.ts';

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
    assert.equal(errors.length, 1);
    assert.deepEqual(events, ['abort:first', 'abort:second']);
  });

  it('disposes an uninstalled replacement when old-writer cleanup fails', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'old', true));

    await assert.rejects(() => registry.replace('file', 'g2', writer(events, 'new')), /abort failed/);

    assert.equal(registry.size, 0);
    assert.deepEqual(events, ['abort:old', 'abort:new']);
  });
});
