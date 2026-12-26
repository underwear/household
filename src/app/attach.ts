import { HouseholdError } from "../core/errors";
import { findHouse } from "../core/household";
import { householdConfig } from "./kinds";
import { askDaemonMicrosandbox, microvmRuntime } from "./runtime-services";
import type { Paths } from "../infra/paths";
import { DEFAULT_AGENT, knownAgents, offHarness } from "./agents";
import { readBundled } from "./bundled-kinds";
import { petContainer } from "../core/names";
import { notWorking } from "../core/plugin-manifest";
import { callControl } from "../infra/control-socket";
import { z } from "zod";

/** What `attach` reads of the daemon's `/api/me`: each harness's attach command (a fixed list of words). */
const ME = z.object({ agents: z.array(z.object({ name: z.string(), attach: z.array(z.string().max(200)).min(1).max(16).optional() })) });

/**
 * The command that puts a person into a session of harness `name`: core's adapter's, or that of a bundled plugin's
 * harness the config has on (what it describes: static, a bundled plugin's own code). Why not, in the owner's words.
 */
async function attachOf(paths: Paths, running: boolean, name: string, sections: Readonly<Record<string, unknown>> | undefined): Promise<readonly string[] | { problem: string }> {
  const agents = knownAgents();
  const core = agents.get(name);
  if (core) return core.attach ?? { problem: `harness '${name}' has no interactive session` };
  // A running daemon knows the plugin harness that runs now (a local one in place of a bundled one included).
  if (running) {
    const answer = await callControl<{ status: number; body: unknown }>(paths.socket, "/api", { method: "GET", path: "/api/me" }).catch(() => undefined);
    const me = ME.safeParse(answer?.body);
    const live = me.success ? me.data.agents.find((agent) => agent.name === name) : undefined;
    if (live) return live.attach ?? { problem: `harness '${name}' has no interactive session` };
  }
  const read = await readBundled(sections);
  const plugin = read.find((each) => each.on && each.described?.harnesses?.some((harness) => harness.name === name));
  const attach: unknown = plugin?.described?.harnesses?.find((harness) => harness.name === name)?.attach;
  if (plugin) return Array.isArray(attach) && attach.length > 0 && attach.length <= 16 && attach.every((part) => typeof part === "string") ? attach as string[] : { problem: `harness '${name}' has no interactive session` };
  const off = offHarness(agents, name);
  const failed = off ? read.find((each) => each.id === off.plugin && each.failed) : undefined;
  if (off) return { problem: `harness ${name} is plugin ${off.pluginLabel}'s, which is ${failed ? notWorking(failed.problem) : "off"}: its bots don't run, so there is no session to attach to` };
  return { problem: `unknown harness '${name}'` };
}

/** `house pet attach`: puts the caller's terminal into the pet's agent session. Resolves to the exit code. */
export async function attachPet(paths: Paths, houseName: string, petName: string): Promise<number> {
  // A fenced daemon, or one that cannot say: refused. A running one: its validated storage. None: a snapshot of its own.
  const daemon = await askDaemonMicrosandbox(paths);
  const household = await householdConfig(paths.configFile).load();
  const house = findHouse(household, houseName);
  if (!house) throw new HouseholdError(`unknown workspace '${houseName}'`);
  const pet = house.pets.find((candidate) => candidate.name === petName);
  if (!pet) throw new HouseholdError(`unknown bot '${petName}' in workspace '${houseName}'`);
  const attach = await attachOf(paths, daemon.running, pet.agent ?? DEFAULT_AGENT, household.plugins);
  if ("problem" in attach) throw new HouseholdError(`bot ${houseName}/${petName}: ${attach.problem}`);
  const runtime = microvmRuntime(paths, daemon.running ? daemon.pin : undefined);
  const container = petContainer(houseName, petName);
  if (!(await runtime.isRunning(container))) {
    throw new HouseholdError(`bot ${houseName}/${petName} is not running; start it with \`house start\``);
  }
  return runtime.attach(container, [...attach]);
}
