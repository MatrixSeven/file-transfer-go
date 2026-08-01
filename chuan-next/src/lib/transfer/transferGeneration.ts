interface GenerationOwner {
  generation: string;
  controller: AbortController;
  settled: Promise<unknown>;
}

/** Scope cancellation and cleanup to a concrete file generation. */
export class TransferGenerationRegistry {
  private readonly owners = new Map<string, GenerationOwner>();
  private readonly transitionTails = new Map<string, Promise<void>>();

  private async withFileTransition<T>(fileId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.transitionTails.get(fileId);
    let release!: () => void;
    const tail = new Promise<void>(resolve => { release = resolve; });
    this.transitionTails.set(fileId, tail);
    if (previous) await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.transitionTails.get(fileId) === tail) this.transitionTails.delete(fileId);
    }
  }

  async begin(
    fileId: string,
    generation: string,
    settled: Promise<unknown> = Promise.resolve(),
  ): Promise<AbortController> {
    return this.withFileTransition(fileId, async () => {
      const previous = this.owners.get(fileId);
      if (previous) {
        previous.controller.abort(new Error('transfer generation replaced'));
        await previous.settled.catch(() => undefined);
        if (this.owners.get(fileId) === previous) this.owners.delete(fileId);
      }
      const owner: GenerationOwner = {
        generation,
        controller: new AbortController(),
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

  finish(fileId: string, generation: string): boolean {
    if (!this.isCurrent(fileId, generation)) return false;
    this.owners.delete(fileId);
    return true;
  }

  abort(fileId: string, generation?: string, reason: unknown = new Error('transfer aborted')): boolean {
    const owner = this.owners.get(fileId);
    if (!owner || (generation !== undefined && owner.generation !== generation)) return false;
    owner.controller.abort(reason);
    return true;
  }

  abortAll(reason: unknown = new Error('transfer registry disposed')): void {
    for (const owner of this.owners.values()) owner.controller.abort(reason);
    this.owners.clear();
  }
}
