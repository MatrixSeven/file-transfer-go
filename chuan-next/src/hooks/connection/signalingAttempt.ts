export interface SignalingAttempt<Socket, Peer, Candidate> {
  readonly token: symbol;
  socket: Socket | null;
  peer: Peer | null;
  pendingCandidates: Candidate[];
}

export interface SignalingPeerScope<Socket, Peer, Candidate> {
  readonly attempt: SignalingAttempt<Socket, Peer, Candidate>;
  readonly socket: Socket;
  readonly peer: Peer;
}

export class SignalingAttemptController<Socket, Peer, Candidate> {
  private current: SignalingAttempt<Socket, Peer, Candidate> | null = null;

  begin(): SignalingAttempt<Socket, Peer, Candidate> {
    if (this.current) {
      this.current.pendingCandidates = [];
    }
    const attempt: SignalingAttempt<Socket, Peer, Candidate> = {
      token: Symbol('signaling-attempt'),
      socket: null,
      peer: null,
      pendingCandidates: [],
    };
    this.current = attempt;
    return attempt;
  }

  capture(): SignalingAttempt<Socket, Peer, Candidate> | null {
    return this.current;
  }

  capturePeerScope(): SignalingPeerScope<Socket, Peer, Candidate> | null {
    const attempt = this.current;
    if (!attempt || attempt.socket === null || attempt.peer === null) return null;
    return {
      attempt,
      socket: attempt.socket,
      peer: attempt.peer,
    };
  }

  isPeerScopeCurrent(
    scope: SignalingPeerScope<Socket, Peer, Candidate> | null,
  ): boolean {
    return Boolean(
      scope
      && this.isCurrent(scope.attempt, scope.socket, scope.peer),
    );
  }

  bindSocket(
    attempt: SignalingAttempt<Socket, Peer, Candidate>,
    socket: Socket,
  ): boolean {
    if (this.current !== attempt) return false;
    attempt.socket = socket;
    return true;
  }

  bindPeer(
    attempt: SignalingAttempt<Socket, Peer, Candidate>,
    peer: Peer,
  ): boolean {
    if (this.current !== attempt) return false;
    attempt.peer = peer;
    attempt.pendingCandidates = [];
    return true;
  }

  clearPeer(
    attempt: SignalingAttempt<Socket, Peer, Candidate>,
    socket: Socket,
    peer: Peer,
  ): boolean {
    if (!this.isCurrent(attempt, socket, peer)) return false;
    attempt.peer = null;
    attempt.pendingCandidates = [];
    return true;
  }

  isCurrent(
    attempt: SignalingAttempt<Socket, Peer, Candidate> | null,
    socket?: Socket,
    peer?: Peer,
  ): boolean {
    if (!attempt || this.current !== attempt) return false;
    if (socket !== undefined && attempt.socket !== socket) return false;
    if (peer !== undefined && attempt.peer !== peer) return false;
    return true;
  }

  queueCandidate(
    attempt: SignalingAttempt<Socket, Peer, Candidate>,
    socket: Socket,
    peer: Peer,
    candidate: Candidate,
  ): boolean {
    if (!this.isCurrent(attempt, socket, peer)) return false;
    attempt.pendingCandidates.push(candidate);
    return true;
  }

  takeCandidates(
    attempt: SignalingAttempt<Socket, Peer, Candidate>,
    socket: Socket,
    peer: Peer,
  ): Candidate[] {
    if (!this.isCurrent(attempt, socket, peer)) return [];
    const pending = attempt.pendingCandidates;
    attempt.pendingCandidates = [];
    return pending;
  }

  invalidate(attempt?: SignalingAttempt<Socket, Peer, Candidate>): void {
    if (!this.current || (attempt && this.current !== attempt)) return;
    this.current.pendingCandidates = [];
    this.current = null;
  }
}
