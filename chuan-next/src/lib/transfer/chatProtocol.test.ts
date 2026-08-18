import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  CHAT_ACK_TIMEOUT_MS,
  CHAT_IMAGE_ASSEMBLY_TIMEOUT_MS,
  CHAT_IMAGE_CHUNK_ENCODED_BYTES,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_TEXT_BYTES,
  BlobUrlRegistry,
  ChatLifecycleController,
  ChatAckWaiterRegistry,
  InboundChatRegistry,
  deliverChatImage,
  deliverChatText,
  generateChatMessageId,
  chatMessageKey,
  mapChatMessagesByIdentity,
  readChatImageForDelivery,
  receiveImageChunk,
  receiveText,
  removeChatMessagesByIdentity,
  validateChatImageStartPayload,
  validateChatTextPayload,
  type ChatClock,
  type ChatImageChunkPayload,
  type ChatImageStartPayload,
  type ChatTextPayload,
} from './chatProtocol.ts';

class ManualClock implements ChatClock {
  private nextId = 1;
  readonly timers = new Map<number, () => void>();

  setTimeout(callback: () => void): ReturnType<typeof setTimeout> {
    const id = this.nextId++;
    this.timers.set(id, callback);
    return id as unknown as ReturnType<typeof setTimeout>;
  }

  clearTimeout(timer: ReturnType<typeof setTimeout>): void {
    this.timers.delete(timer as unknown as number);
  }

  fireAll(): void {
    for (const [id, callback] of [...this.timers]) {
      this.timers.delete(id);
      callback();
    }
  }
}

function textPayload(overrides: Partial<ChatTextPayload> = {}): ChatTextPayload {
  return {
    id: 'msg_0123456789abcdef',
    content: 'hello',
    timestamp: 123,
    ...overrides,
  };
}

function imageStart(overrides: Partial<ChatImageStartPayload> = {}): ChatImageStartPayload {
  return {
    id: 'img_0123456789abcdef',
    fileName: 'photo.png',
    fileSize: 3,
    mimeType: 'image/png',
    encodedBytes: 4,
    totalChunks: 1,
    timestamp: 123,
    ...overrides,
  };
}

function imageChunk(overrides: Partial<ChatImageChunkPayload> = {}): ChatImageChunkPayload {
  return {
    id: 'img_0123456789abcdef',
    chunkIndex: 0,
    totalChunks: 1,
    encodedBytes: 4,
    data: 'YWJj',
    ...overrides,
  };
}

describe('chat payload bounds', () => {
  it('accepts exactly 100 KiB of UTF-8 text and rejects one byte more', () => {
    assert.equal(validateChatTextPayload(textPayload({ content: 'a'.repeat(MAX_CHAT_TEXT_BYTES) })).content.length, MAX_CHAT_TEXT_BYTES);
    assert.throws(
      () => validateChatTextPayload(textPayload({ content: `${'a'.repeat(MAX_CHAT_TEXT_BYTES - 2)}中` })),
      /100 KiB/,
    );
  });

  it('rejects image metadata over 5 MiB before creating an assembly', () => {
    const oversized = MAX_CHAT_IMAGE_BYTES + 1;
    assert.throws(
      () => validateChatImageStartPayload(imageStart({
        fileSize: oversized,
        encodedBytes: 4 * Math.ceil(oversized / 3),
        totalChunks: Math.ceil((4 * Math.ceil(oversized / 3)) / CHAT_IMAGE_CHUNK_ENCODED_BYTES),
      })),
      /5 MiB/,
    );
  });

  it('rejects inconsistent encoded size and chunk count metadata', () => {
    assert.throws(() => validateChatImageStartPayload(imageStart({ encodedBytes: 8 })), /encoded byte count/);
    assert.throws(() => validateChatImageStartPayload(imageStart({ totalChunks: 2 })), /chunk count/);
  });

  it('keeps a maximum image chunk control message below 128 KiB', () => {
    const serialized = JSON.stringify({
      type: 'chat-image-chunk',
      channel: 'chat',
      payload: imageChunk({
        data: 'A'.repeat(CHAT_IMAGE_CHUNK_ENCODED_BYTES),
        encodedBytes: CHAT_IMAGE_CHUNK_ENCODED_BYTES,
        totalChunks: 2,
      }),
    });
    assert.ok(Buffer.byteLength(serialized, 'utf8') < 128 * 1024);
  });

  it('rejects an image filename segment over 255 UTF-8 bytes', () => {
    assert.throws(
      () => validateChatImageStartPayload(imageStart({ fileName: `${'a'.repeat(253)}中` })),
      /file name/,
    );
  });
});

describe('bounded inbound chat state', () => {
  it('validates text before committing it and sends a positive ACK only after commit', () => {
    const registry = new InboundChatRegistry();
    const order: string[] = [];

    assert.equal(receiveText(textPayload(), registry, {
      commit: () => order.push('commit'),
      acknowledge: ack => order.push(`ack:${ack.success}`),
    }), true);
    assert.deepEqual(order, ['commit', 'ack:true']);

    const invalidOrder: string[] = [];
    assert.equal(receiveText(textPayload({ id: '../unsafe', content: 'bad' }), registry, {
      commit: () => invalidOrder.push('commit'),
      acknowledge: ack => invalidOrder.push(`ack:${ack.success}`),
    }), false);
    assert.deepEqual(invalidOrder, []);
  });

  it('sends a negative ACK when a validated text cannot be committed', () => {
    const acknowledgements: Array<{ success: boolean; error?: string }> = [];
    assert.equal(receiveText(textPayload(), new InboundChatRegistry(), {
      commit: () => { throw new Error('中'.repeat(400)); },
      acknowledge: ack => acknowledgements.push({ success: ack.success, error: ack.error }),
    }), false);
    assert.equal(acknowledgements[0].success, false);
    assert.ok(Buffer.byteLength(acknowledgements[0].error!, 'utf8') <= 1_024);
  });

  it('deduplicates inbound IDs across text and image messages', () => {
    const registry = new InboundChatRegistry();
    assert.equal(receiveText(textPayload(), registry, { commit: () => undefined, acknowledge: () => undefined }), true);
    assert.equal(receiveText(textPayload(), registry, { commit: () => assert.fail('duplicate committed'), acknowledge: ack => assert.equal(ack.success, false) }), false);
    assert.throws(() => registry.startImage(imageStart({ id: textPayload().id }), 1), /duplicate/);
  });

  it('rejects replay of the first ID after more than 4096 live messages', () => {
    const registry = new InboundChatRegistry();
    for (let index = 0; index < 4_097; index += 1) {
      registry.acceptText(textPayload({ id: `msg_${index}` }));
    }
    assert.throws(() => registry.acceptText(textPayload({ id: 'msg_0' })), /duplicate/);
  });

  it('rejects invalid ranges, count mismatches, malformed base64, and duplicate chunks', () => {
    const registry = new InboundChatRegistry();
    registry.startImage(imageStart({ fileSize: 6, encodedBytes: 8, totalChunks: 1 }), 1);

    assert.throws(() => registry.addImageChunk(imageChunk({ chunkIndex: 1, data: 'ZGVm', encodedBytes: 4 }), 1), /range/);
    assert.throws(() => registry.addImageChunk(imageChunk({ totalChunks: 2 }), 1), /chunk count/);
    assert.throws(() => registry.addImageChunk(imageChunk({ data: '%%%%%%%%', encodedBytes: 8 }), 1), /base64/);

    const duplicateRegistry = new InboundChatRegistry();
    const encodedBytes = CHAT_IMAGE_CHUNK_ENCODED_BYTES + 4;
    duplicateRegistry.startImage(imageStart({
      fileSize: (encodedBytes / 4) * 3,
      encodedBytes,
      totalChunks: 2,
    }), 1);
    duplicateRegistry.addImageChunk(imageChunk({
      data: 'A'.repeat(CHAT_IMAGE_CHUNK_ENCODED_BYTES),
      encodedBytes: CHAT_IMAGE_CHUNK_ENCODED_BYTES,
      totalChunks: 2,
    }), 1);
    assert.throws(() => duplicateRegistry.addImageChunk(imageChunk({
      data: 'A'.repeat(CHAT_IMAGE_CHUNK_ENCODED_BYTES),
      encodedBytes: CHAT_IMAGE_CHUNK_ENCODED_BYTES,
      totalChunks: 2,
    }), 1), /duplicate chunk/);
    registry.clear();
    duplicateRegistry.clear();
  });

  it('admits at most four concurrent inbound image assemblies', () => {
    const registry = new InboundChatRegistry();
    for (let index = 0; index < 4; index += 1) {
      registry.startImage(imageStart({ id: `img_${index}` }), 1);
    }
    assert.equal(registry.assemblyCount, 4);
    assert.throws(() => registry.startImage(imageStart({ id: 'img_fifth' }), 1), /four concurrent/);
    assert.equal(registry.assemblyCount, 4);
    registry.clear();
  });

  it('expires incomplete images after 30 seconds and clears their timers', () => {
    const clock = new ManualClock();
    const expired: string[] = [];
    const registry = new InboundChatRegistry({ clock, onImageTimeout: id => expired.push(id) });
    registry.startImage(imageStart(), 1);

    assert.equal(CHAT_IMAGE_ASSEMBLY_TIMEOUT_MS, 30_000);
    assert.equal(clock.timers.size, 1);
    clock.fireAll();
    assert.equal(registry.assemblyCount, 0);
    assert.deepEqual(expired, [imageStart().id]);

    registry.startImage(imageStart({ id: 'img_second' }), 1);
    registry.clear();
    assert.equal(clock.timers.size, 0);
    assert.equal(registry.assemblyCount, 0);
  });

  it('assembles and commits only a complete image, then ACKs after the commit', () => {
    const registry = new InboundChatRegistry();
    registry.startImage(imageStart({ fileSize: 6, encodedBytes: 8 }), 7);
    const order: string[] = [];

    assert.equal(receiveImageChunk(imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 }), 7, registry, {
      commit: (start, bytes) => {
        assert.equal(start.fileName, 'photo.png');
        assert.equal(new TextDecoder().decode(bytes), 'abcdef');
        order.push('commit');
      },
      acknowledge: ack => order.push(`ack:${ack.success}`),
      reject: () => order.push('reject'),
    }), true);
    assert.deepEqual(order, ['commit', 'ack:true']);
    assert.equal(registry.assemblyCount, 0);
  });

  it('sends a negative image ACK when Blob commit fails', () => {
    const registry = new InboundChatRegistry();
    registry.startImage(imageStart(), 7);
    const acknowledgements: boolean[] = [];
    const rejected: string[] = [];

    assert.equal(receiveImageChunk(imageChunk(), 7, registry, {
      commit: () => { throw new Error('Blob commit failed'); },
      acknowledge: ack => acknowledgements.push(ack.success),
      reject: id => rejected.push(id),
    }), false);
    assert.deepEqual(acknowledgements, [false]);
    assert.deepEqual(rejected, [imageStart().id]);
  });

  it('rejects image chunks from a replacement transport epoch', () => {
    const registry = new InboundChatRegistry();
    registry.startImage(imageStart(), 4);
    assert.throws(() => registry.addImageChunk(imageChunk(), 5), /transport epoch/);
    assert.equal(registry.assemblyCount, 0);
  });

  it('does not let an unknown chunk remove a committed message with the same ID', () => {
    const registry = new InboundChatRegistry();
    const removed: string[] = [];
    const acknowledgements: boolean[] = [];

    assert.equal(receiveImageChunk(imageChunk(), 1, registry, {
      commit: () => assert.fail('unknown image committed'),
      reject: id => removed.push(id),
      acknowledge: ack => acknowledgements.push(ack.success),
    }), false);
    assert.deepEqual(removed, []);
    assert.deepEqual(acknowledgements, [false]);
  });
});

describe('ACK-driven outbound delivery', () => {
  it('keeps text sending until the matching ACK marks it sent', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    const epoch = 9;
    const delivery = deliverChatText({
      payload: textPayload(),
      transportEpoch: epoch,
      getTransportEpoch: () => epoch,
      waiters,
      sendMessage: (_message, expectedEpoch) => expectedEpoch === epoch,
      onStatus: status => statuses.push(status),
    });

    assert.deepEqual(statuses, ['sending']);
    assert.equal(waiters.acknowledge('text', { id: textPayload().id, success: true }, epoch), true);
    assert.equal(await delivery, true);
    assert.deepEqual(statuses, ['sending', 'sent']);
  });

  it('ignores a positive text ACK injected before the successful send is armed', async () => {
    const waiters = new ChatAckWaiterRegistry();
    const statuses: string[] = [];
    let earlyAccepted: boolean | undefined;
    const delivery = deliverChatText({
      payload: textPayload(),
      transportEpoch: 9,
      getTransportEpoch: () => 9,
      waiters,
      sendMessage: () => {
        earlyAccepted = waiters.acknowledge('text', { id: textPayload().id, success: true }, 9);
        return true;
      },
      onStatus: status => statuses.push(status),
    });

    assert.equal(earlyAccepted, false);
    assert.deepEqual(statuses, ['sending']);
    assert.equal(waiters.acknowledge('text', { id: textPayload().id, success: true }, 9), true);
    assert.equal(await delivery, true);
    assert.deepEqual(statuses, ['sending', 'sent']);
  });

  it('ignores an ACK with the wrong kind or ID until the exact waiter expires', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    const delivery = deliverChatText({
      payload: textPayload(),
      transportEpoch: 9,
      getTransportEpoch: () => 9,
      waiters,
      sendMessage: () => true,
      onStatus: status => statuses.push(status),
    });

    assert.equal(waiters.acknowledge('image', { id: textPayload().id, success: true }, 9), false);
    assert.equal(waiters.acknowledge('text', { id: 'msg_different', success: true }, 9), false);
    assert.equal(waiters.size, 1);
    clock.fireAll();
    assert.equal(await delivery, false);
    assert.deepEqual(statuses, ['sending', 'failed']);
  });

  it('fails text on send=false, negative ACK, stale ACK epoch, and ACK timeout', async () => {
    const cases = ['send-false', 'negative', 'stale', 'timeout'] as const;
    for (const mode of cases) {
      const clock = new ManualClock();
      const waiters = new ChatAckWaiterRegistry({ clock });
      const statuses: string[] = [];
      let epoch = 3;
      const delivery = deliverChatText({
        payload: textPayload({ id: `msg_${mode.replace('-', '_')}` }),
        transportEpoch: epoch,
        getTransportEpoch: () => epoch,
        waiters,
        sendMessage: () => mode !== 'send-false',
        onStatus: status => statuses.push(status),
      });
      const id = `msg_${mode.replace('-', '_')}`;
      if (mode === 'negative') waiters.acknowledge('text', { id, success: false, error: 'rejected' }, epoch);
      if (mode === 'stale') {
        epoch += 1;
        waiters.acknowledge('text', { id, success: true }, epoch);
      }
      if (mode === 'timeout') clock.fireAll();

      assert.equal(await delivery, false, mode);
      assert.deepEqual(statuses, ['sending', 'failed'], mode);
      assert.equal(waiters.size, 0, mode);
    }
    assert.equal(CHAT_ACK_TIMEOUT_MS, 30_000);
  });

  it('pins every image drain and send to one epoch and fails when it changes', async () => {
    const waiters = new ChatAckWaiterRegistry();
    const statuses: string[] = [];
    const sentEpochs: number[] = [];
    const drainedEpochs: number[] = [];
    let epoch = 12;

    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: epoch,
      getTransportEpoch: () => epoch,
      waiters,
      waitForBufferDrain: async (_threshold, expectedEpoch) => {
        drainedEpochs.push(expectedEpoch);
        epoch += 1;
      },
      sendMessage: (_message, expectedEpoch) => {
        sentEpochs.push(expectedEpoch);
        return true;
      },
      onStatus: status => statuses.push(status),
    });

    assert.equal(await delivery, false);
    assert.deepEqual(sentEpochs, [12]);
    assert.deepEqual(drainedEpochs, [12]);
    assert.deepEqual(statuses, ['sending', 'failed']);
  });

  it('cancels an in-flight drain immediately on a negative image ACK and sends no later chunks', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    const encodedBytes = CHAT_IMAGE_CHUNK_ENCODED_BYTES + 4;
    let resolveDrain!: () => void;
    const drain = new Promise<void>(resolve => { resolveDrain = resolve; });
    let sends = 0;
    const id = imageStart().id;
    const delivery = deliverChatImage({
      start: imageStart({
        fileSize: (encodedBytes / 4) * 3,
        encodedBytes,
        totalChunks: 2,
      }),
      chunks: [
        imageChunk({
          data: 'A'.repeat(CHAT_IMAGE_CHUNK_ENCODED_BYTES),
          encodedBytes: CHAT_IMAGE_CHUNK_ENCODED_BYTES,
          totalChunks: 2,
        }),
        imageChunk({ chunkIndex: 1, data: 'AAAA', totalChunks: 2 }),
      ],
      transportEpoch: 6,
      getTransportEpoch: () => 6,
      waiters,
      waitForBufferDrain: async () => drain,
      sendMessage: () => { sends += 1; return true; },
      onStatus: status => statuses.push(status),
    });

    assert.equal(sends, 1);
    assert.equal(clock.timers.size, 0);
    assert.equal(waiters.acknowledge('image', { id, success: false, error: 'rejected' }, 6), false);
    resolveDrain();
    assert.equal(await delivery, false);
    assert.equal(sends, 1);
    assert.deepEqual(statuses, ['sending', 'failed']);
  });

  it('cancels an in-flight image drain on clear without waiting for the drain', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    let resolveDrain!: () => void;
    const drain = new Promise<void>(resolve => { resolveDrain = resolve; });
    let sends = 0;
    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: 6,
      getTransportEpoch: () => 6,
      waiters,
      waitForBufferDrain: async () => drain,
      sendMessage: () => { sends += 1; return true; },
      onStatus: status => statuses.push(status),
    });

    assert.equal(sends, 1);
    assert.equal(clock.timers.size, 0);
    waiters.clear();
    assert.equal(await delivery, false);
    assert.equal(sends, 1);
    assert.deepEqual(statuses, ['sending', 'failed']);
    resolveDrain();
  });

  it('starts the image ACK timeout only after the final chunk send succeeds', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    let resolveDrain!: () => void;
    const drain = new Promise<void>(resolve => { resolveDrain = resolve; });
    let sends = 0;
    const statuses: string[] = [];
    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: 6,
      getTransportEpoch: () => 6,
      waiters,
      waitForBufferDrain: async () => drain,
      sendMessage: () => { sends += 1; return true; },
      onStatus: status => statuses.push(status),
    });

    assert.equal(sends, 1);
    assert.equal(clock.timers.size, 0);
    resolveDrain();
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sends, 2);
    assert.equal(clock.timers.size, 1);
    clock.fireAll();
    assert.equal(await delivery, false);
    assert.deepEqual(statuses, ['sending', 'failed']);
  });

  it('ignores a positive image ACK injected inside the final chunk send', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const id = imageStart().id;
    let sends = 0;
    let earlyAccepted: boolean | undefined;
    const statuses: string[] = [];
    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: 6,
      getTransportEpoch: () => 6,
      waiters,
      waitForBufferDrain: async () => undefined,
      sendMessage: message => {
        sends += 1;
        if (message.type === 'chat-image-chunk') {
          earlyAccepted = waiters.acknowledge('image', { id, success: true }, 6);
        }
        return true;
      },
      onStatus: status => statuses.push(status),
    });

    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(sends, 2);
    assert.equal(earlyAccepted, false);
    assert.deepEqual(statuses, ['sending']);
    assert.equal(waiters.acknowledge('image', { id, success: true }, 6), true);
    assert.equal(await delivery, true);
    assert.deepEqual(statuses, ['sending', 'sent']);
  });

  it('checks every image send result and clears all pending ACK timers', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    let sends = 0;
    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: 2,
      getTransportEpoch: () => 2,
      waiters,
      waitForBufferDrain: async () => undefined,
      sendMessage: () => ++sends < 2,
      onStatus: status => statuses.push(status),
    });

    assert.equal(await delivery, false);
    assert.deepEqual(statuses, ['sending', 'failed']);
    assert.equal(waiters.size, 0);
    assert.equal(clock.timers.size, 0);

    const pending = waiters.begin('text', 'msg_pending', 2);
    waiters.clear();
    assert.equal(await pending, false);
    assert.equal(clock.timers.size, 0);
  });

  it('rejects a non-contiguous outbound image before sending its start frame', async () => {
    const clock = new ManualClock();
    const waiters = new ChatAckWaiterRegistry({ clock });
    const statuses: string[] = [];
    let sends = 0;

    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [],
      transportEpoch: 2,
      getTransportEpoch: () => 2,
      waiters,
      waitForBufferDrain: async () => undefined,
      sendMessage: () => { sends += 1; return true; },
      onStatus: status => statuses.push(status),
    });
    clock.fireAll();
    assert.equal(await delivery, false);
    assert.equal(sends, 0);
    assert.deepEqual(statuses, ['sending', 'failed']);
    assert.equal(waiters.size, 0);
  });
});

describe('secure chat identities', () => {
  it('generates unique safe message IDs from cryptographic bytes', () => {
    const ids = new Set(Array.from({ length: 64 }, () => generateChatMessageId('msg')));
    assert.equal(ids.size, 64);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]{1,128}$/);
  });
});

describe('chat resource cleanup', () => {
  it('revokes every owned blob URL exactly once on clear', () => {
    const revoked: string[] = [];
    const urls = new BlobUrlRegistry(url => revoked.push(url));
    urls.add('blob:first');
    urls.add('blob:second');
    urls.add('blob:first');

    urls.revokeAll();
    urls.revokeAll();

    assert.deepEqual(revoked, ['blob:first', 'blob:second']);
    assert.equal(urls.size, 0);
  });

  it('scopes status, completion, and removal to sender/type/id', () => {
    const messages = [
      { id: 'shared', sender: 'me' as const, type: 'image' as const, content: 'blob:local', status: 'sending' },
      { id: 'shared', sender: 'peer' as const, type: 'image' as const, content: '', status: 'sending' },
      { id: 'shared', sender: 'peer' as const, type: 'text' as const, content: 'keep', status: 'sent' },
    ];

    const completed = mapChatMessagesByIdentity(
      messages,
      { id: 'shared', sender: 'peer', type: 'image' },
      message => ({ ...message, content: 'blob:remote', status: 'sent' }),
    );
    assert.deepEqual(completed.map(message => [message.content, message.status]), [
      ['blob:local', 'sending'],
      ['blob:remote', 'sent'],
      ['keep', 'sent'],
    ]);
    assert.deepEqual(removeChatMessagesByIdentity(
      completed,
      { id: 'shared', sender: 'peer', type: 'image' },
    ), [completed[0], completed[2]]);
    assert.equal(new Set(messages.map(chatMessageKey)).size, 3);
  });

  it('invalidates file reads on clear and protects a replay owner from stale cleanup', async () => {
    const lifecycle = new ChatLifecycleController();
    const releaseFirst = lifecycle.acquire();
    const firstGeneration = lifecycle.capture();
    let resolveRead!: (buffer: ArrayBuffer) => void;
    const read = new Promise<ArrayBuffer>(resolve => { resolveRead = resolve; });
    const prepared = readChatImageForDelivery({
      read: async () => read,
      generation: firstGeneration,
      isGenerationCurrent: generation => lifecycle.isCurrent(generation),
      transportEpoch: 4,
      getTransportEpoch: () => 4,
    });

    lifecycle.clear();
    resolveRead(new Uint8Array([1, 2, 3]).buffer);
    assert.equal(await prepared, undefined);

    const releaseReplacement = lifecycle.acquire();
    const replacementGeneration = lifecycle.capture();
    assert.equal(releaseFirst(), false);
    assert.equal(lifecycle.isCurrent(replacementGeneration), true);
    assert.equal(releaseReplacement(), true);
    assert.equal(lifecycle.isCurrent(replacementGeneration), false);
  });

  it('removes only the peer image placeholder when its assembly times out', () => {
    const clock = new ManualClock();
    let messages = [
      { id: 'shared', sender: 'me' as const, type: 'image' as const, content: 'blob:local' },
      { id: 'shared', sender: 'peer' as const, type: 'image' as const, content: '' },
      { id: 'shared', sender: 'peer' as const, type: 'text' as const, content: 'keep' },
    ];
    const registry = new InboundChatRegistry({
      clock,
      onImageTimeout: id => {
        messages = removeChatMessagesByIdentity(messages, { id, sender: 'peer', type: 'image' });
      },
    });
    registry.startImage(imageStart({ id: 'shared' }), 1);

    clock.fireAll();

    assert.deepEqual(messages.map(message => [message.sender, message.type, message.content]), [
      ['me', 'image', 'blob:local'],
      ['peer', 'text', 'keep'],
    ]);
  });

  it('does not resurrect cleared UI state when a cancelled drain continuation settles', async () => {
    const lifecycle = new ChatLifecycleController();
    lifecycle.acquire();
    const generation = lifecycle.capture();
    const waiters = new ChatAckWaiterRegistry();
    let resolveDrain!: () => void;
    const drain = new Promise<void>(resolve => { resolveDrain = resolve; });
    let messages = [{
      id: imageStart().id,
      sender: 'me' as const,
      type: 'image' as const,
      status: 'sending',
    }];
    const delivery = deliverChatImage({
      start: imageStart({ fileSize: 6, encodedBytes: 8 }),
      chunks: [imageChunk({ data: 'YWJjZGVm', encodedBytes: 8 })],
      transportEpoch: 4,
      getTransportEpoch: () => 4,
      waiters,
      waitForBufferDrain: async () => drain,
      sendMessage: () => true,
      isActive: () => lifecycle.isCurrent(generation),
      onStatus: status => {
        if (!lifecycle.isCurrent(generation)) return;
        messages = mapChatMessagesByIdentity(messages, {
          id: imageStart().id,
          sender: 'me',
          type: 'image',
        }, message => ({ ...message, status }));
      },
    });

    lifecycle.clear();
    waiters.clear();
    messages = [];
    assert.equal(await delivery, false);
    assert.deepEqual(messages, []);
    resolveDrain();
  });
});
