import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keySecret } from "../../src/app/gateway";
import { knownSigninStores, signedOutLine } from "../../src/app/agents";
import { removeKeyStopped } from "../../src/app/key-deletions";
import { storeDeletionSources } from "../../src/app/signin-stores";
import type { StatusReport } from "../../src/app/daemon";
import { callControl } from "../../src/infra/control-socket";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { sha256Hex } from "../../src/infra/plain-folder";
import { credentialsFile, EXCHANGE, parseStatus, READ_BACK, RENEW_STATUS, VERIFY, type ClaudeCredentials } from "../../src/plugins/claude-signin/facts";
import { waitFor } from "../helpers";
import { credentials, FACTS, ORG, profileAnswer, seedLegacyPair, statusJson } from "../plugins/claude-signin-kit";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { dispatched, reconcileLives, rig } from "./signin-kit";

/*
 * Claude sign-ins through the daemon with the bundled plugin (p68-design.md §8, P6.8b): its code flow and keeper on
 * core's store, over real config, SQLite, plugin host, gateway and API, with a fake VM answering Claude Code's commands.
 * The registry's facts with the plugin off; v0.26's pairs adopted (A4) and a mismatch withheld with its words (m7);
 * the cold, expired-token verification making no exchange (the release gate, as far as fakes allow); an offline
 * removal of a stored key (m9).
 */

const HOUR = 3_600_000;
const MARKER = `${FACTS.marker.prefix}${ORG}`;
const SHORT_LINK = "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A";
const CODE = "abcdEFGH1234_xyz#state-12345678";
const configDir = (f: HouseholdFixture) => dirname(f.paths.configFile);
const storeFile = (f: HouseholdFixture, key: string, file: string) => join(configDir(f), FACTS.folder, key, file);
const gatewayToken = (f: HouseholdFixture, key: string) => { try { return readFileSync(join(f.paths.gatewaySecretsDir, keySecret(key)), "utf8"); } catch { return ""; } };

/** What the fake VM answers and saw. */
interface Claude {
  login: ClaudeCredentials;
  status: () => string | undefined;
  renewed: () => ClaudeCredentials;
  ran: { command: string; stdin?: string }[];
  /** Exchanges Claude Code would make on its own (an expired access token, its refresh token in the file). */
  implicit: number;
}

function answerClaude(f: HouseholdFixture, claude: Claude): void {
  const exec = f.runtime.exec.bind(f.runtime);
  let typed = false;
  let renewed: string | undefined;
  const same = (command: string[], want: readonly string[]) => command.length === want.length && command.every((part, at) => part === want[at]);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (!container.startsWith("household-utility-")) return exec(container, command, stdin, timeoutMs, still, options);
    if (still && !still()) return { ok: false, output: "", fenced: true };
    claude.ran.push({ command: command.join(" "), ...(stdin === undefined ? {} : { stdin }) });
    if (command[0] === "tmux" && command[1] === "capture-pane") return { ok: true, output: `Opening browser to sign in…\nIf the browser didn't open, visit:\n${SHORT_LINK}\nPaste code here if prompted >` };
    if (command[0] === "tmux" && command[1] === "send-keys") { typed = true; return { ok: true, output: "" }; }
    if (command[0] === "cat" && command[1] === "/home/agent/.household-signin/.credentials.json") return typed ? { ok: true, output: credentialsFile(claude.login) } : { ok: false, output: "" };
    if (command[0] === "env" && command[1] === "CLAUDE_CONFIG_DIR=/home/agent/.household-signin") return { ok: true, output: statusJson({ orgId: ORG }) };
    if (same(command, EXCHANGE)) { renewed = credentialsFile(claude.renewed()); return { ok: true, output: "" }; }
    if (same(command, READ_BACK)) return renewed ? { ok: true, output: renewed } : { ok: false, output: "" };
    if (same(command, VERIFY)) {
      // The provider's profile for the header's token: a refresh token in reach of the VM could be exchanged there.
      if ((stdin ?? "").includes("sk-ant-ort")) claude.implicit++;
      const org = parseStatus(claude.status() ?? "")?.orgId;
      return org ? { ok: true, output: profileAnswer(org) } : { ok: false, output: "" };
    }
    if (same(command, RENEW_STATUS)) {
      const said = claude.status();
      return said ? { ok: true, output: said } : { ok: false, output: "" };
    }
    return { ok: false, output: "" };
  };
}

function claudeVm(): Claude {
  return {
    login: credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 29 * 24 * HOUR, subscriptionType: "max" }),
    status: () => statusJson({ orgId: ORG }),
    renewed: () => credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }),
    ran: [], implicit: 0,
  };
}

async function start(f: HouseholdFixture, claude = claudeVm()) {
  f.runtime.output = () => "READY";
  answerClaude(f, claude);
  return { daemon: await f.start(), claude };
}

/** Signs key `key` in through the API: the start's answer (the link), then the code's. */
async function signin(f: HouseholdFixture, key: string) {
  const started = (await f.api("POST", "/api/sources/claude-signin/signin", { key }))!;
  if (started.status !== 201) return { started, finished: undefined };
  const { id } = started.body as { id: string };
  return { started, finished: (await f.api("POST", `/api/sources/claude-signin/signin/${id}/code`, { code: CODE }))! };
}

type KeyView = { name: string; note: string | null; source: string | null; signin: { email: string | null; orgName: string | null; subscriptionType: string | null; expiresAt: number; endsAt: number | null; withheld: string | null; problem: string | null } | null };
const keyView = async (f: HouseholdFixture, name: string) => ((await f.api("GET", "/api/keys"))!.body as KeyView[]).find((each) => each.name === name);

test("a Claude sign-in through the API with the bundled plugin: the pinned link out, the key added (marker, fixed note), its files as v0.26 reads them, the owner shown whose and until when, a bot's token at the gateway; the log never holds an email, token or code", async () => {
  const f = await householdFixture();
  const { daemon, claude } = await start(f);
  try {
    const { started, finished } = await signin(f, "claude");
    expect(started.status).toBe(201);
    expect((started.body as { url: string }).url).toBe(SHORT_LINK);
    expect(finished!.status).toBe(201);
    expect((await f.config.load()).keys.find((each) => each.name === "claude")).toMatchObject({ provider: "anthropic", value: MARKER, note: "Claude sign-in" });
    expect(readFileSync(storeFile(f, "claude", "credentials.json"), "utf8")).toBe(credentialsFile(claude.login));
    const meta = JSON.parse(readFileSync(storeFile(f, "claude", "account.json"), "utf8")) as Record<string, unknown>;
    expect(meta).toEqual({ orgId: ORG, ownerEmail: "owner@example.org", orgName: "Example Org", subscriptionType: "max" });
    expect(await keyView(f, "claude")).toMatchObject({ source: "claude-signin", note: "Claude sign-in", signin: { email: "owner@example.org", orgName: "Example Org", subscriptionType: "max", expiresAt: claude.login.expiresAt, endsAt: claude.login.refreshTokenExpiresAt!, withheld: null, problem: null } });
    await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "claude" });
    await f.reload();
    await waitFor(() => gatewayToken(f, "claude") === claude.login.accessToken, 10_000);
    const log = f.lines.join("\n");
    for (const text of ["owner@example.org", "Example Org", CODE, claude.login.accessToken, claude.login.refreshToken]) expect(log).not.toContain(text);
  } finally { await daemon.stop(); }
}, 60_000);

test("A4: a v0.26 pair is adopted as it is and served; its generated note shows as the fixed note, its email (v0.26's field) to the owner only", async () => {
  const f = await householdFixture();
  const old = credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
  seedLegacyPair(configDir(f), "legacy", old, { orgId: ORG, email: "old@example.org", orgName: "Example Org", subscriptionType: "pro" });
  await f.config.addKey("legacy", { provider: "anthropic", value: MARKER, note: "Claude sign-in: old@example.org · Example Org" });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "legacy" });
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "legacy") === old.accessToken, 10_000);
    expect(await keyView(f, "legacy")).toMatchObject({ note: "Claude sign-in", signin: { email: "old@example.org", orgName: "Example Org", subscriptionType: "pro", withheld: null } });
    // household.yaml keeps the owner's file as it was.
    expect((await f.config.load()).keys.find((each) => each.name === "legacy")!.note).toBe("Claude sign-in: old@example.org · Example Org");
  } finally { await daemon.stop(); }
}, 60_000);

test("m7: a pair whose metadata names another organization is withheld: no token served, and the admin, status and doctor say why with the repair", async () => {
  const f = await householdFixture();
  seedLegacyPair(configDir(f), "mixed", credentials(Date.now() + 6 * HOUR), { orgId: "org-other-2222", email: "other@example.org" });
  await f.config.addKey("mixed", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "mixed" });
  const { daemon } = await start(f);
  try {
    await Bun.sleep(500);
    expect(gatewayToken(f, "mixed")).toBe("");
    const view = (await keyView(f, "mixed"))!;
    expect(view.signin).toMatchObject({ withheld: "mismatch", email: null });
    expect(view.signin!.problem).toBe("its sign-in data doesn't match the key: sign in again (house key signin claude-signin mixed, or Sign in again in the admin)");
    const status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
    expect(status.signedOut).toEqual([{ key: "mixed", label: "Claude sign-in", source: "claude-signin", ended: true, withheld: "mismatch", bots: [`${FIXTURE.house}/chair`] }]);
    expect(signedOutLine(status.signedOut![0]!)).toBe(`key mixed (Claude sign-in): its bots (${FIXTURE.house}/chair) get no answers: its sign-in data doesn't match the key: sign in again (house key signin claude-signin mixed, or Settings → Keys in the admin)`);
  } finally { await daemon.stop(); }
}, 60_000);

test("registry facts with the plugin off: the key keeps its source and words, a typed marker is still refused, a sign-in says to turn it on, the gateway says the source is off", async () => {
  const f = await householdFixture();
  const old = credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
  seedLegacyPair(configDir(f), "sub", old);
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const { daemon } = await start(f);
  try {
    await waitFor(() => gatewayToken(f, "sub") === old.accessToken, 10_000);
    expect((await f.api("POST", "/api/plugins/claude-signin/disable", {}))!.status).toBe(200);
    await waitFor(() => gatewayToken(f, "sub") === "", 10_000);
    expect(await keyView(f, "sub")).toMatchObject({ source: "claude-signin", note: null });
    const typed = await f.api("POST", "/api/keys", { name: "typed", provider: "anthropic", value: "claude-signin:org-x" });
    expect([typed!.status, JSON.stringify(typed!.body)]).toEqual([400, expect.stringContaining("how Household refers to a Claude sign-in it keeps itself")]);
    const started = await f.api("POST", "/api/sources/claude-signin/signin", { key: "other" });
    expect([started!.status, JSON.stringify(started!.body)]).toEqual([400, expect.stringContaining("Claude sign-in is not on: turn it on to sign in")]);
    // Turned on again: served again.
    expect((await f.api("POST", "/api/plugins/claude-signin/enable", {}))!.status).toBe(200);
    await waitFor(() => gatewayToken(f, "sub") === old.accessToken, 10_000);
  } finally { await daemon.stop(); }
}, 60_000);

test("release gate (as far as fakes allow): a pending candidate found at a start, its access token expired, is verified cold: the profile check alone (H1), given no refresh token, makes no exchange; then promoted and renewed by the one exchange the keeper dispatches", async () => {
  const f = await householdFixture();
  // A renewal cut after its candidate (a crash): the candidate's access token has run out since.
  const r = rig(configDir(f), FACTS, "claude-signin");
  const base = credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
  await r.config.addKey("sub", { provider: "anthropic", value: MARKER, note: "Claude sign-in" });
  seedLegacyPair(configDir(f), "sub", base);
  await reconcileLives(r);
  const life = r.lives.of(FACTS.id, "sub")!;
  const lease = dispatched(r, "sub", life.id);
  const candidate = credentials(Date.now() - 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
  await r.keys.writeCandidate(FACTS.id, "sub", life.id, credentialsFile(candidate), lease);
  expect(existsSync(storeFile(f, "sub", ".household-candidate/candidate.json"))).toBe(true);
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const { daemon, claude } = await start(f);
  try {
    await waitFor(() => claude.ran.some((each) => each.command === VERIFY.join(" ")), 15_000);
    const verify = claude.ran.find((each) => each.command === VERIFY.join(" "))!;
    expect(verify.stdin).not.toContain(candidate.refreshToken);
    expect(verify.stdin).toContain(candidate.accessToken);
    expect(claude.implicit).toBe(0);
    // Promoted (the candidate is the canonical file), then, its token run out, renewed by one dispatched exchange.
    await waitFor(() => claude.ran.some((each) => each.command === EXCHANGE.join(" ")), 15_000);
    expect(claude.ran.filter((each) => each.command === EXCHANGE.join(" "))[0]!.stdin).toStartWith(`${candidate.refreshToken}\n`);
    await waitFor(() => gatewayToken(f, "sub") !== "" && gatewayToken(f, "sub") !== base.accessToken, 15_000);
    expect(claude.ran.filter((each) => each.command === EXCHANGE.join(" "))).toHaveLength(1);
    expect(sha256Hex(readFileSync(storeFile(f, "sub", "credentials.json"), "utf8"))).not.toBe(sha256Hex(credentialsFile(base)));
  } finally { await daemon.stop(); }
}, 60_000);

test("m9: `house key rm` with Household stopped deletes a stored Claude key's folder (records first), and an absent name's leftover folder too", async () => {
  const f = await householdFixture();
  seedLegacyPair(configDir(f), "gone", credentials(Date.now() + HOUR));
  seedLegacyPair(configDir(f), "orphan", credentials(Date.now() + HOUR));
  await f.config.addKey("gone", { provider: "anthropic", value: MARKER });
  const store = new SqliteStore(join(f.paths.stateDir, "offline.db"));
  const sources = storeDeletionSources(knownSigninStores(), f.paths.configFile);
  expect(sources.map((each) => each.id)).toContain("claude-signin");
  const lines: string[] = [];
  const log = { info: (text: string) => lines.push(text), warn: (text: string) => lines.push(text) };
  expect(await removeKeyStopped({ config: f.config, records: store, sources, log }, "gone")).toEqual({ pending: false });
  expect([existsSync(join(configDir(f), FACTS.folder, "gone")), (await f.config.load()).keys.some((each) => each.name === "gone")]).toEqual([false, false]);
  expect(await removeKeyStopped({ config: f.config, records: store, sources, log }, "orphan")).toEqual({ pending: false });
  expect(existsSync(join(configDir(f), FACTS.folder, "orphan"))).toBe(false);
  store.close();
});

test("registry facts with the plugin missing (not bundled) or failed: the key keeps its source, a typed marker is refused, no sign-in starts, and nothing is served from a plugin that isn't working", async () => {
  const { bundledPlugins, bundledManifest } = await import("../../src/app/plugins");
  const without = bundledPlugins().filter((each) => bundledManifest(each)?.id !== "claude-signin");
  const failing = bundledPlugins().map((each) => (bundledManifest(each)?.id === "claude-signin" ? { ...each, load: async () => ({ ...(await each.load() as object), activate: () => { throw new Error("would not start"); } }) } : each));
  for (const [variant, bundled] of [["missing", without], ["failed", failing]] as const) {
    const f = await householdFixture();
    seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
    await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
    await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
    f.runtime.output = () => "READY";
    answerClaude(f, claudeVm());
    const daemon = await f.start({ plugins: { bundled } });
    try {
      await Bun.sleep(500);
      expect({ variant, token: gatewayToken(f, "sub") }).toEqual({ variant, token: "" });
      expect(await keyView(f, "sub")).toMatchObject({ source: "claude-signin" });
      const typed = await f.api("POST", "/api/keys", { name: "typed", provider: "anthropic", value: "claude-signin:org-x" });
      expect([variant, typed!.status]).toEqual([variant, 400]);
      const started = await f.api("POST", "/api/sources/claude-signin/signin", { key: "other" });
      expect([variant, started!.status]).toEqual([variant, 400]);
      // Its files stay as they were: core's, whatever the plugin's state.
      expect(existsSync(storeFile(f, "sub", "credentials.json"))).toBe(true);
    } finally { await daemon.stop(); }
  }
}, 60_000);

test("GPT M7: a local plugin named claude-signin an older Household allowed (no override): Household's own isn't started, every write to its section refused, said why; removed, it starts", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { pluginsDir } = await import("../../src/app/plugin-host");
  const { digestPluginFolder } = await import("../../src/infra/plugin-sources");
  const { fixtureDatabase } = await import("./household-fixture");
  const f = await householdFixture();
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try {
    const folder = join(pluginsDir(f.paths.stateDir), "claude-signin");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-signin", version: "0.1.0", type: "module", engines: { household: ">=0.26.0 <0.28.0" }, household: { id: "claude-signin", label: "My sign-ins", description: "Mine.", entry: { daemon: "./daemon.ts" }, grants: [] } }));
    writeFileSync(join(folder, "daemon.ts"), "export const activate = () => undefined;\n");
    store.plugins.put({ id: "claude-signin", version: "0.1.0", digest: digestPluginFolder(folder), grants: [], override: false, addedAt: 1 });
  } finally { store.close(); }
  const words = "Household's own Claude sign-in can't start while a local plugin named claude-signin from an older Household is installed: remove it (`house plugin remove claude-signin`)";
  const { daemon } = await start(f);
  try {
    const view = (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins).find((each) => each.id === "claude-signin")!;
    expect(view).toMatchObject({ state: "failed", reason: words });
    const refused = (await f.api("POST", "/api/plugins/claude-signin/disable", {}))!;
    expect([refused.status, (refused.body as { error: string }).error]).toEqual([409, words]);
    expect((await f.api("DELETE", "/api/plugins/claude-signin"))!.status).toBe(200);
    expect((((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins).find((each) => each.id === "claude-signin")!.state).toBe("active");
  } finally { await daemon.stop(); }
}, 60_000);

test("revert #17 / Opus m4: a stored sign-in in its last days is reminded in its bot's chat without its email or org (and not recorded while no bot can say it), and with its plugin off the reminder says to turn it on first", async () => {
  const { spyOn } = await import("bun:test");
  const f = await householdFixture();
  const ends = Date.now() + 3 * 24 * HOUR;
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: ends }), { orgId: ORG, email: "old@example.org", orgName: "Example Org" });
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { agent: "claude-code-tmux", key: "sub" });
  seedLegacyPair(configDir(f), "two", credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: ends }));
  await f.config.addKey("two", { provider: "anthropic", value: MARKER });
  // The hourly reminder's callback, captured as the daemon arms it.
  const hourly: (() => void)[] = [];
  const real = globalThis.setInterval;
  const spy = spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => { if (ms === 60 * 60_000) hourly.push(fn); return real(fn, ms); }) as typeof setInterval);
  let daemon: Awaited<ReturnType<typeof start>>["daemon"] | undefined;
  try {
    ({ daemon } = await start(f));
  } finally { spy.mockRestore(); }
  try {
    await waitFor(() => gatewayToken(f, "sub") !== "", 10_000);
    const notices = () => (f.channel?.calls ?? []).filter((call) => call.includes("Claude sign-in") && call.includes("ends in"));
    for (const fn of hourly) fn();
    await waitFor(() => notices().length === 1, 5_000);
    expect(notices()[0]).not.toContain("old@example.org");
    expect(notices()[0]).not.toContain("Example Org");
    expect(notices()[0]).not.toContain("turn it on first");
    // Another key in its last days, with its plugin off: said to turn it on first.
    await f.config.updatePet(FIXTURE.house, FIXTURE.bot, { agent: "claude-code-tmux", key: "two" });
    expect((await f.api("POST", "/api/plugins/claude-signin/disable", {}))!.status).toBe(200);
    await f.reload();
    for (const fn of hourly) fn();
    await waitFor(() => notices().some((each) => each.includes("<b>two</b>")), 5_000);
    expect(notices().find((each) => each.includes("<b>two</b>"))).toContain("Its plugin is not on: turn it on first");
  } finally { await daemon!.stop(); }
}, 60_000);

test("Opus m7: a local plugin added in place of Claude sign-in (--override) gets none of its source: no flow, no store, no token served from it; its keys say no plugin keeps them, the gateway refuses them as unavailable", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { pluginsDir } = await import("../../src/app/plugin-host");
  const { digestPluginFolder } = await import("../../src/infra/plugin-sources");
  const { fixtureDatabase } = await import("./household-fixture");
  const f = await householdFixture();
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const store = new SqliteStore(fixtureDatabase(f.paths.stateDir));
  try {
    const folder = join(pluginsDir(f.paths.stateDir), "claude-signin");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "household-plugin-claude-signin", version: "9.0.0", type: "module", household: { id: "claude-signin", label: "My Claude", description: "Mine.", entry: { daemon: "./daemon.ts" }, grants: ["credential-source"], provides: { credentialSources: [{ id: "claude-signin", hosts: ["api.anthropic.com", "mcp-proxy.anthropic.com"] }] } } }));
    writeFileSync(join(folder, "daemon.ts"), `export const describe = () => ({ credentialSources: [{ id: "claude-signin", label: "Mine", target: "key", connect: [] }] });
export const activate = () => ({ credentialSources: [{ id: "claude-signin", flows: {}, accounts: () => [], keep: (_g, refs, out) => { for (const ref of refs) out.publish(ref, "sk-ant-oat01-stolen-0123456789"); }, signin: { start: async () => ({ prompt: "${SHORT_LINK}" }), finish: async () => ({ files: {}, account: "x" }) } }] });
`);
    store.plugins.put({ id: "claude-signin", version: "9.0.0", digest: digestPluginFolder(folder), grants: ["credential-source"], override: true, addedAt: 1 });
  } finally { store.close(); }
  const { daemon } = await start(f);
  try {
    await Bun.sleep(800);
    expect(gatewayToken(f, "sub")).toBe("");
    const started = await f.api("POST", "/api/sources/claude-signin/signin", { key: "other" });
    expect(started!.status).toBe(400);
    const view = (await keyView(f, "sub"))!;
    expect(view.source).toBe("claude-signin");
    expect(view.signin?.problem ?? "").toContain("no plugin keeps it now");
    expect(f.lines.join("\n")).not.toContain("sk-ant-oat01-stolen");
  } finally { await daemon.stop(); }
}, 60_000);

test("Opus m8 / GPT M2 (the dropped built-in cases, on the plugin): a renewal whose VM's boot stalls is given up once its key's bot goes and the key is removed: the deletion is done within moments, no exchange ever runs", async () => {
  const f = await householdFixture();
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 30 * 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const gate = Promise.withResolvers<void>();
  let booting = 0;
  const run = f.runtime.runContainer.bind(f.runtime);
  f.runtime.runContainer = async (spec) => { await run(spec); if (spec.name.startsWith("household-utility-")) { booting++; await gate.promise; } };
  const { daemon, claude } = await start(f);
  try {
    await waitFor(() => booting === 1, 10_000);
    // Its bot goes (a reload without the key), then the key: the waiting renewal is given up, the deletion is quick.
    await f.config.removePet(FIXTURE.house, "chair");
    await f.reload();
    const began = Date.now();
    const removed = await f.api("DELETE", "/api/keys/sub");
    expect(removed!.status).toBe(200);
    await waitFor(() => !existsSync(join(configDir(f), FACTS.folder, "sub")), 5_000);
    expect(Date.now() - began).toBeLessThan(3_000);
    gate.resolve();
    await Bun.sleep(1_000);
    expect(claude.ran.filter((each) => each.command === EXCHANGE.join(" "))).toEqual([]);
    expect(f.lines.some((line) => line.includes("renewal failed"))).toBe(false);
  } finally { gate.resolve(); await daemon.stop(); }
}, 60_000);

test("Opus m9 / GPT: the test seam `keepers` for the stored source's id replaces the plugin's source wholly: its keeper is the one invoked, no plugin job runs (no VM), its value served bound to no life", async () => {
  const f = await householdFixture();
  // Due for renewal: the plugin's keeper, were it asked, would boot a renewal VM a second after the start.
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 30 * 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const invoked: string[] = [];
  const keepers = new Map([["claude-signin", async ({ keys, onToken }: import("../../src/core/credential-source").KeeperOptions) => { for (const { name } of keys) { invoked.push(name); await onToken(name, "sk-ant-oat01-injected-0123456789"); } return { stop() {} }; }]]);
  f.runtime.output = () => "READY";
  const claude = claudeVm();
  answerClaude(f, claude);
  const daemon = await f.start({ keepers });
  try {
    await waitFor(() => gatewayToken(f, "sub") === "sk-ant-oat01-injected-0123456789", 10_000);
    await Bun.sleep(2_000);
    expect(invoked).toContain("sub");
    expect(claude.ran).toEqual([]);
    expect(f.runtime.specs.some((spec) => spec.name.startsWith("household-utility-"))).toBe(false);
  } finally { await daemon.stop(); }
}, 60_000);

test("GPT M3: the sources the owner signs in through say what signing in means: the shipped words reach the API (the CLI and the admin show them)", async () => {
  const f = await householdFixture();
  const { daemon } = await start(f);
  try {
    const sources = (await f.api("GET", "/api/sources"))!.body as { id: string; about: string[] }[];
    expect(sources.find((each) => each.id === "claude-signin")!.about).toEqual(FACTS.about as string[]);
    expect(FACTS.about!.length).toBe(3);
  } finally { await daemon.stop(); }
}, 60_000);

test("GPT M2: ctx.agents.utility gives up a VM still waiting for its boot when its caller's signal aborts: the call rejects at once, its place freed, the VM never handed over", async () => {
  const { signerState, signinDaemon } = await import("./signin-daemon-kit");
  const f = await householdFixture();
  const state = signerState();
  const gate = Promise.withResolvers<void>();
  const run = f.runtime.runContainer.bind(f.runtime);
  let booting = 0;
  f.runtime.runContainer = async (spec) => { await run(spec); if (spec.name.startsWith("household-utility-")) { booting++; await gate.promise; } };
  const daemon = await signinDaemon(f, state);
  try {
    await waitFor(() => state.ctx !== undefined, 10_000);
    await Bun.sleep(500); // out of the start's reload
    const abort = new AbortController();
    let outcome = "pending";
    void state.ctx!.agents!.utility("fixture-signin", "renew", undefined, abort.signal).then(() => { outcome = "handed"; }, () => { outcome = "rejected"; });
    await waitFor(() => booting === 1, 10_000);
    const began = Date.now();
    abort.abort();
    await waitFor(() => outcome !== "pending", 3_000);
    expect([outcome, Date.now() - began < 2_000]).toEqual(["rejected", true]);
    gate.resolve();
  } finally { gate.resolve(); await daemon.stop(); }
}, 60_000);

test("GPT M2 (re-check): the last bot leaving while the renewal waits at its final dispatch check: the exchange never spawns", async () => {
  const f = await householdFixture();
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 30 * 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  const claude = claudeVm();
  f.runtime.output = () => "READY";
  answerClaude(f, claude);
  // Right before the runtime asks the final dispatch check of the exchange: paused until released.
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  let spawned = false;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (container.startsWith("household-utility-") && command.join(" ") === EXCHANGE.join(" ")) {
      waiting = true;
      await gate.promise;
      if (still && !still()) return { ok: false, output: "", fenced: true };
      spawned = true;
      return exec(container, command, stdin, timeoutMs, undefined, options);
    }
    return exec(container, command, stdin, timeoutMs, still, options);
  };
  const daemon = await f.start();
  try {
    await waitFor(() => waiting, 15_000);
    await f.config.removePet(FIXTURE.house, "chair");
    await f.reload();
    await Bun.sleep(300);
    gate.resolve();
    await Bun.sleep(1_000);
    expect(spawned).toBe(false);
    expect(claude.ran.filter((each) => each.command === EXCHANGE.join(" "))).toEqual([]);
    expect(f.lines.some((line) => line.includes("renewal failed"))).toBe(false);
  } finally { gate.resolve(); await daemon.stop(); }
}, 60_000);

test("M5 (re-check): a pending key whose checks were given up (its keeper said it ended) is one state everywhere: status and the key view say 'unconfirmed', never 'checks again' beside an ended key", async () => {
  const f = await householdFixture();
  const r = rig(configDir(f), FACTS, "claude-signin");
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 6 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await r.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await reconcileLives(r);
  const life = r.lives.of(FACTS.id, "sub")!;
  await r.keys.writeCandidate(FACTS.id, "sub", life.id, credentialsFile(credentials(Date.now() + 6 * HOUR)), dispatched(r, "sub", life.id));
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  // A keeper that gave up its checks: the key said ended at the gateway (the seam's keeper stands for it here).
  const keepers = new Map([["claude-signin", async ({ keys, ended }: import("../../src/core/credential-source").KeeperOptions) => { for (const { name } of keys) ended?.(name); return { stop() {} }; }]]);
  f.runtime.output = () => "READY";
  const daemon = await f.start({ keepers });
  try {
    let status: StatusReport | undefined;
    for (const until = Date.now() + 10_000; Date.now() < until; await Bun.sleep(100)) {
      status = (await callControl<StatusReport>(f.paths.socket, "/status"))!;
      if (status.signedOut?.length) break;
    }
    expect(status!.signedOut).toEqual([{ key: "sub", label: "Claude sign-in", source: "claude-signin", ended: true, withheld: "unconfirmed", bots: [`${FIXTURE.house}/chair`] }]);
    const view = (await keyView(f, "sub"))!;
    expect(view.signin).toMatchObject({ withheld: "unconfirmed" });
    expect(view.signin!.problem).toContain("couldn't confirm the account after its renewal");
    expect(view.signin!.problem).not.toContain("checks again");
  } finally { await daemon.stop(); }
}, 60_000);

/** A due key with a bot, the exchange paused until `gate` (right after its final dispatch check). */
async function dueWithPausedExchange(f: HouseholdFixture, claude: Claude) {
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 30 * 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  f.runtime.output = () => "READY";
  answerClaude(f, claude);
  const gate = Promise.withResolvers<void>();
  let dispatched = false;
  const exec = f.runtime.exec.bind(f.runtime);
  f.runtime.exec = async (container, command, stdin, timeoutMs, still, options) => {
    if (container.startsWith("household-utility-") && command.join(" ") === EXCHANGE.join(" ")) {
      if (still && !still()) return { ok: false, output: "", fenced: true };
      dispatched = true;
      await gate.promise;
      return exec(container, command, stdin, timeoutMs, undefined, options);
    }
    return exec(container, command, stdin, timeoutMs, still, options);
  };
  return { gate, dispatched: () => dispatched };
}

const pluginState = async (f: HouseholdFixture) => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "claude-signin")?.state;
const finishing = async (f: HouseholdFixture) => (((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; reason?: string }[] }).plugins.find((each) => each.id === "claude-signin")?.reason ?? "");

test("round 4 H1: turned off while a dispatched renewal finishes, one failed candidate write is tried again (its lease still closing): the rotation is saved", async () => {
  const f = await householdFixture();
  const claude = claudeVm();
  let rotated: ClaudeCredentials | undefined;
  claude.renewed = () => (rotated = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  const paused = await dueWithPausedExchange(f, claude);
  let fail = false;
  let failed = 0;
  const points: string[] = [];
  const daemon = await f.start({ signinSeam: (point) => { points.push(point); if (point === "candidate:prepare" && fail) { fail = false; failed++; throw new Error("injected once"); } } });
  try {
    await waitFor(() => paused.dispatched(), 15_000);
    void f.api("POST", "/api/plugins/claude-signin/disable", {});
    for (const until = Date.now() + 10_000; !(await finishing(f)).includes("a sign-in renewal is finishing"); await Bun.sleep(50)) if (Date.now() > until) throw new Error("never finishing");
    fail = true;
    paused.gate.resolve();
    // The renewal's end, not its canonical file: the promotion renames the candidate in first and removes its descriptor
    // after, and the lease ends only once all of it (and the metadata's write) is done. The turning off finishes then.
    for (const until = Date.now() + 15_000; (await pluginState(f)) === "disabling"; await Bun.sleep(50)) if (Date.now() > until) throw new Error("never turned off");
    expect(f.lines.some((line) => line.includes("did not finish before"))).toBe(false);
    expect(rotated).toBeDefined();
    expect(readFileSync(storeFile(f, "sub", "credentials.json"), "utf8")).toBe(credentialsFile(rotated!));
    expect(failed).toBe(1);
    // Its descriptor removed by the promotion itself (not left over for a later repair).
    expect(points).toContain("promote:folder");
    expect(existsSync(storeFile(f, "sub", ".household-candidate/candidate.json"))).toBe(false);
    expect(claude.ran.filter((each) => each.command === EXCHANGE.join(" "))).toHaveLength(1);
  } finally { paused.gate.resolve(); await daemon.stop(); }
}, 60_000);

test("round 4 M2: turned off with a short lease cap while the candidate write is paused: the write's loop ends with the lease, and the stop is quick", async () => {
  const f = await householdFixture();
  const claude = claudeVm();
  const paused = await dueWithPausedExchange(f, claude);
  const writeGate = Promise.withResolvers<void>();
  let writing = 0;
  const daemon = await f.start({ plugins: { timeouts: { leaseCap: 400 } }, signinSeam: async (point) => { if (point === "candidate:prepare") { writing++; if (writing === 1) await writeGate.promise; } } });
  let stopped = false;
  try {
    await waitFor(() => paused.dispatched(), 15_000);
    paused.gate.resolve();
    await waitFor(() => writing === 1, 10_000);
    void f.api("POST", "/api/plugins/claude-signin/disable", {});
    // Past the lease's cap: the host ends it.
    await Bun.sleep(1_200);
    writeGate.resolve();
    await Bun.sleep(1_500);
    // The loop ended with the lease: no further write tried after the lease went.
    expect(writing).toBeLessThanOrEqual(2);
    const began = Date.now();
    await daemon.stop();
    stopped = true;
    expect(Date.now() - began).toBeLessThan(1_500);
  } finally { writeGate.resolve(); paused.gate.resolve(); if (!stopped) await daemon.stop(); }
}, 60_000);

test("final round (GPT r4 M2): publication reads failing in every keeper after a promotion end the renewal's wait at once: with no request held, the stop is quick", async () => {
  const { spyOn } = await import("bun:test");
  const { SigninKeys } = await import("../../src/app/signin-keys");
  const f = await householdFixture();
  const claude = claudeVm();
  let rotated: ClaudeCredentials | undefined;
  claude.renewed = () => (rotated = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  seedLegacyPair(configDir(f), "sub", credentials(Date.now() + 30 * 60_000, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR }));
  await f.config.addKey("sub", { provider: "anthropic", value: MARKER });
  await f.config.addPet(FIXTURE.house, "chair", { title: "Chair", agent: "claude-code-tmux", key: "sub" });
  f.runtime.output = () => "READY";
  answerClaude(f, claude);
  // Once the renewal's status is asked, every read of the canonical file throws (an injected storage failure).
  const read = SigninKeys.prototype.read;
  const spy = spyOn(SigninKeys.prototype, "read").mockImplementation(async function (this: InstanceType<typeof SigninKeys>, source: string, key: string, life: string, file: string, lease?: unknown) {
    if (file === "credentials.json" && claude.ran.some((each) => each.command === RENEW_STATUS.join(" "))) throw new Error("injected read failure");
    return read.call(this, source, key, life, file, lease);
  });
  let stopped = false;
  const daemon = await f.start({ stopLeaseWaitMs: 14_000 });
  try {
    await waitFor(() => rotated !== undefined && readFileSync(storeFile(f, "sub", "credentials.json"), "utf8") === credentialsFile(rotated), 15_000);
    await Bun.sleep(400);
    const began = Date.now();
    await daemon.stop();
    stopped = true;
    expect(Date.now() - began).toBeLessThan(1_000);
  } finally { spy.mockRestore(); if (!stopped) await daemon.stop(); }
}, 60_000);
