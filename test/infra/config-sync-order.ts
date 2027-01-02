// Writes a config as Household does and prints, in order, each sync to disk and each rename (config-durable.test.ts):
// `store <dir>`, a ConfigStore edit; `replace <dir>`, an import's whole replacement (`replaceConfigWhole`); `count <dir>`,
// the config's write count bumped (`bumpConfigCount`). A third argument `<code>` makes every folder sync fail with that
// error code (EIO, EINVAL). Prints `{ events, error }` as JSON.
import { mock } from "bun:test";
import * as fs from "node:fs";
import * as promises from "node:fs/promises";
import { basename, join } from "node:path";

const [mode, dir, failCode] = process.argv.slice(2);
const events: string[] = [];
const name = (path: fs.PathLike) => ([dir, folder].includes(String(path)) ? "<folder>" : basename(String(path)).replace(/\.[0-9a-f]+\.(tmp|new)$/, ".<tmp>"));
// The real ones, taken before the mock: a mocked module's namespace is updated in place.
const real = { ...fs }, realPromises = { ...promises };
const folder = real.realpathSync(dir!);
const fds = new Map<number, string>();
const failing = (what: string) => {
  if (what !== "<folder>" || !failCode) return;
  throw Object.assign(new Error(`${failCode}: injected, fsync`), { code: failCode });
};
mock.module("node:fs", () => ({
  ...real,
  openSync: (path: fs.PathLike, flags?: fs.OpenMode, permissions?: fs.Mode) => { const fd = real.openSync(path, flags ?? "r", permissions); fds.set(fd, name(path)); return fd; },
  fsyncSync: (fd: number) => { events.push(`sync ${fds.get(fd)}`); failing(fds.get(fd)!); return real.fsyncSync(fd); },
  renameSync: (from: fs.PathLike, to: fs.PathLike) => { events.push(`rename ${name(from)} ${name(to)}`); return real.renameSync(from, to); },
}));
mock.module("node:fs/promises", () => ({
  ...realPromises,
  open: async (path: fs.PathLike, flags?: string | number, permissions?: fs.Mode) => {
    const handle = await realPromises.open(path, flags, permissions);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push(`sync ${name(path)}`); failing(name(path)); return sync(); };
    return handle;
  },
  rename: async (from: fs.PathLike, to: fs.PathLike) => { events.push(`rename ${name(from)} ${name(to)}`); return realPromises.rename(from, to); },
}));
const file = join(dir!, "household.yaml");
let error: string | undefined;
try {
  if (mode === "store") {
    const { ConfigStore } = await import("../../src/infra/config-store");
    await new ConfigStore(file, () => new Map(), []).createHouse("work");
  } else if (mode === "replace") {
    const { replaceConfigWhole } = await import("../../src/infra/config-count");
    replaceConfigWhole(file, new TextEncoder().encode("version: 1\n"));
  } else {
    const { bumpConfigCount } = await import("../../src/infra/config-count");
    bumpConfigCount(file);
  }
} catch (caught) {
  error = (caught as Error).message;
}
const relevant = mode === "count" ? (event: string) => event.includes("household.yaml.writes") || event.endsWith("<folder>") : (event: string) => (event.includes("household.yaml") && !event.includes(".writes") && !event.includes(".lock")) || event.endsWith("<folder>");
console.log(JSON.stringify({ events: events.filter(relevant), ...(error ? { error } : {}) }));
