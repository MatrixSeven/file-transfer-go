export interface CompletionReceiptIdentity {
  fileId: string;
  generation: string;
}

export class CompletionReceiptRegistry<TReceipt extends CompletionReceiptIdentity> {
  private readonly receipts = new Map<string, TReceipt>();

  get size(): number {
    return this.receipts.size;
  }

  set(receipt: TReceipt): void {
    this.receipts.set(receipt.fileId, receipt);
  }

  get(fileId: string): TReceipt | undefined {
    return this.receipts.get(fileId);
  }

  clear(): void {
    this.receipts.clear();
  }

  async confirm(
    fileId: string,
    generation: string,
    commit: (fileId: string, generation: string) => Promise<void>,
  ): Promise<boolean> {
    const receipt = this.receipts.get(fileId);
    if (!receipt || receipt.generation !== generation) return false;
    await commit(fileId, generation);
    if (this.receipts.get(fileId) === receipt) this.receipts.delete(fileId);
    return true;
  }
}
