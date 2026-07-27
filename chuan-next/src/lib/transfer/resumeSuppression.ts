export class ResumeSuppressionRegistry {
  private readonly identities = new Map<string, string>();

  suppress(fileId: string, identity: string): void {
    this.identities.set(fileId, identity);
  }

  getIdentity(fileId: string): string | undefined {
    return this.identities.get(fileId);
  }

  isSuppressed(fileId: string): boolean {
    return this.identities.has(fileId);
  }

  replaceExact(fileId: string, expectedIdentity: string, nextIdentity: string): boolean {
    if (this.identities.get(fileId) !== expectedIdentity) return false;
    this.identities.set(fileId, nextIdentity);
    return true;
  }

  releaseExact(fileId: string, identity: string): boolean {
    if (this.identities.get(fileId) !== identity) return false;
    this.identities.delete(fileId);
    return true;
  }

  release(fileId: string): void {
    this.identities.delete(fileId);
  }

  retainOnly(fileIds: ReadonlySet<string>): void {
    for (const fileId of this.identities.keys()) {
      if (!fileIds.has(fileId)) this.identities.delete(fileId);
    }
  }

  clear(): void {
    this.identities.clear();
  }
}

export async function prepareExactResumeRetry<T>(
  registry: ResumeSuppressionRegistry,
  fileId: string,
  ownerGeneration: string,
  refresh: () => Promise<T[]>,
): Promise<T[] | undefined> {
  if (!registry.releaseExact(fileId, ownerGeneration)) return undefined;
  return refresh();
}
