import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  canRequestFile,
  captureRecoveryFailureGeneration,
  createTransferFailureState,
  reduceTransferFailures,
  shouldClearTransferQueue,
} from './transferFailureState.ts';

describe('transfer failure state', () => {
  it('keeps a connected folder queue alive after a recoverable file failure', () => {
    const state = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: { fileId: 'file_1', generation: 'generation_1', kind: 'recovery', reason: 'resume rejected' },
    });

    assert.equal(state.connectionError, null);
    assert.equal(state.fileFailures.file_1?.reason, 'resume rejected');
    assert.equal(shouldClearTransferQueue({
      hasRoom: true,
      isConnecting: false,
      isConnected: true,
      connectionError: state.connectionError,
    }), false);
  });

  it('clears transfer UI for an actual connection failure', () => {
    const state = reduceTransferFailures(createTransferFailureState(), {
      type: 'connection-changed',
      error: 'WebSocket disconnected',
    });

    assert.equal(shouldClearTransferQueue({
      hasRoom: true,
      isConnecting: false,
      isConnected: true,
      connectionError: state.connectionError,
    }), true);
  });

  it('clears only the exact file error after its retry succeeds', () => {
    let state = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: { fileId: 'file_1', generation: 'generation_new', kind: 'completion-ack', reason: 'ack send failed' },
    });
    state = reduceTransferFailures(state, {
      type: 'file-recovered',
      fileId: 'file_1',
      generation: 'generation_old',
      kind: 'completion-ack',
    });
    assert.equal(state.fileFailures.file_1?.generation, 'generation_new');

    state = reduceTransferFailures(state, {
      type: 'file-recovered',
      fileId: 'file_1',
      generation: 'generation_new',
      kind: 'completion-ack',
    });
    assert.equal(state.fileFailures.file_1, undefined);
  });

  it('allows another request while a recoverable file error is retained', () => {
    const state = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: { fileId: 'file_1', generation: 'generation_1', kind: 'recovery', reason: 'retry pending' },
    });

    assert.equal(canRequestFile({
      mode: 'receive',
      isConnected: true,
      connectionError: state.connectionError,
    }), true);
  });

  it('does not clear a durable-delete failure when only an ACK retry succeeds', () => {
    let state = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: {
        fileId: 'file_1',
        generation: 'generation_1',
        kind: 'completion-delete',
        reason: 'indexeddb delete failed',
      },
    });

    state = reduceTransferFailures(state, {
      type: 'file-recovered',
      fileId: 'file_1',
      generation: 'generation_1',
      kind: 'completion-ack',
    });

    assert.equal(state.fileFailures.file_1?.kind, 'completion-delete');
  });

  it('does not let success from a new request generation clear a same-file durable failure', () => {
    let state = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: {
        fileId: 'file_1',
        generation: 'generation_old',
        kind: 'completion-delete',
        reason: 'indexeddb delete failed',
      },
    });

    state = reduceTransferFailures(state, {
      type: 'file-recovered',
      fileId: 'file_1',
      generation: 'generation_new',
      kind: 'recovery',
    });

    assert.equal(state.fileFailures.file_1?.kind, 'completion-delete');
    assert.equal(state.fileFailures.file_1?.generation, 'generation_old');
  });

  it('captures only the exact recovery generation for clearing after replacement admission', () => {
    const recoveryState = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: {
        fileId: 'file_1',
        generation: 'generation_failed',
        kind: 'recovery',
        reason: 'automatic resume failed',
      },
    });
    const durableState = reduceTransferFailures(createTransferFailureState(), {
      type: 'file-failed',
      failure: {
        fileId: 'file_1',
        generation: 'generation_completed',
        kind: 'completion-delete',
        reason: 'indexeddb delete failed',
      },
    });

    assert.equal(captureRecoveryFailureGeneration(recoveryState.fileFailures, 'file_1'), 'generation_failed');
    assert.equal(captureRecoveryFailureGeneration(durableState.fileFailures, 'file_1'), undefined);
  });
});
