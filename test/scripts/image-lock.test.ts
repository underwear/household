import { expect, test } from "bun:test";
import { lockDigests, lockFor, missingFromBinary, published, releaseLock, REVISION_LABEL, type ImageTools } from "../../scripts/image-lock";
import { formatImageLock, type ImageLock } from "../../src/core/image-lock";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const REVISION = "1".repeat(40), OTHER = "2".repeat(40);
const REGISTRY = "ghcr.io/underwear";

/**
 * A registry as `docker buildx imagetools inspect` shows it: `images` (name → its tag's index, each arch's manifest
 * and config digests and the commit it was built from); a name missing is a tag not found.
 */
function registry(images: Record<string, { index: string; arches: Record<string, { manifest: string; config: string; revision?: string }>; extra?: { architecture: string; os: string } }>, failing?: string): ImageTools & { asked: string[][] } {
  const asked: string[][] = [];
  const tools = (async (args: string[]) => {
    asked.push(args);
    const [ref, flag, format] = args as [string, string, string?];
    if (failing && ref.includes(failing)) return { ok: false, stdout: "", stderr: "ERROR: unauthorized: authentication required\n" };
    const at = /^ghcr\.io\/underwear\/([^:@]+)(?::(.+)|@(.+))$/.exec(ref);
    const image = at && Object.hasOwn(images, at[1]!) ? images[at[1]!] : undefined;
    if (!image) return { ok: false, stdout: "", stderr: `ERROR: ${ref}: not found\n` };
    if (at![2] && flag === "--format" && format === "{{json .Manifest}}") {
      const manifests = Object.entries(image.arches).map(([architecture, { manifest }]) => ({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: manifest, size: 1, platform: { architecture, os: "linux" } }));
      if (image.extra) manifests.push({ mediaType: "application/vnd.oci.image.manifest.v1+json", digest: D("e"), size: 1, platform: image.extra });
      return { ok: true, stdout: JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", digest: image.index, size: 1, manifests }), stderr: "" };
    }
    const arch = Object.values(image.arches).find(({ manifest }) => manifest === at![3]);
    if (!arch) return { ok: false, stdout: "", stderr: `ERROR: ${ref}: not found\n` };
    if (flag === "--raw") return { ok: true, stdout: JSON.stringify({ schemaVersion: 2, config: { mediaType: "application/vnd.oci.image.config.v1+json", digest: arch.config, size: 1 }, layers: [] }), stderr: "" };
    return { ok: true, stdout: JSON.stringify({ architecture: "x", os: "linux", config: { Labels: arch.revision ? { [REVISION_LABEL]: arch.revision, "org.opencontainers.image.source": "x" } : null } }), stderr: "" };
  }) as ImageTools & { asked: string[][] };
  tools.asked = asked;
  return tools;
}

const built = (revision?: string) => ({ index: D("0"), arches: { amd64: { manifest: D("1"), config: D("2"), ...(revision ? { revision } : {}) }, arm64: { manifest: D("3"), config: D("4"), ...(revision ? { revision } : {}) } } });
const LOCKED: ImageLock = { version: "1.2.3", registry: REGISTRY, images: { "household-agent-a": { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } } };

test("check: nothing published goes ahead; all published from the tag's own commit is a rerun, nothing built again", async () => {
  expect(await published(registry({}), { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a", "household-agent-b"] })).toBe(false);
  const both = { "household-agent-a": built(REVISION), "household-agent-b": built(REVISION) };
  expect(await published(registry(both), { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a", "household-agent-b"] })).toBe(true);
  // One published by this commit, one not yet (a rerun after a merge failed half way): built (again) by this commit.
  expect(await published(registry({ "household-agent-a": built(REVISION) }), { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a", "household-agent-b"] })).toBe(false);
});

test("check: a tag published from another commit, or with no record of one, or that cannot be inspected is refused", async () => {
  const of = (tools: ImageTools) => published(tools, { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a"] });
  await expect(of(registry({ "household-agent-a": built(OTHER) }))).rejects.toThrow(`ghcr.io/underwear/household-agent-a:v1.2.3 is published already, built from commit ${OTHER}, not ${REVISION}: a release's images are never pushed again`);
  await expect(of(registry({ "household-agent-a": built() }))).rejects.toThrow("built from an unrecorded commit");
  await expect(of(registry({ "household-agent-a": built(REVISION) }, "household-agent-a"))).rejects.toThrow("could not be inspected (ERROR: unauthorized: authentication required): refusing to push over it");
});

test("lock: each image's index and arch digests, every arch built from the tag's commit and the one its leg pushed", async () => {
  const tools = registry({ "household-agent-a": built(REVISION) });
  const pushed = (image: string, arch: string) => (image === "household-agent-a" ? { amd64: D("1"), arm64: D("3") }[arch] : undefined);
  expect(await lockFor(tools, { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a"], pushed })).toEqual(LOCKED);
  // Without the legs' digests (a rerun that built nothing), the revision label is what ties it to the commit.
  expect(await lockFor(tools, { registry: REGISTRY, tag: "v1.2.3", revision: REVISION, images: ["household-agent-a"] })).toEqual(LOCKED);
});

test("lock: refused for another commit's arch, a digest no leg pushed, an extra or missing platform, a missing tag or a non-release tag", async () => {
  const of = (images: Parameters<typeof registry>[0], options: { tag?: string; pushed?: (image: string, arch: string) => string | undefined } = {}) =>
    lockFor(registry(images), { registry: REGISTRY, tag: options.tag ?? "v1.2.3", revision: REVISION, images: ["household-agent-a"], ...(options.pushed ? { pushed: options.pushed } : {}) });
  const mixed = built(REVISION);
  mixed.arches.arm64 = { ...mixed.arches.arm64, revision: OTHER };
  await expect(of({ "household-agent-a": mixed })).rejects.toThrow(`arm64 was built from ${OTHER}, not ${REVISION}`);
  await expect(of({ "household-agent-a": built(REVISION) }, { pushed: () => D("9") })).rejects.toThrow(`amd64 is ${D("1")}, but its build pushed ${D("9")}`);
  await expect(of({ "household-agent-a": { ...built(REVISION), extra: { architecture: "unknown", os: "unknown" } } })).rejects.toThrow("unexpected manifest for unknown/unknown");
  const one = built(REVISION);
  delete (one.arches as Record<string, unknown>).arm64;
  await expect(of({ "household-agent-a": one })).rejects.toThrow("no arm64 manifest");
  await expect(of({})).rejects.toThrow("ghcr.io/underwear/household-agent-a:v1.2.3: not found");
  await expect(of({ "household-agent-a": built(REVISION) }, { tag: "latest" })).rejects.toThrow("latest: not a release tag (vX.Y.Z)");
});

test("a release embeds only a complete lock of its own version and registry; the placeholder is refused", () => {
  const want = { version: "1.2.3", registry: REGISTRY, images: ["household-agent-a"] };
  expect(releaseLock(formatImageLock(LOCKED), want)).toEqual(LOCKED);
  expect(() => releaseLock(formatImageLock({ images: {} }), want)).toThrow("the image lock is the placeholder");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, version: "1.2.4" })).toThrow("the image lock is of 1.2.3, not 1.2.4");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, registry: "ghcr.io/other" })).toThrow("names registry ghcr.io/underwear, not ghcr.io/other");
  expect(() => releaseLock(formatImageLock(LOCKED), { ...want, images: ["household-agent-a", "household-agent-b"] })).toThrow("the image lock has household-agent-a; the release's harnesses need household-agent-a, household-agent-b");
  expect(() => releaseLock("{", want)).toThrow("not JSON");
});

test("a binary holds the lock only when every digest of it is in its bytes", () => {
  const all = lockDigests(LOCKED);
  expect(all).toHaveLength(5);
  const binary = new TextEncoder().encode(`\0\0prefix ${formatImageLock(LOCKED)} suffix`);
  expect(missingFromBinary(binary, LOCKED)).toEqual([]);
  expect(missingFromBinary(new TextEncoder().encode(`{"images":{}} ${D("1")}`), LOCKED)).toEqual(all.filter((each) => each !== D("1")));
});
