import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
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
  /**
   * Another house before ~/.household/bin on PATH: a copy of its own, a link to ours, or a copy found by a relative PATH
   * entry (`old`, which dash's `command -v` gives back as `old/house`).
   */
  otherHouse?: boolean | "link" | "relative";
  /** python3 and openssl on PATH. */
  tools?: boolean;
  /** The release's `house onboard` opens the browser's setup, with `--cli` for the terminal's (false: an older release). */
  browserSetup?: boolean;
  /** The config has a workspace (as the release's `house ls` says); "fails": its `house ls` can't read the config. */
  workspaces?: boolean | "fails";
  /** The home folder's and Household's folder's names (spaces, quotes). */
  homeName?: string;
  householdName?: string;
  /** No HOME at all (Household's folder from HOUSEHOLD_HOME). */
  noHome?: boolean;
  /** The shell, and whether the script comes on its stdin (`curl … | sh`). */
  shell?: string;
  piped?: boolean;
};

/**
 * install.sh run on a machine of its own: a HOME in a temp dir, a release served from files (file:// downloads, no
 * network), uname saying an Apple silicon Mac, and a PATH of only what the case puts on it.
 */
async function install({ previous, onPath = true, otherHouse = false, tools = true, browserSetup = true, workspaces = false, homeName = "home", householdName = ".household", noHome = false, shell = "/bin/sh", piped = false }: Setup = {}) {
  const root = tempDir();
  const home = join(root, homeName);
  const homeDir = join(home, householdName);
  mkdirSync(home);

  const build = join(root, "build", `household-${TAG}-darwin-arm64`, "bin");
  mkdirSync(build, { recursive: true });
  const usage = browserSetup ? "  house onboard [--cli]          set up a workspace" : "  house onboard                  set up a workspace step by step";
  const listed = workspaces ? "home  allow: -  bots: assistant (claude-code-tmux)  owners: telegram 1" : "no workspaces";
  executable(join(build, "house"), [
    `case "$1 \${2:-}" in`,
    `  "onboard --help") echo "usage:"; echo "${usage}" ;;`,
    workspaces === "fails" ? `  "ls ") echo "house: household.yaml can't be read" >&2; exit 1 ;;` : `  "ls ") echo "${listed}" ;;`,
    `  *) echo "household ${TAG}" ;;`,
    "esac",
  ].join("\n"));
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
  const otherDir = otherHouse === "relative" ? join(root, "old") : join(root, "usr-local-bin");
  if (otherHouse) {
    mkdirSync(otherDir);
    if (otherHouse === "link") symlinkSync(join(homeDir, "bin", "house"), join(otherDir, "house"));
    else executable(join(otherDir, "house"), "echo 'usage: …' >&2; exit 1");
  }

  const path = [...(otherHouse ? [otherHouse === "relative" ? "old" : otherDir] : []), ...(onPath ? [join(homeDir, "bin")] : []), toolDir].join(":");
  const tmp = join(root, "tmp");
  mkdirSync(tmp);
  const env: Record<string, string> = { PATH: path, SHELL: "/bin/zsh", TMPDIR: tmp, HOUSEHOLD_VERSION: TAG, HOUSEHOLD_DOWNLOADS: `file://${join(root, "downloads")}` };
  if (noHome) env.HOUSEHOLD_HOME = homeDir;
  else {
    env.HOME = home;
    if (householdName !== ".household") env.HOUSEHOLD_HOME = homeDir;
  }
  const proc = Bun.spawn(piped ? [shell] : [shell, SCRIPT], { cwd: root, env, stdin: piped ? Bun.file(SCRIPT) : "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err, home, homeDir, otherDir, root, tools: toolDir };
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

test("an upgrade with a workspace: says what it was, notes the restart a running Household needs, and points at the dashboard", async () => {
  const run = await install({ previous: "v0.26.1", workspaces: true });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(ending(run.out)).toBe(`✓ Household ${TAG} is installed in ${run.homeDir} (it was v0.26.1)

Note: If Household is running, it keeps the release it started from. Restart it to use ${TAG}:
  \`house service restart\` if it runs as a login service; otherwise stop it (\`house stop\` if setup started
  it in the background, Ctrl-C where it runs in a terminal), then \`house start\`. One of a release without
  \`house stop\` isn't stopped by it: Ctrl-C where it runs, or SIGTERM to its process (the same graceful stop).

Next: \`house dashboard\` opens the dashboard (with Household running).
`);
  // Kept to go back to.
  expect(existsSync(join(run.homeDir, "releases", "v0.26.1"))).toBe(true);
});

test("the same release again is no upgrade from itself: no 'it was', no restart; no workspace yet, so still the ways to set one up", async () => {
  const run = await install({ previous: TAG });
  expect(run.code).toBe(0);
  expect(ending(run.out).split("\n")[0]).toBe(`✓ Household ${TAG} is installed in ${run.homeDir}`);
  expect(run.out).not.toContain("Restart it");
  expect(run.out).toContain("\n    house onboard --cli\n");
});

test("what comes next follows the config, not an earlier release: a first install over a workspace points at the dashboard; an upgrade with none, at setup", async () => {
  const configured = await install({ workspaces: true });
  expect(ending(configured.out)).toEndWith("\nNext: `house dashboard` opens the dashboard (with Household running).\n");
  const upgraded = await install({ previous: "v0.26.1" });
  expect(upgraded.out).toContain("Restart it to use");
  expect(upgraded.out).toContain("\n    house onboard\n");
});

test("its house ls failing (a config it can't read): both next steps said, as conditions, and still exit 0", async () => {
  const run = await install({ workspaces: "fails" });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(ending(run.out)).toEndWith("\nNext: if you haven't set up a workspace yet, `house onboard` (or `house onboard --cli`). Otherwise: `house dashboard`.\n");
});

test("paths with spaces and quotes: each command printed works as pasted, the startup file's line too", async () => {
  const run = await install({ onPath: false, homeName: "My Home's", householdName: "My Tools" });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  const lines = ending(run.out).split("\n");
  const add = lines[lines.findIndex((line) => line.includes("is not on your PATH yet")) + 1]!.trim();
  const onboard = lines[lines.findIndex((line) => line.includes("In the browser")) + 1]!.trim();
  expect(onboard).toBe(`'${run.homeDir.replace(/'/g, "'\\''")}/bin/house' onboard`);
  // Pasted into a shell: the line goes into the startup file as written, and this shell then finds house.
  const env = { PATH: run.tools, HOME: run.home };
  const pasted = Bun.spawnSync(["/bin/sh", "-c", `${add}; command -v house`], { env });
  expect(pasted.stdout.toString().trim()).toBe(`${run.homeDir}/bin/house`);
  // A new shell reading the startup file finds it too.
  const later = Bun.spawnSync(["/bin/sh", "-c", `. "$HOME/.zshrc"; command -v house`], { env });
  expect(later.stdout.toString().trim()).toBe(`${run.homeDir}/bin/house`);
  // The full path, pasted, runs the installed house.
  expect(Bun.spawnSync(["/bin/sh", "-c", onboard.replace(" onboard", " --version")], { env }).stdout.toString()).toBe(`household ${TAG}\n`);
});

test("a backslash in the path: the startup file's line, pasted into zsh, bash or dash, keeps it, and a new shell finds house", async () => {
  const run = await install({ onPath: false, householdName: "My\\tools" });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  const lines = ending(run.out).split("\n");
  const add = lines[lines.findIndex((line) => line.includes("is not on your PATH yet")) + 1]!.trim();
  for (const shell of ["/bin/zsh", "/bin/bash", "/bin/dash"].filter((each) => existsSync(each))) {
    const rc = join(run.home, ".zshrc");
    writeFileSync(rc, "");
    const env = { PATH: run.tools, HOME: run.home };
    const pasted = Bun.spawnSync([shell, ...(shell.endsWith("zsh") ? ["-f"] : []), "-c", `${add}; command -v house`], { env });
    expect({ shell, found: pasted.stdout.toString().trim() }).toEqual({ shell, found: `${run.homeDir}/bin/house` });
    expect(readFileSync(rc, "utf8")).toContain("My\\tools/bin");
    const later = Bun.spawnSync([shell, ...(shell.endsWith("zsh") ? ["-f"] : []), "-c", `. "$HOME/.zshrc"; command -v house`], { env });
    expect({ shell, found: later.stdout.toString().trim() }).toEqual({ shell, found: `${run.homeDir}/bin/house` });
  }
});

test("no HOME: the install still ends well, with this terminal's PATH line and the next steps, and no startup file named", async () => {
  for (const shell of ["/bin/sh", "/bin/dash"]) {
    const run = await install({ onPath: false, noHome: true, shell });
    expect({ shell, code: run.code, err: run.err }).toEqual({ shell, code: 0, err: "" });
    expect(run.out).toContain(`\n  export PATH=${run.homeDir}/bin:"$PATH"\n`);
    expect(run.out).not.toContain(".zshrc");
    expect(run.out).toContain(`\n    ${run.homeDir}/bin/house onboard --cli\n`);
  }
});

test("piped into dash with a relative PATH entry first: the copy it finds there is named, and the full path is used", async () => {
  const run = await install({ otherHouse: "relative", shell: "/bin/dash", piped: true });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  expect(run.out).toContain("Note: `house` runs another copy here: old/house");
  expect(run.out).toContain(`\n    ${run.homeDir}/bin/house onboard\n`);
});

/** install.sh's file comparison, with `test -ef` as a given shell has it: the lines between its markers. */
function sameFile(ef: string, a: string, b: string): number {
  const script = readFileSync(SCRIPT, "utf8");
  const body = script.slice(script.indexOf("# same_file: begin"), script.indexOf("# same_file: end"));
  return Bun.spawnSync(["/bin/sh", "-c", `${ef}\n${body}\nsame_file "$1" "$2"`, "sh", a, b], { env: { PATH: process.env.PATH! } }).exitCode;
}

test("a shell whose test has no -ef: the paths resolved instead; when nothing tells, 'can't tell'", () => {
  const dir = tempDir();
  const target = join(dir, "house");
  executable(target, "exit 0");
  symlinkSync(target, join(dir, "link"));
  executable(join(dir, "other"), "exit 0");
  const noEf = `ef_test() { echo "test: -ef: unknown operand" >&2; return 2; }`;
  expect(sameFile(noEf, join(dir, "link"), target)).toBe(0);
  expect(sameFile(noEf, join(dir, "other"), target)).toBe(1);
  // Neither -ef nor a path that resolves: can't tell (the installer then uses the full path).
  expect(sameFile(noEf, join(dir, "gone", "house"), target)).toBe(2);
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
  const run = await install({ otherHouse: true, onPath: false, previous: "v0.26.1", workspaces: true });
  expect(run.code).toBe(0);
  const text = ending(run.out);
  expect(text).toContain(`Note: ${run.homeDir}/bin is not on your PATH yet.`);
  expect(text).toContain(`Note: \`house\` runs another copy here: ${join(run.otherDir, "house")}`);
  expect(text).toContain(`\`${run.homeDir}/bin/house service restart\` if it runs as a login service; otherwise stop it (\`${run.homeDir}/bin/house stop\` if setup started`);
  expect(text).toContain(`then \`${run.homeDir}/bin/house start\`. One of a release without`);
  expect(text).toContain(`Next: \`${run.homeDir}/bin/house dashboard\` opens the dashboard`);
});

test("~/.household/bin not on PATH: how to add it, and the next steps use the full path", async () => {
  const run = await install({ onPath: false });
  expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: "" });
  const text = ending(run.out);
  expect(text).toContain(`
Note: ${run.homeDir}/bin is not on your PATH yet. To add it, for new terminals and this one:
  printf '%s\\n' 'export PATH=${run.homeDir}/bin:"$PATH"' >> ${join(run.homeDir, "..", ".zshrc")} && export PATH=${run.homeDir}/bin:"$PATH"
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

  In the terminal, step by step:
    house onboard
`);
  expect(ending(run.out)).not.toContain("--cli");
});
