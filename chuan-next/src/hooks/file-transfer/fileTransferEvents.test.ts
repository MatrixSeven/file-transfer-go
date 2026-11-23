import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CallbackChannel } from './fileTransferEvents.ts';

describe('file transfer callback channel', () => {
  it('multicasts in registration order and unsubscribes idempotently', () => {
    const channel = new CallbackChannel<[number]>();
    const received: number[] = [];
    const unsubscribeFirst = channel.subscribe(value => received.push(value));
    channel.subscribe(value => received.push(value * 10));

    channel.emit(2);
    unsubscribeFirst();
    unsubscribeFirst();
    channel.emit(3);

    assert.deepEqual(received, [2, 20, 30]);
  });

  it('waits for every asynchronous listener', async () => {
    const channel = new CallbackChannel<[string], void | Promise<void>>();
    const received: string[] = [];
    channel.subscribe(async value => {
      await Promise.resolve();
      received.push(`${value}-async`);
    });
    channel.subscribe(value => {
      received.push(`${value}-sync`);
    });

    await channel.emitAsync('file');
    assert.deepEqual(received.sort(), ['file-async', 'file-sync']);
  });

  it('clears all listeners owned by a session', () => {
    const channel = new CallbackChannel<[]>();
    let calls = 0;
    channel.subscribe(() => { calls += 1; });
    channel.clear();
    channel.emit();
    assert.equal(calls, 0);
  });
});
