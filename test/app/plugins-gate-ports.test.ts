import { expect, test } from "bun:test";
import { quietPort } from "./plugins-gate-fixture";

/*
 * The gate fixture's endpoint port (CI flake, ubuntu: a port probed free and released was handed by Linux to the
 * daemon's own web server on port 0 first, which answered the endpoint's POST with 403). It is chosen where no
 * `listen(0)` can land: below every ephemeral range and Household's gateway range, and free.
 */
test("the fixture's endpoint port is free and outside every range a listen(0) or the gateway draws from", () => {
  for (let i = 0; i < 50; i++) {
    const port = quietPort();
    expect(port).toBeGreaterThanOrEqual(10_000);
    expect(port).toBeLessThan(20_000);
    Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
  }
  // Ports the daemon's own servers get from listen(0) never fall there.
  const servers = Array.from({ length: 20 }, () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") }));
  try { for (const server of servers) expect(server.port!).toBeGreaterThanOrEqual(20_000); } finally { for (const server of servers) server.stop(true); }
});
