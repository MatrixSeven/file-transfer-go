import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SERVER_CONTROL_ORIGIN,
  isReservedServerControlType,
  isTrustedServerControlMessage,
} from './serverControl.ts';

test('trusts reserved signaling controls only with the exact server origin envelope', () => {
  assert.equal(isReservedServerControlType('network-hint', 'signaling'), true);
  assert.equal(isTrustedServerControlMessage({
    type: 'network-hint',
    origin: SERVER_CONTROL_ORIGIN,
  }, 'signaling'), true);
  assert.equal(isTrustedServerControlMessage({
    type: 'network-hint',
    origin: true,
  }, 'signaling'), false);
  assert.equal(isTrustedServerControlMessage({
    type: 'network-hint',
    origin: 'server',
  }, 'signaling'), false);
  assert.equal(isTrustedServerControlMessage({ type: 'network-hint' }, 'signaling'), false);
});

test('uses transport-specific reserved controls without treating peer payloads as server controls', () => {
  assert.equal(isReservedServerControlType('relay-ready', 'relay'), true);
  assert.equal(isReservedServerControlType('relay-ready', 'signaling'), false);
  assert.equal(isReservedServerControlType('offer', 'signaling'), false);
  assert.equal(isReservedServerControlType('chat-message', 'relay'), false);
  assert.equal(isTrustedServerControlMessage({
    type: 'relay-peer-joined',
    origin: SERVER_CONTROL_ORIGIN,
  }, 'relay'), true);
  assert.equal(isTrustedServerControlMessage({
    type: 'chat-message',
    origin: SERVER_CONTROL_ORIGIN,
  }, 'relay'), false);
});
