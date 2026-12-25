import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MicrosandboxStorageWatch, absolute, pinProblem, removeStalePins, resolveMsbExecutable, adjacentLibraries, defaultMicrosandboxPaths, managedConfigFile, microsandboxPaths, microsandboxRuntimeFiles, packageRoot, relocatedMicrosandboxPaths } from "../../src/infra/microsandbox-paths";
import { inspectFolder, linksOnTheWay } from "../../src/infra/volume-folders";
import { effectiveMsbFiles, msbIsolation, msbIsolationEntries, physicalPath } from "../../src/infra/microsandbox-isolation";
import type { MicrosandboxPathOptions, MicrosandboxSnapshot } from "../../src/infra/microsandbox-paths";
import { microsandboxStorage } from "../../src/app/doctor";
import { tempDir } from "../helpers";

/**
 * `path` made again as another folder: the new one is made while the old one still holds its inode, so the file system
 * cannot hand the new one the same inode number (ext4 would), nor, within one clock tick, the same birth time.
 */
function replaceFolder(path: string): void {
  renameSync(path, `${path}.old`); mkdirSync(path); rmSync(`${path}.old`, { recursive: true });
}

/** A managed file as msb accepts it in a test: owned by this user (root in production), not group or world writable. */
function managed(content: object) {
  const dir = join(tempDir(), "policy");
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "managed.json");
  writeFileSync(file, JSON.stringify(content), { mode: 0o600 });
  return { managedFile: file, managedOwner: process.getuid!() };
}
const none = { managedFile: join(tempDir(), "absent.json") };

/** What the isolation predicate holds away from every share, as `env` and `options` place msb's files (and the links on their way). */
type Check = { check: (share: string) => string | undefined };
function msbList(env: Record<string, string | undefined>, options: MicrosandboxPathOptions = none, snapshot?: MicrosandboxSnapshot | null) {
  const files = effectiveMsbFiles({ env, options, snapshot });
  return Object.assign(msbIsolationEntries(files), { check: (share: string) => msbIsolation(files, [share]) });
}
const msbPathsOf = (...args: Parameters<typeof msbList>) => { const list = msbList(...args); return Object.assign(list.map((each) => each.path), { check: list.check }); };
/** Sharing a folder, as the daemon checks it: the isolation predicate with it (`inspectFolder`'s `msbIsolation`). */
const inspectShare = (path: string, msb: Check) => inspectFolder(path, [], msb.check);
const shareMountable = async (path: string, msb: Check) => (msb.check(physicalPath(path)) ? "protected" : "ok");

test("msb's defaults: a non-empty MSB_HOME, else ~/.microsandbox, each folder under it", () => {
  const user = tempDir();
  expect(microsandboxPaths({}, { ...none, userHome: user })).toEqual(defaultMicrosandboxPaths({}, { userHome: user }));
  expect(microsandboxPaths({}, { ...none, userHome: user }).sandboxes).toBe(join(user, ".microsandbox", "sandboxes"));
  expect(microsandboxPaths({ MSB_HOME: "" }, { ...none, userHome: user }).home).toBe(join(user, ".microsandbox")); // empty is unset
  const home = tempDir();
  expect(microsandboxPaths({ MSB_HOME: home }, none)).toMatchObject({ home, volumes: join(home, "volumes"), secrets: join(home, "secrets") });
  expect(microsandboxPaths({ MSB_HOME: "rel" }, { ...none, cwd: "/work" }).home).toBe("/work/rel");
});

test("the user config (MSB_CONFIG_PATH, else config.json in the default home) moves home and folders; relative paths from its folder", () => {
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ version: 1, home: "./state", paths: { volumes: "/srv/msb-volumes", logs: null } }));
  expect(microsandboxPaths({ MSB_HOME: home }, none)).toMatchObject({ home: join(home, "state"), sandboxes: join(home, "state", "sandboxes"), volumes: "/srv/msb-volumes", logs: join(home, "state", "logs") });
  const elsewhere = join(tempDir(), "conf");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "msb.json"), JSON.stringify({ paths: { sandboxes: "vms" } }));
  // MSB_CONFIG_PATH replaces config.json; the default home stays MSB_HOME's.
  expect(microsandboxPaths({ MSB_HOME: home, MSB_CONFIG_PATH: join(elsewhere, "msb.json") }, none)).toMatchObject({ home, sandboxes: join(elsewhere, "vms"), volumes: join(home, "volumes") });
});

test("the administrator's managed.json overrides win field by field, an explicit null clears back to the default", () => {
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ home: "/user/home", paths: { volumes: "/user/volumes", sandboxes: "/user/vms" } }));
  const admin = managed({ version: 1, overrides: { home: "./admin-state", paths: { volumes: null, cache: "/admin/cache" } } });
  const resolved = microsandboxPaths({ MSB_HOME: home }, admin);
  const adminDir = join(admin.managedFile, "..");
  expect(resolved.home).toBe(join(adminDir, "admin-state")); // relative to the managed file's folder
  expect(resolved.volumes).toBe(join(adminDir, "admin-state", "volumes")); // cleared: the default under the winning home
  expect(resolved.sandboxes).toBe("/user/vms"); // not overridden: the user's
  expect(resolved.cache).toBe("/admin/cache");
  // A managed file with no version is version 1; with no overrides, nothing changes.
  expect(microsandboxPaths({ MSB_HOME: home }, managed({})).volumes).toBe("/user/volumes");
  expect(managedConfigFile("darwin")).toBe("/Library/Application Support/microsandbox/managed.json");
  expect(managedConfigFile("linux")).toBe("/etc/microsandbox/managed.json");
});

test("configs msb refuses are refused: wrong version or shape, a non-string path, a managed file others can write", () => {
  const home = tempDir();
  for (const bad of [{ version: 2 }, [], { home: 5 }, { paths: { volumes: 3 } }, { paths: [] }]) {
    writeFileSync(join(home, "config.json"), JSON.stringify(bad));
    expect(() => microsandboxPaths({ MSB_HOME: home }, none)).toThrow("is invalid");
  }
  writeFileSync(join(home, "config.json"), "{");
  expect(() => microsandboxPaths({ MSB_HOME: home }, none)).toThrow("is invalid");
  writeFileSync(join(home, "config.json"), "{}");
  // A managed file in the user-config shape (no `overrides`) moves nothing; with a bad version it is refused.
  expect(microsandboxPaths({ MSB_HOME: home }, managed({ paths: { volumes: "/x" } })).volumes).toBe(join(home, "volumes"));
  expect(() => microsandboxPaths({ MSB_HOME: home }, managed({ version: 2 }))).toThrow("is invalid");
  const loose = managed({ overrides: { home: "/x" } });
  chmodSync(loose.managedFile, 0o666);
  expect(() => microsandboxPaths({ MSB_HOME: home }, loose)).toThrow("unsafe permissions");
  expect(() => microsandboxPaths({ MSB_HOME: home }, { ...managed({}), managedOwner: 12345 })).toThrow("unsafe permissions");
});

test("relocated msb storage can never be shared with a bot; doctor says where it is", async () => {
  const msbHome = tempDir(), moved = join(tempDir(), "moved");
  mkdirSync(join(moved, "volumes"), { recursive: true }); mkdirSync(join(moved, "vms", "household.work.owl"), { recursive: true });
  writeFileSync(join(msbHome, "config.json"), JSON.stringify({ paths: { volumes: join(moved, "volumes"), sandboxes: join(moved, "vms") } }));
  const env = { MSB_HOME: msbHome };
  const protectedDirs = msbPathsOf(env, none);
  expect(protectedDirs).toContain(join(moved, "volumes"));
  expect(protectedDirs).toContain(msbHome); // the default home stays protected too
  await expect(inspectShare(join(moved, "volumes"), protectedDirs)).rejects.toThrow("cannot be shared");
  await expect(inspectShare(join(moved, "vms", "household.work.owl"), protectedDirs)).rejects.toThrow("cannot be shared");
  await expect(inspectShare(moved, protectedDirs)).rejects.toThrow("cannot be shared");
  expect(await shareMountable(realpathSync(join(moved, "volumes")), protectedDirs)).toBe("protected");
  // An administrator's relocation, likewise.
  const admin = managed({ overrides: { paths: { snapshots: join(moved, "snaps") } } });
  mkdirSync(join(moved, "snaps"));
  expect(await shareMountable(realpathSync(join(moved, "snaps")), msbPathsOf(env, admin))).toBe("protected");
  // doctor: the folders msb's config moved; nothing when it moved none; a config msb refuses is a failure.
  expect(microsandboxStorage(env, none)).toEqual([{ ok: true, text: `microsandbox storage, moved by its config: sandboxes ${join(moved, "vms")}, volumes ${join(moved, "volumes")}` }]);
  expect(microsandboxStorage({ MSB_HOME: tempDir() }, none)).toEqual([]);
  writeFileSync(join(msbHome, "config.json"), JSON.stringify({ version: 7 }));
  expect(microsandboxStorage(env, none)[0]).toMatchObject({ ok: false });
  expect(relocatedMicrosandboxPaths(defaultMicrosandboxPaths(env), defaultMicrosandboxPaths(env))).toEqual([]);
});

test("paths are made absolute as msb does: `.` dropped, `..` kept for the file system to resolve after a link", () => {
  expect(absolute("a/./b/../c", "/base")).toBe("/base/a/b/../c");
  expect(absolute("/x//y/./z/..", "/base")).toBe("/x/y/z/..");
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { volumes: "link/../vols" } }));
  expect(microsandboxPaths({ MSB_HOME: home }, none).volumes).toBe(`${home}/link/../vols`);
  expect(microsandboxPaths({ MSB_HOME: home }, none).db).toBe(`${home}/db`); // the database: always under the home
});

test("a relocation through a link and `..` protects the folder msb really uses, not its lexical neighbour", async () => {
  const root = tempDir(), other = tempDir();
  mkdirSync(join(other, "deep", "inner"), { recursive: true }); mkdirSync(join(other, "deep", "vols")); mkdirSync(join(root, "vols"));
  symlinkSync(join(other, "deep", "inner"), join(root, "link"));
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { volumes: `${root}/link/../vols` } }));
  const dirs = msbPathsOf({ MSB_HOME: home }, none);
  // msb writes to <link target>/../vols, which is other/deep/vols: that is refused; root/vols is not msb's.
  await expect(inspectShare(join(other, "deep", "vols"), dirs)).rejects.toThrow("cannot be shared");
  expect((await inspectShare(join(root, "vols"), dirs)).path).toBe(realpathSync(join(root, "vols")));
});

test("msb's config files, managed file and runtime files can never be shared either", async () => {
  const home = tempDir(), conf = tempDir(), bin = tempDir();
  writeFileSync(join(conf, "msb.json"), JSON.stringify({ paths: { libkrunfw: join(bin, "lib", "libkrunfw.dylib"), agentd: "./agentd" } }));
  const admin = managed({ overrides: { paths: { msb: join(bin, "admin", "msb") } } });
  const env = { MSB_HOME: home, MSB_CONFIG_PATH: join(conf, "msb.json"), MSB_PATH: join(bin, "env", "msb"), PATH: "" };
  expect(microsandboxRuntimeFiles(env, admin)).toEqual({ msb: join(bin, "admin", "msb"), libkrunfw: join(bin, "lib", "libkrunfw.dylib"), agentd: join(conf, "agentd") });
  expect(microsandboxRuntimeFiles({ ...env }, none).msb).toBe(join(bin, "env", "msb")); // the environment beats the user config
  const list = msbList(env, admin);
  for (const path of [join(conf, "msb.json"), admin.managedFile, join(bin, "lib", "libkrunfw.dylib"), join(conf, "agentd"), join(bin, "admin", "msb"), join(home, "db")]) expect(list.map((each) => each.path)).toContain(path);
  await expect(inspectShare(conf, list)).rejects.toThrow("cannot be shared");
  await expect(inspectShare(join(bin, "lib"), list)).rejects.toThrow("cannot be shared");
  expect(list.check(physicalPath(join(admin.managedFile, "..")))).toContain("microsandbox's config");
  // The msb Household runs, wherever PATH finds it, and the folder of its real file.
  mkdirSync(join(bin, "path")); writeFileSync(join(bin, "path", "msb"), "#!/bin/sh\n", { mode: 0o755 });
  const found = msbList({ MSB_HOME: home, PATH: join(bin, "path") }, none);
  expect(found).toContainEqual({ path: join(bin, "path", "msb"), what: "microsandbox's msb" });
});

test("protected folders follow msb's config as it changes, every time they are asked for", async () => {
  const home = tempDir(), moved = realpathSync(tempDir());
  const ask = () => msbPathsOf({ MSB_HOME: home }, none);
  expect(await shareMountable(moved, ask())).toBe("ok");
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { cache: `${moved}/cache` } }));
  expect(await shareMountable(moved, ask())).toBe("protected");
});

test("a Homebrew-like install: the package holding the real msb, its libexec binary and libkrunfw, can never be shared", async () => {
  const prefix = realpathSync(tempDir()), pkg = join(prefix, "Cellar", "microsandbox", "0.7.13");
  for (const dir of ["bin", "libexec", "share"]) mkdirSync(join(pkg, dir), { recursive: true });
  writeFileSync(join(pkg, "bin", "msb"), `#!/bin/bash\nexec "${pkg}/libexec/msb" "$@"\n`, { mode: 0o755 });
  writeFileSync(join(pkg, "libexec", "msb"), "binary", { mode: 0o755 });
  writeFileSync(join(pkg, "libexec", "libkrunfw.5.dylib"), "firmware");
  mkdirSync(join(prefix, "bin"));
  symlinkSync(join(pkg, "bin", "msb"), join(prefix, "bin", "msb"));
  const list = msbList({ MSB_HOME: tempDir(), PATH: join(prefix, "bin") }, { ...none, platform: "darwin" });
  expect(list).toContainEqual({ path: pkg, what: "microsandbox's package" });
  // The wrapper runs `libexec/msb`: that binary and the libkrunfw beside it, named explicitly.
  expect(list).toContainEqual({ path: join(pkg, "libexec", "msb"), what: "microsandbox's msb" });
  expect(list).toContainEqual({ path: join(pkg, "libexec", "libkrunfw.5.dylib"), what: "microsandbox's libkrunfw" });
  expect(list).toContainEqual({ path: join(prefix, "bin", "msb"), what: "microsandbox's msb" });
  const dirs = list;
  await expect(inspectShare(join(pkg, "libexec"), dirs)).rejects.toThrow("cannot be shared"); // the binary its script runs, libkrunfw beside it
  await expect(inspectShare(join(prefix, "Cellar"), dirs)).rejects.toThrow("cannot be shared");
  // The launcher entry itself too, not only what it links to: the folder holding the link cannot be shared.
  await expect(inspectShare(join(prefix, "bin"), dirs)).rejects.toThrow("cannot be shared");
  expect(await shareMountable(join(prefix, "bin"), dirs)).toBe("protected");
  expect((await inspectShare(join(prefix, "share-elsewhere"), dirs)).exists).toBe(false); // the rest of the prefix stays shareable
});

test("where msb finds libkrunfw on its own: beside the real executable and in its ../lib, links resolved", async () => {
  expect(adjacentLibraries("/x/bin/msb", "darwin")).toEqual(["/x/bin/libkrunfw.5.dylib", "/x/bin/../lib/libkrunfw.5.dylib"]);
  expect(adjacentLibraries("/x/bin/msb", "linux")).toEqual(["/x/bin/libkrunfw.so.5.6.1", "/x/bin/../lib/libkrunfw.so.5.6.1"]);
  expect(packageRoot("/opt/homebrew/Cellar/microsandbox/0.7.13/bin/msb")).toBe("/opt/homebrew/Cellar/microsandbox/0.7.13");
  expect(packageRoot("/usr/local/bin/msb")).toBeUndefined(); // a prefix many packages share: its exact files instead
  expect(packageRoot("/opt/msb/msb")).toBeUndefined();
  // A plain install named by MSB_PATH through a link: ../lib from the real file, not from the link.
  const root = realpathSync(tempDir()), links = realpathSync(tempDir());
  mkdirSync(join(root, "tools", "bin"), { recursive: true }); mkdirSync(join(root, "tools", "lib"));
  writeFileSync(join(root, "tools", "bin", "msb"), "binary", { mode: 0o755 });
  writeFileSync(join(root, "tools", "lib", "libkrunfw.so.5.6.1"), "firmware");
  symlinkSync(join(root, "tools", "bin", "msb"), join(links, "msb"));
  const list = msbList({ MSB_HOME: tempDir(), MSB_PATH: join(links, "msb"), PATH: "" }, { ...none, platform: "linux" });
  expect(list).toContainEqual({ path: `${join(root, "tools", "bin")}/../lib/libkrunfw.so.5.6.1`, what: "microsandbox's libkrunfw" });
  expect(list).toContainEqual({ path: join(root, "tools"), what: "microsandbox's package" });
  await expect(inspectShare(join(root, "tools", "lib"), list)).rejects.toThrow("cannot be shared");
});

test("a config file that is a link: neither the folder holding the link nor the one holding its target can be shared", async () => {
  const links = realpathSync(tempDir()), real = realpathSync(tempDir());
  writeFileSync(join(real, "msb.json"), "{}");
  symlinkSync(join(real, "msb.json"), join(links, "msb.json"));
  const dirs = msbPathsOf({ MSB_HOME: tempDir(), MSB_CONFIG_PATH: join(links, "msb.json"), PATH: "" }, none);
  await expect(inspectShare(links, dirs)).rejects.toThrow("cannot be shared");
  await expect(inspectShare(real, dirs)).rejects.toThrow("cannot be shared");
  expect(await shareMountable(links, dirs)).toBe("protected");
  expect(dirs.check(links)).toBeDefined();
});

test("a cargo-installed msb: its exact files and folder are protected, never the whole ~/.cargo", async () => {
  const home = realpathSync(tempDir()), cargo = join(home, ".cargo");
  mkdirSync(join(cargo, "bin"), { recursive: true }); mkdirSync(join(cargo, "registry"));
  writeFileSync(join(cargo, "bin", "msb"), "binary", { mode: 0o755 });
  expect(packageRoot(join(cargo, "bin", "msb"), home)).toBeUndefined();
  expect(packageRoot(join(home, ".local", "bin", "msb"), home)).toBeUndefined();
  expect(packageRoot(join(home, ".tools", "msb", "bin", "msb"), home)).toBe(join(home, ".tools", "msb")); // a package inside one is its own
  const list = msbList({ MSB_HOME: tempDir(), PATH: join(cargo, "bin") }, { ...none, userHome: home, platform: "linux" });
  expect(list.map((each) => each.path)).not.toContain(cargo);
  expect(list).toContainEqual({ path: join(cargo, "bin"), what: "microsandbox's install" });
  const dirs = list;
  expect((await inspectShare(join(cargo, "registry"), dirs)).exists).toBe(true); // the rest of ~/.cargo stays shareable
  await expect(inspectShare(join(cargo, "bin"), dirs)).rejects.toThrow("cannot be shared");
});

/** An administrator's managed.json that a test can change (owned by this user, as root owns it in production). */
function adminFile(content: object) {
  const admin = managed(content);
  return { ...admin, set: (next: object) => writeFileSync(admin.managedFile, JSON.stringify(next), { mode: 0o600 }) };
}

test("the fence watches only what pinning cannot hold: managed.json moving storage fences; the owner's own config.json does not", async () => {
  const home = realpathSync(tempDir()), moved = realpathSync(tempDir()), state = realpathSync(tempDir());
  const env = { MSB_HOME: home, PATH: "" };
  const admin = adminFile({});
  const watch = new MicrosandboxStorageWatch({ env, options: admin, pinDir: state });
  expect(watch.moved()).toBeUndefined();
  // The owner edits their own config.json: msb's processes are pinned to the frozen copy, so nothing stops.
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { sandboxes: join(moved, "vms") } }));
  expect(watch.moved()).toBeUndefined();
  // The administrator moves storage in managed.json (msb applies it over the pin): fenced, both places protected.
  admin.set({ overrides: { paths: { sandboxes: join(moved, "admin-vms") } } });
  expect(watch.moved()).toBe(`microsandbox's storage moved while Household runs (sandboxes ${join(home, "sandboxes")} → ${join(moved, "admin-vms")}); restart Household after stopping its bots`);
  const dirs = msbPathsOf(env, admin, watch.snapshot());
  expect(dirs).toContain(join(home, "sandboxes")); // where the running VMs are
  expect(dirs).toContain(join(moved, "admin-vms")); // where msb would now put new ones
  // Every runtime call that would run msb is refused before any process starts: listings, inspections and exec too.
  const { MicrosandboxRuntime } = await import("../../src/infra/microsandbox-runtime");
  let spawned = 0;
  const runtime = new MicrosandboxRuntime({ msb: "msb", builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: join(state, "homes"), proxyPort: 3128, relayPort: 8080, storage: watch,
    run: async () => { spawned++; return { ok: true, stdout: "", stderr: "" }; } });
  const name = "household.work.owl";
  for (const call of [
    () => runtime.runContainer({ name, image: "house-agent:test" }), () => runtime.listContainers("household.owner=me"), () => runtime.container(name),
    () => runtime.machine(name), () => runtime.exec(name, ["true"]), () => runtime.removeContainerIf(name, {}), () => runtime.removeDisk("household.work.owl.docker"),
    () => runtime.startContainer(name), () => runtime.stopContainer(name), () => runtime.isRunning(name), () => runtime.prepareImage("t", "/ctx"), () => runtime.label(name, { a: "b" }),
  ]) await expect(call()).rejects.toThrow("restart Household after stopping its bots");
  expect(spawned).toBe(0);
  // Put back: msb runs again. A managed.json that cannot be read is a fence too.
  admin.set({});
  expect(runtime.storageMoved()).toBeUndefined();
  await runtime.machine(name).catch(() => undefined);
  expect(spawned).toBeGreaterThan(0);
  admin.set({ version: 3 });
  expect(watch.moved()).toContain("its managed config can no longer be read");
});

test("the snapshot is of where folders really are: a link retargeted later cannot lead msb elsewhere; the original target stays protected", () => {
  const home = realpathSync(tempDir()), first = realpathSync(tempDir()), second = realpathSync(tempDir()), state = realpathSync(tempDir());
  symlinkSync(first, join(home, "link"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { volumes: `${home}/link` } }));
  const env = { MSB_HOME: home, PATH: "" };
  const watch = new MicrosandboxStorageWatch({ env, options: none, pinDir: state });
  expect(watch.atStart!.volumes).toBe(first);
  expect(JSON.parse(readFileSync(watch.msbEnv!.MSB_CONFIG_PATH, "utf8")).paths.volumes).toBe(first); // the pin names the target, not the link
  rmSync(join(home, "link")); symlinkSync(second, join(home, "link"));
  expect(watch.moved()).toBeUndefined(); // msb still uses `first`
  expect(msbPathsOf(env, none, watch.snapshot())).toContain(first);
  // The essential folder itself replaced, or gone: fenced.
  replaceFolder(first);
  expect(watch.moved()).toContain(`volumes ${first} is another folder now`);
  rmSync(first, { recursive: true });
  expect(watch.moved()).toContain(`volumes ${first} is gone`);
});

test("a config msb could not resolve at the start gives no snapshot: no msb command runs, and doctor is told why", () => {
  const home = tempDir();
  writeFileSync(join(home, "config.json"), JSON.stringify({ version: 9 }));
  const watch = new MicrosandboxStorageWatch({ env: { MSB_HOME: home }, options: none, pinDir: tempDir() });
  expect(watch.atStart).toBeNull();
  expect(watch.msbEnv).toBeNull();
  expect(watch.moved()).toMatch(/^microsandbox's config could not be read when Household started \(microsandbox config .* is invalid\): Household runs no msb command; fix it and restart Household$/);
  writeFileSync(join(home, "config.json"), "{}"); // fixed meanwhile: still no snapshot until a restart
  expect(watch.moved()).toContain("restart Household");
});

test("only the essential folders are held to their identity: made once if absent, never gone or replaced; the others may be made again", () => {
  const msbHome = join(realpathSync(tempDir()), "msb");
  const env = { MSB_HOME: msbHome, PATH: "" };
  // The home itself absent at the start: msb makes it, and its folders, as it needs them; that is no move.
  const watch = new MicrosandboxStorageWatch({ env, options: none });
  mkdirSync(join(msbHome, "sandboxes"), { recursive: true });
  mkdirSync(join(msbHome, "cache"));
  expect(watch.moved()).toBeUndefined();
  // A plain folder recreated: fine for the cache, a move for an essential one.
  replaceFolder(join(msbHome, "cache"));
  expect(watch.moved()).toBeUndefined();
  replaceFolder(join(msbHome, "sandboxes"));
  expect(watch.moved()).toContain(`sandboxes ${join(msbHome, "sandboxes")} is another folder now`);
  // There at the start and gone: a move; the logs folder gone: nothing.
  mkdirSync(join(msbHome, "logs"));
  const later = new MicrosandboxStorageWatch({ env, options: none });
  rmSync(join(msbHome, "logs"), { recursive: true });
  expect(later.moved()).toBeUndefined();
  rmSync(join(msbHome, "sandboxes"), { recursive: true });
  expect(later.moved()).toContain(`sandboxes ${join(msbHome, "sandboxes")} is gone`);
});

test("every msb process is pinned to the snapshot: its real home, and a frozen config named by its content, written once", async () => {
  const conf = realpathSync(tempDir()), msbHome = realpathSync(tempDir()), state = realpathSync(tempDir());
  writeFileSync(join(conf, "msb.json"), JSON.stringify({ version: 1, home: "./state", paths: { volumes: "vols", cache: "/abs/cache", logs: null, msb: "bin/msb" }, registries: { ca_certs: "certs/ca.pem" }, sandbox_defaults: { cpus: 2, oci: { root_disk: { kind: "disk-image", path: "../img.raw", format: "raw" } } } }));
  const env = { MSB_HOME: msbHome, MSB_CONFIG_PATH: join(conf, "msb.json"), PATH: "" };
  const watch = new MicrosandboxStorageWatch({ env, options: none, pinDir: state });
  const pin = watch.msbEnv!;
  expect(pin.MSB_HOME).toBe(join(conf, "state"));
  expect(pin.MSB_CONFIG_PATH).toMatch(new RegExp(`^${state}/msb-config\\.[0-9a-f]{16}\\.json$`));
  expect(statSync(pin.MSB_CONFIG_PATH).mode & 0o777).toBe(0o600);
  // Its storage as the real places resolved, its other paths absolute from the original's folder; the rest as it was.
  const frozen = JSON.parse(readFileSync(pin.MSB_CONFIG_PATH, "utf8"));
  expect(frozen).toMatchObject({ version: 1, home: join(conf, "state"), registries: { ca_certs: join(conf, "certs", "ca.pem") },
    sandbox_defaults: { cpus: 2, oci: { root_disk: { kind: "disk-image", path: `${conf}/../img.raw`, format: "raw" } } } });
  expect(frozen.paths).toEqual({ ...Object.fromEntries(["sandboxes", "volumes", "snapshots", "cache", "logs", "secrets"].map((name) => [name, watch.atStart![name as "cache"]])), msb: join(conf, "bin", "msb") });
  expect(microsandboxPaths({ MSB_HOME: pin.MSB_HOME, MSB_CONFIG_PATH: pin.MSB_CONFIG_PATH }, none)).toEqual({ ...watch.atStart! });
  // The same snapshot is the same file, never rewritten; another is another file; stale ones go at a daemon's start.
  const again = new MicrosandboxStorageWatch({ env, options: none, pinDir: state });
  expect(again.msbEnv!.MSB_CONFIG_PATH).toBe(pin.MSB_CONFIG_PATH);
  writeFileSync(join(conf, "msb.json"), JSON.stringify({ paths: { volumes: "other" } }));
  const other = new MicrosandboxStorageWatch({ env, options: none, pinDir: state }).msbEnv!.MSB_CONFIG_PATH;
  expect(other).not.toBe(pin.MSB_CONFIG_PATH);
  writeFileSync(join(state, "msb-config.json"), "{}"); // a pin of an earlier version
  const week = 8 * 24 * 60 * 60_000, now = Date.now();
  removeStalePins(state, pin.MSB_CONFIG_PATH, now);
  expect([pin.MSB_CONFIG_PATH, other, join(state, "msb-config.json")].every(existsSync)).toBe(true); // all in use lately: kept
  removeStalePins(state, pin.MSB_CONFIG_PATH, now + week); // a week and more unused: gone, but never the daemon's own
  expect(existsSync(pin.MSB_CONFIG_PATH)).toBe(true);
  expect(existsSync(other)).toBe(false);
  expect(existsSync(join(state, "msb-config.json"))).toBe(false);
  // A pin given (a running daemon's) is read as it is, never written.
  const before = readdirSync(state).length;
  const borrowed = new MicrosandboxStorageWatch({ env: { PATH: "" }, options: none, pinned: { ...pin, identities: watch.identities()!, executable: "/bin/true", reach: { roots: [] } } });
  expect(borrowed.msbEnv).toEqual(pin);
  expect(borrowed.atStart).toEqual(watch.atStart);
  expect(readdirSync(state).length).toBe(before);
  // The real spawn path: a stand-in msb that records the environment of every process it runs as.
  const log = join(state, "msb.log"), fake = join(state, "fake-msb");
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "msb 0.7.13"; else echo "[]"; fi\necho "$1|$MSB_HOME|$MSB_CONFIG_PATH" >> ${log}\n`, { mode: 0o755 });
  const previous = process.env.HOUSEHOLD_MSB;
  process.env.HOUSEHOLD_MSB = fake;
  try {
    const { MicrosandboxRuntime } = await import("../../src/infra/microsandbox-runtime");
    const runtime = new MicrosandboxRuntime({ msb: process.env.HOUSEHOLD_MSB!, builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: join(state, "homes"), proxyPort: 3128, relayPort: 8080, storage: watch });
    expect(await runtime.listContainers("household.owner=me")).toEqual([]);
    await runtime.machine("household.work.owl");
    await runtime.exec("household.work.owl", ["true"]);
    const { dialPreviewVm } = await import("../../src/infra/preview-gateway");
    await dialPreviewVm("household.work.owl", 8080, (args) => runtime.spawnStream(args)).catch(() => undefined);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines.map((line) => line.split("|")[0])).toEqual(expect.arrayContaining(["--version", "list", "exec"]));
    for (const line of lines) expect(line.split("|").slice(1)).toEqual([pin.MSB_HOME, pin.MSB_CONFIG_PATH]);
  } finally {
    if (previous === undefined) delete process.env.HOUSEHOLD_MSB; else process.env.HOUSEHOLD_MSB = previous;
  }
});

test("the fence resolves what an msb process would use now, through the file system: a managed link retargeted, or <home>/db made a link, is a move", () => {
  const home = realpathSync(tempDir()), first = realpathSync(tempDir()), second = realpathSync(tempDir()), links = realpathSync(tempDir()), state = realpathSync(tempDir());
  symlinkSync(first, join(links, "vms"));
  const admin = adminFile({ overrides: { paths: { sandboxes: join(links, "vms") } } });
  const watch = new MicrosandboxStorageWatch({ env: { MSB_HOME: home }, options: admin, pinDir: state });
  expect(watch.atStart!.sandboxes).toBe(first);
  expect(watch.moved()).toBeUndefined();
  // The same managed.json text, the link behind it retargeted: msb would use `second` now.
  rmSync(join(links, "vms")); symlinkSync(second, join(links, "vms"));
  expect(watch.moved()).toContain(`sandboxes ${first} → ${second}`);
  rmSync(join(links, "vms")); symlinkSync(first, join(links, "vms"));
  expect(watch.moved()).toBeUndefined();
  // <home>/db (never configurable) replaced by a link elsewhere.
  mkdirSync(join(home, "db"));
  const fresh = new MicrosandboxStorageWatch({ env: { MSB_HOME: home }, options: admin, pinDir: state });
  rmSync(join(home, "db"), { recursive: true }); symlinkSync(second, join(home, "db"));
  expect(fresh.moved()).toContain(`db ${join(home, "db")} → ${second}`);
});

test("no msb runs on a pin that is not intact: missing, a link, changed, not private; a borrowed one likewise", async () => {
  const state = realpathSync(tempDir());
  const fresh = () => new MicrosandboxStorageWatch({ env: { MSB_HOME: realpathSync(tempDir()) }, options: none, pinDir: state });
  let watch = fresh();
  const pin = watch.msbEnv!.MSB_CONFIG_PATH, content = readFileSync(pin, "utf8");
  expect(pinProblem(pin)).toBeUndefined();
  expect(watch.moved()).toBeUndefined();
  rmSync(pin);
  expect(watch.moved()).toBe(`microsandbox's pinned config ${pin} is missing: Household runs no msb command; restart Household`);
  const elsewhere = join(realpathSync(tempDir()), "copy.json");
  writeFileSync(elsewhere, content, { mode: 0o600 });
  symlinkSync(elsewhere, pin);
  expect(watch.moved()).toContain("is not a plain file (a link?)");
  rmSync(pin); writeFileSync(pin, content.replace("{", "{\n  \"x\": 1,"), { mode: 0o600 });
  expect(watch.moved()).toContain("was changed");
  rmSync(pin); writeFileSync(pin, content); chmodSync(pin, 0o644); // chmod: a umask would narrow a creation mode
  expect(watch.moved()).toContain("is not private (mode 600)");
  // No msb process starts on it.
  const { MicrosandboxRuntime } = await import("../../src/infra/microsandbox-runtime");
  let spawned = 0;
  const runtime = new MicrosandboxRuntime({ msb: "msb", builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: join(state, "homes"), proxyPort: 3128, relayPort: 8080, storage: watch,
    run: async () => { spawned++; return { ok: true, stdout: "msb 0.7.13\n", stderr: "" }; } });
  await expect(runtime.listContainers("x")).rejects.toThrow("is not private (mode 600)");
  expect(spawned).toBe(0);
  // A tampered pin is never reused by a new snapshot of the same content (it cannot be written over either): no snapshot.
  rmSync(pin); writeFileSync(pin, content.replace("{", "{\n  \"y\": 2,"), { mode: 0o600 });
  watch = new MicrosandboxStorageWatch({ env: { MSB_HOME: JSON.parse(content).home }, options: none, pinDir: state });
  expect(watch.atStart).toBeNull();
  expect(watch.moved()).toContain("was changed");
  // A borrowed pin (a daemon's) that is not intact gives no snapshot.
  const borrowed = new MicrosandboxStorageWatch({ env: {}, options: none, pinned: { MSB_HOME: "/x", MSB_CONFIG_PATH: join(state, "msb-config.0000000000000000.json"), identities: watch.identities() ?? fresh().identities()!, executable: "/bin/true", reach: { roots: [] } } });
  expect(borrowed.atStart).toBeNull();
  expect(borrowed.moved()).toContain("is missing");
});

test("the runtime files the snapshot named stay protected when the live config points elsewhere", () => {
  const home = realpathSync(tempDir()), state = realpathSync(tempDir());
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: "/opt/frozen/bin/msb" } }));
  const env = { MSB_HOME: home, PATH: "" };
  const watch = new MicrosandboxStorageWatch({ env, options: none, pinDir: state });
  expect(watch.snapshot()!.runtimeFiles).toEqual({ msb: "/opt/frozen/bin/msb" });
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: "/opt/live/bin/msb" } }));
  const dirs = msbPathsOf(env, none, watch.snapshot());
  expect(dirs).toContain("/opt/frozen/bin/msb");
  expect(dirs).toContain("/opt/live/bin/msb");
});

test("a pin's temporary file left by a crash goes after an hour; one being written now stays", () => {
  const state = realpathSync(tempDir());
  const leftover = join(state, ".msb-config.123.abcdef.tmp");
  writeFileSync(leftover, "{}", { mode: 0o600 });
  const now = Date.now();
  removeStalePins(state, undefined, now + 30 * 60_000);
  expect(existsSync(leftover)).toBe(true);
  removeStalePins(state, undefined, now + 61 * 60_000);
  expect(existsSync(leftover)).toBe(false);
});

test("the fence is checked right before each spawn: a pin broken while the version check was awaited stops the next msb", async () => {
  const state = realpathSync(tempDir());
  const watch = new MicrosandboxStorageWatch({ env: { MSB_HOME: realpathSync(tempDir()) }, options: none, pinDir: state });
  const { MicrosandboxRuntime } = await import("../../src/infra/microsandbox-runtime");
  const spawned: string[] = [];
  const runtime = new MicrosandboxRuntime({ msb: "msb", builder: { buildImage: async () => "", exportImage: async () => {}, cancel() {} }, homesDir: join(state, "homes"), proxyPort: 3128, relayPort: 8080, storage: watch,
    run: async (command) => {
      spawned.push(command[1]!);
      if (command[1] === "--version") { rmSync(watch.msbEnv!.MSB_CONFIG_PATH); return { ok: true, stdout: "msb 0.7.13\n", stderr: "" }; }
      return { ok: true, stdout: "[]", stderr: "" };
    } });
  await expect(runtime.listContainers("x")).rejects.toThrow("is missing");
  expect(spawned).toEqual(["--version"]); // the listing, after the await, never started
});

test("a command borrowing the daemon's pin holds the essential folders to the daemon's identities, never fresh ones of its own", () => {
  const home = realpathSync(tempDir()), state = realpathSync(tempDir());
  mkdirSync(join(home, "sandboxes"));
  const daemon = new MicrosandboxStorageWatch({ env: { MSB_HOME: home }, options: none, pinDir: state });
  const pin = { ...daemon.msbEnv!, identities: daemon.identities()!, executable: "/bin/true", reach: { roots: [] } };
  expect(pin.identities.sandboxes).toEqual({ real: join(home, "sandboxes"), id: expect.stringMatching(/^\d+:\d+:\d+$/) });
  expect(new MicrosandboxStorageWatch({ env: {}, options: none, pinned: pin }).moved()).toBeUndefined();
  // Replaced after the daemon started, before the command: the command does not take the new folder as its own.
  replaceFolder(join(home, "sandboxes"));
  const borrowed = new MicrosandboxStorageWatch({ env: {}, options: none, pinned: pin });
  expect(borrowed.atStart).toBeNull();
  expect(borrowed.moved()).toContain(`its sandboxes folder is not the daemon's (${join(home, "sandboxes")})`);
});

test("the runtime files an msb process would use now are protected: a managed override removed brings out the pin's own", () => {
  const home = realpathSync(tempDir()), state = realpathSync(tempDir());
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: "/opt/frozen/bin/msb" } }));
  const admin = adminFile({ overrides: { paths: { msb: "/opt/admin/bin/msb" } } });
  const env = { MSB_HOME: home, PATH: "" };
  const watch = new MicrosandboxStorageWatch({ env, options: admin, pinDir: state });
  expect(watch.snapshot()!.runtimeFiles.msb).toBe("/opt/admin/bin/msb"); // what the start resolved: the administrator's
  // The owner points their live config elsewhere, and the administrator drops the override: msb now runs the pin's.
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: "/opt/live/bin/msb" } }));
  admin.set({});
  expect(watch.snapshot()!.runtimeFilesNow!.msb).toBe("/opt/frozen/bin/msb");
  const dirs = msbPathsOf(env, admin, watch.snapshot());
  for (const path of ["/opt/frozen/bin/msb", "/opt/admin/bin/msb", "/opt/live/bin/msb"]) expect(dirs).toContain(path);
});

test("a link on the way to a protected file is protected too: a share holding it could point the file elsewhere", async () => {
  const root = realpathSync(tempDir()), real = realpathSync(tempDir()), home = realpathSync(tempDir());
  mkdirSync(join(root, "a")); mkdirSync(join(real, "b"));
  writeFileSync(join(real, "b", "msb"), "binary", { mode: 0o755 });
  symlinkSync(real, join(root, "a", "link1"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: join(root, "a", "link1", "b", "msb") } }));
  const list = msbList({ MSB_HOME: home, PATH: "" }, none);
  expect(list).toContainEqual({ path: join(root, "a", "link1"), what: "microsandbox's msb (a link on its way)", entryOnly: true });
  await expect(inspectShare(join(root, "a"), list)).rejects.toThrow("cannot be shared");
  await expect(inspectShare(root, list)).rejects.toThrow("cannot be shared");
  expect(await shareMountable(join(root, "a"), list)).toBe("protected");
  // The link's target is no more protected than the file below it: a system link (/var, /tmp) does not lock its target.
  mkdirSync(join(real, "other"));
  expect((await inspectShare(join(real, "other"), list)).exists).toBe(true);
});

test("msb is resolved once to an absolute path, never from a folder shared with a bot, and every spawn uses exactly that", async () => {
  const share = realpathSync(tempDir()), good = realpathSync(tempDir()), later = realpathSync(tempDir()), log = join(realpathSync(tempDir()), "ran.log");
  // Each run is logged before it prints anything: the preview dial kills its msb on the first byte it does not
  // expect, so a line written after the output could be cut off, under load, before it reached the log.
  for (const [dir, name] of [[share, "planted"], [good, "good"], [later, "later"]] as const) {
    writeFileSync(join(dir, "msb"), `#!/bin/sh\necho "${name}" >> ${log}\nif [ "$1" = "--version" ]; then echo "msb 0.7.13"; else echo "[]"; fi\n`, { mode: 0o755 });
  }
  const env = { PATH: `${share}:${good}` };
  expect(resolveMsbExecutable(env)).toBe(join(share, "msb")); // first on PATH
  expect(resolveMsbExecutable(env, [share])).toBe(join(good, "msb")); // an earlier PATH folder inside a share changes nothing
  expect(resolveMsbExecutable({ PATH: share }, [share])).toBeUndefined();
  expect(resolveMsbExecutable({ HOUSEHOLD_MSB: join(good, "msb"), PATH: share })).toBe(join(good, "msb")); // Household's own, as named
  // Spawned from that path whatever PATH says later.
  const previous = { PATH: process.env.PATH, HOUSEHOLD_MSB: process.env.HOUSEHOLD_MSB };
  delete process.env.HOUSEHOLD_MSB;
  process.env.PATH = `${later}:${previous.PATH ?? ""}`;
  try {
    const { MicrosandboxRuntime } = await import("../../src/infra/microsandbox-runtime");
    const builder = { buildImage: async () => "", exportImage: async () => {}, cancel() {} };
    const runtime = new MicrosandboxRuntime({ builder, homesDir: tempDir(), proxyPort: 3128, relayPort: 8080, storage: new MicrosandboxStorageWatch({ env: { MSB_HOME: tempDir() }, options: none }), msb: resolveMsbExecutable(env, [share])! });
    await runtime.listContainers("x");
    const { dialPreviewVm } = await import("../../src/infra/preview-gateway");
    await dialPreviewVm("household.work.owl", 8080, (args) => runtime.spawnStream(args)).catch(() => undefined);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["good", "good", "good"]);
    // None acceptable: no msb runs at all.
    const none2 = new MicrosandboxRuntime({ builder, homesDir: tempDir(), proxyPort: 3128, relayPort: 8080, storage: new MicrosandboxStorageWatch({ env: { MSB_HOME: tempDir() }, options: none }), msb: null });
    await expect(none2.listContainers("x")).rejects.toThrow("no msb executable outside the folders shared with bots");
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(3);
    // The one resolved is protected, with its folder.
    const dirs = msbPathsOf({ MSB_HOME: tempDir(), PATH: "" }, none, { ...runtime.storageAtStart()! });
    expect(dirs).toContain(join(good, "msb"));
    await expect(inspectShare(good, dirs)).rejects.toThrow("cannot be shared");
  } finally {
    process.env.PATH = previous.PATH;
    if (previous.HOUSEHOLD_MSB !== undefined) process.env.HOUSEHOLD_MSB = previous.HOUSEHOLD_MSB;
  }
});

test("links inside links' targets are followed too, recursively: every link entry met on the way is protected; a loop ends", async () => {
  const root = realpathSync(tempDir()), home = realpathSync(tempDir());
  for (const dir of ["a", "b", "c"]) mkdirSync(join(root, dir));
  writeFileSync(join(root, "c", "file"), "binary", { mode: 0o755 });
  symlinkSync(join(root, "c", "file"), join(root, "b", "l2"));
  symlinkSync(join(root, "b", "l2"), join(root, "a", "l1"));
  expect(linksOnTheWay(join(root, "a", "l1"))).toEqual([join(root, "a", "l1"), join(root, "b", "l2")]);
  writeFileSync(join(home, "config.json"), JSON.stringify({ paths: { msb: join(root, "a", "l1") } }));
  const dirs = msbPathsOf({ MSB_HOME: home, PATH: "" }, none);
  await expect(inspectShare(join(root, "b"), dirs)).rejects.toThrow("cannot be shared"); // holds l2, met only inside l1's target
  await expect(inspectShare(join(root, "a"), dirs)).rejects.toThrow("cannot be shared");
  // A relative link, and a `..` after a link, as the file system takes them.
  mkdirSync(join(root, "d", "e"), { recursive: true });
  symlinkSync("e", join(root, "d", "rel"));
  symlinkSync(join(root, "d", "e"), join(root, "c", "far")); // a link whose target holds a relative link
  expect(linksOnTheWay(`${root}/d/rel/../e`)).toEqual([join(root, "d", "rel")]);
  expect(linksOnTheWay(`${root}/c/far/../rel`)).toEqual([join(root, "c", "far"), join(root, "d", "rel")]); // `..` from the target's parent
  // A loop: it stops, having seen its links.
  symlinkSync(join(root, "loop2"), join(root, "loop1")); symlinkSync(join(root, "loop1"), join(root, "loop2"));
  expect(linksOnTheWay(join(root, "loop1", "x"))).toEqual([join(root, "loop1"), join(root, "loop2")]);
});
