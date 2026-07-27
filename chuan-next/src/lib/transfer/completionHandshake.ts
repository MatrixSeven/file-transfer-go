export interface CompletionReceiptIdentity {
  fileId: string;
  generation: string;
}

export class CompletionReceiptRegistry<TReceipt extends CompletionReceiptIdentity> {
  private readonly receipts = new Map<string, {
    receipt: TReceipt;
    committed: boolean;
    commitPromise?: Promise<void>;
  }>();

  get size(): number {
    return this.receipts.size;
  }

  set(receipt: TReceipt): TReceipt | undefined {
    const previous = this.receipts.get(receipt.fileId)?.receipt;
    this.receipts.set(receipt.fileId, { receipt, committed: false });
    return previous;
  }

  get(fileId: string): TReceipt | undefined {
    return this.receipts.get(fileId)?.receipt;
  }

  getExact(fileId: string, generation: string): TReceipt | undefined {
    const entry = this.receipts.get(fileId);
    return entry?.receipt.generation === generation ? entry.receipt : undefined;
  }

  isCommitted(fileId: string, generation: string): boolean {
    const entry = this.receipts.get(fileId);
    return entry?.receipt.generation === generation && entry.committed;
  }

  remove(fileId: string, generation: string): TReceipt | undefined {
    const entry = this.receipts.get(fileId);
    if (!entry || entry.receipt.generation !== generation) return undefined;
    this.receipts.delete(fileId);
    return entry.receipt;
  }

  clear(): TReceipt[] {
    const receipts = [...this.receipts.values()].map(entry => entry.receipt);
    this.receipts.clear();
    return receipts;
  }

  async confirm(
    fileId: string,
    generation: string,
    commit: (fileId: string, generation: string) => Promise<void>,
  ): Promise<TReceipt | undefined> {
    const entry = this.receipts.get(fileId);
    if (!entry || entry.receipt.generation !== generation) return undefined;
    if (!entry.committed) {
      if (!entry.commitPromise) {
        entry.commitPromise = commit(fileId, generation)
          .then(() => { entry.committed = true; })
          .finally(() => { entry.commitPromise = undefined; });
      }
      await entry.commitPromise;
    }
    return entry.receipt;
  }
}

export interface CompletionResponderIdentity extends CompletionReceiptIdentity {
  expiresAt: number;
}

export class CompletionResponderRegistry<TResponder extends CompletionResponderIdentity> {
  private readonly responders = new Map<string, TResponder>();

  get size(): number {
    return this.responders.size;
  }

  set(responder: TResponder): TResponder | undefined {
    const previous = this.responders.get(responder.fileId);
    this.responders.set(responder.fileId, responder);
    return previous;
  }

  getExact(fileId: string, generation: string): TResponder | undefined {
    const responder = this.responders.get(fileId);
    return responder?.generation === generation ? responder : undefined;
  }

  acknowledgeFinal(fileId: string, generation: string): TResponder | undefined {
    const responder = this.getExact(fileId, generation);
    if (!responder) return undefined;
    this.responders.delete(fileId);
    return responder;
  }

  expire(now: number): TResponder[] {
    const expired: TResponder[] = [];
    for (const [fileId, responder] of this.responders) {
      if (responder.expiresAt > now) continue;
      this.responders.delete(fileId);
      expired.push(responder);
    }
    return expired;
  }

  clear(): TResponder[] {
    const responders = [...this.responders.values()];
    this.responders.clear();
    return responders;
  }
}
