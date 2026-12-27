import { rmSync } from "node:fs";
import { HouseholdError } from "../core/errors";
import { failureAnswer, type FailureSink } from "./failures";

// The CLI ↔ daemon channel is HTTP over a unix socket in the state dir (mode 0700).
// Never TCP on 127.0.0.1: anything on the machine could call it; the socket is the owner's alone.

/**
 * Route handlers get the request's JSON body (undefined when there is none) and its signal (aborted once the caller
 * goes: its connection closed). One may answer with a `Response` of its own (a stream), sent as it is.
 */
export type ControlRoutes = Record<string, (body: unknown, request: { signal: AbortSignal }) => Promise<unknown>>;

/**
 * Listens on `socketPath`. Doubles as the single-instance guard: fails if another process answers there,
 * replaces the socket file if it was left by a process that died.
 */
export async function serveControl(
  socketPath: string,
  routes: ControlRoutes,
  /** Where an unexpected failure is logged (redacted, under the ref the CLI is told); none: the ref alone. */
  failures?: FailureSink,
): Promise<{ stop: () => Promise<void> }> {
  const listen = () =>
    Bun.serve({
      unix: socketPath,
      // A reload may build an image or wait for a pet; Bun's 10 s request timeout would cut it off.
      // Bun honours idleTimeout on unix sockets, but its types only allow it for TCP.
      ...({ idleTimeout: 0 } as object),
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const route = routes[path];
        if (!route) return Response.json({ error: "not found" }, { status: 404 });
        try {
          const body = request.headers.get("content-type") === "application/json" ? await request.json() : undefined;
          const result = await route(body, { signal: request.signal });
          return result instanceof Response ? result : Response.json({ result });
        } catch (error) {
          // A Household or owner error's message; of any other, a ref only (its text may quote a credential).
          return Response.json({ error: failureAnswer(error, `control ${path}`, failures) }, { status: 500 });
        }
      },
    });
  let server: ReturnType<typeof listen>;
  try {
    server = listen();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    if ((await callControl(socketPath, "/status")) !== undefined) {
      throw new HouseholdError(`a daemon is already running on ${socketPath}`);
    }
    rmSync(socketPath);
    server = listen();
  }
  // Graceful: stops accepting, lets in-flight requests answer. Bun removes the socket file.
  return { stop: () => server.stop() };
}

/** How a connection the service had taken ends when the service stops (dies, is killed) before it answers. */
const CUT_OFF = new Set(["ECONNRESET", "EPIPE", "ECONNABORTED"]);

const stoppedWhileAnswering = () =>
  new HouseholdError("the Household service stopped while it was handling this command, before it answered: part of it may be done; check `house status`");

/**
 * Calls a daemon route. Resolves to undefined when no daemon is listening (routes never return undefined); a daemon
 * that stops before it has answered is a `HouseholdError` saying so.
 */
export async function callControl<T>(socketPath: string, route: string, body?: unknown): Promise<T | undefined> {
  let response: Response;
  try {
    response = await fetch(`http://household${route}`, {
      unix: socketPath,
      method: "POST",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") return undefined;
    if (code && CUT_OFF.has(code)) throw stoppedWhileAnswering();
    throw error;
  }
  let answer: { result: T; error?: string };
  try { answer = (await response.json()) as { result: T; error?: string }; } catch (error) {
    if (CUT_OFF.has((error as NodeJS.ErrnoException).code ?? "")) throw stoppedWhileAnswering();
    throw error;
  }
  if (!response.ok) throw new HouseholdError(`daemon: ${answer.error}`);
  return answer.result;
}

/**
 * Asks a daemon that may not be there, telling absence from failure: `answered: false` only on proof that none runs
 * (no socket file, or a connection refused); any other failure, an error answer or one without `result` throws.
 */
export async function probeControl(socketPath: string, route: string): Promise<{ answered: false } | { answered: true; result: unknown }> {
  let response: Response;
  try {
    response = await fetch(`http://household${route}`, { unix: socketPath, method: "POST" });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") return { answered: false };
    throw error;
  }
  let answer: unknown;
  try { answer = await response.json(); } catch { throw new Error("its answer is not JSON"); }
  const body = typeof answer === "object" && answer !== null ? answer as { result?: unknown; error?: unknown } : undefined;
  if (!response.ok) throw new Error(`it answered ${response.status}${typeof body?.error === "string" ? `: ${body.error}` : ""}`);
  if (!body || !("result" in body)) throw new Error("its answer has no result");
  return { answered: true, result: body.result };
}

/** A command whose outcome Household did not say clearly: it may or may not be done, and is never sent again. */
export class UnknownOutcome extends HouseholdError {
  constructor(why: string) {
    super(`Household did not answer clearly (${why}): it may or may not have done it. Look (house ls, house status or the admin) before you run it again`);
  }
}

/**
 * Sends a daemon route once (pairs-design-v3 §5), within `timeoutMs` for the whole of it (its answer read too). Resolves
 * to `absent` only on proof none was there to take it (no socket file, or a connection refused, before anything was
 * sent); to the route's result when it answered whole. A route's own refusal is its words (`HouseholdError`). Anything
 * else (a timeout, a connection cut, an answer that is not one) is `UnknownOutcome`: never replayed, never done here.
 */
export async function callControlOnce<T>(socketPath: string, route: string, body: unknown, { timeoutMs }: { timeoutMs: number }): Promise<{ absent: true } | { result: T }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    // Never followed: an answer that points elsewhere is no answer, and following it would send the command again.
    response = await fetch(`http://household${route}`, { unix: socketPath, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal, redirect: "manual" } as RequestInit);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ECONNREFUSED") return { absent: true };
    throw new UnknownOutcome(signal.aborted ? `no answer within ${Math.round(timeoutMs / 1000)} s` : `the connection failed: ${code ?? (error as Error).name}`);
  }
  if (response.status >= 300 && response.status < 400) throw new UnknownOutcome(`it answered ${response.status}, pointing elsewhere`);
  let answer: unknown;
  try {
    answer = await Promise.race([response.json(), new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }))]);
  } catch {
    throw new UnknownOutcome(signal.aborted ? `its answer did not come whole within ${Math.round(timeoutMs / 1000)} s` : "its answer was not whole");
  }
  const envelope = typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer as { result?: unknown; error?: unknown } : undefined;
  if (!envelope) throw new UnknownOutcome("its answer is not one Household gives");
  // Both a result and an error, whatever its status: which one holds can't be told.
  if ("result" in envelope && "error" in envelope) throw new UnknownOutcome("its answer has both a result and an error");
  if (!response.ok) {
    // The control layer's own refusal (a bad request, the route refused before it ran): its words. A failure (5xx) may
    // have come after the route did something: unknown.
    if (response.status < 500 && typeof envelope.error === "string" && envelope.error.trim()) throw new HouseholdError(`daemon: ${envelope.error}`);
    throw new UnknownOutcome(`it answered ${response.status}${typeof envelope.error === "string" ? ` (${envelope.error})` : ""}`);
  }
  if (!("result" in envelope)) throw new UnknownOutcome("its answer has no result");
  return { result: envelope.result as T };
}
