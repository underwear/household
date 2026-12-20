import { createHash, timingSafeEqual } from "node:crypto";

/** Headers the gateway relay sets on every request to the agent API, after dropping any the pet sent. */
export const AGENT_API_HEADERS = {
  secret: "x-household-secret",
  house: "x-household-house",
  pet: "x-household-pet",
  /** The placement the caller's token was issued for (`TokenHolder.placement`); absent when it was issued for none. */
  placement: "x-household-placement",
  /** Which issue of its name's token it showed (`TokenHolder.generation`: the token's published digest, never the token). */
  generation: "x-household-generation",
} as const;

/** The pet behind a request, as the gateway relay vouches for it. */
export interface PetIdentity {
  house: string;
  pet: string;
  /**
   * The agent's incarnation as its request came in (app/agent-routes.ts): what it writes into its home is bound to it,
   * never to another agent made under the name while the request was under way.
   */
  incarnation?: string;
}

/**
 * A pet as the relay vouches for it, with the placement its token was issued for and which issue of the token it
 * showed: for authorization, not for tools.
 */
export interface RelayedPet extends PetIdentity {
  placement?: string;
  generation?: string;
}

export interface AgentApiOptions {
  port: number;
  /** Random per daemon start; only the gateway has it. */
  secret: string;
  /** Answers one request of an identified pet; the app routes by path. */
  handle: (pet: RelayedPet, request: Request) => Promise<Response>;
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * The daemon's HTTP API for agents, reached only through the gateway relay. It listens on the Mac's loopback,
 * which every OrbStack container on a normal bridge and every Mac process can reach, so the secret is the lock.
 * It exposes nothing administrative: that stays on the control socket.
 */
export function serveAgentApi(options: AgentApiOptions): { port: number; stop: () => Promise<void> } {
  const expected = digest(options.secret);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    // Idle and slow connections time out; an authorized request lifts it, as its answer may wait for a person.
    idleTimeout: 10,
    maxRequestBodySize: 1024 * 1024,
    development: false,
    error: () => new Response("internal error\n", { status: 500 }),
    async fetch(request, server) {
      // Digests have equal length, so the comparison takes the same time whatever the guess.
      if (!timingSafeEqual(digest(request.headers.get(AGENT_API_HEADERS.secret) ?? ""), expected)) {
        return new Response("unauthorized\n", { status: 401 });
      }
      const house = request.headers.get(AGENT_API_HEADERS.house);
      const pet = request.headers.get(AGENT_API_HEADERS.pet);
      if (!house || !pet) return new Response("missing pet identity\n", { status: 400 });
      const placement = request.headers.get(AGENT_API_HEADERS.placement), generation = request.headers.get(AGENT_API_HEADERS.generation);
      server.timeout(request, 0);
      return options.handle({ house, pet, ...(placement ? { placement } : {}), ...(generation ? { generation } : {}) }, request);
    },
  });
  return { port: server.port!, stop: () => server.stop(true) };
}
