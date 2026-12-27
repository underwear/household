import type { SourceSummary } from "../../src/core/secret-sources";
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CHAT_MARKER } from "../../src/app/chat-mask";
import type { StatusReport } from "../../src/app/daemon";
import { sourceSecretFindings } from "../../src/app/doctor";
import type { Meter } from "../../src/app/host-network-plane";
import type { AgentEvent } from "../../src/core/agent-events";
import type { ChatPageView } from "../../src/core/chat-view";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { settleVault, vaultBundled, VaultService } from "../plugins/fixture-source";
import { FAKE_HARNESS, FIXTURE, fakeHarness, householdFixture } from "./household-fixture";

/*
 * A workspace secret whose value a plugin's credential source keeps, through the daemon (p4-design.md §5.2): the
 * source's token in the gateway's file and filled only by a managed rule on the hosts both name, the bot holding a
 * placeholder only, the marker nowhere, every value redacted; an account of another workspace never served (doctor
 * says so); turned off or failed, withdrawn at once; on again, a fresh value. And a personal token stored as a literal
 * secret beside it: the same file and the same rule, byte for byte, with the plugin on, off, failed and removed.
 */

const GH = "secret.work.gh";
const LITERAL = "ghp_personal-token-of-the-owner-0123456789";


/** Account `account` of the fixture's Vault as an owner chooses it (the workspace's revision, the account's version). */
async function chosen(f: Awaited<ReturnType<typeof householdFixture>>, account: string) {
  const [source] = (await f.api("GET", `/api/houses/${FIXTURE.house}/sources`))!.body as SourceSummary[];
  return { source: "vault", revision: source!.revision, account, version: source!.accounts.find((each) => each.id === account)?.version ?? "none" };
}

test("the daemon: a source's secret filled from its plugin, withdrawn when it is off or failed; a literal secret beside it never changes", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  // Its accounts as the fixture has them, settled as an add through Household leaves them.
  await settleVault(f.paths.database, service);
  // A source's secret through its own path (`from`): a marker typed as a value is refused (only Household writes one).
  const secret = async (name: string, value: string, hosts: string[]) => f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name, ...(value.startsWith("household-source:vault:") ? { from: await chosen(f, value.slice("household-source:vault:".length)) } : { value }), hosts, env: `${name.toUpperCase()}_TOKEN` });
  const dir = f.paths.gatewaySecretsDir;
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined);
  const rules = () => f.gateway.policy.keys?.find((each) => each.house === FIXTURE.house && each.pet === FIXTURE.bot)?.credentials ?? [];
  const literalRule = () => JSON.stringify(rules().filter((rule) => rule.secret === "secret.work.github"));
  const api = (method: "POST" | "GET", path: string) => f.api(method, path, method === "POST" ? {} : undefined);
  /** The literal secret's rules as Household has always made them: compared again with the plugin off, failed and removed. */
  let literal = "";
  try {
    // The owner's secrets, as the API adds them: one from the source, one naming another workspace's account (play's),
    // a literal personal token.
    expect((await secret("gh", "household-source:vault:acct-1", ["api.vault-fixture.com", "github.com"]))!.status).toBe(201);
    // Another workspace's account is refused on the way in; one saved in household.yaml by hand is still never served.
    const refused = await secret("stolen", "household-source:vault:acct-9", ["api.vault-fixture.com"]);
    expect([refused!.status, JSON.stringify(refused!.body)]).toEqual([400, expect.stringContaining("no Vault account acct-9 in workspace work")]);
    const typed = await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "typed", value: "household-source:vault:acct-1", hosts: ["api.vault-fixture.com"], env: "TYPED_TOKEN" });
    expect([typed!.status, JSON.stringify(typed!.body)]).toEqual([400, expect.stringContaining("only Household writes one")]);
    await f.config.addSecret(FIXTURE.house, "stolen", { hosts: ["api.vault-fixture.com"], env: "STOLEN_TOKEN" }, { from: { source: "vault", account: "acct-9" } });
    await f.reload();
    expect((await secret("github", LITERAL, ["api.github.com"]))!.status).toBe(201);
    // A source's value goes only in authorization or x-api-key: refused in any other header.
    const cookie = await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "jar", from: await chosen(f, "acct-1"), hosts: ["api.vault-fixture.com"], env: "JAR_TOKEN", header: "cookie" });
    expect([cookie!.status, JSON.stringify(cookie!.body)]).toEqual([400, expect.stringContaining("a secret whose value comes from a credential source goes in authorization or x-api-key only")]);
    await waitFor(() => file(GH)?.startsWith("vault-token-acct-1-") === true, 10_000);
    const first = file(GH)!;
    // Told what to keep: this workspace's secret, with its account; never the other workspace's.
    expect(service.refs).toEqual([{ target: "secret", house: FIXTURE.house, secret: "gh", account: "acct-1" }]);
    // Filled only by a managed rule, only on the host the source names too; on github.com (not its) the rule names a file
    // that is never written: the gateway refuses the placeholder there.
    expect(rules().filter((rule) => rule.match === "household-secret-gh")).toEqual([
      { target: { host: "api.vault-fixture.com", port: 443 }, header: "authorization", prefix: "", secret: GH, strip: [], match: "household-secret-gh", managed: true, binding: expect.any(String) },
      { target: { host: "github.com", port: 443 }, header: "authorization", prefix: "", secret: "unfilled.work.gh", strip: [], match: "household-secret-gh", managed: true, binding: expect.any(String) },
    ]);
    expect(file("unfilled.work.gh")).toBeUndefined();
    // The other workspace's account: no file, a rule that refuses its placeholder, and doctor says why.
    expect(file("secret.work.stolen")).toBeUndefined();
    expect(rules().filter((rule) => rule.secret === "secret.work.stolen")).toHaveLength(1);
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(sourceSecretFindings(status!)).toEqual([
      { ok: true, warning: true, text: "secret work/gh: Vault gives values only for api.vault-fixture.com, uploads.vault-fixture.com: it is not filled in on github.com" },
      { ok: true, warning: true, text: "secret work/stolen: it names an account of Vault that is not this workspace's: requests that carry it are refused" },
    ]);
    // The literal secret, as Household has always placed it.
    await waitFor(() => file("secret.work.github") === LITERAL, 10_000);
    literal = literalRule();
    expect(JSON.parse(literal)).toEqual([{ target: { host: "api.github.com", port: 443 }, header: "authorization", prefix: "", secret: "secret.work.github", strip: [], match: "household-secret-github" }]);
    // The marker is in no file of the gateway; nothing of the bot's VM holds the value or the marker (its variable
    // gets the placeholder at its next start, as for any secret).
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name), "utf8")).not.toContain("household-source:");
    const vm = JSON.stringify([...f.runtime.containers.values()]);
    expect(vm).not.toContain("vault-token");
    expect(vm).not.toContain("household-source:");
    // Redacted wherever Household writes.
    expect(daemon.redact(`the bot sent ${first}`)).toBe("the bot sent [redacted]");
    // A new value between reloads: its file at once.
    service.out.publish(service.refs[0]!, "vault-token-acct-1-rotated-0123456789");
    expect(file(GH)).toBe("vault-token-acct-1-rotated-0123456789");
    // Off: withdrawn at once; the literal secret as it was.
    expect((await api("POST", "/api/plugins/vault/disable"))!.status).toBe(200);
    expect(file(GH)).toBeUndefined();
    expect(file("secret.work.github")).toBe(LITERAL);
    expect(literalRule()).toBe(literal);
    // What its old run says now is ignored.
    service.out.publish(service.refs[0]!, "vault-token-after-off-0123456789");
    expect(file(GH)).toBeUndefined();
    // On again: a fresh value from its new run.
    expect((await api("POST", "/api/plugins/vault/enable"))!.status).toBe(200);
    await waitFor(() => file(GH)?.startsWith("vault-token-acct-1-") === true, 10_000);
    expect(file(GH)).not.toBe(first);
    // Failed (an error nothing handled from its code): withdrawn at once; the literal secret as it was.
    await daemon.strayError("vault", "abcd1234");
    // Its failure is handled on the reload queue, behind a reload a turn-off's finish may have asked for (p6-design.md
    // §4.7): withdrawn as it is handled.
    await waitFor(() => file(GH) === undefined, 5000);
    expect(file("secret.work.github")).toBe(LITERAL);
    await f.reload();
    expect(file("secret.work.github")).toBe(LITERAL);
    expect(literalRule()).toBe(literal);
    // Every value it published stays out of Household's lines.
    expect(JSON.stringify(f.lines)).not.toContain("vault-token");
  } finally { await daemon.stop(); }
  // Removed (a Household without the plugin): the literal secret as it was; the source's secret refused, never sent with the marker.
  const without = await f.start({ plugins: { bundled: [] } });
  try {
    await waitFor(() => rules().length > 0, 10_000);
    expect(file("secret.work.github")).toBe(LITERAL);
    expect(literalRule()).toBe(literal);
    expect(file(GH)).toBeUndefined();
    expect(rules().filter((rule) => rule.secret === GH).every((rule) => rule.managed === true)).toBe(true);
    const status = await callControl<StatusReport>(f.paths.socket, "/status");
    expect(status!.sourceSecrets).toContain("secret work/gh: it comes from credential source vault, which no plugin installed provides: requests that carry it are refused");
  } finally { await without.stop(); }
}, 60_000);

test("the daemon: the sources' files follow the gateway from the moment it applies, so a failure after that never strands a value a withdrawal can't find", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  // Its accounts as the fixture has them, settled as an add through Household leaves them.
  await settleVault(f.paths.database, service);
  const dir = f.paths.gatewaySecretsDir;
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined);
  const secret = async (name: string) => f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name, from: await chosen(f, "acct-1"), hosts: ["api.vault-fixture.com"], env: `${name.toUpperCase()}_TOKEN` });
  const gateway = f.gateway;
  const reconcile = gateway.reconcile.bind(gateway);
  try {
    expect((await secret("gh"))!.status).toBe(201);
    await waitFor(() => file(GH)?.startsWith("vault-token-acct-1-") === true, 10_000);
    // The next reload's gateway applies (its rules and files, a new secret's value among them), then the daemon fails
    // before the end of its publication; every reload after that fails before the gateway changes anything (no prune
    // takes the file away for the withdrawal).
    let applied = false;
    gateway.reconcile = async (...args: Parameters<typeof reconcile>) => {
      if (applied) throw new Error("the gateway is not reachable");
      const result = await reconcile(...args);
      applied = true;
      return { tokens: result.tokens, get subjects(): never { throw new Error("a failure after the gateway applied"); } };
    };
    await secret("gh2");
    await waitFor(() => applied && file("secret.work.gh2")?.startsWith("vault-token-acct-1-") === true, 10_000);
    const meter = (gateway as unknown as { meter: Meter }).meter;
    const outlook = (name: string) => meter.tokenComing!(name, new AbortController().signal);
    // Its source withdraws it: the file the gateway has goes at once.
    const ref = service.refs.find((each) => each.secret === "gh2")!;
    service.out.withdraw(ref);
    expect(file("secret.work.gh2")).toBeUndefined();
    // A new value, then the plugin turned off: withdrawn at once, and the gateway told its source isn't available.
    service.out.publish(ref, "vault-token-acct-1-again-0123456789");
    expect(file("secret.work.gh2")).toBe("vault-token-acct-1-again-0123456789");
    await f.api("POST", "/api/plugins/vault/disable", {});
    expect(file("secret.work.gh2")).toBeUndefined();
    expect(file(GH)).toBeUndefined();
    expect(outlook("secret.work.gh2")).toEqual({ ended: true });
  } finally {
    gateway.reconcile = reconcile;
    await daemon.stop();
  }
}, 60_000);

test("the daemon: a bot's words that echo a source's value are masked in its events and in the web chat, as a sign-in's token is", async () => {
  const service = new VaultService();
  const f = await householdFixture();
  // The bot's harness hands its events on as they come (the fixture's own gives none).
  f.agents.set(FAKE_HARNESS, { ...fakeHarness(), translate: (payload) => [payload as AgentEvent] });
  const daemon = await f.start({ plugins: { bundled: [vaultBundled(service)] } });
  // Its accounts as the fixture has them, settled as an add through Household leaves them.
  await settleVault(f.paths.database, service);
  const dir = f.paths.gatewaySecretsDir;
  const file = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : undefined);
  try {
    expect((await f.api("POST", `/api/houses/${FIXTURE.house}/secrets`, { name: "gh", from: await chosen(f, "acct-1"), hosts: ["api.vault-fixture.com"], env: "GH_TOKEN" }))!.status).toBe(201);
    await waitFor(() => file(GH)?.startsWith("vault-token-acct-1-") === true, 10_000);
    const value = file(GH)!;
    const secret = readFileSync(join(dir, "household-agent-api"), "utf8");
    const token = f.gateway.policy.tokens.find((entry) => entry.house === FIXTURE.house && entry.pet === FIXTURE.bot)!;
    const headers = { "x-household-secret": secret, "x-household-house": FIXTURE.house, "x-household-pet": FIXTURE.bot, "x-household-placement": token.placement!, "x-household-generation": token.sha256, "content-type": "application/json" };
    const report = async (event: object) => expect((await fetch(`${f.gateway.policy.agentApi}/events`, { method: "POST", headers, body: JSON.stringify(event) })).status).toBe(200);
    // A turn failed with the provider's words quoting part of the value: not a word of it is kept (the exact value alone
    // would be redacted by its mark; a part of it only when the bots' events know the value).
    await report({ kind: "turn-failed", error: `HTTP 401: the token ${value.slice(0, 22)}*** is not valid`, scope: "session" });
    await waitFor(() => f.lines.some((line) => line.includes("turn failed:")), 10_000);
    const failed = f.lines.filter((line) => line.includes("turn failed:")).join("\n");
    expect(failed).toContain("turn failed: The model provider refused the request (HTTP 401). Its message may have quoted part of a key, so it is not shown.");
    expect(failed).not.toContain(value.slice(0, 22));
    // Its words in the web chat quoting the value (a notification for its chat): the page shows them masked.
    await report({ kind: "notification", audience: "chat", text: `the bot read ${value} from its env` });
    const page = async () => ((await f.api("GET", `/api/houses/${FIXTURE.house}/pets/${FIXTURE.bot}/chat/messages`))!.body as ChatPageView).entries.filter((entry) => JSON.stringify(entry).includes("the bot read"));
    await waitFor(() => f.channels.get(`${FIXTURE.house}/web:admin`)!.calls.some((call) => call.includes("the bot read")), 10_000);
    const shown = JSON.stringify(await page());
    expect(shown).toContain(`the bot read ${CHAT_MARKER} from its env`);
    expect(shown).not.toContain(value);
  } finally { await daemon.stop(); }
}, 60_000);
