export type ResumeRequestOrigin = 'manual' | 'metadata-restart' | 'abort-recovery';

export interface TrackedResumeRequest<TCheckpoint extends { fileId: string }> {
  checkpoint: TCheckpoint;
  ownerGeneration: string;
  requestGeneration: string;
  origin: ResumeRequestOrigin;
  recoveryFailureGeneration?: string;
}

export function sendTrackedResumeRequest<TCheckpoint extends { fileId: string }>(
  requests: Map<string, TrackedResumeRequest<TCheckpoint>>,
  request: TrackedResumeRequest<TCheckpoint>,
  send: () => boolean,
): boolean {
  const fileId = request.checkpoint.fileId;
  requests.set(fileId, request);
  try {
    const sent = send();
    if (!sent && requests.get(fileId) === request) {
      requests.delete(fileId);
    }
    return sent;
  } catch (error) {
    if (requests.get(fileId) === request) {
      requests.delete(fileId);
    }
    throw error;
  }
}

export interface ConsumeResumeRejectOptions<TCheckpoint extends { fileId: string }> {
  requests: Map<string, TrackedResumeRequest<TCheckpoint>>;
  fileId: string;
  requestGeneration: string;
  disposeOwner(fileId: string, ownerGeneration: string): Promise<void>;
  onRejected(request: TrackedResumeRequest<TCheckpoint>): Promise<void>;
}

export async function consumeTrackedResumeReject<TCheckpoint extends { fileId: string }>(
  options: ConsumeResumeRejectOptions<TCheckpoint>,
): Promise<TrackedResumeRequest<TCheckpoint> | undefined> {
  const request = options.requests.get(options.fileId);
  if (!request || request.requestGeneration !== options.requestGeneration) return undefined;
  if (options.requests.get(options.fileId) === request) options.requests.delete(options.fileId);
  await options.disposeOwner(options.fileId, request.ownerGeneration);
  await options.onRejected(request);
  return request;
}
