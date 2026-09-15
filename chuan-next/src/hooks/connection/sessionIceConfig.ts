export interface SessionIceCredentials {
  readonly code: string;
  readonly role: 'sender' | 'receiver';
  readonly protocolVersion: 2;
  readonly relayToken: string;
}

export type SessionIceFetch = (
  input: string,
  init: RequestInit,
) => Promise<{
  readonly ok: boolean;
  json(): Promise<unknown>;
}>;

type SessionIceLoader = (
  credentials: SessionIceCredentials,
  signal: AbortSignal,
) => Promise<RTCIceServer[]>;

export const SESSION_ICE_FETCH_TIMEOUT_MS = 5_000;

export interface SessionIceDeadlineScheduler {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemDeadlineScheduler: SessionIceDeadlineScheduler = {
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class StaleSessionIceConfigError extends Error {
  constructor() {
    super('Session ICE configuration belongs to a stale signaling attempt');
    this.name = 'StaleSessionIceConfigError';
  }
}

function parseIceServer(value: unknown): RTCIceServer | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  const urls = candidate.urls;
  const validURLs = typeof urls === 'string'
    ? urls.length > 0
    : Array.isArray(urls) && urls.length > 0 && urls.every(url => typeof url === 'string' && url.length > 0);
  if (!validURLs) return null;
  if (candidate.username !== undefined && typeof candidate.username !== 'string') return null;
  if (candidate.credential !== undefined && typeof candidate.credential !== 'string') return null;

  return {
    urls: urls as string | string[],
    ...(typeof candidate.username === 'string' && candidate.username !== ''
      ? { username: candidate.username }
      : {}),
    ...(typeof candidate.credential === 'string' && candidate.credential !== ''
      ? { credential: candidate.credential }
      : {}),
  };
}

export async function fetchSessionIceServers(
  credentials: SessionIceCredentials,
  fetcher: SessionIceFetch = fetch,
  signal?: AbortSignal,
): Promise<RTCIceServer[]> {
  if (
    credentials.code === ''
    || (credentials.role !== 'sender' && credentials.role !== 'receiver')
    || credentials.protocolVersion !== 2
    || credentials.relayToken === ''
  ) {
    throw new Error('Invalid session ICE credentials');
  }

  const query = new URLSearchParams({
    code: credentials.code,
    role: credentials.role,
    protocol: String(credentials.protocolVersion),
  });
  const response = await fetcher(`/api/ice-servers?${query.toString()}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${credentials.relayToken}`,
    },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    throw new Error('Session ICE request was rejected');
  }

  const data = await response.json();
  if (!data || typeof data !== 'object') {
    throw new Error('Invalid session ICE response');
  }
  const payload = data as Record<string, unknown>;
  if (payload.success !== true || !Array.isArray(payload.servers)) {
    throw new Error('Invalid session ICE response');
  }

  return payload.servers
    .map(parseIceServer)
    .filter((server): server is RTCIceServer => server !== null);
}

interface ActiveSessionIceRequest<Attempt> {
  readonly attempt: Attempt;
  readonly abortController: AbortController;
  readonly promise: Promise<RTCIceServer[] | null>;
  readonly resolve: (servers: RTCIceServer[] | null) => void;
  timeoutHandle: unknown;
  settled: boolean;
}

export class SessionIceConfigController<Attempt> {
  private active: ActiveSessionIceRequest<Attempt> | null = null;
  private readonly deadlineScheduler: SessionIceDeadlineScheduler;

  constructor(deadlineScheduler: SessionIceDeadlineScheduler = systemDeadlineScheduler) {
    this.deadlineScheduler = deadlineScheduler;
  }

  start(
    attempt: Attempt,
    credentials: SessionIceCredentials,
    loader: SessionIceLoader = (value, signal) => fetchSessionIceServers(value, fetch, signal),
  ): void {
    this.clear();
    const abortController = new AbortController();
    let resolveRequest!: (servers: RTCIceServer[] | null) => void;
    const promise = new Promise<RTCIceServer[] | null>(resolve => {
      resolveRequest = resolve;
    });
    const request: ActiveSessionIceRequest<Attempt> = {
      attempt,
      abortController,
      promise,
      resolve: resolveRequest,
      timeoutHandle: undefined,
      settled: false,
    };
    this.active = request;
    request.timeoutHandle = this.deadlineScheduler.setTimeout(() => {
      if (this.active !== request || request.settled) return;
      request.abortController.abort();
      this.settle(request, null);
    }, SESSION_ICE_FETCH_TIMEOUT_MS);

    void Promise.resolve()
      .then(() => loader(credentials, abortController.signal))
      .then(
        servers => this.settle(request, servers),
        () => this.settle(request, null),
      );
  }

  isCurrent(attempt: Attempt): boolean {
    return this.active?.attempt === attempt;
  }

  async wait(attempt: Attempt): Promise<RTCIceServer[] | null> {
    const request = this.active;
    if (!request || request.attempt !== attempt) {
      throw new StaleSessionIceConfigError();
    }
    const servers = await request.promise;
    if (this.active !== request) {
      throw new StaleSessionIceConfigError();
    }
    return servers;
  }

  clear(attempt?: Attempt): void {
    if (!this.active || (attempt !== undefined && this.active.attempt !== attempt)) return;
    const request = this.active;
    this.active = null;
    request.abortController.abort();
    this.settle(request, null);
  }

  private settle(request: ActiveSessionIceRequest<Attempt>, servers: RTCIceServer[] | null): void {
    if (request.settled) return;
    request.settled = true;
    this.deadlineScheduler.clearTimeout(request.timeoutHandle);
    request.resolve(servers);
  }
}
