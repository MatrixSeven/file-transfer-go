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

function deferredWriter(
  events: string[],
  name: string,
): { writer: DisposableWriter; release: () => void } {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return {
    writer: {
      abort: async () => {
        events.push(`abort:${name}`);
        await waiting;
        events.push(`disposed:${name}`);
      },
      close: async () => { events.push(`close:${name}`); },
    },
    release,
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
    assert.deepEqual(events, ['abort:first', 'close:first', 'abort:second']);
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

  it('serializes concurrent replacements so the final owner is g3 and g1/g2 are disposed', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    const first = deferredWriter(events, 'g1');
    const second = deferredWriter(events, 'g2');
    await registry.replace('file', 'g1', first.writer);

    const replacingWithSecond = registry.replace('file', 'g2', second.writer);
    const replacingWithThird = registry.replace('file', 'g3', writer(events, 'g3'));
    await Promise.resolve();
    first.release();
    await replacingWithSecond;
    assert.equal(registry.get('file')?.generation, 'g2');
    second.release();
    await replacingWithThird;

    assert.equal(registry.get('file')?.generation, 'g3');
    assert.deepEqual(events, [
      'abort:g1',
      'disposed:g1',
      'abort:g2',
      'disposed:g2',
    ]);
  });

  it('invalidates an in-flight replacement and admits only the replay lifecycle', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    const first = deferredWriter(events, 'g1');
    await registry.replace('file', 'g1', first.writer);

    const replacing = registry.replace('file', 'g2', writer(events, 'g2'));
    await Promise.resolve();
    const cleanup = registry.abortAll(new Error('lifecycle ended'), true);
    first.release();

    await assert.rejects(() => replacing, /lifecycle/);
    assert.deepEqual(await cleanup, []);
    assert.equal(registry.size, 0);
    assert.deepEqual(events, ['abort:g2', 'abort:g1', 'disposed:g1']);

    registry.reopen();
    await registry.replace('file', 'g3', writer(events, 'g3'));
    assert.equal(registry.get('file')?.generation, 'g3');
  });

  it('does not transfer a pending writer out of ownership after lifecycle cleanup starts', async () => {
    const events: string[] = [];
    const registry = new WriterOwnershipRegistry();
    await registry.replace('file', 'g1', writer(events, 'g1'));
    const lifecycle = registry.captureLifecycle();

    const taking = registry.take('file', 'g1', lifecycle);
    const cleanup = registry.abortAll(new Error('unmounted'));

    assert.equal(await taking, undefined);
    assert.deepEqual(await cleanup, []);
    assert.equal(registry.size, 0);
    assert.deepEqual(events, ['abort:g1']);
  });

  it('retains exact ownership when abort and close both fail so cleanup can retry', async () => {
    const registry = new WriterOwnershipRegistry();
    let abortAttempts = 0;
    let closeAttempts = 0;
    const stubborn: DisposableWriter = {
      abort: async () => {
        abortAttempts += 1;
        if (abortAttempts === 1) throw new Error('abort failed');
      },
      close: async () => {
        closeAttempts += 1;
        throw new Error('close failed');
      },
    };
    await registry.replace('file', 'g1', stubborn);

    await assert.rejects(() => registry.abort('file', 'g1'), /both failed/);
    assert.equal(registry.get('file')?.generation, 'g1');
    assert.equal(registry.size, 1);

    assert.equal(await registry.abort('file', 'g1'), true);
    assert.equal(registry.size, 0);
    assert.equal(abortAttempts, 2);
    assert.equal(closeAttempts, 1);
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
