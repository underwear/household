import { afterEach, expect, test } from "bun:test";
import { savedGatewayPorts } from "../../src/infra/gateway-ports";
import { householdFixture } from "./household-fixture";

/*
 * The fixture's saved gateway ports on a machine that runs several test processes at once (CI runners sharing one Mac):
 * a port another process takes after the fixture checked the saved pair, before the daemon's gateway listens on it, makes
 * the start pick a fresh pair and go on (`keptGatewayPorts`, and the start's one retry), as a lost file does in production.
 */

const held: { stop(close?: boolean): void }[] = [];
afterEach(() => { for (const each of held.splice(0)) each.stop(true); });
const hold = (port: number) => { held.push(Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } })); };

for (const which of ["proxy", "relay"] as const) {
  test(`its saved ${which} port taken by another process just after the fixture checked it: the daemon starts on a fresh pair`, async () => {
    const f = await householdFixture({ gatewayPorts: true });
    const first = await f.start();
    await first.stop();
    const saved = savedGatewayPorts(f.paths.stateDir)!;
    // The start has checked the saved pair (synchronously, as it is called); the daemon has not listened yet.
    const starting = f.start();
    hold(saved[which]);
    const daemon = await starting;
    try {
      const now = savedGatewayPorts(f.paths.stateDir)!;
      expect(now[which]).not.toBe(saved[which]);
      expect(new URL(f.gateway.relayUrl).port).toBe(String(now.relay));
      expect((await f.api("GET", "/api/houses/work"))!.status).toBe(200);
    } finally { await daemon.stop(); }
  }, 60_000);
}
