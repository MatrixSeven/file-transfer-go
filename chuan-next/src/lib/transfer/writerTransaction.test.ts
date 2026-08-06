import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { runWriterTransaction } from './writerTransaction.ts';
import { WriterOwnershipTransferError } from './writerOwnership.ts';

interface FakeWriter {
  abort(reason?: unknown): Promise<void>;
  close(): Promise<void>;
}

function fakeWriter(events: string[]): FakeWriter {
  return {
    abort: async () => { events.push('abort'); },
    close: async () => { events.push('close'); },
  };
}

describe('writer setup transaction', () => {
  it('transfers ownership only after persist, prepare, register, and send succeed', async () => {
    const events: string[] = [];
    const result = await runWriterTransaction({
      persist: async () => { events.push('persist'); },
      createWriter: async () => { events.push('create'); return fakeWriter(events); },
      prepareWriter: async () => { events.push('truncate'); },
      registerWriter: async () => { events.push('register'); return 'pending-7'; },
      sendRequest: async owner => { events.push(`send:${owner}`); return true; },
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
    });

    assert.equal(result.ownerGeneration, 'pending-7');
    assert.deepEqual(events, ['persist', 'create', 'truncate', 'register', 'send:pending-7']);
  });

  it('does not create a writer when persistence fails', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      persist: async () => { throw new Error('persist failed'); },
      createWriter: async () => { events.push('create'); return fakeWriter(events); },
      prepareWriter: async () => undefined,
      registerWriter: async () => 'pending-1',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
      rollbackPersistence: async () => { events.push('rollback'); },
    }), /persist failed/);
    assert.deepEqual(events, []);
  });

  it('aborts an unregistered writer when truncate fails', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      createWriter: async () => fakeWriter(events),
      prepareWriter: async () => { throw new Error('truncate failed'); },
      registerWriter: async () => 'pending-1',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
    }), /truncate failed/);
    assert.deepEqual(events, ['abort']);
  });

  it('falls back to close when aborting an unregistered writer fails', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      createWriter: async () => ({
        abort: async () => { events.push('abort'); throw new Error('abort failed'); },
        close: async () => { events.push('close'); },
      }),
      prepareWriter: async () => { throw new Error('truncate failed'); },
      registerWriter: async () => 'pending-1',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
    }), /truncate failed/);
    assert.deepEqual(events, ['abort', 'close']);
  });

  it('retains an unregistered writer when both abort and close fail', async () => {
    const events: string[] = [];
    const failedWriter: FakeWriter = {
      abort: async () => { events.push('abort'); throw new Error('abort failed'); },
      close: async () => { events.push('close'); throw new Error('close failed'); },
    };
    const failure = await runWriterTransaction({
      createWriter: async () => failedWriter,
      prepareWriter: async () => { throw new Error('prepare failed'); },
      registerWriter: async () => 'pending-1',
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
      retainFailedWriter: async writer => {
        assert.equal(writer, failedWriter);
        events.push('retain');
      },
    }).catch(error => error);

    assert.ok(failure instanceof AggregateError);
    assert.deepEqual(events, ['abort', 'close', 'retain']);
  });

  it('aborts an unregistered writer when registration fails', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      createWriter: async () => fakeWriter(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => { throw new Error('register failed'); },
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
    }), /register failed/);
    assert.deepEqual(events, ['abort']);
  });

  it('does not dispose a writer twice when ownership rejected it after exact cleanup', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      createWriter: async () => fakeWriter(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => {
        events.push('registry-cleanup');
        throw new WriterOwnershipTransferError('writer lifecycle is stale');
      },
      sendRequest: async () => true,
      unregisterWriter: async () => undefined,
      retainFailedWriter: async () => { events.push('retain'); },
    }), /lifecycle/);
    assert.deepEqual(events, ['registry-cleanup']);
  });

  it('unregisters the exact owner and rolls back persistence when send returns false', async () => {
    const events: string[] = [];
    await assert.rejects(() => runWriterTransaction({
      persist: async () => { events.push('persist'); },
      createWriter: async () => fakeWriter(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => 'pending-9',
      sendRequest: async () => false,
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
      rollbackPersistence: async () => { events.push('rollback'); },
    }), /request send failed/);
    assert.deepEqual(events, ['persist', 'unregister:pending-9', 'rollback']);
  });

  it('reports cleanup and persistence rollback failures after a send failure', async () => {
    const events: string[] = [];
    const failure = await runWriterTransaction({
      createWriter: async () => fakeWriter(events),
      prepareWriter: async () => undefined,
      registerWriter: async () => 'pending-3',
      sendRequest: async () => false,
      unregisterWriter: async () => { events.push('unregister'); throw new Error('unregister failed'); },
      rollbackPersistence: async () => { events.push('rollback'); throw new Error('rollback failed'); },
    }).catch(error => error);

    assert.ok(failure instanceof AggregateError);
    assert.match(failure.message, /request send failed/);
    assert.equal(failure.errors.length, 2);
    assert.deepEqual(events, ['unregister', 'rollback']);
  });
});
