import {
  applyFlowAck,
  validateCompletionAck,
  type FileSendTransferState,
} from './fileTransferState.ts';

export type SendPhase = 'sending' | 'waiting-progress' | 'awaiting-result' | 'delivered' | 'unknown' | 'failed';

/**
 * One ordered file generation. Only one operation can block at a time:
 * admission to the next flow window, or the receiver's single delivery result.
 * A missing result never authorizes sending file data again.
 */
export class FileSendSession {
  state: FileSendTransferState;
  private currentPhase: SendPhase = 'sending';
  get phase() { return this.currentPhase; }
  private wake?: () => void;
  private readonly controller: AbortController;

  constructor(state: FileSendTransferState, controller: AbortController) {
    this.state = state;
    this.controller = controller;
  }

  fail(reason: Error) {
    if (this.phase === 'delivered' || this.phase === 'unknown' || this.controller.signal.aborted) return;
    this.currentPhase = 'failed';
    this.controller.abort(reason);
  }

  progress(payload: unknown) {
    if (this.phase === 'delivered' || this.phase === 'unknown' || this.phase === 'failed') return;
    const previous = this.state.acknowledgedChunks;
    this.state = applyFlowAck(this.state, payload);
    if (this.phase === 'waiting-progress' && this.state.acknowledgedChunks > previous) {
      this.currentPhase = 'sending';
      this.wake?.();
    }
  }

  result(payload: unknown) {
    if (this.phase !== 'awaiting-result') return;
    this.state = validateCompletionAck(this.state, payload);
    this.currentPhase = 'delivered';
    this.wake?.();
  }

  waitForProgress(timeoutMs: number) {
    this.currentPhase = 'waiting-progress';
    return this.wait(timeoutMs);
  }

  submitted(remainingBytes: () => number, timeoutMs: number) {
    this.currentPhase = 'awaiting-result';
    return this.wait(timeoutMs, () => remainingBytes() + this.state.sentBytes - this.state.acknowledgedBytes);
  }

  private wait(timeoutMs: number, remainingBytes?: () => number): Promise<void> {
    const signal = this.controller.signal;
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      let pending = remainingBytes?.() ?? 0;
      const cleanup = () => {
        clearTimeout(timer);
        this.wake = undefined;
        signal.removeEventListener('abort', abort);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const expired = () => {
        // This snapshot excludes data queued later by other files. The result
        // can arrive at any moment, including while the channel is still busy.
        const next = remainingBytes?.() ?? 0;
        if (next < pending) {
          pending = next;
          timer = setTimeout(expired, timeoutMs);
          return;
        }
        cleanup();
        if (this.phase === 'awaiting-result') {
          this.currentPhase = 'unknown';
          reject(new Error('文件已提交发送，接收结果未知，请向接收方核实'));
        } else {
          reject(new Error('接收进度长时间未更新，请检查连接后继续传输'));
        }
      };
      let timer = setTimeout(expired, timeoutMs);
      this.wake = () => { cleanup(); resolve(); };
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}
