import { expect, test } from "bun:test";
import { agentSubjects, type PlacedPet } from "../../src/app/agents";
import { utilitySubject } from "../../src/app/credential-sources";
import { CLAUDE as claudeSignin } from "../plugins/claude-signin-kit";

/** What the Claude sign-in plugin's VMs reach (its manifest's `utility.hosts`). */
const SIGNIN_HOSTS = ["platform.claude.com", "api.anthropic.com", "claude.ai", "claude.com"].map((host) => ({ host, port: 443 }));
import { houseSubject, routeProxyLog } from "../../src/app/daemon";
import { decide } from "../../src/core/egress";
import type { House } from "../../src/core/household";
import { parseTarget } from "../../src/core/network-policy";
import type { HouseholdEvent } from "../../src/infra/event-log";
import type { ProxyLogEntry } from "../../src/infra/proxy-server";

const anthropic = { host: "api.anthropic.com", port: 443 };
const placed = (pet: string, extra: object = {}) => ({ house: "work", pet, keyUse: { wire: [{ target: anthropic }] }, ...extra }) as unknown as PlacedPet;
const scoutRun = { definition: "scout", parent: "sibling", homePath: "/runs/sc-1/home", instructions: "", network: { kind: "allowlist", allow: [{ host: "omega.naturgy.es", port: 443 }] } };
const bot = placed("sibling");
const sideworker = placed("helper", { sideworker: { parent: "sibling" } });
const scout = placed("sc-1", { scout: scoutRun });

test("a scout's subject is one union, every entry of it reaching public addresses only: its run's entries and its harness's providers (amendment 1)", () => {
  expect(agentSubjects([scout])[0]!.policy.allow).toEqual([{ host: "omega.naturgy.es", port: 443, reach: "public" }, { host: "api.anthropic.com", port: 443, reach: "public" }]);
  // Whatever the run's entries said of their reach (an exact one would default to `any`): public, every one.
  const exact = placed("sc-2", { scout: { ...scoutRun, network: { kind: "allowlist", allow: [{ host: "db.example.com", port: 5432 }, { host: "api.anthropic.com", port: 443 }] } } });
  expect(agentSubjects([exact])[0]!.policy.allow.every((entry) => entry.reach === "public")).toBe(true);
});

test("only a pet with a network of its own is an agent subject: a scout, never a bot or a sideworker", () => {
  expect(agentSubjects([bot, sideworker, scout]).map(spec => spec.subject)).toEqual([{ kind: "agent", house: "work", pet: "sc-1", role: "scout" }]);
  expect(agentSubjects([scout])[0]!.intercept).toEqual([anthropic]);
});

test("the gateway's decisions for a bot, a sideworker, a scout and a sign-in VM, from the rules the daemon builds", () => {
  const house = { name: "work", network: { allow: [{ host: "github.com", port: 443 }] } } as unknown as House;
  const pets = [bot, sideworker, scout];
  const rules = [houseSubject(house, pets), ...agentSubjects(pets), utilitySubject("u-1", SIGNIN_HOSTS)];
  const targets = ["api.anthropic.com:443", "github.com:443", "omega.naturgy.es:443", "deb.debian.org:443", "platform.claude.com:443"];
  const callers = [["work", "sibling"], ["work", "helper"], ["work", "sc-1"], ["household-auth", "u-1"], ["household-auth", "u-2"]] as const;
  const table = Object.fromEntries(callers.map(([h, p]) => [`${h}/${p}`, targets.map(target => {
    const decision = decide(rules, { house: h, pet: p }, parseTarget(target)!);
    return decision.verdict === "allow" ? `allow${decision.intercept ? " intercept" : ""} ${decision.reach}` : `deny: ${decision.reason}`;
  })]));
  expect(table).toEqual({
    "work/sibling": ["allow intercept any", "allow any", "deny: host omega.naturgy.es:443 is not allowed by Household for workspace 'work'", "deny: host deb.debian.org:443 is not allowed by Household for workspace 'work'", "deny: host platform.claude.com:443 is not allowed by Household for workspace 'work'"],
    "work/helper": ["allow intercept any", "allow any", "deny: host omega.naturgy.es:443 is not allowed by Household for workspace 'work'", "deny: host deb.debian.org:443 is not allowed by Household for workspace 'work'", "deny: host platform.claude.com:443 is not allowed by Household for workspace 'work'"],
    // A scout reaches public addresses only, its provider host too (amendment 1); nothing installs, so no install host.
    "work/sc-1": ["allow intercept public", "deny: host github.com:443 is not allowed by Household for scout 'work'", "allow public", "deny: host deb.debian.org:443 is not allowed by Household for scout 'work'", "deny: host platform.claude.com:443 is not allowed by Household for scout 'work'"],
    // A sign-in VM's declared hosts reach public addresses only (never the local network, whatever DNS answers).
    "household-auth/u-1": ["allow public", "deny: host github.com:443 is not allowed by Household for a sign-in VM", "deny: host omega.naturgy.es:443 is not allowed by Household for a sign-in VM", "deny: host deb.debian.org:443 is not allowed by Household for a sign-in VM", "allow public"],
    "household-auth/u-2": targets.map(() => "deny: the caller's workspace has no network policy"),
  });
});

test("a scout's traffic goes to its run alone: the event log hears that it went out, never where; anyone else's is folded", () => {
  const facts: string[][] = [], appended: HouseholdEvent[] = [], folded: ProxyLogEntry[] = [];
  const to = { fact: (...args: string[]) => void facts.push(args), append: (event: HouseholdEvent) => void appended.push(event), fold: (entry: ProxyLogEntry) => void folded.push(entry) };
  const entry = (subject: ProxyLogEntry["subject"], pet: string) => ({ kind: "connect", ts: "2026-11-06T16:00:00.000Z", verdict: "DENY", subject, pet, source: "test", method: "CONNECT", target: "secret.example.com:443", reason: "host secret.example.com:443 is not allowed", policy: true }) as ProxyLogEntry;
  routeProxyLog(entry({ kind: "agent", house: "work", pet: "sc-1", role: "scout" }, "sc-1"), to);
  expect(facts).toEqual([["work", "sc-1", "secret.example.com:443", "DENY"]]);
  expect(appended).toEqual([{ ...entry({ kind: "agent", house: "work", pet: "sc-1", role: "scout" }, "sc-1"), type: "proxy", target: "[scout network activity]", reason: undefined }]);
  expect(JSON.stringify(appended)).not.toContain("secret.example.com");
  expect(folded).toEqual([]);
  const house = entry({ kind: "house", name: "work" }, "sibling");
  const utility = entry({ kind: "agent", house: "household-auth", pet: "u-1", role: "utility" }, "u-1");
  const ghost = entry(undefined, "ghost");
  for (const other of [house, utility, ghost]) routeProxyLog(other, to);
  // A workspace's as it came; a sign-in VM's and an unidentified caller's cut to what may be shown (P6.4a H4).
  expect(folded).toEqual([
    house,
    { ...utility, target: "[an undeclared host]", reason: "not one of its declared hosts", address: undefined } as ProxyLogEntry,
    { ...ghost, target: "[a request from an unidentified caller]", reason: "unidentified caller", address: undefined } as ProxyLogEntry,
  ]);
  expect(facts).toHaveLength(1);
  expect(appended).toHaveLength(1);
});

test("H4: a sign-in VM's traffic and an unidentified caller's show only the subject, the verdict, a fixed reason and a declared endpoint", () => {
  const folded: ProxyLogEntry[] = [];
  const to = { fact: () => {}, append: () => {}, fold: (each: ProxyLogEntry) => void folded.push(each), known: (pet: string | undefined, target: { host: string; port: number }) => pet === "u-1" && target.host === "auth.openai.com" && target.port === 443 };
  const secret = "refresh-SECRET-0123456789";
  const subject = { kind: "agent", house: "household-auth", pet: "u-1", role: "utility" } as const;
  const sent: ProxyLogEntry[] = [
    { kind: "connect", ts: "t", verdict: "ALLOW", subject, pet: "u-1", source: "s", method: "CONNECT", target: "auth.openai.com:443", address: "203.0.113.7" },
    { kind: "connect", ts: "t", verdict: "DENY", subject, pet: "u-1", source: "s", method: `CONNECT ${secret}`, target: `${secret}.example.com:443`, reason: `host ${secret} said`, policy: true },
    { kind: "connect", ts: "t", verdict: "FAIL", subject, pet: "u-1", source: "s", method: "GET", target: `garbage ${secret}`, reason: `parse error near ${secret}` },
    { kind: "connect", ts: "t", verdict: "DENY", source: "s", method: `POST /${secret}`, target: `${secret}:1`, reason: `bad token ${secret}` },
    { kind: "request", ts: "t", subject, pet: "u-1", source: "s", method: "POST", target: `auth.openai.com:443/oauth/token?${secret}`, status: 200, swapped: false, reason: secret },
  ];
  for (const each of sent) routeProxyLog(each, to);
  expect(JSON.stringify(folded)).not.toContain("SECRET");
  expect(folded.map((each) => [each.kind === "connect" ? each.verdict : each.status, each.target, each.reason, each.method])).toEqual([
    ["ALLOW", "auth.openai.com:443", undefined, "CONNECT"],
    ["DENY", "[an undeclared host]", "not one of its declared hosts", "CONNECT"],
    ["FAIL", "[an undeclared host]", "refused", "CONNECT"],
    ["DENY", "[a request from an unidentified caller]", "unidentified caller", "CONNECT"],
    [200, "[an undeclared host]", undefined, "REQUEST"],
  ]);
  expect(folded[0]!.kind === "connect" && folded[0]!.address).toBe(undefined);
});

test("a scout's successful connections and requests tell the event log nothing of where they went: no host, no address", () => {
  const facts: string[][] = [], appended: HouseholdEvent[] = [], folded: ProxyLogEntry[] = [];
  const to = { fact: (...args: string[]) => void facts.push(args), append: (event: HouseholdEvent) => void appended.push(event), fold: (entry: ProxyLogEntry) => void folded.push(entry) };
  const subject = { kind: "agent", house: "work", pet: "sc-1", role: "scout" } as const;
  const connected: ProxyLogEntry = { kind: "connect", ts: "2026-11-06T16:00:00.000Z", verdict: "ALLOW", subject, pet: "sc-1", source: "test", method: "CONNECT", target: "private-bank.example.com:443", address: "140.82.112.6", intercepted: true };
  const requested: ProxyLogEntry = { kind: "request", ts: "2026-11-06T16:00:01.000Z", subject, pet: "sc-1", source: "test", method: "GET", target: "private-bank.example.com:443/accounts/42", status: 200, swapped: true, reason: "private-bank.example.com said no" };
  routeProxyLog(connected, to);
  routeProxyLog(requested, to);
  expect(facts).toEqual([["work", "sc-1", "private-bank.example.com:443", "ALLOW"], ["work", "sc-1", "private-bank.example.com:443/accounts/42", "200"]]);
  expect(folded).toEqual([]);
  // As the event log writes them (JSON): what happened and when, never where.
  const written = appended.map((event) => JSON.parse(JSON.stringify(event)));
  expect(written).toEqual([
    { type: "proxy", kind: "connect", ts: connected.ts, verdict: "ALLOW", subject, pet: "sc-1", source: "test", method: "CONNECT", target: "[scout network activity]", intercepted: true },
    { type: "proxy", kind: "request", ts: requested.ts, subject, pet: "sc-1", source: "test", method: "GET", target: "[scout network activity]", status: 200, swapped: true },
  ]);
  expect(JSON.stringify(appended)).not.toMatch(/private-bank|140\.82\.112\.6|accounts/);
});

test("review M8 (both repros): a sign-in VM's known, harmless refusal (chatgpt.com) is an informational audit line, never a warning; any other stays one; no workspace is named", async () => {
  const { logLine, matches } = await import("../../src/app/household-log");
  const { describeSubject } = await import("../../src/core/egress");
  const folded: ProxyLogEntry[] = [], audits: string[] = [];
  const to = {
    fact: () => {}, append: () => {}, fold: (each: ProxyLogEntry) => void folded.push(each), audit: (target: string) => void audits.push(target),
    known: (_pet: string | undefined, target: { host: string; port: number }) => target.host === "auth.openai.com",
    expected: (_pet: string | undefined, target: { host: string; port: number }) => target.host === "chatgpt.com" && target.port === 443,
  };
  const subject = { kind: "agent", house: "household-auth", pet: "u-1", role: "utility" } as const;
  const deny = (target: string, pet = "u-1"): ProxyLogEntry => ({ kind: "connect", ts: "2026-12-28T10:00:00.000Z", verdict: "DENY", subject: { ...subject, pet }, pet, source: "s", method: "CONNECT", target, reason: "not allowed", policy: true });
  // Two renewals, two VM identities: both are audit lines only.
  routeProxyLog(deny("chatgpt.com:443"), to);
  routeProxyLog(deny("chatgpt.com:443", "u-2"), to);
  expect([audits, folded]).toEqual([["chatgpt.com:443", "chatgpt.com:443"], []]);
  // Anything else a sign-in VM is refused is still a warning, masked, under no workspace.
  routeProxyLog(deny("evil.example.com:443"), to);
  expect(folded).toHaveLength(1);
  const line = logLine({ type: "proxy", ...folded[0]! } as never)!;
  expect([line.level, line.house, line.pet, matches(line, { problems: true })]).toEqual(["warn", undefined, "sign-in VM", true]);
  expect(line.text).not.toContain("evil");
  expect(describeSubject(subject)).toBe("a sign-in VM");
  // An unidentified caller's denial is never taken for an expected one.
  routeProxyLog({ kind: "connect", ts: "t", verdict: "DENY", source: "s", method: "CONNECT", target: "chatgpt.com:443", policy: true }, to);
  expect(folded).toHaveLength(2);
});

test("round 3 (GPT's repro): a known miss is the launching source's own: a Claude sign-in VM refused chatgpt.com still warns; a VM with no source known too", async () => {
  const { expectedMissOf } = await import("../../src/app/daemon");
  const { codexSubscription } = await import("./codex-source");
  const owners = new Map([["u-codex", codexSubscription.id], ["u-claude", claudeSignin.id]]);
  const expected = expectedMissOf((pet) => owners.get(pet), [claudeSignin, codexSubscription]);
  const chatgpt = { host: "chatgpt.com", port: 443 };
  expect([expected("u-codex", chatgpt), expected("u-claude", chatgpt), expected("u-gone", chatgpt), expected(undefined, chatgpt)]).toEqual([true, false, false, false]);
  const folded: ProxyLogEntry[] = [], audits: string[] = [];
  const to = { fact: () => {}, append: () => {}, fold: (each: ProxyLogEntry) => void folded.push(each), audit: (target: string) => void audits.push(target), expected };
  for (const pet of ["u-codex", "u-claude", "u-gone"]) {
    routeProxyLog({ kind: "connect", ts: "t", verdict: "DENY", subject: { kind: "agent", house: "household-auth", pet, role: "utility" }, pet, source: "s", method: "CONNECT", target: "chatgpt.com:443", reason: "x", policy: true }, to);
  }
  expect([audits, folded.map((each) => each.pet)]).toEqual([["chatgpt.com:443"], ["u-claude", "u-gone"]]);
});
