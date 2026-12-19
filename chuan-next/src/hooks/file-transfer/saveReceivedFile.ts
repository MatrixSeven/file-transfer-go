import { validateReceiveCompletion, type FileReceiveTransferState } from '../../lib/transfer/fileTransferState.ts';
import type { ReceivingFile } from './fileTransferRuntime';
import type { FileTransferEvents } from './fileTransferEvents';
import { checkpointFromReceiveState } from './fileTransferBusinessTypes';

// A successful close commits the prefix even if the connection changes or
// reopening fails. Persist it under the original generation before continuing.
export async function closeAndSaveCheckpoint(
  receive: ReceivingFile,
  state: FileReceiveTransferState,
  progress: FileTransferEvents['progressUpdate'],
) {
  const writer = receive.streamWriter;
  if (!writer) throw new Error('接收文件缺少有效写入器');
  const persist = progress.snapshot();
  await writer.close();
  receive.streamWriter = undefined;
  const checkpoint = checkpointFromReceiveState(state, state.phase === 'verified');
  await persist(state.metadata.id, checkpoint, false, state.generation);
  receive.durableCheckpoint = checkpoint;
}

/**
 * The receiver owns completion. Verify the sender's final digest, finish the
 * local file, then persist a recovery marker for this exact writer generation.
 * No transport operation belongs here.
 */
export async function saveReceivedFile(
  receive: ReceivingFile,
  digest: unknown,
  assertCurrent: () => void,
  progress: FileTransferEvents['progressUpdate'],
) {
  assertCurrent();
  const verified = validateReceiveCompletion(receive.protocolState, digest);
  receive.protocolState = verified;
  const { id, name, size, type } = verified.metadata;
  let file: File;
  if (verified.streaming && !receive.streamWriter && !receive.completionOnly) {
    throw new Error('接收文件缺少有效写入器');
  }
  if (receive.streamWriter) {
    await receive.streamWriter.truncate(size);
    assertCurrent();
    await closeAndSaveCheckpoint(receive, verified, progress);
    assertCurrent();
  }
  if (verified.streaming) {
    // Also covers a pre-existing fully saved checkpoint with no open writer.
    file = new File([], name, { type });
  } else {
    file = new File(receive.chunks, name, { type });
    if (file.size !== size) throw new Error(`内存文件字节数不匹配: ${file.size}/${size}`);
  }
  receive.protocolState = { ...verified, phase: 'saved' };
  return { id, file, streamed: verified.streaming };
}
