import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  reconcileFileSelectionMap,
  reconcileFileSelections,
  updateFileProgressById,
} from './fileSelection.ts';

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

  it('updates progress only for the requested ID when names are identical', () => {
    const files = [
      { id: 'first', name: 'same.bin', status: 'ready' as const, progress: 0 },
      { id: 'second', name: 'same.bin', status: 'ready' as const, progress: 0 },
    ];

    const updated = updateFileProgressById(files, 'second', 37, 1_024, 9);

    assert.deepEqual(updated, [
      files[0],
      {
        id: 'second',
        name: 'same.bin',
        status: 'downloading',
        progress: 37,
        speed: 1_024,
        eta: 9,
      },
    ]);
    assert.equal(updated[0], files[0]);
  });

  it('stores ordinary files in an ID-keyed Map and preserves object identity', () => {
    const first = fakeFile('same.bin', 42);
    const second = fakeFile('same.bin', 42);
    const ids = ['file_one', 'file_two'];
    let nextId = 0;

    const selections = reconcileFileSelectionMap(new Map(), [first, second], () => ids[nextId++]);

    assert.equal(selections.get('file_one'), first);
    assert.equal(selections.get('file_two'), second);
    assert.deepEqual([...selections.keys()], ['file_one', 'file_two']);
  });

  it('retries a generated ID collision instead of aliasing two ordinary files', () => {
    const first = fakeFile('first.bin', 1);
    const second = fakeFile('second.bin', 1);
    const generated = ['file_one', 'file_two'];
    let index = 0;

    const selections = reconcileFileSelectionMap(
      new Map([['file_one', first]]),
      [first, second],
      () => generated[index++],
    );

    assert.equal(selections.get('file_one'), first);
    assert.equal(selections.get('file_two'), second);
  });
});
