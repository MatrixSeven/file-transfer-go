type PeerConnectionEvent = 'connectionstatechange' | 'signalingstatechange';

interface EventfulPeerConnection {
  readonly connectionState: RTCPeerConnectionState;
  readonly signalingState: RTCSignalingState;
  addEventListener(type: PeerConnectionEvent, listener: () => void): void;
  removeEventListener(type: PeerConnectionEvent, listener: () => void): void;
}

function waitForState(
  peer: EventfulPeerConnection,
  event: PeerConnectionEvent,
  isReady: () => boolean,
  hasFailed: () => boolean,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<void> {
  if (isReady()) return Promise.resolve();
  if (hasFailed()) return Promise.reject(new Error('P2P 连接已关闭或失败'));

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      peer.removeEventListener(event, onChange);
      if (error) reject(error);
      else resolve();
    };
    const onChange = () => {
      if (isReady()) finish();
      else if (hasFailed()) finish(new Error('P2P 连接已关闭或失败'));
    };
    const timer = setTimeout(() => finish(new Error(timeoutMessage)), timeoutMs);
    peer.addEventListener(event, onChange);

    // Cover a state transition between the initial check and listener setup.
    onChange();
  });
}

export function waitForPeerConnectionReady(
  peer: EventfulPeerConnection,
  timeoutMs = 10_000,
): Promise<void> {
  return waitForState(
    peer,
    'connectionstatechange',
    () => peer.connectionState === 'connected',
    () => peer.connectionState === 'failed' || peer.connectionState === 'closed',
    timeoutMs,
    '等待 P2P 连接就绪超时',
  );
}

export function waitForStableSignaling(
  peer: EventfulPeerConnection,
  timeoutMs = 10_000,
): Promise<void> {
  return waitForState(
    peer,
    'signalingstatechange',
    () => peer.signalingState === 'stable',
    () => peer.signalingState === 'closed',
    timeoutMs,
    '等待媒体协商完成超时',
  );
}
