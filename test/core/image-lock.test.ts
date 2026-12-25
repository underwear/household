import { expect, test } from "bun:test";
import { formatImageLock, imageArch, isPlaceholderLock, parseImageLock, pinnedImage, type ImageLock } from "../../src/core/image-lock";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const LOCK: ImageLock = {
  version: "1.2.3", registry: "ghcr.io/underwear", revision: "a".repeat(40),
  images: {
    "household-agent-b": { index: D("5"), platforms: { amd64: { manifest: D("6"), config: D("7") }, arm64: { manifest: D("8"), config: D("9") } } },
    "household-agent-a": { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } },
  },
};

test("a lock round-trips through its file form, images sorted, the same text again", () => {
  const text = formatImageLock(LOCK);
  expect(Object.keys(JSON.parse(text).images)).toEqual(["household-agent-a", "household-agent-b"]);
  const back = parseImageLock(JSON.parse(text));
  expect(back).toEqual(LOCK);
  expect(formatImageLock(back)).toBe(text);
  expect(text.endsWith("}\n")).toBe(true);
  expect(formatImageLock({ images: {} })).toBe('{\n  "images": {}\n}\n');
  expect(isPlaceholderLock(parseImageLock({ images: {} }))).toBe(true);
  expect(isPlaceholderLock(LOCK)).toBe(false);
});

test("anything but exactly a lock is refused: a tag for a digest, a missing arch, unknown fields, images without a release", () => {
  const image = LOCK.images["household-agent-a"]!;
  const refused = [
    { ...LOCK, images: { "household-agent-a": { ...image, index: "v1.2.3" } } },
    { ...LOCK, images: { "household-agent-a": { ...image, platforms: { ...image.platforms, arm64: { manifest: "ghcr.io/x:latest", config: D("4") } } } } },
    { ...LOCK, images: { "household-agent-a": { ...image, platforms: { amd64: image.platforms.amd64 } } } },
    { ...LOCK, images: { "household-agent-a": { ...image, context: "./image" } } },
    { ...LOCK, images: { "some-image": image } },
    { ...LOCK, tag: "v1.2.3" },
    { images: LOCK.images },
    { ...LOCK, revision: undefined },
    { ...LOCK, revision: "v1.2.3" },
    { ...LOCK, registry: "ghcr.io/x:tag" },
    { ...LOCK, version: "v1.2.3" },
    [],
    null,
  ];
  for (const value of refused) expect(() => parseImageLock(value)).toThrow("not an image lock");
});

test("the pinned image of an arch is the registry's name at its manifest digest; none for an image the lock lacks", () => {
  expect(pinnedImage(LOCK, "household-agent-a", "arm64")).toEqual({ ref: `ghcr.io/underwear/household-agent-a@${D("3")}`, manifest: D("3"), config: D("4"), index: D("0") });
  expect(pinnedImage(LOCK, "household-agent-b", "amd64")!.ref).toBe(`ghcr.io/underwear/household-agent-b@${D("6")}`);
  expect(pinnedImage(LOCK, "household-agent-c", "amd64")).toBeUndefined();
  expect(pinnedImage(LOCK, "constructor", "amd64")).toBeUndefined();
  expect(pinnedImage({ images: {} }, "household-agent-a", "amd64")).toBeUndefined();
  expect([imageArch("arm64"), imageArch("x64"), imageArch("ia32")]).toEqual(["arm64", "amd64", undefined]);
});
