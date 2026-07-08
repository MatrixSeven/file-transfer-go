export type TransportErrorCode =
  | 'transport-changed'
  | 'channel-closed'
  | 'channel-unavailable'
  | 'buffer-drain-timeout';

export class TransportError extends Error {
  readonly code: TransportErrorCode;

  constructor(code: TransportErrorCode, message: string) {
    super(message);
    this.name = 'TransportError';
    this.code = code;
  }
}

type TransportTransition = {
  code: 'transport-changed' | 'channel-closed';
  previous: object | null;
  current: object | null;
  epoch: number;
};

type TransportTransitionListener = (transition: TransportTransition) => void;

/**
 * Owns the identity and monotonically increasing generation of the active
 * application-data transport. It intentionally has no browser dependencies so
 * transfer state machines can enforce the same admission rule in tests.
 */
export class TransportEpochController {
  private epoch = 0;
  private active: object | null = null;
  private readonly listeners = new Set<TransportTransitionListener>();

  get current(): number {
    return this.epoch;
  }

  get activeTransport(): object | null {
    return this.active;
  }

  capture(): number {
    return this.epoch;
  }

  activate(transport: object): number {
    if (this.active === transport) {
      return this.epoch;
    }

    const previous = this.active;
    this.active = transport;
    this.epoch++;
    this.emit({
      code: 'transport-changed',
      previous,
      current: transport,
      epoch: this.epoch,
    });
    return this.epoch;
  }

  close(transport?: object): boolean {
    if (this.active === null || (transport !== undefined && this.active !== transport)) {
      return false;
    }

    const previous = this.active;
    this.active = null;
    this.epoch++;
    this.emit({
      code: 'channel-closed',
      previous,
      current: null,
      epoch: this.epoch,
    });
    return true;
  }

  assertExpected(expectedEpoch?: number): void {
    if (expectedEpoch !== undefined && expectedEpoch !== this.epoch) {
      throw new TransportError(
        'transport-changed',
        `Transport changed from epoch ${expectedEpoch} to ${this.epoch}`,
      );
    }
  }

  assertUsable(transport: object, expectedEpoch?: number): void {
    this.assertExpected(expectedEpoch);
    if (this.active === null) {
      throw new TransportError('channel-unavailable', 'No active transport is available');
    }
    if (this.active !== transport) {
      throw new TransportError('transport-changed', 'The selected transport is no longer active');
    }
  }

  subscribe(listener: TransportTransitionListener): () => void {
    this.listeners.add(listener);
    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      this.listeners.delete(listener);
    };
  }

  private emit(transition: TransportTransition): void {
    for (const listener of [...this.listeners]) {
      listener(transition);
    }
  }
}

export interface BufferDrainTarget {
  readonly identity: object;
  isOpen(): boolean;
  getBufferedAmount(): number;
}

export interface BufferDrainClock {
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
  setInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
}

const systemClock: BufferDrainClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (timer) => clearTimeout(timer),
  setInterval: (callback, delayMs) => setInterval(callback, delayMs),
  clearInterval: (timer) => clearInterval(timer),
};

export interface WaitForTransportBufferDrainOptions {
  readonly epochs: TransportEpochController;
  readonly target: BufferDrainTarget;
  readonly expectedEpoch?: number;
  readonly threshold?: number;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly clock?: BufferDrainClock;
}

export type P2POpenAdmission = 'keep-relay' | 'activate-p2p';

/** A late P2P candidate cannot take ownership until relay authority is released. */
export function decideP2POpenAdmission(relayLocked: boolean): P2POpenAdmission {
  return relayLocked ? 'keep-relay' : 'activate-p2p';
}

export interface AuthoritativeTransportOptions<T> {
  readonly relayLocked: boolean;
  readonly relay: T | null;
  readonly relayUsable: boolean;
  readonly p2p: T | null;
  readonly p2pUsable: boolean;
}

/**
 * Selects the transport that currently owns application data. A relay lock is
 * authoritative even while its socket is unavailable, so callers must fail
 * instead of silently sending through a late P2P channel.
 */
export function selectAuthoritativeTransport<T>({
  relayLocked,
  relay,
  relayUsable,
  p2p,
  p2pUsable,
}: AuthoritativeTransportOptions<T>): T | null {
  if (relayLocked) {
    return relay && relayUsable ? relay : null;
  }
  if (p2p && p2pUsable) return p2p;
  return relay && relayUsable ? relay : null;
}

export type RelayShutdownCause = 'preserve' | 'failure' | 'cancel';

export interface RelayPublicationState {
  readonly isConnected: boolean;
  readonly isPeerConnected: boolean;
  readonly transportMode: 'p2p' | 'relay';
}

export type RelayShutdownPublicationPatch = Pick<
  RelayPublicationState,
  'isConnected' | 'isPeerConnected' | 'transportMode'
>;

/** State patch for an active, published relay that has stopped serving data. */
export function relayShutdownPublicationPatch(
  state: RelayPublicationState,
  cause: RelayShutdownCause,
): RelayShutdownPublicationPatch | null {
  if (cause === 'preserve' || state.transportMode !== 'relay') return null;
  return {
    isConnected: false,
    isPeerConnected: false,
    transportMode: 'p2p',
  };
}

export function activateTransportCandidate(
  epochs: TransportEpochController,
  transport: object,
  open: boolean,
): boolean {
  if (!open) return false;
  epochs.activate(transport);
  return true;
}

export interface TransportAdmission {
  readonly source: object;
  readonly epoch: number;
}

export function captureTransportAdmission(
  epochs: TransportEpochController,
  source: object,
): TransportAdmission {
  return { source, epoch: epochs.capture() };
}

export function isTransportAdmissionCurrent(
  epochs: TransportEpochController,
  admission: TransportAdmission,
  sourceIsCurrent: boolean,
): boolean {
  if (!sourceIsCurrent) return false;
  try {
    epochs.assertUsable(admission.source, admission.epoch);
    return true;
  } catch (error) {
    if (error instanceof TransportError) return false;
    throw error;
  }
}

export interface MutableTransportRef<T extends object> {
  current: T | null;
}

export function shutdownCurrentTransport<T extends object>(
  transportRef: MutableTransportRef<T>,
  expectedTransport: T | undefined,
  releaseManagerOwnership: (transport: T) => void,
  closeTransport: (transport: T) => void,
  clearAssociatedTimeout?: () => void,
): boolean {
  const transport = expectedTransport ?? transportRef.current;
  if (!transport || transportRef.current !== transport) return false;

  releaseManagerOwnership(transport);
  clearAssociatedTimeout?.();
  transportRef.current = null;
  closeTransport(transport);
  return true;
}

/**
 * Polling is deliberate: RTCDataChannel.bufferedAmountLowThreshold is shared
 * mutable state, so multiple consumers cannot safely install independent low
 * thresholds. Polling supports concurrent waiters without overwriting channel
 * callbacks while epoch subscriptions provide synchronous switch/close aborts.
 */
export function waitForTransportBufferDrain({
  epochs,
  target,
  expectedEpoch,
  threshold = 1024 * 1024,
  timeoutMs = 5000,
  pollIntervalMs = 50,
  clock = systemClock,
}: WaitForTransportBufferDrainOptions): Promise<void> {
  if (!Number.isFinite(threshold) || threshold < 0) {
    return Promise.reject(new RangeError('Buffer drain threshold must be a finite non-negative number'));
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 ||
      !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    return Promise.reject(new RangeError('Buffer drain timing must use finite positive values'));
  }

  const capturedEpoch = expectedEpoch ?? epochs.capture();
  try {
    epochs.assertUsable(target.identity, capturedEpoch);
    if (!target.isOpen()) {
      throw new TransportError('channel-closed', 'The active transport is closed');
    }
    if (target.getBufferedAmount() <= threshold) {
      // The fast path still re-checks immediately before reporting success.
      epochs.assertUsable(target.identity, capturedEpoch);
      return Promise.resolve();
    }
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timers: {
      timeout?: ReturnType<typeof setTimeout>;
      interval?: ReturnType<typeof setInterval>;
    } = {};
    let unsubscribe: () => void = () => {};

    const cleanup = () => {
      if (timers.timeout !== undefined) {
        clock.clearTimeout(timers.timeout);
      }
      if (timers.interval !== undefined) {
        clock.clearInterval(timers.interval);
      }
      unsubscribe();
    };

    const settle = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve();
      }
    };

    const check = () => {
      try {
        epochs.assertUsable(target.identity, capturedEpoch);
        if (!target.isOpen()) {
          throw new TransportError('channel-closed', 'The active transport closed while draining');
        }
        if (target.getBufferedAmount() <= threshold) {
          // This is the post-await epoch check consumed by send loops.
          epochs.assertUsable(target.identity, capturedEpoch);
          settle();
        }
      } catch (error) {
        settle(error);
      }
    };

    timers.timeout = clock.setTimeout(() => {
      settle(new TransportError(
        'buffer-drain-timeout',
        `The transport buffer did not drain below ${threshold} bytes within ${timeoutMs}ms`,
      ));
    }, timeoutMs);
    timers.interval = clock.setInterval(check, pollIntervalMs);
    unsubscribe = epochs.subscribe((transition) => {
      if (transition.code === 'channel-closed' && transition.previous === target.identity) {
        settle(new TransportError('channel-closed', 'The active transport closed while draining'));
        return;
      }
      settle(new TransportError(
        'transport-changed',
        `Transport changed from epoch ${capturedEpoch} to ${transition.epoch}`,
      ));
    });
  });
}
