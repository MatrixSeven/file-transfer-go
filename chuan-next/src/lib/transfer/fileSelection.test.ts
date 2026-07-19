import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { reconcileFileSelections } from './fileSelection.ts';

function fakeFile(name: string, size: number): File {
  return { name, size, type: 'application/octet-stream' } as File;
}

describe('file selection identity', () => {
  it('keeps same-name, same-size files bound to their own generated IDs', () => {
    const first = fakeFile('same.bin', 42);
    const second = fakeFile('same.bin', 42);
    let nextId = 0;

    const selections = reconcileFileSelections([], [first, second], () => `file-${++nextId}`);

    assert.equal(selections.length, 2);
    assert.notEqual(selections[0].id, selections[1].id);
    assert.equal(selections[0].file, first);
    assert.equal(selections[1].file, second);
    assert.equal(new Map(selections.map(item => [item.id, item.file])).get(selections[1].id), second);
  });

  it('preserves IDs by File object identity when a file is removed', () => {
    const first = fakeFile('same.bin', 42);
    const second = fakeFile('same.bin', 42);
    let nextId = 0;
    const initial = reconcileFileSelections([], [first, second], () => `file-${++nextId}`);

    const remaining = reconcileFileSelections(initial, [second], () => `file-${++nextId}`);

    assert.deepEqual(remaining.map(item => item.id), [initial[1].id]);
    assert.equal(remaining[0].file, second);
  });
});
