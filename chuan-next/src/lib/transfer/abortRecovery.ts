// Retry only while the current stream is still usable. The caller hands off
// its writer, or commits the prefix once when automatic recovery stops.
export async function runAbortRecovery(options: {
  retriesAtCheckpoint: number;
  pause(): Promise<void>;
  registerWriter(): Promise<string>;
  sendRequest(ownerGeneration: string): Promise<boolean>;
  unregisterWriter(ownerGeneration: string): Promise<void>;
  onFailure(error: Error): Promise<void>;
}): Promise<'requested' | 'failed' | 'paused'> {
  const paused = options.retriesAtCheckpoint >= 3;
  try {
    if (paused) {
      await options.pause();
    } else {
      const owner = await options.registerWriter();
      try {
        if (await options.sendRequest(owner)) return 'requested';
        throw new Error('无法发送续传请求');
      } catch (error) {
        await options.unregisterWriter(owner);
        throw error;
      }
    }
  } catch (error) {
    await options.onFailure(error instanceof Error ? error : new Error(String(error)));
    return 'failed';
  }
  await options.onFailure(new Error('同一断点已自动重试 3 次，已保留进度，请手动续传'));
  return 'paused';
}
