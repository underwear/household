/**
 * Who has lost access now: the bots (and their helpers) found unable to run, from the moment that is decided. One
 * live set, made with the gateway and given to every point that admits an agent's request (the gateway's proxy, relay
 * and key lookup, the agent API's caller profile and tool calls, every connector's caller check and approval), each of
 * which checks it besides its own data. Adding to it is synchronous and cannot fail; what records access (the gateway's
 * registry and policy, the connectors' callers) follows afterwards, best-effort, and never lifts it. Only a reload
 * that places an agent again lifts it.
 *
 * Work admitted before a revocation is fenced too: each admission captures its agent's admission generation, drawn
 * from one monotonic counter, and the signal that goes with it. A revocation, a lift and a prune each move the name to
 * a fresh generation and abort the old signal, so work admitted before can never go on after, whatever recovers since
 * (the same incarnation included). Work checks `admitted` (or its signal) before each step that acts outside: a
 * provider request, an approval's execution, a tunnel's registration.
 *
 * A bot unavailable by its CONFIG is revoked once the publication that drops it succeeds (until then the old one is in
 * force, and a failed publication leaves it running on it); a bot found UNREADY (its sign-in's token gone) is revoked
 * the moment that is decided, before anything is published.
 */
export interface CallerGate {
  revoked(caller: { house: string; pet: string }): boolean;
  /** The caller's admission now: what admitted work captures, to check before each step (`admitted`). */
  admit(caller: { house: string; pet: string }): Admission;
  /** Whether work admitted with `admission` may go on: its agent not revoked, nor revoked, lifted or pruned since. */
  admitted(admission: Admission): boolean;
  /**
   * One call's work fenced by the caller's admission now (`fenced`): its signal aborts with `signal` or once the
   * admission no longer holds. `release` it once the call is over: until then it is registered on the agent's signal.
   */
  fence(caller: { house: string; pet: string }, signal?: AbortSignal): Fence;
  /** One call's work fenced by `admission` (captured before), as `fence`. */
  fenced(admission: Admission, signal?: AbortSignal): Fence;
}

/**
 * A call's own signal, aborted with what it was given or when its admission ends; `release` takes it off the agent's
 * long-lived signal (never `AbortSignal.any` with that one: every call would stay referenced until a revocation).
 */
export interface Fence {
  readonly signal: AbortSignal;
  release(): void;
}

/** What admitted work carries: its agent's admission generation, and a signal aborted once that no longer holds. */
export interface Admission {
  readonly house: string;
  readonly pet: string;
  readonly generation: number;
  readonly signal: AbortSignal;
}

export class Revocations implements CallerGate {
  /** The one counter every generation is drawn from: a value is never given twice. */
  private counter = 0;
  /** By `house/pet`: its admission generation now, and the controller of the signal that goes with it. */
  private readonly current = new Map<string, { generation: number; controller: AbortController }>();
  /** By `house/pet`: the agents revoked now. */
  private readonly names = new Set<string>();

  /** Revokes each at once: nothing it asks after this admits it, and nothing admitted before goes on. */
  revoke(agents: readonly { house: string; pet: string }[]): void {
    for (const agent of agents) {
      this.names.add(key(agent));
      this.renew(key(agent));
    }
  }

  /** Placed again by a reload: admitted again, on a fresh generation (nothing admitted before revives). */
  lift(agents: readonly { house: string; pet: string }[]): void {
    for (const agent of agents) if (this.names.delete(key(agent))) this.renew(key(agent));
  }

  /**
   * Drops what is kept for the agents no longer anyone's (`keep` false: a bot deleted, a scout run ended, a sideworker
   * closed): nothing admitted for them goes on, and one admitted under the name later starts on a fresh generation.
   */
  prune(keep: (house: string, pet: string) => boolean): void {
    for (const name of new Set([...this.current.keys(), ...this.names])) {
      const [house = "", pet = ""] = name.split("/");
      if (keep(house, pet)) continue;
      this.current.get(name)?.controller.abort();
      this.current.delete(name);
      this.names.delete(name);
    }
  }

  revoked(caller: { house: string; pet: string }): boolean {
    return this.names.has(key(caller));
  }

  admit(caller: { house: string; pet: string }): Admission {
    const name = key(caller);
    const now = this.current.get(name) ?? this.renew(name);
    // A revoked agent is admitted to nothing: its admission never holds.
    const signal = this.names.has(name) ? AbortSignal.abort() : now.controller.signal;
    return { house: caller.house, pet: caller.pet, generation: now.generation, signal };
  }

  admitted(admission: Admission): boolean {
    const name = key(admission);
    return !this.names.has(name) && this.current.get(name)?.generation === admission.generation;
  }

  fence(caller: { house: string; pet: string }, signal?: AbortSignal): Fence {
    return this.fenced(this.admit(caller), signal);
  }

  fenced(admission: Admission, signal?: AbortSignal): Fence {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (admission.signal.aborted || signal?.aborted) {
      controller.abort();
      return { signal: controller.signal, release: () => {} };
    }
    admission.signal.addEventListener("abort", abort, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    let released = false;
    return {
      signal: controller.signal,
      // Once only: a second call (a stream's cancellation after its read error) changes nothing.
      release: () => {
        if (released) return;
        released = true;
        admission.signal.removeEventListener("abort", abort);
        signal?.removeEventListener("abort", abort);
      },
    };
  }

  /** The agents revoked now, by `house/pet`. */
  list(): string[] {
    return [...this.names];
  }

  /** The agents whose admissions are kept now, by `house/pet` (tests). */
  kept(): string[] {
    return [...this.current.keys()];
  }

  /** A fresh generation for the name: the work admitted before is fenced off (its signal aborts). */
  private renew(name: string): { generation: number; controller: AbortController } {
    this.current.get(name)?.controller.abort();
    const next = { generation: ++this.counter, controller: new AbortController() };
    this.current.set(name, next);
    return next;
  }
}

const key = ({ house, pet }: { house: string; pet: string }) => `${house}/${pet}`;
