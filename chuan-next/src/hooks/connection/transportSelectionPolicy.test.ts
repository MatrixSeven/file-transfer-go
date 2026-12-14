import assert from 'node:assert/strict';
import test from 'node:test';
import { maySelectRelay } from './transportSelectionPolicy.ts';

const initial = { p2pEstablished: false, transferActive: false, relayAllowed: true, transportMode: 'p2p' as const };

test('allows WS only when initial P2P establishment has not succeeded', () => {
  assert.equal(maySelectRelay(initial), true);
});

test('an established P2P session never downgrades, even after it becomes idle or disconnects', () => {
  for (const transferActive of [false, true]) {
    assert.equal(maySelectRelay({ ...initial, p2pEstablished: true, transferActive }), false);
  }
});

test('never changes a transport during a transfer or in a media-only room', () => {
  assert.equal(maySelectRelay({ ...initial, transferActive: true }), false);
  assert.equal(maySelectRelay({ ...initial, relayAllowed: false }), false);
  assert.equal(maySelectRelay({ ...initial, transportMode: 'relay' }), false);
});
