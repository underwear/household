import { knownChannelKinds } from "../../src/app/kinds";
import { placementLines } from "../../src/cli/status";
import { withBundledKinds } from "../plugins/http-channel-kit";
import { afterAll, expect, test } from "bun:test";
import { serveControl } from "../../src/infra/control-socket";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { doctor, heldFindings, placementFindings, type DoctorDeps } from "../../src/app/doctor";
import { pluginDoctorFindings } from "../../src/app/bundled-kinds";
import type { House } from "../../src/core/household";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";
import { fakeTelegram } from "../fake-telegram";
import { tempDir } from "../helpers";

const GOOD = "4242:good-token-of-the-house-bot-0001";
const telegram = fakeTelegram(GOOD);
afterAll(() => telegram.stop());

async function setup(run: DoctorDeps["run"], images?: DoctorDeps["images"]) {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  const check = () => doctor({ paths, config, agents: knownAgents(), run, msb: (args) => run([MSB, ...args]), ...(images ? { images } : {}) });
  return { paths, config, check };
}

/** The msb the doctor checks: the resolver's, given here (this machine's PATH stays out of it). */
const MSB = "/opt/test/bin/msb";
/** msb as the runtime runs it (`MicrosandboxRuntime.invoke`), given here: the stub answers as an msb would. */
const msb: DoctorDeps["msb"] = async (args) => healthy([MSB, ...args]);
const healthy: DoctorDeps["run"] = async ([command]) => ({
  ok: true,
  stdout: command === MSB ? "msb 0.7.13" : command === "docker" ? "OrbStack, Docker 29.4.0" : "OpenSSL 4.0.3 29 Sep 2026",
  stderr: "",
});

/** A house with a pet on key `claude` and a private chat with the bot of `token`. */
async function house(config: ConfigStore, token = GOOD, chat = "1") {
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-doctor-test" });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  await config.addOwner("work", "telegram", "1");
  await config.addChannel("work", { kind: "telegram-private", token, chat });
}

test("all good: every check passes (the daemon may be down); each key with its pets; Telegram's bots are the daemon's to check", async () => {
  const { paths, config, check } = await setup(healthy);
  await house(config);
  expect(await check()).toEqual([
    { ok: true, text: "images built here: this is a development checkout (claude-code-tmux, codex-app-server)" },
    { ok: true, text: "docker: OrbStack, Docker 29.4.0" },
    { ok: true, text: "microsandbox: 0.7.13, virtualization ready" },
    { ok: true, text: "python3: ready (skills, instructions, inbox files and plugins' programs)" },
    { ok: true, text: "openssl: OpenSSL 4.0.3 29 Sep 2026" },
    { ok: true, text: `config: valid, workspaces: work, bots: 1 (${paths.configFile})` },
    { ok: true, text: "key claude (subscription): bots work/sibling" },
    { ok: true, text: "daemon: not running; start it with `house start`" },
  ]);
  // Telegram is a plugin's: only the daemon runs its code (a bot's token refused is a channel's problem there, which
  // `house status` and a doctor with the daemon running say). Nothing here asks Telegram.
  expect(telegram.calls).toEqual([]);
});

test("a service of this Household that would kill a stop short is a warning after the machine's checks; another Household's (a dev run beside it) or none asked for is not looked at", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  const home = tempDir();
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const plist = (env: string) => `<plist><dict><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>exec "/Users/someone/.household/bin/house" start</string></array><key>EnvironmentVariables</key><dict>${env}</dict><key>KeepAlive</key><true/></dict></plist>`;
  writeFileSync(join(agents, "household.plist"), plist(`<key>HOUSEHOLD_STATE_DIR</key><string>${paths.stateDir}</string>`));
  writeFileSync(join(agents, "machine.plist"), plist("")); // the machine's own Household, on the default state folder
  const base = { paths, config, agents: knownAgents(), run: healthy, msb };
  const found = await doctor({ ...base, services: { home, platform: "darwin" } });
  // Right after the machine's own checks (whatever the image lines before them).
  const openssl = found.findIndex((finding) => finding.text.startsWith("openssl:"));
  expect(found.slice(openssl, openssl + 2)).toEqual([
    { ok: true, text: "openssl: OpenSSL 4.0.3 29 Sep 2026" },
    { ok: true, warning: true, text: `service ${join(agents, "household.plist")}: gives Household launchd's own short default to stop, and a stop may take up to 120 s after its signal (up to 100 s of it waiting for a sign-in renewal to save its new tokens): add <key>ExitTimeOut</key><integer>150</integer>, then stop and start the service` },
  ]);
  expect(found.filter((finding) => finding.text.startsWith("service "))).toHaveLength(1);
  expect((await doctor(base)).some((finding) => finding.text.startsWith("service "))).toBe(false);
});

test("each problem is said in plain words: no docker or openssl, a config others can read, a refused token, a pet with no key", async () => {
  const { paths, config, check } = await setup(async () => ({ ok: false, stdout: "", stderr: "failed to connect to the docker API at unix:///x\nmore" }));
  await house(config, "4242:wrong-token-telegram-does-not-know");
  chmodSync(paths.configFile, 0o644);
  const findings = await check();
  expect(findings.filter((finding) => finding.ok === false).map((finding) => finding.text)).toEqual([
    "docker: not reachable (failed to connect to the docker API at unix:///x); start OrbStack (or Docker)",
    "microsandbox: requires 0.7.13; install the pinned runtime",
    "python3: required for shared skills, bots' instructions, inbox files and plugins' programs (Mail's mailbox checks)",
    "openssl: not found; Household makes its certificates with it, install it",
    `config: others can read it (mode 644), and it holds keys and bot tokens; chmod 600 ${paths.configFile}`,
  ]);
  expect(JSON.stringify(findings)).not.toContain("wrong"); // never the token
  expect(JSON.stringify(findings)).not.toContain("doctor-test"); // nor the key

  // Its only key gone, by hand: the config check says so.
  writeFileSync(paths.configFile, (await Bun.file(paths.configFile).text()).replace(/keys:\n(  .*\n)+/, ""));
  expect((await check()).some((finding) => !finding.ok && finding.text.includes("bot work/sibling: unavailable: needs its key: unknown key 'claude' (the Household has none: add one under keys:)"))).toBe(true);
});

test("a private chat without owners is a warning, not a config or reload failure", async () => {
  const { config, check } = await setup(healthy);
  await house(config, GOOD, "2");
  await config.removeOwner("work", "telegram", "1");
  const findings = await check();
  expect(findings.filter((finding) => finding.warning)).toEqual([
    { ok: true, warning: true, text: "channel Telegram Bot DM (threaded) of workspace work: its chat 2 is not among the owners, so its person is a guest there (`house owner add work telegram 2` if they are yours)" },
  ]);
  expect(findings.every((finding) => finding.ok)).toBe(true);
});

test("a bot that cannot run fails its own finding; the config is valid and the other bots are checked", async () => {
  const { paths, check } = await setup(healthy);
  writeFileSync(paths.configFile, "houses:\n  work:\n    pets:\n      sibling: { agent: codex }\n    network: { allow: [] }\n", { mode: 0o600 });
  const findings = await check();
  const config = findings.find((finding) => finding.text.startsWith("config:"))!;
  expect([config.ok, config.text.includes("config: valid, workspaces: work, bots: 0 (and 1 that cannot run)")]).toEqual([true, true]);
  const bot = findings.find((finding) => finding.text.startsWith("bot work/sibling"))!;
  expect([bot.ok, bot.text.includes("bot work/sibling: unavailable: needs its harness: unknown harness 'codex'")]).toEqual([false, true]);
});

test("every bot that cannot run is named, one finding each, with what it needs", async () => {
  const { paths, check } = await setup(healthy);
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, "houses:\n  work:\n    pets:\n      sibling: { agent: codex }\n      cousin: {}\n    network: { allow: [] }\n", { mode: 0o600 });
  const found = (await check()).filter((finding) => finding.text.startsWith("bot work/"));
  // As status says them (QA280 m3): what it needs and what comes of it, nothing of models for a harness or a key.
  expect(found.map((finding) => finding.text)).toEqual([
    "bot work/sibling: unavailable: needs its harness: unknown harness 'codex' (known harnesses: claude-code-tmux, codex-app-server) (stopped; its messages, memory and grants are kept until this is fixed)",
    "bot work/cousin: unavailable: needs its key: no key: name the key it runs on (key:; the Household has none: add one under keys:) (stopped; its messages, memory and grants are kept until this is fixed)",
  ]);
  expect(found.map((finding) => finding.text)).toEqual(placementLines({ unavailable: [
    { house: "work", pet: "sibling", needs: "harness", reason: "unknown harness 'codex' (known harnesses: claude-code-tmux, codex-app-server)" },
    { house: "work", pet: "cousin", needs: "key", reason: "no key: name the key it runs on (key:; the Household has none: add one under keys:)" },
  ] }));
});

test("an owner the config names wrong, or bots past the budget, fail their workspace alone: the config and the other workspaces are checked on", async () => {
  const { paths, check } = await setup(healthy);
  mkdirSync(dirname(paths.configFile), { recursive: true });
  writeFileSync(paths.configFile, "houses:\n  work:\n    network: {allow: []}\n    people: {owners: {telegram: ['@oleg']}}\n  home:\n    network: {allow: []}\n    resources: {cpus: 2, memoryMiB: 2048}\n    pets:\n      cat: {cpus: 4}\n  play:\n    network: {allow: []}\n", { mode: 0o600 });
  const findings = await check();
  expect(findings.find((finding) => finding.text.startsWith("config:"))?.text).toStartWith("config: valid, workspaces: work, home, play");
  expect(findings.filter((finding) => finding.text.startsWith("workspace "))).toEqual([
    { ok: false, text: "workspace work: its config cannot apply: owner 1 (on Telegram) is not a valid Telegram user id (A number; @userinfobot tells yours) (Household pauses it until this is fixed: its bots wait)" },
    { ok: false, text: "workspace home: its config cannot apply: its enabled bots take 4 vCPU, more than its budget of 2 vCPU: make a bot smaller, turn one off or remove it, or raise the workspace's budget (Household pauses it until this is fixed: its bots wait)" },
  ]);
});

test("a token that is no bot token is never sent to Telegram, nor shown", async () => {
  const { config, check } = await setup(healthy);
  await house(config, "sk-ant-not-a-bot-token");
  const before = telegram.calls.length;
  expect(JSON.stringify(await check())).not.toContain("not-a-bot-token");
  expect(telegram.calls.length).toBe(before);
});

/** A Bot API that answers getMe per token as `bots` says: threads on or off, refused, failing, or never. */
function botsApi(bots: Record<string, { username: string; threads: boolean } | "refused" | "failing" | "silent">) {
  const asked: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    asked.push(new URL(request.url).pathname);
    const bot = bots[new URL(request.url).pathname.split("/")[1]!.slice(3)];
    if (bot === "refused" || bot === undefined) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
    if (bot === "failing") return Response.json({ ok: false, error_code: 502, description: "Bad Gateway" }, { status: 502 });
    if (bot === "silent") return new Promise<Response>(() => {});
    return Response.json({ ok: true, result: { id: 1, is_bot: true, username: bot.username, has_topics_enabled: bot.threads } });
  } });
  return { url: `http://127.0.0.1:${server.port}`, asked, stop: () => server.stop(true) };
}

/** A Slack Web API that knows the apps of `apps` (by bot token): their workspace, and whether the chat asked about is a DM. */
function slackApi(apps: Record<string, { team: string; im: boolean }>) {
  const asked: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    asked.push(new URL(request.url).pathname);
    const app = apps[request.headers.get("authorization")?.replace("Bearer ", "") ?? ""];
    if (!app) return Response.json({ ok: false, error: "invalid_auth" });
    if (new URL(request.url).pathname.endsWith("/auth.test")) return Response.json({ ok: true, team_id: app.team, bot_id: "BBOT", user_id: "UBOT" });
    return Response.json({ ok: true, channel: { is_im: app.im } });
  } });
  return { url: `http://127.0.0.1:${server.port}/`, asked, stop: () => server.stop(true) };
}

test("Telegram's bots and Slack's apps, plugins', are the daemon's to check: none of them is asked here", async () => {
  const tg = (id: number) => `${id}:token-of-a-doctor-test-bot-000000000`;
  const xoxb = (name: string) => `xoxb-${name}-0000000000000000000000`;
  const app = "xapp-1-A0000-0000000000000000000000";
  const bots = botsApi({ [tg(1)]: { username: "on_bot", threads: true }, [tg(2)]: { username: "off_bot", threads: false }, [tg(3)]: { username: "group_bot", threads: false }, [tg(4)]: "refused", [tg(5)]: "failing", [tg(6)]: "silent" });
  const slack = slackApi({ [xoxb("dm")]: { team: "TTEST", im: true }, [xoxb("room")]: { team: "TTEST", im: false }, [xoxb("elsewhere")]: { team: "TOTHER", im: true } });
  try {
    const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
    const config = new ConfigStore(paths.configFile, withBundledKinds, []);
    await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-doctor-test" });
    for (const name of ["work", "home"]) {
      await config.createHouse(name);
      await config.addPet(name, "sibling", { key: "claude" });
      await config.addOwner(name, "telegram", "1");
    }
    await config.addChannel("work", { kind: "slack-private", token: "xoxb-short", appToken: app, chat: "TTEST:DBAD", name: "Malformed" });
    await config.addChannel("work", { kind: "telegram-private", token: tg(1), chat: "1" });
    await config.addChannel("work", { kind: "telegram-group", token: tg(1), chat: "-1001" });
    await config.addChannel("work", { kind: "telegram-group", token: tg(3), chat: "-1003" });
    await config.addChannel("work", { kind: "slack-private", token: xoxb("dm"), appToken: app, chat: "TTEST:DONE", name: "Inbox" });
    await config.addChannel("work", { kind: "telegram-dm", token: "not-a-bot-token", chat: "1" });
    await config.addChannel("home", { kind: "telegram-private", token: tg(2), chat: "1" });
    await config.addChannel("home", { kind: "slack-private", token: xoxb("room"), appToken: app, chat: "TTEST:DTWO" });
    await config.addChannel("home", { kind: "slack-private", token: xoxb("elsewhere"), appToken: app, chat: "TTEST:DTHREE" });
    await config.addChannel("home", { kind: "telegram-plain-group", token: tg(4), chat: "-1004" });
    await config.addChannel("home", { kind: "telegram-dm", token: tg(5), chat: "1" });
    await config.addChannel("home", { kind: "telegram-private", token: tg(6), chat: "2" });
    const findings = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb });
    // The whole report, so the bots' lines keep their place in it: after the keys, before the daemon.
    expect(findings).toEqual([
      { ok: true, text: "images built here: this is a development checkout (claude-code-tmux, codex-app-server)" },
      { ok: true, text: "docker: OrbStack, Docker 29.4.0" },
      { ok: true, text: "microsandbox: 0.7.13, virtualization ready" },
      { ok: true, text: "python3: ready (skills, instructions, inbox files and plugins' programs)" },
      { ok: true, text: "openssl: OpenSSL 4.0.3 29 Sep 2026" },
      { ok: true, text: `config: valid, workspaces: work, home, bots: 2 (${paths.configFile})` },
      { ok: true, warning: true, text: "channel Telegram Bot DM (threaded) of workspace home: its chat 2 is not among the owners, so its person is a guest there (`house owner add home telegram 2` if they are yours)" },
      { ok: true, text: "key claude (subscription): bots work/sibling, home/sibling" },
      { ok: true, text: "daemon: not running; start it with `house start`" },
    ]);
    expect(bots.asked).toEqual([]);
    expect(slack.asked).toEqual([]);
  } finally {
    bots.stop();
    slack.stop();
  }
}, 20_000);

const digest = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const pinOf = (tag: string, n: number) => ({ ref: `ghcr.io/underwear/${tag}@${digest(n)}`, manifest: digest(n), config: digest(n + 1), index: digest(n + 2) });

test("with every image pinned, Docker is not asked for and each says whether microsandbox holds it, verified", async () => {
  const commands: string[] = [];
  // claude's image held and verified, codex's not downloaded yet.
  const recording: DoctorDeps["run"] = async (command) => {
    commands.push(command[0]!);
    if (command[1] === "image" && command[3]!.includes("claude-code-tmux")) return { ok: true, stdout: JSON.stringify({ digest: digest(1), config: { digest: digest(2) } }), stderr: "" };
    if (command[1] === "image") return { ok: false, stdout: "", stderr: "image not found" };
    return healthy(command);
  };
  const { check } = await setup(recording, async (tag) => ({ kind: "pinned", pin: pinOf(tag, tag.includes("claude") ? 1 : 4) }));
  const images = (await check()).filter(({ text }) => text.startsWith("image of"));
  expect(images).toEqual([
    { ok: true, text: `image of claude-code-tmux: pinned ${digest(1).slice(0, 19)}…, downloaded and verified` },
    { ok: true, text: `image of codex-app-server: pinned ${digest(4).slice(0, 19)}…, not downloaded yet: downloaded and verified when a bot first starts on it (or now: \`house images pull\`)` },
  ]);
  expect(commands).not.toContain("docker");
});

test("a held image that is not the pinned one, or one a release cannot have, fails; one built here needs Docker", async () => {
  const other: DoctorDeps["run"] = async (command) => command[1] === "image" ? { ok: true, stdout: JSON.stringify({ digest: digest(1), config: { digest: digest(9) } }), stderr: "" } : healthy(command);
  const swapped = await setup(other, async (tag) => tag.includes("claude") ? { kind: "pinned", pin: pinOf(tag, 1) } : { kind: "unavailable", reason: "this Household was compiled without its image lock" });
  expect((await swapped.check()).filter(({ text }) => text.startsWith("image of"))).toEqual([
    { ok: false, text: `image of claude-code-tmux: pinned ${digest(1).slice(0, 19)}…: what microsandbox holds is not the image this release was built with; it is refused (\`house images pull\` downloads the right one)` },
    { ok: false, text: "image of codex-app-server: this Household was compiled without its image lock" },
  ]);
  const partly = await setup(async () => ({ ok: false, stdout: "", stderr: "no docker" }), async (tag) => tag.endsWith("codex-app-server") ? { kind: "build" } : { kind: "pinned", pin: pinOf(tag, 1) });
  const said = await partly.check();
  expect(said).toContainEqual({ ok: true, text: "images built here: this is a development checkout (codex-app-server)" });
  expect(said).toContainEqual({ ok: false, text: "docker: not reachable (no docker); start OrbStack (or Docker)" });
});

test("a shared folder that msb's config moved its storage into is a failure that names both, and its bots", async () => {
  const { realpathSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { paths, config } = await setup(healthy);
  await house(config);
  const shared = realpathSync(tempDir()), msbHome = tempDir();
  await config.putVolume("work", "nas", { path: shared, access: "write", bots: ["sibling"] }, { create: true });
  writeFileSync(join(msbHome, "config.json"), JSON.stringify({ paths: { volumes: join(shared, "vm-disks") } }));
  const microsandbox = { env: { MSB_HOME: msbHome }, managedFile: null };
  const findings = await doctor({ paths, config, agents: knownAgents(), run: healthy, microsandbox, msb });
  expect(findings).toContainEqual({ ok: false, text: expect.stringMatching(new RegExp(`^workspace work: volume nas \\(${shared}\\) reaches microsandbox's files \\(microsandbox's volumes folder ${join(shared, "vm-disks")} is in a folder bots can write to or that is shared \\(${shared}\\).*its bots \\(sibling\\) are not started; stop sharing that folder$`)) });
  expect(findings).toContainEqual({ ok: true, text: `microsandbox storage, moved by its config: volumes ${join(shared, "vm-disks")}` });
});

test("a daemon whose microsandbox storage moved while it runs is a doctor failure, in its words", async () => {
  const { vmFindings } = await import("../../src/app/doctor");
  const moved = "microsandbox's storage moved while Household runs (sandboxes /a → /b); restart Household after stopping its bots";
  expect(vmFindings({ storageMoved: moved })).toEqual([{ ok: false, text: moved }]);
  expect(vmFindings({})).toEqual([]);
});

test("data the database's migration left as it was (a plugin's, newer than this Household knows) is a doctor failure, in its words", async () => {
  const { vmFindings } = await import("../../src/app/doctor");
  const problem = "the data of notes is version 3, newer than this Household knows (1): it is left as it is; update Household, or restore a backup from before";
  expect(vmFindings({ dataProblems: [problem] })).toEqual([{ ok: false, text: `data: ${problem}` }]);
});

test("doctor runs msb only as the runtime does, through its checks; a refusal is the finding, nothing else runs", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  const asked: string[][] = [];
  await doctor({ paths, config, agents: knownAgents(), run: healthy, msb: async (args) => { asked.push(args); return healthy([MSB, ...args]); } });
  expect(asked).toEqual([["--version"], ["doctor"]]);
  asked.length = 0;
  const refusal = "no msb executable outside the folders shared with bots: Household runs no msb command";
  const findings = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb: async (args) => { asked.push(args); throw new Error(refusal); } });
  expect(findings).toContainEqual({ ok: false, text: `microsandbox: ${refusal}` });
  expect(asked).toEqual([["--version"]]);
});

test("what the daemon says of bots that do not run as configured: unavailable for what only it knows, or on their last working settings", () => {
  const status = {
    unavailable: [
      { house: "work", pet: "sibling", needs: "harness" as const, reason: "unknown harness 'tester'" },
      { house: "work", pet: "signed", needs: "key" as const, reason: "key 'sub': Claude sign-in is not signed in (no token)" },
    ],
    onLast: [{ house: "work", pet: "chair", needs: "model" as const, reason: "unknown model 'opus-typo'" }],
  };
  // The config check named sibling already: said once.
  expect(placementFindings(status, [{ ok: false, text: "bot work/sibling: unavailable: needs its harness: unknown harness 'tester'" }])).toEqual([
    { ok: false, text: "bot work/signed: unavailable: needs its key: key 'sub': Claude sign-in is not signed in (no token) (stopped; its messages, memory and grants are kept until this is fixed)" },
    { ok: true, warning: true, text: "bot work/chair: runs on its last working settings: its model as configured is wrong: unknown model 'opus-typo'" },
  ]);
});

test("a bot the daemon runs on its last working settings is only its warning: no config failure contradicts it, and doctor passes", async () => {
  const { paths, config, check } = await setup(healthy);
  await config.addKey("claude", { provider: "anthropic", value: "sk-ant-oat01-doctor-test" });
  await config.createHouse("work");
  await config.addPet("work", "sibling", { key: "claude" });
  // By hand: a model the harness does not know (offline, the config check finds the bot unavailable).
  writeFileSync(paths.configFile, (await Bun.file(paths.configFile).text()).replace("key: claude", "key: claude\n        model: opus-typo"), { mode: 0o600 });
  const offline = (await check()).filter((finding) => finding.text.startsWith("bot work/sibling"));
  expect(offline.map(({ ok, text }) => [ok, text.split(":").slice(0, 3).join(":")])).toEqual([[false, "bot work/sibling: unavailable: needs its model"]]);
  // From the config alone, of a model: the fallback to the last working one, which lasts only while Household runs.
  expect(offline[0]!.text).toEndWith("(stopped; its messages, memory and grants are kept until this is fixed; one that has run since Household last started runs on its last working model meanwhile)");
  // The daemon runs it on its last working model.
  const reason = offline[0]!.text.split("needs its model: ")[1]!.split(" (stopped;")[0]!;
  mkdirSync(dirname(paths.socket), { recursive: true });
  const daemon = Bun.serve({ unix: paths.socket, fetch: () => Response.json({ result: { state: "running", pets: [{ house: "work", pet: "sibling", agent: "claude-code-tmux", container: "household.work.sibling", state: "running" }], subjects: [], onLast: [{ house: "work", pet: "sibling", needs: "model", reason }] } }) });
  try {
    const findings = await check();
    expect(findings.filter((finding) => finding.text.startsWith("bot work/sibling"))).toEqual([
      { ok: true, warning: true, text: `bot work/sibling: runs on its last working settings: its model as configured is wrong: ${reason}` },
    ]);
    expect(findings.every((finding) => finding.ok)).toBe(true); // what `house doctor` exits 0 on
  } finally {
    await daemon.stop(true);
  }
});

test("what the daemon says of a paused workspace, and why; its bots are not named one by one", () => {
  const status = {
    workspacesHeld: [{ house: "home", reason: "an owner on telegram: '@vera' is not a Telegram user id" }],
    unavailable: [{ house: "home", pet: "cat", needs: "workspace" as const, reason: "an owner on telegram: '@vera' is not a Telegram user id" }],
  };
  expect(heldFindings(status)).toEqual([{ ok: false, text: "workspace home is paused: an owner on telegram: '@vera' is not a Telegram user id. Its bots wait; fix it and it starts." }]);
  expect(placementFindings(status)).toEqual([]);
});

test("parked data is a warning, each entry by its folder; a parked folder that cannot be read fails, since an export refuses then", async () => {
  const { paths, config, check } = await setup(healthy);
  await house(config);
  const restore = join(paths.stateDir, "parked", "20261103T221507Z-ab12");
  mkdirSync(join(restore, "volumes"), { recursive: true });
  writeFileSync(join(restore, "volumes", "x.tar"), "x");
  writeFileSync(join(restore, "parked.json"), JSON.stringify({ archive: { created: "2026-11-03T22:15:07.000Z", household: "0.17.0" }, parkedAt: "2026-11-03T22:15:07.000Z", entries: [{ name: "volumes", label: "bot homes no restored bot has", reason: "unclaimed", files: ["x.tar"] }] }));
  mkdirSync(join(paths.stateDir, "parked", "broken"));
  const parked = (await check()).filter((finding) => finding.text.startsWith("parked"));
  expect(parked).toEqual([
    { ok: true, warning: true, text: `parked: bot homes no restored bot has, 1 file(s) from the backup made 2026-11-03T22:15:07.000Z by Household 0.17.0, in ${join(restore, "volumes")}: nothing in the restored Household names it` },
    { ok: false, text: `parked data in ${join(paths.stateDir, "parked", "broken")} cannot be read (it has no plain parked.json): an export refuses until it is fixed or moved out of ${join(paths.stateDir, "parked")}` },
  ]);
});

test("a feature that is an installed plugin's switch: known while the config wants it on, said to be its switch while it is off", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  await config.setHouseFeatures("work", { features: { notes: true, mail: true, teleport: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["notes", "mail", "teleport"]);
  const own = (id: string, label: string, extra: Record<string, unknown> = {}) => ({ name: `household-plugin-${id}`, version: "1.0.0", type: "module", engines: { household: ">=0.0.0" }, household: { id, label, description: label, entry: { daemon: "./daemon.ts" }, grants: [], provides: { switch: { label, description: label, default: true } }, ...extra } });
  // A local plugin's copy in the state dir (its manifest read, no code run), off; a bundled one, on by default.
  mkdirSync(join(paths.stateDir, "plugins", "notes"), { recursive: true });
  writeFileSync(join(paths.stateDir, "plugins", "notes", "package.json"), JSON.stringify(own("notes", "Notes")));
  const bundled = [{ manifest: own("mail", "Mail", { defaultEnabled: true }), load: async () => ({}) }];
  const findings = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb, bundled });
  const features = findings.filter((finding) => finding.warning && finding.text.includes("feature")).map((finding) => finding.text);
  expect(features).toEqual([
    "workspace work: feature 'notes' is plugin Notes's switch; the plugin is off: it is kept as written, and applies once the plugin is on",
    "workspace work: feature 'teleport' is none this Household has (one removed, or the config is from a newer Household): it is kept as written, and ignored",
  ]);
});

test("the bundled plugins' switches as v0.21.0's `house features` wrote them (memory: true): known while on, said to be the plugin's while off", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  await config.setHouseFeatures("work", { features: { memory: true, httpChannels: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } }, ["memory", "httpChannels"]);
  const featureWarnings = async () => (await doctor({ paths, config, agents: knownAgents(), run: healthy, msb })).filter((finding) => finding.warning && finding.text.includes("feature")).map((finding) => finding.text);
  expect(await featureWarnings()).toEqual([]);
  writeFileSync(paths.configFile, `plugins:\n  memory:\n    enabled: false\n${await Bun.file(paths.configFile).text()}`);
  chmodSync(paths.configFile, 0o600);
  expect(await featureWarnings()).toEqual(["workspace work: feature 'memory' is plugin Memory's switch; the plugin is off: it is kept as written, and applies once the plugin is on"]);
});

test("an HTTP endpoint with no daemon to ask: read as the bundled HTTP channel plugin reads it while the config wants it on; off, it and its owner are said to need it", async () => {
  const { paths, config, check } = await setup(healthy);
  await house(config);
  const endpoint = `      - {kind: http-endpoint, name: HomePod, token: "s3cret-endpoint-token-0123", chat: homepod, port: 8790, replyText: "Got it.", pets: [sibling]}\n`;
  const written = (await Bun.file(paths.configFile).text()).replace("    channels:\n", `    channels:\n${endpoint}`).replace("        telegram:", "        http: [homepod]\n        telegram:");
  writeFileSync(paths.configFile, written);
  chmodSync(paths.configFile, 0o600);
  const warnings = async () => (await check()).filter((finding) => finding.warning || !finding.ok).map((finding) => finding.text).filter((text) => !text.startsWith("daemon:"));
  // On by default (no plugins section): its kind and platform are known, so nothing to say of them.
  expect(await warnings()).toEqual([]);
  // Read with its kind, its fields are checked as the daemon checks them: a port it refuses pauses the workspace.
  writeFileSync(paths.configFile, written.replace("port: 8790", "port: 99999"));
  expect((await warnings()).join("\n")).toContain("a port is 1 to 65535");
  writeFileSync(paths.configFile, `${written}plugins:\n  http-channel: {enabled: false}\n`);
  expect(await warnings()).toEqual([
    "workspace work: owner 1 is on platform 'http' of plugin HTTP channel, which is off: it is kept as written, and makes nobody an owner until the plugin is on",
    "channel HomePod of workspace work: unavailable: it needs plugin HTTP channel, which is off (Settings → Plugins, or `house plugin enable http-channel`); it stays in the config as it is, its history kept, and opens once the plugin is on",
  ]);
});

test("a word a plugin's section does not hold (a typo) is a warning naming it: the plugin works on, its channel and owner too", async () => {
  const { paths, config, check } = await setup(healthy);
  await house(config);
  const endpoint = `      - {kind: http-endpoint, name: HomePod, token: "s3cret-endpoint-token-0123", chat: homepod, port: 8790, replyText: "Got it.", pets: [sibling]}\n`;
  const written = (await Bun.file(paths.configFile).text()).replace("    channels:\n", `    channels:\n${endpoint}`).replace("        telegram:", "        http: [homepod]\n        telegram:");
  writeFileSync(paths.configFile, `${written}plugins:\n  http-channel: {enabld: true}\n`);
  chmodSync(paths.configFile, 0o600);
  const findings = (await check()).filter((finding) => finding.text.includes("HTTP channel"));
  expect(findings).toEqual([{ ok: true, warning: true, text: "plugin HTTP channel: its section in household.yaml has 'enabld', which Household does not read: only enabled and settings" }]);
});

test("a plugin not working is said so, with its problem, never 'off' with the enable command: its section unreadable here, or failed in the running daemon", async () => {
  const { paths, config, check } = await setup(healthy);
  await house(config);
  const endpoint = `      - {kind: http-endpoint, name: HomePod, token: "s3cret-endpoint-token-0123", chat: homepod, port: 8790, replyText: "Got it.", pets: [sibling]}\n`;
  const written = (await Bun.file(paths.configFile).text()).replace("    channels:\n", `    channels:\n${endpoint}`).replace("        telegram:", "        http: [homepod]\n        telegram:");
  const lines = async () => (await check()).map((finding) => finding.text).filter((text) => text.includes("HTTP channel"));
  // A section it cannot read (enabled not true or false): the plugin fails, as the daemon has it.
  writeFileSync(paths.configFile, `${written}plugins:\n  http-channel: {enabled: "yes"}\n`);
  chmodSync(paths.configFile, 0o600);
  const broken = "its enabled in household.yaml must be true or false";
  expect(await lines()).toEqual([
    `plugin HTTP channel: failed: ${broken}`,
    `workspace work: owner 1 is on platform 'http' of plugin HTTP channel, which is not working (${broken}): it is kept as written, and makes nobody an owner until the plugin is on`,
    `channel HomePod of workspace work: unavailable: it needs plugin HTTP channel, which is not working (${broken}); it stays in the config as it is, its history kept, and opens once the plugin is on`,
  ]);
  // Its section fine, but failed in the running daemon: its reason, from the daemon's status.
  writeFileSync(paths.configFile, written);
  chmodSync(paths.configFile, 0o600);
  const reason = "its settings in household.yaml: port must be a number";
  const control = await serveControl(paths.socket, { "/status": async () => ({ state: "running", subjects: [], pets: [], plugins: [{ id: "http-channel", label: "HTTP channel", state: "failed", reason }] }) });
  try {
    const said = await lines();
    expect(said).toContain(`workspace work: owner 1 is on platform 'http' of plugin HTTP channel, which is not working (${reason}): it is kept as written, and makes nobody an owner until the plugin is on`);
    expect(said).toContain(`channel HomePod of workspace work: unavailable: it needs plugin HTTP channel, which is not working (${reason}); it stays in the config as it is, its history kept, and opens once the plugin is on`);
    expect(said.filter((text) => text.includes("plugin enable") || text.includes("which is off"))).toEqual([]);
  } finally { await control.stop(); }
});

test("a bundled messenger plugin's doctor check of its own channels: static, told no secret, its line made plain and redacted, a failure its own", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  const room = `      - {kind: room-chat, name: Lobby, token: "room-secret-token-0001", chat: lobby, topic: tea, passphrase: "room-secret-pass-0001", pets: [sibling]}\n      - {kind: room-chat, name: Hall, token: "room-secret-token-0002", chat: hall, pets: [sibling]}\n      - {kind: room-chat, name: Attic, token: "room-secret-token-0003", chat: attic, pets: [sibling]}\n      - {kind: vault-chat, name: Vault, token: "room-secret-token-0004", chat: vault-secret-path-0001, pets: [sibling]}\n`;
  writeFileSync(paths.configFile, (await Bun.file(paths.configFile).text()).replace("    channels:\n", `    channels:\n${room}`).replace("        telegram:", "        room: [boss]\n        telegram:"));
  chmodSync(paths.configFile, 0o600);
  const told: unknown[] = [];
  const module = {
    describe: (lib: { z: typeof import("zod").z }) => ({ messenger: {
      platforms: [{ platform: "room", label: "Room", icon: { viewBox: "0 0 1 1", d: "" }, ownerId: { label: "Room user" }, valid: () => true }],
      kinds: [{
        spec: { kind: "room-chat", platform: "room", audience: "private", label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [{ key: "token", label: "Token", secret: true }, { key: "topic", label: "Topic" }, { key: "passphrase", label: "Passphrase", secret: true }] },
        schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string(), topic: lib.z.string().optional(), passphrase: lib.z.string().optional() }),
        doctor: (channel: { name: string; chat: string; workspace: string; fields: Record<string, unknown>; owners: { platform: string; id: string }[] }) => {
          told.push(channel);
          if (channel.chat === "hall") throw new Error("boom room-secret-token-0002");
          if (channel.chat === "attic") return Promise.reject(new Error("later, and failing")) as unknown as string;
          return `its room ${channel.chat} has no owner\nof yours (token room-secret-token-0001, ${"x".repeat(400)})`;
        },
      }, {
        // A kind whose chat is a secret (an endpoint's path, say): told as nothing, and redacted from what is said.
        spec: { kind: "vault-chat", platform: "room", audience: "private", label: "Vault", description: "A vault.", chat: { key: "chat", label: "Path", secret: true }, fields: [{ key: "token", label: "Token", secret: true }] },
        schema: lib.z.strictObject({ chat: lib.z.string(), token: lib.z.string() }),
        doctor: (channel: { chat: string }) => { told.push(channel); return `its path "${channel.chat}" is fine; was it vault-secret-path-0001?`; },
      }],
    } }),
    activate: () => undefined,
  };
  const manifest = { name: "household-plugin-rooms", version: "1.0.0", type: "module", household: { id: "rooms", label: "Rooms", description: "Rooms.", entry: { daemon: "./daemon.ts" }, grants: ["messenger"], provides: { platforms: ["room"], channelKinds: ["room-chat", "vault-chat"] }, defaultEnabled: true } };
  const findings = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb, bundled: [{ manifest, load: async () => module }] });
  const vault = findings.find((finding) => finding.text.startsWith("channel Vault of workspace work: "));
  expect(vault?.text).toBe('channel Vault of workspace work: its path "" is fine; was it [redacted]?');
  expect(told.at(-1)).toMatchObject({ chat: "" });
  const rooms = findings.filter((finding) => finding.text.startsWith("channel ") && finding.text.includes("of workspace work: ") && /Lobby|Hall|Attic/.test(finding.text));
  expect(rooms.map(({ ok, warning }) => [ok, warning])).toEqual([[true, true], [true, true], [true, true]]);
  const [lobby, hall, attic] = rooms.map((finding) => finding.text);
  // One plain line, the channel named by core, the secret taken out, cut short.
  expect(lobby!.startsWith("channel Lobby of workspace work: its room lobby has no owner of yours (token [redacted], xxx")).toBe(true);
  expect(lobby!.length).toBeLessThanOrEqual("channel Lobby of workspace work: ".length + 300);
  expect([hall, attic]).toEqual([
    "channel Hall of workspace work: plugin Rooms could not check it (its doctor check failed)",
    "channel Attic of workspace work: plugin Rooms could not check it (its doctor check must answer at once, with a line or nothing)",
  ]);
  // It was told no secret: its channels' names, chats and non-secret fields, and the owners on its own platform only.
  expect(told[0]).toEqual({ name: "Lobby", chat: "lobby", workspace: "work", fields: { topic: "tea" }, owners: [{ platform: "room", id: "boss" }] });
  expect(JSON.stringify(told)).not.toContain("room-secret-");
  expect(JSON.stringify([told, findings])).not.toContain("vault-secret-path");
  // The plugin off: its check is not run (its channels are said to need it instead).
  writeFileSync(paths.configFile, `${await Bun.file(paths.configFile).text()}plugins:\n  rooms: {enabled: false}\n`);
  const asked = told.length;
  const off = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb, bundled: [{ manifest, load: async () => module }] });
  expect(told.length).toBe(asked);
  expect(off.some((finding) => finding.text.includes("could not check it") || finding.text.includes("has no owner"))).toBe(false);
  expect(off.some((finding) => finding.text.startsWith("channel Lobby of workspace work: unavailable: it needs plugin Rooms"))).toBe(true);
  expect(JSON.stringify(findings)).not.toContain("room-secret-token");
});

test("a plugin's doctor check runs only while the plugin is on, whatever it described before", () => {
  let ran = 0;
  const kind = { spec: { kind: "room-chat", platform: "room", audience: "private" as const, label: "Room chat", description: "A room.", chat: { key: "chat", label: "Room" }, fields: [] }, schema: undefined as never, doctor: () => { ran++; return "say this"; } };
  const read = (on: boolean) => [{ id: "rooms", label: "Rooms", on, kinds: ["room-chat"], platforms: ["room"], switches: [], described: { messenger: { platforms: [], kinds: [kind] } } }];
  const houses = [{ name: "work", people: { owners: [] }, channels: [{ kind: "room-chat", token: "t", chat: "lobby", pets: [] }] }] as unknown as House[];
  expect(pluginDoctorFindings(read(false), houses, knownChannelKinds())).toEqual([]);
  expect(ran).toBe(0);
  expect(pluginDoctorFindings(read(true), houses, knownChannelKinds())).toEqual(["channel room-chat of workspace work: say this"]);
});

test("python3: the running Household's own (its path, or none found by it), never this command's labelled as it; this command's probe only with Household stopped or too old to say, said as such", async () => {
  const { paths, config } = await setup(healthy);
  await house(config);
  const line = (findings: { ok: boolean; text: string }[]) => findings.find((finding) => finding.text.startsWith("python3:"));
  const check = () => doctor({ paths, config, agents: knownAgents(), run: healthy, msb, which: () => "/opt/here/bin/python3" });
  // Household stopped: this command's own probe, said as such.
  expect(line(await check())).toEqual({ ok: true, text: "python3: ready (this command finds /opt/here/bin/python3) (skills, instructions, inbox files and plugins' programs)" });
  const serve = (python: unknown) => Bun.serve({ unix: paths.socket, fetch: () => Response.json({ result: { state: "running", pets: [], subjects: [], ...(python === undefined ? {} : { python }) } }) });
  // Running, on another PATH than this command's: its own path, not this command's.
  let daemon = serve("/usr/local/bin/python3");
  try { expect(line(await check())).toEqual({ ok: true, text: "python3: ready (/usr/local/bin/python3, as the running Household found it) (skills, instructions, inbox files and plugins' programs)" }); } finally { void daemon.stop(true); }
  // Running, none found by it though this command finds one: said as missing where it matters.
  daemon = serve(null);
  try { expect(line(await check())).toEqual({ ok: false, text: "python3: not found by the running Household: plugins' programs (Mail's mailbox checks) can't run until it is; it looks again at each run" }); } finally { void daemon.stop(true); }
  // Running but too old to say: this command's probe, said as this command's.
  daemon = serve(undefined);
  try { expect(line(await check())).toEqual({ ok: true, text: "python3: ready (this command finds /opt/here/bin/python3; the running Household doesn't say which one it uses) (skills, instructions, inbox files and plugins' programs)" }); } finally { void daemon.stop(true); }
});

test("doctor lists each harness's standard scout image (what scouts boot) after the harness images: pinned, unavailable, or a development checkout's", async () => {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  const config = new ConfigStore(paths.configFile, withBundledKinds, []);
  const D = (c: string) => `sha256:${c.repeat(64)}`;
  const pin = { ref: `ghcr.io/underwear/household-scout-claude-code-tmux@${D("8")}`, manifest: D("8"), config: D("9"), index: D("5"), parent: `ghcr.io/underwear/household-agent-claude-code-tmux@${D("3")}`, builtAt: "2026-12-30T10:00:00.000Z" };
  const inspected: string[] = [];
  const found = await doctor({
    paths, config, agents: knownAgents(), run: healthy,
    msb: async (args) => { if (args[0] === "image") inspected.push(args[2]!); return args[0] === "image" ? { ok: false, stdout: "", stderr: "" } : healthy([MSB, ...args]); },
    scoutImages: async (image) => (image.endsWith("claude-code-tmux") ? { kind: "pinned", pin } : { kind: "unavailable", reason: "release v1.0.0 has no standard scout image household-scout-codex-app-server for arm64" }),
  });
  const texts = found.map((finding) => finding.text);
  expect(texts).toContain(`standard scout image of claude-code-tmux: pinned ${D("8").slice(0, 19)}…, built 2026-12-30 on ${D("3").slice(0, 19)}…, not downloaded yet: downloaded and verified ahead of a run while some workspace has scouts on, or when a scout needs it (or now: \`house images pull\`)`);
  expect(found.find((finding) => finding.text.startsWith("standard scout image of codex-app-server"))).toEqual({ ok: false, text: "standard scout image of codex-app-server: release v1.0.0 has no standard scout image household-scout-codex-app-server for arm64" });
  // Only looked at: msb is asked to describe the pinned one, nothing is pulled.
  expect(inspected).toEqual([pin.ref]);
  // A development checkout's: listed too, said as such.
  const plain = await doctor({ paths, config, agents: knownAgents(), run: healthy, msb, scoutImages: async () => ({ kind: "build" }) });
  // QA m3: not ready until Docker builds it, said as a line to know (never a tick), and Docker looked at for it.
  const built = (harness: string) => ({ ok: true, warning: true as const, text: `standard scout image of ${harness}: not pinned in this development checkout, so it is built here with Docker on first use (or ahead of a run while some workspace has scouts on); until then it is not ready, and \`house images pull\` does not build it` });
  expect(plain.filter((finding) => finding.text.startsWith("standard scout image"))).toEqual([built("claude-code-tmux"), built("codex-app-server")]);
  expect(plain.find((finding) => finding.text.startsWith("docker:"))).toEqual({ ok: true, text: "docker: OrbStack, Docker 29.4.0" });
  // Docker not running, the harness images pinned (a checkout at a release tag): no scout can start, said; bots run, so
  // it is no failure.
  const noDocker: DoctorDeps["run"] = async (argv) => (argv[0] === "docker" ? { ok: false, stdout: "", stderr: "Cannot connect to the Docker daemon" } : healthy(argv));
  const harnessPinned = async () => ({ kind: "pinned" as const, pin: { ref: `ghcr.io/underwear/household-agent-x@${D("3")}`, manifest: D("3"), config: D("4"), index: D("0") } });
  const down = await doctor({ paths, config, agents: knownAgents(), run: noDocker, msb, images: harnessPinned, scoutImages: async () => ({ kind: "build" }) });
  expect(down.find((finding) => finding.text.startsWith("docker:"))).toEqual({ ok: true, warning: true, text: "docker: not reachable (Cannot connect to the Docker daemon): no scout can start until it runs, since this checkout builds the scout images here; start OrbStack (or Docker)" });
  // Every image pinned: Docker is not looked at.
  const pinnedAll = await doctor({ paths, config, agents: knownAgents(), run: noDocker, msb, images: harnessPinned, scoutImages: async () => ({ kind: "pinned", pin }) });
  expect(pinnedAll.some((finding) => finding.text.startsWith("docker:"))).toBe(false);
});
