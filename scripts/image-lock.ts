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
//     has one), `skip=false` when it does not exist or has no valid attestation (built and pushed over); refuses one
//     that is not this run's digest, or is attested at another commit.
//   merged <registry> <tag> <image> --digests <dir>
//     `exists=true` and `index=` when the image's tag exists and its index names exactly this run's two leg digests (each
//     built or kept attested by its leg), `exists=false` when it does not exist (the legs' digests checked to be
//     digests); refuses any other index. The merge job records that index (`<image>-index`).
//   lock <registry> <tag> <commit> <out> --digests <dir> [--released <file>] <image>...
//     Writes the lock (src/core/image-lock.ts), every image adopted as `check` adopts it.
// Each answer is also written to $GITHUB_OUTPUT.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DIGEST, formatImageLock, IMAGE_ARCHES, parseImageLock, type ImageArch, type ImageLock } from "../src/core/image-lock";

type Answer = { ok: boolean; stdout: string; stderr: string };
export type ImageTools = (args: string[]) => Promise<Answer>;
/** `gh attestation verify` of `ref` (`<repository>@<digest>`), requiring the source commit `commit` when given. */
export type Attest = (ref: string, commit?: string) => Promise<Answer>;

/** The repository and workflow whose attestations alone count. */
export const SOURCE_REPO = "underwear/household";
export const SIGNER_WORKFLOW = `${SOURCE_REPO}/.github/workflows/images.yml`;
export const REVISION_LABEL = "org.opencontainers.image.revision";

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
const imageConfig = z.object({ os: z.string(), architecture: z.string(), config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }).nullish() });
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
async function readArch(tools: ImageTools, repository: string, manifestDigest: string, arch: ImageArch): Promise<{ config: string; revision?: string }> {
  const ref = `${repository}@${manifestDigest}`;
  const raw = await tools([ref, "--raw"]);
  if (!raw.ok) throw new Error(`${ref}: could not be inspected`);
  const config = parse(manifest, raw.stdout, ref).config.digest;
  const image = await tools([ref, "--format", "{{json .Image}}"]);
  if (!image.ok) throw new Error(`${ref}: its config could not be read`);
  const read = parse(imageConfig, image.stdout, `${ref} config`);
  if (read.os !== "linux" || read.architecture !== arch) throw new Error(`${ref} is listed as linux/${arch}, but its config says ${read.os}/${read.architecture}`);
  const revision = read.config?.Labels?.[REVISION_LABEL];
  return { config, ...(revision ? { revision } : {}) };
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

interface Adoption { registry: string; tag: string; commit: string; digests: string; released?: ImageLock }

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
 * exists with no valid attestation at all (a push whose attestation failed, a per-arch tag pushed by hand): built and
 * pushed over, which is safe since nothing ever adopts an unattested digest. Throws for a tag other than this run's own
 * digest, and for one attested by images.yml at another commit (another release's).
 */
export async function legDone(tools: ImageTools, attest: Attest, { registry, tag, commit, image, arch, digests }: { registry: string; tag: string; commit: string; image: string; arch: ImageArch; digests: string }): Promise<string | undefined> {
  const ref = `${registry}/${image}:${tag}-${arch}`;
  const text = await inspect(tools, ref);
  if (text === undefined) return undefined;
  const pushed = parse(plainManifest, text, ref).digest;
  const ours = legDigest(digests, image, arch);
  if (ours && ours !== pushed) throw new Error(`${ref} exists already, ${pushed}, not the ${ours} this run pushed: a release's images are never pushed again`);
  const repository = `${registry}/${image}`;
  const ok = await attested(attest, repository, pushed, commit).then(() => true, () => false);
  if (!ok) {
    const other = (await attestedAt(attest, repository, pushed)).find((each) => each !== commit);
    if (other) throw new Error(`${ref} exists already, attested at commit ${other}, not ${commit}: another release's images are never pushed over`);
    return undefined;
  }
  const { revision } = await readArch(tools, repository, pushed, arch);
  if (revision !== commit) throw new Error(`${ref} exists already, labelled with ${revision ?? "no commit"}, not ${commit}`);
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
    const found = await readIndex(tools, `${adoption.registry}/${image}:${adoption.tag}`);
    if (!found) throw new Error(`${adoption.registry}/${image}:${adoption.tag}: not found`);
    // The index digest is for display and for comparing with a release's lock: nothing pulls by it, so it carries no
    // trust (what Household pulls and checks is each arch's manifest and config digest).
    locked[image] = { index: found.index, platforms: await adopt(tools, attest, image, found, adoption) };
  }
  return parseImageLock({ version, registry: adoption.registry, revision: adoption.commit, images: locked });
}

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

/** The digests of `lock` that `binary` does not hold: none when the release embeds it. */
export function missingFromBinary(binary: Uint8Array, lock: ImageLock): string[] {
  const text = Buffer.from(binary.buffer, binary.byteOffset, binary.byteLength);
  return lockDigests(lock).filter((each) => !text.includes(each));
}

/**
 * Compiles with `lock` embedded (`scripts/build-release.ts`): `lock` written over the placeholder at `file`, `compile`
 * run, the placeholder put back whatever happened, then every digest checked to be in `binary`.
 */
export async function compileWithLock({ file, lock, compile, binary }: { file: string; lock: ImageLock; compile: () => void | Promise<void>; binary: string }): Promise<void> {
  const placeholder = readFileSync(file, "utf8");
  writeFileSync(file, formatImageLock(lock));
  try { await compile(); } finally { writeFileSync(file, placeholder); }
  const missing = missingFromBinary(readFileSync(binary), lock);
  if (missing.length) throw new Error(`${binary} does not embed the image lock (${missing.length} digests missing)`);
}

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
    if (argv[at] === "--digests" || argv[at] === "--released") options[argv[at]!.slice(2)] = argv[++at] ?? "";
    else positional.push(argv[at]!);
  }
  const [command, registry, tag, ...rest] = positional;
  const commit = (value: string | undefined) => (value && /^[0-9a-f]{40}$/.test(value) ? value : fail("the commit is not a commit sha"));
  try {
    if (!registry || !tag || !/^v\d+\.\d+\.\d+$/.test(tag)) fail("usage: bun scripts/image-lock.ts check|leg|merged|lock <registry> <tag vX.Y.Z> …");
    if (options.digests === undefined) fail("--digests <dir> is required");
    const released = options.released ? parseImageLock(JSON.parse(readFileSync(options.released, "utf8"))) : undefined;
    const adoption = { registry: registry!, tag: tag!, digests: options.digests!, ...(released ? { released } : {}) };
    if (command === "check") {
      const [at, ...images] = rest;
      say("published", await published(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), images }));
    } else if (command === "leg") {
      const [at, image, arch] = rest;
      const oci = IMAGE_ARCHES.find((each) => each === arch);
      if (!image || !oci) fail("leg: <commit> <image> <amd64|arm64>");
      const done = await legDone(dockerImageTools, ghAttest, { ...adoption, commit: commit(at), image: image!, arch: oci! });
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
    } else fail(`unknown command ${command}`);
  } catch (error) { fail((error as Error).message); }
}
