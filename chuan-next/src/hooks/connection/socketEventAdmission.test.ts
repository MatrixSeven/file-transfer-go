import assert from 'node:assert/strict';
import test from 'node:test';

import { isCurrentSocketEvent } from './socketEventAdmission.ts';

test('replacement socket admits its events and ignores delayed events from the old socket', () => {
  const oldSocket = { id: 'old' };
  const replacementSocket = { id: 'replacement' };
  const socketRef: { current: typeof oldSocket | null } = { current: oldSocket };
  const admittedEvents: string[] = [];

  const recordEvent = (eventSocket: typeof oldSocket, event: string) => {
    if (isCurrentSocketEvent(socketRef.current, eventSocket)) {
      admittedEvents.push(event);
    }
  };

  socketRef.current = replacementSocket;
  recordEvent(oldSocket, 'old-message');
  recordEvent(oldSocket, 'old-error');
  recordEvent(oldSocket, 'old-close');
  recordEvent(replacementSocket, 'replacement-message');
  recordEvent(replacementSocket, 'replacement-error');
  recordEvent(replacementSocket, 'replacement-close');

  assert.deepEqual(admittedEvents, [
    'replacement-message',
    'replacement-error',
    'replacement-close',
  ]);
});
