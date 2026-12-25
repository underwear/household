import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { ReloadReport, StatusReport } from "../../src/app/daemon";
import { Monitoring } from "../../src/app/monitoring";
import { identityOf, PetPlane } from "../../src/app/pet-plane";
import { callControl } from "../../src/infra/control-socket";
import { MetricsStore } from "../../src/infra/metrics-store";
import { tempDir, waitFor } from "../helpers";
import { FakeRuntime } from "./fake-runtime";
import { FIXTURE, householdFixture } from "./household-fixture";

const MOVED = "microsandbox's storage moved while Household runs (sandboxes /old/vms → /new/vms); restart Household after stopping its bots";
const vmOf = (pet: string) => `household.${FIXTURE.house}.${pet}`;

/** Counts every call of the runtime's own methods from now on (which, for msb, is every msb process). */
function counted(runtime: FakeRuntime): string[] {
  const calls: string[] = [];
  const target = runtime as unknown as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(Object.getPrototypeOf(runtime))) {
    const method = target[key];
    if (key === "constructor" || typeof method !== "function") continue;
    target[key] = (...args: unknown[]) => { calls.push(key); return (method as (...a: unknown[]) => unknown).apply(runtime, args); };
  }
  return calls;
}

test("once microsandbox's storage moved, a reload, a web delete and a deletion retry ask the runtime nothing", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.runtime.containers.has(vmOf(FIXTURE.bot)), 5000);
    const vm = identityOf(f.runtime.containers.get(vmOf(FIXTURE.bot))!);
    // A running daemon tells commands its pin, so they use its validated storage.
    const identities = { home: { real: "/pinned/home", id: "1:2" }, sandboxes: { real: "/pinned/home/sandboxes" }, volumes: { real: "/pinned/home/volumes" }, db: { real: "/pinned/home/db" } };
    Object.assign(f.runtime, { msbEnv: () => ({ MSB_HOME: "/pinned/home", MSB_CONFIG_PATH: "/pinned/msb-config.0123456789abcdef.json" }), storageIdentities: () => identities, executable: () => "/opt/msb/bin/msb", msbReach: () => ({ roots: [{ path: "/pinned/home/homes", id: "1:3" }] }) });
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.msbPin).toEqual({ MSB_HOME: "/pinned/home", MSB_CONFIG_PATH: "/pinned/msb-config.0123456789abcdef.json", identities, executable: "/opt/msb/bin/msb", reach: { roots: [{ path: "/pinned/home/homes", id: "1:3" }] } });
    const calls = counted(f.runtime);
    Object.assign(f.runtime, { storageMoved: () => MOVED });
    // A reload: fenced at its very start, before deletions; it says why.
    const reloaded = await callControl<ReloadReport>(f.paths.socket, "/reload");
    expect(reloaded!.warnings).toEqual([MOVED]);
    expect(reloaded!.storageMoved).toBe(MOVED);
    // A web delete of the bot: the config changes, no VM is touched; its deletion waits.
    await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    // A deletion retried by the owner.
    await f.api("DELETE", `/api/kept-vms/${FIXTURE.house}/${FIXTURE.bot}?vm=${encodeURIComponent(vm)}&action=retry`);
    // The status (inventory) and doctor's view: the runtime is not asked; the reason is reported.
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.storageMoved).toBe(MOVED);
    expect(calls).toEqual([]);
    expect(f.runtime.containers.get(vmOf(FIXTURE.bot))?.state).toBe("running"); // the running VM is left alone
  } finally { await daemon.stop(); }
}, 30_000);

test("once microsandbox's storage moved, monitoring probes no guest and asks the runtime nothing; each sample says why", async () => {
  const runtime = new FakeRuntime();
  const calls = counted(runtime);
  let moved: string | undefined = MOVED;
  const pets = new PetPlane(Object.assign(runtime, { storageMoved: () => moved }), "/ca.crt", "me", 50, { host: "127.0.0.1", proxyPort: 3128, relayPort: 8080, tokenFor: () => "token" });
  const placed = [{ house: "work", pet: "sibling", agent: { name: "fake", home: "/home/agent" }, model: "m", key: "k", keyUse: {} }] as never;
  let probes = 0;
  const monitoring = new Monitoring(new MetricsStore(join(tempDir(), "metrics.db")), () => pets.monitoringStates(placed),
    async (house, pet, command) => { probes++; return pets.exec(house, pet)(command); }, Date.now,
    { vm: (pet) => pets.vmStorage(pet), homeFree: async () => null, home: async () => null, free: async () => null, fenced: () => pets.storageMoved() });
  await monitoring.tick();
  expect(probes).toBe(0);
  expect(calls).toEqual([]);
  expect(monitoring.latest("work", "sibling")).toMatchObject({ status: "unavailable", reason: MOVED });
  // And everything else the plane does: refused before it reaches the runtime.
  await expect(pets.inventory()).rejects.toThrow(MOVED);
  await expect(pets.exec("work", "sibling")(["true"])).rejects.toThrow(MOVED);
  expect(calls).toEqual([]);
  moved = undefined;
  await pets.inventory();
  expect(calls.length).toBeGreaterThan(0);
  await monitoring.stop();
});

test("a bot withheld for an overlapping share keeps its network grants: the hold is temporary, only removal drops them", async () => {
  const f = await householdFixture();
  const { SqliteStore } = await import("../../src/infra/sqlite-store");
  const { ConfigStore } = await import("../../src/infra/config-store");
  const grant = { house: FIXTURE.house, pet: FIXTURE.bot, domain: "github.com", port: 443, addresses: ["140.82.112.6"], reason: "GitHub API: read the repository issue requested by the owner", expiresAt: Date.now() + 10 * 60_000 };
  const seed = new SqliteStore(join(f.paths.stateDir, "household.db"));
  seed.set("network.temporary-grants.v1", JSON.stringify([grant]));
  seed.close();
  // Its share now lies inside Household's own state: the reload withholds it.
  await new ConfigStore(f.paths.configFile, knownChannelKinds, []).putVolume(FIXTURE.house, "nas", { path: join(f.paths.stateDir, "inside"), access: "write", bots: [FIXTURE.bot] }, { create: true });
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    const reloaded = await callControl<ReloadReport>(f.paths.socket, "/reload");
    expect(reloaded!.warnings.some((warning) => warning.includes(`bot ${FIXTURE.bot} is not started`))).toBe(true);
    expect(f.runtime.containers.has(vmOf(FIXTURE.bot))).toBe(false);
    const saved = f.read((store) => JSON.parse(store.get("network.temporary-grants.v1") ?? "[]")) as { pet: string }[];
    expect(saved.map((each) => each.pet)).toEqual([FIXTURE.bot]);
  } finally { await daemon.stop(); }
}, 30_000);
