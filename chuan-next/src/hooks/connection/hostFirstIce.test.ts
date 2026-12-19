import assert from 'node:assert/strict';
import test from 'node:test';
import { createCandidatePublisher, HOST_FIRST_MS } from './hostFirstIce.ts';
import { applyRemoteDescription } from './remoteNegotiation.ts';

function candidate(type: string) {
  return { candidate: type ? 'candidate:1 1 udp 1 mock.local 1 typ ' + type : '', type } as RTCIceCandidate;
}

test('host candidates go first, then mapped and relay candidates, then end-of-candidates', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent: string[] = [];
  const publisher = createCandidatePublisher(true, c => sent.push(c.type!));
  for (const type of ['srflx', 'host', 'relay', 'host', 'prflx', '']) publisher.publish(candidate(type));
  t.mock.timers.tick(HOST_FIRST_MS - 1);
  assert.deepEqual(sent, ['host', 'host']);
  t.mock.timers.tick(1);
  publisher.publish(candidate('relay'));
  assert.deepEqual(sent, ['host', 'host', 'srflx', 'relay', 'prflx', '', 'relay']);
});

test('no delay for ordinary sessions, early release on connection, cancellation drops stale candidates', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent: string[] = [];
  const send = (c: RTCIceCandidate) => sent.push(c.candidate);
  const normal = createCandidatePublisher(false, send);
  normal.publish(candidate('relay'));
  const probe = createCandidatePublisher(true, send);
  probe.publish({candidate: candidate('srflx').candidate} as RTCIceCandidate);
  assert.equal(sent.length, 1);
  probe.release();
  assert.equal(sent.length, 2);
  const previous = createCandidatePublisher(true, send);
  previous.publish(candidate('relay'));
  previous.cancel();
  previous.publish(candidate('host'));
  t.mock.timers.tick(HOST_FIRST_MS * 2);
  assert.equal(sent.length, 2);
});

test('negotiation flushes queued ICE after remote SDP and never re-offers on stale answers', async () => {
  const events: string[] = [];
  const pc = {
    signalingState: 'stable',
    setRemoteDescription: async () => { events.push('remote'); },
    createAnswer: async () => ({ type: 'answer' }),
    setLocalDescription: async () => { events.push('local'); },
  } as unknown as RTCPeerConnection;
  let current = true;
  const apply = (type: 'offer' | 'answer', invalidate = false) => applyRemoteDescription(
    pc, {type}, () => current, async () => { events.push('ice'); current = !invalidate; },
    () => events.push('send'),
  );
  await apply('answer');
  assert.deepEqual(events, []);
  await apply('offer');
  assert.deepEqual(events, ['remote', 'ice', 'local', 'send']);
  await apply('offer', true);
  assert.deepEqual(events.slice(4), ['remote', 'ice']);
});
