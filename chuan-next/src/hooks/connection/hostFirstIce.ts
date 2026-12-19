// Only defer trickled mapping/relay candidates during initial file pairing.
// Leave gathering and ICE priorities to the browser. Never restart ICE or
// replace a working data channel. A hidden tab may throttle its timers.
export const HOST_FIRST_MS = 650;

export function createCandidatePublisher(
  preferHost: boolean,
  send: (candidate: RTCIceCandidate) => void,
) {
  let waiting = preferHost;
  let cancelled = false;
  let deadline = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending: RTCIceCandidate[] = [];

  function release() {
    if (!waiting) return;
    waiting = false;
    clearTimeout(timer);
    for (const candidate of pending.splice(0)) send(candidate);
  }

  function publish(candidate: RTCIceCandidate) {
    if (cancelled) return;
    if (waiting && timer === undefined) {
      deadline = Date.now() + HOST_FIRST_MS;
      timer = setTimeout(release, HOST_FIRST_MS);
    }
    if (waiting && Date.now() >= deadline) release();
    const type = candidate.type ?? /\btyp (\w+)/.exec(candidate.candidate)?.[1];
    if (waiting && (type === 'srflx' || type === 'prflx' || type === 'relay' || !candidate.candidate)) {
      // Keep end-of-candidates behind the deferred candidates.
      pending.push(candidate);
      return;
    }
    send(candidate);
  }

  function cancel() {
    cancelled = true;
    waiting = false;
    clearTimeout(timer);
    pending.length = 0;
  }

  return { publish, release, cancel };
}
