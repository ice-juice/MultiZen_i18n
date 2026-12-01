export class ProfileBusyError extends Error {
  readonly code = "ENVIRONMENT_BUSY";
  constructor(readonly profileId: string) { super("The environment already has an active writer"); }
}

/** A task holds its lease across model waits; individual browser actions are
 * separately marked so cancellation never exposes a still-running write. */
export class ProfileWriteLocks {
  private readonly writers = new Map<string, { owner: string; dispatched: boolean }>();
  acquire(profileId: string, owner: string): { release(): void; dispatching(value: boolean): void } {
    if (this.writers.has(profileId)) throw new ProfileBusyError(profileId);
    const entry = { owner, dispatched: false };
    this.writers.set(profileId, entry);
    let released = false;
    return {
      dispatching: (value) => {
        if (released) throw new Error("Writer lease is no longer active");
        entry.dispatched = value;
      },
      release: () => {
        if (released) return;
        if (entry.dispatched) throw new Error("Cannot release an unsettled browser operation");
        released = true;
        if (this.writers.get(profileId) === entry) this.writers.delete(profileId);
      },
    };
  }
  isBusy(profileId: string): boolean { return this.writers.has(profileId); }
  isDispatching(profileId: string): boolean { return !!this.writers.get(profileId)?.dispatched; }
  hasUnsettledWrites(): boolean { return [...this.writers.values()].some(writer => writer.dispatched); }
  owner(profileId: string): string | undefined { return this.writers.get(profileId)?.owner; }
}
