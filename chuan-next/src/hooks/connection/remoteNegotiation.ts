// One description transition per offer/answer. ICE can arrive before the SDP
// operation completes, so the caller owns the queue for the exact peer.
export async function applyRemoteDescription(
  pc: RTCPeerConnection,
  description: RTCSessionDescriptionInit,
  isCurrent: () => boolean,
  flushCandidates: () => Promise<void>,
  sendAnswer: (answer: RTCSessionDescriptionInit) => void,
) {
  if (!isCurrent()) return;
  const isOffer = description.type === 'offer';
  if (!isOffer && description.type !== 'answer') return;
  // A late/duplicate answer cannot answer a newly manufactured offer.
  if (pc.signalingState !== (isOffer ? 'stable' : 'have-local-offer')) return;
  await pc.setRemoteDescription(description);
  if (!isCurrent()) return;
  await flushCandidates();
  if (!isCurrent() || !isOffer) return;
  const answer = await pc.createAnswer();
  if (!isCurrent()) return;
  await pc.setLocalDescription(answer);
  if (isCurrent()) sendAnswer(answer);
}
