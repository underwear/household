import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { microvmRuntime } from "../../src/app/runtime-services";
import { parseImageLock, type ImageLock } from "../../src/core/image-lock";
import { parseScoutImageLock, type ScoutImageLock } from "../../src/core/scout-image-lock";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

// The production runtime as the daemon makes it (`microvmRuntime`), with only the external commands faked: an msb and
// a docker of the test's own. Every scout boots its harness's standard scout image, so the runtime must know where it
// comes from: a compiled release's scout lock, or a checkout's folder built on its harness image.

const undo: (() => void)[] = [];
afterEach(() => { for (const each of undo.splice(0).reverse()) each(); });
function setEnv(name: string, value: string | undefined) {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  undo.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

const D = (c: string) => `sha256:${c.repeat(64)}`;
const HARNESSES = ["claude-code-tmux", "codex-app-server"] as const;
const REGISTRY = "ghcr.io/example/household";
const REVISION = "a".repeat(40);

/** A release's two locks, the scout images built on exactly the harness images the image lock pins. */
function locks(): { images: ImageLock; scouts: ScoutImageLock } {
  const at = "2026-12-28T10:00:00Z";
  const images = parseImageLock({ version: "1.0.0", registry: REGISTRY, revision: REVISION, images: Object.fromEntries(HARNESSES.map((h, i) => [`household-agent-${h}`, { index: D(`${i}`), platforms: { amd64: { manifest: D("1"), config: D("2") }, arm64: { manifest: D(`${3 + i}`), config: D("5") } } }])) });
  const scouts = parseScoutImageLock({ scoutLock: 1, version: "1.0.0", registry: REGISTRY, revision: REVISION, images: Object.fromEntries(HARNESSES.map((h, i) => [`household-scout-${h}`, { parent: `household-agent-${h}`, index: D("6"), platforms: { amd64: { manifest: D("7"), config: D("8"), parentManifest: D("1"), builtAt: at }, arm64: { manifest: D("ab"[i]!), config: D("cd"[i]!), parentManifest: D(`${3 + i}`), builtAt: at } } }])) });
  return { images, scouts };
}

/**
 * A scratch Household, an msb and a docker of the test's own on PATH: msb serves the pinned images it is given (`served`
 * file per reference) once pulled, and imports what docker saves; both write what they were asked to `log`.
 */
function machine() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: realpathSync(tempDir()) });
  writeFileSync(paths.configFile, "keys:\n  fake: {provider: anthropic, value: sk-ant-api03-fixture-key}\n");
  const state = realpathSync(tempDir()), bin = join(realpathSync(tempDir()), "bin");
  mkdirSync(bin);
  const name = 'name=$(printf %s "$1" | tr "/:@" "___")';
  writeFileSync(join(bin, "msb"), `#!/bin/sh
echo "msb $*" >> "${state}/log"
case "$1" in
  --version) echo "msb 0.7.13" ;;
  pull) shift 2; ${name}; [ -f "${state}/served-$name" ] && cp "${state}/served-$name" "${state}/have-$name" || exit 1 ;;
  image) shift 2; ${name}; [ -f "${state}/have-$name" ] && cat "${state}/have-$name" || exit 1 ;;
  load) file=$3; shift 4; ${name}; printf '{"config":{"digest":"%s"}}' "$(cat "$file")" > "${state}/have-$name" ;;
  *) echo "[]" ;;
esac
`);
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "docker $*" >> "${state}/log"
case "$1" in
  build) for tag; do :; done; while [ $# -gt 0 ]; do [ "$1" = --tag ] && tag=$2; shift; done; ${name.replace('"$1"', '"$tag"')}; echo "sha256:built-$name" > "${state}/docker-$name"; cat "${state}/docker-$name" ;;
  save) out=$3; tag=$4; set -- "$tag"; ${name}; cp "${state}/docker-$name" "$out" ;;
esac
`);
  chmodSync(join(bin, "msb"), 0o755); chmodSync(join(bin, "docker"), 0o755);
  setEnv("MSB_HOME", tempDir()); setEnv("MSB_CONFIG_PATH", undefined); setEnv("PATH", `${bin}:${process.env.PATH}`);
  const serve = (ref: string, manifest: string, config: string) => writeFileSync(join(state, `served-${ref.replace(/[/:@]/g, "_")}`), JSON.stringify({ digest: manifest, config: { digest: config } }));
  const log = () => (existsSync(join(state, "log")) ? readFileSync(join(state, "log"), "utf8").trim().split("\n") : []);
  return { paths, env: { ...process.env, HOUSEHOLD_MSB: join(bin, "msb") }, serve, log };
}

test("the daemon's runtime, compiled: each harness's scout image is its release's pin, pulled by digest and checked; never a build", async () => {
  const { paths, env, serve, log } = machine();
  const { images, scouts } = locks();
  const runtime = microvmRuntime(paths, undefined, { env }, undefined, undefined, {
    images: { compiled: true, lock: () => images, version: "1.0.0", arch: "arm64" },
    scouts: { compiled: true, scoutLock: () => scouts, lock: () => images, version: "1.0.0", arch: "arm64" },
  });
  for (const harness of HARNESSES) {
    const pin = { ...scouts.images[`household-scout-${harness}`]!.platforms.arm64 };
    const ref = `${REGISTRY}/household-scout-${harness}@${pin.manifest}`;
    serve(ref, pin.manifest, pin.config);
    // A release has no folders: its harness image's context is none.
    const source = await runtime.scoutImageSource(`household-scout-${harness}`, undefined);
    expect(source).toMatchObject({ kind: "pinned", pin: { ref, config: pin.config } });
    expect(source).not.toHaveProperty("buildable");
    expect(await runtime.prepareScoutImage(`household-scout-${harness}`, `household-agent-${harness}`, undefined)).toMatchObject({ kind: "pinned", ref, id: pin.config });
    expect(log()).toContain(`msb pull --quiet ${ref}`);
  }
  expect(log().some((line) => line.startsWith("docker "))).toBe(false);
  // A release that has no scout image for this arch, or one whose download fails: refused with words, nothing built.
  const none = microvmRuntime(paths, undefined, { env }, undefined, undefined, { scouts: { compiled: true, scoutLock: () => ({ scoutLock: 1, images: {} }), lock: () => images, version: "1.0.0", arch: "arm64" } });
  await expect(none.prepareScoutImage("household-scout-codex-app-server", "household-agent-codex-app-server", undefined)).rejects.toThrow("compiled without its scout image lock");
});

test("the daemon's runtime, in a checkout: the scout image is built from its folder FROM its harness image built here, and imported", async () => {
  const { paths, env, log } = machine();
  const root = realpathSync(tempDir());
  mkdirSync(join(root, "src", "scout-image"), { recursive: true });
  const harnessContext = join(root, "adapters", "x");
  mkdirSync(harnessContext, { recursive: true });
  const runtime = microvmRuntime(paths, undefined, { env }, undefined, undefined, {
    images: { compiled: false, root, env: { HOUSEHOLD_BUILD_IMAGES: "1" } },
    scouts: { compiled: false, root, env: { HOUSEHOLD_BUILD_IMAGES: "1" } },
  });
  for (const harness of HARNESSES) {
    expect(await runtime.scoutImageSource(`household-scout-${harness}`, harnessContext)).toEqual({ kind: "build" });
    const prepared = await runtime.prepareScoutImage(`household-scout-${harness}`, `household-agent-${harness}`, harnessContext);
    expect(prepared).toEqual({ kind: "built", ref: `household-scout-${harness}`, id: `sha256:built-household-scout-${harness}` });
    const builds = log().filter((line) => line.startsWith("docker build"));
    expect(builds.at(-2)).toBe(`docker build --quiet --provenance=false --tag household-agent-${harness} ${harnessContext}`);
    expect(builds.at(-1)).toBe(`docker build --quiet --provenance=false --build-arg AGENT_IMAGE=household-agent-${harness} --tag household-scout-${harness} ${join(root, "src", "scout-image")}`);
    expect(await runtime.inspectImage(prepared, 1000)).toBe("verified");
  }
});
