import assert from 'node:assert/strict';
import test from 'node:test';
import { maskedFileName, monitorProgress } from './monitorProgress.ts';
import type { FileReceiveTransferState } from './fileTransferState';

test('monitor filenames hide paths, short names, and Unicode middles', () => {
  assert.equal(maskedFileName('folder/二月隐私报告.pdf'), '二****告.pdf');
  assert.equal(maskedFileName('C:\\private\\a.jpg'), '*.jpg');
  assert.equal(maskedFileName('ab'), '**');
  assert.equal(maskedFileName('项目.zip'), '**.zip');
  assert.equal(maskedFileName('张三丰.doc'), '张**.doc');
  assert.equal(maskedFileName('会议纪要'), '会**要');
  assert.equal(maskedFileName('计划书草稿.pdf'), '计***稿.pdf');
  assert.equal(maskedFileName('12345678.txt'), '1******8.txt');
  assert.equal(maskedFileName('abcdefghijklmnopqrstuvwxyz.zip'), 'a***e***i***m***.zip');
  assert.equal(maskedFileName('😀中间文档'), '😀***档');
  assert.equal(maskedFileName('1234567890.txt'), '1***5***9*.txt');
});

test('resume reports keep the file identity and distinguish the new attempt', () => {
  const state: FileReceiveTransferState = {
    metadata: {
      protocolVersion: 2, id: 'archive', name: 'private/report.zip', type: 'application/zip',
      chunkSize: 61440, totalChunks: 3, size: 150000, startChunk: 1,
      startBytes: 61440, startIntegrityHash: 'a'.repeat(64), resume: true, awaitingCompletion: false,
    },
    generation: 'retry', streaming: true, committedBytes: 122880,
    committedChunks: 2, integrityHash: 'b'.repeat(64), phase: 'receiving',
  };
  assert.deepEqual(monitorProgress(state, 567.8), {
    id: 'archive:retry', maskedName: 'r****t.zip', resume: true,
    start: 61440, bytes: 122880, total: 150000, speed: 568, done: false,
  });
});

test('only bounded timing and known causes can be included in diagnostics', async () => {
  const { abortIssue, senderIssue, safeWaitMs } = await import('./monitorProgress.ts');
  const { TransportError } = await import('./transportEpoch.ts');
  assert.equal(senderIssue(new TransportError('buffer-drain-timeout', 'private'), 'sending'), 'send-timeout');
  assert.equal(senderIssue(new Error('private'), 'waiting-progress'), 'ack-timeout');
  assert.equal(senderIssue(new Error('private', { cause: 'file-read' }), 'sending'), 'file-read');
  assert.equal(abortIssue('/private/path'), 'sender-abort');
  assert.equal(safeWaitMs(30001), 30001);
  for (const value of [-1, 1e12, Infinity, 'secret', {}]) assert.equal(safeWaitMs(value), undefined);
});
