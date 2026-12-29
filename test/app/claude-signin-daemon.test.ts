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
import { credentialsFile, EXCHANGE, READ_BACK, RENEW_STATUS, VERIFY, type ClaudeCredentials } from "../../src/plugins/claude-signin/facts";
import { waitFor } from "../helpers";
import { credentials, FACTS, ORG, seedLegacyPair, statusJson } from "../plugins/claude-signin-kit";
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
    if (same(command, RENEW_STATUS) || same(command, VERIFY)) {
      if (same(command, VERIFY)) {
        const oauth = (JSON.parse(stdin ?? "{}") as { claudeAiOauth?: Partial<ClaudeCredentials> }).claudeAiOauth ?? {};
        if ((oauth.expiresAt ?? 0) <= Date.now() && typeof oauth.refreshToken === "string") claude.implicit++;
      }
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

test("release gate (as far as fakes allow): a pending candidate found at a start, its access token expired, is verified cold: the status check alone, given no refresh token, makes no exchange; then promoted and renewed by the one exchange the keeper dispatches", async () => {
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
