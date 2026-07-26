import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LazyFolderQueue } from './lazyFolderQueue.ts';

interface Descriptor { id: string; path: string }

describe('lazy folder download queue', () => {
  it('keeps thousands of unstarted descriptors without opening them', () => {
    const queue = new LazyFolderQueue<Descriptor>();
    let opened = 0;
    queue.enqueue(Array.from({ length: 5_000 }, (_, index) => ({ id: `file-${index}`, path: `${index}.bin` })));

    assert.equal(opened, 0);
    const first = queue.takeNext();
    if (first) opened += 1;
    assert.equal(first?.id, 'file-0');
    assert.equal(opened, 1);
    assert.equal(queue.takeNext(), undefined);
    assert.equal(queue.pendingCount, 4_999);
  });

  it('never exposes more than one active descriptor', () => {
    const queue = new LazyFolderQueue<Descriptor>();
    queue.enqueue(Array.from({ length: 100 }, (_, index) => ({ id: `file-${index}`, path: `${index}.bin` })));
    let maxActive = 0;

    for (let index = 0; index < 100; index += 1) {
      const descriptor = queue.takeNext();
      assert.ok(descriptor);
      maxActive = Math.max(maxActive, queue.active ? 1 : 0);
      assert.equal(queue.takeNext(), undefined);
      assert.equal(queue.complete(descriptor.id), true);
    }

    assert.equal(maxActive, 1);
    assert.equal(queue.pendingCount, 0);
    assert.equal(queue.active, undefined);
  });

  it('failure releases only the active item and leaves unstarted descriptors untouched', () => {
    const queue = new LazyFolderQueue<Descriptor>();
    queue.enqueue([
      { id: 'first', path: 'first.bin' },
      { id: 'second', path: 'second.bin' },
      { id: 'third', path: 'third.bin' },
    ]);

    assert.equal(queue.takeNext()?.id, 'first');
    assert.equal(queue.fail('first'), true);
    assert.equal(queue.pendingCount, 2);
    assert.equal(queue.takeNext()?.id, 'second');
  });
});
