import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createFileTransferRuntime } from './fileTransferRuntime.ts';

describe('file transfer session runtime', () => {
  it('does not share mutable state between mounted sessions', () => {
    const first = createFileTransferRuntime();
    const second = createFileTransferRuntime();

    first.activeOutgoingTransfers.add('file-1');
    first.pendingControlMessages.set('file-list', { type: 'file-list', payload: [] });

    assert.equal(second.activeOutgoingTransfers.size, 0);
    assert.equal(second.pendingControlMessages.size, 0);
  });

  it('groups receiver, sender, control, and event ownership in one lifecycle', () => {
    const runtime = createFileTransferRuntime();
    assert.equal(runtime.receivingFiles.size, 0);
    assert.equal(runtime.flowControl.size, 0);
    assert.equal(runtime.controlRetryTimers.size, 0);

    let calls = 0;
    runtime.events.folderListRequested.subscribe(() => { calls += 1; });
    runtime.events.folderListRequested.emit();
    runtime.events.clear();
    runtime.events.folderListRequested.emit();
    assert.equal(calls, 1);
  });
});
