export type ResumeRequestOrigin = 'manual' | 'metadata-restart' | 'abort-recovery';

export interface TrackedResumeRequest<TCheckpoint extends { fileId: string }> {
  checkpoint: TCheckpoint;
  ownerGeneration: string;
  requestGeneration: string;
  origin: ResumeRequestOrigin;
  recoveryFailureGeneration?: string;
}

const requestTransitions = new WeakMap<Map<string, unknown>, Map<string, Promise<void>>>();

async function withRequestTransition<T>(
  requests: Map<string, unknown>,
  fileId: string,
  operation: () => Promise<T>,
): Promise<T> {
  let tails = requestTransitions.get(requests);
  if (!tails) {
    tails = new Map();
    requestTransitions.set(requests, tails);
  }
  const previous = tails.get(fileId);
  let release!: () => void;
  const tail = new Promise<void>(resolve => { release = resolve; });
  tails.set(fileId, tail);
  if (previous) await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(fileId) === tail) tails.delete(fileId);
  }
}

export async function sendTrackedResumeRequest<TCheckpoint extends { fileId: string }>(
  requests: Map<string, TrackedResumeRequest<TCheckpoint>>,
  request: TrackedResumeRequest<TCheckpoint>,
  send: () => boolean,
  disposeReplaced?: (fileId: string, ownerGeneration: string) => Promise<void>,
): Promise<boolean> {
  const fileId = request.checkpoint.fileId;
  return withRequestTransition(
    requests as unknown as Map<string, unknown>,
    fileId,
    async () => {
      const previous = requests.get(fileId);
      if (previous && previous !== request) {
        if (!disposeReplaced) throw new Error('replacing a resume request requires exact owner disposal');
        await disposeReplaced(fileId, previous.ownerGeneration);
        if (requests.get(fileId) === previous) requests.delete(fileId);
      }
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
  );
}

export interface ConsumeResumeRejectOptions<TCheckpoint extends { fileId: string }> {
  requests: Map<string, TrackedResumeRequest<TCheckpoint>>;
  fileId: string;
  requestGeneration: string;
  beforeDispose?(request: TrackedResumeRequest<TCheckpoint>): Promise<void>;
  disposeOwner(fileId: string, ownerGeneration: string): Promise<void>;
  afterDispose?(request: TrackedResumeRequest<TCheckpoint>): Promise<void>;
}

export async function consumeTrackedResumeReject<TCheckpoint extends { fileId: string }>(
  options: ConsumeResumeRejectOptions<TCheckpoint>,
): Promise<TrackedResumeRequest<TCheckpoint> | undefined> {
  return withRequestTransition(
    options.requests as unknown as Map<string, unknown>,
    options.fileId,
    async () => {
      const request = options.requests.get(options.fileId);
      if (!request || request.requestGeneration !== options.requestGeneration) return undefined;
      await options.beforeDispose?.(request);
      await options.disposeOwner(options.fileId, request.ownerGeneration);
      if (options.requests.get(options.fileId) === request) options.requests.delete(options.fileId);
      await options.afterDispose?.(request);
      return request;
    },
  );
}
