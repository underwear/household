import { join } from "node:path";
import { routineRoutes } from "../src/app/routine-routes";
import { Routines } from "../src/app/routines";
import { knownChannelKinds } from "../src/app/kinds";
import type { ScoutRun } from "../src/core/scouts";
import type { RoutineRef } from "../src/core/routines";
import { ConfigStore } from "../src/infra/config-store";
import { SqliteStore } from "../src/infra/sqlite-store";
import { tempDir } from "./helpers";

export const yaml = "houses:\n  work:\n    network: { allow: [] }\n    features: { scouts: true }\n    pets:\n      assistant: {}\n      helper: {}\n    channels: []\n    secrets:\n      alsa: { value: synthetic-alsa, hosts: [tickets.example.com], env: ALSA_TOKEN }\n";
export const form = { name: "bus-tickets", title: "Bus tickets", purpose: "Find bus tickets.", task: "Find buses for {date}, {when}.", params: { date: { type: "date", from: 0, to: 30 }, when: { type: "choice", values: ["morning", "evening"] } }, network: "open", secrets: ["alsa"] };

/** The routine router over a real config and routines, with the scouts' runs and the owner's start faked. */
export async function routesFixture() {
  const root = tempDir(), path = join(root, "household.yaml");
  await Bun.write(path, yaml);
  const config = new ConfigStore(path, knownChannelKinds, []);
  const store = new SqliteStore(join(root, "state.db"));
  const incarnations = new Map([["work/assistant", "i-a-1"], ["work/helper", "i-h-1"]]);
  const routines = new Routines({ store, workspace: () => "rev-1", incarnation: (house, pet) => incarnations.get(`${house}/${pet}`), configured: () => config.load(), log: () => {} });
  const runs: ScoutRun[] = [];
  const started: { house: string; input: Record<string, unknown>; routine?: RoutineRef }[] = [];
  const allowed = new Set<string>();
  const router = routineRoutes({ config, routines, eligible: (_h, name, secret) => (secret && allowed.has(name) ? { ok: true } : { ok: false, reason: `scouts may not use ${name}` }),
    scouts: { list: (house) => runs.filter((run) => run.house === house), today: () => "2027-01-01",
      ownerSpawn: async (house, input, routine) => { started.push({ house, input: input as Record<string, unknown>, ...(routine ? { routine } : {}) }); const id = `scout-${started.length}`; runs.push({ id, house, createdAt: 1000 * started.length, fromRoutine: routine } as ScoutRun); return { id, status: "waiting_approval" as const }; } } });
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await router(new Request(`http://local${route}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
    return { status: response!.status, body: await response!.json() };
  };
  return { router, routines, store, runs, started, allowed, incarnations, call };
}

