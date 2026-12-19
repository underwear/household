import { MICROSANDBOX_VERSION } from "../infra/microsandbox-runtime";
import { statSync } from "node:fs";
import { channelName, platformOf } from "../core/channels";
import { sameOwner, type Household } from "../core/household";
import type { ConfigStore } from "../infra/config-store";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { placePets, type Agents, type PlacedPet } from "./agents";
import type { MessengerSetup } from "./channel-fields";
import { assertOwners, knownChannelKinds } from "./kinds";
import type { StatusReport } from "./daemon";
import { keptVmLine } from "./deletions";
import { IMAGE_REGISTRY } from "./agent-images";
import { agentImage } from "./pet-plane";
import { VERSION } from "./version";
import { msbCommand } from "../infra/release";

/** One line of `house doctor`. */
export interface Finding {
  ok: boolean;
  text: string;
  /** Worth a look, not a failure (the check still counts as passed). */
  warning?: true;
}

export interface DoctorDeps {
  paths: Paths;
  config: ConfigStore;
  agents: Agents;
  /** Runs a command: its stdout, or why it failed in `stderr`. */
  run: (command: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  /** Asks the messengers about the configured bots. */
  messengers: Pick<MessengerSetup, "checkBots">;
  /** The released image of an agent's build context, or undefined when it is built here; all are built here when absent. */
  released?: (tag: string, contextDir: string) => Promise<string | undefined>;
}

const firstLine = (text: string) => text.split("\n")[0]!.trim();

/**
 * Checks what Household needs, in plain words: Docker (only to build images the release does not publish), openssl, the config (only its owner may read it: it holds
 * the keys and bot tokens; each pet has a key), each configured bot with its messenger (the only network calls), the daemon.
 */
export async function doctor({ paths, config, agents, run, messengers, released }: DoctorDeps): Promise<Finding[]> {
  const findings: Finding[] = [];
  const built: string[] = [];
  for (const agent of agents.values()) if (!(await released?.(agentImage(agent), agent.imageContext))) built.push(agent.name);
  if (built.length === 0) findings.push({ ok: true, text: `images: release v${VERSION} from ${IMAGE_REGISTRY}, no Docker needed` });
  else {
    const docker = await run(["docker", "info", "--format", "{{.OperatingSystem}}, Docker {{.ServerVersion}}"]);
    findings.push(
      docker.ok
        ? { ok: true, text: `docker: ${docker.stdout}` }
        : { ok: false, text: `docker: not reachable (${firstLine(docker.stderr)}); start OrbStack (or Docker)` },
    );
  }
  const msb = await run([msbCommand(), "--version"]);
  const expected = `msb ${MICROSANDBOX_VERSION}`;
  if (!msb.ok || msb.stdout.trim() !== expected) findings.push({ ok: false, text: `microsandbox: requires ${MICROSANDBOX_VERSION}; install the pinned runtime` });
  else {
    const ready = await run([msbCommand(), "doctor"]);
    findings.push(ready.ok ? { ok: true, text: `microsandbox: ${MICROSANDBOX_VERSION}, virtualization ready` } : { ok: false, text: "microsandbox: virtualization unavailable; run msb doctor (Linux requires /dev/kvm)" });
  }
  const python = await run(["python3", "--version"]);
  findings.push({ ok: python.ok, text: python.ok ? "python3: file helpers ready (skills, instructions, inbox)" : "python3: required for house skills, pet instructions and inbox files" });
  const openssl = await run(["openssl", "version"]);
  findings.push(
    openssl.ok
      ? { ok: true, text: `openssl: ${firstLine(openssl.stdout)}` }
      : { ok: false, text: "openssl: not found; Household makes its certificates with it, install it" },
  );

  const mode = (statSync(paths.configFile, { throwIfNoEntry: false })?.mode ?? 0) & 0o777;
  if (mode & 0o077) findings.push({ ok: false, text: `config: others can read it (mode ${mode.toString(8)}), and it holds keys and bot tokens; chmod 600 ${paths.configFile}` });
  let household: Household | undefined;
  try {
    household = await config.load();
    const pets = placePets(agents, household, knownChannelKinds());
    assertOwners(household.houses); // an owner the config names wrong is a config error
    const houses = household.houses.map((house) => house.name).join(", ") || "none";
    findings.push({ ok: true, text: `config: valid, houses: ${houses}, pets: ${pets.length} (${paths.configFile})` });
    for (const house of household.houses) {
      for (const channel of house.channels) {
        const platform = platformOf(knownChannelKinds(), channel.kind);
        if ((channel.kind !== "telegram-private" && channel.kind !== "telegram-dm") || !platform || house.people.owners.some((owner) => sameOwner(owner, { platform, id: channel.chat }))) continue;
        const text = `channel ${channelName(knownChannelKinds(), channel)} of house ${house.name}: its chat ${channel.chat} is not among the owners, so its person is a guest there (\`house owner add ${house.name} ${platform} ${channel.chat}\` if they are yours)`;
        findings.push({ ok: true, warning: true, text });
      }
    }
    for (const { key, kind, pets: users } of keyUsers(pets)) findings.push({ ok: true, text: `key ${key} (${kind}): pets ${users.join(", ")}` });
    findings.push(...await messengers.checkBots(household.houses));
  } catch (error) {
    findings.push({ ok: false, text: `config: ${(error as Error).message}` });
  }

  try {
    const status = await callControl<StatusReport>(paths.socket, "/status");
    findings.push(
      status
        ? { ok: true, text: `daemon: ${status.state}, ${status.pets.length} pets` }
        : { ok: true, text: "daemon: not running; start it with `house start`" },
    );
    if (status) findings.push(...vmFindings(status));
  } catch (error) {
    findings.push({ ok: false, text: `daemon: does not answer properly (${(error as Error).message})` });
  }
  return findings;
}

/**
 * What the daemon keeps that the config no longer has: a bot's VM stopped and kept since it left the config (by hand),
 * a deletion not carried out yet or skipped, and records of what to delete it cannot read. Warnings: the owner decides.
 */
export function vmFindings(status: Pick<StatusReport, "kept" | "deletionRecords">): Finding[] {
  const records = status.deletionRecords;
  return [
    ...(status.kept ?? []).map((vm): Finding => ({ ok: true, warning: true, text: keptVmLine(vm) })),
    ...(records?.broken ? [{ ok: false, text: "the records of what to delete cannot be read: nothing is deleted, and no bot can be removed, until they are restored from a backup (house export keeps them)" }] : []),
    ...(records && !records.broken && records.entries ? [{ ok: true, warning: true as const, text: `${records.entries} record(s) of what to delete cannot be read: kept as they are; nothing is deleted for them` }] : []),
  ];
}

/** The keys the pets run on, each with its pets. */
function keyUsers(pets: PlacedPet[]): { key: string; kind: string; pets: string[] }[] {
  const users = new Map<string, { kind: string; pets: string[] }>();
  for (const { house, pet, key, keyUse } of pets) {
    const entry = users.get(key) ?? users.set(key, { kind: keyUse.kind, pets: [] }).get(key)!;
    entry.pets.push(`${house}/${pet}`);
  }
  return [...users].map(([key, entry]) => ({ key, ...entry }));
}
