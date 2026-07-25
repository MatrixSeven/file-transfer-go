export function sendTrackedResumeRequest<T extends { fileId: string }>(
  requests: Map<string, T>,
  checkpoint: T,
  send: () => boolean,
): boolean {
  requests.set(checkpoint.fileId, checkpoint);
  try {
    const sent = send();
    if (!sent && requests.get(checkpoint.fileId) === checkpoint) {
      requests.delete(checkpoint.fileId);
    }
    return sent;
  } catch (error) {
    if (requests.get(checkpoint.fileId) === checkpoint) {
      requests.delete(checkpoint.fileId);
    }
    throw error;
  }
}
