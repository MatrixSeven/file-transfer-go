import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_CONTROL_TEXT_BYTES,
  parseBoundedControlMessage,
  serializeBoundedControlMessage,
} from './controlMessage.ts';

describe('bounded JSON control messages', () => {
  it('parses a bounded control message', () => {
    assert.deepEqual(parseBoundedControlMessage('{"type":"ready"}'), { type: 'ready' });
  });

  it('rejects oversized inbound text before attempting JSON parsing', () => {
    const oversizedInvalidJson = `{${' '.repeat(MAX_CONTROL_TEXT_BYTES)}}`;
    assert.throws(
      () => parseBoundedControlMessage(oversizedInvalidJson),
      /control message exceeds/i,
    );
  });

  it('rejects oversized outbound JSON before transport send', () => {
    assert.throws(
      () => serializeBoundedControlMessage({ payload: 'x'.repeat(MAX_CONTROL_TEXT_BYTES) }),
      /control message exceeds/i,
    );
  });
});
