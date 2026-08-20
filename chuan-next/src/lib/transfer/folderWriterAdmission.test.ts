import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { admitFolderFileWriter } from './folderWriterAdmission.ts';

function fileInfo() {
  return {
    id: 'file_one',
    name: 'root/nested/a.txt',
    size: 9,
    type: 'text/plain',
    status: 'ready' as const,
    progress: 0,
  };
}

function fakeWriter(events: string[]) {
  return {
    truncate: async (size: number) => { events.push(`truncate:${size}`); },
    seek: async (offset: number) => { events.push(`seek:${offset}`); },
    abort: async () => { events.push('abort'); },
    close: async () => { events.push('close'); },
  };
}

describe('folder writer admission', () => {
  it('admits root/nested/a.txt with the sender leaf filename identity', async () => {
    const events: string[] = [];
    const handle = {
      createWritable: async () => { events.push('create'); return fakeWriter(events); },
    };

    await admitFolderFileWriter({
      fileInfo: fileInfo(),
      catalogPath: 'root/nested/a.txt',
      handle,
      initTransfer: async (_id, name) => {
        events.push(`init:${name}`);
        return { checkpointGeneration: 'checkpoint_one' };
      },
      registerWriter: async (_writer, _handle, expected) => {
        events.push(`register:${expected.checkpointGeneration}`);
        return 'owner_one';
      },
      requestFile: () => { events.push('request'); return true; },
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
      rollbackTransfer: async expected => { events.push(`rollback:${expected.checkpointGeneration}`); },
    });

    assert.deepEqual(events, [
      'init:a.txt',
      'create',
      'truncate:0',
      'seek:0',
      'register:checkpoint_one',
      'request',
    ]);
  });

  it('rolls back the exact record when the file request is rejected', async () => {
    const events: string[] = [];
    const handle = { createWritable: async () => fakeWriter(events) };

    await assert.rejects(() => admitFolderFileWriter({
      fileInfo: fileInfo(),
      catalogPath: 'root/nested/a.txt',
      handle,
      initTransfer: async () => ({ checkpointGeneration: 'checkpoint_one' }),
      registerWriter: async () => 'owner_one',
      requestFile: () => false,
      unregisterWriter: async owner => { events.push(`unregister:${owner}`); },
      rollbackTransfer: async expected => { events.push(`rollback:${expected.checkpointGeneration}`); },
    }), /request send failed/);

    assert.deepEqual(events, [
      'truncate:0',
      'seek:0',
      'unregister:owner_one',
      'rollback:checkpoint_one',
    ]);
  });
});
