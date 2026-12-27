import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { StatusReport } from "../../src/app/daemon";
import { BUILTIN_SKILLS, GUEST_BUILTIN_SKILLS, guestSkillsRoot } from "../../src/infra/house-skills";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { FAKE_HARNESS, FIXTURE, fakeHarness, householdFixture } from "./household-fixture";

/*
 * The skills bots' VMs get, in a running Household (p5-design.md §3.1, §9 guest-skills rows): the folder core builds of
 * its own skills and its active plugins' (memory's `household-memory`), mounted read-only where the built-in skills
 * were, only that folder; a plugin turned off takes its skill out of it; a folder that can't be made never fails the
 * start: VMs mount Household's own skills, and status says why.
 */

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;

async function fixture() {
  const f = await householdFixture({ houseSkills: true });
  // A harness with a skills directory: its VM gets the skills mounts.
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), skillsDirectory: ".claude/skills" });
  f.runtime.output = () => "READY";
  return f;
}
const skillsMount = (f: Awaited<ReturnType<typeof fixture>>) => f.runtime.specs.filter((spec) => spec.name === VM).at(-1)?.mounts?.find((mount) => mount.target === GUEST_BUILTIN_SKILLS);
const listed = async (f: Awaited<ReturnType<typeof fixture>>) => ((await f.api("GET", "/api/builtin-skills"))!.body as { name: string; plugin?: { id: string; label: string } }[]);

test("the start builds the folder before placing the bot: Household's skills and memory's, mounted read-only (that folder alone); memory off takes its skill out", async () => {
  const f = await fixture();
  const daemon = await f.start();
  try {
    await waitFor(() => skillsMount(f) !== undefined, 5000);
    const root = guestSkillsRoot(f.paths.stateDir);
    // The VM made by the start's first reload already mounts the built folder.
    expect(skillsMount(f)).toEqual({ type: "bind", source: root, target: GUEST_BUILTIN_SKILLS, readOnly: true });
    // No mount of the state folder around it, writable or not.
    const mounts = f.runtime.specs.filter((spec) => spec.name === VM).at(-1)!.mounts!;
    expect(mounts.filter((mount) => "source" in mount && (mount.source === f.paths.stateDir || mount.source === join(f.paths.stateDir, "guest")))).toEqual([]);
    const core = readdirSync(BUILTIN_SKILLS).filter((name) => name.startsWith("household-"));
    expect(core).not.toContain("household-memory"); // it moved into the memory plugin
    expect(core).not.toContain("household-preview"); // it moved into the HTTP previews plugin (P5.10)
    expect(core).not.toContain("household-schedule"); // and this one into the scheduled tasks plugin (P5.4, its legacy name)
    expect(core).not.toContain("household-telegram-widgets"); // and this one into the Telegram plugin (P5.7), with its assets
    expect(readdirSync(root).sort()).toEqual([...core, "household-memory", "household-preview", "household-schedule", "household-telegram-widgets"].sort());
    expect(readdirSync(join(root, "household-telegram-widgets", "assets"))).toEqual(["selector.html"]);
    expect((await listed(f)).find((skill) => skill.name === "household-telegram-widgets")?.plugin).toEqual({ id: "telegram", label: "Telegram" });
    expect((await listed(f)).find((skill) => skill.name === "household-memory")?.plugin).toEqual({ id: "memory", label: "Memory" });
    expect((await listed(f)).find((skill) => skill.name === "household-preview")?.plugin).toEqual({ id: "preview", label: "HTTP previews" });
    expect((await listed(f)).find((skill) => skill.name === "household-schedule")?.plugin).toEqual({ id: "cron", label: "Scheduled tasks" });
    expect((await listed(f)).filter((skill) => skill.plugin).map((skill) => skill.name).sort()).toEqual(["household-memory", "household-preview", "household-schedule", "household-telegram-widgets"]);
    expect((await callControl<StatusReport>(f.paths.socket, "/status"))!.degraded).toBeUndefined();
    // Memory turned off: its skill leaves the folder (a VM sees that at its next start); Household's own stay.
    expect((await f.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
    expect(readdirSync(root).filter((name) => !name.startsWith(".")).sort()).toEqual([...core, "household-preview", "household-schedule", "household-telegram-widgets"].sort()); // its copy aside until the next build
    expect((await listed(f)).map((skill) => skill.name)).not.toContain("household-memory");
    expect((await f.api("POST", "/api/plugins/memory/enable", {}))!.status).toBe(200);
    await waitFor(() => readdirSync(root).includes("household-memory"), 5000);
    // Scheduled tasks turned off: household-schedule leaves the folder the same way (p5-design.md §9, guest skills).
    expect((await f.api("POST", "/api/plugins/cron/disable", {}))!.status).toBe(200);
    expect(readdirSync(root).filter((name) => !name.startsWith("."))).not.toContain("household-schedule");
    expect((await listed(f)).map((skill) => skill.name)).not.toContain("household-schedule");
    // Telegram turned off: its widgets' skill leaves with it (P5.7); turned on, it is back, its assets with it.
    expect((await f.api("POST", "/api/plugins/telegram/disable", {}))!.status).toBe(200);
    expect(readdirSync(root).filter((name) => !name.startsWith("."))).not.toContain("household-telegram-widgets");
    expect((await f.api("POST", "/api/plugins/telegram/enable", {}))!.status).toBe(200);
    await waitFor(() => readdirSync(root).includes("household-telegram-widgets"), 5000);
    expect(readdirSync(join(root, "household-telegram-widgets", "assets"))).toEqual(["selector.html"]);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("the folder can't be made: the start succeeds, the bot's VM mounts Household's own skills, and status says why", async () => {
  const f = await fixture();
  writeFileSync(join(f.paths.stateDir, "guest"), "in the way"); // as a full disk or a folder Household may not write would
  const daemon = await f.start();
  try {
    await waitFor(() => skillsMount(f) !== undefined, 5000);
    expect(skillsMount(f)).toEqual({ type: "bind", source: BUILTIN_SKILLS, target: GUEST_BUILTIN_SKILLS, readOnly: true });
    const report = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(report.state).toBe("running");
    expect(report.degraded).toEqual([{ what: "bots' built-in skills", reason: "their folder could not be built, so VMs get Household's own skills only: plugins' skills are missing" }]);
    expect(f.lines.some((line) => line.includes("skills: the folder could not be made"))).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a folder already there that can't be written: the start succeeds, the bot's VM mounts Household's own skills, and status says why", async () => {
  if (process.getuid?.() === 0) return; // root writes anyway
  const f = await fixture();
  const root = guestSkillsRoot(f.paths.stateDir);
  mkdirSync(root, { recursive: true });
  chmodSync(root, 0o500);
  try {
    const daemon = await f.start();
    try {
      await waitFor(() => skillsMount(f) !== undefined, 5000);
      expect(skillsMount(f)).toEqual({ type: "bind", source: BUILTIN_SKILLS, target: GUEST_BUILTIN_SKILLS, readOnly: true });
      expect(readdirSync(root)).toEqual([]);
      const report = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      expect(report.state).toBe("running");
      expect(report.degraded).toEqual([{ what: "bots' built-in skills", reason: "their folder could not be built, so VMs get Household's own skills only: plugins' skills are missing" }]);
      expect(f.lines.some((line) => line.includes("skills: the folder can't be used: Household's own skill"))).toBe(true);
      expect((await listed(f)).map((skill) => skill.name)).not.toContain("household-memory");
    } finally {
      await daemon.stop();
    }
  } finally { chmodSync(root, 0o755); }
}, 60_000);
