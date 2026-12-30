import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import signinPackage from "../../src/plugins/claude-signin/package.json" with { type: "json" };
import { STATUS_MS } from "../../src/plugins/claude-signin/keeper";
import { checkSignin, codeProblem, legacyGeneratedNote, pinnedLink, signinDisplay, signinFactsProblem, staticSource } from "../../src/core/signin-facts";
import { ClaudeSigninFlow, linkOf } from "../../src/plugins/claude-signin/flow";
import { credentialsFile, forVerification, metaFile, metaProblem, parseCredentials, parseProfile, parseStatus, PROFILE_URL, secretsOf, STATUS_MARK, strictObject, VERIFY } from "../../src/plugins/claude-signin/facts";
import { knownCredentialSources, knownSigninStores, shownKeyNote } from "../../src/app/agents";
import { bundledManifest, bundledPlugins } from "../../src/app/plugins";
import type { KeySigninAttempt } from "../../src/plugin-api";
import type { SourceReach } from "../../src/core/harness-contract";
import { credentials, FACTS, FakeClock, fakeContext, FakeStore, ORG, curlOutput, profileAnswer, profileJson, statusJson, vmScript } from "./claude-signin-kit";

/*
 * The Claude sign-in plugin's shipped facts and its code flow (p68-design.md §2.1, §2.3), ported from the built-in
 * source's suites: Claude Code's files and their byte formats, `claude auth status`, the code, the pinned link, the
 * commands, the words; the login in its VM, the code typed back, what it saved read back.
 */

const HOUR = 3_600_000;

test("the shipped facts are a source's (core's check), Claude's id, folder, files and marker; the registry adds the provider and its tokens' hosts", () => {
  expect(signinFactsProblem(FACTS)).toBeUndefined();
  expect(FACTS).toMatchObject({ id: "claude-signin", provider: "anthropic", folder: "claude-auth", canonical: "credentials.json", harnesses: ["claude-code-tmux"], hosts: ["api.anthropic.com", "mcp-proxy.anthropic.com"], note: "Claude sign-in", remindDays: 5 });
  expect(FACTS.files.map((file) => file.name)).toEqual(["credentials.json", "account.json"]);
  expect(FACTS.marker.prefix).toBe("claude-signin:");
  // Its manifest declares the same hosts and boots Claude Code's image for its VMs (the host's check: declaredAsShipped).
  const manifest = bundledManifest(bundledPlugins().find((each) => (each.manifest as { household: { id: string } }).household.id === "claude-signin")!)!;
  expect(manifest.provides.credentialSources).toEqual([{ id: "claude-signin", hosts: ["api.anthropic.com", "mcp-proxy.anthropic.com"], utility: { image: { harness: "claude-code-tmux" }, home: "/home/agent", hosts: ["platform.claude.com", "api.anthropic.com", "claude.ai", "claude.com"], env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" } } }]);
});

test("the static source every consumer reads, whatever the plugin's state: first among the sources, never started, its words and its store", () => {
  const sources = knownCredentialSources();
  expect(sources.map((source) => source.id)).toEqual(["claude-signin", "codex-chatgpt"]);
  const claude = sources[0]!;
  expect({ ...claude, marker: undefined }).toEqual({ ...staticSource(FACTS), marker: undefined });
  expect(claude).toMatchObject({ harness: "claude-code-tmux", provider: "anthropic", service: "Claude", connect: "code", remindDays: 5, stored: true, backup: { kind: "excluded", label: "Claude sign-in" } });
  expect(claude.start).toBeUndefined();
  expect(claude.setup).toMatchObject({ keyName: "claude", connectors: "claude.ai connectors" });
  expect(claude.marker.account("claude-signin:org-1")).toBe("org-1");
  expect(claude.marker.account("claude-signin:bad org")).toBeUndefined();
  expect(knownSigninStores().find((store) => store.source === "claude-signin")).toMatchObject({ plugin: "claude-signin", folder: "claude-auth", files: ["credentials.json", "account.json"] });
});

test("Claude Code's credentials file is read back as written (v0.26's byte format), and a bad one is refused without quoting it", () => {
  const creds = credentials(1_800_000_000_000, { refreshTokenExpiresAt: 1_802_000_000_000, subscriptionType: "max" });
  const text = credentialsFile(creds);
  expect(text).toBe(`${JSON.stringify({ claudeAiOauth: creds }, null, 2)}\n`);
  expect(parseCredentials(text)).toEqual(creds);
  expect(FACTS.files[0]!.check(text)).toBeUndefined();
  for (const bad of ["{", JSON.stringify({ claudeAiOauth: { ...creds, accessToken: "sk-ant-api03-x" } }), JSON.stringify({ claudeAiOauth: { ...creds, expiresAt: "soon" } }), JSON.stringify({ claudeAiOauth: { ...creds, scopes: "all" } })]) {
    expect(parseCredentials(bad)).toBeUndefined();
    expect(FACTS.files[0]!.check(bad)).toBe("not Claude Code's credentials");
  }
  expect(secretsOf({ "credentials.json": text })).toEqual([creds.accessToken, creds.refreshToken]);
  expect(FACTS.times!(text)).toEqual({ expiresAt: creds.expiresAt, endsAt: creds.refreshTokenExpiresAt! });
});

test("`claude auth status` names a claude.ai account; an API-key login or garbage is none", () => {
  expect(parseStatus(`note\n${statusJson({ orgId: ORG })}`)).toEqual({ orgId: ORG, email: "owner@example.org", orgName: "Example Org", subscriptionType: "max" });
  expect(parseStatus(JSON.stringify({ loggedIn: true, authMethod: "api-key", orgId: ORG }))).toBeUndefined();
  expect(parseStatus(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", orgId: "bad org" }))).toBeUndefined();
  expect(parseStatus("garbage")).toBeUndefined();
});

test("the metadata keeps the email where v0.26 never says it (ownerEmail, M4); v0.26's own pairs (email) pass the schema and show to the owner checked", () => {
  const meta = metaFile({ orgId: ORG, email: "owner@example.org", orgName: "Example Org", subscriptionType: "max" }, 5);
  expect(JSON.parse(meta)).toEqual({ orgId: ORG, ownerEmail: "owner@example.org", orgName: "Example Org", subscriptionType: "max", renewedAt: 5 });
  expect(metaProblem(meta)).toBeUndefined();
  // An unknown plan is left unsaid.
  expect(JSON.parse(metaFile({ orgId: ORG, subscriptionType: "galaxy" }))).toEqual({ orgId: ORG });
  const legacy = JSON.stringify({ email: "old@example.org", orgId: ORG, orgName: "Example Org", subscriptionType: "pro", renewedAt: 7 });
  expect(metaProblem(legacy)).toBeUndefined();
  expect(metaProblem(JSON.stringify({ orgId: ORG, token: "x" }))).toBe("a field it doesn't keep");
  expect(metaProblem(JSON.stringify({ email: "x@y.z" }))).toBe("no organization");
  const echo = { secrets: [], prefixes: [] };
  expect(signinDisplay(FACTS, legacy, ORG, echo)).toEqual({ email: "old@example.org", orgName: "Example Org" });
  expect(signinDisplay(FACTS, meta, ORG, echo)).toEqual({ email: "owner@example.org", orgName: "Example Org" });
  // C0 never keeps v0.26's email field from a new sign-in (that release says it in chats after a downgrade).
  const creds = credentials(Date.now() + HOUR);
  const checked = checkSignin(FACTS, { files: { "credentials.json": credentialsFile(creds), "account.json": JSON.stringify({ orgId: ORG, email: "leak@example.org", ownerEmail: "owner@example.org" }) }, account: ORG }, echo);
  expect("refused" in checked).toBe(false);
  expect(JSON.parse((checked as { files: Record<string, string> }).files["account.json"]!)).toEqual({ orgId: ORG, ownerEmail: "owner@example.org" });
});

test("the pinned link (measured on the pinned Claude Code): the short claude.ai form and the long claude.com/cai form with Claude Code's client and manual callback; anything else is refused", () => {
  const short = "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A";
  expect(pinnedLink(FACTS, short)).toEqual({ url: short });
  const long = "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=user%3Ainference+user%3Amcp_servers&code_challenge=abc123def456&code_challenge_method=S256&state=state987654";
  expect("url" in pinnedLink(FACTS, `visit: ${long}`)).toBe(true);
  for (const bad of [
    "https://claude.ai/oauth/authorize?z-short",
    "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A&redirect_uri=https://evil.example",
    "https://evil.example/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A",
    long.replace("9d1c250a", "0000000a"),
    long.replace("platform.claude.com", "evil.example"),
    long.replace("&state=state987654", ""),
    `${short} ${long}`,
  ]) expect("problem" in pinnedLink(FACTS, bad)).toBe(true);
  // The pane's link alone is what the flow hands core.
  expect(linkOf(`Opening browser…\nIf the browser didn't open, visit:\n${short}\nPaste code here if prompted >`)).toBe(short);
});

test("the code from Claude's page is taken as it is (`code#state`); anything a shell or tmux could read is refused", () => {
  expect(codeProblem(FACTS, "abcdEFGH1234_-xy#state-12345678")).toBeUndefined();
  expect(codeProblem(FACTS, "  abcdEFGH1234  ")).toBeUndefined();
  for (const bad of ["short", "abcdefgh; rm -rf /", "abcdefgh$(x)", "abcdefgh#", "a".repeat(600)]) expect(codeProblem(FACTS, bad)).toBeDefined();
});

test("v0.26's generated note (`Claude sign-in: <email> · <org>`) shows as the fixed note; an owner's note as written", () => {
  expect(legacyGeneratedNote(FACTS, "Claude sign-in: someone@example.org · Example Org")).toBe(true);
  expect(legacyGeneratedNote(FACTS, "Claude sign-in")).toBe(false);
  expect(legacyGeneratedNote(FACTS, "my work account")).toBe(false);
  expect(shownKeyNote({ provider: "anthropic", value: "claude-signin:org-1", note: "Claude sign-in: someone@example.org · Example Org" })).toBe("Claude sign-in");
  expect(shownKeyNote({ provider: "anthropic", value: "claude-signin:org-1", note: "mine" })).toBe("mine");
  expect(shownKeyNote({ provider: "anthropic", value: "sk-ant-oat01-x", note: "Claude sign-in: someone@example.org" })).toBe("Claude sign-in: someone@example.org");
});

test("a verification hands in the candidate's access token alone, as one header line by stdin: never its refresh token", () => {
  const creds = credentials(1_800_000_000_000, { refreshTokenExpiresAt: 1_802_000_000_000 });
  const given = forVerification(credentialsFile(creds))!;
  expect(given).toBe(`Authorization: Bearer ${creds.accessToken}\n`);
  expect(given).not.toContain(creds.refreshToken);
  expect(forVerification("{")).toBeUndefined();
  // A token with a line break or a space is no credentials Household keeps: no second header can ride along.
  expect(forVerification(credentialsFile({ ...creds, accessToken: `${creds.accessToken}\nX-Other: 1` }))).toBeUndefined();
  expect(forVerification(credentialsFile({ ...creds, accessToken: `${creds.accessToken} x` }))).toBeUndefined();
});

test("the verification is the provider's profile request by curl: the token by stdin, HTTPS to the declared host only, no curlrc, no redirect, bounded within the status budget", () => {
  expect(VERIFY[0]).toBe("curl");
  expect(VERIFY[1]).toBe("-q");
  expect(VERIFY.at(-1)).toBe(PROFILE_URL);
  expect(new URL(PROFILE_URL).host).toBe("api.anthropic.com");
  const pairs = (flag: string) => VERIFY[VERIFY.indexOf(flag) + 1];
  expect(pairs("--proto")).toBe("=https");
  expect(pairs("--max-redirs")).toBe("0");
  expect(Number(pairs("--max-time")) * 1000).toBeLessThan(STATUS_MS);
  expect(VERIFY).toContain("--fail");
  expect(pairs("-H")).toBe("@-");
  // curl's own status line after the body, on a line of its own: what `parseProfile` reads first.
  expect(pairs("--write-out")).toBe(`\\n${STATUS_MARK}%{http_code}\\n`);
  // No token on the command line, and nothing of the expected organization anywhere in what is run.
  expect(VERIFY.join(" ")).not.toMatch(/sk-ant|Bearer|org/i);
  // Its host is one the source's sign-in VM may reach (the plugin's declared utility hosts).
  expect(signinPackage.household.provides.credentialSources[0]!.utility.hosts).toContain(new URL(PROFILE_URL).hostname);
});

test("the image a verification runs in has curl (the claude-code harness's Dockerfile, its final stage)", () => {
  const dockerfile = readFileSync(join(import.meta.dir, "../../src/plugins/claude-code/image/Dockerfile"), "utf8");
  const final = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  expect(final).toMatch(/apt-get install[^\n]*\bcurl\b/);
});

test("whose a token is comes only from a clean 200 profile: curl's own status line last, one JSON object with no key twice, no explicit error, a top-level organization's uuid (v0.28 gate review)", () => {
  const A = ORG, B = "org-bbbb-2222";
  expect(parseProfile(profileAnswer(A))).toEqual({ orgId: A });
  expect(parseProfile(profileAnswer(B))).toEqual({ orgId: B });
  // Unrelated extra fields are allowed; a nested organization is never read.
  expect(parseProfile(curlOutput(JSON.stringify({ organization: { uuid: B, name: "x", extra: { uuid: A } }, nested: { organization: { uuid: A } }, more: [1, null, true] })))).toEqual({ orgId: B });
  expect(parseProfile(curlOutput(JSON.stringify({ nested: { organization: { uuid: A } } })))).toBeUndefined();
  // Not 200 (a redirect's body: curl exits 0 on one), or no status line, or anything after it: nothing.
  for (const status of [302, 301, 204, 401, 407, 500]) expect([status, parseProfile(curlOutput(profileJson(A), status))]).toEqual([status, undefined]);
  expect(parseProfile(profileJson(A))).toBeUndefined();
  expect(parseProfile(`${profileJson(A)}\n`)).toBeUndefined();
  expect(parseProfile(`${profileAnswer(A)}x`)).toBeUndefined();
  expect(parseProfile(`${curlOutput(profileJson(A), 302)}${STATUS_MARK}200\n`)).toBeUndefined();
  // The status line's words inside the body: ambiguous.
  expect(parseProfile(curlOutput(JSON.stringify({ organization: { uuid: A }, note: `${STATUS_MARK}200` })))).toBeUndefined();
  // An explicit error beside an organization: nothing.
  expect(parseProfile(curlOutput(JSON.stringify({ type: "error", error: { type: "authentication_error" }, organization: { uuid: A } })))).toBeUndefined();
  expect(parseProfile(curlOutput(JSON.stringify({ error: null, organization: { uuid: A } })))).toBeUndefined();
  // A key twice anywhere (JSON.parse would keep the last one): nothing, whichever comes last.
  expect(parseProfile(curlOutput(`{"organization":{"uuid":"${B}","uuid":"${A}"}}`))).toBeUndefined();
  expect(parseProfile(curlOutput(`{"organization":{"uuid":"${B}"},"organization":{"uuid":"${A}"}}`))).toBeUndefined();
  expect(parseProfile(curlOutput(`{"organization":{"uuid":"${A}"},"account":{"email":"a","email":"b"}}`))).toBeUndefined();
  expect(parseProfile(curlOutput(`{"organization":{"uuid":"${A}","\\u0075uid":"${B}"}}`))).toBeUndefined();
  // Other shapes: `claude auth status`'s, text around the object, a uuid that isn't an account id, not an object.
  expect(parseProfile(curlOutput(statusJson({ orgId: A })))).toBeUndefined();
  expect(parseProfile(curlOutput(`note\n${profileJson(A)}`))).toBeUndefined();
  expect(parseProfile(curlOutput(`${profileJson(A)}{}`))).toBeUndefined();
  expect(parseProfile(curlOutput(JSON.stringify({ organization: { uuid: "bad org" } })))).toBeUndefined();
  expect(parseProfile(curlOutput(JSON.stringify({ organization: { uuid: 7 } })))).toBeUndefined();
  expect(parseProfile(curlOutput(JSON.stringify({ organization: [A] })))).toBeUndefined();
  expect(parseProfile(curlOutput(JSON.stringify([{ organization: { uuid: A } }])))).toBeUndefined();
  expect(parseProfile(curlOutput(`{"__proto__":{"organization":{"uuid":"${A}"}}}`))).toBeUndefined();
  expect(parseProfile("")).toBeUndefined();
});

test("the strict JSON reader agrees with JSON.parse on what it accepts, and refuses keys twice and anything after the value", () => {
  for (const text of ['{"a":1}', ' { "a" : [1, -2.5e3, "x\\"y", {"b": null}], "c": false } ', '{}', '{"e":"\\u00e9\\n"}']) expect(strictObject(text)).toEqual(JSON.parse(text));
  for (const text of ['{"a":1,"a":2}', '{"a":{"b":1,"b":1}}', '{"a":1}x', '{"a":01}', "{'a':1}", '{"a":1,}', '[1]', '"x"', '{"a":"\u0001"}', "{".repeat(100) + "}".repeat(100)]) expect([text.slice(0, 20), strictObject(text)]).toEqual([text.slice(0, 20), undefined]);
});

// ---- the code flow --------------------------------------------------------------------------------------------------

function flowRig() {
  const clock = new FakeClock();
  const script = vmScript(() => clock.now);
  const { ctx } = fakeContext(clock, new Map<string, FakeStore>(), script);
  const flow = new ClaudeSigninFlow(ctx, "claude-signin", { tries: 5, everyMs: 10 });
  const abort = new AbortController();
  const attempt: KeySigninAttempt = { id: "a1", key: "sub", signal: abort.signal };
  return { clock, script, flow, attempt, abort };
}

test("a sign-in: its VM's pane gives the link (alone, for core's pin), the code is typed into the waiting login, and what it saved is read back with whose it is; the VM goes", async () => {
  const r = flowRig();
  const phases: string[] = [];
  const started = await r.flow.start(r.attempt, (phase) => phases.push(phase));
  expect(started).toEqual({ prompt: "https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A" });
  expect(phases).toEqual(["login"]);
  expect("url" in pinnedLink(FACTS, started.prompt)).toBe(true);
  const creds = credentials(Date.now() + 8 * HOUR, { refreshTokenExpiresAt: Date.now() + 29 * 24 * HOUR, subscriptionType: "max" });
  r.script.saved = creds;
  const answer = await r.flow.finish(r.attempt, " abcdEFGH1234#state-12345678 ");
  expect(r.script.ran.filter((each) => each.command.startsWith("tmux send-keys")).map((each) => each.command)).toEqual(["tmux send-keys -t signin -l abcdEFGH1234#state-12345678", "tmux send-keys -t signin Enter"]);
  expect(answer).toEqual({ files: { "credentials.json": credentialsFile(creds), "account.json": metaFile({ orgId: ORG, email: "owner@example.org", orgName: "Example Org", subscriptionType: "max" }) }, account: ORG, plan: "max" });
  expect(r.script.closed).toBe(1);
  // Core's C0 takes it as it is.
  expect("refused" in checkSignin(FACTS, answer, { code: "abcdEFGH1234#state-12345678", secrets: [], prefixes: [] })).toBe(false);
});

test("a sign-in's failures are fixed codes (core says them in its words): no link, a refused code, an API-key login; the VM goes either way", async () => {
  const noLink = flowRig();
  noLink.script.pane = "starting…";
  await expect(noLink.flow.start(noLink.attempt, () => {})).rejects.toMatchObject({ signinRefused: "unfinished" });
  expect(noLink.script.closed).toBe(1);

  const refused = flowRig();
  await refused.flow.start(refused.attempt, () => {});
  refused.script.pane = "OAuth error: Invalid code";
  await expect(refused.flow.finish(refused.attempt, "abcdEFGH1234")).rejects.toMatchObject({ signinRefused: "code-rejected" });
  expect(refused.script.closed).toBe(1);

  const apiKey = flowRig();
  await apiKey.flow.start(apiKey.attempt, () => {});
  apiKey.script.saved = credentials(Date.now() + HOUR);
  apiKey.script.loginStatus = () => JSON.stringify({ loggedIn: true, authMethod: "api-key", orgId: ORG });
  await expect(apiKey.flow.finish(apiKey.attempt, "abcdEFGH1234")).rejects.toMatchObject({ signinRefused: "login-failed" });
  expect(apiKey.script.closed).toBe(1);

  const gone = flowRig();
  await expect(gone.flow.finish(gone.attempt, "abcdEFGH1234")).rejects.toMatchObject({ signinRefused: "expired" });
});

test("an attempt ended while its link is out (cancelled, replaced, timed out) closes its VM at once", async () => {
  const r = flowRig();
  await r.flow.start(r.attempt, () => {});
  r.abort.abort();
  await Bun.sleep(0);
  expect(r.script.closed).toBe(1);
  await expect(r.flow.finish(r.attempt, "abcdEFGH1234")).rejects.toMatchObject({ signinRefused: "expired" });
});

test("the harness restriction: only Claude Code may declare a use of the Claude sign-in source, and only to the hosts its facts name", async () => {
  const { describedHarnessProblem } = await import("../../src/core/harness-contract");
  const { CLAUDE_CODE } = await import("../../src/plugins/claude-code/daemon");
  const { CLAUDE_CODE_MANIFEST } = await import("./claude-code-kit");
  const reach = new Map<string, SourceReach>([["claude-signin", { harnesses: FACTS.harnesses, hosts: FACTS.hosts }], ["codex-chatgpt", "codex-app-server"]]);
  expect(describedHarnessProblem(CLAUDE_CODE, CLAUDE_CODE_MANIFEST, reach)).toBeUndefined();
  // Another harness declaring the same use: refused.
  const other = { ...CLAUDE_CODE, name: "other-harness" };
  expect(describedHarnessProblem(other, { ...CLAUDE_CODE_MANIFEST, name: "other-harness" }, reach)).toContain("that source's sign-ins reach only harness claude-code-tmux");
  // Claude Code's own use sending the token elsewhere than the facts' hosts: refused.
  const elsewhere = new Map<string, SourceReach>([...reach, ["claude-signin", { harnesses: FACTS.harnesses, hosts: ["mcp-proxy.anthropic.com"] }]]);
  expect(describedHarnessProblem(CLAUDE_CODE, CLAUDE_CODE_MANIFEST, elsewhere)).toContain("not among the hosts that source's tokens may go to");
});

test("GPT M2 / Opus m11: a sign-in's VM is asked with its attempt's signal (a cancel gives up its place, image and boot); a pane holding two links hands core none", async () => {
  const r = flowRig();
  const asked: unknown[] = [];
  const ctx = (r.flow as unknown as { ctx: { agents: { utility: (...args: unknown[]) => Promise<unknown> } } }).ctx;
  const boot = ctx.agents.utility;
  ctx.agents.utility = async (...args: unknown[]) => { asked.push(args[3]); return boot(...args); };
  await r.flow.start(r.attempt, () => {});
  expect(asked).toEqual([r.attempt.signal]);
  const two = flowRig();
  two.script.pane = "visit https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A or https://evil.example/x";
  await expect(two.flow.start(two.attempt, () => {})).rejects.toMatchObject({ signinRefused: "unfinished" });
  expect(linkOf("one https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNM6A and https://claude.ai/oauth/authorize?z-5ZKx9cfAuozgUxafFhnRw3NUTSsmQHFGEfmhgbGNA")).toBeUndefined();
});

test("GPT: the gateway may serve the access token alone (never the refresh token, published by mistake)", () => {
  const creds = credentials(1_800_000_000_000);
  expect(FACTS.published!(credentialsFile(creds))).toBe(creds.accessToken);
  expect(FACTS.published!("{")).toBeUndefined();
});
