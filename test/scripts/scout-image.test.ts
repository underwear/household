import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PARENT_LABEL } from "../../scripts/image-lock";
import { runArgs, smoke, type Docker } from "../../scripts/scout-image";
import { AGENT_TOOL_ENV } from "../../src/core/install-env";
import { tempDir } from "../helpers";

// The standard scout image (src/scout-image): its Dockerfile, its tools script and CI's smoke test of a pushed digest.
// No Docker and no network: the Dockerfile is read as text, the script runs on stub tools, docker is a fake.

const REPO = join(import.meta.dir, "../..");
const FOLDER = join(REPO, "src/scout-image");
const DOCKERFILE = readFileSync(join(FOLDER, "Dockerfile"), "utf8");
/** The Dockerfile's instructions, continued lines joined and comments left out. */
const instructions = DOCKERFILE.replace(/\\\n/g, " ").split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
const stages = (() => {
  const out: string[][] = [];
  for (const line of instructions) { if (/^FROM\s/i.test(line)) out.push([]); out.at(-1)?.push(line); }
  return out;
})();
const finalStage = stages.at(-1)!.join("\n");

test("the final stage is the parent plus decision P2's tools: General's browser, media and developer tools, ripgrep and unzip", () => {
  expect(DOCKERFILE).toStartWith("# household-image:scout ");
  expect(stages.at(-1)![0]).toBe("FROM ${AGENT_IMAGE}");
  // AGENT_IMAGE is a global ARG with no default (a build without the parent fails), declared once before the first FROM.
  const globals = instructions.slice(0, instructions.findIndex((line) => /^FROM\s/.test(line)));
  expect(globals.filter((line) => /^ARG AGENT_IMAGE\b/.test(line))).toEqual(["ARG AGENT_IMAGE"]);
  const apt = /apt-get install -y --no-install-recommends ([^&]+)/.exec(finalStage)![1]!.trim().split(/\s+/);
  for (const tool of ["ffmpeg", "git", "jq", "python3", "python3-pip", "ripgrep", "unzip", "curl"]) expect(apt).toContain(tool);
  // Node from the checked download, Playwright from its lockfile with Chromium where the agent's tool env points, yt-dlp checked.
  expect(finalStage).toContain("COPY --from=downloads /opt/household/node /opt/household/node");
  expect(finalStage).toContain("COPY --from=downloads /yt-dlp /usr/local/bin/yt-dlp");
  expect(finalStage).toContain("npm ci --prefix /opt/household/scout-tools");
  expect(finalStage).toContain("playwright install --with-deps chromium");
  expect(finalStage).toContain(`ENV PLAYWRIGHT_BROWSERS_PATH=${AGENT_TOOL_ENV.PLAYWRIGHT_BROWSERS_PATH}`);
  expect(finalStage).toContain("household-scout-tools --record /etc/household/scout-image.json");
  // The parent recorded, and its user and home back as they were (its entrypoint is never set here: the harness's).
  expect(finalStage).toContain('LABEL org.household.parent="${AGENT_IMAGE}"');
  expect(stages.at(-1)!.slice(-2)).toEqual(["USER agent", "WORKDIR /home/agent"]);
  expect(finalStage).not.toMatch(/^(ENTRYPOINT|CMD)\s/m);
});

test("no Docker service, Docker disk or Docker packages are added (decision P3): the parent's Docker binaries stay as they are", () => {
  for (const stage of stages) {
    const text = stage.join("\n");
    expect(text).not.toMatch(/docker-ce|containerd|docker\.io|docker-compose|buildx|download\.docker\.com|dockerd|daemon\.json/i);
    expect(text).not.toMatch(/^VOLUME\s/m);
    expect(text).not.toMatch(/systemctl|update-rc\.d|\/etc\/docker/);
  }
});

test("every download is pinned: the base by digest, Node and yt-dlp by sha256, Playwright by its lockfile's integrity", () => {
  expect(DOCKERFILE).toMatch(/^ARG BASE_IMAGE=debian:bookworm-slim@sha256:[0-9a-f]{64}$/m);
  expect(stages[0]![0]).toBe("FROM ${BASE_IMAGE} AS downloads");
  for (const arg of ["NODE_SHA256_ARM64", "NODE_SHA256_X64", "YTDLP_SHA256"]) expect(DOCKERFILE).toMatch(new RegExp(`^ARG ${arg}=[0-9a-f]{64}$`, "m"));
  expect(DOCKERFILE).toMatch(/^ARG NODE_VERSION=22\.\d+\.\d+$/m);
  expect(DOCKERFILE).toMatch(/^ARG YTDLP_VERSION=\d{4}\.\d{2}\.\d{2}$/m);
  expect(stages[0]!.join("\n").match(/sha256sum -c -/g)).toHaveLength(2);
  const pkg = JSON.parse(readFileSync(join(FOLDER, "playwright/package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(pkg.dependencies.playwright).toMatch(/^\d+\.\d+\.\d+$/);
  const lock = JSON.parse(readFileSync(join(FOLDER, "playwright/package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; integrity?: string }> };
  expect(lock.packages["node_modules/playwright"]?.version).toBe(pkg.dependencies.playwright);
  for (const [name, entry] of Object.entries(lock.packages)) if (name) expect({ name, integrity: /^sha512-/.test(entry.integrity ?? "") }).toEqual({ name, integrity: true });
});

/** A folder of stub tools on PATH (python3 the real one), each saying its name and a version. */
function stubs(missing: string[] = []): string {
  const bin = join(tempDir(), "bin");
  mkdirSync(bin);
  for (const tool of ["node", "npm", "playwright", "ffmpeg", "yt-dlp", "git", "jq", "pip3", "rg", "unzip", "curl"].filter((each) => !missing.includes(each))) {
    writeFileSync(join(bin, tool), `#!/bin/sh\ncat >/dev/null\necho "${tool} 1.0"\necho more\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  symlinkSync(Bun.which("python3")!, join(bin, "python3"));
  return bin;
}
const tools = (bin: string, ...args: string[]) => Bun.spawnSync(["sh", join(FOLDER, "tools.sh"), ...args], { env: { PATH: `${bin}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });

test("tools.sh --record writes each tool's version as JSON; a missing tool fails it and writes nothing", () => {
  const out = join(tempDir(), "etc", "scout-image.json");
  const ok = tools(stubs(), "--record", out);
  expect({ code: ok.exitCode, stderr: ok.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const recorded = JSON.parse(readFileSync(out, "utf8")) as { image: string; tools: Record<string, string> };
  expect(recorded.image).toBe("household-scout");
  expect(Object.keys(recorded.tools).sort()).toEqual(["curl", "ffmpeg", "git", "jq", "node", "npm", "pip", "playwright", "python3", "rg", "unzip", "yt-dlp"]);
  expect(recorded.tools.rg).toBe("rg 1.0");
  const gone = join(tempDir(), "scout-image.json");
  const failed = tools(stubs(["rg"]), "--record", gone);
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr.toString()).toContain("rg (rg) is missing");
  expect(Bun.file(gone).size).toBe(0);
  expect(tools(stubs(), "--other").exitCode).toBe(2);
});

const SCOUT = `ghcr.io/underwear/household-scout-x@sha256:${"8".repeat(64)}`;
const PARENT = `ghcr.io/underwear/household-agent-x@sha256:${"3".repeat(64)}`;
const L = (c: string) => `sha256:${c.repeat(64)}`;

/** docker as the smoke test asks it: pulls, inspections and runs of the two images, answers changed by `change`. */
function docker(change: { config?: Record<string, unknown>; label?: string; layers?: string[]; tools?: boolean; harness?: string; pull?: string } = {}): Docker & { asked: string[][] } {
  const asked: string[][] = [];
  const base = { Entrypoint: ["household-entrypoint"], Cmd: null, User: "agent", WorkingDir: "/home/agent" };
  const fake = (async (args: string[]) => {
    asked.push(args);
    const ok = (stdout: string) => ({ ok: true, stdout, stderr: "" });
    if (args[0] === "pull") return args.at(-1) === change.pull ? { ok: false, stdout: "", stderr: "manifest unknown\n" } : ok("");
    if (args[0] === "image") {
      const ref = args.at(-1)!;
      if (ref === PARENT) return ok(`${JSON.stringify({ ...base, Labels: { "org.opencontainers.image.revision": "x" } })}\t${JSON.stringify([L("a"), L("b")])}\n`);
      return ok(`${JSON.stringify({ ...base, ...change.config, Labels: { [PARENT_LABEL]: change.label ?? PARENT } })}\t${JSON.stringify(change.layers ?? [L("a"), L("b"), L("c")])}\n`);
    }
    const ref = args[args.indexOf("--entrypoint") + 2]!;
    const entrypoint = args[args.indexOf("--entrypoint") + 1]!;
    if (entrypoint === "household-scout-tools") return change.tools === false ? { ok: false, stdout: "", stderr: "household-scout-tools: headless Chromium: no browser\n" } : ok("every tool is there\n");
    if (entrypoint === "sh") return ok(ref === SCOUT && change.harness ? change.harness : "abc  /usr/local/bin/x\n");
    return ok("x 1.0\n");
  }) as Docker & { asked: string[][] };
  fake.asked = asked;
  return fake;
}
const run = (fake: Docker) => smoke(fake, { scout: SCOUT, parent: PARENT, harnessFiles: ["/usr/local/bin/x"], harnessVersion: ["x", "--version"] });

test("the smoke test passes a scout image that keeps its parent's config, binary and layers and whose tools check passes, offline as the agent", async () => {
  const fake = docker();
  await run(fake);
  expect(fake.asked.filter((args) => args[0] === "pull")).toEqual([["pull", "--quiet", SCOUT], ["pull", "--quiet", PARENT]]);
  const check = fake.asked.find((args) => args.includes("household-scout-tools"))!;
  expect(check).toEqual(runArgs(SCOUT, "household-scout-tools", ["--check"]));
  expect(check.slice(0, 4)).toEqual(["run", "--rm", "--network", "none"]);
  expect(check).toContain(`PLAYWRIGHT_BROWSERS_PATH=${AGENT_TOOL_ENV.PLAYWRIGHT_BROWSERS_PATH}`);
  expect(check).toContain("/home/agent:rw,uid=1000,gid=1000,mode=0755");
  // Every run has no network, the harness's own included.
  for (const args of fake.asked.filter((each) => each[0] === "run")) expect(args.slice(2, 4)).toEqual(["--network", "none"]);
});

test("the smoke test refuses a scout image whose harness, config, parent, layers or tools are not right, or that is not named by digest", async () => {
  await expect(run(docker({ harness: "def  /usr/local/bin/x\n" }))).rejects.toThrow("its harness is not its parent's");
  await expect(run(docker({ config: { Entrypoint: ["sh"] } }))).rejects.toThrow('its Entrypoint is ["sh"], its parent\'s ["household-entrypoint"]');
  await expect(run(docker({ config: { User: "root" } }))).rejects.toThrow("its User is");
  await expect(run(docker({ config: { WorkingDir: "/" } }))).rejects.toThrow("its WorkingDir is");
  await expect(run(docker({ label: `ghcr.io/underwear/household-agent-y@sha256:${"3".repeat(64)}` }))).rejects.toThrow("records ghcr.io/underwear/household-agent-y");
  await expect(run(docker({ layers: [L("e"), L("b"), L("c")] }))).rejects.toThrow(`not built on the layers of ${PARENT}`);
  await expect(run(docker({ layers: [L("a"), L("b")] }))).rejects.toThrow("not built on the layers");
  await expect(run(docker({ tools: false }))).rejects.toThrow("its tools check failed: household-scout-tools: headless Chromium: no browser");
  await expect(run(docker({ pull: SCOUT }))).rejects.toThrow("could not be pulled");
  await expect(smoke(docker(), { scout: "ghcr.io/underwear/household-scout-x:v1.2.3", parent: PARENT, harnessFiles: ["/x"], harnessVersion: ["x"] })).rejects.toThrow("is not an image by digest");
  await expect(smoke(docker(), { scout: SCOUT, parent: PARENT, harnessFiles: [], harnessVersion: ["x"] })).rejects.toThrow("--harness-files names no absolute paths");
});
