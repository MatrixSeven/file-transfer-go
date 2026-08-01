import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { StreamFileWriter } from '../../services/transfer/StreamFileWriter.ts';

function fileHandle(writable: Partial<FileSystemWritableFileStream>): FileSystemFileHandle {
  return {
    kind: 'file',
    name: 'target.bin',
    isSameEntry: async () => false,
    getFile: async () => new File([], 'target.bin'),
    createWritable: async () => writable as FileSystemWritableFileStream,
  } as FileSystemFileHandle;
}

describe('StreamFileWriter resource cleanup', () => {
  it('retains an abort-failed stream so cleanup can be retried exactly', async () => {
    let abortAttempts = 0;
    const writable = {
      truncate: async () => undefined,
      seek: async () => undefined,
      abort: async () => {
        abortAttempts += 1;
        if (abortAttempts === 1) throw new Error('abort failed');
      },
      close: async () => undefined,
    };
    const writer = new StreamFileWriter();
    assert.equal(await writer.resume(fileHandle(writable), 0), true);

    assert.equal((await writer.abort()).success, false);
    assert.equal(writer.getWritable(), writable);
    assert.equal((await writer.abort()).success, true);
    assert.equal(writer.getWritable(), null);
    assert.equal(writer.getFileHandle(), null);
  });

  it('does not retain a handle when resume permission is denied', async () => {
    const handle = {
      ...fileHandle({}),
      queryPermission: async () => 'denied' as PermissionState,
      requestPermission: async () => 'denied' as PermissionState,
    } as FileSystemFileHandle;
    const writer = new StreamFileWriter();

    assert.equal(await writer.resume(handle, 0), false);
    assert.equal(writer.getWritable(), null);
    assert.equal(writer.getFileHandle(), null);
  });

  it('clears a selected handle when writable creation fails', async () => {
    const originalWindow = globalThis.window;
    const handle = fileHandle({});
    handle.createWritable = async () => { throw new Error('create failed'); };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { showSaveFilePicker: async () => handle },
    });
    try {
      const writer = new StreamFileWriter();
      assert.equal(await writer.createNew('target.bin'), null);
      assert.equal(writer.getWritable(), null);
      assert.equal(writer.getFileHandle(), null);
    } finally {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: originalWindow,
      });
    }
  });
});
