import { knownChannelKinds } from "../../src/app/kinds";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { doctor } from "../../src/app/doctor";
import { knownAgents } from "../../src/app/agents";
import { messengerSetup } from "../../src/app/channel-fields";
import { petMountPlan } from "../../src/app/pet-plane";
import { botWritableHostPaths, microvmRuntime } from "../../src/app/runtime-services";
import { homesRoot } from "../../src/app/homes";
import { ConfigStore } from "../../src/infra/config-store";
import { BUILTIN_SKILLS, houseSkillsRoot } from "../../src/infra/house-skills";
import { tlsFiles } from "../../src/infra/certificates";
import { resolveMsbExecutable } from "../../src/infra/microsandbox-paths";
import { resolvePaths } from "../../src/infra/paths";
import { inspectFolder } from "../../src/infra/volume-folders";
import { scoutRunsRoot } from "../../src/infra/scout-storage";
import { tempDir } from "../helpers";

const undo: (() => void)[] = [];
afterEach(() => { for (const each of undo.splice(0).reverse()) each(); });
function setEnv(name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  undo.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}
/** An msb stand-in at `path`. */
function fakeMsb(path: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "msb 0.7.13"; else echo "[]"; fi\n', { mode: 0o755 });
  return path;
}
async function household() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: realpathSync(tempDir()) });
  writeFileSync(paths.configFile, "keys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, []);
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "fake" });
  const shared = realpathSync(tempDir());
  await config.putVolume("work", "nas", { path: shared, access: "read", bots: ["sibling"] }, { create: true });
  setEnv("MSB_HOME", tempDir()); setEnv("MSB_CONFIG_PATH", undefined);
  return { paths, shared, config };
}

test("the folders bots can write to come from the one builder of VM mounts: every home, shared skills, scout run, shared folder", async () => {
  const { paths, shared } = await household();
  const writable = await botWritableHostPaths(paths);
  for (const path of [homesRoot(paths), houseSkillsRoot(paths.stateDir), scoutRunsRoot(paths.stateDir), shared]) expect(writable).toContain(path);
  // Every mount the builder makes that a bot could write through says where: a new one cannot slip past the inventory.
  for (const placed of [{ house: "work", pet: "a", volumes: [{ name: "v", path: "/v", access: "write" as const }] }, { house: "work", pet: "b", sideworker: { parent: "a", cwd: "/" } },
    { house: "work", pet: "c", scout: { homePath: "/s/home", skillsPath: "/s/skills" } as never }]) {
    for (const planned of petMountPlan(placed, "/home/agent", "/skills", "disk", { builtinSkills: "/b", caCert: "/c" })) {
      const readOnly = planned.mount.type === "disk" || ("readOnly" in planned.mount && planned.mount.readOnly);
      if (!readOnly) expect(planned.writable).toBeDefined();
    }
  }
});

test("no msb runs on a file a bot can write to: msb under the homes root, libkrunfw under shared skills", async () => {
  const { paths } = await household();
  const writable = await botWritableHostPaths(paths);
  // msb found on PATH inside the homes root: never taken.
  const planted = fakeMsb(join(homesRoot(paths), "household.work.sibling.home", "bin", "msb"));
  expect(resolveMsbExecutable({ PATH: join(planted, "..") }, writable)).toBeUndefined();
  await expect(microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: planted } }).listContainers("x")).rejects.toThrow(`microsandbox's msb ${planted} is in a folder bots can write to or that is shared (${homesRoot(paths)})`);
  // A fine msb, but its config points libkrunfw into a house's shared skills: refused right before the launch.
  const msb = fakeMsb(join(realpathSync(tempDir()), "bin", "msb"));
  writeFileSync(join(process.env.MSB_HOME!, "config.json"), JSON.stringify({ paths: { libkrunfw: join(houseSkillsRoot(paths.stateDir), "work", "libkrunfw.so.5.6.1") } }));
  await expect(microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: msb }, options: { managedFile: null } }).listContainers("x"))
    .rejects.toThrow(`microsandbox's libkrunfw ${join(houseSkillsRoot(paths.stateDir), "work", "libkrunfw.so.5.6.1")} is in a folder bots can write to or that is shared (${houseSkillsRoot(paths.stateDir)})`);
});

test("a link on the way to libkrunfw inside a shared folder is refused at launch, though libkrunfw itself is elsewhere", async () => {
  const { paths, shared } = await household();
  const elsewhere = realpathSync(tempDir());
  writeFileSync(join(elsewhere, "libkrunfw.so.5.6.1"), "firmware");
  symlinkSync(elsewhere, join(shared, "link"));
  writeFileSync(join(process.env.MSB_HOME!, "config.json"), JSON.stringify({ paths: { libkrunfw: join(shared, "link", "libkrunfw.so.5.6.1") } }));
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) }, options: { managedFile: null } });
  // Configured, but mounted in no VM: nothing reaches it yet.
  expect(await runtime.listContainers("x")).toEqual([]);
  // Mounted in a placed VM: the next launch is refused.
  runtime.trackShares(() => ({ shares: [shared] }));
  await expect(runtime.listContainers("x")).rejects.toThrow(`(a link on its way) ${join(shared, "link")} is in a folder bots can write to or that is shared (${shared})`);
});

test("a managed config pointing agentd into a bot's home after the start is refused at the next launch", async () => {
  const { paths } = await household();
  const dir = join(tempDir(), "policy");
  mkdirSync(dir, { mode: 0o700 });
  const managedFile = join(dir, "managed.json");
  writeFileSync(managedFile, "{}", { mode: 0o600 });
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) }, options: { managedFile, managedOwner: process.getuid!() } });
  expect(await runtime.listContainers("x")).toEqual([]);
  const agentd = join(homesRoot(paths), "household.work.sibling.home", "agentd");
  writeFileSync(managedFile, JSON.stringify({ overrides: { paths: { agentd } } }), { mode: 0o600 });
  await expect(runtime.listContainers("x")).rejects.toThrow(`microsandbox's agentd ${agentd} is in a folder bots can write to or that is shared (${homesRoot(paths)})`);
  writeFileSync(managedFile, "{}", { mode: 0o600 });
  expect(await runtime.listContainers("x")).toEqual([]); // put back: msb runs again
});

test("a folder shared after the start that holds msb's files is refused at share time, said of that share: nothing is wrong now", async () => {
  const { paths } = await household();
  const msbDir = realpathSync(tempDir());
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(msbDir, "bin", "msb")) }, options: { managedFile: null } });
  // The share check the daemon gives the volume routes and requests.
  const { PetPlane } = await import("../../src/app/pet-plane");
  const { HouseholdError } = await import("../../src/core/errors");
  const plane = new PetPlane(runtime, "/state/tls/ca.crt", "me", 50, { host: "127.0.0.1", proxyPort: 3128, relayPort: 8080, tokenFor: () => "token" });
  const msb = join(msbDir, "bin", "msb");
  await expect(inspectFolder(msbDir, [], (share) => plane.msbShareCheck(share))).rejects.toThrow(new HouseholdError(`That folder cannot be shared: it holds microsandbox's msb (${msb}), which runs your bots' VMs, and a bot that could write there could get out of its VM. Share a folder that does not hold it.`));
  await expect(inspectFolder(join(msbDir, "bin", "sub"), [], (share) => plane.msbShareCheck(share))).rejects.toThrow(`That folder cannot be shared: it is inside microsandbox's install (${join(msbDir, "bin")}), which runs your bots' VMs, and a bot that could write there could get out of its VM. Share a folder outside it.`);
  // Nothing about it reads as if msb were in reach now, or as if Household had stopped anything.
  const said = await inspectFolder(msbDir, [], (share) => plane.msbShareCheck(share)).catch((error: Error) => error.message);
  expect(said).not.toContain("Household runs no msb command");
  expect(said).not.toContain("bots can write to");
  const fine = realpathSync(tempDir());
  expect((await inspectFolder(fine, [], (share) => plane.msbShareCheck(share))).path).toBe(fine);
  expect(await runtime.listContainers("x")).toEqual([]); // msb runs on
});

test("when the folders bots can write to cannot be told, nothing guesses: the inventory refuses, msb does not run, doctor says why", async () => {
  const { paths } = await household();
  writeFileSync(paths.configFile, "houses: [this is not a config\n");
  const unknown = await botWritableHostPaths(paths).catch((error: Error) => error);
  expect(unknown).toBeInstanceOf(Error);
  expect((unknown as Error).message).toStartWith("can't tell which folders bots can write to:");
  await expect(microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) } }).listContainers("x")).rejects.toThrow("can't tell which folders bots can write to");
  const findings = await doctor({ paths, config: new ConfigStore(paths.configFile, knownChannelKinds, []), agents: knownAgents(), messengers: messengerSetup("http://127.0.0.1:1"),
    run: async () => ({ ok: true, stdout: "", stderr: "" }) });
  expect(findings).toContainEqual({ ok: false, text: expect.stringContaining("microsandbox: can't tell which folders bots can write to") });
});

test("a share overlapping msb withholds only its own bot: the other is placed, and msb launches for it", async () => {
  const { paths } = await household();
  const msbDir = realpathSync(tempDir()), fine = realpathSync(tempDir());
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(msbDir, "bin", "msb")) }, options: { managedFile: null } });
  const { FakeRuntime } = await import("./fake-runtime");
  const { PetPlane } = await import("../../src/app/pet-plane");
  const { fakeHarness } = await import("./household-fixture");
  const vms = new FakeRuntime();
  vms.output = () => "READY";
  // The VMs are fakes; what bots can reach, and the predicate, are the real runtime's.
  Object.assign(vms, { msbIsolation: (extra?: readonly string[]) => runtime.msbIsolation(extra), trackShares: (shares: () => { shares: readonly string[] }) => runtime.trackShares(shares) });
  const plane = new PetPlane(vms, "/state/tls/ca.crt", "me", 50, { host: "127.0.0.1", proxyPort: 3128, relayPort: 8080, tokenFor: () => "token" });
  const placed = (pet: string, path: string) => ({ house: "work", pet, agent: fakeHarness(), model: "small", key: "k", keyUse: { kind: "subscription", env: {}, wire: [] }, volumes: [{ name: "v", path, access: "write" as const }] });
  const { started, failed } = await plane.reconcile({ wanted: [placed("withheld", msbDir), placed("placed", fine)] as never });
  expect(started.map((each) => each.pet)).toEqual(["placed"]);
  expect(failed.map((each) => [each.pet, String(each.error)])).toEqual([["withheld", expect.stringContaining(`is in a folder bots can write to or that is shared (${msbDir})`)]]);
  // msb runs: the withheld bot's share is mounted nowhere, so it reaches nothing.
  expect(await runtime.listContainers("x")).toEqual([]);
});

test("msb under the homes root, which every bot reaches, blocks every placement and every launch, saying why", async () => {
  const { paths } = await household();
  const planted = fakeMsb(join(homesRoot(paths), "bin", "msb"));
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: planted }, options: { managedFile: null } });
  const why = `microsandbox's msb ${planted} is in a folder bots can write to or that is shared (${homesRoot(paths)})`;
  expect(runtime.msbIsolation([realpathSync(tempDir())])).toContain(why); // any placement, whatever its own shares
  await expect(runtime.listContainers("x")).rejects.toThrow(why);
});

/** A VM as msb records its host mounts (`sandboxes/<name>/external-mounts.json`). */
function vmMounting(msbHome: string, name: string, ...mounts: string[]) {
  mkdirSync(join(msbHome, "sandboxes", name), { recursive: true });
  writeFileSync(join(msbHome, "sandboxes", name, "external-mounts.json"), JSON.stringify({ mounts }));
}

test("after a restart of Household, a share mounted in a VM still running counts, read-only too; once its stop is confirmed, it no longer does", async () => {
  const { paths } = await household();
  const msbDir = realpathSync(tempDir());
  const executable = fakeMsb(join(msbDir, "bin", "msb"));
  // A VM left running by the Household before, mounting (read-only: reading msb's files is a breach too) the folder that holds msb.
  vmMounting(process.env.MSB_HOME!, "household.work.owl", `home_agent_1:${homesRoot(paths)}/x:uid=1000,gid=1000`, `volumes_nas_1:${msbDir}:ro,uid=1000,gid=1000`);
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: executable }, options: { managedFile: null } });
  expect(runtime.mountedShares()).toEqual({ shares: [{ path: `${homesRoot(paths)}/x`, readOnly: false, vm: "household.work.owl" }, { path: msbDir, readOnly: true, vm: "household.work.owl" }] });
  // No plane yet (Household just started): every VM there is counts.
  await expect(runtime.listContainers("x")).rejects.toThrow(`is in a folder bots can write to or that is shared (${msbDir})`);
  // The plane knows its VMs: running, the share counts; stopped (confirmed), it does not.
  const { FakeRuntime } = await import("./fake-runtime");
  const { PetPlane } = await import("../../src/app/pet-plane");
  const vms = new FakeRuntime();
  let state = "running";
  Object.assign(vms, {
    listContainers: async () => [{ name: "household.work.owl", state, labels: { "household.owner": "me" } }],
    mountedShares: (names?: readonly string[]) => runtime.mountedShares(names), msbIsolation: (extra?: readonly string[]) => runtime.msbIsolation(extra),
    trackShares: (shares: () => { shares: readonly string[] }) => runtime.trackShares(shares),
  });
  const plane = new PetPlane(vms, "/state/tls/ca.crt", "me", 50, { host: "127.0.0.1", proxyPort: 3128, relayPort: 8080, tokenFor: () => "token" });
  await plane.inventory();
  expect(runtime.msbIsolation()).toContain(msbDir);
  state = "stopped";
  await plane.inventory();
  expect(runtime.msbIsolation()).toBeUndefined();
  expect(await runtime.listContainers("x")).toEqual([]);
});

test("read-only mounts count both ways: one inside msb's storage is refused; the CA certificate and built-in skills every VM has are not", async () => {
  const { paths } = await household();
  const msbHome = process.env.MSB_HOME!;
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) }, options: { managedFile: null } });
  // What every VM mounts read-only, as the one mount builder makes it: msb runs.
  const always = petMountPlan({ house: "work", pet: "owl" }, "/home/agent", join(houseSkillsRoot(paths.stateDir), "work"), "disk", { builtinSkills: BUILTIN_SKILLS, caCert: tlsFiles(paths.tlsDir).caCert })
    .flatMap(({ mount }) => (mount.type === "bind" && mount.readOnly ? [`${mount.target.replaceAll("/", "_")}:${mount.source}:ro,uid=1000,gid=1000`] : []));
  expect(always).toHaveLength(2);
  vmMounting(msbHome, "household.work.owl", `home_agent_1:${homesRoot(paths)}/x:uid=1000,gid=1000`, ...always);
  expect(await runtime.listContainers("x")).toEqual([]);
  // A share read-only inside msb's storage (where it keeps its VMs): bots would read their disks.
  vmMounting(msbHome, "household.work.lark", `volumes_nas_1:${realpathSync(msbHome)}/sandboxes:ro,uid=1000,gid=1000`);
  await expect(runtime.listContainers("x")).rejects.toThrow(`microsandbox's home ${msbHome} holds a folder bots can write to or that is shared (${realpathSync(msbHome)}/sandboxes)`);
});

test("a live VM whose mounts cannot be read leaves what bots reach unknown: no placement, no msb command, until it can; a VM gone is skipped", async () => {
  const { paths } = await household();
  const msbHome = process.env.MSB_HOME!;
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) }, options: { managedFile: null } });
  const why = "what bots can reach is not known: the mounts of VM household.work.owl cannot be read";
  // Its record not understood.
  vmMounting(msbHome, "household.work.owl");
  writeFileSync(join(msbHome, "sandboxes", "household.work.owl", "external-mounts.json"), "{not json");
  await expect(runtime.listContainers("x")).rejects.toThrow(why);
  expect(runtime.msbIsolation([realpathSync(tempDir())])).toContain(why);
  expect(runtime.msbIsolation([realpathSync(tempDir())])).toContain("Household runs no msb command until it can be read");
  // Its record missing while the VM is there: not "no mounts" either.
  rmSync(join(msbHome, "sandboxes", "household.work.owl", "external-mounts.json"));
  await expect(runtime.listContainers("x")).rejects.toThrow(why);
  // Readable again: msb runs.
  vmMounting(msbHome, "household.work.owl", `home_agent_1:${homesRoot(paths)}/x:uid=1000,gid=1000`);
  expect(await runtime.listContainers("x")).toEqual([]);
  // Gone (msb holds no VM of that name any more): it reaches nothing, so it is skipped.
  rmSync(join(msbHome, "sandboxes", "household.work.owl"), { recursive: true });
  expect(runtime.mountedShares(["household.work.owl"])).toEqual({ shares: [] });
  expect(await runtime.listContainers("x")).toEqual([]);
});

test("a VM folder that cannot be read, or a mount entry not understood, leaves what bots reach unknown: never skipped as gone or empty", async () => {
  const { paths } = await household();
  const msbHome = process.env.MSB_HOME!;
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: fakeMsb(join(realpathSync(tempDir()), "bin", "msb")) }, options: { managedFile: null } });
  vmMounting(msbHome, "household.work.owl", `home_agent_1:${homesRoot(paths)}/x:uid=1000,gid=1000`);
  const sandboxes = join(msbHome, "sandboxes"), folder = join(sandboxes, "household.work.owl");
  // msb's VMs folder not open to Household (EACCES): a live VM's folder there can be neither found nor ruled out.
  chmodSync(sandboxes, 0o000);
  try {
    expect(runtime.mountedShares(["household.work.owl"]).unknown).toStartWith("the folder of VM household.work.owl cannot be read (EACCES");
    expect(runtime.mountedShares().unknown).toStartWith("msb's VMs cannot be listed (EACCES");
    await expect(runtime.listContainers("x")).rejects.toThrow("what bots can reach is not known: msb's VMs cannot be listed (EACCES");
  } finally { chmodSync(sandboxes, 0o755); }
  // The VM's own folder not readable: its record cannot be read.
  chmodSync(folder, 0o000);
  try {
    expect(runtime.mountedShares(["household.work.owl"]).unknown).toStartWith("the mounts of VM household.work.owl cannot be read (EACCES");
  } finally { chmodSync(folder, 0o755); }
  expect(await runtime.listContainers("x")).toEqual([]);
  // Entries msb would not read as a mount of an absolute host path with known options: not understood.
  for (const entry of ["home_agent_1", "home_agent_1:relative/x:uid=1000", ":/x", "home_agent_1:/x:bogus", "home_agent_1:/a:b", "home_agent_1:/x,y:ro"]) {
    vmMounting(msbHome, "household.work.owl", `etc_ca_1:${paths.tlsDir}/ca.crt:ro`, entry);
    expect(runtime.mountedShares()).toMatchObject({ unknown: `a mount of VM household.work.owl is not understood (${JSON.stringify(entry)})` });
    await expect(runtime.listContainers("x")).rejects.toThrow("what bots can reach is not known: a mount of VM household.work.owl is not understood");
  }
  // Read as msb reads them: the tag to the first ':', the options from the last, a ':' in the host path kept.
  vmMounting(msbHome, "household.work.owl", `etc_ca_1:${paths.tlsDir}/ca.crt:ro`, `home_agent_1:${homesRoot(paths)}/x`, "volumes_nas_1:/data:ro:uid=1000,gid=1000,quota=4096", "volumes_x_1:/a:b: ro , uid=1000");
  expect(runtime.mountedShares()).toEqual({ shares: [{ path: `${paths.tlsDir}/ca.crt`, readOnly: true, vm: "household.work.owl" }, { path: `${homesRoot(paths)}/x`, readOnly: false, vm: "household.work.owl" },
    { path: "/data:ro", readOnly: false, vm: "household.work.owl" }, { path: "/a:b", readOnly: true, vm: "household.work.owl" }] });
});

test("a preview's msb process passes the same checks as every launch: refused, it never starts", async () => {
  const { paths } = await household();
  const msbDir = realpathSync(tempDir()), log = join(realpathSync(tempDir()), "ran.log");
  mkdirSync(join(msbDir, "bin"));
  writeFileSync(join(msbDir, "bin", "msb"), `#!/bin/sh\necho "$1" >> ${log}\n`, { mode: 0o755 });
  const runtime = microvmRuntime(paths, undefined, { env: { ...process.env, HOUSEHOLD_MSB: join(msbDir, "bin", "msb") }, options: { managedFile: null } });
  runtime.trackShares(() => ({ shares: [msbDir] })); // a VM mounts the folder holding msb
  const { dialPreviewVm } = await import("../../src/infra/preview-gateway");
  await expect(dialPreviewVm("household.work.owl", 8080, (args) => runtime.spawnStream(args))).rejects.toThrow(`is in a folder bots can write to or that is shared (${msbDir})`);
  await expect(runtime.invoke(["--version"])).rejects.toThrow("is in a folder bots can write to");
  expect(existsSync(log)).toBe(false);
});
