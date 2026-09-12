interface ActiveFlight<Attempt, Result> {
  readonly attempt: Attempt;
  readonly promise: Promise<Result>;
}

export class AttemptScopedSingleFlight<Attempt, Result> {
  private active: ActiveFlight<Attempt, Result> | null = null;

  run(attempt: Attempt, operation: () => Promise<Result> | Result): Promise<Result> {
    if (this.active?.attempt === attempt) {
      return this.active.promise;
    }

    const promise = Promise.resolve().then(operation);
    const flight = { attempt, promise };
    this.active = flight;
    void promise.then(
      () => this.finish(flight),
      () => this.finish(flight),
    );
    return promise;
  }

  isCurrent(attempt: Attempt): boolean {
    return this.active?.attempt === attempt;
  }

  clear(attempt?: Attempt): void {
    if (!this.active || (attempt !== undefined && this.active.attempt !== attempt)) return;
    this.active = null;
  }

  private finish(flight: ActiveFlight<Attempt, Result>): void {
    if (this.active === flight) {
      this.active = null;
    }
  }
}
