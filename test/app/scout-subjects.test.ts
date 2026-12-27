import { expect, test } from "bun:test";
import { agentSubjects, type PlacedPet } from "../../src/app/agents";
import { utilitySubject } from "../../src/app/credential-sources";
import { SIGNIN_HOSTS } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { houseSubject, routeProxyLog } from "../../src/app/daemon";
import { decide } from "../../src/core/egress";
import type { House } from "../../src/core/household";
import { parseTarget } from "../../src/core/network-policy";
import type { HouseholdEvent } from "../../src/infra/event-log";
import type { ProxyLogEntry } from "../../src/infra/proxy-server";

const anthropic = { host: "api.anthropic.com", port: 443 };
const placed = (pet: string, extra: object = {}) => ({ house: "work", pet, keyUse: { wire: [{ target: anthropic }] }, ...extra }) as unknown as PlacedPet;
const scoutRun = { definition: "naturgy", parent: "sibling", homePath: "/runs/sc-1/home", instructions: "", network: { kind: "allowlist", allow: [{ host: "omega.naturgy.es", port: 443 }] }, setupNetwork: [{ host: "deb.debian.org", port: 443, reach: "public" }] };
const bot = placed("sibling");
const sideworker = placed("helper", { sideworker: { parent: "sibling" } });
const scout = placed("sc-1", { scout: scoutRun });

test("a scout's install hosts are in its policy only while its install scripts run", () => {
  const solo = { ...scout, keyUse: { wire: [] } } as unknown as PlacedPet;
  const hosts = (settingUp: boolean) => agentSubjects([solo], () => settingUp)[0]!.policy.allow.map(entry => entry.host);
  expect(hosts(true)).toEqual(["omega.naturgy.es", "deb.debian.org"]);
  expect(hosts(false)).toEqual(["omega.naturgy.es"]);
  expect(agentSubjects([solo])[0]!.policy.allow.map(entry => entry.host)).toEqual(["omega.naturgy.es"]); // closed unless said otherwise
});

test("only a pet with a network of its own is an agent subject: a scout, never a bot or a sideworker", () => {
  expect(agentSubjects([bot, sideworker, scout]).map(spec => spec.subject)).toEqual([{ kind: "agent", house: "work", pet: "sc-1", role: "scout" }]);
  expect(agentSubjects([scout])[0]!.intercept).toEqual([anthropic]);
});

test("the gateway's decisions for a bot, a sideworker, a scout and a sign-in VM, from the rules the daemon builds", () => {
  const house = { name: "work", network: { allow: [{ host: "github.com", port: 443 }] } } as unknown as House;
  const pets = [bot, sideworker, scout];
  const rules = [houseSubject(house, pets), ...agentSubjects(pets, () => true), utilitySubject("u-1", SIGNIN_HOSTS)];
  const targets = ["api.anthropic.com:443", "github.com:443", "omega.naturgy.es:443", "deb.debian.org:443", "platform.claude.com:443"];
  const callers = [["work", "sibling"], ["work", "helper"], ["work", "sc-1"], ["household-auth", "u-1"], ["household-auth", "u-2"]] as const;
  const table = Object.fromEntries(callers.map(([h, p]) => [`${h}/${p}`, targets.map(target => {
    const decision = decide(rules, { house: h, pet: p }, parseTarget(target)!);
    return decision.verdict === "allow" ? `allow${decision.intercept ? " intercept" : ""} ${decision.reach}` : `deny: ${decision.reason}`;
  })]));
  expect(table).toEqual({
    "work/sibling": ["allow intercept any", "allow any", "deny: host omega.naturgy.es:443 is not allowed by Household for workspace 'work'", "deny: host deb.debian.org:443 is not allowed by Household for workspace 'work'", "deny: host platform.claude.com:443 is not allowed by Household for workspace 'work'"],
    "work/helper": ["allow intercept any", "allow any", "deny: host omega.naturgy.es:443 is not allowed by Household for workspace 'work'", "deny: host deb.debian.org:443 is not allowed by Household for workspace 'work'", "deny: host platform.claude.com:443 is not allowed by Household for workspace 'work'"],
    "work/sc-1": ["allow intercept any", "deny: host github.com:443 is not allowed by Household for scout 'work'", "allow any", "allow public", "deny: host platform.claude.com:443 is not allowed by Household for scout 'work'"],
    // A sign-in VM's declared hosts reach public addresses only (never the local network, whatever DNS answers).
    "household-auth/u-1": ["allow public", "deny: host github.com:443 is not allowed by Household for household 'household-auth'", "deny: host omega.naturgy.es:443 is not allowed by Household for household 'household-auth'", "deny: host deb.debian.org:443 is not allowed by Household for household 'household-auth'", "allow public"],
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
  const others = [entry({ kind: "house", name: "work" }, "sibling"), entry({ kind: "agent", house: "household-auth", pet: "u-1", role: "utility" }, "u-1"), entry(undefined, "ghost")];
  for (const other of others) routeProxyLog(other, to);
  expect(folded).toEqual(others);
  expect(facts).toHaveLength(1);
  expect(appended).toHaveLength(1);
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
