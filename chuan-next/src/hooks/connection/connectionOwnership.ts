export type OwnershipFinalizerScheduler = (finalize: () => void) => () => void;

export interface DeferredOwnershipLease {
  acquire(): () => void;
}

const scheduleMicrotaskFinalizer: OwnershipFinalizerScheduler = finalize => {
  let cancelled = false;
  queueMicrotask(() => {
    if (!cancelled) finalize();
  });
  return () => {
    cancelled = true;
  };
};

export function createDeferredOwnershipLease(
  dispose: () => void,
  schedule: OwnershipFinalizerScheduler = scheduleMicrotaskFinalizer,
): DeferredOwnershipLease {
  let owners = 0;
  let disposed = false;
  let cancelPendingFinalizer: (() => void) | null = null;

  return {
    acquire() {
      if (disposed) {
        throw new Error('Cannot reacquire a disposed connection owner');
      }
      owners += 1;
      cancelPendingFinalizer?.();
      cancelPendingFinalizer = null;

      let released = false;
      return () => {
        if (released) return;
        released = true;
        owners -= 1;
        if (owners !== 0 || cancelPendingFinalizer) return;

        cancelPendingFinalizer = schedule(() => {
          cancelPendingFinalizer = null;
          if (owners !== 0 || disposed) return;
          disposed = true;
          dispose();
        });
      };
    },
  };
}
