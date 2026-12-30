import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compileWithLocks, embeddedImageLock, embeddedScoutLock, legDone, PARENT_LABEL, parentOf, releaseScoutLock, REVISION_LABEL, scoutLockDigests, scoutLockFor, scoutsPublished, SIGNER_WORKFLOW, type Attest, type ImageTools } from "../../scripts/image-lock";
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
  const of = (parent: string | undefined) => legDone(registry({ [SCOUT]: scout() }), ATTESTED, { ...adoption(), image: SCOUT, arch: "arm64", ...(parent ? { parent } : {}) });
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
