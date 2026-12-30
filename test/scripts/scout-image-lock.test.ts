import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileWithLocks, downloadReleased, embeddedImageLock, embeddedScoutLock, legDone, lockFor, PARENT_LABEL, parentOf, releaseScoutLock, REVISION_LABEL, scoutLockDigests, scoutLockFor, scoutsPublished, SIGNER_WORKFLOW, type Attest, type Gh, type ImageTools } from "../../scripts/image-lock";
import { formatImageLock, type ImageLock } from "../../src/core/image-lock";
import { formatScoutImageLock, type ScoutImageLock } from "../../src/core/scout-image-lock";
import { tempDir } from "../helpers";

// The scout images' part of scripts/image-lock.ts: the parent a scout leg is built on, a kept scout leg, adoption of
// an existing scout tag (its parent and layers), the scout lock and what a release may embed. No network, no Docker:
// the registry and the attestations are fakes answering as `docker buildx imagetools inspect` and `gh attestation
// verify` do.

const D = (c: string) => `sha256:${c.repeat(64)}`;
const COMMIT = "1".repeat(40), OTHER = "2".repeat(40);
const REGISTRY = "ghcr.io/underwear";
const HARNESS = "household-agent-a", SCOUT = "household-scout-a";
const BUILT = "2026-12-30T10:00:00.123456789Z";

type Arch = { manifest: string; config: string; revision?: string; labels?: Record<string, string>; created?: string; layers?: string[] };
type Image = { index?: string; arches: Record<string, Arch>; legs?: Record<string, string> };

/** A registry as imagetools shows it: per image its tag's index, each arch's manifest, config and labels, the per-arch tags. */
function registry(images: Record<string, Image>): ImageTools {
  return async (args) => {
    const [ref, flag, format] = args as [string, string, string?];
    const at = /^ghcr\.io\/underwear\/([^:@]+)(?::(.+)|@(.+))$/.exec(ref);
    const image = at && Object.hasOwn(images, at[1]!) ? images[at[1]!] : undefined;
    const missing = { ok: false, stdout: "", stderr: `ERROR: ${ref}: not found\n` };
    if (!image) return missing;
    if (at![2] && flag === "--format" && format === "{{json .Manifest}}") {
      const leg = /^v[\d.]+-(amd64|arm64)$/.exec(at![2])?.[1];
      if (leg) return image.legs?.[leg] ? { ok: true, stdout: JSON.stringify({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: image.legs[leg] }), stderr: "" } : missing;
      if (!image.index) return missing;
      const manifests = Object.entries(image.arches).map(([architecture, { manifest }]) => ({ digest: manifest, platform: { architecture, os: "linux" } }));
      return { ok: true, stdout: JSON.stringify({ mediaType: "application/vnd.oci.image.index.v1+json", digest: image.index, manifests }), stderr: "" };
    }
    const slot = Object.entries(image.arches).find(([, { manifest }]) => manifest === at![3]);
    if (!slot) return missing;
    const [name, arch] = slot;
    if (flag === "--raw") return { ok: true, stdout: JSON.stringify({ config: { digest: arch.config } }), stderr: "" };
    const labels = { ...(arch.revision ? { [REVISION_LABEL]: arch.revision } : {}), ...arch.labels };
    return { ok: true, stdout: JSON.stringify({ architecture: name, os: "linux", ...(arch.created ? { created: arch.created } : {}), config: { Labels: labels }, rootfs: { type: "layers", diff_ids: arch.layers ?? [] } }), stderr: "" };
  };
}

/** `gh attestation verify`: `provenance` maps a manifest digest to the commit it was attested at by images.yml. */
function attestations(provenance: Record<string, string>): Attest {
  return async (ref, commit) => {
    const digest = ref.slice(ref.indexOf("@") + 1);
    const found = Object.hasOwn(provenance, digest) ? provenance[digest] : undefined;
    if (!found || (commit !== undefined && found !== commit)) return { ok: false, stdout: "", stderr: "Error: no matching attestations\n" };
    const certificate = { sourceRepositoryDigest: found, buildSignerURI: `https://github.com/${SIGNER_WORKFLOW}@refs/tags/v1.2.3`, runnerEnvironment: "github-hosted" };
    return { ok: true, stdout: JSON.stringify([{ verificationResult: { signature: { certificate }, statement: { subject: [{ name: ref.slice(0, ref.indexOf("@")), digest: { sha256: digest.slice(7) } }] } } }]), stderr: "" };
  };
}

const parentLayers = { amd64: [D("a"), D("b")], arm64: [D("c"), D("d")] };
const harness = (): Image => ({
  index: D("0"), legs: { amd64: D("1"), arm64: D("3") },
  arches: { amd64: { manifest: D("1"), config: D("2"), revision: COMMIT, layers: parentLayers.amd64 }, arm64: { manifest: D("3"), config: D("4"), revision: COMMIT, layers: parentLayers.arm64 } },
});
const scoutArch = (manifest: string, config: string, parent: string, layers: string[], extra: Partial<Arch> = {}): Arch => ({ manifest, config, revision: COMMIT, labels: { [PARENT_LABEL]: `${REGISTRY}/${HARNESS}@${parent}` }, created: BUILT, layers: [...layers, D("f")], ...extra });
const scout = (arches: Partial<Record<"amd64" | "arm64", Partial<Arch>>> = {}): Image => ({
  index: D("5"), legs: { amd64: D("6"), arm64: D("8") },
  arches: { amd64: scoutArch(D("6"), D("7"), D("1"), parentLayers.amd64, arches.amd64), arm64: scoutArch(D("8"), D("9"), D("3"), parentLayers.arm64, arches.arm64) },
});
const ATTESTED = attestations({ [D("1")]: COMMIT, [D("3")]: COMMIT, [D("6")]: COMMIT, [D("8")]: COMMIT });
const HARNESS_LOCK: ImageLock = { version: "1.2.3", registry: REGISTRY, revision: COMMIT, images: { [HARNESS]: { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } } };
const SCOUT_LOCK: ScoutImageLock = {
  scoutLock: 1, version: "1.2.3", registry: REGISTRY, revision: COMMIT,
  images: { [SCOUT]: { parent: HARNESS, index: D("5"), platforms: {
    amd64: { manifest: D("6"), config: D("7"), parentManifest: D("1"), builtAt: "2026-12-30T10:00:00.123Z" },
    arm64: { manifest: D("8"), config: D("9"), parentManifest: D("3"), builtAt: "2026-12-30T10:00:00.123Z" },
  } } },
};

function digests(legs: Record<string, Record<string, string>> = {}): string {
  const dir = tempDir();
  for (const [image, arches] of Object.entries(legs)) for (const [arch, digest] of Object.entries(arches)) writeFileSync(join(dir, `${image}-${arch}`), `${digest}\n`);
  return dir;
}
const adoption = (dir = digests()) => ({ registry: REGISTRY, tag: "v1.2.3", commit: COMMIT, digests: dir });

test("parent: the harness image's arch as this run merged it, attested at the commit and labelled with it; anything else refused", async () => {
  const of = (images: Record<string, Image>, { dir = digests(), attest = ATTESTED, arch = "arm64" as "amd64" | "arm64" } = {}) => parentOf(registry(images), attest, { ...adoption(dir), image: HARNESS, arch });
  expect(await of({ [HARNESS]: harness() })).toEqual({ ref: `${REGISTRY}/${HARNESS}@${D("3")}`, manifest: D("3") });
  expect(await of({ [HARNESS]: harness() }, { dir: digests({ [HARNESS]: { amd64: D("1"), arm64: D("3"), index: D("0") } }), arch: "amd64" })).toEqual({ ref: `${REGISTRY}/${HARNESS}@${D("1")}`, manifest: D("1") });
  await expect(of({})).rejects.toThrow(`${REGISTRY}/${HARNESS}:v1.2.3: not found, so no scout image can be built on it`);
  await expect(of({ [HARNESS]: harness() }, { dir: digests({ [HARNESS]: { arm64: D("e") } }) })).rejects.toThrow(`arm64 is ${D("3")}, not the ${D("e")} this run pushed`);
  await expect(of({ [HARNESS]: harness() }, { dir: digests({ [HARNESS]: { index: D("e") } }) })).rejects.toThrow(`index is ${D("0")}, not the ${D("e")} this run merged`);
  await expect(of({ [HARNESS]: harness() }, { attest: attestations({ [D("3")]: OTHER }) })).rejects.toThrow("no provenance attested by images.yml");
  const relabelled = harness();
  relabelled.arches.arm64!.revision = OTHER;
  await expect(of({ [HARNESS]: relabelled })).rejects.toThrow(`labelled with ${OTHER}, not ${COMMIT}`);
});

test("a scout leg is kept only when built on the parent this run verified", async () => {
  const of = (parent: string | undefined) => legDone(registry({ [SCOUT]: scout() }), ATTESTED, { ...adoption(), image: SCOUT, arch: "arm64", listed: async () => ({ ok: true, stdout: '{"attestations":[]}', stderr: "" }), ...(parent ? { parent } : {}) });
  expect(await of(`${REGISTRY}/${HARNESS}@${D("3")}`)).toBe(D("8"));
  await expect(of(`${REGISTRY}/${HARNESS}@${D("e")}`)).rejects.toThrow(`built on ${REGISTRY}/${HARNESS}@${D("3")}, not ${REGISTRY}/${HARNESS}@${D("e")}`);
});

test("scout-check: none yet goes ahead; one adopted on its adopted parent is published; one without its parent, or built on another, is refused", async () => {
  const of = (images: Record<string, Image>, attest = ATTESTED) => scoutsPublished(registry(images), attest, { ...adoption(), images: [SCOUT] });
  expect(await of({ [HARNESS]: harness() })).toBe(false);
  expect(await of({ [HARNESS]: harness(), [SCOUT]: scout() })).toBe(true);
  await expect(of({ [SCOUT]: scout() })).rejects.toThrow(`but its harness image ${HARNESS}:v1.2.3 does not`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout({ arm64: { labels: { [PARENT_LABEL]: `${REGISTRY}/${HARNESS}@${D("e")}` } } }) })).rejects.toThrow(`arm64 records ${REGISTRY}/${HARNESS}@${D("e")}, not ${REGISTRY}/${HARNESS}@${D("3")}`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout({ amd64: { layers: [D("e"), D("b"), D("f")] } }) })).rejects.toThrow(`amd64 is not built on the layers of ${REGISTRY}/${HARNESS}@${D("1")}`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout({ amd64: { layers: parentLayers.amd64 } }) })).rejects.toThrow("is not built on the layers");
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, attestations({ [D("1")]: COMMIT, [D("3")]: COMMIT, [D("6")]: COMMIT }))).rejects.toThrow(`${REGISTRY}/${SCOUT}@${D("8")}: no provenance`);
  await expect(scoutsPublished(registry({}), ATTESTED, { ...adoption(), images: [HARNESS] })).rejects.toThrow("not a scout image's name");
});

test("scout-lock: each scout image on the harness image the image lock pins, its build time from its config, in UTC", async () => {
  const of = (images: Record<string, Image>, lock = HARNESS_LOCK, extra: { releasedScouts?: ScoutImageLock; dir?: string } = {}) =>
    scoutLockFor(registry(images), ATTESTED, { ...adoption(extra.dir), images: [SCOUT], harnessLock: lock, ...(extra.releasedScouts ? { releasedScouts: extra.releasedScouts } : {}) });
  expect(await of({ [HARNESS]: harness(), [SCOUT]: scout() })).toEqual(SCOUT_LOCK);
  expect(await of({ [HARNESS]: harness(), [SCOUT]: scout() }, HARNESS_LOCK, { releasedScouts: SCOUT_LOCK, dir: digests({ [SCOUT]: { amd64: D("6"), arm64: D("8"), index: D("5") } }) })).toEqual(SCOUT_LOCK);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, HARNESS_LOCK, { releasedScouts: { ...SCOUT_LOCK, images: { [SCOUT]: { ...SCOUT_LOCK.images[SCOUT]!, index: D("e") } } } })).rejects.toThrow("not the image its release locked");
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, HARNESS_LOCK, { dir: digests({ [SCOUT]: { arm64: D("e") } }) })).rejects.toThrow(`its arm64 is ${D("8")}, not the ${D("e")} this run pushed`);
  // The parent the image lock pins, not just any attested image of the harness.
  const other: ImageLock = { ...HARNESS_LOCK, images: { [HARNESS]: { ...HARNESS_LOCK.images[HARNESS]!, platforms: { ...HARNESS_LOCK.images[HARNESS]!.platforms, arm64: { manifest: D("e"), config: D("4") } } } } };
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, other)).rejects.toThrow(`records ${REGISTRY}/${HARNESS}@${D("3")}, not ${REGISTRY}/${HARNESS}@${D("e")}`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, { ...HARNESS_LOCK, images: {} })).rejects.toThrow(`its harness image ${HARNESS} is not in the image lock`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout() }, { ...HARNESS_LOCK, revision: OTHER })).rejects.toThrow("the image lock is not this run's");
  await expect(of({ [HARNESS]: harness() })).rejects.toThrow(`${REGISTRY}/${SCOUT}:v1.2.3: not found`);
  await expect(of({ [HARNESS]: harness(), [SCOUT]: scout({ arm64: { created: undefined } }) })).rejects.toThrow("says no time it was built");
});

test("a release embeds only a complete scout lock of its own version, registry and commit, on the image lock it embeds", () => {
  const want = { version: "1.2.3", registry: REGISTRY, revision: COMMIT, images: [SCOUT], harnessLock: HARNESS_LOCK };
  expect(releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), want)).toEqual(SCOUT_LOCK);
  expect(() => releaseScoutLock(formatScoutImageLock({ scoutLock: 1, images: {} }), want)).toThrow("the scout image lock is the placeholder");
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, version: "1.2.4" })).toThrow("is of 1.2.3, not 1.2.4");
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, registry: "ghcr.io/other" })).toThrow("names registry ghcr.io/underwear, not ghcr.io/other");
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, revision: OTHER })).toThrow(`built from ${COMMIT}, not ${OTHER}`);
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, images: [SCOUT, "household-scout-b"] })).toThrow(`has ${SCOUT}; the release's harnesses need ${SCOUT}, household-scout-b`);
  const moved: ImageLock = { ...HARNESS_LOCK, images: { [HARNESS]: { ...HARNESS_LOCK.images[HARNESS]!, platforms: { ...HARNESS_LOCK.images[HARNESS]!.platforms, amd64: { manifest: D("e"), config: D("2") } } } } };
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, harnessLock: moved })).toThrow("does not go with the image lock");
  // Today's image lock is not a scout lock, and the other way round.
  expect(() => releaseScoutLock(formatImageLock(HARNESS_LOCK), want)).toThrow("not a scout image lock");
  expect(() => releaseScoutLock("{", want)).toThrow("not JSON");
});

test("compileWithLocks: both locks in place for the compile only, both placeholders back (also when it fails), and each checked in the binary", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "bin"));
  const lockFile = join(dir, "release-images.json"), scoutFile = join(dir, "release-scout-images.json"), binary = join(dir, "bin", "house");
  const placeholders = [formatImageLock({ images: {} }), formatScoutImageLock({ scoutLock: 1, images: {} })] as const;
  writeFileSync(lockFile, placeholders[0]);
  writeFileSync(scoutFile, placeholders[1]);
  const locks = [embeddedImageLock(lockFile, HARNESS_LOCK), embeddedScoutLock(scoutFile, SCOUT_LOCK)];
  const back = () => expect([readFileSync(lockFile, "utf8"), readFileSync(scoutFile, "utf8")]).toEqual([...placeholders]);
  const seen: string[] = [];
  const compile = () => { seen.push(readFileSync(scoutFile, "utf8")); writeFileSync(binary, `${readFileSync(lockFile, "utf8")}${readFileSync(scoutFile, "utf8")}`); };
  await compileWithLocks({ locks, compile, binary });
  expect(seen).toEqual([formatScoutImageLock(SCOUT_LOCK)]);
  back();
  await expect(compileWithLocks({ locks, compile: () => { throw new Error("bun build failed"); }, binary })).rejects.toThrow("bun build failed");
  back();
  // A binary with the image lock but not the scout lock: refused.
  await expect(compileWithLocks({ locks, compile: () => writeFileSync(binary, formatImageLock(HARNESS_LOCK)), binary })).rejects.toThrow(`${binary} does not embed the scout image lock (5 digests missing)`);
  back();
  expect(scoutLockDigests(SCOUT_LOCK)).toEqual([D("5"), D("6"), D("7"), D("1"), D("8"), D("9"), D("3")]);
});

const OURS_SCOUT = { [SCOUT]: { amd64: D("6"), arm64: D("8"), index: D("5") } };
const OURS_HARNESS = { [HARNESS]: { amd64: D("1"), arm64: D("3"), index: D("0") } };

test("a family this run merged must have all its digests: a lost artifact never quietly drops the comparison", async () => {
  const images = { [HARNESS]: harness(), [SCOUT]: scout() };
  const lock = (dir: string, merged?: boolean) => scoutLockFor(registry(images), ATTESTED, { ...adoption(dir), images: [SCOUT], harnessLock: HARNESS_LOCK, ...(merged ? { merged } : {}) });
  expect(await lock(digests(OURS_SCOUT), true)).toEqual(SCOUT_LOCK);
  expect(await lock(digests(), false)).toEqual(SCOUT_LOCK);
  await expect(lock(digests(), true)).rejects.toThrow(`this run merged ${SCOUT}, but its amd64 digest is missing`);
  await expect(lock(digests({ [SCOUT]: { amd64: D("6"), arm64: D("8") } }), true)).rejects.toThrow(`this run merged ${SCOUT}, but its index digest is missing`);
  // The harness images' lock and a scout leg's parent alike.
  await expect(lockFor(registry(images), ATTESTED, { ...adoption(digests()), images: [HARNESS], merged: true })).rejects.toThrow(`this run merged ${HARNESS}, but its amd64 digest is missing`);
  expect((await lockFor(registry(images), ATTESTED, { ...adoption(digests(OURS_HARNESS)), images: [HARNESS], merged: true })).images[HARNESS]?.index).toBe(D("0"));
  await expect(parentOf(registry(images), ATTESTED, { ...adoption(digests({ [HARNESS]: { amd64: D("1"), arm64: D("3") } })), image: HARNESS, arch: "arm64", merged: true })).rejects.toThrow("its index digest is missing");
});

test("adoption refuses a build time in the future, and a released scout lock whose any field differs: its parent, its parent's manifest, its build time", async () => {
  const images = { [HARNESS]: harness(), [SCOUT]: scout() };
  const lock = (extra: { releasedScouts?: ScoutImageLock; now?: number } = {}, of = images) => scoutLockFor(registry(of), ATTESTED, { ...adoption(), images: [SCOUT], harnessLock: HARNESS_LOCK, ...extra });
  await expect(lock({}, { [HARNESS]: harness(), [SCOUT]: scout({ arm64: { created: "2099-01-01T00:00:00Z" } }) })).rejects.toThrow("arm64 says it was built at 2099-01-01T00:00:00.000Z, in the future");
  await expect(lock({ now: Date.parse("2026-12-29T00:00:00Z") })).rejects.toThrow("in the future");
  expect(await lock({ now: Date.parse("2026-12-30T10:05:00Z") })).toEqual(SCOUT_LOCK);
  const released = (platform: Partial<ScoutImageLock["images"][string]["platforms"]["arm64"]>, parent?: string): ScoutImageLock => ({ ...SCOUT_LOCK, images: { [SCOUT]: { ...SCOUT_LOCK.images[SCOUT]!, ...(parent ? { parent } : {}), platforms: { ...SCOUT_LOCK.images[SCOUT]!.platforms, arm64: { ...SCOUT_LOCK.images[SCOUT]!.platforms.arm64, ...platform } } } } });
  expect(await lock({ releasedScouts: released({}) })).toEqual(SCOUT_LOCK);
  await expect(lock({ releasedScouts: released({ builtAt: "2026-12-30T09:00:00.000Z" }) })).rejects.toThrow("was built at 2026-12-30T10:00:00.123Z, its release locked 2026-12-30T09:00:00.000Z");
  await expect(lock({ releasedScouts: released({ parentManifest: D("e") }) })).rejects.toThrow(`is built on ${D("3")}, its release locked ${D("e")}`);
  await expect(lock({ releasedScouts: released({ config: D("e") }) })).rejects.toThrow(`has config ${D("9")}, its release locked ${D("e")}`);
  // The same moment written another way is the same build time.
  expect(await lock({ releasedScouts: released({ builtAt: "2026-12-30T10:00:00.123000Z" }) })).toEqual(SCOUT_LOCK);
  // A release's scout lock with a build time in the future is refused when a release embeds it.
  const want = { version: "1.2.3", registry: REGISTRY, revision: COMMIT, images: [SCOUT], harnessLock: HARNESS_LOCK };
  expect(() => releaseScoutLock(formatScoutImageLock(SCOUT_LOCK), { ...want, now: Date.parse("2026-12-01T00:00:00Z") })).toThrow("the scout image lock cannot be believed");
});

/** gh as `release download` answers: `assets` the release's files (none: no such release), `failing` an error for any download. */
function gh(assets: Record<string, string> | undefined, failing?: string): Gh & { asked: string[][] } {
  const asked: string[][] = [];
  const fake = (async (args: string[]) => {
    asked.push(args);
    if (failing) return { ok: false, stdout: "", stderr: `${failing}\n` };
    if (!assets) return { ok: false, stdout: "", stderr: "release not found\n" };
    const file = args[args.indexOf("--pattern") + 1]!, dir = args[args.indexOf("--dir") + 1]!;
    if (!Object.hasOwn(assets, file)) return { ok: false, stdout: "", stderr: "no assets match the file pattern\n" };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), assets[file]!);
    return { ok: true, stdout: "", stderr: "" };
  }) as Gh & { asked: string[][] };
  fake.asked = asked;
  return fake;
}
const sum = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

test("released: only a missing release or asset is absence; any other failure stops the run; each lock must match SHA256SUMS", async () => {
  const lock = formatImageLock(HARNESS_LOCK), scouts = formatScoutImageLock(SCOUT_LOCK);
  const sums = `${sum(lock)}  release-images.json\n${sum(scouts)}  release-scout-images.json\nabc  household-v1.2.3-linux-x64.tar.gz\n`;
  const of = (fake: Gh) => downloadReleased(fake, { repo: "underwear/household", tag: "v1.2.3", dir: tempDir() });
  expect(await of(gh({ "release-images.json": lock, "release-scout-images.json": scouts, SHA256SUMS: sums }))).toEqual(["release-images.json", "release-scout-images.json"]);
  // A release before scout images: its image lock alone. No such release (a dispatch on a tag never released): nothing.
  expect(await of(gh({ "release-images.json": lock, SHA256SUMS: `${sum(lock)}  release-images.json\n` }))).toEqual(["release-images.json"]);
  expect(await of(gh(undefined))).toEqual([]);
  // Any other failure is not absence.
  await expect(of(gh({}, "HTTP 401: Bad credentials (https://api.github.com/repos/underwear/household/releases/tags/v1.2.3)"))).rejects.toThrow("release-images.json of release v1.2.3 could not be downloaded (HTTP 401: Bad credentials");
  await expect(of(gh({}, "error connecting to api.github.com"))).rejects.toThrow("could not be downloaded (error connecting to api.github.com)");
  // A lock that does not match its line, or has none, or no SHA256SUMS at all.
  await expect(of(gh({ "release-images.json": lock, "release-scout-images.json": `${scouts} `, SHA256SUMS: sums }))).rejects.toThrow("release-scout-images.json of release v1.2.3 does not match its line in SHA256SUMS");
  await expect(of(gh({ "release-images.json": lock, "release-scout-images.json": scouts, SHA256SUMS: `${sum(lock)}  release-images.json\n` }))).rejects.toThrow("release-scout-images.json of release v1.2.3 does not match");
  await expect(of(gh({ "release-images.json": lock }))).rejects.toThrow("publishes release-images.json without a SHA256SUMS");
});

test("released: a lock the release's SHA256SUMS lists but that cannot be found is an error, not an older release", async () => {
  const lock = formatImageLock(HARNESS_LOCK), scouts = formatScoutImageLock(SCOUT_LOCK);
  const both = `${sum(lock)}  release-images.json\n${sum(scouts)}  release-scout-images.json\n`;
  const of = (fake: Gh) => downloadReleased(fake, { repo: "underwear/household", tag: "v1.2.3", dir: tempDir() });
  await expect(of(gh({ "release-images.json": lock, SHA256SUMS: both }))).rejects.toThrow("release v1.2.3's SHA256SUMS lists release-scout-images.json, but it could not be found");
  await expect(of(gh({ "release-scout-images.json": scouts, SHA256SUMS: both }))).rejects.toThrow("lists release-images.json, but it could not be found");
  // An older release, whose SHA256SUMS names no scout lock: its image lock alone, as before.
  expect(await of(gh({ "release-images.json": lock, SHA256SUMS: `${sum(lock)}  release-images.json\n` }))).toEqual(["release-images.json"]);
  // A release that publishes neither lock (older still), its SHA256SUMS naming only its archives.
  expect(await of(gh({ SHA256SUMS: "abc  household-v1.2.3-linux-x64.tar.gz\n" }))).toEqual([]);
});

test("a dispatch's published scout lock must be this release's whole: its version, registry, commit and image set", async () => {
  const images = { [HARNESS]: harness(), [SCOUT]: scout() };
  const check = (releasedScouts: ScoutImageLock) => scoutsPublished(registry(images), ATTESTED, { ...adoption(), images: [SCOUT], releasedScouts });
  const lock = (releasedScouts: ScoutImageLock) => scoutLockFor(registry(images), ATTESTED, { ...adoption(), images: [SCOUT], harnessLock: HARNESS_LOCK, releasedScouts });
  expect(await check(SCOUT_LOCK)).toBe(true);
  expect(await lock(SCOUT_LOCK)).toEqual(SCOUT_LOCK);
  const wrong: [ScoutImageLock, string][] = [
    [{ ...SCOUT_LOCK, version: "9.9.9" }, "it is of release 9.9.9, not 1.2.3"],
    [{ ...SCOUT_LOCK, registry: "ghcr.io/other" }, "it names registry ghcr.io/other, not ghcr.io/underwear"],
    [{ ...SCOUT_LOCK, revision: "e".repeat(40) }, `its images were built from ${"e".repeat(40)}, not ${COMMIT}`],
    [{ ...SCOUT_LOCK, images: { ...SCOUT_LOCK.images, "household-scout-b": { ...SCOUT_LOCK.images[SCOUT]!, parent: "household-agent-b" } } }, `it locks ${SCOUT}, household-scout-b, not ${SCOUT}`],
  ];
  for (const [released, words] of wrong) {
    await expect(check(released)).rejects.toThrow(`the release's published scout lock is not this release's (${words})`);
    await expect(lock(released)).rejects.toThrow(`the release's published scout lock is not this release's (${words})`);
  }
});
