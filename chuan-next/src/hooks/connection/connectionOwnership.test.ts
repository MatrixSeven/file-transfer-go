import assert from 'node:assert/strict';
import test from 'node:test';

import { createDeferredOwnershipLease } from './connectionOwnership.ts';

function createManualScheduler() {
  const jobs: Array<{ cancelled: boolean; run: () => void }> = [];
  return {
    schedule(run: () => void) {
      const job = { cancelled: false, run };
      jobs.push(job);
      return () => {
        job.cancelled = true;
      };
    },
    flush() {
      for (const job of jobs.splice(0)) {
        if (!job.cancelled) job.run();
      }
    },
  };
}

test('release followed by immediate reacquire does not dispose the connection', () => {
  let disconnectCount = 0;
  const scheduler = createManualScheduler();
  const ownership = createDeferredOwnershipLease(() => {
    disconnectCount += 1;
  }, scheduler.schedule);

  const releaseReplay = ownership.acquire();
  releaseReplay();
  const releaseMountedOwner = ownership.acquire();
  scheduler.flush();

  assert.equal(disconnectCount, 0);

  releaseMountedOwner();
  scheduler.flush();
  assert.equal(disconnectCount, 1);
});

test('a real release disposes once after the scheduler flushes', () => {
  let disconnectCount = 0;
  const scheduler = createManualScheduler();
  const ownership = createDeferredOwnershipLease(() => {
    disconnectCount += 1;
  }, scheduler.schedule);

  const release = ownership.acquire();
  release();
  release();
  assert.equal(disconnectCount, 0);

  scheduler.flush();
  scheduler.flush();
  assert.equal(disconnectCount, 1);
});
