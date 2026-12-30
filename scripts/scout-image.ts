#!/usr/bin/env bun
// The smoke test of a standard scout image in CI (.github/workflows/images.yml, its scout legs), run on the digest the
// leg pushed (or kept) before it is attested, so a digest that fails it is never adopted:
//   smoke <scout ref@digest> <parent ref@digest> --harness-files "<path>…" --harness-version "<command>…"
// Both images are pulled by digest. The scout image must keep the parent's entrypoint, command, user and working
// folder, record that parent (org.household.parent) and start with its layers; inside it, with no network, as the
// agent, with the tool environment a VM gets (AGENT_TOOL_ENV) and a fresh home, `household-scout-tools --check` must pass
// (src/scout-image/tools.sh: every tool there and running, headless Chromium opening a page); and the harness's files
// (`--harness-files`, hashed) and version (`--harness-version`) must be exactly the parent's.
import { AGENT_TOOL_ENV } from "../src/core/install-env";
import { PARENT_LABEL } from "./image-lock";

type Answer = { ok: boolean; stdout: string; stderr: string };
/** `docker <args>`, as CI runs it. */
export type Docker = (args: string[]) => Promise<Answer>;

export const dockerCli: Docker = async (args) => {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { ok: code === 0, stdout, stderr };
};

const BY_DIGEST = /^[a-z0-9.:/_-]+@sha256:[0-9a-f]{64}$/;
/** What the scout image must keep of its parent's config. */
const KEPT = ["Entrypoint", "Cmd", "User", "WorkingDir"] as const;

interface Inspected { config: Record<string, unknown>; labels: Record<string, string>; layers: string[] }

async function inspect(docker: Docker, ref: string): Promise<Inspected> {
  const answer = await docker(["image", "inspect", "--format", "{{json .Config}}\t{{json .RootFS.Layers}}", ref]);
  if (!answer.ok) throw new Error(`${ref}: could not be inspected (${answer.stderr.trim().split("\n")[0] ?? ""})`);
  const [config, layers] = answer.stdout.trim().split("\t");
  let parsed: { config: Record<string, unknown>; layers: unknown };
  try { parsed = { config: JSON.parse(config ?? "") as Record<string, unknown>, layers: JSON.parse(layers ?? "") }; } catch { throw new Error(`${ref}: its description is not understood`); }
  const labels = (parsed.config.Labels ?? {}) as Record<string, string>;
  if (!Array.isArray(parsed.layers) || !parsed.layers.every((each) => typeof each === "string")) throw new Error(`${ref}: its layers are not understood`);
  return { config: parsed.config, labels, layers: parsed.layers as string[] };
}

/** `docker run` of `ref`, with no network, as its user, the tool environment and a fresh home, running `entrypoint args`. */
export const runArgs = (ref: string, entrypoint: string, args: readonly string[]): string[] => [
  "run", "--rm", "--network", "none", "--shm-size", "1g", "--tmpfs", "/home/agent:rw,uid=1000,gid=1000,mode=0755",
  ...Object.entries(AGENT_TOOL_ENV).flatMap(([name, value]) => ["--env", `${name}=${value}`]),
  "--entrypoint", entrypoint, ref, ...args,
];

/**
 * The script that describes the harness's files in an image: every file and link under the named paths, sorted, each
 * with its mode and its sha256 (a link: its target). A path that is missing, a traversal or a hash that fails fails it
 * (each step's status checked: the images' sh may have no pipefail).
 */
export const HARNESS_FILES_SCRIPT = String.raw`list=$(find "$@" \( -type f -o -type l \)) || exit 1
[ -n "$list" ] || exit 1
printf '%s\n' "$list" | sort | while IFS= read -r file; do
  mode=$(stat -c %a "$file") || exit 1
  if [ -L "$file" ]; then what="-> $(readlink "$file")" || exit 1; else what=$(sha256sum < "$file") || exit 1; fi
  printf '%s %s %s\n' "$mode" "$what" "$file"
done`;

/** The harness's files of `ref` described (`HARNESS_FILES_SCRIPT`), then its version as `version` says it. */
async function harnessOf(docker: Docker, ref: string, files: readonly string[], version: readonly string[]): Promise<string> {
  const hashed = await docker(runArgs(ref, "sh", ["-c", HARNESS_FILES_SCRIPT, "sh", ...files]));
  if (!hashed.ok || !hashed.stdout.trim()) throw new Error(`${ref}: the harness's files could not be read (${hashed.stderr.trim().split("\n")[0] ?? "none found"})`);
  const said = await docker(runArgs(ref, version[0]!, version.slice(1)));
  if (!said.ok || !said.stdout.trim()) throw new Error(`${ref}: ${version.join(" ")} failed (${said.stderr.trim().split("\n")[0] ?? ""})`);
  return `${hashed.stdout.trim()}\n${said.stdout.trim()}`;
}

/** The smoke test: resolves when the scout image passes it, throws why not otherwise. */
export async function smoke(docker: Docker, { scout, parent, harnessFiles, harnessVersion }: { scout: string; parent: string; harnessFiles: readonly string[]; harnessVersion: readonly string[] }): Promise<void> {
  for (const ref of [scout, parent]) if (!BY_DIGEST.test(ref)) throw new Error(`${ref} is not an image by digest`);
  if (harnessFiles.length === 0 || !harnessFiles.every((file) => file.startsWith("/"))) throw new Error("--harness-files names no absolute paths");
  if (harnessVersion.length === 0) throw new Error("--harness-version names no command");
  for (const ref of [scout, parent]) {
    const pulled = await docker(["pull", "--quiet", ref]);
    if (!pulled.ok) throw new Error(`${ref}: could not be pulled (${pulled.stderr.trim().split("\n")[0] ?? ""})`);
  }
  const [child, base] = [await inspect(docker, scout), await inspect(docker, parent)];
  for (const key of KEPT) {
    if (JSON.stringify(child.config[key] ?? null) !== JSON.stringify(base.config[key] ?? null)) throw new Error(`${scout}: its ${key} is ${JSON.stringify(child.config[key] ?? null)}, its parent's ${JSON.stringify(base.config[key] ?? null)}`);
  }
  if (child.labels[PARENT_LABEL] !== parent) throw new Error(`${scout}: records ${child.labels[PARENT_LABEL] ?? "no parent"}, not ${parent}`);
  if (base.layers.length === 0 || child.layers.length <= base.layers.length || base.layers.some((layer, at) => child.layers[at] !== layer)) throw new Error(`${scout}: not built on the layers of ${parent}`);
  const tools = await docker(runArgs(scout, "household-scout-tools", ["--check"]));
  if (!tools.ok) throw new Error(`${scout}: its tools check failed: ${(tools.stderr.trim() || tools.stdout.trim()).split("\n").slice(-3).join(" / ")}`);
  const [mine, theirs] = [await harnessOf(docker, scout, harnessFiles, harnessVersion), await harnessOf(docker, parent, harnessFiles, harnessVersion)];
  if (mine !== theirs) throw new Error(`${scout}: its harness is not its parent's (its files or version differ)`);
}

if (import.meta.main) {
  const fail = (text: string): never => { console.error(`::error::${text}`); process.exit(1); };
  const positional: string[] = [];
  const options: Record<string, string> = {};
  const argv = process.argv.slice(2);
  for (let at = 0; at < argv.length; at++) {
    if (argv[at] === "--harness-files" || argv[at] === "--harness-version") options[argv[at]!.slice(2)] = argv[++at] ?? "";
    else positional.push(argv[at]!);
  }
  const [command, scout, parent] = positional;
  if (command !== "smoke" || !scout || !parent) fail("usage: bun scripts/scout-image.ts smoke <scout@digest> <parent@digest> --harness-files \"<path>…\" --harness-version \"<command>…\"");
  const words = (text: string | undefined) => (text ?? "").trim().split(/\s+/).filter(Boolean);
  try {
    await smoke(dockerCli, { scout: scout!, parent: parent!, harnessFiles: words(options["harness-files"]), harnessVersion: words(options["harness-version"]) });
    console.log(`${scout}: passed its smoke test`);
  } catch (error) { fail((error as Error).message); }
}
