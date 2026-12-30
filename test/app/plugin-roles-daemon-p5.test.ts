import { expect, test } from "bun:test";
import type { PluginTool, ToolCaller } from "../../src/core/plugin";
import { bundledPlugins, type BundledPlugin } from "../../src/app/plugins";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * P5.1 through the daemon (p5-design.md §3.2): a plugin's tool `for: "bot"` is listed and run for a workspace's bot only,
 * one for bots and helpers for its sideworker too, neither for a scout run (its profile allows only its own tools);
 * and each call's caller handle carries the incarnations the daemon keeps (the relay's of the agent, the live one of its
 * bot). Household's own lists stay as `tools-list-profiles.test.ts` pins them.
 */

const WORKER_VM = `household.${FIXTURE.house}.${FIXTURE.worker}`;

function rolesPlugin(): { plugin: BundledPlugin; seen: ToolCaller[] } {
  const seen: ToolCaller[] = [];
  const tool = (name: string, extra: Partial<PluginTool> = {}): PluginTool => ({ name, description: `The ${name} fixture.`, inputSchema: { type: "object", additionalProperties: false }, call: async (caller) => { seen.push(caller); return name; }, ...extra });
  const plugin: BundledPlugin = {
    manifest: { name: "household-plugin-roles", version: "1.0.0", type: "module", private: true, household: { id: "roles", label: "Roles", description: "The roles fixture.", entry: { daemon: "./daemon.ts" }, grants: ["bot-tools"], defaultEnabled: true } },
    load: async () => ({ activate: () => ({ tools: { tools: () => [tool("roles_bots", { for: "bot" }), tool("roles_all")] } }) }),
  };
  return { plugin, seen };
}

test("a tool for bots reaches the bot only; one for bots and helpers its sideworker too; a scout run neither. Each caller handle carries the daemon's incarnations", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const { plugin, seen } = rolesPlugin();
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), plugin] } });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    await waitFor(() => f.runtime.containers.has(WORKER_VM), 5000);
    const answer = await f.api("POST", `/api/houses/${FIXTURE.house}/scout-runs`, { task: "Read the meter", network: ["meter.example.com"] });
    expect(answer!.status).toBe(201);
    const scout = (answer!.body as { id: string }).id;
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === scout), 5000);
    const listed = async (pet: string) => ((await f.mcp(pet, { method: "tools/list" })).result.tools as { name: string }[]).map((tool) => tool.name).filter((name) => name.startsWith("roles_"));
    expect(await listed(FIXTURE.bot)).toEqual(["roles_bots", "roles_all"]);
    expect(await listed(FIXTURE.worker)).toEqual(["roles_all"]);
    expect(await listed(scout)).toEqual([]);
    const called = async (pet: string, name: string) => f.mcp(pet, { method: "tools/call", params: { name, arguments: {} } });
    expect((await called(FIXTURE.worker, "roles_bots")).error).toBeDefined();
    expect((await called(scout, "roles_all")).error).toBeDefined();
    expect((await called(FIXTURE.bot, "roles_bots")).result.content[0].text).toBe("roles_bots");
    expect((await called(FIXTURE.worker, "roles_all")).result.content[0].text).toBe("roles_all");
    const [bot, worker] = f.read((store) => [store.incarnations.current(FIXTURE.house, FIXTURE.bot)?.id, store.incarnations.current(FIXTURE.house, FIXTURE.worker)?.id]);
    expect(bot).toBeString();
    expect(worker).toBeString();
    expect(seen.map((caller) => ({ agent: caller.agent, bot: caller.bot, role: caller.role, agentIncarnation: caller.agentIncarnation, botIncarnation: caller.botIncarnation, frozen: Object.isFrozen(caller) }))).toEqual([
      { agent: FIXTURE.bot, bot: FIXTURE.bot, role: "bot", agentIncarnation: bot, botIncarnation: bot, frozen: true },
      { agent: FIXTURE.worker, bot: FIXTURE.bot, role: "sideworker", agentIncarnation: worker, botIncarnation: bot, frozen: true },
    ]);
  } finally {
    await daemon.stop();
  }
}, 30_000);
