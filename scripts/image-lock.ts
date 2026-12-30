#!/usr/bin/env bun
// The release's images in CI (.github/workflows/images.yml), read with `docker buildx imagetools inspect` and their
// provenance with `gh attestation verify`. A tag that exists already is never pushed over. It is taken as this
// release's, on any run (a rerun of all jobs, a new run of the same tag at the same commit), only when every arch of it
// has provenance attested by images.yml of this repository at the tag's commit, on GitHub's runners, and is labelled
// with that commit: something only this workflow at that commit makes, which write access to the registry alone cannot.
// Where more is known it must agree too: this run's own leg digests and merged index (its artifacts, when an attempt of
// this run left them), and, for a dispatch on a released tag, the release's own lock.
// `--digests <dir>` holds this run's digests, files `<image>-<arch>` and `<image>-index`; `--released <file>` the lock.
//   check <registry> <tag> <commit> --digests <dir> [--released <file>] <image>...
//     `published=true` when every image's tag exists and is adopted (nothing to build), `published=false` when some do
//     not exist yet; refuses (exit 1) a tag that exists and is not adopted.
//   leg <registry> <tag> <commit> <image> <arch> --digests <dir>
//     `skip=true` and `digest=` when the arch's tag exists and is attested at <commit> (and is this run's digest, when it
//     has one), `skip=false` when it does not exist or GitHub confirms it has no attestation at all (built and pushed
//     over); refuses one whose attestations cannot be listed or verified, or
//     that is not this run's digest, or is attested at another commit.
//   merged <registry> <tag> <image> --digests <dir>
//     `exists=true` and `index=` when the image's tag exists and its index names exactly this run's two leg digests (each
//     built or kept attested by its leg), `exists=false` when it does not exist (the legs' digests checked to be
//     digests); refuses any other index. The merge job records that index (`<image>-index`).
//   lock <registry> <tag> <commit> <out> --digests <dir> [--released <file>] <image>...
//     Writes the lock (src/core/image-lock.ts), every image adopted as `check` adopts it.
// The standard scout images (household-scout-<harness>, src/scout-image, built FROM their harness's image):
//   parent <registry> <tag> <commit> <image> <arch> --digests <dir>
//     `ref=<registry>/<image>@<manifest>`: harness image <image>'s <arch> as this run merged it (or check adopted it),
//     its tag's index holding it in that slot, attested at <commit> and labelled with it: the only parent a scout leg
//     is built on (its AGENT_IMAGE).
//   leg … --parent <ref>
//     a scout leg: a kept per-arch tag must also record that parent (`org.household.parent`).
//   scout-check <registry> <tag> <commit> --digests <dir> [--released <file>] [--released-scouts <file>] <image>...
//     `scouts-published=true` when every scout image's tag exists and is adopted (as `check`, plus its parent: each arch
//     recording the harness image adopted at its tag and built on its layers), `false` when some do not exist yet.
//   scout-lock <registry> <tag> <commit> <out> --lock <release-images.json> --digests <dir> [--released-scouts <file>] <image>...
//     Writes the scout lock (src/core/scout-image-lock.ts), every scout image adopted on the harness image <lock> pins.
// `--merged` (parent, lock, scout-lock): this run merged those images, so all their digests must be in <dir>.
//   released <tag> <dir>
//     The release's published locks (release-images.json, release-scout-images.json) into <dir>, for a dispatch on a
//     released tag, each checked against its line in the release's SHA256SUMS. Only gh's "not there" (no such release,
//     no such asset) counts as absent; any other failure to download fails it.
// Each answer is also written to $GITHUB_OUTPUT.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DIGEST, formatImageLock, IMAGE_ARCHES, parseImageLock, type ImageArch, type ImageLock } from "../src/core/image-lock";
import { BUILT_AT_SKEW_MS, formatScoutImageLock, futureBuildProblem, isPlaceholderScoutLock, isUtcTime, parseScoutImageLock, SCOUT_IMAGE_NAME, SCOUT_LOCK_VERSION, scoutLockProblem, scoutParentName, type ScoutImageLock } from "../src/core/scout-image-lock";

type Answer = { ok: boolean; stdout: string; stderr: string };
export type ImageTools = (args: string[]) => Promise<Answer>;
/** `gh attestation verify` of `ref` (`<repository>@<digest>`), requiring the source commit `commit` when given. */
export type Attest = (ref: string, commit?: string) => Promise<Answer>;

/** `gh <args>`, as CI runs it. */
export type Gh = (args: string[]) => Promise<Answer>;
/** What gh says when the release, or an asset of it, is not there: absence, unlike every other failure. */
export const ABSENT_ASSET = /\bno assets match the file pattern\b|\brelease not found\b/i;
/** The published locks a dispatch compares with. */
export const RELEASED_LOCKS = ["release-images.json", "release-scout-images.json"] as const;

/**
 * `released`: the published locks of release `tag` of `repo` downloaded into `dir`, each matching its line in the
 * release's SHA256SUMS; resolves to the ones the release has. A release or asset that is not there is absent; any other
 * failure (authorization, the network) throws, so a dispatch never quietly stops comparing with what was published.
 */
export async function downloadReleased(gh: Gh, { repo, tag, dir }: { repo: string; tag: string; dir: string }): Promise<string[]> {
  const fetchOne = async (file: string): Promise<boolean> => {
    const answer = await gh(["release", "download", tag, "--repo", repo, "--pattern", file, "--dir", dir, "--clobber"]);
    if (answer.ok) return true;
    if (ABSENT_ASSET.test(answer.stderr)) return false;
    throw new Error(`${file} of release ${tag} could not be downloaded (${answer.stderr.trim().split("\n")[0] ?? ""}): a dispatch compares with what was published, so it stops`);
  };
  const present: string[] = [];
  for (const file of RELEASED_LOCKS) if (await fetchOne(file)) present.push(file);
  const summed = await fetchOne("SHA256SUMS");
  const lines = summed ? readFileSync(join(dir, "SHA256SUMS"), "utf8").split("\n").map((line) => line.trim().split(/\s+\*?/)) : [];
  for (const file of RELEASED_LOCKS) {
    const expected = lines.find((parts) => parts[1] === file)?.[0];
    // Listed but not there: the release published it, so its absence is no older release's, and is refused.
    if (!present.includes(file)) {
      if (expected) throw new Error(`release ${tag}'s SHA256SUMS lists ${file}, but it could not be found: a dispatch compares with what was published, so it stops`);
      continue;
    }
    if (!summed) throw new Error(`release ${tag} publishes ${present.join(", ")} without a SHA256SUMS`);
    const actual = new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, file))).digest("hex");
    if (!expected || expected !== actual) throw new Error(`${file} of release ${tag} does not match its line in SHA256SUMS`);
  }
  return present;
}

export const ghCli: Gh = (args) => spawned(["gh", ...args]);
/** `gh api` of the attestations GitHub holds for a digest in this repository, as CI runs it. */
export const ghListedArgv = (digest: string): string[] => ["gh", "api", `repos/${SOURCE_REPO}/attestations/${digest}`];
export const ghListed: Listed = (digest) => spawned(ghListedArgv(digest));

/**
 * The attestations GitHub holds for a digest in this repository: `gh api repos/<repo>/attestations/<digest>` (its exit
 * status and JSON: `{"attestations": [...]}`). What decides whether an existing tag may be built over.
 */
export type Listed = (digest: string) => Promise<Answer>;

/**
 * How many attestations GitHub holds for `digest`: a number only when it answered and the answer is understood. Any
 * other answer (a failure, an outage, something else) throws: "can't tell" is never "none".
 */
export async function attestationCount(listed: Listed, digest: string): Promise<number> {
  const answer = await listed(digest);
  if (!answer.ok) throw new Error(`the attestations of ${digest} could not be listed (${answer.stderr.trim().split("\n")[0] ?? ""}): whether it has any cannot be told, so nothing is built over it; rerun. If GitHub answers that it has none as an error, remove the tag by hand and rerun`);
  let value: unknown;
  try { value = JSON.parse(answer.stdout); } catch { throw new Error(`the attestations of ${digest}: GitHub's answer is not JSON, so whether it has any cannot be told; rerun`); }
  const parsed = z.object({ attestations: z.array(z.unknown()) }).safeParse(value);
  if (!parsed.success) throw new Error(`the attestations of ${digest}: GitHub's answer is not understood, so whether it has any cannot be told; rerun`);
  return parsed.data.attestations.length;
}

/** The repository and workflow whose attestations alone count. */
export const SOURCE_REPO = "underwear/household";
export const SIGNER_WORKFLOW = `${SOURCE_REPO}/.github/workflows/images.yml`;
export const REVISION_LABEL = "org.opencontainers.image.revision";
/** The label a scout image records its parent in (`src/scout-image/Dockerfile`): `<registry>/<harness image>@<manifest>`. */
export const PARENT_LABEL = "org.household.parent";

const spawned = async (command: string[]): Promise<Answer> => {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, stdout, stderr };
};
/** `docker buildx imagetools inspect …`, as CI runs it. */
export const dockerImageTools: ImageTools = (args) => spawned(["docker", "buildx", "imagetools", "inspect", ...args]);
/** `gh attestation verify`, as CI runs it: images.yml of this repository, at `commit` (any, when none), on GitHub's runners. */
export const ghAttestArgv = (ref: string, commit?: string): string[] => ["gh", "attestation", "verify", `oci://${ref}`, "--repo", SOURCE_REPO, "--signer-workflow", SIGNER_WORKFLOW, ...(commit ? ["--source-digest", commit] : []), "--deny-self-hosted-runners", "--format", "json"];
export const ghAttest: Attest = (ref, commit) => spawned(ghAttestArgv(ref, commit));

const digest = z.string().regex(DIGEST);
const index = z.object({
  mediaType: z.enum(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]),
  digest,
  manifests: z.array(z.object({ digest, platform: z.object({ architecture: z.string(), os: z.string() }) })),
});
const plainManifest = z.object({ mediaType: z.string(), digest });
const manifest = z.object({ config: z.object({ digest }) });
const imageConfig = z.object({
  os: z.string(), architecture: z.string(), created: z.string().nullish(),
  config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }).nullish(),
  rootfs: z.object({ diff_ids: z.array(digest).nullish() }).nullish(),
});
const verified = z.array(z.object({
  verificationResult: z.object({
    signature: z.object({ certificate: z.object({ sourceRepositoryDigest: z.string(), buildSignerURI: z.string(), runnerEnvironment: z.string() }) }),
    statement: z.object({ subject: z.array(z.object({ name: z.string(), digest: z.record(z.string(), z.string()) })) }),
  }),
})).min(1);

const parse = <T>(schema: z.ZodType<T>, text: string, what: string): T => {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${what}: not JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${what}: not understood (${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")})`);
  return parsed.data;
};

/** imagetools' answer for a reference, or undefined when it does not exist; any other failure throws. */
async function inspect(tools: ImageTools, ref: string): Promise<string | undefined> {
  const answer = await tools([ref, "--format", "{{json .Manifest}}"]);
  if (answer.ok) return answer.stdout;
  if (/: not found\s*$/m.test(answer.stderr)) return undefined;
  throw new Error(`${ref}: could not be inspected (${answer.stderr.trim().split("\n")[0] ?? ""})`);
}

/** An index's digest and each arch's manifest digest. */
export type IndexDigests = Record<ImageArch, string> & { index: string };

/** An image's index at `<repository>:<tag>`, each of the two arches exactly once and nothing else; undefined when the tag does not exist. */
export async function readIndex(tools: ImageTools, ref: string): Promise<IndexDigests | undefined> {
  const text = await inspect(tools, ref);
  if (text === undefined) return undefined;
  const read = parse(index, text, ref);
  const arches: Partial<Record<ImageArch, string>> = {};
  for (const entry of read.manifests) {
    const arch = IMAGE_ARCHES.find((each) => each === entry.platform.architecture);
    if (entry.platform.os !== "linux" || !arch || arches[arch]) throw new Error(`${ref}: unexpected manifest for ${entry.platform.os}/${entry.platform.architecture}`);
    arches[arch] = entry.digest;
  }
  for (const arch of IMAGE_ARCHES) if (!arches[arch]) throw new Error(`${ref}: no ${arch} manifest`);
  return { amd64: arches.amd64!, arm64: arches.arm64!, index: read.digest };
}

/**
 * The config digest and recorded commit of the manifest in `arch`'s slot, whose config (content-addressed under the
 * manifest, unlike the index's unattested `platform` fields) must say `linux` and that arch: a manifest of another arch
 * listed in this slot is refused.
 */
interface ArchRead { config: string; revision?: string; labels: Record<string, string>; created?: string; layers: string[] }
async function readArch(tools: ImageTools, repository: string, manifestDigest: string, arch: ImageArch): Promise<ArchRead> {
  const ref = `${repository}@${manifestDigest}`;
  const raw = await tools([ref, "--raw"]);
  if (!raw.ok) throw new Error(`${ref}: could not be inspected`);
  const config = parse(manifest, raw.stdout, ref).config.digest;
  const image = await tools([ref, "--format", "{{json .Image}}"]);
  if (!image.ok) throw new Error(`${ref}: its config could not be read`);
  const read = parse(imageConfig, image.stdout, `${ref} config`);
  if (read.os !== "linux" || read.architecture !== arch) throw new Error(`${ref} is listed as linux/${arch}, but its config says ${read.os}/${read.architecture}`);
  const labels = read.config?.Labels ?? {};
  const revision = labels[REVISION_LABEL];
  return { config, ...(revision ? { revision } : {}), labels, ...(read.created ? { created: read.created } : {}), layers: read.rootfs?.diff_ids ?? [] };
}

/**
 * That `<repository>@<digest>` has provenance attested by images.yml of this repository, built from `commit`: every
 * verified attestation names that commit, that workflow, a GitHub-hosted runner, and that image (its repository and
 * digest, as one subject). Throws otherwise.
 */
export async function attested(attest: Attest, repository: string, manifestDigest: string, commit: string): Promise<void> {
  const ref = `${repository}@${manifestDigest}`;
  const answer = await attest(ref, commit);
  if (!answer.ok) throw new Error(`${ref}: no provenance attested by images.yml at ${commit} (${answer.stderr.trim().split("\n")[0] ?? ""})`);
  const hex = manifestDigest.slice("sha256:".length);
  for (const { verificationResult: result } of parse(verified, answer.stdout, `${ref} provenance`)) {
    const { sourceRepositoryDigest, buildSignerURI, runnerEnvironment } = result.signature.certificate;
    if (sourceRepositoryDigest !== commit) throw new Error(`${ref}: its provenance names commit ${sourceRepositoryDigest}, not ${commit}`);
    if (!buildSignerURI.startsWith(`https://github.com/${SIGNER_WORKFLOW}@`)) throw new Error(`${ref}: its provenance was signed by ${buildSignerURI}, not images.yml`);
    if (runnerEnvironment !== "github-hosted") throw new Error(`${ref}: its provenance was made on a ${runnerEnvironment} runner, not GitHub's`);
    // Named too: the other harness's image, attested at the same commit, is not this one's.
    if (!result.statement.subject.some((subject) => subject.name === repository && subject.digest.sha256 === hex)) throw new Error(`${ref}: its provenance is of another image`);
  }
}

/**
 * The commits at which `<repository>@<digest>` has provenance verified as images.yml of this repository on GitHub's
 * runners, under this image's name and digest, whatever the commit; none when it has none (or it cannot be told).
 */
export async function attestedAt(attest: Attest, repository: string, manifestDigest: string): Promise<string[]> {
  const answer = await attest(`${repository}@${manifestDigest}`);
  if (!answer.ok) return [];
  let entries: z.infer<typeof verified>;
  try { entries = parse(verified, answer.stdout, repository); } catch { return []; }
  const hex = manifestDigest.slice("sha256:".length);
  return entries.map(({ verificationResult: result }) => result).filter((result) =>
    result.signature.certificate.buildSignerURI.startsWith(`https://github.com/${SIGNER_WORKFLOW}@`) && result.signature.certificate.runnerEnvironment === "github-hosted"
    && result.statement.subject.some((subject) => subject.name === repository && subject.digest.sha256 === hex)).map((result) => result.signature.certificate.sourceRepositoryDigest);
}

/**
 * This run's digest of an image's arch (`<dir>/<image>-<arch>`, what its leg pushed) or of its index (`<dir>/<image>-index`,
 * what its merge made or kept), when there is one; a file that holds anything else throws.
 */
export function legDigest(dir: string, image: string, arch: ImageArch | "index"): string | undefined {
  let text: string;
  try { text = readFileSync(join(dir, `${image}-${arch}`), "utf8").trim(); } catch { return undefined; }
  if (!DIGEST.test(text)) throw new Error(`${dir}/${image}-${arch} holds no digest`);
  return text;
}

/**
 * `merged`: this run merged these images (its merge job succeeded), so its digests (`<image>-amd64`, `<image>-arm64`,
 * `<image>-index`) must all be there: an artifact that failed to download must not quietly drop the comparison.
 */
interface Adoption { registry: string; tag: string; commit: string; digests: string; released?: ImageLock; merged?: boolean }

/** Throws when this run merged `image` (`merged`) but `digests` lacks one of its legs or its index. */
export function requireRunDigests(digests: string, image: string, merged: boolean | undefined): void {
  if (!merged) return;
  for (const part of [...IMAGE_ARCHES, "index"] as const) if (!legDigest(digests, image, part)) throw new Error(`this run merged ${image}, but its ${part} digest is missing from ${digests}: an artifact did not download`);
}

/**
 * An existing tag's index, adopted as this release's: each arch attested by images.yml at `commit` (`attested`) and
 * labelled with it; and agreeing with what else is known: this run's leg digests and merged index, where an attempt of
 * this run left them, and the release's published lock, where there is one. Throws for anything else.
 */
async function adopt(tools: ImageTools, attest: Attest, image: string, found: IndexDigests, { registry, tag, commit, digests, released }: Adoption): Promise<Record<ImageArch, { manifest: string; config: string }>> {
  const repository = `${registry}/${image}`;
  const refuse = (why: string) => new Error(`${repository}:${tag} exists already, ${why}: a release's images are never taken over or pushed again`);
  for (const arch of IMAGE_ARCHES) {
    const leg = legDigest(digests, image, arch);
    if (leg && leg !== found[arch]) throw refuse(`its ${arch} is ${found[arch]}, not the ${leg} this run pushed`);
  }
  const index = legDigest(digests, image, "index");
  if (index && index !== found.index) throw refuse(`its index is ${found.index}, not the ${index} this run merged`);
  const locked = released?.images[image];
  if (released && (locked?.index !== found.index || IMAGE_ARCHES.some((arch) => locked.platforms[arch].manifest !== found[arch]))) throw refuse("not the image its release locked");
  const platforms = {} as Record<ImageArch, { manifest: string; config: string }>;
  for (const arch of IMAGE_ARCHES) {
    await attested(attest, repository, found[arch], commit);
    const { config, revision } = await readArch(tools, repository, found[arch], arch);
    if (revision !== commit) throw new Error(`${repository}:${tag} ${arch} is labelled with ${revision ?? "no commit"}, not ${commit}`);
    if (locked && locked.platforms[arch].config !== config) throw new Error(`${repository}:${tag} ${arch} has config ${config}, its release locked ${locked.platforms[arch].config}`);
    platforms[arch] = { manifest: found[arch], config };
  }
  return platforms;
}

/** `check`: true when every image's tag exists and is adopted, false when some do not exist yet; throws for one not adopted. */
export async function published(tools: ImageTools, attest: Attest, { images, ...adoption }: Adoption & { images: readonly string[] }): Promise<boolean> {
  let all = true;
  for (const image of images) {
    const found = await readIndex(tools, `${adoption.registry}/${image}:${adoption.tag}`);
    if (!found) { all = false; continue; }
    await adopt(tools, attest, image, found, adoption);
  }
  return all;
}

/**
 * `leg`: the digest of this arch's tag when it exists already and is attested by images.yml at `commit` and labelled
 * with it (and is this run's digest, when it has one): kept, not built again. Undefined when it does not exist, or
 * exists and GitHub's list of its attestations (`listed`) answers, understood, that it has none (a push whose
 * attestation failed, a per-arch tag pushed by hand): built and pushed over, which is safe since nothing ever adopts an
 * unattested digest. Throws for a tag other than this run's own digest, for one attested by images.yml at another
 * commit (another release's), for one with attestations this run cannot verify at `commit`, and whenever the list
 * cannot be had or understood (an outage: rerun). If GitHub ever answers "none" as an error, such a tag is removed by
 * hand before the rerun.
 */
export async function legDone(tools: ImageTools, attest: Attest, { registry, tag, commit, image, arch, digests, parent, listed }: { registry: string; tag: string; commit: string; image: string; arch: ImageArch; digests: string; parent?: string; listed: Listed }): Promise<string | undefined> {
  const ref = `${registry}/${image}:${tag}-${arch}`;
  const text = await inspect(tools, ref);
  if (text === undefined) return undefined;
  const pushed = parse(plainManifest, text, ref).digest;
  const ours = legDigest(digests, image, arch);
  if (ours && ours !== pushed) throw new Error(`${ref} exists already, ${pushed}, not the ${ours} this run pushed: a release's images are never pushed again`);
  const repository = `${registry}/${image}`;
  const ok = await attested(attest, repository, pushed, commit).then(() => true, () => false);
  if (!ok) {
    // Built over only when GitHub confirms this digest has no attestation at all; an outage, an answer not understood,
    // or attestations this run cannot verify at this commit stop the run instead (a rerun asks again).
    const count = await attestationCount(listed, pushed);
    if (count === 0) return undefined;
    const other = (await attestedAt(attest, repository, pushed)).find((each) => each !== commit);
    if (other) throw new Error(`${ref} exists already, attested at commit ${other}, not ${commit}: another release's images are never pushed over`);
    throw new Error(`${ref} exists already with ${count} attestation(s), none verified as images.yml's at ${commit}: it is not built over. If a lookup failed, rerun; if the tag is really not this release's, remove it from the package by hand and rerun`);
  }
  const { revision, labels } = await readArch(tools, repository, pushed, arch);
  if (revision !== commit) throw new Error(`${ref} exists already, labelled with ${revision ?? "no commit"}, not ${commit}`);
  // A scout leg is kept only when built on the parent this run verified.
  if (parent !== undefined && labels[PARENT_LABEL] !== parent) throw new Error(`${ref} exists already, built on ${labels[PARENT_LABEL] ?? "no recorded parent"}, not ${parent}`);
  return pushed;
}

/**
 * `merged`: the index digest when the image's tag exists as exactly this run's legs, undefined when it does not exist;
 * throws otherwise.
 */
export async function mergedAlready(tools: ImageTools, { registry, tag, image, digests }: { registry: string; tag: string; image: string; digests: string }): Promise<string | undefined> {
  const legs = IMAGE_ARCHES.map((arch) => legDigest(digests, image, arch));
  if (!legs.every(Boolean)) throw new Error(`${image}: this run has no digest of each arch to merge`);
  const ref = `${registry}/${image}:${tag}`;
  const found = await readIndex(tools, ref);
  if (!found) return undefined;
  if (IMAGE_ARCHES.some((arch, at) => found[arch] !== legs[at])) throw new Error(`${ref} exists already and is not this run's legs: a release's images are never pushed again`);
  return found.index;
}

/** `lock`: the release's image lock, every image adopted as `check` adopts it. */
export async function lockFor(tools: ImageTools, attest: Attest, { images, ...adoption }: Adoption & { images: readonly string[] }): Promise<ImageLock> {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(adoption.tag)?.[1];
  if (!version) throw new Error(`${adoption.tag}: not a release tag (vX.Y.Z)`);
  if (images.length === 0) throw new Error("no images named");
  const locked: ImageLock["images"] = {};
  for (const image of images) {
    requireRunDigests(adoption.digests, image, adoption.merged);
    const found = await readIndex(tools, `${adoption.registry}/${image}:${adoption.tag}`);
    if (!found) throw new Error(`${adoption.registry}/${image}:${adoption.tag}: not found`);
    // The index digest is for display and for comparing with a release's lock: nothing pulls by it, so it carries no
    // trust (what Household pulls and checks is each arch's manifest and config digest).
    locked[image] = { index: found.index, platforms: await adopt(tools, attest, image, found, adoption) };
  }
  return parseImageLock({ version, registry: adoption.registry, revision: adoption.commit, images: locked });
}

/**
 * `parent`: harness image `image`'s `arch` at `<registry>/<image>:<tag>`, the parent a scout leg is built on: the arch's
 * entry of the tag's index, which must be this run's leg and merged index where it has them, attested by images.yml at
 * `commit` and labelled with it (the harness's adoption, for one arch). Throws for anything else, a missing tag included.
 */
export async function parentOf(tools: ImageTools, attest: Attest, { registry, tag, commit, image, arch, digests, merged }: { registry: string; tag: string; commit: string; image: string; arch: ImageArch; digests: string; merged?: boolean }): Promise<{ ref: string; manifest: string }> {
  requireRunDigests(digests, image, merged);
  const repository = `${registry}/${image}`;
  const found = await readIndex(tools, `${repository}:${tag}`);
  if (!found) throw new Error(`${repository}:${tag}: not found, so no scout image can be built on it`);
  const leg = legDigest(digests, image, arch), index = legDigest(digests, image, "index");
  if (leg && leg !== found[arch]) throw new Error(`${repository}:${tag} ${arch} is ${found[arch]}, not the ${leg} this run pushed`);
  if (index && index !== found.index) throw new Error(`${repository}:${tag}'s index is ${found.index}, not the ${index} this run merged`);
  await attested(attest, repository, found[arch], commit);
  const { revision } = await readArch(tools, repository, found[arch], arch);
  if (revision !== commit) throw new Error(`${repository}:${tag} ${arch} is labelled with ${revision ?? "no commit"}, not ${commit}`);
  return { ref: `${repository}@${found[arch]}`, manifest: found[arch] };
}

/** A scout image's platforms as its lock holds them. */
type ScoutPlatforms = ScoutImageLock["images"][string]["platforms"];

/**
 * An existing scout image tag's index, adopted as this release's: as `adopt` adopts a harness image (attested at
 * `commit`, labelled with it, agreeing with this run's digests and the release's scout lock), and each arch built on
 * `parents[arch]`, its harness image's manifest as adopted or locked: recorded as its parent (`org.household.parent`)
 * and its layers starting with that parent's layers. `builtAt` is its config's `created`, in UTC.
 */
async function adoptScout(tools: ImageTools, attest: Attest, image: string, found: IndexDigests, parents: Record<ImageArch, string>, { registry, tag, commit, digests, releasedScouts, now = Date.now() }: Omit<Adoption, "released"> & { releasedScouts?: ScoutImageLock; now?: number }): Promise<ScoutPlatforms> {
  const repository = `${registry}/${image}`;
  const parent = scoutParentName(image);
  const refuse = (why: string) => new Error(`${repository}:${tag} exists already, ${why}: a release's images are never taken over or pushed again`);
  for (const arch of IMAGE_ARCHES) {
    const leg = legDigest(digests, image, arch);
    if (leg && leg !== found[arch]) throw refuse(`its ${arch} is ${found[arch]}, not the ${leg} this run pushed`);
  }
  const index = legDigest(digests, image, "index");
  if (index && index !== found.index) throw refuse(`its index is ${found.index}, not the ${index} this run merged`);
  const locked = releasedScouts?.images[image];
  if (releasedScouts && (locked?.index !== found.index || locked.parent !== parent || IMAGE_ARCHES.some((arch) => locked.platforms[arch].manifest !== found[arch]))) throw refuse("not the image its release locked");
  const platforms = {} as ScoutPlatforms;
  for (const arch of IMAGE_ARCHES) {
    await attested(attest, repository, found[arch], commit);
    const read = await readArch(tools, repository, found[arch], arch);
    if (read.revision !== commit) throw new Error(`${repository}:${tag} ${arch} is labelled with ${read.revision ?? "no commit"}, not ${commit}`);
    const parentRef = `${registry}/${parent}@${parents[arch]}`;
    if (read.labels[PARENT_LABEL] !== parentRef) throw new Error(`${repository}:${tag} ${arch} records ${read.labels[PARENT_LABEL] ?? "no parent"}, not ${parentRef}`);
    const base = await readArch(tools, `${registry}/${parent}`, parents[arch], arch);
    if (base.layers.length === 0 || read.layers.length <= base.layers.length || base.layers.some((layer, at) => read.layers[at] !== layer)) throw new Error(`${repository}:${tag} ${arch} is not built on the layers of ${parentRef}`);
    const created = read.created ? new Date(read.created) : undefined;
    if (!created || Number.isNaN(created.getTime()) || !isUtcTime(created.toISOString())) throw new Error(`${repository}:${tag} ${arch} says no time it was built`);
    if (created.getTime() > now + BUILT_AT_SKEW_MS) throw new Error(`${repository}:${tag} ${arch} says it was built at ${created.toISOString()}, in the future`);
    const builtAt = created.toISOString();
    if (locked) {
      // The released lock's every field for this arch: what an installed release pins and shows.
      const want = locked.platforms[arch];
      if (want.config !== read.config) throw new Error(`${repository}:${tag} ${arch} has config ${read.config}, its release locked ${want.config}`);
      if (want.parentManifest !== parents[arch]) throw new Error(`${repository}:${tag} ${arch} is built on ${parents[arch]}, its release locked ${want.parentManifest}`);
      if (Date.parse(want.builtAt) !== created.getTime()) throw new Error(`${repository}:${tag} ${arch} was built at ${builtAt}, its release locked ${want.builtAt}`);
    }
    platforms[arch] = { manifest: found[arch], config: read.config, parentManifest: parents[arch], builtAt };
  }
  return platforms;
}

/**
 * Why a release's published scout lock (`released`, a dispatch's) is not this release's, or undefined when it is: its
 * version the tag's, its registry and commit this run's, and exactly the scout images this run builds.
 */
export function releasedScoutsProblem(released: ScoutImageLock, { tag, registry, commit, images }: { tag: string; registry: string; commit: string; images: readonly string[] }): string | undefined {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (released.version !== version) return `it is of release ${released.version ?? "none"}, not ${version ?? tag}`;
  if (released.registry !== registry) return `it names registry ${released.registry ?? "none"}, not ${registry}`;
  if (released.revision !== commit) return `its images were built from ${released.revision ?? "nothing"}, not ${commit}`;
  const have = Object.keys(released.images).sort().join(", "), want = [...images].sort().join(", ");
  if (have !== want) return `it locks ${have || "nothing"}, not ${want}`;
  return undefined;
}
const refuseReleased = (problem: string) => new Error(`the release's published scout lock is not this release's (${problem}): a dispatch compares with what was published, so it stops`);

/**
 * `scout-check`: true when every scout image's tag exists and is adopted (`adoptScout`, on its harness image as adopted
 * at its tag), false when some do not exist yet; throws for one not adopted, and for one whose harness image's tag is
 * missing or not adopted.
 */
export async function scoutsPublished(tools: ImageTools, attest: Attest, { images, releasedScouts, ...adoption }: Adoption & { images: readonly string[]; releasedScouts?: ScoutImageLock }): Promise<boolean> {
  const problem = releasedScouts && releasedScoutsProblem(releasedScouts, { ...adoption, images });
  if (problem) throw refuseReleased(problem);
  let all = true;
  for (const image of images) {
    if (!SCOUT_IMAGE_NAME.test(image)) throw new Error(`${image}: not a scout image's name`);
    const found = await readIndex(tools, `${adoption.registry}/${image}:${adoption.tag}`);
    if (!found) { all = false; continue; }
    const parent = scoutParentName(image);
    const parentFound = await readIndex(tools, `${adoption.registry}/${parent}:${adoption.tag}`);
    if (!parentFound) throw new Error(`${adoption.registry}/${image}:${adoption.tag} exists already, but its harness image ${parent}:${adoption.tag} does not`);
    const parents = await adopt(tools, attest, parent, parentFound, adoption);
    await adoptScout(tools, attest, image, found, { amd64: parents.amd64.manifest, arm64: parents.arm64.manifest }, { ...adoption, ...(releasedScouts ? { releasedScouts } : {}) });
  }
  return all;
}

/** `scout-lock`: the release's scout lock, every scout image adopted on the harness image `harnessLock` (this run's lock) pins. */
export async function scoutLockFor(tools: ImageTools, attest: Attest, { images, harnessLock, releasedScouts, ...adoption }: Omit<Adoption, "released"> & { images: readonly string[]; harnessLock: ImageLock; releasedScouts?: ScoutImageLock; now?: number }): Promise<ScoutImageLock> {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(adoption.tag)?.[1];
  if (!version) throw new Error(`${adoption.tag}: not a release tag (vX.Y.Z)`);
  if (images.length === 0) throw new Error("no scout images named");
  if (harnessLock.version !== version || harnessLock.registry !== adoption.registry || harnessLock.revision !== adoption.commit) throw new Error("the image lock is not this run's: its version, registry or commit differ");
  const problem = releasedScouts && releasedScoutsProblem(releasedScouts, { ...adoption, images });
  if (problem) throw refuseReleased(problem);
  const locked: ScoutImageLock["images"] = {};
  for (const image of images) {
    if (!SCOUT_IMAGE_NAME.test(image)) throw new Error(`${image}: not a scout image's name`);
    const parent = scoutParentName(image);
    const pinned = Object.hasOwn(harnessLock.images, parent) ? harnessLock.images[parent] : undefined;
    if (!pinned) throw new Error(`${image}: its harness image ${parent} is not in the image lock`);
    requireRunDigests(adoption.digests, image, adoption.merged);
    const found = await readIndex(tools, `${adoption.registry}/${image}:${adoption.tag}`);
    if (!found) throw new Error(`${adoption.registry}/${image}:${adoption.tag}: not found`);
    locked[image] = { parent, index: found.index, platforms: await adoptScout(tools, attest, image, found, { amd64: pinned.platforms.amd64.manifest, arm64: pinned.platforms.arm64.manifest }, { ...adoption, ...(releasedScouts ? { releasedScouts } : {}) }) };
  }
  return parseScoutImageLock({ scoutLock: SCOUT_LOCK_VERSION, version, registry: adoption.registry, revision: adoption.commit, images: locked });
}

/**
 * A scout lock a release may embed beside `harnessLock` (the image lock it embeds): not the placeholder, of release
 * `version`, from `registry`, built from `revision`, locking exactly `images` (every harness's standard scout image),
 * each built on the harness image `harnessLock` pins (`scoutLockProblem`). What `scripts/build-release.ts` refuses to
 * build without.
 */
export function releaseScoutLock(text: string, { version, registry, revision, images, harnessLock, now = Date.now() }: { version: string; registry: string; revision: string; images: readonly string[]; harnessLock: ImageLock; now?: number }): ScoutImageLock {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("the scout image lock is not JSON"); }
  const lock = parseScoutImageLock(value);
  if (isPlaceholderScoutLock(lock)) throw new Error("the scout image lock is the placeholder: a release embeds the one its images job wrote");
  if (lock.version !== version) throw new Error(`the scout image lock is of ${lock.version}, not ${version}`);
  if (lock.registry !== registry) throw new Error(`the scout image lock names registry ${lock.registry}, not ${registry}`);
  if (lock.revision !== revision) throw new Error(`the scout image lock's images were built from ${lock.revision}, not ${revision} (being built)`);
  const have = Object.keys(lock.images).sort().join(", "), want = [...images].sort().join(", ");
  if (have !== want) throw new Error(`the scout image lock has ${have}; the release's harnesses need ${want}`);
  const problem = scoutLockProblem(lock, harnessLock);
  if (problem) throw new Error(`the scout image lock does not go with the image lock: ${problem}`);
  const future = futureBuildProblem(lock, now);
  if (future) throw new Error(`the scout image lock cannot be believed: ${future}`);
  return lock;
}

/** Every digest of scout lock `lock` (index, manifests, configs, parents' manifests): each must be in the compiled binary. */
export const scoutLockDigests = (lock: ScoutImageLock): string[] => Object.values(lock.images).flatMap((image) => [image.index, ...IMAGE_ARCHES.flatMap((arch) => [image.platforms[arch].manifest, image.platforms[arch].config, image.platforms[arch].parentManifest])]);

/**
 * A lock a release may embed: not the placeholder, of release `version`, from `registry`, built from `revision` (the
 * commit being built), locking exactly `images` (every bundled harness's). What `scripts/build-release.ts` refuses to
 * build without.
 */
export function releaseLock(text: string, { version, registry, revision, images }: { version: string; registry: string; revision: string; images: readonly string[] }): ImageLock {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("the image lock is not JSON"); }
  const lock = parseImageLock(value);
  if (Object.keys(lock.images).length === 0) throw new Error("the image lock is the placeholder: a release embeds the lock its images job wrote");
  if (lock.version !== version) throw new Error(`the image lock is of ${lock.version}, not ${version}`);
  if (lock.registry !== registry) throw new Error(`the image lock names registry ${lock.registry}, not ${registry}`);
  if (lock.revision !== revision) throw new Error(`the image lock's images were built from ${lock.revision}, not ${revision} (being built)`);
  const have = Object.keys(lock.images).sort().join(", "), want = [...images].sort().join(", ");
  if (have !== want) throw new Error(`the image lock has ${have}; the release's harnesses need ${want}`);
  return lock;
}

/** Every digest of `lock` (index, manifests, configs): each must be in the compiled binary. */
export const lockDigests = (lock: ImageLock): string[] => Object.values(lock.images).flatMap((image) => [image.index, ...IMAGE_ARCHES.flatMap((arch) => [image.platforms[arch].manifest, image.platforms[arch].config])]);

/** The digests of `lock` (or the given digests) that `binary` does not hold: none when the release embeds it. */
export function missingFromBinary(binary: Uint8Array, lock: ImageLock | readonly string[]): string[] {
  const text = Buffer.from(binary.buffer, binary.byteOffset, binary.byteLength);
  return (Array.isArray(lock) ? lock : lockDigests(lock as ImageLock)).filter((each) => !text.includes(each));
}

/**
 * Compiles with `lock` embedded (`scripts/build-release.ts`): `lock` written over the placeholder at `file`, `compile`
 * run, the placeholder put back whatever happened, then every digest checked to be in `binary`.
 */
export async function compileWithLock({ file, lock, compile, binary }: { file: string; lock: ImageLock; compile: () => void | Promise<void>; binary: string }): Promise<void> {
  await compileWithLocks({ locks: [{ file, text: formatImageLock(lock), digests: lockDigests(lock), what: "the image lock" }], compile, binary });
}

/** A lock file to embed: the placeholder file it is written over, its text, its digests and what it is called in errors. */
export interface EmbeddedLock { file: string; text: string; digests: readonly string[]; what: string }

/**
 * Compiles with every lock of `locks` embedded (the image lock and the scout lock): each written over its placeholder,
 * `compile` run, every placeholder put back whatever happened, then each lock's digests checked to be in `binary`.
 */
export async function compileWithLocks({ locks, compile, binary }: { locks: readonly EmbeddedLock[]; compile: () => void | Promise<void>; binary: string }): Promise<void> {
  const placeholders = locks.map((lock) => readFileSync(lock.file, "utf8"));
  try {
    for (const lock of locks) writeFileSync(lock.file, lock.text);
    await compile();
  } finally {
    for (const [at, lock] of locks.entries()) writeFileSync(lock.file, placeholders[at]!);
  }
  const bytes = readFileSync(binary);
  for (const lock of locks) {
    const missing = missingFromBinary(bytes, lock.digests);
    if (missing.length) throw new Error(`${binary} does not embed ${lock.what} (${missing.length} digests missing)`);
  }
}

/** A scout lock to embed over the placeholder at `file`. */
export const embeddedScoutLock = (file: string, lock: ScoutImageLock): EmbeddedLock => ({ file, text: formatScoutImageLock(lock), digests: scoutLockDigests(lock), what: "the scout image lock" });
/** An image lock to embed over the placeholder at `file`. */
export const embeddedImageLock = (file: string, lock: ImageLock): EmbeddedLock => ({ file, text: formatImageLock(lock), digests: lockDigests(lock), what: "the image lock" });

if (import.meta.main) {
  const fail = (text: string): never => { console.error(`::error::${text}`); process.exit(1); };
  const say = (key: string, value: string | boolean) => {
    console.log(`${key}=${value}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  };
  // Options anywhere, the rest positional.
  const positional: string[] = [];
  const options: Record<string, string> = {};
  const argv = process.argv.slice(2);
  for (let at = 0; at < argv.length; at++) {
    if (["--digests", "--released", "--released-scouts", "--lock", "--parent"].includes(argv[at]!)) options[argv[at]!.slice(2)] = argv[++at] ?? "";
    else if (argv[at] === "--merged") options.merged = "true";
    else positional.push(argv[at]!);
  }
  const [command, registry, tag, ...rest] = positional;
  const commit = (value: string | undefined) => (value && /^[0-9a-f]{40}$/.test(value) ? value : fail("the commit is not a commit sha"));
  if (command === "released") {
    const [, releaseTag, dir] = positional;
    if (!releaseTag || !/^v\d+\.\d+\.\d+$/.test(releaseTag) || !dir) fail("usage: bun scripts/image-lock.ts released <tag vX.Y.Z> <dir>");
    try {
      mkdirSync(dir!, { recursive: true });
      const present = await downloadReleased(ghCli, { repo: process.env.GITHUB_REPOSITORY || SOURCE_REPO, tag: releaseTag!, dir: dir! });
      console.log(present.length ? `release ${releaseTag} publishes ${present.join(", ")}, checked against its SHA256SUMS` : `release ${releaseTag} publishes no image lock`);
    } catch (error) { fail((error as Error).message); }
    process.exit(0);
  }
  try {
    if (!registry || !tag || !/^v\d+\.\d+\.\d+$/.test(tag)) fail("usage: bun scripts/image-lock.ts check|leg|merged|lock|parent|scout-check|scout-lock <registry> <tag vX.Y.Z> …");
    if (options.digests === undefined) fail("--digests <dir> is required");
    const released = options.released ? parseImageLock(JSON.parse(readFileSync(options.released, "utf8"))) : undefined;
    const releasedScouts = options["released-scouts"] ? parseScoutImageLock(JSON.parse(readFileSync(options["released-scouts"], "utf8"))) : undefined;
    const arch = (value: string | undefined) => IMAGE_ARCHES.find((each) => each === value) ?? fail("the arch is not amd64 or arm64");
    const adoption = { registry: registry!, tag: tag!, digests: options.digests!, ...(released ? { released } : {}), ...(options.merged ? { merged: true } : {}) };
    if (command === "check") {
      const [at, ...images] = rest;
      say("published", await published(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), images }));
    } else if (command === "leg") {
      const [at, image, arch] = rest;
      const oci = IMAGE_ARCHES.find((each) => each === arch);
      if (!image || !oci) fail("leg: <commit> <image> <amd64|arm64>");
      if (options.parent !== undefined && !/^[a-z0-9.\/:-]+@sha256:[0-9a-f]{64}$/.test(options.parent)) fail("--parent is not an image by digest");
      const done = await legDone(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), image: image!, arch: oci!, listed: ghListed, ...(options.parent !== undefined ? { parent: options.parent } : {}) });
      say("skip", done !== undefined);
      if (done) say("digest", done);
    } else if (command === "merged") {
      const [image] = rest;
      if (!image) fail("merged: <image>");
      const merged = await mergedAlready(dockerImageTools, { ...adoption, image: image! });
      say("exists", merged !== undefined);
      if (merged) say("index", merged);
    } else if (command === "lock") {
      const [at, out, ...images] = rest;
      if (!out) fail("lock: no output file");
      const lock = await lockFor(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), images });
      writeFileSync(out!, formatImageLock(lock));
      console.log(formatImageLock(lock));
    } else if (command === "parent") {
      const [at, image, of] = rest;
      if (!image) fail("parent: <commit> <image> <amd64|arm64>");
      say("ref", (await parentOf(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), image: image!, arch: arch(of) })).ref);
    } else if (command === "scout-check") {
      const [at, ...images] = rest;
      say("scouts-published", await scoutsPublished(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), images, ...(releasedScouts ? { releasedScouts } : {}) }));
    } else if (command === "scout-lock") {
      const [at, out, ...images] = rest;
      if (!out) fail("scout-lock: no output file");
      if (!options.lock) fail("scout-lock: --lock <release-images.json> is required");
      const harnessLock = parseImageLock(JSON.parse(readFileSync(options.lock!, "utf8")));
      const { released: _released, ...scoutAdoption } = adoption;
      const lock = await scoutLockFor(dockerImageTools, ghAttest, { ...scoutAdoption, commit: commit(at), images, harnessLock, ...(releasedScouts ? { releasedScouts } : {}) });
      writeFileSync(out!, formatScoutImageLock(lock));
      console.log(formatScoutImageLock(lock));
    } else fail(`unknown command ${command}`);
  } catch (error) { fail((error as Error).message); }
}
