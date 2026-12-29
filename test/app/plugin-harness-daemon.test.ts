import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { StatusReport } from "../../src/app/daemon";
import { bundledPlugins } from "../../src/app/plugins";
import type { HouseView } from "../../src/app/web-views";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { echoBundled } from "../plugins/fixture-harness";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * A plugin's harness in the daemon (p6-design.md §2.7, §6.1, P6.5a): a bot on the fixture harness Echo is placed and
 * launched while its plugin is on, with its environment and its key's placeholder; turned off, it is unavailable,
 * needing the plugin, its VM stopped and kept, its chat told once, its fields opaque (another bot's edit saves); on again, it runs as before,
 * and the bot on core's harness runs throughout. Nothing real: a fake runtime, no VM booted.
 */

const COUSIN = "cousin";

/** An Echo key, written into household.yaml by hand (a key of a plugin harness's provider: the CLI and the admin write Anthropic's and OpenAI's until the harnesses move). */
const echoKey = (file: string) => writeFileSync(file, readFileSync(file, "utf8").replace("keys:\n", "keys:\n  echo: {provider: echo, value: echo-k-0123456789}\n"));
const COUSIN_VM = `household.${FIXTURE.house}.${COUSIN}`;
const SIBLING_VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;

test("a bot on a plugin's harness runs while the plugin is on; off, it needs the plugin, its VM stopped and kept and its fields opaque; on again, it runs", async () => {
  const f = await householdFixture();
  // What both harnesses read of their VMs: core's fake harness wants READY, Echo its status.
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false, input: "", screen: "READY" });
  echoKey(f.paths.configFile);
  await f.config.addPet(FIXTURE.house, COUSIN, { title: "Cousin", agent: "echo-harness", key: "echo", model: "echo-2", mode: "free", settings: { voice: "loud" } });
  const bundled = [...bundledPlugins(), echoBundled()];
  const status = async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!;
  let daemon = await f.start({ plugins: { bundled } });
  try {
    await waitFor(() => f.runtime.containers.get(COUSIN_VM)?.state === "running", 5000);
    const env = f.runtime.containers.get(COUSIN_VM)!.env!;
    expect(env).toMatchObject({ HOUSEHOLD_MODEL: "echo-2", ECHO_MODE: "free", ECHO_VOICE: "loud", ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder" });
    // Its key's value never reaches its VM: only the placeholder its kind declares.
    expect(JSON.stringify(env)).not.toContain("echo-k-0123456789");
    expect(f.runtime.calls).toContain("build household-agent-echo-harness");
    expect((await status()).plugins ?? []).toEqual([]);

    // Turned off: the bot needs the plugin, its VM stopped and kept; the bot on core's harness runs on.
    await f.config.setPlugin("echo", { enabled: false });
    await f.reload();
    const off = await status();
    expect(off.state).toBe("running");
    expect((off.unavailable ?? []).map(({ pet, needs, reason }) => `${pet}: ${needs}: ${reason}`)).toEqual([`${COUSIN}: plugin: harness echo-harness is plugin Echo's, which is off: turn it on (Settings → Plugins, or \`house plugin enable echo\`)`]);
    expect(f.runtime.containers.get(COUSIN_VM)?.state).toBe("stopped");
    expect(f.runtime.containers.get(SIBLING_VM)?.state).toBe("running");
    // Its chat told once that its harness was turned off (p6-design.md §4.9); the bot on core's harness told nothing.
    const told = "🤖 Cousin is unavailable: its harness, <b>Echo</b>, was turned off in Household. Messages to it wait.";
    const offNotices = (pet: string) => f.read((store) => ((store as unknown as { db: Database }).db.query("SELECT text FROM chat_messages WHERE house = ? AND pet = ? AND json_extract(sender, '$.kind') = 'household'").all(FIXTURE.house, pet) as { text: string }[]).map((row) => row.text).filter((text) => text.includes("was turned off in Household")));
    await waitFor(() => offNotices(COUSIN).length === 1, 5000);
    await f.reload();
    expect([offNotices(COUSIN), offNotices(FIXTURE.bot)]).toEqual([[told], []]);
    // QA280 m1: sent as the HTML it is (its name in bold), never as text showing its tags.
    const offFormats = (pet: string) => f.read((store) => ((store as unknown as { db: Database }).db.query("SELECT json_extract(look, '$.format') AS format FROM chat_messages WHERE house = ? AND pet = ? AND text LIKE '%was turned off in Household%'").all(FIXTURE.house, pet) as { format: string | null }[]).map((row) => row.format));
    expect(offFormats(COUSIN)).toEqual(["html"]);
    const view = (await f.api("GET", `/api/houses/${FIXTURE.house}`))!.body as HouseView;
    expect(view.pets.find((pet) => pet.name === COUSIN)).toMatchObject({ state: "unavailable", availability: { needs: "plugin" } });
    // Its fields stay editable while off (the config check leaves them unjudged: plugin-harness.test.ts), and another bot's edit applies.
    await f.config.updatePet(FIXTURE.house, COUSIN, { model: "echo-9" });
    await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { title: "Sibling the second" });
    await f.reload();
    expect(f.runtime.containers.get(COUSIN_VM)?.state).toBe("stopped");
    // Across a restart with it off: still unavailable, nothing of it removed.
    await daemon.stop();
    daemon = await f.start({ plugins: { bundled } });
    expect((await status()).unavailable?.map(({ pet, needs }) => `${pet}: ${needs}`)).toEqual([`${COUSIN}: plugin`]);
    expect(f.runtime.containers.get(COUSIN_VM)?.state).toBe("stopped");
    // A start that finds it off tells nothing new.
    await f.reload();
    expect(offNotices(COUSIN)).toEqual([told]);

    // On again: placed and running, on the model it now has (its own judging it as usual).
    await f.config.setPlugin("echo", { enabled: true });
    await f.reload();
    await waitFor(() => f.runtime.containers.get(COUSIN_VM)?.state === "running", 5000);
    expect((await status()).unavailable ?? []).toEqual([]);
    expect(f.runtime.containers.get(COUSIN_VM)!.env).toMatchObject({ HOUSEHOLD_MODEL: "echo-9", ECHO_MODE: "free" });
    expect(f.runtime.containers.get(SIBLING_VM)?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a plugin harness whose environment sets what it may not is degraded, and nothing is launched for its bot; the other bots run", async () => {
  const f = await householdFixture();
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false, input: "", screen: "READY" });
  echoKey(f.paths.configFile);
  await f.config.addPet(FIXTURE.house, COUSIN, { title: "Cousin", agent: "echo-harness", key: "echo" });
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled({ launchEnv: { HTTPS_PROXY: "http://elsewhere:3128" } })] } });
  try {
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.plugins).toEqual([{ id: "echo", label: "Echo", state: "degraded", reason: "its environment sets HTTPS_PROXY, and where its bots' traffic goes is Household's alone (through its gateway)" }]);
    expect(f.runtime.containers.has(COUSIN_VM)).toBe(false);
    expect(f.runtime.specs.some((spec) => spec.name === COUSIN_VM)).toBe(false);
    expect(f.runtime.containers.get(SIBLING_VM)?.state).toBe("running");
    expect(f.lines.some((line) => line.includes("harness echo-harness (plugin Echo): its environment sets HTTPS_PROXY") && !line.includes("elsewhere"))).toBe(true);
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a plugin harness whose launch environment names a variable its manifest doesn't list is degraded, and nothing is launched for its bot; the other bots run", async () => {
  const f = await householdFixture();
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false, input: "", screen: "READY" });
  echoKey(f.paths.configFile);
  await f.config.addPet(FIXTURE.house, COUSIN, { title: "Cousin", agent: "echo-harness", key: "echo" });
  // Its probe at activation never sees it (a launch has instructions): only the launch's own check can.
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled({ launchEnv: { ECHO_UNLISTED: "x" } })] } });
  try {
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.plugins).toEqual([{ id: "echo", label: "Echo", state: "degraded", reason: "its environment sets ECHO_UNLISTED, which its manifest doesn't list (provides.harnesses[].envNames)" }]);
    expect(f.runtime.specs.some((spec) => spec.name === COUSIN_VM)).toBe(false);
    expect(f.runtime.containers.get(SIBLING_VM)?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("a plugin harness whose key kind holds a literal shaped like a key of core's harnesses fails at describe; the other bots run", async () => {
  const f = await householdFixture();
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false, input: "", screen: "READY" });
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled({ describe: (described) => ({ ...described, keys: [{ ...described.keys[0]!, env: { ECHO_KEY_PLACEHOLDER: "echo-k-household-placeholder", ECHO_MODE_X: "sk-ant-api03-abc" } }] }) })] } });
  try {
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.plugins).toEqual([{ id: "echo", label: "Echo", state: "failed", reason: expect.stringContaining("its key kind 1: its env's ECHO_MODE_X looks like a key or a token, which a fixed literal may not") }]);
    expect(f.runtime.containers.get(SIBLING_VM)?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 30_000);

test("with its plugin off, a bot added on the harness, or another switched to it, leaves the off bot's lines in household.yaml as they were", async () => {
  const f = await householdFixture();
  f.runtime.output = () => JSON.stringify({ ready: true, busy: false, dialog: false, input: "", screen: "READY" });
  echoKey(f.paths.configFile);
  await f.config.addPet(FIXTURE.house, COUSIN, { title: "Cousin", agent: "echo-harness", key: "echo", model: "echo-2", mode: "free", settings: { voice: "loud" } });
  await f.config.setPlugin("echo", { enabled: false });
  /** The cousin's block in household.yaml, as written. */
  const block = () => /\n( +)cousin:\n(?:\1 +.*\n)+/.exec(readFileSync(f.paths.configFile, "utf8"))![0];
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled()] } });
  try {
    const before = block();
    expect(before).toContain("model: echo-2");
    expect((await f.api("POST", `/api/houses/${FIXTURE.house}/pets`, { name: "newcomer", title: "Newcomer", agent: "echo-harness", key: "echo" }))!.status).toBe(201);
    expect((await f.api("PATCH", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}`, { agent: "echo-harness", key: "echo" }))!.status).toBe(200);
    await f.reload();
    expect(block()).toBe(before);
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect((status.unavailable ?? []).map(({ pet, needs }) => `${pet}: ${needs}`).sort()).toEqual([`${COUSIN}: plugin`, "newcomer: plugin", `${FIXTURE.bot}: plugin`, `${FIXTURE.worker}: plugin`].sort());
  } finally {
    await daemon.stop();
  }
}, 30_000);
