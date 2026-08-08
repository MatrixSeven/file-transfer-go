interface GenerationOwner {
  generation: string;
  controller: AbortController;
  settled: Promise<unknown>;
}

/** Scope cancellation and cleanup to a concrete file generation. */
export class TransferGenerationRegistry {
  private readonly owners = new Map<string, GenerationOwner>();
  private transitionTail: Promise<void> = Promise.resolve();
  private lifecycle = 0;
  private closed = false;

  private async withTransition<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.transitionTail;
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.transitionTail = tail;
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
    }
  }

  captureLifecycle(): number {
    return this.lifecycle;
  }

  reopen(): void {
    this.lifecycle += 1;
    this.closed = false;
  }

  private lifecycleIsCurrent(expected: number): boolean {
    return !this.closed && expected === this.lifecycle;
  }

  async begin(
    fileId: string,
    generation: string,
    settled: Promise<unknown> = Promise.resolve(),
    expectedLifecycle: number = this.lifecycle,
  ): Promise<AbortController> {
    const candidate = new AbortController();
    return this.withTransition(async () => {
      if (!this.lifecycleIsCurrent(expectedLifecycle)) {
        candidate.abort(new Error('transfer generation lifecycle is stale'));
        throw new Error('transfer generation lifecycle is stale');
      }
      const previous = this.owners.get(fileId);
      if (previous) {
        previous.controller.abort(new Error('transfer generation replaced'));
        await previous.settled.catch(() => undefined);
        if (this.owners.get(fileId) === previous) this.owners.delete(fileId);
      }
      if (!this.lifecycleIsCurrent(expectedLifecycle)) {
        candidate.abort(new Error('transfer generation lifecycle changed during replacement'));
        throw new Error('transfer generation lifecycle changed during replacement');
      }
      const owner: GenerationOwner = {
        generation,
        controller: candidate,
        settled,
      };
      this.owners.set(fileId, owner);
      return owner.controller;
    });
  }

  attach(fileId: string, generation: string, settled: Promise<unknown>): boolean {
    const owner = this.owners.get(fileId);
    if (!owner || owner.generation !== generation) return false;
    owner.settled = settled;
    return true;
  }

  get(fileId: string): GenerationOwner | undefined {
    return this.owners.get(fileId);
  }

  isCurrent(fileId: string, generation: string): boolean {
    return this.owners.get(fileId)?.generation === generation;
  }

  async finish(fileId: string, generation: string): Promise<boolean> {
    return this.withTransition(async () => {
      if (!this.isCurrent(fileId, generation)) return false;
      this.owners.delete(fileId);
      return true;
    });
  }

  async abort(fileId: string, generation?: string, reason: unknown = new Error('transfer aborted')): Promise<boolean> {
    const snapshot = this.owners.get(fileId);
    if (snapshot && (generation === undefined || snapshot.generation === generation)) {
      snapshot.controller.abort(reason);
    }
    return this.withTransition(async () => {
      const owner = this.owners.get(fileId);
      if (!owner || (generation !== undefined && owner.generation !== generation)) return false;
      owner.controller.abort(reason);
      await owner.settled.catch(() => undefined);
      if (this.owners.get(fileId) === owner) this.owners.delete(fileId);
      return true;
    });
  }

  async abortAll(
    reason: unknown = new Error('transfer registry disposed'),
    close: boolean = false,
  ): Promise<void> {
    this.lifecycle += 1;
    if (close) this.closed = true;
    for (const owner of this.owners.values()) owner.controller.abort(reason);
    return this.withTransition(async () => {
      const current = [...this.owners.entries()];
      for (const [, owner] of current) owner.controller.abort(reason);
      await Promise.all(current.map(([, owner]) => owner.settled.catch(() => undefined)));
      for (const [fileId, owner] of current) {
        if (this.owners.get(fileId) === owner) this.owners.delete(fileId);
      }
    });
  }
}
