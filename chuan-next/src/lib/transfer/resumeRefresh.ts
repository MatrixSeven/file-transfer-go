export interface ResumeRefreshToken {
  revision: number;
  enabled: boolean;
  roomCode: string;
  mounted: boolean;
}

export class ResumeRefreshGuard {
  private revision = 0;
  private enabled = false;
  private roomCode = '';
  private mounted = false;

  synchronize(enabled: boolean, roomCode: string, mounted: boolean): void {
    if (
      this.enabled === enabled
      && this.roomCode === roomCode
      && this.mounted === mounted
    ) return;
    this.enabled = enabled;
    this.roomCode = roomCode;
    this.mounted = mounted;
    this.revision += 1;
  }

  begin(): ResumeRefreshToken {
    this.revision += 1;
    return {
      revision: this.revision,
      enabled: this.enabled,
      roomCode: this.roomCode,
      mounted: this.mounted,
    };
  }

  isCurrent(token: ResumeRefreshToken): boolean {
    return token.revision === this.revision
      && token.enabled === this.enabled
      && token.roomCode === this.roomCode
      && token.mounted === this.mounted
      && token.enabled
      && token.mounted
      && Boolean(token.roomCode);
  }
}
