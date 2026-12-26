import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { builtLock, imageSources, imageStatusLine, LOCK_ASSET, LOCK_FETCH_MS, LOCK_MAX_BYTES, publishedLock } from "../../src/app/agent-images";
import { formatImageLock, isPlaceholderLock, parseImageLock, type ImageLock } from "../../src/core/image-lock";
import { runCommand } from "../../src/infra/process";
import { tempDir } from "../helpers";

const git = async (root: string, ...args: string[]) => {
  const result = await runCommand(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args]);
  if (!result.ok) throw new Error(result.stderr);
};

const D = (c: string) => `sha256:${c.repeat(64)}`;
const IMAGE = "household-agent-x";
const LOCK: ImageLock = {
  version: "1.0.0", registry: "ghcr.io/underwear", revision: "a".repeat(40),
  images: { [IMAGE]: { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } },
};
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** A release's download folder serving `files` (`<tag>/<file>`), counting what is asked. */
function downloads(files: Record<string, string>) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    const path = String(url).replace("https://downloads.test/", "");
    asked.push(path);
    return Object.hasOwn(files, path) ? new Response(files[path]) : new Response("no", { status: 404 });
  }) as typeof fetch;
  return { asked, fetchImpl, env: { HOUSEHOLD_DOWNLOADS: "https://downloads.test" } };
}
const published = (lock: string, sums = `${sha256(lock)}  ${LOCK_ASSET}\nabc  household-v1.0.0-linux-x64.tar.gz\n`) => ({ [`v1.0.0/${LOCK_ASSET}`]: lock, "v1.0.0/SHA256SUMS": sums });

/** A checkout with an agent context at release tag v1.0.0. */
async function checkout() {
  const root = tempDir();
  const context = join(root, "agent");
  mkdirSync(context);
  writeFileSync(join(context, "Dockerfile"), "FROM scratch\n");
  writeFileSync(join(root, "README.md"), "readme\n");
  await git(root, "init", "-q");
  await git(root, "add", ".");
  await git(root, "commit", "-q", "-m", "release");
  await git(root, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
  return { root, context };
}

test("the committed lock is the placeholder: a checkout's typecheck, tests and dev runs need no release", () => {
  const committed = readFileSync(join(import.meta.dir, "../../src/app/release-images.json"), "utf8");
  expect(isPlaceholderLock(builtLock())).toBe(true);
  expect(formatImageLock(parseImageLock(JSON.parse(committed)))).toBe(committed);
});

test("a compiled Household pulls only the digest its lock pins for its arch, and asks neither git nor the network", async () => {
  const never = async () => { throw new Error("a compiled Household asks no one"); };
  const sources = imageSources({ compiled: true, lock: () => LOCK, version: "1.0.0", run: never, fetchImpl: never as unknown as typeof fetch, env: {} });
  for (const [arch, manifest, config] of [["arm64", D("3"), D("4")], ["x64", D("1"), D("2")]] as const) {
    const source = await imageSources({ compiled: true, lock: () => LOCK, version: "1.0.0", arch, run: never, env: {} })(IMAGE, "/$bunfs/agent");
    expect(source).toEqual({ kind: "pinned", pin: { ref: `ghcr.io/underwear/${IMAGE}@${manifest}`, manifest, config, index: D("0") } });
  }
  // Never a tag, never a build: HOUSEHOLD_BUILD_IMAGES means nothing to a release.
  const forced = await imageSources({ compiled: true, lock: () => LOCK, version: "1.0.0", arch: "arm64", run: never, env: { HOUSEHOLD_BUILD_IMAGES: "1" } })(IMAGE, "/ctx");
  expect(forced.kind === "pinned" && forced.pin.ref).toMatch(/^ghcr\.io\/underwear\/household-agent-x@sha256:[a-f0-9]{64}$/);
  expect((await sources(IMAGE, "/ctx")).kind).toBe("pinned");
  // With no folder at all (a release's bundled harness plugin has none): the lock's, by the image's name alone.
  expect(await sources(IMAGE, undefined)).toEqual(await sources(IMAGE, "/ctx"));
});

test("a compiled Household without its lock, with another release's, without the image or for another arch is unavailable, with words", async () => {
  const of = (lock: ImageLock, image = IMAGE, arch = "arm64") => imageSources({ compiled: true, lock: () => lock, version: "1.0.0", arch, env: {} })(image, "/ctx");
  expect(await of({ images: {} })).toEqual({ kind: "unavailable", reason: "this Household was compiled without its image lock, so it has no verified image to run bots on: install a release (install.sh) or run it from a checkout" });
  expect(await of({ ...LOCK, version: "0.9.0" })).toEqual({ kind: "unavailable", reason: "this Household's image lock is of release 0.9.0, not 1.0.0: reinstall the release" });
  expect(await of(LOCK, "household-agent-y")).toEqual({ kind: "unavailable", reason: "release v1.0.0 has no pinned household-agent-y image for arm64" });
  expect(await of(LOCK, IMAGE, "ia32")).toEqual({ kind: "unavailable", reason: "release v1.0.0 has no pinned household-agent-x image for ia32" });
});

test("a checkout at the release tag pins by the lock published with it (checked against SHA256SUMS), asked once; changes elsewhere do not matter", async () => {
  const { root, context } = await checkout();
  const site = downloads(published(formatImageLock(LOCK)));
  const sources = imageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl });
  writeFileSync(join(root, "README.md"), "changed\n");
  expect(await sources(IMAGE, context)).toEqual({ kind: "pinned", buildable: true, pin: { ref: `ghcr.io/underwear/${IMAGE}@${D("3")}`, manifest: D("3"), config: D("4"), index: D("0") } });
  expect(await sources(IMAGE, context)).toMatchObject({ kind: "pinned" });
  expect(site.asked.sort()).toEqual(["v1.0.0/SHA256SUMS", `v1.0.0/${LOCK_ASSET}`]);
});

test("a checkout at the release tag builds when the published lock is missing, does not match its sum, or is another release's", async () => {
  const { root, context } = await checkout();
  const lock = formatImageLock(LOCK);
  for (const files of [{}, published(lock, `${"0".repeat(64)}  ${LOCK_ASSET}\n`), published(lock, "abc  other\n"), published(formatImageLock({ ...LOCK, version: "1.0.1" })), published(formatImageLock({ images: {} })), published("{not json")]) {
    const site = downloads(files);
    expect(await imageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl })(IMAGE, context)).toEqual({ kind: "build" });
  }
});

test("a context changed from the release (committed or not, new files), no release tag, or HOUSEHOLD_BUILD_IMAGES=1: built here, the network not asked", async () => {
  const site = downloads(published(formatImageLock(LOCK)));
  const of = (root: string, context: string, env: Record<string, string> = site.env, version = "1.0.0") => imageSources({ compiled: false, root, version, arch: "arm64", env, fetchImpl: site.fetchImpl })(IMAGE, context);
  const edited = await checkout();
  writeFileSync(join(edited.context, "Dockerfile"), "FROM debian\n");
  expect(await of(edited.root, edited.context)).toEqual({ kind: "build" });
  await git(edited.root, "commit", "-q", "-am", "next");
  expect(await of(edited.root, edited.context)).toEqual({ kind: "build" });
  const added = await checkout();
  writeFileSync(join(added.context, "extra.sh"), "echo\n");
  expect(await of(added.root, added.context)).toEqual({ kind: "build" });
  const clean = await checkout();
  expect(await of(clean.root, clean.context, site.env, "2.0.0")).toEqual({ kind: "build" });
  expect(await of(clean.root, clean.context, { ...site.env, HOUSEHOLD_BUILD_IMAGES: "1" })).toEqual({ kind: "build" });
  expect(site.asked).toEqual([]);
});

test("publishedLock reads the sum line in either sha256sum form", async () => {
  const lock = formatImageLock(LOCK);
  const site = downloads(published(lock, `${sha256(lock)} *${LOCK_ASSET}\n`));
  expect(await publishedLock("1.0.0", "https://downloads.test", site.fetchImpl)).toEqual(LOCK);
});

test("publishedLock gives each file 15 s, a stalled body included, and reads at most 64 KiB: a slow or oversized answer is no lock", async () => {
  expect(LOCK_FETCH_MS).toBe(15_000);
  expect(LOCK_MAX_BYTES).toBe(64 * 1024);
  const lock = formatImageLock(LOCK);
  const files = published(lock);
  const signals: (AbortSignal | undefined)[] = [];
  // No answer until aborted, or headers at once and a body that never ends.
  const hanging = (async (_url: string | URL | Request, init?: RequestInit) => { signals.push(init?.signal ?? undefined); return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))); }) as typeof fetch;
  const stalled = (async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("{")); } }))) as unknown as typeof fetch;
  for (const fetchImpl of [hanging, stalled]) {
    const started = Date.now();
    expect(await publishedLock("1.0.0", "https://downloads.test", fetchImpl, { timeoutMs: 50 })).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
  }
  expect(signals.every((signal) => signal instanceof AbortSignal)).toBe(true);
  // Over the cap (a padded file whose sum is right all the same): refused; under it, read.
  const padded = lock + " ".repeat(LOCK_MAX_BYTES);
  expect(await publishedLock("1.0.0", "https://downloads.test", downloads(published(padded)).fetchImpl)).toBeUndefined();
  expect(await publishedLock("1.0.0", "https://downloads.test", downloads(files).fetchImpl)).toEqual(LOCK);
}, 10_000);

test("an image microsandbox describes in a way not understood is a failure in doctor, said as such, not as another image", () => {
  const pin = { ref: `ghcr.io/underwear/${IMAGE}@${D("3")}`, manifest: D("3"), config: D("4"), index: D("0") };
  expect(imageStatusLine({ harness: "x", source: { kind: "pinned", pin }, state: "unreadable" })).toEqual({ ok: false, text: `image of x: pinned ${D("3").slice(0, 19)}…: microsandbox's description of it was not understood, so it cannot be verified (is microsandbox the pinned version?)` });
});
