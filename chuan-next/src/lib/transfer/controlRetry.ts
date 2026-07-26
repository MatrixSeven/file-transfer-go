export interface ControlSendAttempt {
  waitForDrain(): Promise<void>;
  send(): boolean;
}

export async function attemptControlSend(attempt: ControlSendAttempt): Promise<boolean> {
  try {
    await attempt.waitForDrain();
    return attempt.send();
  } catch {
    return false;
  }
}

export interface BoundedControlRetryOptions {
  maxAttempts: number;
  attempt(): Promise<boolean>;
  delay(): Promise<void>;
  onExhausted?(): void;
}

export async function runBoundedControlRetry(options: BoundedControlRetryOptions): Promise<boolean> {
  const maxAttempts = Math.max(0, Math.floor(options.maxAttempts));
  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
    let sent = false;
    try {
      sent = await options.attempt();
    } catch {
      sent = false;
    }
    if (sent) return true;
    if (attemptIndex + 1 < maxAttempts) await options.delay();
  }
  options.onExhausted?.();
  return false;
}
