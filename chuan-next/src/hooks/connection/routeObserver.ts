import {
  classifySelectedCandidatePair,
  unknownRouteSnapshot,
  type RouteSnapshot,
} from './networkRoute.ts';

const ACTIVE_SAMPLE_INTERVAL_MS = 2_000;
const IDLE_SAMPLE_INTERVAL_MS = 10_000;

export interface RouteObservationBinding {
  readonly peer: RTCPeerConnection;
  readonly transportEpoch: number;
  readonly isCurrent: () => boolean;
  readonly isTransferActive: () => boolean;
  readonly publish: (snapshot: RouteSnapshot) => void;
}

export interface RouteObserver {
  start(binding: RouteObservationBinding): void;
  sampleNow(): Promise<void>;
  stop(): void;
}

interface SelectedPairEventTarget {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

interface ActiveRouteObservationBinding {
  readonly binding: RouteObservationBinding;
}

export function createRouteObserver(deps: {
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
} = {}): RouteObserver {
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimer = deps.clearTimer
    ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));

  let currentBinding: ActiveRouteObservationBinding | null = null;
  let selectedPairTarget: SelectedPairEventTarget | null = null;
  let selectedPairListener: EventListener | null = null;
  let timerHandle: unknown;
  let timerScheduled = false;
  let sampleFlight: Promise<void> | null = null;
  let sampleQueued = false;

  const isExactCurrent = (activeBinding: ActiveRouteObservationBinding): boolean => {
    if (currentBinding !== activeBinding) return false;
    try {
      return activeBinding.binding.isCurrent();
    } catch {
      return false;
    }
  };

  const clearScheduledSample = () => {
    if (!timerScheduled) return;
    const handle = timerHandle;
    timerScheduled = false;
    timerHandle = undefined;
    clearTimer(handle);
  };

  const scheduleNextSample = (activeBinding: ActiveRouteObservationBinding) => {
    if (!isExactCurrent(activeBinding)) return;
    const delayMs = activeBinding.binding.isTransferActive()
      ? ACTIVE_SAMPLE_INTERVAL_MS
      : IDLE_SAMPLE_INTERVAL_MS;
    if (!isExactCurrent(activeBinding)) return;

    timerScheduled = true;
    timerHandle = setTimer(() => {
      timerScheduled = false;
      timerHandle = undefined;
      if (!isExactCurrent(activeBinding)) return;
      void requestSample();
    }, delayMs);
  };

  const runSampleFlight = async (): Promise<void> => {
    while (sampleQueued) {
      sampleQueued = false;
      const activeBinding = currentBinding;
      if (!activeBinding || !isExactCurrent(activeBinding)) continue;
      const { binding } = activeBinding;

      try {
        const reports = await binding.peer.getStats();
        if (!isExactCurrent(activeBinding)) continue;
        const reportValues: Record<string, unknown>[] = [];
        reports.forEach(report => {
          reportValues.push(report as Record<string, unknown>);
        });
        binding.publish(classifySelectedCandidatePair(
          reportValues,
          binding.transportEpoch,
          now(),
        ));
      } catch {
        if (!isExactCurrent(activeBinding)) continue;
        binding.publish(unknownRouteSnapshot(binding.transportEpoch, now()));
      }

      if (!isExactCurrent(activeBinding)) continue;
      if (!sampleQueued) scheduleNextSample(activeBinding);
    }
  };

  const launchSampleFlight = (): Promise<void> => {
    const ownedFlight = runSampleFlight().finally(() => {
      if (sampleFlight !== ownedFlight) return;
      sampleFlight = null;

      const activeBinding = currentBinding;
      if (sampleQueued && activeBinding && isExactCurrent(activeBinding)) {
        return launchSampleFlight();
      }
      sampleQueued = false;
    });
    sampleFlight = ownedFlight;
    return ownedFlight;
  };

  function requestSample(): Promise<void> {
    const activeBinding = currentBinding;
    if (!activeBinding || !isExactCurrent(activeBinding)) return Promise.resolve();

    clearScheduledSample();
    sampleQueued = true;
    if (sampleFlight === null) {
      return launchSampleFlight();
    }
    return sampleFlight;
  }

  const stop = () => {
    clearScheduledSample();
    sampleQueued = false;
    currentBinding = null;
    if (selectedPairTarget && selectedPairListener) {
      selectedPairTarget.removeEventListener('selectedcandidatepairchange', selectedPairListener);
    }
    selectedPairTarget = null;
    selectedPairListener = null;
  };

  const start = (binding: RouteObservationBinding) => {
    stop();
    const activeBinding = { binding };
    currentBinding = activeBinding;

    const target = binding.peer.sctp?.transport.iceTransport as
      | Partial<SelectedPairEventTarget>
      | undefined;
    if (
      target
      && typeof target.addEventListener === 'function'
      && typeof target.removeEventListener === 'function'
    ) {
      selectedPairTarget = target as SelectedPairEventTarget;
      selectedPairListener = () => {
        if (!isExactCurrent(activeBinding)) return;
        void requestSample();
      };
      selectedPairTarget.addEventListener('selectedcandidatepairchange', selectedPairListener);
    }

    void requestSample();
  };

  return {
    start,
    sampleNow: requestSample,
    stop,
  };
}
