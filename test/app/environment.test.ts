import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { petEnvironment } from "../../src/app/environment";
import { agentRoutes, chatTools, environmentTools } from "../../src/app/agent-routes";
import { PROFILES } from "../../src/core/agent-profile";
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

function fixture() {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "keys:\n  secret: {provider: anthropic, value: private-secret}\nhouses:\n  work:\n    network: {allow: []}\n    pets:\n      sibling: {key: secret}\n      other: {key: secret, environment: {setup: other-script}}\n");
  const config = new ConfigStore(path, knownChannelKinds, []);
  const calls: unknown[][] = [];
  const result = { status: "complete" as const, logPath: "/home/pet/environment/setup.log", statusPath: "/home/pet/environment/setup.status" };
  const environment = petEnvironment(config, {
    environmentSetupResult: (_h, _p, phase) => phase === "onStart" ? undefined : result,
    runEnvironmentSetup: async (...args) => { calls.push(args); return result; },
  }, (job) => job(), () => true);
  const routes = agentRoutes({ delivery: { onPayload: async () => ({}) }, profileOfCaller: () => PROFILES.bot, providers: [{ id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) }, { id: "environment", tools: () => environmentTools(environment) }] });
  const call = async (name: string, args: unknown = {}) => {
    const response = await routes({ house: "work", pet: "sibling" }, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    return (await response.json()).result;
  };
  return { path, config, environment, calls, result, call };
}

test("saved environment tools persist only the authenticated pet and run latest config without reload", async () => {
  const { config, path, calls, result, call } = fixture();
  const script = "#!/bin/bash\nprintf saved\\n\n";
  const before = JSON.parse((await call("environment_get")).content[0].text);
  expect(before).toEqual({ setup: null, onStart: null, lastRun: result, onStartLastRun: null });
  expect(JSON.stringify(before)).not.toContain("private-secret");
  expect((await call("environment_update", { setup: script })).isError).toBeUndefined();
  expect((await new ConfigStore(path, knownChannelKinds, []).load()).houses[0]!.pets[0]!.environment?.setup).toBe(script);
  await call("environment_setup");
  expect(calls).toEqual([["work", "sibling", script, "setup"]]);
  expect((await config.load()).houses[0]!.pets[1]!.environment?.setup).toBe("other-script");
  for (const args of [{ pet: "other" }, { house: "other" }, { path: "/tmp/else" }]) {
    expect((await call("environment_get", args)).isError).toBe(true);
    expect((await call("environment_update", { ...args, setup: "attack" })).isError).toBe(true);
  }
  for (const setup of [null, ""]) {
    await call("environment_update", { setup });
    expect(JSON.parse((await call("environment_get")).content[0].text).setup).toBeNull();
    await call("environment_setup");
    expect(calls.at(-1)).toEqual(["work", "sibling", undefined, "setup"]);
    await call("environment_update", { setup: script });
  }
});

test("saved environment rejects missing, malformed and oversized scripts", async () => {
  const { call } = fixture();
  for (const args of [{}, { setup: 1 }, { setup: "é".repeat(32769) }]) expect((await call("environment_update", args)).isError).toBe(true);
});

test("restart reads latest saved setup within the lifecycle queue and rejects pets no longer applied", async () => {
  const { config } = fixture();
  const calls: unknown[][] = [];
  let applied = true;
  let queued = 0;
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unexpected direct setup"); },
  }, async (job) => { queued++; return job(); }, () => applied, async (...args) => { calls.push(args); });
  await config.updatePetEnvironment("work", "sibling", { setup: "printf restart" });
  expect(await environment.restartEnvironment("work", "sibling")).toEqual({ setup: "printf restart", onStart: null, lastRun: null, onStartLastRun: null });
  expect(calls).toEqual([["work", "sibling", "printf restart", undefined]]);
  expect(queued).toBe(1);
  applied = false;
  await expect(environment.restartEnvironment("work", "sibling")).rejects.toThrow("no longer applied");
  await expect(environment.restartEnvironment("work", "missing")).rejects.toThrow("no longer configured");
  expect(calls).toHaveLength(1);
});

test("graceful restart waits outside lifecycle queue, rejects duplicates and releases delivery on failure", async () => {
  const { config } = fixture();
  let finish!: () => void;
  let entered = false;
  let queued = 0;
  let released = 0;
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unused"); },
  }, async job => { queued++; return job(); }, () => true,
  async () => { throw new Error("VM unavailable"); },
  async () => { entered = true; await new Promise<void>(r => { finish = r; }); return () => { released++; }; });
  const restart = environment.restartEnvironment("work", "sibling", "notify");
  while (!entered) await new Promise(r => setTimeout(r, 1));
  expect(queued).toBe(0);
  // While the harness saves its work, the bot reads as restarting (the admin, the CLI); not once it is over.
  expect([environment.isRestarting?.("work", "sibling"), environment.isRestarting?.("work", "other")]).toEqual([true, false]);
  // A second restart with notice is refused; Restart now supersedes the notice instead (its own test).
  await expect(environment.restartEnvironment("work", "sibling", "notify")).rejects.toThrow("already restarting");
  finish();
  await expect(restart).rejects.toThrow("VM unavailable");
  expect(environment.isRestarting?.("work", "sibling")).toBe(false);
  expect(released).toBe(1);
  expect(queued).toBe(1);
  await expect(environment.restartEnvironment("work", "sibling")).rejects.toThrow("VM unavailable");
});

test("soft disable notifies outside queue, blocks restart, then stops without starting and releases", async () => {
  const { config } = fixture();
  const calls: string[] = [];
  let finish!: () => void;
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unused"); },
  }, async job => { calls.push("queue"); return job(); }, () => true,
  async () => { calls.push("restart"); },
  async (_h,_p,action) => { calls.push(action!); await new Promise<void>(r=>{finish=r;}); return ()=>{calls.push("release");}; },
  async () => { calls.push("stop"); });
  const disabled = environment.disableEnvironment!("work","sibling","notify");
  while (!finish) await new Promise(r=>setTimeout(r,1));
  expect(calls).toEqual(["disable"]);
  await expect(environment.restartEnvironment("work","sibling")).rejects.toThrow("already restarting");
  finish(); await disabled;
  expect(calls).toEqual(["disable","stop","release"]);
  await environment.disableEnvironment!("work","sibling","now");
  expect(calls.at(-1)).toBe("stop");
});

test("onStart tools preserve setup, run only their phase and clear fields independently", async () => {
  const { call, config, calls } = fixture();
  await call("environment_update", { setup: "install", onStart: "start" });
  await call("environment_update", { onStart: "start latest" });
  expect((await config.load()).houses[0]!.pets[0]!.environment).toEqual({ setup: "install", onStart: "start latest" });
  await call("environment_on_start");
  expect(calls.at(-1)).toEqual(["work", "sibling", "start latest", "onStart"]);
  await call("environment_update", { setup: null });
  expect((await config.load()).houses[0]!.pets[0]!.environment).toEqual({ onStart: "start latest" });
  for (const args of [{ onStart: 42 }, { onStart: "\0" }, { onStart: "é".repeat(32769) }]) {
    expect((await call("environment_update", args)).isError).toBe(true);
  }
  expect((await call("environment_on_start", { pet: "other" })).isError).toBe(true);
});

test("workers read parent scripts and execute in their own VM without changing parent configuration", async () => {
  const { config } = fixture();
  await config.updatePetEnvironment("work", "sibling", { setup: "install-parent-tools", onStart: "start-services" });
  const ran: unknown[][] = [];
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async (...args) => { ran.push(args); return { status: "complete", logPath: "/home/worker/environment/setup.log", statusPath: "/home/worker/environment/setup.status" }; },
  }, job => job(), () => true, undefined, undefined, undefined, (_house, pet) => pet === "sw-test" ? "sibling" : pet);
  expect((await environment.getEnvironment("work", "sw-test")).setup).toBe("install-parent-tools");
  await environment.runEnvironmentSetup("work", "sw-test");
  await environment.runEnvironmentSetup("work", "sw-test", "onStart");
  expect(ran).toEqual([["work", "sw-test", "install-parent-tools", "setup"], ["work", "sw-test", "start-services", "onStart"]]);
  await expect(environment.updateEnvironment("work", "sw-test", { setup: "oops" })).rejects.toThrow("inherit");
  expect((await environment.getEnvironment("work", "sibling")).setup).toBe("install-parent-tools");
});

test("a notified restart runs only for the bot it was asked for: deleted (and another made under its name) during the notice, nothing restarts", async () => {
  const { config } = fixture();
  const restarted: unknown[][] = [];
  let current = "first";
  let noticed!: () => void;
  const notice = new Promise<void>((resolve) => { noticed = resolve; });
  let finish!: () => void;
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unused"); },
  }, async (job) => job(), () => true,
  async (...args) => { restarted.push(args); },
  async () => { noticed(); await new Promise<void>((resolve) => { finish = resolve; }); return () => {}; },
  undefined, undefined,
  () => { const asked = current; return { valid: () => current === asked }; });
  const restart = environment.restartEnvironment("work", "sibling", "notify");
  await notice;
  current = "second"; // the bot deleted and made again while it was being told
  finish();
  await expect(restart).rejects.toThrow("the bot was deleted (or another made under its name) while this waited");
  expect(restarted).toEqual([]);
});

test("a notified disable runs only for the bot it was asked for: deleted (and another made under its name) during the notice, nothing is disabled", async () => {
  const { config } = fixture();
  const disabled: unknown[][] = [];
  let current = "first";
  let noticed!: () => void;
  const notice = new Promise<void>((resolve) => { noticed = resolve; });
  let finish!: () => void;
  const environment = petEnvironment(config, {
    environmentSetupResult: () => undefined,
    runEnvironmentSetup: async () => { throw new Error("unused"); },
  }, async (job) => job(), () => true, async () => {},
  async () => { noticed(); await new Promise<void>((resolve) => { finish = resolve; }); return () => {}; },
  async (...args) => { disabled.push(args); }, undefined,
  () => { const asked = current; return { valid: () => current === asked }; });
  const disabling = environment.disableEnvironment!("work", "sibling", "notify");
  await notice;
  current = "second";
  finish();
  await expect(disabling).rejects.toThrow("while this waited: nothing was done");
  expect(disabled).toEqual([]);
});

test("while a restart waits on its notice, Restart now restarts at once and a stop stops: neither is refused as already restarting", async () => {
  for (const asked of ["now", "stop"] as const) {
    const { config } = fixture();
    const calls: string[] = [];
    let endWait!: () => void;
    let waiting = false;
    const environment = petEnvironment(config, {
      environmentSetupResult: () => undefined,
      runEnvironmentSetup: async () => { throw new Error("unused"); },
    }, async (job) => job(), () => true,
    async () => { calls.push("restart"); },
    // The harness is told to save its work; its notice's wait ends when it is done, or when it is ended.
    async () => { waiting = true; await new Promise<void>((resolve) => { endWait = resolve; }); return () => { calls.push("released"); }; },
    async () => { calls.push("disable"); }, undefined, undefined,
    () => { calls.push("notice ended"); endWait(); });
    const notified = environment.restartEnvironment("work", "sibling", "notify");
    while (!waiting) await new Promise((resolve) => setTimeout(resolve, 1));
    if (asked === "now") await environment.restartEnvironment("work", "sibling", "now");
    else await environment.disableEnvironment!("work", "sibling", "now");
    await notified;
    expect(calls).toEqual(asked === "now" ? ["notice ended", "restart", "released"] : ["notice ended", "released", "disable"]);
    expect(environment.isRestarting?.("work", "sibling")).toBe(false);
  }
});

test("Restart now and a stop asked while a restart with notice still reads the config take effect at once: no notice wait follows", async () => {
  for (const asked of ["now", "stop"] as const) {
    const { config } = fixture();
    const calls: string[] = [];
    // The config read the restart starts with is slow: the urgent action arrives during it.
    let readsLeft = 1, endRead!: () => void;
    const read = new Promise<void>((resolve) => { endRead = resolve; });
    const load = config.load.bind(config);
    config.load = async () => { if (readsLeft-- > 0) await read; return load(); };
    const environment = petEnvironment(config, {
      environmentSetupResult: () => undefined,
      runEnvironmentSetup: async () => { throw new Error("unused"); },
    }, async (job) => job(), () => true,
    async () => { calls.push("restart"); },
    async () => { calls.push("notice wait"); await new Promise(() => {}); return () => {}; }, // never ends by itself
    async () => { calls.push("disable"); }, undefined, undefined, () => { calls.push("notice ended"); });
    const notified = environment.restartEnvironment("work", "sibling", "notify");
    await Bun.sleep(5);
    const urgent = asked === "now" ? environment.restartEnvironment("work", "sibling", "now") : environment.disableEnvironment!("work", "sibling", "now");
    endRead();
    await urgent;
    await notified;
    expect(calls).toEqual(asked === "now" ? ["notice ended", "restart"] : ["notice ended", "disable"]);
  }
});
