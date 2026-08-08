import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { TransferGenerationRegistry } from './transferGeneration.ts';

describe('transfer generation ownership', () => {
  it('aborts and settles an old generation before replacement', async () => {
    const registry = new TransferGenerationRegistry();
    const old = await registry.begin('file-a', 'g1');
    let settled = false;
    registry.attach('file-a', 'g1', Promise.resolve().then(() => { settled = true; }));

    const replacement = await registry.begin('file-a', 'g2');

    assert.equal(old.signal.aborted, true);
    assert.equal(settled, true);
    assert.equal(replacement.signal.aborted, false);
  });

  it('prevents stale completion from deleting a replacement', async () => {
    const registry = new TransferGenerationRegistry();
    await registry.begin('file-a', 'g1');
    await registry.begin('file-a', 'g2');

    assert.equal(await registry.finish('file-a', 'g1'), false);
    assert.equal(registry.isCurrent('file-a', 'g2'), true);
  });

  it('serializes concurrent replacements so an intermediate generation must settle', async () => {
    const registry = new TransferGenerationRegistry();
    let settleFirst!: () => void;
    let settleSecond!: () => void;
    const first = await registry.begin('file-a', 'g1');
    registry.attach('file-a', 'g1', new Promise<void>(resolve => { settleFirst = resolve; }));

    const secondStarting = registry.begin(
      'file-a',
      'g2',
      new Promise<void>(resolve => { settleSecond = resolve; }),
    );
    let thirdReady = false;
    const thirdStarting = registry.begin('file-a', 'g3').then(controller => {
      thirdReady = true;
      return controller;
    });
    settleFirst();
    const second = await secondStarting;
    await Promise.resolve();

    assert.equal(first.signal.aborted, true);
    assert.equal(second.signal.aborted, true);
    assert.equal(thirdReady, false);

    settleSecond();
    const third = await thirdStarting;
    assert.equal(third.signal.aborted, false);
    assert.equal(registry.isCurrent('file-a', 'g3'), true);
  });

  it('prevents a waiting begin from crossing cleanup and admits only the replay lifecycle', async () => {
    const registry = new TransferGenerationRegistry();
    let settleFirst!: () => void;
    const first = await registry.begin(
      'file-a',
      'g1',
      new Promise<void>(resolve => { settleFirst = resolve; }),
    );
    const waiting = registry.begin('file-a', 'g2', Promise.resolve());
    await Promise.resolve();

    const aborting = registry.abortAll(new Error('lifecycle ended'), true);
    assert.equal(first.signal.aborted, true);
    settleFirst();

    await assert.rejects(() => waiting, /lifecycle/);
    await aborting;
    assert.equal(registry.get('file-a'), undefined);

    registry.reopen();
    const replay = await registry.begin('file-a', 'g3');
    assert.equal(replay.signal.aborted, false);
    assert.equal(registry.isCurrent('file-a', 'g3'), true);
  });

  it('awaits exact generation settlement before abort resolves', async () => {
    const registry = new TransferGenerationRegistry();
    let settle!: () => void;
    const controller = await registry.begin(
      'file-a',
      'g1',
      new Promise<void>(resolve => { settle = resolve; }),
    );
    let resolved = false;
    const aborting = registry.abort('file-a', 'g1').then(value => {
      resolved = true;
      return value;
    });

    await Promise.resolve();
    assert.equal(controller.signal.aborted, true);
    assert.equal(resolved, false);
    settle();
    assert.equal(await aborting, true);
    assert.equal(registry.get('file-a'), undefined);
  });
});
