import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PARENT_LABEL } from "../../scripts/image-lock";
import { HARNESS_FILES_SCRIPT, runArgs, smoke, type Docker } from "../../scripts/scout-image";
import { AGENT_TOOL_ENV } from "../../src/core/install-env";
import { tempDir } from "../helpers";

// The standard scout image (src/scout-image): its Dockerfile, its scripts (run on stub tools with a PATH of their own,
// nothing of the host's but the few system commands named) and CI's smoke test of a pushed digest. No Docker and no
// network: the Dockerfile is read as text, downloads are a stub curl, docker is a fake.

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
const downloadStage = stages[0]!.join("\n");
/** browsers.lock's entries: name, revision, arch, sha256, url. */
const LOCK_TEXT = readFileSync(join(FOLDER, "browsers.lock"), "utf8");
const browsers = LOCK_TEXT.split("\n").filter((line) => line.trim() && !line.startsWith("#")).map((line) => line.trim().split(/\s+/) as [string, string, string, string, string]);

test("the final stage is the parent plus decision P2's tools: General's browser, media and developer tools, ripgrep and unzip", () => {
  expect(DOCKERFILE).toStartWith("# household-image:scout ");
  expect(stages.at(-1)![0]).toBe("FROM ${AGENT_IMAGE}");
  // AGENT_IMAGE is a global ARG with no default (a build without the parent fails), declared once before the first FROM.
  const globals = instructions.slice(0, instructions.findIndex((line) => /^FROM\s/.test(line)));
  expect(globals.filter((line) => /^ARG AGENT_IMAGE\b/.test(line))).toEqual(["ARG AGENT_IMAGE"]);
  const apt = /apt-get install -y --no-install-recommends ([^&]+)/.exec(finalStage)![1]!.trim().split(/\s+/);
  for (const tool of ["ffmpeg", "git", "jq", "python3", "python3-pip", "ripgrep", "unzip", "curl"]) expect(apt).toContain(tool);
  // Node from the checked download, Playwright from its lockfile with no package scripts, its browsers from the checked
  // archives where the agent's tool env points, its system libraries from Debian; yt-dlp checked.
  expect(finalStage).toContain("COPY --from=downloads /opt/household/node /opt/household/node");
  expect(finalStage).toContain("COPY --from=downloads /opt/household/playwright /opt/household/playwright");
  expect(finalStage).toContain("COPY --from=downloads /yt-dlp /usr/local/bin/yt-dlp");
  expect(finalStage).toContain("npm ci --prefix /opt/household/scout-tools --omit=dev --ignore-scripts");
  expect(finalStage).toContain("playwright install-deps chromium");
  expect(DOCKERFILE).not.toMatch(/playwright install(?! ?-deps)/);
  expect(finalStage).toContain(`ENV PLAYWRIGHT_BROWSERS_PATH=${AGENT_TOOL_ENV.PLAYWRIGHT_BROWSERS_PATH}`);
  // npm's globals under /usr/local; Playwright found by name from anywhere (Node's global folder); /work, the scout's folder.
  expect(finalStage).toContain("npm config set prefix /usr/local --location=global");
  // Through Household's defaults (shim/household-playwright.cjs), never the package alone: the global module and the command.
  expect(finalStage).toContain("COPY shim/ /opt/household/scout-tools/shim/");
  expect(finalStage).toContain("ln -sfn /opt/household/scout-tools/shim/playwright /opt/household/node/lib/node/playwright");
  expect(finalStage).toContain("ln -sfn /opt/household/scout-tools/shim/playwright-core /opt/household/node/lib/node/playwright-core");
  expect(finalStage).toContain("ln -sf /opt/household/scout-tools/shim/playwright-cli.sh /usr/local/bin/playwright");
  expect(finalStage).not.toMatch(/ln -sfn? \/opt\/household\/scout-tools\/node_modules\/(playwright|\.bin)/);
  expect(finalStage).toContain('ln -sfn "$(getent passwd agent | cut -d: -f6)/work" /work');
  expect(finalStage).toContain('household-scout-tools --record /etc/household/scout-image.json');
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

test("every download is pinned: the base by digest, Node, yt-dlp and each browser archive by sha256, Playwright by its lockfile, Debian by a snapshot", () => {
  expect(DOCKERFILE).toMatch(/^ARG BASE_IMAGE=debian:bookworm-slim@sha256:[0-9a-f]{64}$/m);
  expect(stages[0]![0]).toBe("FROM ${BASE_IMAGE} AS downloads");
  for (const arg of ["NODE_SHA256_ARM64", "NODE_SHA256_X64", "YTDLP_SHA256"]) expect(DOCKERFILE).toMatch(new RegExp(`^ARG ${arg}=[0-9a-f]{64}$`, "m"));
  expect(DOCKERFILE).toMatch(/^ARG NODE_VERSION=22\.\d+\.\d+$/m);
  expect(DOCKERFILE).toMatch(/^ARG YTDLP_VERSION=\d{4}\.\d{2}\.\d{2}$/m);
  expect(downloadStage.match(/sha256sum -c -/g)).toHaveLength(2);
  expect(downloadStage).toContain('household-scout-browsers /browsers.lock "$(dpkg --print-architecture)" /opt/household/playwright');
  // Every apt run in both stages reads only the snapshot (APT_CONFIG from apt-snapshot.sh), set once, globally.
  expect(DOCKERFILE).toMatch(/^ARG DEBIAN_SNAPSHOT=\d{8}T\d{6}Z$/m);
  for (const stage of stages) {
    for (const run of stage.filter((line) => /apt-get|install-deps/.test(line))) {
      expect(run).toContain('household-apt-snapshot "$DEBIAN_SNAPSHOT" /etc/household/scout-apt/apt.conf');
      expect(run).toContain("export APT_CONFIG=/etc/household/scout-apt/apt.conf");
      expect(run.indexOf("export APT_CONFIG=/etc/household/scout-apt/apt.conf")).toBeLessThan(run.indexOf("apt-get"));
    }
  }
  const pkg = JSON.parse(readFileSync(join(FOLDER, "playwright/package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(pkg.dependencies.playwright).toMatch(/^\d+\.\d+\.\d+$/);
  const lock = JSON.parse(readFileSync(join(FOLDER, "playwright/package-lock.json"), "utf8")) as { packages: Record<string, { version?: string; integrity?: string }> };
  expect(lock.packages["node_modules/playwright"]?.version).toBe(pkg.dependencies.playwright);
  for (const [name, entry] of Object.entries(lock.packages)) if (name) expect({ name, integrity: /^sha512-/.test(entry.integrity ?? "") }).toEqual({ name, integrity: true });
  // The browsers' lock is the lockfile's playwright-core's: bumping Playwright without it fails here.
  expect(/^# playwright-core (\S+)$/m.exec(LOCK_TEXT)?.[1]).toBe(lock.packages["node_modules/playwright-core"]?.version);
});

test("browsers.lock pins Chromium, its headless shell and FFmpeg for both arches, each by sha256 at Playwright's URLs; the label says the same", () => {
  const key = browsers.map(([name, revision, arch]) => `${name} ${revision} ${arch}`).sort();
  expect(key).toEqual(["chromium 1260 amd64", "chromium 1260 arm64", "chromium-headless-shell 1260 amd64", "chromium-headless-shell 1260 arm64", "ffmpeg 1013 amd64", "ffmpeg 1013 arm64"]);
  for (const [, , , sha256, url] of browsers) {
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(url).toMatch(/^https:\/\/cdn\.playwright\.dev\/\S+\.zip$/);
  }
  expect(new Set(browsers.map(([, , , sha256]) => sha256)).size).toBe(browsers.length);
  const dirs = [...new Set(browsers.map(([name, revision]) => `${name.replaceAll("-", "_")}-${revision}`))].sort();
  expect(/org\.household\.scout\.browsers="([^"]+)"/.exec(DOCKERFILE)![1]!.split(" ").sort()).toEqual(dirs);
});

/**
 * A PATH of its own: stub tools (`stubs`: name → shell body) and links to the few system commands the scripts use,
 * nothing else of the host's.
 */
function hermetic(stubs: Record<string, string>, system: string[] = []): string {
  const bin = join(tempDir(), "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const name of ["sh", "head", "grep", "mkdir", "dirname", "cat", "tr", "ls", "rm", "mktemp", ...system]) {
    if (existsSync(join(bin, name))) continue;
    const found = Bun.which(name, { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
    if (!found) throw new Error(`no ${name} on this machine`);
    symlinkSync(found, join(bin, name));
  }
  return bin;
}
const sh = (bin: string, script: string, args: string[], env: Record<string, string> = {}) =>
  Bun.spawnSync([join(bin, "sh"), join(FOLDER, script), ...args], { env: { PATH: bin, TMPDIR: tempDir(), ...env }, cwd: tempDir(), stdout: "pipe", stderr: "pipe", timeout: 20_000 });

/** Each tool says its name and a version; python3 is the real one (it writes the record). */
const TOOL_STUBS: Record<string, string> = Object.fromEntries(["npm", "ffmpeg", "yt-dlp", "git", "jq", "pip3", "rg", "unzip", "curl"].map((tool) => [tool, `echo "${tool} 1.0"\necho more`]));
const NODE = (launch = "exit 0") => `case "$1" in --version) echo v22.24.0;; -p) echo 1.66.1;; -e) ${launch};; *) exit 0;; esac`;
const checkStubs = (extra: Record<string, string> = {}) => ({ ...TOOL_STUBS, node: NODE(), id: "echo agent", playwright: 'echo "Version 1.66.1"', ...extra });

test("tools.sh --record writes each tool's version, every Debian package with its version, the snapshot and the browsers", () => {
  const browsersDir = tempDir();
  for (const dir of ["chromium-1260", "chromium_headless_shell-1260", "ffmpeg-1013"]) mkdirSync(join(browsersDir, dir));
  const bin = hermetic({ ...TOOL_STUBS, node: NODE(), playwright: 'echo "Version 1.66.1"', "dpkg-query": "printf 'bash\\t5.2.15-2+b7\\nffmpeg\\t7:5.1.6-0+deb12u1\\n'" }, ["python3"]);
  const out = join(tempDir(), "etc", "scout-image.json");
  const ok = sh(bin, "tools.sh", ["--record", out], { PLAYWRIGHT_BROWSERS_PATH: browsersDir, DEBIAN_SNAPSHOT: "20261228T000000Z" });
  expect({ code: ok.exitCode, stderr: ok.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const recorded = JSON.parse(readFileSync(out, "utf8")) as { image: string; tools: Record<string, string>; packages: Record<string, string>; browsers: string[]; debianSnapshot: string; nodeModules: string };
  expect(recorded.image).toBe("household-scout");
  expect(Object.keys(recorded.tools).sort()).toEqual(["curl", "ffmpeg", "git", "jq", "node", "npm", "pip", "playwright", "python3", "rg", "unzip", "yt-dlp"]);
  expect(recorded.tools.rg).toBe("rg 1.0");
  expect(recorded.packages).toEqual({ bash: "5.2.15-2+b7", ffmpeg: "7:5.1.6-0+deb12u1" });
  expect(recorded.browsers).toEqual(["chromium-1260", "chromium_headless_shell-1260", "ffmpeg-1013"]);
  expect(recorded.debianSnapshot).toBe("20261228T000000Z");
  expect(recorded.nodeModules).toBe("/opt/household/scout-tools/node_modules");
}, 60_000);

test("tools.sh --record fails and writes nothing when a tool is missing, whatever the host has on its PATH", () => {
  const stubs = { ...TOOL_STUBS, node: NODE(), playwright: 'echo "Version 1.66.1"', "dpkg-query": "true" };
  delete (stubs as Record<string, string>).rg;
  const bin = hermetic(stubs, ["python3"]);
  const gone = join(tempDir(), "scout-image.json");
  const failed = sh(bin, "tools.sh", ["--record", gone], { PLAYWRIGHT_BROWSERS_PATH: tempDir() });
  expect(failed.exitCode).toBe(1);
  expect(failed.stderr.toString()).toContain("rg (rg) is missing");
  expect(existsSync(gone)).toBe(false);
  expect(sh(bin, "tools.sh", ["--other"]).exitCode).toBe(2);
}, 60_000);

test("tools.sh --check passes when every tool runs and Chromium opens a page; fails on a missing tool, a broken one, another user, Node or Playwright, or a failed launch", () => {
  const check = (extra: Record<string, string>, drop?: string) => {
    const stubs = checkStubs(extra);
    if (drop) delete (stubs as Record<string, string>)[drop];
    return sh(hermetic(stubs, ["python3", "env"]), "tools.sh", ["--check"], { HOUSEHOLD_SCOUT_TOOLS_DIR: tempDir(), PLAYWRIGHT_BROWSERS_PATH: "/opt/household/playwright" });
  };
  const passed = check({});
  expect({ code: passed.exitCode, stderr: passed.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  expect(passed.stdout.toString()).toContain("every tool is there and runs");
  const cases: [Record<string, string>, string | undefined, string][] = [
    [{}, "rg", "rg (rg) is missing"],
    [{ ffmpeg: "echo broken >&2; exit 127" }, undefined, "ffmpeg does not run"],
    [{ id: "echo root" }, undefined, "runs as root, not the harness image's agent"],
    [{ node: NODE().replace("v22.24.0", "v20.1.0") }, undefined, "node is v20.1.0, not 22"],
    [{ playwright: 'echo "Version 1.0.0"' }, undefined, "playwright is Version 1.0.0, not 1.66.1"],
    [{ node: NODE("exit 1") }, undefined, 'require("playwright") does not load'],
  ];
  for (const [extra, drop, words] of cases) {
    const result = check(extra, drop);
    expect({ words, code: result.exitCode, said: result.stderr.toString().includes(words) }).toEqual({ words, code: 1, said: true });
  }
  // Playwright loads but the browser does not start: the second node -e (the launch) fails.
  const counter = join(tempDir(), "launched");
  const launch = check({ node: NODE(`[ -f "${counter}" ] && exit 1; : > "${counter}"`) });
  expect(launch.exitCode).toBe(1);
  expect(launch.stderr.toString()).toContain("headless Chromium did not open a page");
  // The browsers are found with PLAYWRIGHT_BROWSERS_PATH set, but not without it (in an empty home, as a harness that
  // passes its commands a fixed list of variables has it): the third node -e fails, and only when the variable is unset.
  const bare = check({ node: NODE(`[ -z "$PLAYWRIGHT_BROWSERS_PATH" ] && exit 1; exit 0`) });
  expect({ code: bare.exitCode, said: bare.stderr.toString().includes("Playwright does not find the image's browsers without PLAYWRIGHT_BROWSERS_PATH") }).toEqual({ code: 1, said: true });
}, 60_000);

/** A zip holding `files`, made by python3's zipfile. */
function zip(path: string, files: Record<string, string>) {
  const made = Bun.spawnSync(["python3", "-I", "-c", "import json, sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], 'w') as z:\n  [z.writestr(name, text) for name, text in json.loads(sys.argv[2]).items()]", path, JSON.stringify(files)]);
  expect(made.exitCode).toBe(0);
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}
/** A stub curl serving files of `served` by the URL's last part: `curl -fsSL --retry 3 -o <file> <url>`. */
const CURL = (served: string) => `out=""; url=""; while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift;; -*) ;; *) url=$1;; esac; shift; done; [ -f "${served}/\${url##*/}" ] || exit 22; cat "${served}/\${url##*/}" > "$out"`;

test("browsers.sh unpacks each archive only after it matches its pinned sha256, where Playwright looks; a mismatch fails it and unpacks nothing", () => {
  const served = tempDir();
  const shell = zip(join(served, "shell.zip"), { "chrome-headless-shell-linux64/chrome-headless-shell": "shell" });
  const ffmpeg = zip(join(served, "ffmpeg.zip"), { "ffmpeg-linux": "ffmpeg" });
  const lock = (lines: string[]) => { const file = join(tempDir(), "browsers.lock"); writeFileSync(file, `# playwright-core 1.66.1\n${lines.join("\n")}\n`); return file; };
  const bin = hermetic({ curl: CURL(served) }, ["sha256sum", "unzip"]);
  const into = join(tempDir(), "playwright");
  const good = lock([
    `chromium-headless-shell 1260 amd64 ${shell} https://cdn.playwright.dev/x/shell.zip`,
    `ffmpeg 1013 amd64 ${ffmpeg} https://cdn.playwright.dev/x/ffmpeg.zip`,
    `ffmpeg 1013 arm64 ${"0".repeat(64)} https://cdn.playwright.dev/x/none.zip`,
  ]);
  const ok = sh(bin, "browsers.sh", [good, "amd64", into]);
  expect({ code: ok.exitCode, stderr: ok.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  expect(readdirSync(into).sort()).toEqual(["chromium_headless_shell-1260", "ffmpeg-1013"]);
  expect(readFileSync(join(into, "chromium_headless_shell-1260", "chrome-headless-shell-linux64", "chrome-headless-shell"), "utf8")).toBe("shell");
  expect(existsSync(join(into, "ffmpeg-1013", "INSTALLATION_COMPLETE"))).toBe(true);

  // An archive changed at the same URL: refused before anything of it is unpacked.
  const changed = join(tempDir(), "playwright");
  zip(join(served, "ffmpeg.zip"), { "ffmpeg-linux": "something else" });
  const refused = sh(bin, "browsers.sh", [good, "amd64", changed]);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain("ffmpeg 1013 for amd64 does not match its pinned sha256");
  expect(existsSync(join(changed, "ffmpeg-1013"))).toBe(false);
  // A download that fails, a lock with nothing for the arch, a malformed line, an unknown arch.
  expect(sh(bin, "browsers.sh", [lock([`ffmpeg 1013 amd64 ${ffmpeg} https://cdn.playwright.dev/x/gone.zip`]), "amd64", tempDir()]).stderr.toString()).toContain("could not be downloaded");
  expect(sh(bin, "browsers.sh", [lock([`ffmpeg 1013 amd64 ${ffmpeg} https://cdn.playwright.dev/x/ffmpeg.zip`]), "arm64", tempDir()]).stderr.toString()).toContain("the lock has no browser for arm64");
  expect(sh(bin, "browsers.sh", [lock([`ffmpeg 1013 amd64 abc https://cdn.playwright.dev/x/ffmpeg.zip`]), "amd64", tempDir()]).exitCode).toBe(1);
  expect(sh(bin, "browsers.sh", [good, "riscv64", tempDir()]).exitCode).toBe(2);
}, 60_000);

test("apt-snapshot.sh writes an apt configuration that reads only Debian's snapshot of that moment, signed by Debian's keys", () => {
  const dir = tempDir();
  const osRelease = join(dir, "os-release");
  writeFileSync(osRelease, 'ID=debian\nVERSION_CODENAME=trixie\n');
  const bin = hermetic({});
  const config = join(dir, "scout-apt", "apt.conf");
  const ok = sh(bin, "apt-snapshot.sh", ["20261228T000000Z", config], { HOUSEHOLD_OS_RELEASE: osRelease });
  expect({ code: ok.exitCode, stderr: ok.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  const sources = readFileSync(join(dir, "scout-apt", "sources.list"), "utf8").trim().split("\n");
  expect(sources).toHaveLength(3);
  for (const line of sources) expect(line).toMatch(/^deb \[signed-by=\/usr\/share\/keyrings\/debian-archive-keyring\.gpg\] https?:\/\/snapshot\.debian\.org\/archive\/debian(-security)?\/20261228T000000Z trixie(-updates|-security)? main$/);
  const conf = readFileSync(config, "utf8");
  expect(conf).toContain(`Dir::Etc::SourceList "${join(dir, "scout-apt", "sources.list")}";`);
  expect(conf).toContain(`Dir::Etc::SourceParts "${join(dir, "scout-apt", "sources.list.d")}";`);
  expect(readdirSync(join(dir, "scout-apt", "sources.list.d"))).toEqual([]);
  expect(sh(bin, "apt-snapshot.sh", ["yesterday", config], { HOUSEHOLD_OS_RELEASE: osRelease }).exitCode).toBe(2);
}, 60_000);

test("the smoke test's description of the harness's files fails when a path is missing or a file cannot be hashed", () => {
  const files = tempDir();
  writeFileSync(join(files, "agent"), "binary");
  symlinkSync("agent", join(files, "link"));
  // GNU stat and sha256sum as in the images, as stubs: the host's may be BSD's.
  const bin = hermetic({ stat: 'echo 755', sha256sum: 'cat >/dev/null; echo "abc  -"' }, ["find", "sort", "readlink"]);
  const run = (args: string[], stubs?: Record<string, string>) => Bun.spawnSync([join(bin, "sh"), "-c", HARNESS_FILES_SCRIPT, "sh", ...args], { env: { PATH: stubs ? hermetic(stubs, ["find", "sort", "readlink"]) : bin }, stdout: "pipe", stderr: "pipe" });
  const ok = run([files]);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString().trim().split("\n")).toEqual([`755 abc  - ${files}/agent`, `755 -> agent ${files}/link`]);
  expect(run([files, join(files, "missing")]).exitCode).not.toBe(0);
  expect(run([files], { stat: "echo 755", sha256sum: "exit 1" }).exitCode).not.toBe(0);
  expect(run([files], { stat: "exit 1", sha256sum: 'echo "abc  -"' }).exitCode).not.toBe(0);
}, 60_000);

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
    if (entrypoint === "sh") return ok(ref === SCOUT && change.harness ? change.harness : "755 abc  - /usr/local/bin/x\n");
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
  // The harness's files are described by the script that fails on a missing path or a failed hash.
  expect(fake.asked.find((args) => args.includes("sh"))).toEqual(runArgs(SCOUT, "sh", ["-c", HARNESS_FILES_SCRIPT, "sh", "/usr/local/bin/x"]));
  // Every run has no network, the harness's own included.
  for (const args of fake.asked.filter((each) => each[0] === "run")) expect(args.slice(2, 4)).toEqual(["--network", "none"]);
});

test("the smoke test refuses a scout image whose harness, config, parent, layers or tools are not right, or that is not named by digest", async () => {
  await expect(run(docker({ harness: "755 def  - /usr/local/bin/x\n" }))).rejects.toThrow("its harness is not its parent's");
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

/** The scout image's Playwright defaults (shim/household-playwright.cjs), loaded as Node loads them in the image. */
const SHIM = join(FOLDER, "shim");
type Shim = { load(name: string, env: Record<string, string | undefined>): unknown; patch(core: object, env: Record<string, string | undefined>): unknown; proxyOf(env: Record<string, string | undefined>): unknown; BROWSERS: string };
const shim = () => require(join(SHIM, "household-playwright.cjs")) as Shim;

/**
 * Stand-in packages where the image installs the real ones (`<tools>/node_modules`): playwright-core whose browser types
 * are instances of a class whose launchers record their options (and the browsers' folder as the package loaded), and
 * playwright with a test runner, both with `exports` as the real ones have them (a types-only one and a pattern too).
 */
function fakePackages() {
  const tools = tempDir();
  const write = (path: string, text: string) => { mkdirSync(join(tools, "node_modules", path, ".."), { recursive: true }); writeFileSync(join(tools, "node_modules", path), text); };
  write("playwright-core/package.json", JSON.stringify({ name: "playwright-core", version: "1.66.1", main: "index.js", exports: { ".": { types: "./index.d.ts", require: "./index.js", default: "./index.js" }, "./package.json": "./package.json", "./lib/*": "./lib/*.js", "./types/protocol": { types: "./types/protocol.d.ts" } } }));
  write("playwright-core/index.js", `const seen = process.env.PLAYWRIGHT_BROWSERS_PATH;
globalThis.launched ??= [];
// FAKE_LAUNCH: how Chromium's launches fail. "reject" (the real launchers' promise) or "throw": one with the sandbox on
// fails with FAKE_ERROR, by default as Playwright says a guest without a usable sandbox fails (its first line quoting
// what it was given, a marker); "all": that, and one without the sandbox fails too (its browser missing).
const MARKER = "synthetic_session_7731";
const SANDBOX_FAILED = "browserType.launch: Target page, context or browser has been closed (" + MARKER + ")\\nBrowser logs:\\n\\nChromium sandboxing failed!\\n================================\\nTo avoid the sandboxing issue, do either of the following:\\n================================\\nCall log:\\n  - <launching> /browsers/chromium --proxy-server=http://host.microsandbox.internal:3128 --user-data-dir=/tmp/profile\\n  - [pid=12][err] [12:12:0101/000000.000000:FATAL:zygote_host_impl_linux.cc(128)] No usable sandbox! Update your kernel";
const outcome = (name, options, value) => {
  const mode = process.env.FAKE_LAUNCH, sandboxed = !!(options && options.chromiumSandbox);
  if (name !== "chromium" || !mode || (!sandboxed && mode !== "all")) return value;
  const error = new Error(!sandboxed ? "browserType.launch: Executable doesn't exist" : process.env.FAKE_ERROR || SANDBOX_FAILED);
  if (mode === "throw") throw error;
  return Promise.reject(error);
};
class BrowserType { constructor(name) { this._name = name; }
  name() { return this._name; }
  launch(options) { globalThis.launched.push([this._name + ".launch", options]); return outcome(this._name, options, "browser"); }
  launchServer(options) { globalThis.launched.push([this._name + ".launchServer", options]); return outcome(this._name, options, "server"); }
  launchPersistentContext(dir, options) { globalThis.launched.push([this._name + ".launchPersistentContext", dir, options]); return outcome(this._name, options, "context"); }
  executablePath() { return "/browsers/" + this._name; } }
module.exports = { seen, chromium: new BrowserType("chromium"), firefox: new BrowserType("firefox"), devices: { "Pixel 7": {} } };
`);
  write("playwright-core/lib/util.js", "module.exports = { util: true };\n");
  write("playwright/package.json", JSON.stringify({ name: "playwright", version: "1.66.1", main: "index.js", exports: { ".": { types: "./index.d.ts", import: "./index.mjs", require: "./index.js", default: "./index.js" }, "./package.json": "./package.json", "./test": { types: "./test.d.ts", import: "./test.mjs", require: "./test.js", default: "./test.js" }, "./types/test": { types: "./types/test.d.ts" } } }));
  write("playwright/index.js", 'module.exports = require("playwright-core");\n');
  write("playwright/test.js", 'const core = require("playwright-core"); module.exports = { test: "the test runner", chromium: core.chromium };\n');
  write("playwright/cli.js", 'const { chromium } = require("playwright-core"); console.log(JSON.stringify({ browsers: process.env.PLAYWRIGHT_BROWSERS_PATH, args: process.argv.slice(2), launched: chromium.launch({ headless: true }) && globalThis.launched }));\n');
  return tools;
}

/** The shim folder as the image has it once the forwarders are made (`forwarders.cjs`), over `tools`'s packages. */
function builtShim(tools: string): string {
  const shimDir = join(tempDir(), "shim");
  mkdirSync(shimDir);
  for (const file of ["household-playwright.cjs", "household-playwright-cli.cjs", "forwarders.cjs", "playwright-cli.sh"]) writeFileSync(join(shimDir, file), readFileSync(join(SHIM, file)));
  const made = Bun.spawnSync([process.execPath, join(shimDir, "forwarders.cjs"), shimDir, tools, "playwright", "playwright-core"], { stdout: "pipe", stderr: "pipe" });
  expect({ code: made.exitCode, stderr: made.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  return shimDir;
}

/** Runs `code` in a fresh process where `playwright` and `playwright-core` are the shim's (as Node's global folder has them). */
function inScoutVm(shimDir: string, tools: string, code: string, env: Record<string, string> = {}, stderr = "") {
  const project = tempDir();
  mkdirSync(join(project, "node_modules"));
  for (const name of ["playwright", "playwright-core"]) symlinkSync(join(shimDir, name), join(project, "node_modules", name));
  writeFileSync(join(project, "run.cjs"), code);
  const ran = Bun.spawnSync([process.execPath, join(project, "run.cjs")], { cwd: project, env: { PATH: process.env.PATH ?? "", HOUSEHOLD_SCOUT_TOOLS_DIR: tools, ...env }, stdout: "pipe", stderr: "pipe" });
  expect({ code: ran.exitCode, stderr: ran.stderr.toString() }).toEqual({ code: 0, stderr });
  return JSON.parse(ran.stdout.toString()) as Record<string, unknown>;
}

const PROXY_ENV = { HTTPS_PROXY: "http://household:t%40ken@host.microsandbox.internal:3128", HTTP_PROXY: "http://household:t%40ken@host.microsandbox.internal:3128", NO_PROXY: "host.microsandbox.internal" };
const PROXY = { server: "http://host.microsandbox.internal:3128", username: "household", password: "t@ken", bypass: "host.microsandbox.internal" };

test("the browser proxy policy: every launch goes through Household's proxy for both schemes, with its credentials, unless it names its own; Chromium keeps its sandbox unless a launch turns it off", () => {
  const { proxyOf } = shim();
  expect(proxyOf(PROXY_ENV)).toEqual(PROXY);
  // Only an HTTP proxy variable set: the same (Chromium's one proxy serves http:// and https:// alike).
  expect(proxyOf({ http_proxy: "http://household:t@host.microsandbox.internal:3128" })).toEqual({ server: "http://host.microsandbox.internal:3128", username: "household", password: "t" });
  expect(proxyOf({})).toBeUndefined();
  expect(proxyOf({ HTTPS_PROXY: "not a url" })).toBeUndefined();
  const tools = fakePackages(), shimDir = builtShim(tools);
  const seen = inScoutVm(shimDir, tools, `const { chromium, firefox, devices } = require("playwright");
chromium.launch({ headless: true }); chromium.launchServer(); chromium.launchPersistentContext("/work/profile", { viewport: null });
chromium.launch({ proxy: { server: "http://other:1" }, chromiumSandbox: false }); firefox.launch();
console.log(JSON.stringify({ launched: globalThis.launched, path: chromium.executablePath(), devices: Object.keys(devices) }));`, PROXY_ENV);
  expect(seen.launched).toEqual([
    ["chromium.launch", { headless: true, proxy: PROXY, chromiumSandbox: true }],
    ["chromium.launchServer", { proxy: PROXY, chromiumSandbox: true }],
    ["chromium.launchPersistentContext", "/work/profile", { viewport: null, proxy: PROXY, chromiumSandbox: true }],
    // A launch's own choice wins: its proxy, its sandbox.
    ["chromium.launch", { proxy: { server: "http://other:1" }, chromiumSandbox: false }],
    // Only Chromium has that sandbox.
    ["firefox.launch", { proxy: PROXY }],
  ]);
  // Everything else is the real package's.
  expect(seen.path).toBe("/browsers/chromium");
  expect(seen.devices).toEqual(["Pixel 7"]);
  // With no proxy in the environment: none is made up.
  expect(inScoutVm(shimDir, tools, 'const { chromium } = require("playwright"); chromium.launch(); console.log(JSON.stringify(globalThis.launched));') as unknown).toEqual([["chromium.launch", { chromiumSandbox: true }]]);
});

const RETRYING = "household-playwright: Chromium did not start with its sandbox on; starting it again with the sandbox off. The scout's VM stays the boundary.\n";
const STARTED = "household-playwright: Chromium started with its sandbox off; this process's later launches go without it too.\n";

test("Chromium's sandbox: a launch that fails as the sandbox failing is said on stderr in fixed words (never the error's) and made once more without it; once that starts, later launches go without it; a launch's own choice is never retried", () => {
  const tools = fakePackages(), shimDir = builtShim(tools);
  const script = `const { chromium, firefox } = require("playwright");
(async () => {
  const first = await chromium.launch({ headless: true });
  const persistent = await chromium.launchPersistentContext("/work/profile", {});
  const own = await Promise.resolve().then(() => chromium.launch({ chromiumSandbox: true })).catch((error) => "refused: " + error.message.split("\\n")[3]);
  const other = await firefox.launch();
  console.log(JSON.stringify({ first, persistent, own, other, launched: globalThis.launched }));
})();`;
  const expected = {
    first: "browser", persistent: "context", own: "refused: Chromium sandboxing failed!", other: "browser",
    launched: [
      ["chromium.launch", { headless: true, chromiumSandbox: true }],
      ["chromium.launch", { headless: true, chromiumSandbox: false }],
      // Later launches go straight without it, and say nothing more.
      ["chromium.launchPersistentContext", "/work/profile", { chromiumSandbox: false }],
      // A launch that asked for the sandbox gets it, and its failure is its own.
      ["chromium.launch", { chromiumSandbox: true }],
      ["firefox.launch", {}],
    ],
  };
  // The real launchers' promise rejects; a launcher that throws is taken the same way. The error's first line (what the
  // launch was given, a marker here) is never on stderr: the words are fixed.
  expect(inScoutVm(shimDir, tools, script, { FAKE_LAUNCH: "reject" }, RETRYING + STARTED)).toEqual(expected);
  expect(inScoutVm(shimDir, tools, script, { FAKE_LAUNCH: "throw" }, RETRYING + STARTED)).toEqual(expected);
  // A launch that fails without the sandbox too: the caller gets the retry's error, and later launches keep the sandbox.
  const missing = inScoutVm(shimDir, tools, `const { chromium } = require("playwright");
(async () => {
  const error = await chromium.launch().then(() => "started", (error) => error.message);
  const again = await chromium.launch().then(() => "started", (error) => error.message);
  console.log(JSON.stringify({ error, again, launched: globalThis.launched }));
})();`, { FAKE_LAUNCH: "all" }, RETRYING + RETRYING);
  expect(missing).toEqual({ error: "browserType.launch: Executable doesn't exist", again: "browserType.launch: Executable doesn't exist", launched: [["chromium.launch", { chromiumSandbox: true }], ["chromium.launch", { chromiumSandbox: false }], ["chromium.launch", { chromiumSandbox: true }], ["chromium.launch", { chromiumSandbox: false }]] });
  // Any other failure is passed on as it is: never retried, nothing said, the sandbox kept for the next launch. Not a
  // word elsewhere in the error: the command line in both forms (the proxy's host among its flags), an option's value
  // quoted on the first line, the browser's other stderr, a listener's error, a timeout.
  const untried = (error: string, stderr = "") => inScoutVm(shimDir, tools, `const { chromium } = require("playwright");
(async () => {
  const error = await chromium.launch({ timeout: 30000 }).then(() => "started", (error) => error.message);
  console.log(JSON.stringify({ error, launched: globalThis.launched }));
})();`, { FAKE_LAUNCH: "reject", FAKE_ERROR: error }, stderr);
  for (const error of [
    "browserType.launch: Browser closed.\nCall log:\n  - <launching> /browsers/chromium --proxy-server=http://host.microsandbox.internal:3128 --disable-setuid-sandbox --no-zygote\n  - <launched> pid=12\n  - [pid=12][err] [12:12:0101/000000.000000:ERROR:bus.cc(407)] Failed to connect to the bus\n  - [pid=12] <process did exit: exitCode=1, signal=null>",
    "browserType.launch: Browser closed.\nBrowser logs:\n<launching> /browsers/chromium --proxy-server=http://host.microsandbox.internal:3128\n[pid=12][out] No usable sandbox!",
    "Error reading storage state from Chromium sandboxing failed! [pid=1][err] No usable sandbox! (" + "synthetic_session_7731)",
    "browserType.launch: getaddrinfo ENOTFOUND sandbox.invalid",
    "browserType.launch: Timeout 30000ms exceeded.\nCall log:\n  - <launching> /browsers/chromium --no-zygote",
  ]) expect(untried(error)).toEqual({ error, launched: [["chromium.launch", { timeout: 30000, chromiumSandbox: true }]] });
  // A server is never retried, even on the sandbox failing: its browser starts before it listens, so a failure can
  // come after one was started, with no handle to close it.
  expect(inScoutVm(shimDir, tools, `const { chromium } = require("playwright");
chromium.launchServer({ port: 9222 }).then(() => console.log("{}"), (error) => console.log(JSON.stringify({ rewrite: error.message.includes("Chromium sandboxing failed!"), launched: globalThis.launched })));`, { FAKE_LAUNCH: "reject" })).toEqual({ rewrite: true, launched: [["chromium.launchServer", { port: 9222, chromiumSandbox: true }]] });
  // Chromium's own diagnostic on a line of its stderr, without Playwright's rewrite: retried.
  expect(untried("browserType.launch: Browser closed.\nCall log:\n  - <launching> /browsers/chromium\n  - [pid=12][err] [12:12:0101/000000.000000:FATAL:zygote_host_impl_linux.cc(128)] Check failed: .", RETRYING + STARTED).launched).toEqual([["chromium.launch", { timeout: 30000, chromiumSandbox: true }], ["chromium.launch", { timeout: 30000, chromiumSandbox: false }]]);
});

test("every way into Playwright gets the defaults: its subpaths (playwright/test, package.json, lib/*) through the shim, the test runner's browsers patched too", () => {
  const tools = fakePackages(), shimDir = builtShim(tools);
  const seen = inScoutVm(shimDir, tools, `const runner = require("playwright/test");
runner.chromium.launch({});
console.log(JSON.stringify({ test: runner.test, version: require("playwright/package.json").version, coreVersion: require("playwright-core/package.json").version, util: require("playwright-core/lib/util").util, launched: globalThis.launched }));`, PROXY_ENV);
  expect(seen).toEqual({ test: "the test runner", version: "1.66.1", coreVersion: "1.66.1", util: true, launched: [["chromium.launch", { proxy: PROXY, chromiumSandbox: true }]] });
  // The global packages keep the real names and versions; a types-only export is left to the real package.
  const made = JSON.parse(readFileSync(join(shimDir, "playwright", "package.json"), "utf8")) as { name: string; version: string; exports: Record<string, unknown> };
  expect({ name: made.name, version: made.version }).toEqual({ name: "playwright", version: "1.66.1" });
  expect(made.exports["./types/test"]).toEqual({ types: "./real/types/test.d.ts" });
});

test("the Codex browsers path: Playwright finds the image's browsers with no PLAYWRIGHT_BROWSERS_PATH, set before the package loads; one already set is kept", () => {
  const { BROWSERS } = shim();
  expect(BROWSERS).toBe(AGENT_TOOL_ENV.PLAYWRIGHT_BROWSERS_PATH!);
  const tools = fakePackages(), shimDir = builtShim(tools);
  expect(inScoutVm(shimDir, tools, 'console.log(JSON.stringify({ seen: require("playwright").seen }));')).toEqual({ seen: BROWSERS });
  expect(inScoutVm(shimDir, tools, 'console.log(JSON.stringify({ seen: require("playwright-core").seen }));', { PLAYWRIGHT_BROWSERS_PATH: "/elsewhere" })).toEqual({ seen: "/elsewhere" });
});

test("the playwright command: the browsers with no PLAYWRIGHT_BROWSERS_PATH, and the proxy defaults on what it launches", () => {
  const tools = fakePackages(), shimDir = builtShim(tools);
  // The wrapper runs `node --require <shim>/household-playwright-cli.cjs <tools>/node_modules/playwright/cli.js`.
  mkdirSync(join(tools, "shim"));
  for (const file of ["household-playwright.cjs", "household-playwright-cli.cjs"]) writeFileSync(join(tools, "shim", file), readFileSync(join(shimDir, file)));
  const bin = join(tempDir(), "bin");
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, "node"));
  for (const name of ["sh"]) symlinkSync(Bun.which(name, { PATH: "/usr/bin:/bin" })!, join(bin, name));
  const run = (env: Record<string, string>) => {
    const ran = Bun.spawnSync([join(bin, "sh"), join(SHIM, "playwright-cli.sh"), "screenshot", "http://docs.example/", "/tmp/out.png"], { env: { PATH: bin, HOUSEHOLD_SCOUT_TOOLS_DIR: tools, ...env }, stdout: "pipe", stderr: "pipe" });
    expect({ code: ran.exitCode, stderr: ran.stderr.toString() }).toEqual({ code: 0, stderr: "" });
    return JSON.parse(ran.stdout.toString()) as { browsers: string; args: string[]; launched: unknown[] };
  };
  expect(run(PROXY_ENV)).toEqual({ browsers: "/opt/household/playwright", args: ["screenshot", "http://docs.example/", "/tmp/out.png"], launched: [["chromium.launch", { headless: true, proxy: PROXY, chromiumSandbox: true }]] });
  expect(run({ PLAYWRIGHT_BROWSERS_PATH: "/elsewhere" }).browsers).toBe("/elsewhere");
});
