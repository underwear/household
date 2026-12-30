import { createPlaceholderJwt } from "../../src/plugins/codex/daemon";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { commandUsage, noSuchForm } from "../../src/cli/usage";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

/** `house <args>` on an empty Household of its own, no daemon: what it printed where, and its exit code. */
async function house(...args: string[]) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out, err };
}

/**
 * A test's timeout for `runs` runs of `house` at once. Each is a fresh Bun loading the whole CLI, about a third of a
 * CPU-second, so many at once take as long as the runner's cores need to get through them all (a 3-core macOS runner:
 * over 5 s for 27); the budget grows with the runs, never with how busy the runner happens to be.
 */
const forRuns = (runs: number) => Math.max(5_000, runs * 1_000);

/** The words the entries of a usage start with: `house <word> …`. */
const words = (usage: string) => new Set(usage.split("\n").flatMap((line) => /^ {2}house (\S+)/.exec(line)?.[1] ?? []));

test("house, house help, --help and -h: the whole usage on stdout, exit 0", async () => {
  const runs = await Promise.all([house(), house("help"), house("--help"), house("-h")]);
  for (const run of runs) {
    expect(run).toMatchObject({ code: 0, err: "" });
    expect(run.out).toStartWith("usage:\n  house --version");
    for (const word of ["onboard", "bot", "key", "workspace", "scout", "features", "volume", "migrate", "logs", "kept", "endpoint", "connector", "inbox"]) expect(words(run.out).has(word)).toBe(true);
  }
  expect(new Set(runs.map((run) => run.out)).size).toBe(1);
});

const helpCases: [string[], string][] = [
  [["scout", "--help"], "scout"], [["scouts", "-h"], "scout"], [["scout"], "scout"], [["help", "scout"], "scout"],
  [["features", "--help"], "features"], [["features"], "features"],
  [["volume", "--help"], "volume"], [["volume"], "volume"],
  [["migrate", "--help"], "migrate"],
  [["endpoint", "--help"], "endpoint"], [["connector"], "connector"], [["inbox", "--help"], "inbox"],
  [["bot", "--help"], "bot"], [["bot"], "bot"], [["pet", "--help"], "bot"], [["bot", "set", "--help"], "bot"],
  [["workspace"], "workspace"], [["key"], "key"], [["secret"], "secret"], [["kept", "--help"], "kept"], [["logs", "--help"], "logs"],
];

test("a command's --help, house help <command>, and a command alone: that command's usage only, on stdout, exit 0", async () => {
  const runs = await Promise.all(helpCases.map(([args]) => house(...args)));
  runs.forEach((run, index) => {
    const [args, word] = helpCases[index]!;
    expect({ args, code: run.code, err: run.err }).toEqual({ args, code: 0, err: "" });
    expect(run.out).toStartWith("usage:\n");
    expect([...words(run.out)]).toEqual([word]);
  });
  expect(runs[0]!.out).toContain("house scout run <workspace> (--open | --all-ports | --host h1,h2)");
  expect(runs.find((_, index) => helpCases[index]![1] === "bot")!.out).toContain("house bot memory <workspace> <bot>"); // its lines in the others' part of the usage too
}, forRuns(helpCases.length));

test("an unknown command, its --help too: one line on stderr naming house --help, exit 2", async () => {
  const runs = await Promise.all([house("frobnicate"), house("frobnicate", "work", "--json"), house("frobnicate", "--help"), house("frobnicate", "-h"), house("help", "frobnicate")]);
  for (const run of runs) {
    expect(run).toEqual({ code: 2, out: "", err: "unknown command 'frobnicate' — run `house --help`\n" });
  }
});

const errorCases: [string[], string][] = [
  [["bot", "set", "work", "owl", "--cpus", "lots"], "--cpus takes a number\nsee `house bot --help`\n"],
  [["bot", "set", "work", "owl", "--setting", "nokey"], "--setting takes key=value\nsee `house bot --help`\n"],
  [["bot", "frobnicate", "work", "owl"], "unknown command or missing arguments: house bot …\nsee `house bot --help`\n"],
  [["key", "add", "k"], "unknown command or missing arguments: house key add …\nsee `house key --help`\n"],
  [["key", "set", "k", "--allow-overage", "maybe"], "--allow-overage on|off\nsee `house key --help`\n"],
  // A budget's memory is checked in the GiB it is given in, before the daemon is asked.
  [["workspace", "budget", "work", "--memory", "0.1"], "--memory is at least 0.5 GiB, in 0.125 steps\nsee `house workspace --help`\n"],
  [["workspace", "budget", "work", "--memory", "1.3"], "--memory is at least 0.5 GiB, in 0.125 steps\nsee `house workspace --help`\n"],
  [["secret", "ls"], "`house secret add|set|rm` is for your own secrets; a harness's key is `house key add`, a bot's token goes with `house channel add`\nsee `house secret --help`\n"],
  [["owner", "rm", "work", "telegram", "1", "--note", "x"], "--note is for `owner add`\nsee `house owner --help`\n"],
  [["logs", "-n", "many"], "-n takes a number of lines\nsee `house logs --help`\n"],
  [["logs", "--kind", "everything"], "--kind: daemon, agent, network\nsee `house logs --help`\n"],
  [["scout", "ls"], "unknown command or missing arguments: house scout ls\nsee `house scout --help`\n"],
  [["scouts", "draft", "approve", "work", "d1"], "bots no longer draft scouts (v0.29): the old drafts are counted by house scout legacy\nsee `house scout --help`\n"],
  [["capability", "ls"], "capabilities are gone since v0.29: there is one standard scout, with a browser and base tools. Its old ones are listed by house scout legacy\nsee `house --help`\n"],
  [["approvals", "ls"], "unknown command or missing arguments: house approvals …\nsee `house approvals --help`\n"],
  [["approvals", "approve"], "unknown command or missing arguments: house approvals approve\nsee `house approvals --help`\n"],
  [["approvals", "show", "a1", "b2"], "unknown command or missing arguments: house approvals show …\nsee `house approvals --help`\n"],
  [["volume", "add", "work", "notes"], "--path is required\nsee `house volume --help`\n"],
  [["volume", "frobnicate", "work"], "unknown command or missing arguments: house volume …\nsee `house volume --help`\n"],
  [["migrate", "frobnicate"], "unknown command or missing arguments: house migrate …\nsee `house migrate --help`\n"],
  [["workspace", "show"], "unknown command or missing arguments: house workspace show\nsee `house workspace --help`\n"],
  [["status", "now"], "unknown command or missing arguments: house status …\nsee `house status --help`\n"],
  // A command alone with an option is no command alone: an import needs its archive.
  [["import", "--force"], "unknown command or missing arguments: house import\nsee `house import --help`\n"],
  // An empty --value is a mistake on the command line, not a failure running it.
  [["key", "add", "k", "--provider", "anthropic", "--value", ""], "--value is empty: give the value, or leave --value out to give it on stdin\nsee `house key --help`\n"],
  [["capability", "key", "add", "work", "media", "yt", "--host", "x", "--env", "X", "--value", " "], "capabilities are gone since v0.29: there is one standard scout, with a browser and base tools. Its old ones are listed by house scout legacy\nsee `house --help`\n"],
  // A wrong -n is said before the daemon is asked for anything.
  [["scout", "logs", "work", "scout-1", "-n", "many"], "-n takes a number of lines\nsee `house scout --help`\n"],
  // The option parser's refusals, each one fixed line naming the option.
  [["bot", "set", "work", "owl", "--cpus"], "--cpus needs a value\nsee `house bot --help`\n"],
  [["logs", "-n", "-3"], "--lines needs a value (one starting with a dash: --lines=<value>)\nsee `house logs --help`\n"],
  [["logs", "--follow=yes"], "--follow takes no value\nsee `house logs --help`\n"],
  [["bot", "add", "work", "owl", "--frobnicate"], "unknown option --frobnicate\nsee `house bot --help`\n"],
  [["--frobnicate=sk-ant-oat01-secret"], "unknown option --frobnicate\nsee `house --help`\n"],
  [["--Sk-Ant-Oat01-Secret"], "an unknown option\nsee `house --help`\n"],
];

test("an argument or option error: the error and one line naming the command's --help, exit 2, never the whole usage", async () => {
  const runs = await Promise.all(errorCases.map(([args]) => house(...args)));
  runs.forEach((run, index) => {
    const [args, err] = errorCases[index]!;
    expect({ args, ...run }).toEqual({ args, code: 2, out: "", err });
  });
}, forRuns(errorCases.length));

test("whatever was typed, a usage error is two lines and an unknown command one: newlines and controls never get through", async () => {
  const runs = await Promise.all([house("fro\nbnicate"), house("\u001b[31mred"), house("x".repeat(80)), house("bot", "fro\nb", "work")]);
  for (const run of runs.slice(0, 3)) expect(run).toEqual({ code: 2, out: "", err: "unknown command (not a command's name) — run `house --help`\n" });
  expect(runs[3]).toEqual({ code: 2, out: "", err: "unknown command or missing arguments: house bot …\nsee `house bot --help`\n" });
});

test("house <command> help: that command's usage, as --help", async () => {
  const [help, flag] = await Promise.all([house("bot", "help"), house("bot", "--help")]);
  expect(help).toEqual({ code: 0, out: flag.out, err: "" });
  expect([...words(help.out)]).toEqual(["bot"]);
});

test("HOUSEHOLD_CONFIG_DIR or HOUSEHOLD_STATE_DIR set but empty is refused, never taken for the default", async () => {
  for (const name of ["HOUSEHOLD_CONFIG_DIR", "HOUSEHOLD_STATE_DIR"]) {
    const env = { ...process.env, HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir(), [name]: "" };
    const proc = Bun.spawn([process.execPath, cli, "ls"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, out, err }).toEqual({ code: 1, out: "", err: `${name} is set but empty: set it to a folder, or unset it for the default\n` });
  }
  expect(() => resolvePaths({ HOUSEHOLD_CONFIG_DIR: " " })).toThrow("HOUSEHOLD_CONFIG_DIR is set but empty");
  expect(resolvePaths({}).configFile).toEndWith(join(".config", "household", "household.yaml")); // not set: the default
});

test("a failure running a command stays as it was: its message on stderr, exit 1, no usage hint", async () => {
  const run = await house("bot", "rm", "work", "owl", "--keep-files");
  expect(run).toEqual({ code: 1, out: "", err: "daemon not running; start it with `house start`\n" });
});

test("house key add refuses a value only Household writes (a sign-in's reference), before anything is saved", async () => {
  const run = await house("key", "add", "typed", "--provider", "anthropic", "--value", "claude-signin:org-1");
  expect(run.code).toBe(1);
  expect(run.err).toStartWith("that value is how Household refers to a Claude sign-in it keeps itself, not a key: sign in through Household instead");
});

test("house key add refuses Codex's placeholders (a ChatGPT sign-in's, made for its account; its API key's), before anything is saved", async () => {
  for (const value of [createPlaceholderJwt("acct-1"), "sk-household-codex-placeholder-not-a-real-key"]) {
    const run = await house("key", "add", "typed", "--provider", "openai", "--value", value);
    expect({ code: run.code, err: run.err }).toEqual({ code: 1, err: "that value is the placeholder Household gives bots in place of a key, not a key: give the key itself\n" });
  }
}, forRuns(2));

test("what follows a command's verb is not said back: it may be a value meant for an option", async () => {
  const value = "sk-ant-oat01-meant-for-value-0123456789";
  const run = await house("key", "add", "claude", value);
  expect(run.code).toBe(2);
  expect(run.err).not.toContain(value);
  expect(noSuchForm("key", [value], "  house key add <name>").message).toBe("unknown command or missing arguments: house key …");
  // Only a verb of the command's own usage is said back.
  expect(noSuchForm("key", ["add", "k"], "  house key add <name>").message).toBe("unknown command or missing arguments: house key add …");
  expect(noSuchForm("key", ["secretword"], "  house key add <name>").message).toBe("unknown command or missing arguments: house key …");
});

test("a command's usage: its entries with their indented lines, by the users' word or the code's", () => {
  const commands = ["  house key add <name>   a key", "                         its value from stdin", "  house keys-like thing", "  house bot add <w> <b>", "    more about bot add", "  --json  a note"].join("\n");
  expect(commandUsage(commands, "key")).toBe("usage:\n  house key add <name>   a key\n                         its value from stdin");
  expect(commandUsage(commands, "pet")).toBe("usage:\n  house bot add <w> <b>\n    more about bot add");
  expect(commandUsage(commands, "frobnicate")).toBeUndefined();
  expect(commandUsage(commands, undefined)).toBeUndefined();
});

test("help asks only right after house, or alone after a command: past -- and among operands it is a word", async () => {
  const [archive, workspace, terminated, first, alone] = await Promise.all([
        // `bun main.ts -- …` takes a first `--` right after the script as its own: one more stands for the binary's.
    house("import", "--", "help"), house("features", "help", "--json"), house("--", "--", "help"), house("help", "--", "bot"), house("import", "help"),
  ]);
  // An archive named help, not found; a workspace named help, asked of the daemon (not running).
  expect({ code: archive.code, out: archive.out }).toEqual({ code: 1, out: "" });
  expect(archive.err).not.toContain("usage");
  expect(archive.err).toContain("help");
  expect(workspace).toEqual({ code: 1, out: "", err: "daemon not running; start it with `house start`\n" });
  expect(terminated).toEqual({ code: 2, out: "", err: "unknown command 'help' — run `house --help`\n" });
  // Before --, help still asks; alone after a command, too.
  expect({ code: first.code, err: first.err }).toEqual({ code: 0, err: "" });
  expect([...words(first.out)]).toEqual(["bot"]);
  expect({ code: alone.code, err: alone.err }).toEqual({ code: 0, err: "" });
  expect([...words(alone.out)]).toEqual(["import"]);
});

test("help asks only as the first word after house: after an option it is no request for the usage", async () => {
  const run = await house("--version", "help");
  expect(run.code).toBe(0);
  expect(run.out).toStartWith("household ");
  expect(run.out).not.toContain("usage");
});

test("house ls: keys and secrets by what tells their values apart, never a value (write-only)", async () => {
  const config = tempDir();
  const key = "sk-ant-oat01-ls-test-value-0123456789abcd";
  const secret = "ghp_ls-test-secret-0123456789wxyz";
  writeFileSync(join(config, "household.yaml"), `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: ${key}}\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      github: {value: ${secret}, hosts: [api.github.com], env: GITHUB_TOKEN}\n      pin: {value: "1234", hosts: [example.com], env: PIN}\n`);
  const proc = Bun.spawn([process.execPath, cli, "ls"], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: config, HOUSEHOLD_STATE_DIR: tempDir() }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  for (const value of [key, secret, "1234"]) expect(out).not.toContain(value);
  expect(out).toContain(`key claude  anthropic  subscription  …abcd · 32–63 characters · sha256 ${createHash("sha256").update(key).digest("hex").slice(0, 8)}`);
  expect(out).toContain("secret work/github  GITHUB_TOKEN  api.github.com  32–63 characters"); // a secret: its length alone
  expect(out).not.toContain(createHash("sha256").update(secret).digest("hex").slice(0, 8));
  expect(out).toContain("secret work/pin  PIN  example.com  under 16 characters"); // a short one: its length alone
});

test("house secret set: a host added takes --value, or --keep-value to send the saved one there too", async () => {
  const config = tempDir(), state = tempDir();
  writeFileSync(join(config, "household.yaml"), `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      github: {value: ghp_cli-kept-value-0123456789, hosts: [api.github.com], env: GITHUB_TOKEN}\n`);
  const run = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: config, HOUSEHOLD_STATE_DIR: state }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  };
  const refused = await run("secret", "set", "work", "github", "--host", "api.github.com,evil.example.net");
  expect(refused).toMatchObject({ code: 1, err: "Enter the value again to change where this secret goes\n" });
  expect(await run("secret", "set", "work", "github", "--host", "api.github.com", "--note", "mine")).toMatchObject({ code: 0 }); // nothing added
  expect(await run("secret", "set", "work", "github", "--host", "api.github.com,uploads.github.com", "--keep-value")).toMatchObject({ code: 0 });
  const yaml = await Bun.file(join(config, "household.yaml")).text();
  expect(yaml).toContain("ghp_cli-kept-value-0123456789");
  expect(yaml).toContain("uploads.github.com");
  expect(yaml).not.toContain("evil.example.net");
});

test("house secret set with no option: the new value from piped stdin, never shown; nothing piped: refused, nothing changed", async () => {
  const config = tempDir(), state = tempDir();
  const file = join(config, "household.yaml");
  writeFileSync(file, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: {allow: []}\n    secrets:\n      github: {value: ghp_cli-old-value-0123456789, hosts: [api.github.com], env: GITHUB_TOKEN}\n`);
  const run = async (stdin: string) => {
    const proc = Bun.spawn([process.execPath, cli, "secret", "set", "work", "github"], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: config, HOUSEHOLD_STATE_DIR: state }, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { out, err, code };
  };
  const before = await Bun.file(file).text();
  const empty = await run("");
  expect(empty).toEqual({ code: 1, out: "", err: "nothing to change: no option given and no value on stdin; nothing saved\n" });
  expect(await Bun.file(file).text()).toBe(before);
  const piped = await run("ghp_cli-new-value-9876543210\n");
  expect(piped.code).toBe(0);
  expect(piped.out).toStartWith("secret 'work/github' changed\n");
  expect(piped.out + piped.err).not.toContain("ghp_cli-new-value-9876543210");
  const after = await Bun.file(file).text();
  expect(after).toContain("ghp_cli-new-value-9876543210");
  expect(after).not.toContain("ghp_cli-old-value-0123456789");
});

test("the endpoint, connector and inbox commands go to the daemon: without one, they say so (exit 1); budget is a workspace verb", async () => {
  for (const args of [["endpoint", "ls", "work"], ["connector", "ls", "work"], ["inbox", "ls", "work"], ["workspace", "budget", "work"]]) {
    const run = await house(...args);
    expect(run).toMatchObject({ code: 1, out: "" });
    expect(run.err).toContain("daemon not running");
  }
  expect((await house("workspace", "--help")).out).toContain("house workspace budget <workspace> [--cpus <n>] [--memory <GiB>]");
  expect((await house("channel", "add", "work", "--kind", "http-endpoint", "--chat", "x")).err).toContain("house endpoint add");
  // A bot token on the command line stays in the shell's history: it is pasted or piped in.
  expect((await house("channel", "add", "work", "--kind", "telegram-dm", "--chat", "1", "--token", `4242:${"A".repeat(35)}`)).err).toContain("a bot token never goes on the command line");
  expect((await house("channel", "add", "work", "--kind", "slack-private", "--chat", "x", "--app-token", `xapp-1-${"2".repeat(24)}`)).err).toContain("an app-level token never goes on the command line");
}, forRuns(8));

test("an endpoint's callers are said, never assumed: add needs --owner or --guest", async () => {
  for (const args of [[], ["--owner", "--guest"]]) {
    const run = await house("endpoint", "add", "work", "homepod", "--bot", "sibling", "--port", "8790", ...args);
    expect(run).toMatchObject({ code: 2, out: "" });
    expect(run.err).toStartWith("say whom the endpoint's callers speak as: --owner or --guest");
  }
  expect((await house("endpoint", "add", "work", "homepod", "--bot", "sibling", "--port", "8790", "--guest")).err).toContain("daemon not running");
}, forRuns(3));
