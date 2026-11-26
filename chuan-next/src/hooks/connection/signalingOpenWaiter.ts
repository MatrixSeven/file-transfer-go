export class SignalingAttemptCancelledError extends Error {
  constructor() {
    super('连接尝试已取消');
    this.name = 'SignalingAttemptCancelledError';
  }
}

/**
 * Owns the promise returned by connect(). Socket event handlers settle the
 * attempt through this object, so callers never mistake "handlers installed"
 * for "signaling connected".
 */
export class SignalingOpenWaiter {
  readonly promise: Promise<void>;

  private settled = false;
  private readonly timer: ReturnType<typeof setTimeout>;
  private resolvePromise!: () => void;
  private rejectPromise!: (error: Error) => void;

  constructor(timeoutMs: number) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolvePromise = resolve;
      this.rejectPromise = reject;
    });
    this.timer = setTimeout(() => {
      this.fail(new Error('连接信令服务器超时，请检查网络后重试'));
    }, timeoutMs);
  }

  open(): void {
    if (!this.finish()) return;
    this.resolvePromise();
  }

  fail(error: Error): void {
    if (!this.finish()) return;
    this.rejectPromise(error);
  }

  cancel(): void {
    this.fail(new SignalingAttemptCancelledError());
  }

  private finish(): boolean {
    if (this.settled) return false;
    this.settled = true;
    clearTimeout(this.timer);
    return true;
  }
}
