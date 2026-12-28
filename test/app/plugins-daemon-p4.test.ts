import { expect, test } from "bun:test";

import type { BundledPlugin } from "../../src/app/plugins";
import type { PluginContext } from "../../src/core/plugin";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * P4.0b's host additions as the daemon wires them: `ctx.kv` over Household's records, what a plugin marks (and its
 * host environment values) redacted from every line the daemon's log redacts, and a re-enable within the previous run's
 * window said in the owner's words, then turned on by a reload of its own (p4-design.md §2.3, §2.4, §2.6 c).
 */

test("the daemon: ctx.kv in its records, marks and host environment values redacted in its own lines, a re-enable that waits for the window", async () => {
  let ctx: PluginContext | undefined;
  const cal: BundledPlugin = {
    manifest: {
      name: "household-plugin-cal", version: "1.0.0", type: "module",
      household: { id: "cal", label: "Cal", description: "A fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: ["storage"], hostEnv: ["HOUSEHOLD_P_CAL__CLIENT_SECRET"] },
    },
    load: async () => ({ activate: (given: PluginContext) => { ctx = given; return undefined; } }),
  };
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [cal], timeouts: { refreshWindow: 1_500 }, hostEnv: { HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret", HOUSEHOLD_P_OTHER__X: "not-cals-variable" } } });
  try {
    await waitFor(() => ctx !== undefined, 5_000);
    expect(ctx!.hostEnv).toEqual({ HOUSEHOLD_P_CAL__CLIENT_SECRET: "the-cal-client-secret" });
    ctx!.kv!.set("p.cal.state", "kept in Household's records");
    expect(f.read((store) => store.get("p.cal.state"))).toBe("kept in Household's records");
    expect(() => ctx!.kv!.set("house.connectors.google.v1", "[]")).toThrow("plugin Cal may not use the key");
    ctx!.secrets.mark("cal/1/access", "cal-access-token-1");
    expect(daemon.redact("core said cal-access-token-1 and the-cal-client-secret")).toBe("core said [redacted] and [redacted]");
    // Off, then on again at once: it waits for its previous run's window, said so; then a reload of its own turns it on.
    expect((await f.api("POST", "/api/plugins/cal/disable", {}))!.body).toMatchObject({ done: "turned off" });
    const answer = await f.api("POST", "/api/plugins/cal/enable", {});
    expect(answer!.body).toMatchObject({ done: "turning on in 2 s: its previous run may still save data for a minute after it ended", plugin: { state: "disabled", enabled: true, startsIn: 2 } });
    const state = async () => (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((plugin) => plugin.id === "cal")!.state);
    const started = Date.now();
    let now = await state();
    while (now !== "active" && Date.now() - started < 5_000) { await Bun.sleep(50); now = await state(); }
    expect(now).toBe("active");
    expect(Date.now() - started).toBeGreaterThan(1_000);
    // A rotated token, still redacted.
    expect(daemon.redact("old cal-access-token-1")).toBe("old [redacted]");
  } finally { await daemon.stop(); }
}, 30_000);

test("the daemon: a line core writes to its event log, and a failure's words it keeps for the owner (loggable), are redacted of a plugin's marks", async () => {
  let ctx: PluginContext | undefined;
  const cal: BundledPlugin = {
    manifest: { name: "household-plugin-cal", version: "1.0.0", type: "module", household: { id: "cal", label: "Cal", description: "A fixture.", entry: { daemon: "./daemon.ts" }, defaultEnabled: true, grants: [] } },
    load: async () => ({ activate: (given: PluginContext) => { ctx = given; return undefined; } }),
  };
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [cal] } });
  const removeIf = f.runtime.removeContainerIf.bind(f.runtime);
  try {
    await waitFor(() => ctx !== undefined && f.runtime.containers.get(`household.${FIXTURE.house}.${FIXTURE.bot}`)?.state === "running", 5_000);
    ctx!.secrets.mark("cal/1/access", "cal-access-token-1");
    // A line core writes, with the value in it: redacted by the event log itself.
    f.events()!.info("core said cal-access-token-1");
    expect(f.lines.at(-1)).toEndWith("core said [redacted]");
    // A failure's words core keeps for the owner (a deletion's, read back from its record): redacted too.
    f.runtime.removeContainerIf = async () => { throw new Error("the runtime refused: cal-access-token-1"); };
    await f.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}?files=keep`);
    const failure = f.read((store) => (JSON.parse(store.get("deletions.v1") ?? "[]") as { pet: string; failure?: string }[]).find((intent) => intent.pet === FIXTURE.bot)?.failure);
    expect(failure).toContain("the runtime refused: [redacted]");
    expect(JSON.stringify(f.lines)).not.toContain("cal-access-token-1");
  } finally { f.runtime.removeContainerIf = removeIf; await daemon.stop(); }
}, 30_000);
