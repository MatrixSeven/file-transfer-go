import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { FILE_CHUNK_SIZE, PROTOCOL_VERSION } from './protocolV2.ts';
import {
  ZERO_INTEGRITY_HASH,
  createEmptyCheckpoint,
  type ResumeCheckpointV2,
} from './resumeCheckpoint.ts';
import {
  ResumeGenerationRegistry,
  assertTransferDeleteAdmission,
  assertTransferSaveAdmission,
  normalizeDurableResumeState,
  transitionDurableResumeState,
} from './resumeState.ts';

const fileSize = FILE_CHUNK_SIZE + 7;
const oneChunkCheckpoint: ResumeCheckpointV2 = {
  protocolVersion: PROTOCOL_VERSION,
  chunkSize: FILE_CHUNK_SIZE,
  totalChunks: 2,
  committedChunks: 1,
  committedBytes: FILE_CHUNK_SIZE,
  integrityHash: 'a'.repeat(64),
  awaitingCompletion: false,
};

describe('durable resume generation state', () => {
  it('admits create-only persistence only when no durable record exists', () => {
    assert.doesNotThrow(() => assertTransferSaveAdmission(undefined, { createOnly: true }));
    assert.throws(
      () => assertTransferSaveAdmission('generation-live', { createOnly: true }),
      /already exists/,
    );
  });

  it('admits replacement persistence only through an exact generation compare-and-set', () => {
    assert.doesNotThrow(() => assertTransferSaveAdmission(
      'generation-old',
      { expectedGeneration: 'generation-old' },
    ));
    assert.throws(
      () => assertTransferSaveAdmission(
        'generation-new',
        { expectedGeneration: 'generation-old' },
      ),
      /compare-and-set/,
    );
  });

  it('rejects a stale completion delete against a replacement durable generation', () => {
    assert.throws(() => assertTransferDeleteAdmission({
      checkpoint: {
        ...oneChunkCheckpoint,
        totalChunks: 1,
        committedChunks: 1,
        committedBytes: FILE_CHUNK_SIZE,
        awaitingCompletion: true,
      },
      generation: 'generation-new',
      completionGeneration: 'generation-new',
    }, 'generation-old', true), /does not match/);
  });

  it('admits only the exact awaiting-completion generation for completion deletion', () => {
    assert.doesNotThrow(() => assertTransferDeleteAdmission({
      checkpoint: {
        ...oneChunkCheckpoint,
        totalChunks: 1,
        committedChunks: 1,
        committedBytes: FILE_CHUNK_SIZE,
        awaitingCompletion: true,
      },
      generation: 'generation-final',
      completionGeneration: 'generation-final',
    }, 'generation-final', true));
  });

  it('resets an incompatible legacy layout instead of retaining its prefix', () => {
    const normalized = normalizeDurableResumeState({
      protocolVersion: 1,
      chunkSize: 256 * 1024,
      totalChunks: 1,
      committedChunks: 1,
      committedBytes: 256 * 1024,
      integrityHash: 'a'.repeat(64),
      awaitingCompletion: false,
      generation: 'legacy-generation',
    }, fileSize);

    assert.equal(normalized.compatible, false);
    assert.deepEqual(normalized.state, {
      checkpoint: createEmptyCheckpoint(fileSize),
      generation: null,
      completionGeneration: null,
    });
  });

  it('retains a generation-exact completion-only checkpoint', () => {
    const normalized = normalizeDurableResumeState({
      protocolVersion: PROTOCOL_VERSION,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks: 2,
      committedChunks: 2,
      committedBytes: fileSize,
      integrityHash: 'b'.repeat(64),
      awaitingCompletion: true,
      generation: 'receive-generation-2',
      completionGeneration: 'receive-generation-2',
    }, fileSize);

    assert.equal(normalized.compatible, true);
    assert.equal(normalized.state.checkpoint.committedChunks, 2);
    assert.equal(normalized.state.checkpoint.committedBytes, fileSize);
    assert.equal(normalized.state.checkpoint.awaitingCompletion, true);
    assert.equal(normalized.state.generation, 'receive-generation-2');
  });

  it('rejects an old generation after an exact transition installed a replacement', () => {
    const initial = {
      checkpoint: oneChunkCheckpoint,
      generation: 'receive-generation-1',
      completionGeneration: null,
    };
    const replacement = transitionDurableResumeState(initial, oneChunkCheckpoint, fileSize, {
      generation: 'receive-generation-2',
      expectedGeneration: 'receive-generation-1',
    });

    assert.equal(replacement.generation, 'receive-generation-2');
    assert.throws(() => transitionDurableResumeState(
      replacement,
      { ...oneChunkCheckpoint, integrityHash: 'c'.repeat(64) },
      fileSize,
      { generation: 'receive-generation-1' },
    ), /generation/);
  });

  it('does not permit a generation replacement without an exact compare-and-set', () => {
    const current = {
      checkpoint: oneChunkCheckpoint,
      generation: 'receive-generation-1',
      completionGeneration: null,
    };

    assert.throws(() => transitionDurableResumeState(
      current,
      oneChunkCheckpoint,
      fileSize,
      { generation: 'receive-generation-2' },
    ), /generation/);
  });

  it('requires an exact generation for awaiting-completion persistence', () => {
    const checkpoint: ResumeCheckpointV2 = {
      ...oneChunkCheckpoint,
      totalChunks: 1,
      committedChunks: 1,
      committedBytes: FILE_CHUNK_SIZE,
      awaitingCompletion: true,
    };
    const current = {
      checkpoint: { ...createEmptyCheckpoint(FILE_CHUNK_SIZE), totalChunks: 1 },
      generation: null,
      completionGeneration: null,
    };

    const next = transitionDurableResumeState(current, checkpoint, FILE_CHUNK_SIZE, {
      generation: 'receive-generation-final',
      expectedGeneration: null,
    });
    assert.equal(next.completionGeneration, 'receive-generation-final');
    assert.equal(next.checkpoint.awaitingCompletion, true);
    assert.equal(next.checkpoint.integrityHash, 'a'.repeat(64));
  });

  it('does not clear awaiting-completion through an ordinary same-generation checkpoint', () => {
    const completed: ResumeCheckpointV2 = {
      protocolVersion: PROTOCOL_VERSION,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks: 1,
      committedChunks: 1,
      committedBytes: FILE_CHUNK_SIZE,
      integrityHash: 'a'.repeat(64),
      awaitingCompletion: true,
    };
    assert.throws(() => transitionDurableResumeState({
      checkpoint: completed,
      generation: 'receive-generation-final',
      completionGeneration: 'receive-generation-final',
    }, { ...completed, awaitingCompletion: false }, FILE_CHUNK_SIZE, {
      generation: 'receive-generation-final',
    }), /awaiting-completion/);
  });

  it('clears awaiting-completion only through an explicit exact reset', () => {
    const completed: ResumeCheckpointV2 = {
      protocolVersion: PROTOCOL_VERSION,
      chunkSize: FILE_CHUNK_SIZE,
      totalChunks: 1,
      committedChunks: 1,
      committedBytes: FILE_CHUNK_SIZE,
      integrityHash: 'a'.repeat(64),
      awaitingCompletion: true,
    };
    const reset = transitionDurableResumeState({
      checkpoint: completed,
      generation: 'receive-generation-final',
      completionGeneration: 'receive-generation-final',
    }, createEmptyCheckpoint(FILE_CHUNK_SIZE), FILE_CHUNK_SIZE, {
      generation: 'receive-generation-reset',
      expectedGeneration: 'receive-generation-final',
      allowReset: true,
      resetAwaitingCompletion: true,
    });
    assert.equal(reset.checkpoint.awaitingCompletion, false);
    assert.equal(reset.generation, 'receive-generation-reset');
  });
});

describe('resume attempt generation lifecycle', () => {
  it('aborts, settles, and cleans the old generation before replacement', async () => {
    const registry = new ResumeGenerationRegistry();
    const events: string[] = [];
    let settleOld!: () => void;
    const oldSettled = new Promise<void>(resolve => { settleOld = resolve; });
    const old = await registry.begin('file-a', 'attempt-1', 3, oldSettled);
    registry.attachCleanup('file-a', 'attempt-1', async () => { events.push('cleanup-old'); });

    const replacing = registry.begin('file-a', 'attempt-2', 3, Promise.resolve()).then(controller => {
      events.push('replacement-ready');
      return controller;
    });
    await Promise.resolve();
    assert.equal(old.signal.aborted, true);
    assert.equal(events.length, 0);

    events.push('settle-old');
    settleOld();
    const replacement = await replacing;
    assert.equal(replacement.signal.aborted, false);
    assert.deepEqual(events, ['settle-old', 'cleanup-old', 'replacement-ready']);
  });

  it('waits for old epoch cleanup before the new epoch becomes ready', async () => {
    const registry = new ResumeGenerationRegistry();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const owner = await registry.begin('file-a', 'attempt-1', 4, settled);
    let cleaned = false;
    registry.attachCleanup('file-a', 'attempt-1', async () => { cleaned = true; });

    let ready = false;
    const switching = registry.synchronizeTransportEpoch(5).then(() => { ready = true; });
    await Promise.resolve();
    assert.equal(owner.signal.aborted, true);
    assert.equal(ready, false);
    assert.equal(cleaned, false);

    settle();
    await switching;
    assert.equal(cleaned, true);
    assert.equal(ready, true);
  });

  it('does not let stale finalization delete a replacement generation', async () => {
    const registry = new ResumeGenerationRegistry();
    await registry.begin('file-a', 'attempt-1', 1, Promise.resolve());
    await registry.begin('file-a', 'attempt-2', 1, Promise.resolve());

    assert.equal(registry.finish('file-a', 'attempt-1'), false);
    assert.equal(registry.isCurrent('file-a', 'attempt-2', 1), true);
  });

  it('serializes concurrent replacements so every active generation is aborted and settled', async () => {
    const registry = new ResumeGenerationRegistry();
    let settleFirst!: () => void;
    let settleSecond!: () => void;
    const first = await registry.begin(
      'file-a',
      'attempt-1',
      1,
      new Promise<void>(resolve => { settleFirst = resolve; }),
    );
    const secondStarting = registry.begin(
      'file-a',
      'attempt-2',
      1,
      new Promise<void>(resolve => { settleSecond = resolve; }),
    );
    let thirdReady = false;
    const thirdStarting = registry.begin('file-a', 'attempt-3', 1, Promise.resolve())
      .then(controller => { thirdReady = true; return controller; });

    settleFirst();
    const second = await secondStarting;
    await Promise.resolve();
    assert.equal(first.signal.aborted, true);
    assert.equal(second.signal.aborted, true);
    assert.equal(thirdReady, false);

    settleSecond();
    const third = await thirdStarting;
    assert.equal(third.signal.aborted, false);
    assert.equal(registry.isCurrent('file-a', 'attempt-3', 1), true);
  });

  it('rejects a stale-epoch generation after epoch synchronization', async () => {
    const registry = new ResumeGenerationRegistry();
    await registry.synchronizeTransportEpoch(8);

    await assert.rejects(
      () => registry.begin('file-a', 'attempt-old', 7, Promise.resolve()),
      /epoch/,
    );
  });

  it('accepts the exact end checkpoint as a completion-only resume state', () => {
    const empty = createEmptyCheckpoint(0);
    const next = transitionDurableResumeState({
      checkpoint: empty,
      generation: null,
      completionGeneration: null,
    }, { ...empty, awaitingCompletion: true, integrityHash: ZERO_INTEGRITY_HASH }, 0, {
      generation: 'empty-generation',
      expectedGeneration: null,
    });

    assert.equal(next.checkpoint.committedChunks, next.checkpoint.totalChunks);
    assert.equal(next.checkpoint.awaitingCompletion, true);
  });
});
