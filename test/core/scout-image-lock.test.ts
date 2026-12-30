import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatImageLock, parseImageLock, type ImageLock } from "../../src/core/image-lock";
import { BUILT_AT_SKEW_MS, formatScoutImageLock, futureBuildProblem, isPlaceholderScoutLock, isUtcTime, parseScoutImageLock, pinnedScoutImage, scoutImageName, scoutLockProblem, scoutParentName, type ScoutImageLock } from "../../src/core/scout-image-lock";

const D = (c: string) => `sha256:${c.repeat(64)}`;
const COMMIT = "a".repeat(40);
const LOCK: ImageLock = {
  version: "1.2.3", registry: "ghcr.io/underwear", revision: COMMIT,
  images: { "household-agent-a": { index: D("0"), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D("3"), config: D("4") } } } },
};
const SCOUTS: ScoutImageLock = {
  scoutLock: 1, version: "1.2.3", registry: "ghcr.io/underwear", revision: COMMIT,
  images: { "household-scout-a": { parent: "household-agent-a", index: D("5"), platforms: {
    amd64: { manifest: D("6"), config: D("7"), parentManifest: D("1"), builtAt: "2026-12-30T10:00:00.000Z" },
    arm64: { manifest: D("8"), config: D("9"), parentManifest: D("3"), builtAt: "2026-12-30T10:00:01Z" },
  } } },
};
const image = SCOUTS.images["household-scout-a"]!;

test("a scout lock round-trips through its file form, its version first, images sorted, the same text again", () => {
  const two: ScoutImageLock = { ...SCOUTS, images: { "household-scout-b": { ...image, parent: "household-agent-b" }, "household-scout-a": image } };
  const text = formatScoutImageLock(two);
  expect(Object.keys(JSON.parse(text))).toEqual(["scoutLock", "version", "registry", "revision", "images"]);
  expect(Object.keys(JSON.parse(text).images)).toEqual(["household-scout-a", "household-scout-b"]);
  expect(parseScoutImageLock(JSON.parse(text))).toEqual(two);
  expect(formatScoutImageLock(parseScoutImageLock(JSON.parse(text)))).toBe(text);
  expect(formatScoutImageLock({ scoutLock: 1, images: {} })).toBe('{\n  "scoutLock": 1,\n  "images": {}\n}\n');
  expect(isPlaceholderScoutLock(parseScoutImageLock({ scoutLock: 1, images: {} }))).toBe(true);
  expect(isPlaceholderScoutLock(SCOUTS)).toBe(false);
  expect([scoutImageName("codex-app-server"), scoutParentName("household-scout-codex-app-server")]).toEqual(["household-scout-codex-app-server", "household-agent-codex-app-server"]);
});

test("anything but exactly a scout lock of this version is refused: strict at every level", () => {
  const arm64 = image.platforms.arm64;
  const refused = [
    { ...SCOUTS, scoutLock: 2 }, // a later format this reader does not know
    { ...SCOUTS, scoutLock: "1" },
    (({ scoutLock: _, ...rest }) => rest)(SCOUTS), // no version of its own: today's image lock's shape
    { ...SCOUTS, extra: true },
    { ...SCOUTS, images: { "household-scout-a": { ...image, context: "./image" } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, index: "v1.2.3" } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, parent: "household-agent-b" } } }, // another harness's parent
    { ...SCOUTS, images: { "household-scout-a": { ...image, parent: "debian:bookworm" } } },
    { ...SCOUTS, images: { "household-agent-a": { ...image } } }, // a harness image's name
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { amd64: image.platforms.amd64 } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, parentManifest: "ghcr.io/x:latest" } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, builtAt: "2026-12-30" } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, builtAt: "2026-12-30T10:00:00+01:00" } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, builtAt: "2026-13-45T10:00:00Z" } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, builtAt: "2026-02-31T12:00:00Z" } } } } }, // no such day
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, builtAt: "2026-12-30T24:00:00Z" } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: { ...arm64, extra: 1 } } } } },
    { ...SCOUTS, images: { "household-scout-a": { ...image, platforms: { ...image.platforms, arm64: (({ builtAt: _, ...rest }) => rest)(arm64) } } } },
    { scoutLock: 1, images: SCOUTS.images }, // images without their release
    { ...SCOUTS, revision: "v1.2.3" },
    { ...SCOUTS, registry: "ghcr.io/x:tag" },
    [],
    null,
  ];
  for (const value of refused) expect(() => parseScoutImageLock(value)).toThrow("not a scout image lock");
});

test("the two locks are separate files that never read as each other: today's lock keeps its format and refuses scout images", () => {
  // An older Household reads only release-images.json with this strict reader: a scout lock, or a scout image in it, is refused.
  expect(() => parseImageLock(SCOUTS)).toThrow("not an image lock");
  expect(() => parseImageLock({ ...LOCK, images: { ...LOCK.images, "household-scout-a": LOCK.images["household-agent-a"] } })).toThrow("not an image lock");
  expect(() => parseScoutImageLock(LOCK)).toThrow("not a scout image lock");
  expect(() => parseScoutImageLock(JSON.parse(formatImageLock({ images: {} })))).toThrow("not a scout image lock");
  // The committed placeholders: each its own file, each read only by its own reader, today's exactly as before.
  const app = join(import.meta.dir, "../../src/app");
  expect(readFileSync(join(app, "release-images.json"), "utf8")).toBe('{\n  "images": {}\n}\n');
  expect(readFileSync(join(app, "release-scout-images.json"), "utf8")).toBe('{\n  "scoutLock": 1,\n  "images": {}\n}\n');
  expect(() => parseImageLock(JSON.parse(readFileSync(join(app, "release-scout-images.json"), "utf8")))).toThrow("not an image lock");
  expect(formatImageLock(LOCK)).not.toContain("scout");
});

test("a scout lock goes with its image lock only when the same release built each arch on the harness image it pins", () => {
  expect(scoutLockProblem(SCOUTS, LOCK)).toBeUndefined();
  expect(scoutLockProblem({ scoutLock: 1, images: {} }, { images: {} })).toBeUndefined();
  expect(scoutLockProblem({ ...SCOUTS, version: "1.2.4" }, LOCK)).toBe("it is of release 1.2.4, its image lock of 1.2.3");
  expect(scoutLockProblem({ ...SCOUTS, registry: "ghcr.io/other" }, LOCK)).toBe("it names registry ghcr.io/other, its image lock ghcr.io/underwear");
  expect(scoutLockProblem({ ...SCOUTS, revision: "b".repeat(40) }, LOCK)).toContain("it was built from bbbb");
  expect(scoutLockProblem(SCOUTS, { ...LOCK, images: {} })).toBe("household-scout-a is built on household-agent-a, which its image lock does not pin");
  const moved = { ...LOCK, images: { "household-agent-a": { ...LOCK.images["household-agent-a"]!, platforms: { ...LOCK.images["household-agent-a"]!.platforms, arm64: { manifest: D("e"), config: D("4") } } } } };
  expect(scoutLockProblem(SCOUTS, moved)).toBe(`household-scout-a for arm64 is built on ${D("3")}, not the ${D("e")} its image lock pins`);
});

test("the pinned scout image of an arch: its digest, its parent by digest and when it was built; none for one the lock lacks", () => {
  expect(pinnedScoutImage(SCOUTS, "household-scout-a", "arm64")).toEqual({ ref: `ghcr.io/underwear/household-scout-a@${D("8")}`, manifest: D("8"), config: D("9"), index: D("5"), parent: `ghcr.io/underwear/household-agent-a@${D("3")}`, builtAt: "2026-12-30T10:00:01Z" });
  expect(pinnedScoutImage(SCOUTS, "household-scout-b", "amd64")).toBeUndefined();
  expect(pinnedScoutImage(SCOUTS, "constructor", "amd64")).toBeUndefined();
  expect(pinnedScoutImage({ scoutLock: 1, images: {} }, "household-scout-a", "amd64")).toBeUndefined();
});

test("a build time is a real UTC moment on the calendar; one beyond a small skew into the future cannot be believed", () => {
  for (const good of ["2026-12-30T10:00:00Z", "2026-12-30T10:00:00.123456789Z", "2028-02-29T23:59:59Z"]) expect({ good, ok: isUtcTime(good) }).toEqual({ good, ok: true });
  for (const bad of ["2026-02-31T12:00:00Z", "2027-02-29T00:00:00Z", "2026-12-30T24:00:00Z", "2026-12-30T10:60:00Z", "2026-12-30T10:00:60Z", "1999-12-31T00:00:00Z", "2026-12-30 10:00:00Z", "2026-12-30T10:00:00+00:00"]) expect({ bad, ok: isUtcTime(bad) }).toEqual({ bad, ok: false });
  const at = Date.parse("2026-12-30T10:00:01Z");
  expect(futureBuildProblem(SCOUTS, at)).toBeUndefined();
  expect(futureBuildProblem(SCOUTS, at - BUILT_AT_SKEW_MS + 1000)).toBeUndefined();
  expect(futureBuildProblem(SCOUTS, at - BUILT_AT_SKEW_MS - 500)).toBe("household-scout-a for arm64 says it was built at 2026-12-30T10:00:01Z, in the future");
});
