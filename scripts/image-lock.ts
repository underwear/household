#!/usr/bin/env bun
// The release's image lock, from what CI pushed (.github/workflows/images.yml), read with `docker buildx imagetools`.
//   bun scripts/image-lock.ts check <registry> <tag> <revision> <image>...
//     Whether the release's images are published already. Refuses (exit 1) a tag published from another commit (or
//     with no record of one): a release's images are never re-pushed. Prints `published=true` when every image's tag
//     exists and was built from <revision> (a rerun of the same release: nothing is built again), else
//     `published=false`, also into $GITHUB_OUTPUT.
//   bun scripts/image-lock.ts lock <registry> <tag> <revision> <out> [--digests <dir>] <image>...
//     Writes the lock (src/core/image-lock.ts): per image, the index digest and each arch's manifest and config
//     digests; each arch built from <revision> (its `org.opencontainers.image.revision` label), and, with --digests,
//     each arch's manifest the one its build leg pushed (files `<image>-<arch>` holding a digest).
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DIGEST, formatImageLock, IMAGE_ARCHES, parseImageLock, type ImageArch, type ImageLock } from "../src/core/image-lock";

export type ImageTools = (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

/** `docker buildx imagetools inspect …`, as CI runs it. */
export const dockerImageTools: ImageTools = async (args) => {
  const child = Bun.spawn(["docker", "buildx", "imagetools", "inspect", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, stdout, stderr };
};

export const REVISION_LABEL = "org.opencontainers.image.revision";
const digest = z.string().regex(DIGEST);
const index = z.object({
  mediaType: z.enum(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"]),
  digest,
  manifests: z.array(z.object({ digest, platform: z.object({ architecture: z.string(), os: z.string() }) })),
});
const manifest = z.object({ config: z.object({ digest }) });
const imageConfig = z.object({ config: z.object({ Labels: z.record(z.string(), z.string()).nullish() }).nullish() });

const parse = <T>(schema: z.ZodType<T>, text: string, what: string): T => {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${what}: not JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`${what}: not understood (${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")})`);
  return parsed.data;
};

/** An index's digest and each arch's manifest digest. */
type IndexDigests = Record<ImageArch, string> & { index: string };

/** An image's index at `<registry>/<image>:<tag>`, each of the two arches exactly once and nothing else; undefined when the tag does not exist. */
async function readIndex(tools: ImageTools, ref: string): Promise<IndexDigests | undefined> {
  const answer = await tools([ref, "--format", "{{json .Manifest}}"]);
  if (!answer.ok) {
    if (/: not found\s*$/m.test(answer.stderr)) return undefined;
    throw new Error(`${ref}: could not be inspected (${answer.stderr.trim().split("\n")[0] ?? ""})`);
  }
  const read = parse(index, answer.stdout, ref);
  const arches: Partial<Record<ImageArch, string>> = {};
  for (const entry of read.manifests) {
    const arch = IMAGE_ARCHES.find((each) => each === entry.platform.architecture);
    if (entry.platform.os !== "linux" || !arch || arches[arch]) throw new Error(`${ref}: unexpected manifest for ${entry.platform.os}/${entry.platform.architecture}`);
    arches[arch] = entry.digest;
  }
  for (const arch of IMAGE_ARCHES) if (!arches[arch]) throw new Error(`${ref}: no ${arch} manifest`);
  return { amd64: arches.amd64!, arm64: arches.arm64!, index: read.digest };
}

/** The commit an arch's image was built from (its revision label), and its config digest. */
async function readArch(tools: ImageTools, repository: string, manifestDigest: string): Promise<{ config: string; revision?: string }> {
  const ref = `${repository}@${manifestDigest}`;
  const raw = await tools([ref, "--raw"]);
  if (!raw.ok) throw new Error(`${ref}: could not be inspected`);
  const config = parse(manifest, raw.stdout, ref).config.digest;
  const image = await tools([ref, "--format", "{{json .Image}}"]);
  if (!image.ok) throw new Error(`${ref}: its config could not be read`);
  const revision = parse(imageConfig, image.stdout, `${ref} config`).config?.Labels?.[REVISION_LABEL];
  return { config, ...(revision ? { revision } : {}) };
}

/** `check`: whether every image is published from `revision` (true), none or some not yet (false); throws for another commit's. */
export async function published(tools: ImageTools, { registry, tag, revision, images }: { registry: string; tag: string; revision: string; images: readonly string[] }): Promise<boolean> {
  let all = true;
  for (const image of images) {
    const repository = `${registry}/${image}`;
    const found = await readIndex(tools, `${repository}:${tag}`).catch((error: Error) => { throw new Error(`${error.message}: refusing to push over it`); });
    if (!found) { all = false; continue; }
    for (const arch of IMAGE_ARCHES) {
      const { revision: built } = await readArch(tools, repository, found[arch]);
      if (built !== revision) throw new Error(`${repository}:${tag} is published already, built from ${built ? `commit ${built}` : "an unrecorded commit"}, not ${revision}: a release's images are never pushed again`);
    }
  }
  return all;
}

/** `lock`: the release's image lock, every arch checked to be built from `revision` (and to be what its leg pushed, when `pushed` says). */
export async function lockFor(tools: ImageTools, { registry, tag, revision, images, pushed }: { registry: string; tag: string; revision: string; images: readonly string[]; pushed?: (image: string, arch: ImageArch) => string | undefined }): Promise<ImageLock> {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(tag)?.[1];
  if (!version) throw new Error(`${tag}: not a release tag (vX.Y.Z)`);
  if (images.length === 0) throw new Error("no images named");
  const locked: ImageLock["images"] = {};
  for (const image of images) {
    const repository = `${registry}/${image}`;
    const found = await readIndex(tools, `${repository}:${tag}`);
    if (!found) throw new Error(`${repository}:${tag}: not found`);
    const platforms = {} as Record<ImageArch, { manifest: string; config: string }>;
    for (const arch of IMAGE_ARCHES) {
      const { config, revision: built } = await readArch(tools, repository, found[arch]);
      if (built !== revision) throw new Error(`${repository}:${tag} ${arch} was built from ${built ?? "an unrecorded commit"}, not ${revision}`);
      const leg = pushed?.(image, arch);
      if (pushed && leg !== found[arch]) throw new Error(`${repository}:${tag} ${arch} is ${found[arch]}, but its build pushed ${leg ?? "nothing recorded"}`);
      platforms[arch] = { manifest: found[arch], config };
    }
    locked[image] = { index: found.index, platforms };
  }
  return parseImageLock({ version, registry, images: locked });
}

if (import.meta.main) {
  const [command, registry, tag, revision, ...rest] = process.argv.slice(2);
  const fail = (text: string) => { console.error(`::error::${text}`); process.exit(1); };
  if (!registry || !tag || !revision || !/^[0-9a-f]{40}$/.test(revision)) fail("usage: bun scripts/image-lock.ts check|lock <registry> <tag> <revision (a commit)> …");
  try {
    if (command === "check") {
      const answer = await published(dockerImageTools, { registry: registry!, tag: tag!, revision: revision!, images: rest });
      console.log(`published=${answer}`);
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `published=${answer}\n`);
    } else if (command === "lock") {
      const [out, ...more] = rest;
      let digests: string | undefined;
      const images: string[] = [];
      for (let at = 0; at < more.length; at++) {
        if (more[at] === "--digests") digests = more[++at];
        else images.push(more[at]!);
      }
      if (!out) fail("lock: no output file");
      const pushed = digests ? (image: string, arch: ImageArch) => { try { return readFileSync(join(digests!, `${image}-${arch}`), "utf8").trim(); } catch { return undefined; } } : undefined;
      const lock = await lockFor(dockerImageTools, { registry: registry!, tag: tag!, revision: revision!, images, ...(pushed ? { pushed } : {}) });
      writeFileSync(out!, formatImageLock(lock));
      console.log(formatImageLock(lock));
    } else fail(`unknown command ${command}`);
  } catch (error) { fail((error as Error).message); }
}

/**
 * A lock a release may embed: not the placeholder, of release `version`, from `registry`, locking exactly `images`
 * (every bundled harness's). What `scripts/build-release.ts` refuses to build without.
 */
export function releaseLock(text: string, { version, registry, images }: { version: string; registry: string; images: readonly string[] }): ImageLock {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("the image lock is not JSON"); }
  const lock = parseImageLock(value);
  if (Object.keys(lock.images).length === 0) throw new Error("the image lock is the placeholder: a release embeds the lock its images job wrote");
  if (lock.version !== version) throw new Error(`the image lock is of ${lock.version}, not ${version}`);
  if (lock.registry !== registry) throw new Error(`the image lock names registry ${lock.registry}, not ${registry}`);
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
