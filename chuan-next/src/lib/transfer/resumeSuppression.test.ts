import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  ResumeSuppressionRegistry,
} from './resumeSuppression.ts';

interface PendingRecord { id: string }

describe('resume suppression ownership', () => {
  it('unsuppresses the exact rejected owner before refresh so retry can execute', async () => {
    const registry = new ResumeSuppressionRegistry();
    registry.suppress('file_1', 'owner_1');
    const durableRecords: PendingRecord[] = [{ id: 'file_1' }];
    assert.equal(registry.releaseExact('file_1', 'owner_1'), true);
    const refreshed = durableRecords.filter(record => !registry.isSuppressed(record.id));
    assert.deepEqual(refreshed, [{ id: 'file_1' }]);
    assert.equal(registry.isSuppressed('file_1'), false);
  });

  it('keeps a terminally deleted record absent instead of retrying it', async () => {
    const registry = new ResumeSuppressionRegistry();
    registry.suppress('file_1', 'owner_1');
    const durableRecords: PendingRecord[] = [{ id: 'file_1' }];

    durableRecords.splice(0, 1);
    registry.release('file_1');
    const refreshed = durableRecords.filter(record => !registry.isSuppressed(record.id));

    assert.deepEqual(refreshed, []);
    assert.equal(registry.isSuppressed('file_1'), false);
  });

  it('does not let a stale reject unsuppress or refresh a replacement owner', async () => {
    const registry = new ResumeSuppressionRegistry();
    registry.suppress('file_1', 'owner_new');
    assert.equal(registry.releaseExact('file_1', 'owner_old'), false);
    assert.equal(registry.isSuppressed('file_1'), true);
    assert.equal(registry.getIdentity('file_1'), 'owner_new');
  });

  it('rebinds only the preparing attempt to its registered writer owner', () => {
    const registry = new ResumeSuppressionRegistry();
    registry.suppress('file_1', 'attempt_1');

    assert.equal(registry.replaceExact('file_1', 'attempt_old', 'owner_old'), false);
    assert.equal(registry.replaceExact('file_1', 'attempt_1', 'owner_1'), true);
    assert.equal(registry.getIdentity('file_1'), 'owner_1');
  });
});
