import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { attestationCount, attested, compileWithLock, ghAttestArgv, ghListedArgv, legDone, lockDigests, lockFor, mergedAlready, missingFromBinary, published, readIndex, releaseLock, REVISION_LABEL, SIGNER_WORKFLOW, type Attest, type ImageTools, type Listed } from "../../scripts/image-lock";
import { formatImageLock, type ImageLock } from "../../src/core/image-lock";
import { tempDir } from "../helpers";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const COMMIT = "1".repeat(40), OTHER = "2".repeat(40);
const REGISTRY = "ghcr.io/underwear";
const IMAGE = "household-agent-a";

/** An arch slot: its manifest and config digests, the commit it is labelled with, and what its config says it is. */
type Arch = { manifest: string; config: string; revision?: string; architecture?: string; os?: string };
type Image = { index?: string; arches: Record<string, Arch>; extra?: { architecture: string; os: string }[]; legs?: Record<string, string> };

/**
 * A registry as `docker buildx imagetools inspect` shows it: per image, its tag's index (`index`: none, no such tag),
 * each arch's manifest and config digests and the commit it is labelled with, and the per-arch tags (`legs`: arch →
 * digest). A name missing is not found; `failing` makes every inspection of a name fail otherwise.
 */
function registry(images: Record<string, Image>, failing?: string): ImageTools & { asked: string[][] } {
  const asked: string[][] = [];
  const tools = (async (args: string[]) => {
    asked.push(args);
    const [ref, flag, format] = args as [string, string, string?];
    if (failing && ref.includes(failing)) return { ok: false, stdout: "", stderr: "ERROR: unauthorized: authentication required\n" };
    const at = /^ghcr\.io\/underwear\/([^:@]+)(?::(.+)|@(.+))$/.exec(ref);
    const image = at && Object.hasOwn(images, at[1]!) ? images[at[1]!] : undefined;
    const missing = { ok: false, stdout: "", stderr: `ERROR: ${ref}: not found\n` };
    if (!image) return missing;
    if (at![2] && flag === "--format" && format === "{{json .Manifest}}") {
      const leg = /^v[\d.]+-(amd64|arm64)$/.exec(at![2])?.[1];
      if (leg) return image.legs?.[leg] ? { ok: true, stdout: JSON.stringify({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: image.legs[leg], size: 1 }), stderr: "" } : missing;
      if (!image.index) return missing;
      const manifests = Object.entries(image.arches).map(([architecture, { manifest }]) => ({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: manifest, size: 1, platform: { architecture, os: "linux" } }));
      for (const platform of image.extra ?? []) manifests.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: D("e"), size: 1, platform });
      return { ok: true, stdout: JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", digest: image.index, size: 1, manifests }), stderr: "" };
    }
    const slot = Object.entries(image.arches).find(([, { manifest }]) => manifest === at![3]);
    if (!slot) return missing;
    const [name, arch] = slot;
    if (flag === "--raw") return { ok: true, stdout: JSON.stringify({ schemaVersion: 2, config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: arch.config, size: 1 }, layers: [] }), stderr: "" };
    return { ok: true, stdout: JSON.stringify({ architecture: arch.architecture ?? name, os: arch.os ?? "linux", config: { Labels: arch.revision ? { [REVISION_LABEL]: arch.revision } : null } }), stderr: "" };
  }) as ImageTools & { asked: string[][] };
  tools.asked = asked;
  return tools;
}

/**
 * `gh attestation verify` as it answers: `provenance` maps a manifest digest to the commit, workflow, runner and subject
 * name (the image's repository unless said) of its attestation.
 */
function attestations(provenance: Record<string, { commit: string; signer?: string; subject?: string; runner?: string; name?: string }>): Attest & { asked: string[] } {
  const asked: string[] = [];
  const attest = (async (ref: string, commit?: string) => {
    asked.push(ref);
    const digest = ref.slice(ref.indexOf("@") + 1);
    const found = Object.hasOwn(provenance, digest) ? provenance[digest] : undefined;
    // gh itself refuses a source digest other than the one asked for (`--source-digest`, when asked); a lying answer is
    // tested apart.
    if (!found || (commit !== undefined && found.commit !== commit)) return { ok: false, stdout: "", stderr: "Error: verifying with issuer \"sigstore.dev\": no matching attestations\n" };
    const certificate = { sourceRepositoryDigest: found.commit, buildSignerURI: `https://github.com/${found.signer ?? SIGNER_WORKFLOW}@refs/tags/v1.2.3`, sourceRepositoryURI: "https://github.com/underwear/household", runnerEnvironment: found.runner ?? "github-hosted" };
    const name = found.name ?? ref.slice(0, ref.indexOf("@"));
    return { ok: true, stdout: JSON.stringify([{ attestation: {}, verificationResult: { signature: { certificate }, statement: { subject: [{ name, digest: { sha256: (found.subject ?? digest).slice(7) } }] } } }]), stderr: "" };
  }) as Attest & { asked: string[] };
  attest.asked = asked;
  return attest;
}

const built = (revision?: string): Image => ({ index: D("0"), arches: { amd64: { manifest: D("1"), config: D("2"), ...(revision ? { revision } : {}) }, arm64: { manifest: D("3"), config: D("4"), ...(revision ? { revision } : {}) } }, legs: { amd64: D("1"), arm64: D("3") } });
const ATTESTED = attestations({ [D("1")]: { commit: COMMIT }, [D("3")]: { commit: COMMIT } });
const LOCKED: ImageLock = { version: "1.2.3", registry: REGISTRY, revision: COMMIT, images: { [IMAGE]: { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } } };

/** This run's leg digests, as its `digest-*` artifacts are downloaded: `legs` image → arch → digest. */
function digests(legs: Record<string, Record<string, string>> = {}): string {
  const dir = tempDir();
  for (const [image, arches] of Object.entries(legs)) for (const [arch, digest] of Object.entries(arches)) writeFileSync(join(dir, `${image}-${arch}`), `${digest}\n`);
  return dir;
}
/** This run's legs of the image, and the index its merge made of them. */
const OURS = { [IMAGE]: { amd64: D("1"), arm64: D("3"), index: D("0") } };
const adoption = (extra: { digests?: string; released?: ImageLock } = {}) => ({ registry: REGISTRY, tag: "v1.2.3", commit: COMMIT, digests: extra.digests ?? digests(), ...(extra.released ? { released: extra.released } : {}) });

test("check: nothing published goes ahead; a tag fully attested at the commit is adopted on any run, a fresh one too (a rerun of all jobs drops the artifacts)", async () => {
  expect(await published(registry({}), ATTESTED, { ...adoption(), images: [IMAGE, "household-agent-b"] })).toBe(false);
  expect(await published(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption(), images: [IMAGE] })).toBe(true);
  expect(await published(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption({ digests: digests(OURS) }), images: [IMAGE] })).toBe(true);
  expect(await published(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption({ released: LOCKED }), images: [IMAGE] })).toBe(true);
  // One published, one not yet: built (the legs and the merge then keep what exists).
  expect(await published(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption(), images: [IMAGE, "household-agent-b"] })).toBe(false);
});

test("check: refused when any arch is unattested, attested at another commit, by another workflow, on a self-hosted runner, or as another image", async () => {
  const of = (attest: Attest) => published(registry({ [IMAGE]: built(COMMIT) }), attest, { ...adoption(), images: [IMAGE] });
  const arm64 = (entry: Partial<{ commit: string; signer: string; runner: string; name: string }>) => attestations({ [D("1")]: { commit: COMMIT }, [D("3")]: { commit: COMMIT, ...entry } });
  await expect(of(attestations({ [D("1")]: { commit: COMMIT } }))).rejects.toThrow(`${REGISTRY}/${IMAGE}@${D("3")}: no provenance attested by images.yml at ${COMMIT}`);
  // A tag of another commit: its attestations name that commit, which gh refuses for --source-digest <this commit>.
  await expect(of(arm64({ commit: OTHER }))).rejects.toThrow(`${REGISTRY}/${IMAGE}@${D("3")}: no provenance attested by images.yml at ${COMMIT}`);
  await expect(of(arm64({ signer: "underwear/household/.github/workflows/release.yml" }))).rejects.toThrow("not images.yml");
  await expect(of(arm64({ runner: "self-hosted" }))).rejects.toThrow("made on a self-hosted runner, not GitHub's");
  // The other harness's manifest, attested at this commit, pointed at by this image's tag: its subject names the other image.
  await expect(of(arm64({ name: `${REGISTRY}/household-agent-b` }))).rejects.toThrow(`${REGISTRY}/${IMAGE}@${D("3")}: its provenance is of another image`);
});

test("check: refused when the index has an extra or a missing platform, or a slot holds a manifest whose config is another arch", async () => {
  const of = (image: Image) => published(registry({ [IMAGE]: image }), attestations({ [D("1")]: { commit: COMMIT }, [D("3")]: { commit: COMMIT }, [D("e")]: { commit: COMMIT } }), { ...adoption(), images: [IMAGE] });
  await expect(of({ ...built(COMMIT), extra: [{ architecture: "riscv64", os: "linux" }] })).rejects.toThrow("unexpected manifest for linux/riscv64");
  const one = built(COMMIT);
  delete one.arches.amd64;
  await expect(of(one)).rejects.toThrow("no amd64 manifest");
  // The index's platform fields are not attested: the arm64 manifest listed as amd64 (and so as both) is caught by its config.
  const swapped: Image = { index: D("0"), arches: { amd64: { manifest: D("3"), config: D("4"), revision: COMMIT, architecture: "arm64" }, arm64: { manifest: D("1"), config: D("2"), revision: COMMIT, architecture: "amd64" } } };
  await expect(of(swapped)).rejects.toThrow(`${REGISTRY}/${IMAGE}@${D("3")} is listed as linux/amd64, but its config says linux/arm64`);
  // The right arch for another system is no linux image.
  const windows = built(COMMIT);
  windows.arches.amd64 = { ...windows.arches.amd64!, os: "windows" };
  await expect(of(windows)).rejects.toThrow(`${REGISTRY}/${IMAGE}@${D("1")} is listed as linux/amd64, but its config says windows/amd64`);
});

test("check: refused when this run's digests or the release's lock are another image, or its label is not the commit's", async () => {
  const of = (tools: ImageTools, attest: Attest, extra: Parameters<typeof adoption>[0]) => published(tools, attest, { ...adoption(extra), images: [IMAGE] });
  await expect(of(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { digests: digests({ [IMAGE]: { amd64: D("1"), arm64: D("9") } }) })).rejects.toThrow(`its arm64 is ${D("3")}, not the ${D("9")} this run pushed`);
  await expect(of(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { digests: digests({ [IMAGE]: { amd64: D("1"), arm64: D("3"), index: D("9") } }) })).rejects.toThrow(`its index is ${D("0")}, not the ${D("9")} this run merged`);
  await expect(of(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { released: { ...LOCKED, images: { [IMAGE]: { ...LOCKED.images[IMAGE]!, index: D("9") } } } })).rejects.toThrow("not the image its release locked");
  await expect(of(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { released: { ...LOCKED, images: {} } })).rejects.toThrow("not the image its release locked");
  await expect(of(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { released: { ...LOCKED, images: { [IMAGE]: { ...LOCKED.images[IMAGE]!, platforms: { ...LOCKED.images[IMAGE]!.platforms, arm64: { manifest: D("3"), config: D("9") } } } } } })).rejects.toThrow(`arm64 has config ${D("4")}, its release locked ${D("9")}`);
  await expect(of(registry({ [IMAGE]: built(OTHER) }), ATTESTED, {})).rejects.toThrow(`amd64 is labelled with ${OTHER}, not ${COMMIT}`);
  await expect(of(registry({ [IMAGE]: built(COMMIT) }, IMAGE), ATTESTED, {})).rejects.toThrow("could not be inspected (ERROR: unauthorized: authentication required)");
});

test("attested: every verified attestation must name the commit, images.yml of this repository and the digest", async () => {
  const lying = (entry: { commit: string; signer?: string; subject?: string; runner?: string; name?: string }): Attest => async () => {
    const certificate = { sourceRepositoryDigest: entry.commit, buildSignerURI: `https://github.com/${entry.signer ?? SIGNER_WORKFLOW}@refs/heads/main`, runnerEnvironment: entry.runner ?? "github-hosted" };
    return { ok: true, stdout: JSON.stringify([{ verificationResult: { signature: { certificate }, statement: { subject: [{ name: entry.name ?? `${REGISTRY}/${IMAGE}`, digest: { sha256: (entry.subject ?? D("1")).slice(7) } }] } } }]), stderr: "" };
  };
  await attested(lying({ commit: COMMIT }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT);
  await expect(attested(lying({ commit: OTHER }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow(`names commit ${OTHER}, not ${COMMIT}`);
  await expect(attested(lying({ commit: COMMIT, signer: "underwear/household/.github/workflows/release.yml" }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("not images.yml");
  await expect(attested(lying({ commit: COMMIT, signer: "someone/household/.github/workflows/images.yml" }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("not images.yml");
  await expect(attested(lying({ commit: COMMIT, subject: D("9") }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("of another image");
  await expect(attested(lying({ commit: COMMIT, name: `${REGISTRY}/household-agent-b` }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("of another image");
  // The workflow's name is matched exactly, up to its ref: a workflow whose name only starts with it is another.
  await expect(attested(lying({ commit: COMMIT, signer: "underwear/household/.github/workflows/images.yml-x.yml" }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("not images.yml");
  await expect(attested(lying({ commit: COMMIT, runner: "self-hosted" }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("made on a self-hosted runner, not GitHub's");
  await expect(attested(async () => ({ ok: true, stdout: "[]", stderr: "" }), `${REGISTRY}/${IMAGE}`, D("1"), COMMIT)).rejects.toThrow("provenance: not understood");
});

/** GitHub's list of a digest's attestations (`gh api repos/<repo>/attestations/<digest>`): `count` of them, or a failure. */
const listing = (count: number | "503" | "garbage"): Listed & { asked: string[] } => {
  const asked: string[] = [];
  const fake = (async (digest: string) => {
    asked.push(digest);
    if (count === "503") return { ok: false, stdout: "", stderr: "gh: HTTP 503: Service Unavailable\n" };
    if (count === "garbage") return { ok: true, stdout: "<html>", stderr: "" };
    return { ok: true, stdout: JSON.stringify({ attestations: Array.from({ length: count }, () => ({ bundle: {} })) }), stderr: "" };
  }) as Listed & { asked: string[] };
  fake.asked = asked;
  return fake;
};

test("leg: an arch's tag that does not exist, or that GitHub confirms has no attestation at all, is built (over it); one attested at the commit is kept; anything else is refused", async () => {
  const of = (legs: Record<string, string> | undefined, { dir = digests(), attest = ATTESTED as Attest, revision = COMMIT, listed = listing(0) as Listed } = {}) =>
    legDone(registry({ [IMAGE]: { ...built(revision), ...(legs ? { legs } : { legs: {} }) } }), attest, { registry: REGISTRY, tag: "v1.2.3", commit: COMMIT, image: IMAGE, arch: "arm64", digests: dir, listed });
  expect(await of(undefined)).toBeUndefined();
  expect(await of({ arm64: D("3") }, { dir: digests(OURS) })).toBe(D("3"));
  expect(await of({ arm64: D("3") })).toBe(D("3"));
  await expect(of({ arm64: D("8") }, { dir: digests(OURS) })).rejects.toThrow(`${D("8")}, not the ${D("3")} this run pushed`);
  // Attested at another commit: another release's, never pushed over.
  await expect(of({ arm64: D("3") }, { attest: attestations({ [D("3")]: { commit: OTHER } }), listed: listing(1) })).rejects.toThrow(`${REGISTRY}/${IMAGE}:v1.2.3-arm64 exists already, attested at commit ${OTHER}, not ${COMMIT}: another release's images are never pushed over`);
  // Confirmed absence (an attestation that failed, a tag pushed by hand): built and pushed over, since nothing adopts
  // an unattested digest.
  const none = listing(0);
  expect(await of({ arm64: D("3") }, { attest: attestations({}), listed: none })).toBeUndefined();
  expect(none.asked).toEqual([D("3")]);
  // Attestations GitHub holds that this run cannot verify at this commit (another workflow, runner or image name): refused.
  for (const entry of [{ commit: OTHER, signer: "someone/household/.github/workflows/images.yml" }, { commit: OTHER, runner: "self-hosted" }, { commit: OTHER, name: `${REGISTRY}/household-agent-b` }]) {
    await expect(of({ arm64: D("3") }, { attest: attestations({ [D("3")]: entry }), listed: listing(1) })).rejects.toThrow("exists already with 1 attestation(s), none verified as images.yml's");
  }
  // An outage: verification and the list both answer 503. Can't tell is never "none": refused, to be rerun.
  const outage: Attest = async () => ({ ok: false, stdout: "", stderr: "gh: HTTP 503: Service Unavailable\n" });
  await expect(of({ arm64: D("3") }, { attest: outage, listed: listing("503") })).rejects.toThrow("could not be listed (gh: HTTP 503: Service Unavailable)");
  await expect(of({ arm64: D("3") }, { attest: outage, listed: listing("garbage") })).rejects.toThrow("GitHub's answer is not JSON");
  // Still refused when this run pushed another digest under it, attested or not.
  await expect(of({ arm64: D("8") }, { dir: digests(OURS), attest: attestations({}) })).rejects.toThrow(`${D("8")}, not the ${D("3")} this run pushed`);
  await expect(of({ arm64: D("3") }, { revision: OTHER })).rejects.toThrow(`exists already, labelled with ${OTHER}, not ${COMMIT}`);
  // The amd64 manifest under the arm64 tag: its config says amd64.
  await expect(of({ arm64: D("1") })).rejects.toThrow(`is listed as linux/arm64, but its config says linux/amd64`);
});

test("attestationCount: a number only from a successful, understood answer", async () => {
  expect(await attestationCount(listing(0), D("3"))).toBe(0);
  expect(await attestationCount(listing(2), D("3"))).toBe(2);
  await expect(attestationCount(listing("503"), D("3"))).rejects.toThrow("whether it has any cannot be told");
  await expect(attestationCount(async () => ({ ok: true, stdout: "{}", stderr: "" }), D("3"))).rejects.toThrow("not understood");
  expect(ghListedArgv(D("3"))).toEqual(["gh", "api", `repos/underwear/household/attestations/${D("3")}`]);
});

test("merged: no tag yet is made from the legs; an existing tag must be exactly this run's legs; leg files must hold digests", async () => {
  const of = (image: Image, dir = digests(OURS)) => mergedAlready(registry({ [IMAGE]: image }), { registry: REGISTRY, tag: "v1.2.3", image: IMAGE, digests: dir });
  expect(await of({ arches: built().arches })).toBeUndefined();
  expect(await of(built(COMMIT))).toBe(D("0"));
  await expect(of(built(COMMIT), digests({ [IMAGE]: { amd64: D("1"), arm64: D("9") } }))).rejects.toThrow("exists already and is not this run's legs");
  await expect(of(built(COMMIT), digests({ [IMAGE]: { amd64: D("1") } }))).rejects.toThrow("this run has no digest of each arch to merge");
  const bad = digests();
  writeFileSync(join(bad, `${IMAGE}-amd64`), "sha256:1; rm -rf /\n");
  writeFileSync(join(bad, `${IMAGE}-arm64`), `${D("3")}\n`);
  await expect(of({ arches: built().arches }, bad)).rejects.toThrow(`${IMAGE}-amd64 holds no digest`);
});

test("lock: each image's index and arch digests and the commit, adopted as check adopts", async () => {
  for (const extra of [{}, { digests: digests(OURS) }, { released: LOCKED }]) expect(await lockFor(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption(extra), images: [IMAGE] })).toEqual(LOCKED);
  await expect(lockFor(registry({ [IMAGE]: built(COMMIT) }), attestations({}), { ...adoption(), images: [IMAGE] })).rejects.toThrow("no provenance attested");
});

test("lock: refused for an index with an extra platform, an arch twice or one missing, a missing tag or a non-release tag", async () => {
  const of = (image: Image | undefined, tag = "v1.2.3") => lockFor(registry(image ? { [IMAGE]: image } : {}), ATTESTED, { ...adoption({ digests: digests(OURS) }), tag, images: [IMAGE] });
  await expect(of({ ...built(COMMIT), extra: [{ architecture: "unknown", os: "unknown" }] })).rejects.toThrow("unexpected manifest for unknown/unknown");
  await expect(of({ ...built(COMMIT), extra: [{ architecture: "amd64", os: "linux" }] })).rejects.toThrow("unexpected manifest for linux/amd64");
  const one = built(COMMIT);
  delete one.arches.arm64;
  await expect(of(one)).rejects.toThrow("no arm64 manifest");
  await expect(of(undefined)).rejects.toThrow(`${REGISTRY}/${IMAGE}:v1.2.3: not found`);
  await expect(of(built(COMMIT), "latest")).rejects.toThrow("latest: not a release tag (vX.Y.Z)");
  expect(await readIndex(registry({ [IMAGE]: built(COMMIT) }), `${REGISTRY}/${IMAGE}:v1.2.3`)).toEqual({ index: D("0"), amd64: D("1"), arm64: D("3") });
});

test("a release embeds only a complete lock of its own version, registry and commit; the placeholder is refused", () => {
  const want = { version: "1.2.3", registry: REGISTRY, revision: COMMIT, images: [IMAGE] };
  expect(releaseLock(formatImageLock(LOCKED), want)).toEqual(LOCKED);
  expect(() => releaseLock(formatImageLock({ images: {} }), want)).toThrow("the image lock is the placeholder");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, version: "1.2.4" })).toThrow("the image lock is of 1.2.3, not 1.2.4");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, registry: "ghcr.io/other" })).toThrow("names registry ghcr.io/underwear, not ghcr.io/other");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, revision: OTHER })).toThrow(`the image lock's images were built from ${COMMIT}, not ${OTHER} (being built)`);
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, images: [IMAGE, "household-agent-b"] })).toThrow(`the image lock has ${IMAGE}; the release's harnesses need ${IMAGE}, household-agent-b`);
  expect(() => releaseLock("{", want)).toThrow("not JSON");
});

test("a binary holds the lock only when every digest of it is in its bytes", () => {
  const all = lockDigests(LOCKED);
  expect(all).toHaveLength(5);
  const binary = new TextEncoder().encode(`\0\0prefix ${formatImageLock(LOCKED)} suffix`);
  expect(missingFromBinary(binary, LOCKED)).toEqual([]);
  expect(missingFromBinary(new TextEncoder().encode(`{"images":{}} ${D("1")}`), LOCKED)).toEqual(all.filter((each) => each !== D("1")));
});

test("compileWithLock: the lock is in place for the compile only, the placeholder back after it (also when it fails), and the binary checked", async () => {
  const dir = tempDir();
  mkdirSync(join(dir, "bin"));
  const file = join(dir, "release-images.json"), binary = join(dir, "bin", "house");
  const placeholder = formatImageLock({ images: {} });
  writeFileSync(file, placeholder);
  const seen: string[] = [];
  // A compile that embeds what the file holds at that moment.
  const compile = () => { seen.push(readFileSync(file, "utf8")); writeFileSync(binary, `binary:${readFileSync(file, "utf8")}`); };
  await compileWithLock({ file, lock: LOCKED, compile, binary });
  expect(seen).toEqual([formatImageLock(LOCKED)]);
  expect(readFileSync(file, "utf8")).toBe(placeholder);
  await expect(compileWithLock({ file, lock: LOCKED, compile: () => { throw new Error("bun build failed"); }, binary })).rejects.toThrow("bun build failed");
  expect(readFileSync(file, "utf8")).toBe(placeholder);
  // A compile that did not embed it (the placeholder, say): refused, the placeholder back all the same.
  await expect(compileWithLock({ file, lock: LOCKED, compile: () => writeFileSync(binary, placeholder), binary })).rejects.toThrow(`${binary} does not embed the image lock (5 digests missing)`);
  expect(readFileSync(file, "utf8")).toBe(placeholder);
});

test("gh attestation verify is asked for this repository's images.yml, the commit as source, GitHub's runners only, as JSON", () => {
  expect(ghAttestArgv(`${REGISTRY}/${IMAGE}@${D("1")}`, COMMIT)).toEqual([
    "gh", "attestation", "verify", `oci://${REGISTRY}/${IMAGE}@${D("1")}`,
    "--repo", "underwear/household", "--signer-workflow", "underwear/household/.github/workflows/images.yml",
    "--source-digest", COMMIT, "--deny-self-hosted-runners", "--format", "json",
  ]);
  // Asked without a commit (which commit is a leftover tag of?), the rest stays.
  expect(ghAttestArgv(`${REGISTRY}/${IMAGE}@${D("1")}`)).toEqual([
    "gh", "attestation", "verify", `oci://${REGISTRY}/${IMAGE}@${D("1")}`,
    "--repo", "underwear/household", "--signer-workflow", "underwear/household/.github/workflows/images.yml",
    "--deny-self-hosted-runners", "--format", "json",
  ]);
});

test("this run's own digests, where it has them, must agree: its legs and merged index, a half-adopted run included", async () => {
  const of = (legs: Record<string, string>) => lockFor(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption({ digests: digests({ [IMAGE]: legs }) }), images: [IMAGE] });
  // A leg that kept an attested tag hands that digest on like one it built: the lock agrees with both, and the index.
  expect(await of({ amd64: D("1"), arm64: D("3"), index: D("0") })).toEqual(LOCKED);
  expect(await of({ amd64: D("1"), arm64: D("3") })).toEqual(LOCKED);
  await expect(of({ amd64: D("1"), arm64: D("3"), index: D("9") })).rejects.toThrow(`its index is ${D("0")}, not the ${D("9")} this run merged`);
});

test("digests of this run that disagree are refused even when the release's lock names the tag", async () => {
  for (const legs of [{ amd64: D("9") }, { arm64: D("9") }, { amd64: D("9"), arm64: D("9"), index: D("0") }] as Record<string, string>[]) {
    await expect(lockFor(registry({ [IMAGE]: built(COMMIT) }), ATTESTED, { ...adoption({ digests: digests({ [IMAGE]: legs }), released: LOCKED }), images: [IMAGE] })).rejects.toThrow("this run pushed");
  }
});
