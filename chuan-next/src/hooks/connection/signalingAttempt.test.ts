import assert from 'node:assert/strict';
import test from 'node:test';

import { SignalingAttemptController } from './signalingAttempt.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

test('a deferred old attempt cannot send or write state after replacement', async () => {
  const attempts = new SignalingAttemptController<object, object, string>();
  const oldSocket = {};
  const oldPeer = {};
  const oldAttempt = attempts.begin();
  attempts.bindSocket(oldAttempt, oldSocket);
  attempts.bindPeer(oldAttempt, oldPeer);
  const pause = deferred();
  let sends = 0;
  let stateWrites = 0;

  const oldHandler = async () => {
    await pause.promise;
    if (!attempts.isCurrent(oldAttempt, oldSocket, oldPeer)) return;
    sends += 1;
    stateWrites += 1;
  };
  const pending = oldHandler();

  const replacement = attempts.begin();
  attempts.bindSocket(replacement, {});
  attempts.bindPeer(replacement, {});
  pause.resolve();
  await pending;

  assert.equal(sends, 0);
  assert.equal(stateWrites, 0);
});

test('pending candidates belong to the exact attempt and peer', () => {
  const attempts = new SignalingAttemptController<object, object, string>();
  const socket = {};
  const firstPeer = {};
  const attempt = attempts.begin();
  attempts.bindSocket(attempt, socket);
  attempts.bindPeer(attempt, firstPeer);
  assert.equal(attempts.queueCandidate(attempt, socket, firstPeer, 'first'), true);
  assert.equal(attempts.clearPeer(attempt, socket, firstPeer), true);
  assert.deepEqual(attempts.takeCandidates(attempt, socket, firstPeer), []);
  assert.equal(attempts.queueCandidate(attempt, socket, firstPeer, 'released'), false);

  const replacementPeer = {};
  attempts.bindPeer(attempt, replacementPeer);

  assert.deepEqual(attempts.takeCandidates(attempt, socket, firstPeer), []);
  assert.equal(attempts.queueCandidate(attempt, socket, firstPeer, 'stale'), false);
  assert.equal(attempts.queueCandidate(attempt, socket, replacementPeer, 'replacement'), true);
  assert.deepEqual(
    attempts.takeCandidates(attempt, socket, replacementPeer),
    ['replacement'],
  );
});

test('replacement attempt cannot flush the previous attempt candidate queue', () => {
  const attempts = new SignalingAttemptController<object, object, string>();
  const oldSocket = {};
  const oldPeer = {};
  const oldAttempt = attempts.begin();
  attempts.bindSocket(oldAttempt, oldSocket);
  attempts.bindPeer(oldAttempt, oldPeer);
  attempts.queueCandidate(oldAttempt, oldSocket, oldPeer, 'old');

  const nextSocket = {};
  const nextPeer = {};
  const nextAttempt = attempts.begin();
  attempts.bindSocket(nextAttempt, nextSocket);
  attempts.bindPeer(nextAttempt, nextPeer);

  assert.deepEqual(attempts.takeCandidates(oldAttempt, oldSocket, oldPeer), []);
  assert.deepEqual(attempts.takeCandidates(nextAttempt, nextSocket, nextPeer), []);
});

test('deferred work captured for one peer cannot act on its replacement', async () => {
  const attempts = new SignalingAttemptController<object, object, string>();
  const socket = {};
  const firstPeer = {};
  const attempt = attempts.begin();
  attempts.bindSocket(attempt, socket);
  attempts.bindPeer(attempt, firstPeer);
  const firstScope = attempts.capturePeerScope();
  const pause = deferred();
  let staleWrites = 0;
  const pending = (async () => {
    await pause.promise;
    if (!attempts.isPeerScopeCurrent(firstScope)) return;
    staleWrites += 1;
  })();

  attempts.clearPeer(attempt, socket, firstPeer);
  const replacementPeer = {};
  attempts.bindPeer(attempt, replacementPeer);
  pause.resolve();
  await pending;

  assert.equal(staleWrites, 0);
  assert.equal(attempts.isPeerScopeCurrent(firstScope), false);
  assert.equal(attempts.isPeerScopeCurrent(attempts.capturePeerScope()), true);
});
