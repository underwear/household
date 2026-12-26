import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { StatusReport } from "../../src/app/daemon";
import { bundledPlugins } from "../../src/app/plugins";
import type { HouseView } from "../../src/app/web-views";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { EchoVm, echoBundled } from "../plugins/fixture-harness";
import { FAKE_HARNESS, FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";

/*
 * The step-6 gate row "stray rejection in a driver" (p6-design.md §2.10, §9, P6.5b), on the fixture harness Echo: the
 * fixture's bot runs on it. Errors nothing handled from its code (as the process's guard hands them to the daemon) only
 * degrade it, and the bot works on; five within ten minutes fail it, and the bot is kept as it is: its VM neither
 * stopped nor relaunched, a config edit to it not applied, what reaches it waiting, its chat told once. Turned on again,
 * its VM is adopted as it runs, and the bot is looked at (a dialog on screen, at work) before what waited is typed, once.
 * A bot on another harness runs throughout. Nothing real: a fake runtime, the Echo agent a fake in memory.
 */

const VM = `household.${FIXTURE.house}.${FIXTURE.bot}`;
const COUSIN = "cousin", COUSIN_VM = `household.${FIXTURE.house}.${COUSIN}`;

/** An Echo key, written into household.yaml by hand (a key of a plugin harness's provider). */
const echoKey = (file: string) => writeFileSync(file, readFileSync(file, "utf8").replace("keys:\n", "keys:\n  echo: {provider: echo, value: echo-k-0123456789}\n"));

/** The fake runtime with the bot's VM running Echo: its commands go to `vm`, the others' as the fixture has them. */
function withEcho(f: HouseholdFixture, vm: EchoVm): void {
  const plain = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (container !== VM || command[0] !== "echo") return plain(container, command, stdin, timeoutMs, still, options);
    f.runtime.execs.push(`${container}: ${command.join(" ")}`);
    return vm.exec(command, stdin, still);
  };
}

test("a harness plugin's stray errors degrade it and its bot works on; its breaker keeps the bot as it is, held and told once; turned on again it is adopted, looked at, and what waited goes once", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const vm = new EchoVm();
  withEcho(f, vm);
  echoKey(f.paths.configFile);
  await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { agent: "echo-harness", key: "echo" });
  await f.config.addPet(FIXTURE.house, COUSIN, { title: "Cousin", agent: FAKE_HARNESS, key: "fake" });
  const status = async () => (await callControl<StatusReport>(f.paths.socket, "/status"))!;
  /** The status once `check` holds of it (asked again until then, within `ms`). */
  const statusWhen = async (check: (report: StatusReport) => boolean, ms = 5000) => {
    const deadline = Date.now() + ms;
    for (let report = await status(); ; report = await status()) {
      if (check(report)) return report;
      if (Date.now() > deadline) throw new Error(`status never came to it: ${JSON.stringify(report.keptBots ?? [])}`);
      await Bun.sleep(20);
    }
  };
  const send = (pet: string, text: string) => callControl<{ queued?: number; waiting?: boolean }>(f.paths.socket, "/send", { house: FIXTURE.house, pet, text });
  const echoPlugin = async () => (await status()).plugins?.find((each) => each.id === "echo");
  /** What the runtime was told to do to the bot's VM (made, started, stopped, its launch changed), after `from`. */
  const lifecycle = (from: number) => f.runtime.calls.slice(from).filter((call) => call.endsWith(` ${VM}`) && !call.startsWith("label "));
  const told = () => f.channel!.calls.filter((call) => call.includes("isn't answering"));
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), echoBundled()] } });
  try {
    await waitFor(() => f.runtime.containers.get(VM)?.state === "running" && f.runtime.containers.get(COUSIN_VM)?.state === "running", 5000);
    await waitFor(() => vm.submitted.some((text) => text.includes("queued before the start")), 5000);
    vm.busy = false;

    // Four errors nothing handled: degraded, and it works on (what is sent to it is typed and submitted).
    for (let stray = 1; stray <= 4; stray++) daemon.strayError("echo", `ref${stray}`);
    await waitFor(() => vm.submitted.length > 0 && (f.lines.filter((line) => line.includes("it works on, with errors")).length === 4), 5000);
    expect(await echoPlugin()).toMatchObject({ state: "degraded", reason: "an error nothing handled came from its code (ref ref4)" });
    await send(FIXTURE.bot, "still with us?");
    await waitFor(() => vm.submitted.some((text) => text.includes("still with us?")), 5000);
    vm.busy = false;
    expect((await status()).keptBots ?? []).toEqual([]);

    // The fifth: failed, and a reload keeps the bot as it is.
    const calls = f.runtime.calls.length;
    daemon.strayError("echo", "ref5");
    const report = await statusWhen((each) => (each.keptBots?.length ?? 0) > 0);
    // Its sideworker runs on the same harness (its bot's): kept with it.
    const why = "its harness, Echo, is not working (5 errors nothing handled came from its code within 10 minutes (the last: ref ref5); turn it on again to try it once more)";
    expect(report.keptBots).toEqual([{ house: FIXTURE.house, pet: FIXTURE.bot, reason: why }, { house: FIXTURE.house, pet: FIXTURE.worker, reason: why }]);
    expect(report.plugins?.find((each) => each.id === "echo")).toMatchObject({ state: "failed" });
    expect(report.unavailable ?? []).toEqual([]);
    // Its VM as it was: not stopped, not relaunched; the cousin runs on.
    expect(f.runtime.containers.get(VM)?.state).toBe("running");
    expect(lifecycle(calls)).toEqual([]);
    expect(f.runtime.containers.get(COUSIN_VM)?.state).toBe("running");
    // Its chat told once; the admin says why.
    await waitFor(() => told().length === 1, 5000);
    expect(told()[0]).toContain("Sibling isn't answering: its harness, <b>Echo</b>, is not working. Messages to it wait.");
    const view = (await f.api("GET", `/api/houses/${FIXTURE.house}`))!.body as HouseView;
    expect(view.pets.find((pet) => pet.name === FIXTURE.bot)?.availability).toMatchObject({ state: "kept", needs: "plugin" });

    // What reaches it waits; nothing is typed into its VM.
    const typed = vm.submitted.length;
    expect(await send(FIXTURE.bot, "when you are back")).toMatchObject({ queued: 1 });
    // A config edit to it is not applied (no relaunch); another reload tells nobody again.
    await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { model: "echo-2" });
    await f.reload();
    expect(lifecycle(calls)).toEqual([]);
    expect(f.runtime.containers.get(VM)?.env?.HOUSEHOLD_MODEL).toBe("echo-1");
    await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { model: "echo-1" });
    await f.reload();
    expect(told()).toHaveLength(1);
    expect(vm.submitted.length).toBe(typed);

    // Turned on again: its VM adopted as it runs. A dialog is on its screen, and then it is at work: nothing typed.
    vm.dialog = { question: "Allow this?", options: [{ key: "1", label: "Yes" }, { key: "2", label: "No" }] };
    const looks = vm.calls.length;
    expect((await f.api("POST", "/api/plugins/echo/enable"))!.status).toBe(200);
    expect((await statusWhen((each) => !each.keptBots)).plugins?.find((each) => each.id === "echo")).toBeUndefined();
    await waitFor(() => vm.calls.slice(looks).filter(({ command }) => command[1] === "status").length >= 2, 5000);
    expect(vm.submitted.length).toBe(typed);
    expect(lifecycle(calls)).toEqual([]);
    // Answered in its terminal; at work now: still nothing typed (it is looked at again a few seconds later).
    vm.dialog = undefined;
    vm.busy = true;
    const busyLooks = vm.calls.length;
    await waitFor(() => vm.calls.slice(busyLooks).filter(({ command }) => command[1] === "status").length >= 2, 15_000);
    expect(vm.submitted.length).toBe(typed);
    // Idle with no dialog: what waited goes, once.
    vm.busy = false;
    await waitFor(() => vm.submitted.some((text) => text.includes("when you are back")), 15_000);
    expect(vm.submitted.filter((text) => text.includes("when you are back"))).toHaveLength(1);
    expect(lifecycle(calls)).toEqual([]);
    expect(f.runtime.containers.get(VM)?.state).toBe("running");
  } finally {
    await daemon.stop();
  }
}, 60_000);
