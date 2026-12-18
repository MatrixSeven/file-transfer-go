import assert from 'node:assert/strict';
import test from 'node:test';
import { maskedFileName, monitorProgress } from './monitorProgress.ts';
import type { FileReceiveTransferState } from './fileTransferState';

test('monitor filenames hide paths, short names, and Unicode middles', () => {
  assert.equal(maskedFileName('folder/二月隐私报告.pdf'), '二月**报告.pdf');
  assert.equal(maskedFileName('C:\\private\\a.jpg'), '*.jpg');
  assert.equal(maskedFileName('ab'), '**');
  assert.equal(maskedFileName('😀中间文档'), '😀中*文档');
  assert.equal(maskedFileName('1234567890.txt'), '12****90.txt');
});

test('resume reports keep the file identity and distinguish the new attempt', () => {
  const state: FileReceiveTransferState = {
    metadata: {
      protocolVersion: 2, id: 'archive', name: 'private/report.zip', type: 'application/zip',
      chunkSize: 61440, totalChunks: 3, size: 150000, startChunk: 1,
      startBytes: 61440, startIntegrityHash: 'a'.repeat(64), resume: true, awaitingCompletion: false,
    },
    generation: 'retry', streaming: true, committedBytes: 122880,
    committedChunks: 2, integrityHash: 'b'.repeat(64), completionAccepted: false,
  };
  assert.deepEqual(monitorProgress(state, 567.8), {
    id: 'archive:retry', maskedName: 're**rt.zip', resume: true,
    start: 61440, bytes: 122880, total: 150000, speed: 568, done: false,
  });
});
