export interface LazyFolderDescriptor {
  id: string;
}

export class LazyFolderQueue<TDescriptor extends LazyFolderDescriptor> {
  private readonly pending: TDescriptor[] = [];
  private readonly queuedIds = new Set<string>();
  private activeDescriptor: TDescriptor | undefined;

  get pendingCount(): number {
    return this.pending.length;
  }

  get active(): TDescriptor | undefined {
    return this.activeDescriptor;
  }

  enqueue(descriptors: Iterable<TDescriptor>): void {
    for (const descriptor of descriptors) {
      if (!descriptor.id || descriptor.id === this.activeDescriptor?.id || this.queuedIds.has(descriptor.id)) continue;
      this.pending.push(descriptor);
      this.queuedIds.add(descriptor.id);
    }
  }

  takeNext(): TDescriptor | undefined {
    if (this.activeDescriptor) return undefined;
    const descriptor = this.pending.shift();
    if (!descriptor) return undefined;
    this.queuedIds.delete(descriptor.id);
    this.activeDescriptor = descriptor;
    return descriptor;
  }

  complete(fileId: string): boolean {
    return this.release(fileId);
  }

  fail(fileId: string): boolean {
    return this.release(fileId);
  }

  clear(): void {
    this.pending.length = 0;
    this.queuedIds.clear();
    this.activeDescriptor = undefined;
  }

  private release(fileId: string): boolean {
    if (this.activeDescriptor?.id !== fileId) return false;
    this.activeDescriptor = undefined;
    return true;
  }
}

export function advanceFolderAfterFailure<TDescriptor extends LazyFolderDescriptor>(
  queue: LazyFolderQueue<TDescriptor>,
  fileId: string,
  startNext: () => void,
): boolean {
  if (!queue.fail(fileId)) return false;
  startNext();
  return true;
}
