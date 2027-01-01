import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCK_ASSET, type ImageStatus } from "../../src/app/agent-images";
import { publishedLock as v028PublishedLock } from "../fixtures/v028-image-lock/published-lock";
import { builtScoutLock, publishedScoutLock, SCOUT_LOCK_ASSET, scoutImageContext, scoutImageKey, ScoutImageReadiness, scoutImages, scoutImageSources, scoutImageStatuses, scoutImageStatusLine, type ScoutImageSource } from "../../src/app/scout-images";
import { formatImageLock, type ImageLock, type PreparedImage } from "../../src/core/image-lock";
import { formatScoutImageLock, isPlaceholderScoutLock, type ScoutImageLock } from "../../src/core/scout-image-lock";
import { reportImages } from "../../src/cli/images";
import { runCommand } from "../../src/infra/process";
import { tempDir } from "../helpers";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const COMMIT = "a".repeat(40);
const SCOUT = "household-scout-x";
const LOCK: ImageLock = { version: "1.0.0", registry: "ghcr.io/underwear", revision: COMMIT, images: { "household-agent-x": { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } } };
const SCOUTS: ScoutImageLock = {
  scoutLock: 1, version: "1.0.0", registry: "ghcr.io/underwear", revision: COMMIT,
  images: { [SCOUT]: { parent: "household-agent-x", index: D("5"), platforms: {
    amd64: { manifest: D("6"), config: D("7"), parentManifest: D("1"), builtAt: "2026-12-30T10:00:00.000Z" },
    arm64: { manifest: D("8"), config: D("9"), parentManifest: D("3"), builtAt: "2026-12-30T10:00:00.000Z" },
  } } },
};
const ARM64_PIN = { ref: `ghcr.io/underwear/${SCOUT}@${D("8")}`, manifest: D("8"), config: D("9"), index: D("5"), parent: `ghcr.io/underwear/household-agent-x@${D("3")}`, builtAt: "2026-12-30T10:00:00.000Z" };
const sha256 = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const never = async () => { throw new Error("asks no one"); };

const git = async (root: string, ...args: string[]) => {
  const result = await runCommand(["git", "-C", root, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args]);
  if (!result.ok) throw new Error(result.stderr);
};
/** A checkout with a scout folder and a harness image folder at release tag v1.0.0. */
async function checkout() {
  const root = tempDir();
  const scout = join(root, "scout"), parent = join(root, "agent");
  for (const dir of [scout, parent]) { mkdirSync(dir); writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n"); }
  await git(root, "init", "-q");
  await git(root, "add", ".");
  await git(root, "commit", "-q", "-m", "release");
  await git(root, "tag", "-a", "v1.0.0", "-m", "v1.0.0");
  return { root, scout, parent };
}
/** A release's download folder serving `files` (`v1.0.0/<file>`), counting what is asked. */
function downloads(files: Record<string, string>) {
  const asked: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    const path = String(url).replace("https://downloads.test/", "");
    asked.push(path);
    return Object.hasOwn(files, path) ? new Response(files[path]) : new Response("no", { status: 404 });
  }) as typeof fetch;
  return { asked, fetchImpl, env: { HOUSEHOLD_DOWNLOADS: "https://downloads.test" } };
}
/** A release publishing both locks, both in its SHA256SUMS (`sums` overrides). */
const release = (scout = formatScoutImageLock(SCOUTS), lock = formatImageLock(LOCK), sums = `${sha256(lock)}  ${LOCK_ASSET}\n${sha256(scout)}  ${SCOUT_LOCK_ASSET}\nabc  household-v1.0.0-linux-x64.tar.gz\n`) =>
  ({ [`v1.0.0/${LOCK_ASSET}`]: lock, [`v1.0.0/${SCOUT_LOCK_ASSET}`]: scout, "v1.0.0/SHA256SUMS": sums });

test("the committed scout lock is the placeholder; the scout folder is a checkout's alone, and each harness image gets one scout image", () => {
  expect(isPlaceholderScoutLock(builtScoutLock())).toBe(true);
  expect(scoutImageContext("/repo", false)).toBe("/repo/src/scout-image");
  expect(scoutImageContext("/repo", true)).toBeUndefined();
  expect(scoutImages([{ harness: "b (plugin off)", image: "household-agent-b", context: "/b" }, { harness: "a", image: "household-agent-a" }], "/scout")).toEqual([
    { harness: "b (plugin off)", image: "household-scout-b", context: "/scout", parentContext: "/b" },
    { harness: "a", image: "household-scout-a", context: "/scout" },
  ]);
});

test("compiled: the embedded scout lock's digest for the arch, never a build or the network; unavailable with words otherwise", async () => {
  const of = (scoutLock: () => ScoutImageLock, { lock = LOCK, arch = "arm64", image = SCOUT } = {}) =>
    scoutImageSources({ compiled: true, scoutLock, lock: () => lock, version: "1.0.0", arch, run: never, fetchImpl: never as unknown as typeof fetch, env: { HOUSEHOLD_BUILD_IMAGES: "1" } })(image, undefined, undefined);
  expect(await of(() => SCOUTS)).toEqual({ kind: "pinned", pin: ARM64_PIN });
  expect(await of(() => SCOUTS, { arch: "x64" })).toMatchObject({ kind: "pinned", pin: { manifest: D("6"), parent: `ghcr.io/underwear/household-agent-x@${D("1")}` } });
  expect(await of(() => ({ scoutLock: 1, images: {} }))).toEqual({ kind: "unavailable", reason: "this Household was compiled without its scout image lock, so scouts have no standard image: install a release (install.sh) or run it from a checkout" });
  expect(await of(() => ({ ...SCOUTS, version: "0.9.0" }))).toEqual({ kind: "unavailable", reason: "this Household's scout image lock is of release 0.9.0, not 1.0.0: reinstall the release" });
  expect(await of(() => { throw new Error("not a scout image lock: scoutLock: Invalid input"); })).toEqual({ kind: "unavailable", reason: "this Household's scout image lock cannot be read (not a scout image lock: scoutLock: Invalid input): reinstall the release" });
  const moved = { ...LOCK, images: { "household-agent-x": { ...LOCK.images["household-agent-x"]!, platforms: { ...LOCK.images["household-agent-x"]!.platforms, arm64: { manifest: D("e"), config: D("4") } } } } };
  expect(await of(() => SCOUTS, { lock: moved })).toEqual({ kind: "unavailable", reason: `this Household's scout image lock does not go with its harness images (${SCOUT} for arm64 is built on ${D("3")}, not the ${D("e")} its image lock pins): reinstall the release` });
  // A harness the release built no scout image for (an unsupported one), or an arch CI does not build.
  expect(await of(() => SCOUTS, { image: "household-scout-y" })).toEqual({ kind: "unavailable", reason: "release v1.0.0 has no standard scout image household-scout-y for arm64" });
  expect(await of(() => SCOUTS, { arch: "ia32" })).toEqual({ kind: "unavailable", reason: `release v1.0.0 has no standard scout image ${SCOUT} for ia32` });
});

test("a checkout at the release tag pins by the scout lock published with it, checked against SHA256SUMS and the image lock; asked once", async () => {
  const { root, scout, parent } = await checkout();
  const site = downloads(release());
  const sources = scoutImageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl });
  expect(await sources(SCOUT, scout, parent)).toEqual({ kind: "pinned", buildable: true, pin: ARM64_PIN });
  expect((await sources(SCOUT, scout, parent)).kind).toBe("pinned");
  expect(site.asked.sort()).toEqual(["v1.0.0/SHA256SUMS", `v1.0.0/${LOCK_ASSET}`, `v1.0.0/${SCOUT_LOCK_ASSET}`]);
  // One the published lock lacks (a harness with no scout image): built here.
  expect(await sources("household-scout-y", scout, parent)).toEqual({ kind: "build" });
});

test("a checkout at the release tag builds when the published scout lock is missing, unsummed, malformed, another release's, or not on its image lock", async () => {
  const { root, scout, parent } = await checkout();
  const moved = formatImageLock({ ...LOCK, images: { "household-agent-x": { ...LOCK.images["household-agent-x"]!, index: D("e"), platforms: { ...LOCK.images["household-agent-x"]!.platforms, amd64: { manifest: D("e"), config: D("2") } } } } });
  const cases = [
    {}, // a release before scout images
    (({ [`v1.0.0/${SCOUT_LOCK_ASSET}`]: _, ...rest }) => rest)(release()),
    release(undefined, undefined, `${sha256(formatImageLock(LOCK))}  ${LOCK_ASSET}\n`),
    release(undefined, undefined, `${sha256(formatImageLock(LOCK))}  ${LOCK_ASSET}\n${"0".repeat(64)}  ${SCOUT_LOCK_ASSET}\n`),
    release("{not json"),
    release(formatScoutImageLock({ ...SCOUTS, version: "1.0.1" })),
    release(formatScoutImageLock({ scoutLock: 1, images: {} })),
    release(JSON.stringify({ ...SCOUTS, scoutLock: 2 })),
    release(undefined, moved),
  ];
  for (const files of cases) {
    const site = downloads(files);
    expect(await scoutImageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl })(SCOUT, scout, parent)).toEqual({ kind: "build" });
  }
  expect(await publishedScoutLock("1.0.0", "https://downloads.test", downloads(release()).fetchImpl)).toEqual(SCOUTS);
});

test("a dirty checkout (its scout folder or its harness image folder changed, new files), no tag, or HOUSEHOLD_BUILD_IMAGES=1: built here, the network not asked; no folder: unavailable", async () => {
  const site = downloads(release());
  const of = (root: string, scout: string | undefined, parent: string | undefined, env: Record<string, string> = site.env, version = "1.0.0") =>
    scoutImageSources({ compiled: false, root, version, arch: "arm64", env, fetchImpl: site.fetchImpl })(SCOUT, scout, parent);
  const edited = await checkout();
  writeFileSync(join(edited.scout, "Dockerfile"), "FROM debian\n");
  expect(await of(edited.root, edited.scout, edited.parent)).toEqual({ kind: "build" });
  const parentEdited = await checkout();
  writeFileSync(join(parentEdited.parent, "extra.sh"), "echo\n");
  expect(await of(parentEdited.root, parentEdited.scout, parentEdited.parent)).toEqual({ kind: "build" });
  const clean = await checkout();
  expect(await of(clean.root, clean.scout, clean.parent, site.env, "2.0.0")).toEqual({ kind: "build" });
  expect(await of(clean.root, clean.scout, clean.parent, { ...site.env, HOUSEHOLD_BUILD_IMAGES: "1" })).toEqual({ kind: "build" });
  expect(site.asked).toEqual([]);
  expect(await of(clean.root, undefined, clean.parent)).toMatchObject({ kind: "unavailable" });
  expect(await of(clean.root, clean.scout, undefined)).toMatchObject({ kind: "unavailable" });
});

test("v0.28's reader of a release (frozen) ignores the scout lock beside its own: it asks only its two files, and SHA256SUMS' extra line changes nothing", async () => {
  const site = downloads(release());
  expect(await v028PublishedLock("1.0.0", "https://downloads.test", site.fetchImpl)).toEqual(LOCK);
  expect(site.asked.sort()).toEqual(["v1.0.0/SHA256SUMS", `v1.0.0/${LOCK_ASSET}`]);
});

test("a scout folder missing from a checkout (sparse, deleted) is unavailable, said as such, and stops nothing else", async () => {
  const { root, scout, parent } = await checkout();
  const site = downloads(release());
  const sources = scoutImageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl });
  expect(await sources(SCOUT, join(root, "gone"), parent)).toEqual({ kind: "unavailable", reason: `its folder ${join(root, "gone")} is missing from this checkout` });
  expect(await sources(SCOUT, scout, join(root, "gone"))).toEqual({ kind: "unavailable", reason: `its folder ${join(root, "gone")} is missing from this checkout` });
  // Statuses go on for every image, a source that throws included, and never reach msb for an unavailable one.
  const inspected: string[] = [];
  const statuses = await scoutImageStatuses(
    [{ harness: "x", image: SCOUT, context: join(root, "gone"), parentContext: parent }, { harness: "y", image: "household-scout-y", context: scout, parentContext: parent }],
    async (image, context, parentContext) => { if (image === "household-scout-y") throw new Error("broken"); return sources(image, context, parentContext); },
    async (ref) => { inspected.push(ref); return { ok: false, stdout: "" }; },
  );
  expect(statuses.map((each) => [each.harness, each.source.kind])).toEqual([["x", "unavailable"], ["y", "unavailable"]]);
  expect(statuses[1]!.source).toEqual({ kind: "unavailable", reason: "where it comes from could not be told (broken)" });
  expect(inspected).toEqual([]);
  expect(site.asked).toEqual([]);
});

test("the standard scout image's lines in house images: pinned, built here or unavailable; house images pull downloads a pinned one as it does a harness's", async () => {
  const scout = (source: ScoutImageSource, state?: ImageStatus["state"]): ImageStatus<ScoutImageSource> => ({ harness: "x", source, ...(state ? { state } : {}) });
  const pinned = { kind: "pinned" as const, pin: ARM64_PIN };
  const head = `standard scout image of x: pinned ${D("8").slice(0, 19)}…, built 2026-12-30 on ${D("3").slice(0, 19)}…`;
  expect(scoutImageStatusLine(scout(pinned, "verified"))).toEqual({ ok: true, text: `${head}, downloaded and verified` });
  expect(scoutImageStatusLine(scout(pinned, "absent"))).toEqual({ ok: true, text: `${head}, not downloaded yet: downloaded and verified ahead of a run while some workspace has scouts on, or when a scout needs it (or now: \`house images pull\`)` });
  expect(scoutImageStatusLine(scout(pinned, "mismatch")).ok).toBe(false);
  expect(scoutImageStatusLine(scout(pinned, "unreadable")).ok).toBe(false);
  expect(scoutImageStatusLine(scout(pinned, "unknown"))).toEqual({ ok: true, text: `${head}, not checked: microsandbox could not be asked` });
  // QA m3: a checkout's is not ready until Docker builds it, and pull does not build it: a line to know, never a tick.
  const built = "standard scout image of x: not pinned in this development checkout, so it is built here with Docker on first use (or ahead of a run while some workspace has scouts on); until then it is not ready, and `house images pull` does not build it";
  expect(scoutImageStatusLine(scout({ kind: "build" }))).toEqual({ ok: true, warning: true, text: built });
  // Nothing says it is only listed any more: scouts boot it.
  for (const state of ["verified", "absent", "mismatch", "unreadable", "unknown"] as const) expect(scoutImageStatusLine(scout(pinned, state)).text).not.toMatch(/listed only|do not use it/);
  expect(scoutImageStatusLine(scout({ kind: "unavailable", reason: "why" }))).toEqual({ ok: false, text: "standard scout image of x: why" });

  const harnessPin = { ref: `ghcr.io/underwear/household-agent-x@${D("3")}`, manifest: D("3"), config: D("4"), index: D("0") };
  const run = async (pull: boolean, scouts: ImageStatus<ScoutImageSource>[]) => {
    const lines: string[] = [], pulled: string[] = [];
    const failed = await reportImages({ statuses: [{ harness: "x", source: { kind: "pinned", pin: harnessPin }, state: "absent" }], scouts, pull, pullPinned: async (pin) => { pulled.push(pin.ref); }, say: (text) => lines.push(text) });
    return { failed, lines, pulled };
  };
  expect(await run(true, [scout(pinned, "absent")])).toEqual({
    failed: false,
    pulled: [harnessPin.ref, ARM64_PIN.ref],
    lines: [`✓ image of x: pinned ${D("3").slice(0, 19)}…, downloaded and verified`, `✓ ${head}, downloaded and verified`],
  });
  // Without pull: listed, never pulled; a verified one is not pulled again.
  expect(await run(false, [scout(pinned, "absent")])).toMatchObject({ failed: false, pulled: [] });
  expect((await run(true, [scout(pinned, "verified")])).pulled).toEqual([harnessPin.ref]);
  // One whose download fails: said, and the exit is a failure.
  const lines: string[] = [];
  const failed = await reportImages({ statuses: [], scouts: [scout(pinned, "absent")], pull: true, pullPinned: async () => { throw new Error("registry down"); }, say: (text) => lines.push(text) });
  expect({ failed, lines }).toEqual({ failed: true, lines: ["✗ standard scout image of x: registry down"] });
  expect(await run(false, [scout(pinned, "mismatch")])).toMatchObject({ failed: true, pulled: [] });
  expect((await run(false, [scout({ kind: "unavailable", reason: "why" })])).lines.at(-1)).toBe("✗ standard scout image of x: why");
  // A checkout's with pull: nothing pulled for it, and it says so with "!", not a tick; the exit is no failure.
  expect(await run(true, [scout({ kind: "build" })])).toEqual({ failed: false, pulled: [harnessPin.ref], lines: [`✓ image of x: pinned ${D("3").slice(0, 19)}…, downloaded and verified`, `! ${built}`] });
});

test("a checkout at the release tag says so when the published scout lock's build time is in the future, as CI refuses it", async () => {
  const { root, scout, parent } = await checkout();
  const future = { ...SCOUTS, images: { [SCOUT]: { ...SCOUTS.images[SCOUT]!, platforms: { ...SCOUTS.images[SCOUT]!.platforms, arm64: { ...SCOUTS.images[SCOUT]!.platforms.arm64, builtAt: "2099-01-01T00:00:00Z" } } } } };
  const of = (lock: ScoutImageLock, now: number) => {
    const site = downloads(release(formatScoutImageLock(lock)));
    return scoutImageSources({ compiled: false, root, version: "1.0.0", arch: "arm64", env: site.env, fetchImpl: site.fetchImpl, now: () => now })(SCOUT, scout, parent);
  };
  expect(await of(future, Date.parse("2026-12-30T12:00:00Z"))).toEqual({ kind: "unavailable", reason: `release v1.0.0's published scout image lock cannot be believed: ${SCOUT} for arm64 says it was built at 2099-01-01T00:00:00Z, in the future` });
  expect(await of(SCOUTS, Date.parse("2026-12-30T12:00:00Z"))).toMatchObject({ kind: "pinned" });
  // Within the skew: believed.
  expect(await of(SCOUTS, Date.parse("2026-12-30T09:55:00Z"))).toMatchObject({ kind: "pinned" });
});

/** A preparation the test settles: each one made, with its own signal, resolved or failed by hand. */
function preparations() {
  const made: { signal: AbortSignal; resolve: (image: PreparedImage) => void; reject: (error: Error) => void; ended: boolean }[] = [];
  const make = (signal: AbortSignal) => new Promise<PreparedImage>((resolve, reject) => {
    const entry = { signal, resolve, reject, ended: false };
    made.push(entry);
    // A cancelled download ends a moment after its signal (msb's process is killed).
    signal.addEventListener("abort", () => setTimeout(() => { entry.ended = true; reject(new Error("cancelled")); }, 20), { once: true });
  });
  return { made, make };
}
const READY: PreparedImage = { kind: "built", ref: "household-scout-x", id: "sha256:x" };

test("scout image readiness, keyed by the frozen image: two waiters share one preparation; one leaving stops only its own wait, the last one leaving cancels it", async () => {
  const readiness = new ScoutImageReadiness();
  const { made, make } = preparations();
  const key = scoutImageKey("x", { label: "standard scout image of X", release: "1.0.0", digest: D("4") });
  expect(key).toBe(`household-scout-x@1.0.0@${D("4")}`);
  // Another release's image, or one built here, is another key: never shared with it.
  expect(scoutImageKey("x", { label: "l", release: "1.0.1", digest: D("4") })).not.toBe(key);
  expect(scoutImageKey("x", { label: "l", release: "1.0.0", built: "checkout" })).toBe("household-scout-x@1.0.0@checkout");
  const first = new AbortController(), second = new AbortController();
  const a = readiness.ready(key, make, first.signal);
  const b = readiness.ready(key, make, second.signal);
  await Bun.sleep(0);
  expect(made).toHaveLength(1);
  expect(readiness.waiting(key)).toBe(2);
  first.abort();
  await expect(a).rejects.toThrow("no longer waited for");
  expect(made[0]!.signal.aborted).toBe(false); // the other still waits
  made[0]!.resolve(READY);
  expect(await b).toEqual(READY);
  expect(readiness.waiting(key)).toBe(0);
  // Settled: nothing kept; the next run starts a fresh preparation (a look at what microsandbox holds).
  const c = new AbortController();
  const again = readiness.ready(key, make, c.signal);
  await Bun.sleep(0);
  expect(made).toHaveLength(2);
  // Alone and leaving: its preparation is cancelled, and a run after it starts afresh.
  c.abort();
  await expect(again).rejects.toThrow("no longer waited for");
  expect(made[1]!.signal.aborted).toBe(true);
  const d = readiness.ready(key, make, new AbortController().signal);
  await Bun.sleep(0);
  expect(made).toHaveLength(3);
  made[2]!.reject(new Error("could not download the image"));
  await expect(d).rejects.toThrow("could not download the image");
});

test("scout image readiness drains at the stop: every preparation cancelled and waited for, nothing new started; a prefetch waits until then", async () => {
  const readiness = new ScoutImageReadiness();
  const { made, make } = preparations();
  const failed: unknown[] = [];
  readiness.prefetch("k1", make, (error) => failed.push(error));
  readiness.prefetch("k1", make); // one already under way: not started twice
  await Bun.sleep(0);
  expect(made).toHaveLength(1);
  // A run joins the prefetch; leaving, it cancels nothing: the prefetch still waits.
  const run = new AbortController();
  const waited = readiness.ready("k1", make, run.signal);
  run.abort();
  await expect(waited).rejects.toThrow();
  expect(made[0]!.signal.aborted).toBe(false);
  const other = readiness.ready("k2", make, new AbortController().signal);
  await Bun.sleep(0);
  const stopped = readiness.stop();
  let done = false;
  void stopped.then(() => { done = true; });
  await Bun.sleep(5);
  expect(made.every((each) => each.signal.aborted)).toBe(true);
  expect(done).toBe(false); // waits for the downloads to end
  await stopped;
  expect(made.every((each) => each.ended)).toBe(true);
  await expect(other).rejects.toThrow();
  expect(failed).toEqual([]); // a prefetch cancelled by the stop is no failure
  await expect(readiness.ready("k3", make, new AbortController().signal)).rejects.toThrow("Household is stopping");
  readiness.prefetch("k4", make);
  expect(made).toHaveLength(2);
});
