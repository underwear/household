/**
 * Who has lost access now: the bots (and their helpers) found unable to run, from the moment that is decided. One
 * live set, made with the gateway and given to every point that admits an agent's request (the gateway's proxy, relay
 * and key lookup, the agent API's caller profile, every connector's caller check), each of which checks it besides its
 * own data. Adding to it is synchronous and cannot fail; what records access (the gateway's registry and policy, the
 * connectors' callers) follows afterwards, best-effort, and never lifts it. Only a reload that places an agent again
 * lifts it.
 */
export interface CallerGate {
  revoked(caller: { house: string; pet: string }): boolean;
}

export class Revocations implements CallerGate {
  /** By `house/pet`: the incarnation it was revoked for (none for one with none: a scout run). */
  private readonly names = new Map<string, string | undefined>();

  /** Revokes each at once: nothing it asks after this admits it. */
  revoke(agents: readonly { house: string; pet: string; incarnation?: string }[]): void {
    for (const { house, pet, incarnation } of agents) this.names.set(`${house}/${pet}`, incarnation);
  }

  /** Placed again by a reload: admitted again. */
  lift(agents: readonly { house: string; pet: string }[]): void {
    for (const { house, pet } of agents) this.names.delete(`${house}/${pet}`);
  }

  revoked(caller: { house: string; pet: string }): boolean {
    return this.names.has(`${caller.house}/${caller.pet}`);
  }

  /** The agents revoked now, by `house/pet`. */
  list(): string[] {
    return [...this.names.keys()];
  }
}
