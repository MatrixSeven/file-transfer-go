import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ResumeRefreshGuard } from './resumeRefresh.ts';

describe('resume pending refresh lifecycle', () => {
  it('invalidates an older query when a newer query starts', () => {
    const guard = new ResumeRefreshGuard();
    guard.synchronize(true, 'room-a', true);
    const older = guard.begin();
    const newer = guard.begin();

    assert.equal(guard.isCurrent(older), false);
    assert.equal(guard.isCurrent(newer), true);
  });

  it('prevents a room or mode cleanup from repopulating the old dialog', () => {
    const guard = new ResumeRefreshGuard();
    guard.synchronize(true, 'room-a', true);
    const request = guard.begin();

    guard.synchronize(false, 'room-b', true);

    assert.equal(guard.isCurrent(request), false);
  });

  it('invalidates every outstanding query on unmount', () => {
    const guard = new ResumeRefreshGuard();
    guard.synchronize(true, 'room-a', true);
    const request = guard.begin();

    guard.synchronize(true, 'room-a', false);

    assert.equal(guard.isCurrent(request), false);
  });
});
