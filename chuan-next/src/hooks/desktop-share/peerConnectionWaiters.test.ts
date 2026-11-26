import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  waitForPeerConnectionReady,
  waitForStableSignaling,
} from './peerConnectionWaiters.ts';

class FakePeerConnection extends EventTarget {
  connectionState: RTCPeerConnectionState = 'new';
  signalingState: RTCSignalingState = 'have-local-offer';

  setConnectionState(state: RTCPeerConnectionState): void {
    this.connectionState = state;
    this.dispatchEvent(new Event('connectionstatechange'));
  }

  setSignalingState(state: RTCSignalingState): void {
    this.signalingState = state;
    this.dispatchEvent(new Event('signalingstatechange'));
  }
}

describe('desktop peer connection waiters', () => {
  it('resolves on the corresponding browser state event', async () => {
    const peer = new FakePeerConnection();
    const connectionReady = waitForPeerConnectionReady(peer);
    peer.setConnectionState('connected');
    await connectionReady;

    const signalingReady = waitForStableSignaling(peer);
    peer.setSignalingState('stable');
    await signalingReady;
  });

  it('resolves immediately when state is already ready', async () => {
    const peer = new FakePeerConnection();
    peer.connectionState = 'connected';
    peer.signalingState = 'stable';
    await waitForPeerConnectionReady(peer);
    await waitForStableSignaling(peer);
  });

  it('rejects failed connections and timeouts', async () => {
    const failedPeer = new FakePeerConnection();
    failedPeer.connectionState = 'failed';
    await assert.rejects(waitForPeerConnectionReady(failedPeer), /关闭或失败/);

    const pendingPeer = new FakePeerConnection();
    await assert.rejects(waitForStableSignaling(pendingPeer, 1), /媒体协商完成超时/);
  });
});
