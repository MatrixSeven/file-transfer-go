interface GenerationOwner {
  generation: string;
  controller: AbortController;
  settled: Promise<unknown>;
}

/** Scope cancellation and cleanup to a concrete file generation. */
export class TransferGenerationRegistry {
  private readonly owners = new Map<string, GenerationOwner>();

  async begin(fileId: string, generation: string): Promise<AbortController> {
    const previous = this.owners.get(fileId);
    if (previous) {
      previous.controller.abort(new Error('transfer generation replaced'));
      await previous.settled.catch(() => undefined);
      if (this.owners.get(fileId) === previous) this.owners.delete(fileId);
    }
    const owner: GenerationOwner = {
      generation,
      controller: new AbortController(),
      settled: Promise.resolve(),
    };
    this.owners.set(fileId, owner);
    return owner.controller;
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
