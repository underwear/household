import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releasePlatform, update } from "../../src/cli/update";
import { tempDir } from "../helpers";

const platform = releasePlatform();

/** A home as install.sh leaves it: releases/<tags>, current → the first, bin/house. */
function installed(tags: string[]) {
  const home = tempDir();
  for (const tag of tags) {
    mkdirSync(join(home, "releases", tag, "bin"), { recursive: true });
    writeFileSync(join(home, "releases", tag, "bin", "house"), "#!/bin/sh\necho old\n", { mode: 0o755 });
  }
  symlinkSync(join("releases", tags[0]!), join(home, "current"));
  return { home, binary: join(home, "releases", tags[0]!, "bin", "house") };
}

/** A release archive of `tag` and its SHA256SUMS, served by a fake fetch; `corrupt` breaks the checksum. */
async function release(tag: string, { corrupt = false, runs = true, script, pinned = true }: { corrupt?: boolean; runs?: boolean; script?: string; pinned?: boolean } = {}) {
  const dir = tempDir();
  const name = `household-${tag}-${platform}`;
  mkdirSync(join(dir, name, "bin"), { recursive: true });
  writeFileSync(join(dir, name, "bin", "house"), script ?? (runs ? `#!/bin/sh\necho household ${tag}\n` : "#!/bin/sh\nexit 3\n"), { mode: 0o755 });
  Bun.spawnSync(["tar", "-czf", `${name}.tar.gz`, name], { cwd: dir });
  const bytes = new Uint8Array(await Bun.file(join(dir, `${name}.tar.gz`)).arrayBuffer());
  const sum = corrupt ? "0".repeat(64) : new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const asked: string[] = [];
  const fetchImpl = (async (url: string) => {
    asked.push(url);
    if (url.endsWith("/latest")) return Response.json({ tag_name: tag });
    if (url.endsWith(`/${tag}/${name}.tar.gz`)) return new Response(bytes);
    if (url.endsWith(`/${tag}/SHA256SUMS`)) return new Response(`${sum}  ${name}.tar.gz\n${pinned ? `${"a".repeat(64)}  release-images.json\n` : ""}`);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, asked };
}

test("the newest release is unpacked beside the others and made current; the one before stays, older ones go", async () => {
  const { home, binary } = installed(["v0.1.0", "v0.0.9"]);
  const { fetchImpl, asked } = await release("v9.9.9");
  const said: string[] = [];
  expect(await update({ binary, fetchImpl, downloads: "https://dl.test", log: (text) => said.push(text) })).toEqual({ tag: "v9.9.9", changed: true });
  expect(readlinkSync(join(home, "current"))).toBe(join("releases", "v9.9.9"));
  expect(readdirSync(join(home, "releases")).sort()).toEqual(["v0.1.0", "v9.9.9"]);
  expect(existsSync(join(home, "current.new"))).toBe(false);
  expect(asked).toContain(`https://dl.test/v9.9.9/household-v9.9.9-${platform}.tar.gz`);
  expect(said.join("\n")).toContain("Restart Household to run it: `house service restart` if it runs as a login service (https://agents-household.dev/docs/operating/#run-it-in-the-background)");
});

test("a download that does not match its checksum, or a house that does not run, changes nothing", async () => {
  for (const broken of [{ corrupt: true }, { runs: false }]) {
    const { home, binary } = installed(["v0.1.0"]);
    const { fetchImpl } = await release("v9.9.9", broken);
    await expect(update({ binary, fetchImpl, downloads: "https://dl.test", log: () => {} })).rejects.toThrow(broken.corrupt ? "does not match its checksum" : "does not run");
    expect(readlinkSync(join(home, "current"))).toBe(join("releases", "v0.1.0"));
  }
});

test("a house that install.sh did not put there, or a checkout, is told how to update instead", async () => {
  const { fetchImpl } = await release("v9.9.9");
  await expect(update({ binary: join(tempDir(), "house"), fetchImpl, log: () => {} })).rejects.toThrow("not installed by install.sh");
  await expect(update({ fetchImpl, log: () => {} })).rejects.toThrow("runs from a checkout");
});

test("the environment can name where releases are downloaded from; the option wins over it", async () => {
  const { binary } = installed(["v0.1.0"]);
  const { fetchImpl, asked } = await release("v9.9.9");
  expect(await update({ binary, fetchImpl, log: () => {} }, { HOUSEHOLD_DOWNLOADS: "https://mirror.test" })).toEqual({ tag: "v9.9.9", changed: true });
  expect(asked).toContain(`https://mirror.test/v9.9.9/household-v9.9.9-${platform}.tar.gz`);
  const again = installed(["v0.1.0"]), served = await release("v9.9.9");
  await update({ binary: again.binary, fetchImpl: served.fetchImpl, downloads: "https://dl.test", log: () => {} }, { HOUSEHOLD_DOWNLOADS: "https://mirror.test" });
  expect(served.asked.filter((url) => url.includes("mirror.test"))).toEqual([]);
});

test("the new release's images are downloaded and verified by its own house before it is made current; a failure still installs it, said", async () => {
  const { home, binary } = installed(["v0.1.0"]);
  const { fetchImpl } = await release("v9.9.9");
  const said: string[] = [];
  const seen: { house: string; current: string }[] = [];
  const prepull = async (house: string) => { seen.push({ house, current: readlinkSync(join(home, "current")) }); return { ok: true, output: "✓ image of x: pinned sha256:aaaa…, downloaded and verified" }; };
  await update({ binary, fetchImpl, downloads: "https://dl.test", log: (text) => said.push(text), prepull });
  expect(seen).toEqual([{ house: join(home, "releases", "v9.9.9", "bin", "house"), current: join("releases", "v0.1.0") }]);
  expect(said).toContain("  ✓ image of x: pinned sha256:aaaa…, downloaded and verified");
  expect(readlinkSync(join(home, "current"))).toBe(join("releases", "v9.9.9"));

  const offline = installed(["v0.1.0"]), served = await release("v9.9.9"), told: string[] = [];
  await update({ binary: offline.binary, fetchImpl: served.fetchImpl, downloads: "https://dl.test", log: (text) => told.push(text), prepull: async () => ({ ok: false, output: "✗ image of x: could not download the image" }) });
  expect(told).toContain("! Its images could not all be downloaded now: they download when Household next starts");
  expect(readlinkSync(join(offline.home, "current"))).toBe(join("releases", "v9.9.9"));
});

test("by default the pre-download is the new house's own `images pull`", async () => {
  const { home, binary } = installed(["v0.1.0"]);
  const record = join(tempDir(), "args");
  const { fetchImpl } = await release("v9.9.9", { script: `#!/bin/sh\nif [ "$1" = images ]; then echo "$@" > ${record}; echo pulled; else echo household v9.9.9; fi\n` });
  const said: string[] = [];
  await update({ binary, fetchImpl, downloads: "https://dl.test", log: (text) => said.push(text) });
  expect(await Bun.file(record).text()).toBe("images pull\n");
  expect(said).toContain("  pulled");
  expect(readlinkSync(join(home, "current"))).toBe(join("releases", "v9.9.9"));
});

test("a release from before images were pinned (no lock in its SHA256SUMS: a rollback) is installed without the pre-download", async () => {
  const { home, binary } = installed(["v0.1.0"]);
  const { fetchImpl } = await release("v0.0.5", { pinned: false });
  const asked: string[] = [], said: string[] = [];
  await update({ binary, tag: "v0.0.5", fetchImpl, downloads: "https://dl.test", log: (text) => said.push(text), prepull: async (house) => { asked.push(house); return { ok: true, output: "" }; } });
  expect(asked).toEqual([]);
  expect(said.some((line) => line.includes("harness images"))).toBe(false);
  expect(readlinkSync(join(home, "current"))).toBe(join("releases", "v0.0.5"));
});

test("with a login service of Household's, the new release restarts it through it, and the owner isn't told to restart", async () => {
  const { home, binary } = installed(["v0.1.0"]);
  const { fetchImpl } = await release("v9.9.9");
  const said: string[] = [];
  const asked: string[] = [];
  // Asked only once the new release is current (what the service's link then runs).
  const restartService = async (house: string) => { asked.push(house); asked.push(readlinkSync(join(home, "current"))); return true; };
  await update({ binary, fetchImpl, downloads: "https://dl.test", log: (text) => said.push(text), restartService });
  // Once the new release is current, with its own house.
  expect(asked).toEqual([join(home, "releases", "v9.9.9", "bin", "house"), join("releases", "v9.9.9")]);
  expect(said.join("\n")).not.toContain("Restart Household to run it");
  // No service (false): told to restart, as before.
  const again = installed(["v0.1.0"]), served = await release("v9.9.9");
  const told: string[] = [];
  await update({ binary: again.binary, fetchImpl: served.fetchImpl, downloads: "https://dl.test", log: (text) => told.push(text), restartService: async () => false });
  expect(told.at(-1)).toContain("Restart Household to run it: `house service restart` if it runs as a login service");
});
