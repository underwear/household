import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../helpers";

const SCRIPT = join(import.meta.dir, "..", "..", "landing", "install.sh");
const TAG = "v0.27.0";
const ARCHIVE = `household-${TAG}-darwin-arm64.tar.gz`;

/** The real programs install.sh runs, linked into a folder of their own: the PATH it gets holds nothing else. */
const TOOLS = ["curl", "tar", "gzip", "sha256sum", "shasum", "readlink", "ln", "rm", "mv", "mkdir", "grep", "cut", "sed", "head"];

const executable = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
};

type Setup = {
  /** An earlier release install.sh left there, as `current`. */
  previous?: string;
  /** ~/.household/bin on PATH. */
  onPath?: boolean;
  /** Another house in a folder before ~/.household/bin on PATH: a copy of its own, or a link to ours. */
  otherHouse?: boolean | "link";
  /** python3 and openssl on PATH. */
  tools?: boolean;
  /** The release's `house onboard` opens the browser's setup, with `--cli` for the terminal's (false: an older release). */
  browserSetup?: boolean;
};

/**
 * install.sh run on a machine of its own: a HOME in a temp dir, a release served from files (file:// downloads, no
 * network), uname saying an Apple silicon Mac, and a PATH of only what the case puts on it.
 */
async function install({ previous, onPath = true, otherHouse = false, tools = true, browserSetup = true }: Setup = {}) {
  const root = tempDir();
  const home = join(root, "home");
  const homeDir = join(home, ".household");
  mkdirSync(home);

  const build = join(root, "build", `household-${TAG}-darwin-arm64`, "bin");
  mkdirSync(build, { recursive: true });
  const usage = browserSetup ? "  house onboard [--cli]          set up a workspace" : "  house onboard                  set up a workspace step by step";
  executable(join(build, "house"), `if [ "$1 $2" = "onboard --help" ]; then echo "usage:"; echo "${usage}"; else echo "household ${TAG}"; fi`);
  const downloads = join(root, "downloads", TAG);
  mkdirSync(downloads, { recursive: true });
  const tar = Bun.spawnSync(["tar", "-czf", join(downloads, ARCHIVE), "-C", join(root, "build"), `household-${TAG}-darwin-arm64`]);
  expect(tar.exitCode).toBe(0);
  const sum = new Bun.CryptoHasher("sha256").update(await Bun.file(join(downloads, ARCHIVE)).arrayBuffer()).digest("hex");
  writeFileSync(join(downloads, "SHA256SUMS"), `${sum}  ${ARCHIVE}\n`);

  if (previous) {
    const bin = join(homeDir, "releases", previous, "bin");
    mkdirSync(bin, { recursive: true });
    executable(join(bin, "house"), `echo "household ${previous}"`);
    mkdirSync(join(homeDir, "bin"));
    symlinkSync(`releases/${previous}`, join(homeDir, "current"));
    symlinkSync("../current/bin/house", join(homeDir, "bin", "house"));
  }

  const toolDir = join(root, "tools");
  mkdirSync(toolDir);
  for (const tool of TOOLS) {
    const found = Bun.which(tool);
    if (found) symlinkSync(found, join(toolDir, tool));
  }
  executable(join(toolDir, "uname"), `case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; *) echo Darwin ;; esac`);
  // Its download folder inside the test's own (macOS's mktemp -d alone takes the user's temp folder, not TMPDIR).
  executable(join(toolDir, "mktemp"), `exec ${Bun.which("mktemp")} -d "$TMPDIR/install.XXXXXX"`);
  if (tools) for (const tool of ["python3", "openssl"]) executable(join(toolDir, tool), "exit 0");
  const otherDir = join(root, "usr-local-bin");
  if (otherHouse) {
    mkdirSync(otherDir);
    if (otherHouse === "link") symlinkSync(join(homeDir, "bin", "house"), join(otherDir, "house"));
    else executable(join(otherDir, "house"), "echo 'usage: …' >&2; exit 1");
  }

  const path = [...(otherHouse ? [otherDir] : []), ...(onPath ? [join(homeDir, "bin")] : []), toolDir].join(":");
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const proc = Bun.spawn(["/bin/sh", SCRIPT], {
    env: { PATH: path, HOME: home, SHELL: "/bin/zsh", TMPDIR: tmp, HOUSEHOLD_VERSION: TAG, HOUSEHOLD_DOWNLOADS: `file://${join(root, "downloads")}` },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err, homeDir, otherDir };
}

/** The lines after the download: what the script says once the release is in place. */
const ending = (out: string) => out.split("\n").slice(1).join("\n");

test("a first install: a success line and the two ways to set up a workspace, no notes, nothing on stderr", async () => {
  const run = await install();
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(run.out.split("\n")[0]).toBe(`Household ${TAG} for darwin-arm64`);
  expect(ending(run.out)).toBe(`✓ Household ${TAG} is installed in ${run.homeDir}

Next, set up your first workspace (an account, a messenger, your first bot), one of two ways:

  In the browser (it starts Household and opens its setup):
    house onboard

  In the terminal, step by step:
    house onboard --cli
`);
  expect(readlinkSync(join(run.homeDir, "current"))).toBe(`releases/${TAG}`);
});

test("an upgrade: says what it was, notes the restart a running Household needs, and points at the dashboard", async () => {
  const run = await install({ previous: "v0.26.1" });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(ending(run.out)).toBe(`✓ Household ${TAG} is installed in ${run.homeDir} (it was v0.26.1)

Note: If Household is running, it keeps the release it started from. Restart it to use ${TAG}:
  Ctrl-C and \`house start\` again, or restart its service.

Next: \`house dashboard\` opens the dashboard (with Household running).
`);
  // Kept to go back to.
  expect(existsSync(join(run.homeDir, "releases", "v0.26.1"))).toBe(true);
});

test("the same release again is no upgrade from itself: no 'it was'", async () => {
  const run = await install({ previous: TAG });
  expect(run.code).toBe(0);
  expect(ending(run.out).split("\n")[0]).toBe(`✓ Household ${TAG} is installed in ${run.homeDir}`);
});

test("another house first on PATH: named, with how to fix it, and the next steps use the full path", async () => {
  const run = await install({ otherHouse: true });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  const full = join(run.homeDir, "bin", "house");
  expect(ending(run.out)).toBe(`✓ Household ${TAG} is installed in ${run.homeDir}

Note: \`house\` runs another copy here: ${join(run.otherDir, "house")} (an older Household, or another program).
  Remove it, or put ${run.homeDir}/bin first in your PATH. Until then, use the full path, as below.

Next, set up your first workspace (an account, a messenger, your first bot), one of two ways:

  In the browser (it starts Household and opens its setup):
    ${full} onboard

  In the terminal, step by step:
    ${full} onboard --cli
`);
});

test("a link to this house in another folder is this house: no note, plain `house`", async () => {
  const run = await install({ otherHouse: "link", onPath: false });
  expect(run.code).toBe(0);
  expect(ending(run.out)).not.toContain("Note:");
  expect(ending(run.out)).toContain("\n    house onboard\n");
});

test("another house, and ~/.household/bin not on PATH: both notes; the restart note on an upgrade uses the full path too", async () => {
  const run = await install({ otherHouse: true, onPath: false, previous: "v0.26.1" });
  expect(run.code).toBe(0);
  const text = ending(run.out);
  expect(text).toContain(`Note: ${run.homeDir}/bin is not on your PATH yet.`);
  expect(text).toContain(`Note: \`house\` runs another copy here: ${join(run.otherDir, "house")}`);
  expect(text).toContain(`Ctrl-C and \`${run.homeDir}/bin/house start\` again`);
  expect(text).toContain(`Next: \`${run.homeDir}/bin/house dashboard\` opens the dashboard`);
});

test("~/.household/bin not on PATH: how to add it, and the next steps use the full path", async () => {
  const run = await install({ onPath: false });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  const text = ending(run.out);
  expect(text).toContain(`
Note: ${run.homeDir}/bin is not on your PATH yet. To add it, for new terminals and this one:
  echo 'export PATH="${run.homeDir}/bin:$PATH"' >> ${join(run.homeDir, "..", ".zshrc")} && export PATH="${run.homeDir}/bin:$PATH"
`);
  expect(text).toContain(`\n    ${run.homeDir}/bin/house onboard\n`);
  expect(text).toContain(`\n    ${run.homeDir}/bin/house onboard --cli\n`);
  expect(text).not.toContain("another copy");
  expect(text).not.toContain("Restart it");
});

test("python3 and openssl missing: a note for each, still exit 0 and nothing on stderr", async () => {
  const run = await install({ tools: false });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(ending(run.out)).toContain(`is installed in ${run.homeDir}

Note: Household also needs python3: install it (macOS: brew install python3; Linux: your package manager).
Note: Household also needs openssl: install it (macOS: brew install openssl; Linux: your package manager).

Next, set up your first workspace`);
});

test("an older release, whose house onboard asks in the terminal: the browser's way is the dashboard, after house start", async () => {
  const run = await install({ browserSetup: false });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(ending(run.out)).toContain(`
  In the browser: start Household and leave it running,
    house start
  then, in a second terminal, open the dashboard and its guided setup:
    house dashboard

  In the terminal, step by step (when it is done, it offers to start Household):
    house onboard
`);
  expect(ending(run.out)).not.toContain("--cli");
});
