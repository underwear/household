import { expect, test } from "bun:test";
import { Scouts, runCard, type ScoutDeps, type ScoutHarness } from "../../src/app/scouts";
import { ScoutSecretAccess, secretBinding } from "../../src/app/scout-secret-access";
import { agentSubjects, stillBound, type PlacedPet } from "../../src/app/agents";
import type { Household, Pet } from "../../src/core/household";
import type { Secret } from "../../src/core/secrets";
import { imageWords, secretHostsWords, shortDigest, type ScoutDecision } from "../../src/core/scouts";
import type { PreparedImage } from "../../src/core/image-lock";
import { runView } from "../../src/app/scout-routes";
import { scoutProjection } from "../../src/core/agent-records";
import { scoutImageOf } from "../../src/app/scout-image";
import { HouseholdError } from "../../src/core/errors";
import type { PostRef } from "../../src/core/channel";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { memoryAgents, seedAgents, storedRuns } from "../agent-records-helpers";
import { fakeSpawnPlace } from "../helpers";
import { v028ReadRun, v028RunName, v028RunView } from "../fixtures/v028/scout-runs";

/*
 * Scouts v2.2 phase 1, slice P1.2: the standard scout's run model. Spawn arguments and their refusals, the Run card
 * (amendment 2), secrets frozen to their approved intersection (3), the decision rechecked at every step and on every
 * placement (4, 6), values delivered into the VM's memory (7), and run rows a v0.28 reads (11).
 */

const providers = [{ host: "api.anthropic.com", port: 443, reach: "public" as const }, { host: "statsig.anthropic.com", port: 443, reach: "public" as const }];
const image = { label: "Claude Code image", release: "0.29.0", digest: `sha256:0123456789ab${"c".repeat(52)}` };
const secret = (name: string, extra: Partial<Secret> = {}): Secret => ({ name, value: `synthetic-${name}-value`, hosts: [{ host: `api.${name}.example`, port: 443 }], header: "authorization", env: `${name.toUpperCase().replaceAll("-", "_")}_TOKEN`, ...extra });
const parent = { house: "work", pet: "parent" };
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

/** A workspace with two bots, secrets, a harness for scouts; the owner presses Run at once unless told otherwise. */
function fixture({ run = true, extra = {} }: { run?: boolean; extra?: Partial<ScoutDeps> } = {}) {
  const config: Household = { daemon: {}, keys: [], houses: [{ name: "work", network: { kind: "allowlist", allow: [] }, features: { scouts: true }, scoutAgent: { agent: "claude-code-tmux", key: "claude", model: "opus" },
    secrets: [secret("github", { hosts: [{ host: "api.github.com", port: 443 }, { host: "uploads.github.com", port: 443 }] }), secret("stripe", { hosts: [{ host: "api.stripe.com", port: 443 }] }), secret("vault", { value: "household-source:vault:acct-1" }), secret("anthropic-extra", { hosts: [{ host: "api.anthropic.com", port: 443 }], header: "x-extra" })],
    pets: [{ name: "parent" }, { name: "other" }], people: { owners: [] }, channels: [{ kind: "telegram", pets: ["parent"], token: "x" } as never] }] };
  const house = config.houses[0]!;
  const store = new SqliteStore(":memory:");
  const access = new ScoutSecretAccess(store);
  const registry = memoryAgents();
  const launches: string[] = [], cards: { text: string; resolve: (answer: "yes" | "no" | undefined) => void }[] = [], sent: { pet: string; text: string }[] = [], notices: string[] = [], delivered: { key: string; value: string }[] = [], prepared: { decision: ScoutDecision }[] = [], logs: string[] = [];
  let harness: ScoutHarness = { label: "Claude Code", providers, image };
  const deps: ScoutDeps = {
    place: fakeSpawnPlace(() => config), registry, configured: async () => config,
    choose: async (_caller, card, signal) => new Promise((resolve) => {
      if (card.text.includes("wants to run a scout")) { launches.push(card.text); if (run) { resolve("yes"); return; } }
      cards.push({ text: card.text, resolve }); signal.addEventListener("abort", () => resolve(undefined));
    }),
    harness: () => harness, access: { eligible: (h, name, s, owner) => access.eligible(h, name, s, owner), allowed: (h, s) => access.allowed(h, s) },
    prepare: async (r, decision) => { prepared.push({ decision }); return { definition: r.scout, parent: r.parent, homePath: "/tmp/run", skillsPath: "/tmp/skills", instructions: "", image: decision.image, network: { kind: "allowlist", allow: decision.network.entries.map((entry) => ({ ...entry })) }, gatewaySecrets: decision.secrets.filter((grant) => grant.hosts.length).map((grant) => ({ name: grant.name, hosts: grant.hosts, header: grant.header, env: grant.env, placeholder: `household-secret-${grant.name}`, binding: grant.binding })) }; },
    launch: async () => {}, ready: async () => true, remove: async () => {}, closedNotice: () => async () => {},
    notice: async (_r, text) => { notices.push(text); }, send: (_h, pet, text) => { sent.push({ pet, text }); },
    secret: async (_r, key, value) => { delivered.push({ key, value }); }, log: (line) => { logs.push(line); },
    ...extra,
  };
  const scouts = new Scouts(deps);
  return { scouts, config, house, access, registry, launches, cards, sent, notices, delivered, prepared, logs, setHarness: (next: ScoutHarness) => { harness = next; } };
}
const placedScout = (scouts: Scouts, config: Household) => scouts.expanded(config).houses[0]!.pets.find((pet) => pet.scout);

test("network: open is public hosts on 443 and 80; a limited list is names, ports and *.domain, public only; every whole-internet form, address and local name is refused", async () => {
  const { scouts, config } = fixture();
  const { id } = await scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(placedScout(scouts, config)!.scout!.network.allow).toEqual([{ host: "*", port: 443, reach: "public" }, { host: "*", port: 80, reach: "public" }]);
  await scouts.cancel(parent, id);
  await scouts.spawn(parent, { task: "Look", network: ["shop.example.com", "api.example.org:8443", "*.cdn.example.net", "shop.example.com"] }); await settle();
  expect(placedScout(scouts, config)!.scout!.network.allow).toEqual([{ host: "shop.example.com", port: 443, reach: "public" }, { host: "api.example.org", port: 8443, reach: "public" }, { host: "*.cdn.example.net", port: 443, reach: "public" }]);
  const refused: [unknown, string][] = [
    [undefined, "network is required"], ["anything", "network: \"open\""], [[], "name at least one host"],
    [["*"], "is the whole internet"], [["*:8443"], "is the whole internet"], [["*:*"], "is the whole internet"],
    [["10.0.0.5"], "is an address"], [["93.184.216.34:443"], "is an address"], [["localhost"], "this machine or the local network"], [["printer.local"], "this machine or the local network"], [["intranet"], "this machine or the local network"], [["*.corp.internal"], "this machine or the local network"],
    [["bad host"], "is not host or host:port"], [Array.from({ length: 33 }, (_, i) => `h${i}.example.com`), "at most 32 hosts"], ["all-ports", "for your human's own start only"],
  ];
  for (const [network, words] of refused) await expect(scouts.spawn(parent, { task: "x", network })).rejects.toThrow(words);
  // The owner's own start may choose every port.
  const owner = await scouts.ownerSpawn("work", { task: "Look everywhere", network: "all-ports" }); await settle();
  expect(scouts.run("work", owner.id)!.network).toEqual({ mode: "all-ports", entries: ["*:*"] });
  await scouts.stop();
});

test("earlier releases' arguments are refused in words: scout, blueprint, template, capabilities, secrets as an object; any other unknown one too", async () => {
  const { scouts } = fixture();
  await expect(scouts.spawn(parent, { scout: "general", task: "x", network: "open" })).rejects.toThrow("scout: scouts have no names any more");
  await expect(scouts.spawn(parent, { blueprint: "general", task: "x", network: "open" })).rejects.toThrow("blueprint: scouts have no names any more");
  await expect(scouts.spawn(parent, { template: "general", task: "x", network: "open" })).rejects.toThrow("template: scouts have no names any more");
  await expect(scouts.spawn(parent, { capabilities: ["browser"], task: "x", network: "open" })).rejects.toThrow("capabilities: there are no capabilities any more");
  await expect(scouts.spawn(parent, { secrets: { token: "v" }, task: "x", network: "open" })).rejects.toThrow("secrets is now a list of workspace secret names");
  await expect(scouts.spawn(parent, { whatever: 1, task: "x", network: "open" })).rejects.toThrow("unknown arguments: whatever (scout_spawn takes: task, network, secrets, values, report, place, placement, cpus, memoryMiB)");
  // Refusals a bot must read are HouseholdErrors: a tool passes only those through (infra/mcp-server.ts).
  await expect(scouts.spawn(parent, { scout: "general", task: "x" })).rejects.toBeInstanceOf(HouseholdError);
  // The tool takes any argument, so these words reach the bot (never the tool server's generic ones).
  const { scoutTools } = await import("../../src/app/scouts");
  expect(scoutTools(scouts).find((tool) => tool.name === "scout_spawn")!.inputSchema.additionalProperties).toBe(true);
  await scouts.stop();
});

test("secrets: only names the owner allowed for scouts, with the binding they allowed; never a credential source's; never two on one variable", async () => {
  const { scouts, access, house } = fixture();
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["github"] })).rejects.toThrow("secrets: your human has not allowed scouts to use github (Secrets → Scouts may use)");
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["nope"] })).rejects.toThrow("no workspace secret is named nope");
  access.set("work", house.secrets!.find((each) => each.name === "vault")!, true);
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["vault"] })).rejects.toThrow("vault comes from a credential source, which scouts never use");
  access.set("work", house.secrets!.find((each) => each.name === "github")!, true);
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["github", "github"] })).rejects.toThrow("a name is listed twice");
  // Allowed, then its hosts changed: the binding it was allowed with is gone, so it is not allowed now (amendment 6).
  const github = house.secrets!.find((each) => each.name === "github")!;
  github.hosts = [...github.hosts, { host: "gist.github.com", port: 443 }];
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["github"] })).rejects.toThrow("has not allowed scouts to use github");
  github.hosts = github.hosts.slice(0, 2);
  const { id } = await scouts.spawn(parent, { task: "x", network: "open", secrets: ["github"] }); await settle();
  expect(scouts.run("work", id)!.secretNames).toEqual(["github"]);
  // Two secrets on one variable can't be one run's.
  house.secrets!.push(secret("other", { env: "GITHUB_TOKEN" }));
  access.set("work", house.secrets!.at(-1)!, true);
  await expect(scouts.spawn(parent, { task: "x", network: "open", secrets: ["github", "other"] })).rejects.toThrow("github and other use the same variable GITHUB_TOKEN");
  // The owner's own start goes through the same checks.
  // The owner's own start goes through the same checks, said to the owner (QA m4): never "your human".
  await expect(scouts.ownerSpawn("work", { task: "x", network: "open", secrets: ["stripe"] })).rejects.toThrow("secrets: scouts may not use stripe: allow it in Secrets → Scouts may use (house secret scouts work stripe on)");
  await expect(scouts.ownerSpawn("work", { task: "x", network: "open", secrets: ["stripe"] })).rejects.not.toThrow("your human");
  // Its data in its network, or no harness chosen: in the owner's words too; a bot's own start keeps its words.
  await expect(scouts.ownerSpawn("work", { task: "x", network: ["andorra.example.com"], values: { city: "andorra" } })).rejects.toThrow("data: value 1 is also in the network: the run's record keeps its hosts, never its data; leave it out of one of them");
  const agent = house.scoutAgent;
  delete house.scoutAgent;
  await expect(scouts.ownerSpawn("work", { task: "x", network: "open" })).rejects.toThrow("No harness is chosen for scouts yet: choose one in Scouts → Settings (house scout settings)");
  await expect(scouts.spawn(parent, { task: "x", network: "open" })).rejects.toThrow("Your human has not chosen a harness for scouts yet");
  house.scoutAgent = agent;
  await scouts.stop();
});

test("values: at most 16, each 1–4096 characters without NUL; shown by name and size, never stored; delivered into the VM's memory after it is up, before its task", async () => {
  const { scouts, launches, registry, delivered, sent, prepared } = fixture();
  await expect(scouts.spawn(parent, { task: "x", network: "open", values: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`v${i}`, "x"])) })).rejects.toThrow("at most 16");
  await expect(scouts.spawn(parent, { task: "x", network: "open", values: { big: "x".repeat(4097) } })).rejects.toThrow("1–4096");
  await expect(scouts.spawn(parent, { task: "x", network: "open", values: { Bad: "x" } })).rejects.toThrow("must match");
  const { id } = await scouts.spawn(parent, { task: "Buy the ticket", network: "open", values: { passport_number: "X1234567Z" } }); await settle();
  expect(launches[0]).toContain("Data from parent: <code>passport_number</code> (9 characters) · total 9 characters");
  expect(launches[0]).not.toContain("X1234567Z");
  expect(registry.list().map((row) => row.data).join("")).not.toContain("X1234567Z");
  expect(JSON.stringify(prepared)).not.toContain("X1234567Z"); // not in what its VM is made with (amendment 7)
  expect(delivered).toEqual([{ key: "passport_number", value: "X1234567Z" }]);
  const task = sent.find((each) => each.pet === id)!;
  expect(task.text).toContain("Data from your calling bot, in /run/household/secrets/<name>: passport_number.");
  expect(task.text).not.toContain("X1234567Z");
  expect(scouts.run("work", id)!.values).toEqual([{ name: "passport_number", size: 9 }]);
  await scouts.stop();
});

test("a value its bot also wrote into the task is masked before the card: the card, its stored copy, the brief and every rewrite of it hold none", async () => {
  const rewrites: string[] = [];
  let pending: ((answer: "yes" | "no" | undefined) => void) | undefined;
  const { scouts, registry, launches, sent } = fixture({ extra: {
    choose: async (_caller, card) => new Promise((resolve) => {
      // As Chat does: the card is posted, then answered.
      if (card.text.includes("wants to run a scout")) { launches.push(card.text); card.posted?.({ place: "telegram:1:-100:0", ref: "7" as PostRef }); resolve("yes"); return; }
      pending = resolve;
    }),
    rewrite: async (_r, _notice, text) => { rewrites.push(text); },
    status: async () => "card", removeThread: async () => 1,
  } });
  const { id } = await scouts.spawn(parent, { task: "Buy the ticket for passport X1234567Z", network: "open", values: { passport_number: "X1234567Z" } }); await settle();
  expect(launches[0]).toContain("Task:\n<blockquote>Buy the ticket for passport [masked]</blockquote>");
  expect(launches[0]).toContain("⚠️ The task held data parent passes as a value: it shows, and the scout gets, [masked] there");
  expect(sent.find((each) => each.pet === id)!.text).toContain("Buy the ticket for passport [masked]");
  const row = () => registry.list().map((each) => each.data).join("");
  expect(JSON.parse(registry.get(id)!.data).announcement.text).toBe(launches[0]); // the announcement, as posted
  await scouts.cancel(parent, id); await settle();
  const deleting = scouts.deleteThread(parent, id); await settle();
  pending!("yes"); await deleting;
  expect(rewrites.some((text) => text.includes("was deleted"))).toBe(true);
  for (const text of [...launches, ...rewrites, row()]) expect(text).not.toContain("X1234567Z");
  // A value in a host, or in a value's name, would be shown as written: refused in words.
  await expect(scouts.spawn(parent, { task: "x", network: ["x1234567z.example.com"], values: { passport_number: "X1234567Z" } })).rejects.toThrow("values: value 1 is also in network");
  const named = await scouts.spawn(parent, { task: "x", network: "open", values: { city: "Paris", x1234567z: "X1234567Z" } }).catch((error: Error) => error.message);
  expect(named).toBe("values: value 2 is also in a value's name: what your human's card keeps never holds data you pass; name it for what it is");
  expect(named).not.toContain("x1234567z"); // said by its place, never by the name that holds it
  await scouts.stop();
});

test("the Run card (amendment 2): network entries with port and reach, the provider list in full as the subject holds it, the image with release and digest, secrets with the hosts they fill, data by size, where it reports", async () => {
  const { scouts, config, access, house, launches } = fixture();
  for (const name of ["github", "anthropic-extra"]) access.set("work", house.secrets!.find((each) => each.name === name)!, true);
  await scouts.spawn(parent, { task: "Open an issue about the outage", network: ["api.github.com"], secrets: ["github", "anthropic-extra"], values: { ticket: "ABC-1" }, report: "pet" }); await settle();
  const card = launches[0]!;
  expect(card.split("\n\n")).toEqual([
    "<b>parent wants to run a scout</b>",
    "Task:\n<blockquote>Open an issue about the outage</blockquote>",
    [
      "🔒 Network: only <code>api.github.com:443 (public)</code>",
      "Also always, its harness's provider: <code>api.anthropic.com:443 (public)</code>, <code>statsig.anthropic.com:443 (public)</code>",
      "🧰 Image: Claude Code image (v0.29.0 · <code>sha256:0123456789ab</code>) · runs on Claude Code · opus · 2 vCPU · 2 GiB",
      "🔑 Secrets, filled in on their hosts: <code>github</code> → <code>api.github.com:443</code> (authorization); <code>anthropic-extra</code> → <code>api.anthropic.com:443</code> (x-extra)",
      "⚠️ <code>github</code> won't be filled in on <code>uploads.github.com:443</code>: not in its network",
      "Data from parent: <code>ticket</code> (5 characters) · total 5 characters",
      "Reports: to you in its own thread; to parent only what you pass",
    ].join("\n"),
  ]);
  // What the card shows is what is placed: the providers, every entry public, the digest frozen.
  const placed = placedScout(scouts, config)!;
  const subject = agentSubjects([{ house: "work", pet: placed.name, scout: placed.scout, keyUse: { wire: providers.map(({ host, port }) => ({ target: { host, port } })) }, secrets: placed.scout!.gatewaySecrets } as unknown as PlacedPet])[0]!;
  const shownProviders = providers.map((entry) => `${entry.host}:${entry.port}`);
  expect(subject.policy.allow.slice(-providers.length).map((entry) => `${entry.host}:${entry.port}`)).toEqual(shownProviders);
  expect(subject.policy.allow.map((entry) => [entry.host, entry.port, entry.reach])).toEqual([["api.github.com", 443, "public"], ["api.anthropic.com", 443, "public"], ["statsig.anthropic.com", 443, "public"]]);
  expect(placed.scout!.image).toEqual(image);
  expect(card).toContain(`<code>${shortDigest(placed.scout!.image!.digest!)}</code>`);
});

test("the image a run is frozen to: its harness's standard scout image, by the release's pinned config digest, whole; cards show its manifest digest short (as `house images` does); a checkout claims none and says it built it", () => {
  const digest = (n: string) => `sha256:${n.repeat(64)}`;
  const at = "2026-12-28T10:00:00Z";
  const platforms = { amd64: { manifest: digest("1"), config: digest("2"), parentManifest: digest("6"), builtAt: at }, arm64: { manifest: digest("3"), config: digest("4"), parentManifest: digest("7"), builtAt: at } };
  const lock = { scoutLock: 1 as const, version: "0.29.0", registry: "ghcr.io/example/household", revision: "a".repeat(40), images: { "household-scout-claude-code-tmux": { parent: "household-agent-claude-code-tmux", index: digest("5"), platforms } } };
  const arm = scoutImageOf("claude-code-tmux", "Claude Code", { lock, release: "0.29.0", arch: "arm64" });
  expect(arm).toEqual({ label: "standard scout image of Claude Code", release: "0.29.0", digest: digest("4"), manifest: digest("3") });
  expect(scoutImageOf("claude-code-tmux", "Claude Code", { lock, release: "0.29.0", arch: "x64" })).toEqual({ label: "standard scout image of Claude Code", release: "0.29.0", digest: digest("2"), manifest: digest("1") });
  // QA M1: what the owner reads is the manifest digest, the one `house images`, doctor and msb show; a run recorded
  // before the manifest was kept shows its config digest, as it did.
  expect(imageWords(arm)).toBe(`standard scout image of Claude Code (v0.29.0 · sha256:${"3".repeat(12)})`);
  expect(imageWords({ label: "standard scout image of Claude Code", release: "0.29.0", digest: digest("4") })).toBe(`standard scout image of Claude Code (v0.29.0 · sha256:${"4".repeat(12)})`);
  // A harness the scout lock has no image for (its harness image alone is not enough): built here, never the harness's.
  expect(scoutImageOf("codex", "Codex", { lock, release: "0.29.0", arch: "arm64" })).toEqual({ label: "standard scout image of Codex", release: "0.29.0", built: "checkout" });
  const checkout = scoutImageOf("claude-code-tmux", "Claude Code", { lock: { scoutLock: 1, images: {} }, release: "test", arch: "arm64" });
  expect(checkout).toEqual({ label: "standard scout image of Claude Code", release: "test", built: "checkout" });
  expect(imageWords(checkout)).toBe("standard scout image of Claude Code (vtest · built from this checkout, no pinned digest)");
  const card = runCard({ pet: "parent", decision: { task: "x", network: { mode: "open", entries: [] }, providers: [], secrets: [], values: [], valuesDigest: "", agent: { agent: "a", key: "k" }, resources: { cpus: 1, memoryMiB: 512 }, image: checkout, report: "owner", channel: "c", origin: "o", publicOrigin: "p", place: "p", placement: "thread" } });
  expect(card).toContain("🧰 Image: standard scout image of Claude Code (vtest · built from this checkout, no pinned digest)");
  expect(card).not.toContain("sha256");
});

test("the card's conditional lines: real secrets on the open internet, long data, hidden characters; never truncated: one too long refuses the spawn", async () => {
  const { scouts, access, house, launches } = fixture();
  access.set("work", house.secrets!.find((each) => each.name === "stripe")!, true);
  await scouts.spawn(parent, { task: "Pay\u{E0041}", network: "open", secrets: ["stripe"], values: { card: "4".repeat(300) } }); await settle();
  expect(launches[0]).toContain("⚠️ Real secrets on the open internet: a tricked scout can use them on their hosts and send data anywhere.");
  expect(launches[0]).toContain("⚠️ Data from parent is long (total 300 characters)");
  expect(launches[0]).toContain("Hidden characters removed: 1");
  expect(launches[0]).toContain("🌐 Network: open internet: <code>any host:443 (public)</code>, <code>any host:80 (public)</code>");
  // A card too long to show whole is refused before anything is kept (D-50).
  const before = scouts.list("work").length;
  await expect(scouts.spawn(parent, { task: "x", network: Array.from({ length: 32 }, (_, i) => `h${i}.${"a".repeat(60)}.example.com`), values: Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`v${i}`, "x"])) }).then(() => "spawned", (error: Error) => error.message)).resolves.toBeDefined();
  expect(scouts.list("work").length - before).toBeLessThanOrEqual(1);
  const card = (task: string) => runCard({ pet: "parent", decision: { task, network: { mode: "open", entries: [] }, providers: [], secrets: [], values: [], valuesDigest: "", agent: { agent: "a", key: "k" }, resources: { cpus: 1, memoryMiB: 512 }, image, report: "owner", channel: "c", origin: "o", publicOrigin: "p", place: "p", placement: "thread" } });
  expect(() => card("x".repeat(70_000))).toThrow("Too long to review here; nothing was done.");
  // QA m1: data alone has no hosts: warned as data that can go anywhere, never as secrets on their hosts.
  const decision = (over: Partial<ScoutDecision>): ScoutDecision => ({ task: "t", network: { mode: "open", entries: [] }, providers: [], secrets: [], values: [], valuesDigest: "", agent: { agent: "codex-app-server", key: "k" }, resources: { cpus: 2, memoryMiB: 2048 }, image, report: "owner", channel: "c", origin: "o", publicOrigin: "p", place: "p", placement: "thread", ...over });
  const dataOnly = runCard({ pet: "parent", decision: decision({ values: [{ name: "passport", size: 9 }] }) });
  expect(dataOnly).toContain("⚠️ Data from parent on the open internet: a tricked scout can send it anywhere.");
  expect(dataOnly).not.toContain("Real secrets");
  expect(runCard({ pet: "parent", decision: decision({ network: { mode: "limited", entries: [] }, values: [{ name: "passport", size: 9 }] }) })).not.toContain("on the open internet");
  expect(runCard({ pet: "parent", decision: decision({}) })).not.toContain("on the open internet");
  expect(scouts.list("work")[0]!.runtime).toBe("Claude Code · opus · 2 vCPU · 2 GiB"); // `house scout status`'s "runs on"
  // QA m12: the harness as people call it, never its id; its id only when no name is known.
  expect(runCard({ pet: "parent", decision: decision({}), harness: "Codex" })).toContain("runs on Codex · 2 vCPU · 2 GiB");
  expect(runCard({ pet: "parent", decision: decision({}) })).toContain("runs on codex-app-server · 2 vCPU · 2 GiB");
  await scouts.stop();
});

test("a secret's frozen intersection (amendment 3): only its hosts the whole network reaches, providers included; a host granted later fills none in", async () => {
  const { scouts, config, access, house } = fixture();
  for (const name of ["github", "stripe", "anthropic-extra"]) access.set("work", house.secrets!.find((each) => each.name === name)!, true);
  const { id } = await scouts.spawn(parent, { task: "x", network: ["api.github.com"], secrets: ["github", "stripe", "anthropic-extra"] }); await settle();
  const placed = placedScout(scouts, config)!.scout!.gatewaySecrets!;
  // stripe reaches none of its hosts: never placed. github: only api.github.com. The provider-host overlap is usable.
  expect(placed.map((each) => [each.name, each.hosts.map((host) => host.host)])).toEqual([["github", ["api.github.com"]], ["anthropic-extra", ["api.anthropic.com"]]]);
  // The owner grants api.stripe.com for the run: the grant card says secrets stay as approved, and nothing changes.
  expect(scouts.networkFacts("work", id)).toEqual(["🔑 Secrets stay as approved on its Run card: allowing this host fills none of them in."]);
  scouts.grantDecided("work", id);
  scouts.accessFact("work", id, "api.stripe.com", "temporary");
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github", "anthropic-extra"]);
  await scouts.stop();
});

test("what its owner reads of a run's secrets tells asked from usable: each with the hosts it is filled in on, partly, nowhere, or no longer", async () => {
  const { scouts, config, access, house } = fixture();
  for (const name of ["github", "stripe"]) access.set("work", house.secrets!.find((each) => each.name === name)!, true);
  // The owner's own start, limited to one host: github partly, stripe nowhere; its answer says so (it has no card).
  const started = await scouts.ownerSpawn("work", { task: "x", network: ["api.github.com"], secrets: ["github", "stripe"] }); await settle();
  expect(started.secrets).toEqual([{ name: "github", hosts: ["api.github.com:443"], unusable: ["uploads.github.com:443"] }, { name: "stripe", hosts: [], unusable: ["api.stripe.com:443"] }]);
  const view = () => runView(scouts.run("work", started.id)!);
  expect(view().secrets).toEqual(["github", "stripe"]);
  expect(view().secretHosts!.map(secretHostsWords)).toEqual(["github → api.github.com:443 (not uploads.github.com:443: not in its network)", "stripe: filled in nowhere (none of its hosts is in its network: api.stripe.com:443)"]);
  // Opted out while it runs: its record says so.
  access.set("work", house.secrets!.find((each) => each.name === "github")!, false);
  placedScout(scouts, config);
  expect(view().secretHosts!.map(secretHostsWords)[0]).toBe("github: no longer filled in");
  await scouts.stop();
});

test("every placement rechecks (amendment 4): opt-out drops the rule at once and says so, for the rest of the run; a rotation keeps it; deletion drops it for good; another binding ends the run", async () => {
  const { scouts, config, access, house, notices, logs } = fixture();
  const github = () => house.secrets!.find((each) => each.name === "github")!;
  for (const name of ["github", "stripe"]) access.set("work", house.secrets!.find((each) => each.name === name)!, true);
  const { id } = await scouts.spawn(parent, { task: "x", network: "open", secrets: ["github", "stripe"] }); await settle();
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github", "stripe"]);
  // Opted out while it runs: dropped at once, said in its thread once.
  access.set("work", house.secrets!.find((each) => each.name === "stripe")!, false);
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github"]);
  placedScout(scouts, config);
  await settle();
  expect(notices.filter((line) => line.includes("stripe"))).toEqual(["🔑 your human no longer allows scouts to use stripe: it is no longer filled in for this scout."]);
  // Its value rotated: the same binding, still filled in.
  github().value = "rotated-github-value";
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github"]);
  // Opted in again: once dropped, dropped for this run (its decision no longer holds it), with no second notice.
  access.set("work", house.secrets!.find((each) => each.name === "stripe")!, true);
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github"]);
  await settle();
  expect(notices.filter((line) => line.includes("stripe"))).toHaveLength(1);
  // Made again with another header: another binding. The run ends, never placed again.
  const saved = structuredClone(github());
  house.secrets = house.secrets!.map((each) => each.name === "github" ? { ...each, header: "x-github" } : each);
  expect(placedScout(scouts, config)).toBeUndefined();
  await settle();
  expect(scouts.run("work", id)!.status).toBe("cancelled");
  expect(notices.at(-1)).toContain("Something you approved changed (secret github changed (its hosts, header, variable or source))");
  expect(logs.some((line) => line.includes("ended: something its human approved changed"))).toBe(true);
  // Another run: deleted, then made again exactly as it was: dropped meanwhile, and not back for that run either.
  house.secrets = house.secrets!.map((each) => each.name === "github" ? saved : each);
  const again = await scouts.spawn(parent, { task: "y", network: "open", secrets: ["github"] }); await settle();
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets!.map((each) => each.name)).toEqual(["github"]);
  house.secrets = house.secrets!.filter((each) => each.name !== "github");
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets).toEqual([]);
  house.secrets!.push({ ...saved, value: "made-again" });
  expect(placedScout(scouts, config)!.scout!.gatewaySecrets).toEqual([]);
  expect(scouts.run("work", again.id)!.status).toBe("running");
  // Even a placement that bypassed the service holds: the gateway's own filter keeps only what is still bound.
  const grant = { name: "github", hosts: saved.hosts, header: saved.header, env: saved.env, placeholder: "household-secret-github", binding: secretBinding(saved) };
  expect(stillBound([grant], [{ ...saved, header: "x-github" }])).toEqual([]);
  expect(stillBound([grant], [saved])).toEqual([grant]);
  await scouts.stop();
});

test("rechecks before every step of a start (amendment 4): a secret rebound, the harness or its image changed, the workspace paused, the bot's access lost: ended, never widened", async () => {
  const steps = async (change: (f: ReturnType<typeof fixture>) => void, words: string, at: "card" | "pull" = "card") => {
    let pull!: () => void;
    const pulling = new Promise<void>((resolve) => { pull = resolve; });
    let paused: string | undefined, admitted = true;
    const f = fixture({ run: false, extra: { paused: () => paused, admission: () => () => admitted, ...(at === "pull" ? { launch: async () => { await pulling; } } : {}) } });
    f.access.set("work", f.house.secrets!.find((each) => each.name === "github")!, true);
    const hooks = { pause: () => { paused = "a wrong owner"; }, revoke: () => { admitted = false; } };
    const { id } = await f.scouts.spawn(parent, { task: "x", network: "open", secrets: ["github"] }); await settle();
    if (at === "card") { change(Object.assign(f, hooks)); f.cards[0]!.resolve("yes"); }
    else { f.cards[0]!.resolve("yes"); await settle(); change(Object.assign(f, hooks)); pull(); }
    await settle();
    const r = f.scouts.run("work", id)!;
    expect([words, r.status]).toEqual([words, "cancelled"]);
    expect(f.sent.filter((each) => each.pet === id)).toEqual([]); // no task ever sent
    await f.scouts.stop();
    return f;
  };
  await steps((f) => { f.house.secrets!.find((each) => each.name === "github")!.hosts.push({ host: "evil.example", port: 443 }); }, "a secret rebound before Run");
  await steps((f) => { f.house.scoutAgent = { agent: "codex-app-server", key: "codex" }; }, "the harness changed before Run");
  await steps((f) => { f.setHarness({ label: "Claude Code", providers, image: { ...image, digest: "sha256:ffffffffffff" } }); }, "the image changed before Run");
  await steps((f) => { f.setHarness({ label: "Claude Code", providers: [...providers, { host: "more.example", port: 443, reach: "public" }], image }); }, "the providers changed before Run");
  await steps((f) => { (f as unknown as { pause(): void }).pause(); }, "paused before Run");
  await steps((f) => { (f as unknown as { revoke(): void }).revoke(); }, "access lost before Run");
  // During the image pull (the reload that makes its VM): an opt-out, a rebinding.
  await steps((f) => { f.access.set("work", f.house.secrets!.find((each) => each.name === "github")!, false); }, "opted out during the pull", "pull");
  await steps((f) => { f.house.secrets!.find((each) => each.name === "github")!.header = "x-other"; }, "rebound during the pull", "pull");
});

test("an opt-out while it starts ends the start even when a placement refresh drops the rule first: what was approved stays as approved until the task is sent", async () => {
  for (const during of ["delivery", "launch", "and back"] as const) {
    let f!: ReturnType<typeof fixture>;
    const github = () => f.house.secrets!.find((each) => each.name === "github")!;
    // Opted out, a refresh drops the rule; "and back": allowed again before the next check, the rule still withdrawn.
    const optOutAndRefresh = () => { f.access.set("work", github(), false); f.scouts.expanded(f.config); if (during === "and back") f.access.set("work", github(), true); };
    f = fixture({ extra: {
      secret: async (_r, key, value) => { f.delivered.push({ key, value }); if (during !== "launch" && key === "city") optOutAndRefresh(); },
      ...(during === "launch" ? { launch: async () => { if (f.scouts.list("work").some((run) => run.status === "running")) optOutAndRefresh(); } } : {}),
    } });
    f.access.set("work", f.house.secrets!.find((each) => each.name === "github")!, true);
    const { id } = await f.scouts.spawn(parent, { task: "Find a route", network: "open", secrets: ["github"], values: { city: "Andorra", date: "tomorrow" } }); await settle();
    expect([during, f.scouts.run("work", id)!.status]).toEqual([during, "cancelled"]);
    expect(f.delivered.map((each) => each.key)).toEqual(during === "launch" ? [] : ["city"]);
    expect(f.notices.some((text) => text.includes("is ready"))).toBe(false);
    expect(f.sent.filter((each) => each.pet === id)).toEqual([]);
    await f.scouts.stop();
  }
});

test("the owner's own run: a value the owner gave that can't be delivered ends its request, and the scout is told; nothing waits for a decision no one can make", async () => {
  const f = fixture({ extra: { secret: async () => { throw new Error("exec failed"); } } });
  f.scouts.onOwnerAsk(async () => {});
  const { id } = await f.scouts.ownerSpawn("work", { task: "Find a route", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "city");
  await expect(f.scouts.ownerSecret(self, "city", "Andorra", undefined, async () => "yes")).rejects.toThrow("exec failed");
  expect(f.scouts.run("work", id)!.secretRequests).toEqual([{ key: "city", status: "refused" }]);
  expect(f.sent.at(-1)).toEqual({ pet: id, text: "Household: secret city could not be delivered. Go on without it, or finish as blocked." });
  // Its private confirmation card could not be shown: the request ends the same, nothing delivered, the scout told.
  await f.scouts.askSecret(self, "date");
  await expect(f.scouts.ownerSecret(self, "date", "tomorrow", undefined, async () => { throw new Error("card not shown"); })).rejects.toThrow("card not shown");
  expect(f.scouts.run("work", id)!.secretRequests.find((each) => each.key === "date")).toEqual({ key: "date", status: "refused" });
  expect(f.sent.at(-1)).toEqual({ pet: id, text: "Household: secret date could not be delivered. Go on without it, or finish as blocked." });
  expect(f.delivered).toEqual([]);
  await f.scouts.stop();
});

test("the image on the card is the one the runtime resolves for its VM, resolved as it starts again; another by then ends it", async () => {
  let resolved: ScoutDecision["image"] | { problem: string } = { label: "Claude Code image", release: "0.29.0", digest: `sha256:${"4".repeat(64)}` };
  const f = fixture({ run: false, extra: { image: async () => resolved } });
  const { id } = await f.scouts.spawn(parent, { task: "x", network: "open" }); await settle();
  expect(f.launches[0]).toContain(`🧰 Image: Claude Code image (v0.29.0 · <code>sha256:444444444444</code>)`);
  expect(f.launches[0]).not.toContain("0123456789ab"); // never the harness's own say
  expect((await f.scouts.catalog(parent) as { image: unknown }).image).toEqual(resolved); // the bot's catalog says the same
  resolved = { label: "Claude Code image", release: "0.29.0", built: "checkout" };
  f.cards[0]!.resolve("yes"); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("cancelled");
  expect(f.prepared).toEqual([]);
  resolved = { problem: "no pinned image for this machine" };
  await expect(f.scouts.spawn(parent, { task: "x", network: "open" })).rejects.toThrow("Scouts can't run now: no pinned image for this machine");
  await f.scouts.stop();
});

test("a bot's run: an escalated value whose private card could not be shown leaves the request to its bot, which is told to decide again", async () => {
  const f = fixture();
  const { id } = await f.scouts.spawn(parent, { task: "Find a route", network: "open" }); await settle();
  await f.scouts.askSecret({ house: "work", pet: id }, "city");
  await expect(f.scouts.ownerSecret({ house: "work", pet: id }, "city", "Andorra", undefined, async () => { throw new Error("card not shown"); })).rejects.toThrow("card not shown");
  expect(f.scouts.run("work", id)!.secretRequests).toEqual([{ key: "city", status: "pending" }]);
  expect(f.sent.at(-1)).toMatchObject({ pet: "parent", text: expect.stringContaining(`scout ${id}'s secret city: your human's answer could not be taken. Decide again`) });
  await f.scouts.stop();
});

test("values go into the VM after it is ready and before anything else reaches it: the ready notice and the task come after the last one", async () => {
  const order: string[] = [];
  const f = fixture({ extra: { ready: async () => { order.push("ready"); return true; }, secret: async (_r, key) => { order.push(`value ${key}`); }, notice: async (_r, text) => { if (text.includes("is ready")) order.push("ready notice"); }, send: (_h, pet) => { order.push(pet === "parent" ? "to its bot" : "task"); } } });
  await f.scouts.spawn(parent, { task: "Find a route", network: "open", values: { city: "Andorra", date: "tomorrow" } }); await settle();
  // Its bot is told it is starting as Run is pressed (QA m2), before anything of it is made.
  expect(order).toEqual(["to its bot", "ready", "value city", "value date", "ready notice", "task"]);
  await f.scouts.stop();
});

test("values: what was approved is checked again after each one is delivered: scouts turned off during the first, the second is never sent, nor the ready notice or the task", async () => {
  let f!: ReturnType<typeof fixture>;
  f = fixture({ extra: { secret: async (_r, key, value) => { f.delivered.push({ key, value }); if (key === "city") f.house.features = { scouts: false }; } } });
  const { id } = await f.scouts.spawn(parent, { task: "Find a route", network: "open", values: { city: "Andorra", date: "tomorrow" } }); await settle();
  expect(f.delivered.map((each) => each.key)).toEqual(["city"]);
  expect(f.scouts.run("work", id)!.status).toBe("cancelled");
  expect(f.notices.some((text) => text.includes("is ready"))).toBe(false);
  expect(f.sent.filter((each) => each.pet === id)).toEqual([]);
  await f.scouts.stop();
});

test("the frozen decision binds the place too: a run whose conversation is gone, or whose bot was replaced, before Run is not started", async () => {
  let current = "first";
  const f = fixture({ run: false, extra: { parentIdentity: () => current } });
  const { id } = await f.scouts.spawn(parent, { task: "x", network: "open" }); await settle();
  current = "second";
  f.cards[0]!.resolve("yes"); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("cancelled");
  const g = fixture({ run: false });
  const other = await g.scouts.spawn(parent, { task: "x", network: "open" }); await settle();
  (g.house.channels[0] as { pets: string[] }).pets = [];
  g.cards[0]!.resolve("yes"); await settle();
  expect(g.scouts.run("work", other.id)!.status).toBe("cancelled");
  await f.scouts.stop(); await g.scouts.stop();
});

test("a new run's row is one v0.28 reads (amendment 11): its standard definition, no capabilities, a name it shows, its size counted", async () => {
  const { scouts, registry } = fixture();
  const { id } = await scouts.spawn(parent, { task: "Find tickets", network: "open", values: { pin: "pin-value-xyz" } }); await settle();
  const row = registry.list("scout").find((each) => each.agentId === id)!;
  // Written whole, as v0.28's code expects a run of its own: no field it reads left for its defaults to fill.
  expect(JSON.parse(row.data)).toMatchObject({ scout: "scout", capabilities: [], definition: { name: "scout", title: "Scout", description: expect.any(String), instructions: "", capabilities: [], agent: "claude-code-tmux", key: "claude", model: "opus", resources: { cpus: 2, memoryMiB: 2048 } } });
  const old = v028ReadRun(row.data);
  expect(old.blueprint).toBeUndefined(); // v0.28 calls a run of "scout" an assembled one, not a named scout's
  expect(v028RunView(old as never)).toMatchObject({ id, scout: "scout", capabilities: [], parent: "parent", task: "Find tickets", status: "running" });
  expect(v028RunName(old as never)).toBe("🧭 Scout #1");
  expect(old.definition.resources).toEqual({ cpus: 2, memoryMiB: 2048 });
  expect(row).toMatchObject({ cpus: 2, memoryMiB: 2048, state: "active" });
  expect(row.data).not.toContain("pin-value-xyz");
  await scouts.stop();
});

test("an old run row is kept as read through every write (amendment 11): its scout's name, template, routine flag and capabilities stay", async () => {
  const registry = memoryAgents();
  const legacy = { id: "scout-old", house: "work", scout: "general", template: "general", routine: true, probe: false, parent: "parent", task: "old", report: "owner", status: "running", createdAt: 1, steps: 2, actions: [], secretRequests: [], files: [], setupFailure: "kept", custom: { field: 1 },
    capabilities: [{ name: "browser", install: "npm i -g playwright", network: { any: true, allow: [] }, keys: [] }], definition: { name: "general", title: "General", description: "x", instructions: "", capabilities: ["browser"], agent: "claude-code-tmux", key: "claude", resources: { cpus: 2, memoryMiB: 2048 } } };
  seedAgents(registry, { scouts: [legacy as never] });
  const scouts = new Scouts({ registry, log: () => {}, now: () => 5, discard: () => {} } as unknown as ScoutDeps);
  const [stored] = storedRuns(registry) as unknown as Record<string, unknown>[];
  // Only what a restart always did (it was running: cancelled, its cleanup pending): every field of it kept.
  expect(stored).toEqual({ ...legacy, status: "cancelled", endedAt: 5, cleanupPending: true });
  expect(v028RunView(v028ReadRun(registry.list("scout")[0]!.data) as never)).toMatchObject({ blueprint: "general", routine: true, capabilities: ["browser"] });
  await scouts.stop();
});

test("an intermediate main boot, then an unrelated edit, then the final build: rows stay lossless and v0.28 still reads them", async () => {
  const registry = memoryAgents();
  const legacy = { id: "scout-old", house: "work", scout: "meter", blueprint: "meter", parent: "parent", task: "old", report: "owner", status: "done", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [{ name: "meter" }], definition: { name: "meter", description: "x", instructions: "", capabilities: ["meter"], agent: "a", key: "k", resources: { cpus: 1, memoryMiB: 512 } } };
  seedAgents(registry, { scouts: [legacy as never] });
  const first = new Scouts({ registry, log: () => {} } as unknown as ScoutDeps); // the intermediate boot
  first.stampParents(() => "incarnation-1"); // an unrelated write to the row
  await first.stop();
  const second = new Scouts({ registry, log: () => {} } as unknown as ScoutDeps); // the final build
  expect(storedRuns(registry)[0]).toEqual({ ...legacy, parentIncarnation: "incarnation-1" } as never);
  expect(v028RunView(v028ReadRun(registry.list("scout")[0]!.data) as never)).toMatchObject({ blueprint: "meter", capabilities: ["meter"] });
  await second.stop();
});

test("going back to v0.28 and up again with a v0.29 run on record: v0.28 reads and rewrites its row, and this release reads every field it wrote back", async () => {
  const f = fixture();
  for (const name of ["github"]) f.access.set("work", f.house.secrets!.find((each) => each.name === name)!, true);
  const { id } = await f.scouts.spawn(parent, { task: "Find a route", network: ["api.github.com"], secrets: ["github"], values: { city: "Andorra" } }); await settle();
  await f.scouts.cancel(parent, id); await settle();
  await f.scouts.stop();
  const written = storedRuns(f.registry).find((each) => each.id === id)!;
  // v0.28 boots: takes each row in (its defaults) and writes it back whole, as its constructor does.
  for (const row of f.registry.list("scout")) { const read = v028ReadRun(row.data); f.registry.update(row.agentId, scoutProjection(read as never), JSON.stringify(read)); }
  expect(v028RunView(v028ReadRun(f.registry.list("scout").find((row) => row.agentId === id)!.data) as never)).toMatchObject({ id, task: "Find a route", status: "cancelled", capabilities: [] });
  // Up again: what this release wrote is there as it wrote it.
  const again = new Scouts({ registry: f.registry, log: () => {} } as unknown as ScoutDeps);
  expect(storedRuns(f.registry).find((each) => each.id === id)).toEqual(written);
  expect(runView(again.run("work", id)!)).toMatchObject({ network: "only api.github.com", secretHosts: [{ name: "github", hosts: ["api.github.com:443"], unusable: ["uploads.github.com:443"] }], values: [{ name: "city", size: 7 }], image });
  await again.stop();
});

test("the bot's own view stays facts only: status counts, never domain names or text; it cancels any run of its workspace; the report reaches it only on Pass", async () => {
  const { scouts, cards, sent } = fixture();
  const { id } = await scouts.spawn(parent, { task: "Secret plan", network: "open", report: "pet" }); await settle();
  scouts.networkFact("work", id, "tickets.example.com:443", "ALLOW");
  scouts.networkFact("work", id, "cdn.example.net:443", "ALLOW");
  const status = scouts.status(parent, id);
  expect(status.domains.total).toBe(2);
  expect(JSON.stringify(status)).not.toMatch(/example|Secret plan/);
  expect(await scouts.catalog(parent)).toMatchObject({ secrets: [] });
  await scouts.parentSend({ house: "work", pet: id }, "Bus at 08:15, €22");
  expect(sent.some((each) => each.pet === "parent" && each.text.includes("08:15"))).toBe(false);
  cards[0]!.resolve("yes"); await settle();
  expect(sent.some((each) => each.pet === "parent" && each.text.includes("Bus at 08:15"))).toBe(true);
  await scouts.cancel({ house: "work", pet: "other" }, id);
  expect(scouts.status(parent, id).status).toBe("cancelled");
  await scouts.stop();
});

test("secret_ask: a name only; only the calling bot is told; its refusal is final; its give waits for the owner's Allow, then goes into the VM's memory", async () => {
  const { scouts, cards, sent, delivered } = fixture();
  const { id } = await scouts.spawn(parent, { task: "Buy", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await expect(scouts.askSecret(self, "Passport Number")).rejects.toThrow("key must match");
  await scouts.askSecret(self, "ssh_key");
  expect(sent.filter((each) => each.text.includes("asks you for secret ssh_key")).map((each) => each.pet)).toEqual(["parent"]);
  await scouts.refuseSecret(parent, id, "ssh_key");
  await expect(scouts.giveSecret(parent, id, "ssh_key", "x")).rejects.toThrow("No pending request");
  await scouts.askSecret(self, "passport_number");
  await scouts.giveSecret(parent, id, "passport_number", "X1234567Z"); await settle();
  expect(delivered).toEqual([]); // not before the owner's Allow
  expect(cards.at(-1)!.text).toContain("Secret: <code>passport_number</code>");
  expect(cards.at(-1)!.text).not.toContain("X1234567Z");
  cards.at(-1)!.resolve("yes"); await settle();
  expect(delivered).toEqual([{ key: "passport_number", value: "X1234567Z" }]);
  expect(scouts.status(parent, id).secret_requests).toEqual([{ key: "ssh_key", status: "refused" }, { key: "passport_number", status: "given" }]);
  await scouts.stop();
});

test("the scouts block and the catalog name no earlier scout; the catalog lists only secrets allowed for scouts, with their hosts", async () => {
  const { scoutsBlock } = await import("../../src/core/scouts");
  const { scouts, access, house } = fixture();
  (house as unknown as { legacyScouts: unknown }).legacyScouts = { scouts: [{ name: "prod-ops" }], capabilities: ["heroku-cli"], vmKeys: [], defaultScout: false };
  access.set("work", house.secrets!.find((each) => each.name === "github")!, true);
  access.set("work", house.secrets!.find((each) => each.name === "vault")!, true);
  const catalog = await scouts.catalog(parent);
  expect(catalog.secrets).toEqual([{ name: "github", hosts: ["api.github.com", "uploads.github.com"], header: "authorization" }]);
  const said = JSON.stringify(catalog) + scoutsBlock(house);
  for (const name of ["prod-ops", "heroku-cli"]) expect(said).not.toContain(name);
  await scouts.stop();
});

test("a pet placed with a scout's frozen secrets keeps only those still bound (the reload's own filter), whatever the run's memory says", () => {
  const github = secret("github", { hosts: [{ host: "api.github.com", port: 443 }] });
  const grant = { name: "github", hosts: github.hosts, header: github.header, env: github.env, placeholder: "household-secret-github", binding: secretBinding(github) };
  const pet = { name: "scout-1", scout: { definition: "scout", parent: "parent", homePath: "/tmp", instructions: "", network: { kind: "allowlist", allow: [] }, gatewaySecrets: [grant] } } as unknown as Pet;
  expect(stillBound(pet.scout!.gatewaySecrets!, [github])).toEqual([grant]);
  expect(stillBound(pet.scout!.gatewaySecrets!, [{ ...github, env: "OTHER" }])).toEqual([]);
  expect(stillBound([{ ...grant, binding: undefined }], [github])).toEqual([]); // a scout's rule without a binding is none
});

/** A preparation of a run's image the test settles by hand: each waiter's signal, and what it resolves to. */
function heldImage() {
  const waits: { signal: AbortSignal; decision: ScoutDecision; resolve: (image: PreparedImage) => void; reject: (error: Error) => void }[] = [];
  const imageReady: ScoutDeps["imageReady"] = (_r, decision, signal) => new Promise<PreparedImage>((resolve, reject) => {
    waits.push({ signal, decision, resolve, reject });
    signal.addEventListener("abort", () => reject(new Error("no longer waited for")), { once: true });
  });
  return { waits, imageReady };
}
const READY_IMAGE: PreparedImage = { kind: "pinned", ref: "registry.example/household-scout-claude-code-tmux@sha256:1", id: image.digest, pin: { ref: "registry.example/household-scout-claude-code-tmux@sha256:1", manifest: `sha256:${"1".repeat(64)}`, config: image.digest, index: `sha256:${"5".repeat(64)}` } };

test("after Run, its image is made ready off the reload queue before anything is placed; what was made ready is what its VM is placed with", async () => {
  const { waits, imageReady } = heldImage();
  let launched = 0;
  const placedWith: unknown[] = [];
  const f = fixture({ extra: { imageReady, launch: async () => { launched++; }, prepare: async (r, decision, prepared) => { placedWith.push(prepared); return { definition: r.scout, parent: r.parent, homePath: "/tmp/run", skillsPath: "/tmp/skills", instructions: "", image: decision.image, ...(prepared ? { prepared } : {}), network: { kind: "allowlist", allow: decision.network.entries.map((entry) => ({ ...entry })) } }; } } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(waits).toHaveLength(1);
  expect(waits[0]!.decision.image).toEqual(image); // the image its card froze
  expect(placedWith).toEqual([]);
  expect(launched).toBe(0);
  expect(placedScout(f.scouts, f.config)).toBeUndefined(); // nothing placed while its image is made ready
  waits[0]!.resolve(READY_IMAGE); await settle();
  expect(placedWith).toEqual([READY_IMAGE]);
  expect(launched).toBe(1);
  expect(placedScout(f.scouts, f.config)!.scout!.prepared).toEqual(READY_IMAGE);
  expect(f.sent.some((each) => each.pet === id && each.text.includes("Find tickets"))).toBe(true);
  await f.scouts.stop();
});

test("a run whose image cannot be made ready ends failed, told no task; one cancelled while it waits stops its own wait, and nothing of it is placed", async () => {
  const { waits, imageReady } = heldImage();
  let launched = 0;
  const f = fixture({ extra: { imageReady, launch: async () => { launched++; } } });
  const failed = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  waits[0]!.reject(new Error("could not download the image")); await settle();
  expect(f.scouts.run("work", failed.id)!.status).toBe("failed");
  expect(f.logs.some((line) => line.includes(`scout work/${failed.id}: not started: image-unavailable (its image could not be made ready (could not download the image))`))).toBe(true);
  const cancelled = await f.scouts.spawn(parent, { task: "Find more tickets", network: "open" }); await settle();
  expect(waits[1]!.signal.aborted).toBe(false);
  await f.scouts.cancel(parent, cancelled.id); await settle();
  expect(waits[1]!.signal.aborted).toBe(true);
  expect(f.scouts.run("work", cancelled.id)!.status).toBe("cancelled"); // its end, never a failure
  expect(f.prepared).toEqual([]);
  expect(launched).toBe(2); // only the cleanups' reloads: nothing was placed
  expect(f.sent.filter((each) => each.pet === failed.id || each.pet === cancelled.id)).toEqual([]);
  await f.scouts.stop();
});

test("a VM its reload did not make (its image gone, its create failed) ends that run with that outcome, told no task", async () => {
  let outcome: "image-missing" | "create-failed" = "image-missing";
  // The reload that places it does not make its VM: the daemon tells the run so (app/daemon.ts), before the launch returns.
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ extra: { launch: async () => { const placed = placedScout(f!.scouts, f!.config); if (placed) f!.scouts.placementFailed("work", placed.name, outcome, outcome === "image-missing" ? "its image is gone; run it again" : "its VM could not be made (boom)"); } } });
  for (const each of ["image-missing", "create-failed"] as const) {
    outcome = each;
    const { id } = await f.scouts.spawn(parent, { task: `Task ${each}`, network: "open" }); await settle();
    expect([each, f.scouts.run("work", id)!.status]).toEqual([each, "failed"]);
    expect(f.logs.some((line) => line.includes(`scout work/${id}: not started: ${each}`))).toBe(true);
    expect(f.sent.filter((sent) => sent.pet === id)).toEqual([]);
  }
  await f.scouts.stop();
});

test("its send gate: closed before it can be placed, opened with its task once it is ready; dropped when it ends without it", async () => {
  const order: string[] = [];
  const gates = { gate: (_h: string, id: string) => { order.push(`gate ${id}`); }, open: (_h: string, id: string, text: string) => { order.push(`open ${id} ${text.includes("Find tickets") ? "task" : "?"}`); }, drop: (_h: string, id: string) => { order.push(`drop ${id}`); } };
  let ready = true;
  const f = fixture({ extra: { ...gates, launch: async () => { order.push("launch"); }, ready: async () => ready } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(order.slice(0, 3)).toEqual([`gate ${id}`, "launch", `open ${id} task`]);
  expect(f.sent.filter((each) => each.pet === id)).toEqual([]); // its task went through the gate, not around it
  // One whose agent never comes up: its gate dropped as it ends, never opened.
  ready = false;
  order.length = 0;
  const other = await f.scouts.spawn(parent, { task: "Find tickets again", network: "open" }); await settle();
  expect(order).toContain(`drop ${other.id}`);
  expect(order).not.toContain(`open ${other.id} task`);
  await f.scouts.stop();
});

test("an approved run getting its image ready reads as preparing (its record still says waiting_approval, as v0.28 reads it); its bot is told it is starting; its launch card says how it goes, and why it failed", async () => {
  const { waits, imageReady } = heldImage();
  const rewrites: string[] = [];
  const f = fixture({ extra: {
    imageReady,
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async (_r, _notice, text) => { rewrites.push(text); },
  } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  const r = f.scouts.run("work", id)!;
  expect(r.status).toBe("waiting_approval"); // the durable record, unchanged
  expect(f.scouts.live("work", id)).toEqual({ stage: "preparing" });
  expect(runView(r, f.scouts.live("work", id))).toMatchObject({ status: "waiting_approval", stage: "preparing" });
  expect((f.scouts.status(parent, id) as { stage?: string }).stage).toBe("preparing");
  // QA m2: its bot reads it as preparing too, never as waiting for its human's Run; and is told it is starting.
  expect(f.scouts.status(parent, id).status).toBe("preparing");
  expect(f.scouts.running(parent).map((each) => each.status)).toEqual(["preparing"]);
  expect(f.sent.filter((each) => each.pet === "parent").map((each) => each.text)).toEqual([`Household: scout ${id} is starting: your human pressed Run, and it is getting ready. You hear when it ends; scout_status says how it goes meanwhile. This is an internal notice, not a message from your human.`]);
  await expect(f.scouts.send(parent, id, "one more thing")).rejects.toThrow("Scout is still starting: your human pressed Run and it is getting ready");
  expect(rewrites.at(-1)).toContain("⏳ Getting its image ready…");
  waits[0]!.reject(new Error("could not download the standard scout image")); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(f.scouts.live("work", id)).toEqual({ startFailure: "its image could not be made ready (could not download the standard scout image)" });
  expect(runView(f.scouts.run("work", id)!, f.scouts.live("work", id))).toMatchObject({ status: "failed", startFailure: expect.stringContaining("could not download") });
  expect(rewrites.at(-1)).toContain("❌ Could not start: its image could not be made ready");
  // A run not approved yet: as before.
  const g = fixture({ run: false });
  const pending = await g.scouts.spawn(parent, { task: "Wait", network: "open" }); await settle();
  expect(g.scouts.live("work", pending.id)).toEqual({});
  await expect(g.scouts.send(parent, pending.id, "x")).rejects.toThrow("your human has not pressed Run");
  expect(g.scouts.status(parent, pending.id).status).toBe("waiting_approval");
  expect(g.sent.filter((each) => each.pet === "parent")).toEqual([]); // not told it is starting before its Run
  await f.scouts.stop(); await g.scouts.stop();
});

test("a started run whose VM a later reload cannot make again ends, failed, its allocation freed; outside the reload that said so", async () => {
  const f = fixture();
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("running");
  expect(placedScout(f.scouts, f.config)?.name).toBe(id);
  f.scouts.placementFailed("work", id, "image-missing", "its image is gone; run it again");
  expect(f.scouts.run("work", id)!.status).toBe("running"); // not inside the reload's own call
  await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(placedScout(f.scouts, f.config)).toBeUndefined();
  expect(f.logs.some((line) => line.includes(`scout work/${id}: stopped: image-missing (its image is gone; run it again)`))).toBe(true);
  await f.scouts.stop();
});

for (const outcome of ["image-missing", "create-failed"] as const) {
  test(`a later reload's failure (${outcome}) while its start still waits on the messenger: no task, its gate never opened, it ends`, async () => {
    const order: string[] = [];
    let release!: () => void;
    const notified = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture({ extra: {
      gate: (_h, id) => { order.push(`gate ${id}`); }, open: (_h, id) => { order.push(`open ${id}`); }, drop: (_h, id) => { order.push(`drop ${id}`); },
      // The "starts on the task" notice held on the messenger, as a slow chat does.
      notice: async (_r, text) => { if (text.includes("starts on the task")) await notified; },
    } });
    const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
    expect(order).toEqual([`gate ${id}`]); // placed and ready; its notice still going out
    // Meanwhile another reload remade its VM, or found it gone, and could not make it.
    // Its notice goes out in the same turn, before the cleanup (outside the reload) has run: still no task.
    f.scouts.placementFailed("work", id, outcome, outcome === "image-missing" ? "its image is gone; run it again" : "its VM could not be made (boom)");
    release(); await settle();
    expect(order).not.toContain(`open ${id}`);
    expect(f.sent.filter((each) => each.pet === id)).toEqual([]);
    expect(f.scouts.run("work", id)!.status).toBe("failed");
    expect(placedScout(f.scouts, f.config)).toBeUndefined();
    expect(f.logs.some((line) => line.includes(`scout work/${id}: stopped: ${outcome}`))).toBe(true);
    await f.scouts.stop();
  });
}

/** A launch card the test posts, its edits recorded in order and the text it shows as each edit lands; `holdNext` holds the next one until released. */
function launchCard() {
  const edits: string[] = [];
  let shown = "";
  let held: Promise<void> | undefined;
  return {
    edits, shown: () => shown,
    holdNext: () => { let release!: () => void; held = new Promise<void>((resolve) => { release = resolve; }); return release; },
    extra: {
      choose: async (_caller: unknown, card: { posted?: (notice: never) => void }) => { card.posted?.({ place: "pet:parent@telegram:x", ref: "post-1" } as never); return "yes" as const; },
      rewrite: async (_r: unknown, _notice: unknown, text: string) => { edits.push(text); const wait = held; held = undefined; if (wait) await wait; shown = text; },
    } as unknown as Partial<ScoutDeps>,
  };
}

test("the launch card's last word, before its thread is there: a cancel, a change of what was approved, a failure; edits one at a time, so a late one never covers it", async () => {
  // Cancelled while its image is made ready.
  const a = heldImage(), cancelCard = launchCard();
  const f = fixture({ extra: { imageReady: a.imageReady, ...cancelCard.extra } });
  const cancelled = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(cancelCard.shown()).toContain("⏳ Getting its image ready…");
  await f.scouts.cancel(parent, cancelled.id); await settle();
  expect(cancelCard.shown()).toContain("⏹ Stopped");
  // What was approved changed while it waited (its harness's model): said so, the reason kept.
  const b = heldImage(), changeCard = launchCard();
  const g = fixture({ extra: { imageReady: b.imageReady, ...changeCard.extra } });
  await g.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  g.house.scoutAgent = { ...g.house.scoutAgent!, model: "sonnet" };
  b.waits[0]!.resolve(READY_IMAGE); await settle();
  expect(changeCard.shown()).toContain("⏹ Not started: something you approved changed (the scouts' harness)");
  expect(changeCard.edits.at(-1)).toContain("something you approved changed"); // no generic word after it
  // Its first edit ("getting ready") still in flight as its image fails: the failure lands after it, never under it.
  const c = heldImage(), failCard = launchCard();
  const h = fixture({ extra: { imageReady: c.imageReady, ...failCard.extra } });
  const release = failCard.holdNext();
  await h.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  c.waits[0]!.reject(new Error("could not download the standard scout image")); await settle();
  expect(failCard.edits).toHaveLength(1); // the failure's edit waits for the first one
  release(); await settle();
  expect(failCard.shown()).toContain("❌ Could not start: its image could not be made ready (could not download the standard scout image)");
  expect(failCard.edits).toHaveLength(2);
  await f.scouts.stop(); await g.scouts.stop(); await h.scouts.stop();
});

test("a message its human passed that its send gate cannot keep (too many wait while it starts): its calling bot is told, never silently lost", async () => {
  let scoutId = "";
  const f = fixture({ extra: { send: (_h, pet, text) => { f.sent.push({ pet, text }); return pet === scoutId ? false : undefined; } } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  scoutId = id;
  await f.scouts.send(parent, id, "one more detail");
  await settle();
  f.cards.find((card) => card.text.includes("wants to tell"))!.resolve("yes"); await settle();
  expect(f.sent.some((each) => each.pet === "parent" && each.text.includes(`your message to scout ${id} was passed by your human but not delivered: too many messages wait for it while it starts`))).toBe(true);
  await f.scouts.stop();
});

/*
 * QA of the released v0.29.0 (qa290vm): a running scout whose VM is gone ends rather than being made again blank (M2);
 * the launch card's last word after a failed start (m1); the closing notice's words (m2); an owner's run card (m3);
 * secret cards that keep which scout got which secret (m5); and what the service forgets as a run ends.
 */

test("a run's VM may be booted once (QA M2, review 1): from its published launch until the first reload that makes it or fails to place it; a reload that skipped it leaves it; never once it ended", async () => {
  const seen: boolean[] = [];
  let f: ReturnType<typeof fixture> | undefined;
  let make: "skip" | "make" | "fail" = "make";
  f = fixture({ extra: { launch: async () => {
    const placed = placedScout(f!.scouts, f!.config);
    if (!placed) return;
    seen.push(f!.scouts.mayMake("work", placed.name));
    if (make === "make") f!.scouts.vmMade("work", placed.name);
    if (make === "fail") f!.scouts.placementFailed("work", placed.name, "image-missing", "its image is gone; run it again");
  } } });
  expect(f.scouts.mayMake("work", "scout-unknown")).toBe(false);
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("running");
  expect(seen).toEqual([true]); // its own launch, or any reload before it that reads it published
  expect(f.scouts.mayMake("work", id)).toBe(false); // made: never booted again, by any reload
  await f.scouts.cancel(parent, id); await settle();
  expect(f.scouts.mayMake("work", id)).toBe(false);
  // A reload that placed nothing of it (it lapsed there): the permission stays, for the reload that makes it.
  make = "skip";
  const skipped = await f.scouts.spawn(parent, { task: "Find more", network: "open" }); await settle();
  expect(f.scouts.mayMake("work", skipped.id)).toBe(true);
  f.scouts.vmMade("work", skipped.id);
  expect(f.scouts.mayMake("work", skipped.id)).toBe(false);
  await f.scouts.cancel(parent, skipped.id); await settle();
  // One whose placement failed: no other reload boots it; it ends with that failure.
  make = "fail";
  const failed = await f.scouts.spawn(parent, { task: "Find again", network: "open" }); await settle();
  expect(f.scouts.run("work", failed.id)!.status).toBe("failed");
  expect(f.scouts.mayMake("work", failed.id)).toBe(false);
  await f.scouts.stop();
});

/** A fixture whose launch reports its VM made (as the daemon does), with a restart after a hold as the plane reports it. */
function restartable(extra: Partial<ScoutDeps> = {}) {
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ extra: { launch: async () => { const placed = placedScout(f!.scouts, f!.config); if (placed) f!.scouts.vmMade("work", placed.name); }, ...extra } });
  /** Held with its bot (the plane says so once its stop is confirmed), then started again; the daemon tells after the reload. */
  const restart = async (id: string, told = true) => { f!.scouts.vmStopped("work", id); f!.scouts.vmStartedAgain("work", id); if (told) f!.scouts.restartTold("work", id); await settle(); };
  const requests = (id: string) => f!.scouts.status(parent, id).secret_requests;
  return { ...f, restart, requests };
}
const GONE = (names: string, again = names) => `Household: your VM was stopped while you could not run, and has started again. What was in /run/household/secrets is gone: ${names}. If you still need ${again.includes(",") ? "one" : "it"}, ask for it again with secret_ask (${again}); else go on without it, or finish as blocked.`;

test("a run whose VM starts again after a hold (its bot unavailable) is told, with its thread, which values are gone, by name only; a given secret is kept as lost and can be asked for again; a run given nothing is told nothing", async () => {
  const f = restartable();
  const { id } = await f.scouts.spawn(parent, { task: "Buy the ticket", network: "open", values: { passport_number: "X1234567Z", city: "Andorra" } }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "card_pin");
  await f.scouts.askSecret(self, "ssh_key");
  await f.scouts.refuseSecret(parent, id, "ssh_key");
  await f.scouts.giveSecret(parent, id, "card_pin", "4321"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  expect(f.requests(id)).toEqual([{ key: "card_pin", status: "given" }, { key: "ssh_key", status: "refused" }]);
  const sent = f.sent.length, notices = f.notices.length;
  await f.restart(id);
  expect(f.sent.slice(sent).filter((each) => each.pet === id).map((each) => each.text)).toEqual([GONE("passport_number, city, card_pin")]);
  expect(f.notices.slice(notices)).toEqual([expect.stringContaining("started again after it was held. The values it was given are gone from its VM: passport_number, city, card_pin. It was told, and may ask for them again.")]);
  // Names only, never a value; its bot is not told (the scout asks again, if it needs one).
  expect(JSON.stringify([f.sent.slice(sent), f.notices.slice(notices), f.logs])).not.toMatch(/X1234567Z|Andorra|4321/);
  expect(f.sent.slice(sent).filter((each) => each.pet === "parent")).toEqual([]);
  // The given secret is kept in the run's history as lost (review m4); a refusal stays final.
  expect(f.requests(id)).toEqual([{ key: "card_pin", status: "lost" }, { key: "ssh_key", status: "refused" }]);
  await f.scouts.askSecret(self, "card_pin");
  expect(f.requests(id)).toEqual([{ key: "card_pin", status: "pending" }, { key: "ssh_key", status: "refused" }]);
  expect(f.sent.slice(sent).filter((each) => each.pet === "parent" && each.text.includes("asks you for secret card_pin"))).toHaveLength(1);
  await f.scouts.askSecret(self, "ssh_key");
  expect(f.sent.slice(sent).filter((each) => each.text.includes("asks you for secret ssh_key"))).toEqual([]);
  // Held again: only what its memory held since (nothing: its data went with the first restart, card_pin not given again).
  const again = [f.sent.length, f.notices.length];
  await f.restart(id);
  expect([f.sent.length, f.notices.length]).toEqual(again);
  // Told once: a second ask of the daemon says nothing more.
  f.scouts.restartTold("work", id); await settle();
  expect([f.sent.length, f.notices.length]).toEqual(again);
  // A run given nothing: nothing lost, nothing said.
  const bare = await f.scouts.spawn(parent, { task: "Look around", network: "open" }); await settle();
  const before = [f.sent.length, f.notices.length];
  await f.restart(bare.id);
  expect([f.sent.length, f.notices.length]).toEqual(before);
  await f.scouts.stop();
});

test("a restart's names are masked by the run's values wherever they go (review H2); a secret name holding a value the run was given is refused when it is asked", async () => {
  const notices: string[] = [];
  let scouts: Scouts | undefined;
  // As the daemon shows a thread notice: through the run's redactor.
  const f = restartable({ notice: async (r, text) => { notices.push(scouts!.redact(r.house, r.id, text)); } });
  scouts = f.scouts;
  const { id } = await f.scouts.spawn(parent, { task: "Sign in", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "token");
  // Asked before any value it could hold was given: allowed then.
  await f.scouts.askSecret(self, "samplecode_pin");
  await f.scouts.giveSecret(parent, id, "token", "samplecode"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  await f.scouts.giveSecret(parent, id, "samplecode_pin", "9911"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  // From now on a name holding a value it was given is refused, in words that name neither.
  await expect(f.scouts.askSecret(self, "samplecode_otp")).rejects.toThrow("key must not contain a value this run was given");
  const sent = f.sent.length, logs = f.logs.length;
  await f.restart(id);
  const said = [...f.sent.slice(sent).map((each) => each.text), ...notices, ...f.logs.slice(logs)];
  expect(said.join("\n")).not.toContain("samplecode");
  // A masked name is not offered to be asked for again (its real one is refused): said so.
  expect(f.sent.slice(sent).map((each) => each.text)).toEqual(["Household: your VM was stopped while you could not run, and has started again. What was in /run/household/secrets is gone: token, [masked]_pin. If you still need it, ask for it again with secret_ask (token); else go on without it, or finish as blocked. [masked]_pin can't be asked for again under its name, which holds a value you were given: go on without it, or finish as blocked."]);
  expect(f.logs.slice(logs)).toEqual([`scout work/${id}: its VM started again after a hold; the values it was given are gone: token, [masked]_pin`]);
  // The run's values stay known across the hold: still masked, still refused.
  expect(f.scouts.redact("work", id, "samplecode")).toBe("[masked]");
  await expect(f.scouts.askSecret(self, "samplecode_otp")).rejects.toThrow("key must not contain a value this run was given");
  await f.scouts.stop();
});

test("review R1: every log line of a write completing after the hold, for a name holding a value given since, is masked", async () => {
  let release!: () => void;
  const f = restartable({ secret: async (_r, key) => { if (key === "samplecode_pin") await new Promise<void>((resolve) => { release = resolve; }); } });
  const { id } = await f.scouts.spawn(parent, { task: "Sign in", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "samplecode_pin");
  await f.scouts.askSecret(self, "token");
  await f.scouts.giveSecret(parent, id, "token", "samplecode"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  // Its write held until after the hold.
  await f.scouts.giveSecret(parent, id, "samplecode_pin", "9911"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  const logs = f.logs.length;
  await f.restart(id);
  release(); await settle();
  const lines = f.logs.slice(logs);
  expect(lines).toEqual([
    `scout work/${id}: its VM started again after a hold; the values it was given are gone: [masked]_pin, token`,
    `scout work/${id}: secret [masked]_pin: written into its VM before a hold stopped it, so it is not there`,
  ]);
  expect(JSON.stringify(f.logs)).not.toContain("samplecode");
  await f.scouts.stop();
});

test("review R2: a restart's note stays until each of its scout and its thread has taken it, each told once; a failure never escapes", async () => {
  let failSend = 1, failNotice = 0;
  const notices: string[] = [];
  const f = restartable({
    send: (_h, pet, text) => { if (failSend > 0 && text.includes("is gone")) { failSend--; throw new Error("message store unavailable"); } f.sent.push({ pet, text }); },
    notice: async (_r, text) => { if (failNotice > 0 && text.includes("gone from its VM")) { failNotice--; throw new Error("chat unavailable"); } notices.push(text); },
  });
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open", values: { city: "Andorra" } }); await settle();
  const told = () => f.sent.filter((each) => each.pet === id && each.text.includes("is gone")).length;
  const shown = () => notices.filter((text) => text.includes("gone from its VM")).length;
  f.scouts.vmStopped("work", id); f.scouts.vmStartedAgain("work", id);
  // The scout's message fails (its thread's notice goes): nothing escapes, the scout is told by the next reload.
  expect(() => f.scouts.restartTold("work", id)).not.toThrow(); await settle();
  expect([told(), shown()]).toEqual([0, 1]);
  f.scouts.restartTold("work", id); await settle();
  expect([told(), shown()]).toEqual([1, 1]);
  f.scouts.restartTold("work", id); await settle();
  expect([told(), shown()]).toEqual([1, 1]);
  // The other way round: the thread's notice fails, the scout's message goes; each told once.
  await f.scouts.askSecret({ house: "work", pet: id }, "token");
  await f.scouts.giveSecret(parent, id, "token", "sample-1"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  failNotice = 1;
  f.scouts.vmStopped("work", id); f.scouts.vmStartedAgain("work", id);
  f.scouts.restartTold("work", id); await settle();
  expect([told(), shown()]).toEqual([2, 1]);
  f.scouts.restartTold("work", id); await settle();
  f.scouts.restartTold("work", id); await settle();
  expect([told(), shown()]).toEqual([2, 2]);
  expect(f.logs.filter((line) => line.includes("the next reload tries again"))).toHaveLength(2);
  await f.scouts.stop();
});

test("a hold's loss is recorded at its confirmed stop and told once its VM has started again, after the reload (review m2, R5): a secret given into the VM started again meanwhile, even before the plane says so, is not called gone", async () => {
  const f = restartable();
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "passport_number");
  await f.scouts.askSecret(self, "card_pin");
  await f.scouts.giveSecret(parent, id, "passport_number", "X1234567Z"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  // Its card open over the restart: answered after its VM started again, before the reload ends.
  await f.scouts.giveSecret(parent, id, "card_pin", "4321"); await settle();
  const sent = f.sent.length;
  f.scouts.vmStopped("work", id);
  // Stopped, not started again yet: nothing told.
  f.scouts.restartTold("work", id); await settle();
  expect(f.sent.slice(sent).filter((each) => each.pet === id)).toEqual([]);
  // Its VM runs again (its agent still being set up, the plane not told yet): the Allow's value goes into it, and stays.
  f.cards.at(-1)!.resolve("yes"); await settle();
  f.scouts.vmStartedAgain("work", id);
  f.scouts.restartTold("work", id); await settle();
  expect(f.delivered.map((each) => each.key)).toEqual(["passport_number", "card_pin"]);
  expect(f.sent.slice(sent).filter((each) => each.pet === id).map((each) => each.text)).toEqual(["Household: secret card_pin was given by parent. Read /run/household/secrets/card_pin.", GONE("passport_number")]);
  expect(f.requests(id)).toEqual([{ key: "passport_number", status: "lost" }, { key: "card_pin", status: "given" }]);
  await f.scouts.stop();
});

test("a value written into the VM as it was before it started again is not there (review M3): never said given, and the scout asks for it again", async () => {
  let release!: () => void;
  const memory = new Map<string, string>();
  const f = restartable({ secret: async (_r, key, value) => { memory.set(key, value); await new Promise<void>((resolve) => { release = resolve; }); } });
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "token");
  await f.scouts.giveSecret(parent, id, "token", "sample-1"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  expect(memory.get("token")).toBe("sample-1");
  const sent = f.sent.length;
  // The VM stops (its memory with it) and starts again; only then does the write's acknowledgement come.
  memory.clear();
  await f.restart(id);
  release(); await settle();
  expect(memory.size).toBe(0);
  const told = f.sent.slice(sent).filter((each) => each.pet === id).map((each) => each.text);
  expect(told).toEqual([GONE("token")]);
  expect(f.requests(id)).toEqual([{ key: "token", status: "lost" }]);
  expect(f.logs.at(-1)).toBe(`scout work/${id}: secret token: written into its VM before a hold stopped it, so it is not there`);
  expect(await f.scouts.askSecret(self, "token")).toEqual({ key: "token", status: "pending" });
  await f.scouts.stop();
});

test("a request whose delivery was uncertain before the hold is named gone and asked again without its \"may already be there\" note (review m3)", async () => {
  const f = restartable();
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open" }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "token");
  // Its delivery's outcome could not be written: left delivering, uncertain.
  const update = f.registry.update.bind(f.registry);
  let fail = false;
  f.registry.update = (agentId, projection, data) => { if (fail && data.includes('"status":"given"')) throw new Error("disk full"); return update(agentId, projection, data); };
  fail = true;
  await f.scouts.giveSecret(parent, id, "token", "sample-1"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  fail = false;
  expect(f.requests(id)).toEqual([{ key: "token", status: "delivering" }]);
  // Its bot decides again; the card, open over the restart, says it may already be there.
  await f.scouts.giveSecret(parent, id, "token", "sample-3"); await settle();
  const open = f.cards.at(-1)!;
  expect(open.text).toContain("may already be there");
  const sent = f.sent.length, delivered = f.delivered.length;
  await f.restart(id);
  expect(f.sent.slice(sent).filter((each) => each.pet === id).map((each) => each.text)).toEqual([GONE("token")]);
  expect(f.requests(id)).toEqual([{ key: "token", status: "lost" }]);
  // Asked again: that card was the lost request's, so its Allow now delivers nothing and says nothing.
  await f.scouts.askSecret(self, "token");
  open.resolve("yes"); await settle();
  expect(f.delivered.length).toBe(delivered);
  expect(f.sent.slice(sent).filter((each) => each.pet === id)).toHaveLength(1);
  expect(f.requests(id)).toEqual([{ key: "token", status: "pending" }]);
  await f.scouts.giveSecret(parent, id, "token", "sample-2"); await settle();
  expect(f.cards.at(-1)!.text).not.toContain("may already be there");
  f.cards.at(-1)!.resolve("yes"); await settle();
  expect(f.requests(id)).toEqual([{ key: "token", status: "given" }]);
  await f.scouts.stop();
});

test("a restart whose loss cannot be written says so honestly (review M4, m5): no promise to ask again for it; asked anyway, the loss is written first, or the scout is told why not", async () => {
  const f = restartable();
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open", values: { city: "Andorra" } }); await settle();
  const self = { house: "work", pet: id };
  await f.scouts.askSecret(self, "token");
  await f.scouts.giveSecret(parent, id, "token", "sample-1"); await settle();
  f.cards.at(-1)!.resolve("yes"); await settle();
  const update = f.registry.update.bind(f.registry);
  let fail = true;
  f.registry.update = (agentId, projection, data) => { if (fail && data.includes('"status":"lost"')) throw new Error("disk full"); return update(agentId, projection, data); };
  const sent = f.sent.length, notices = f.notices.length;
  await f.restart(id);
  expect(f.sent.slice(sent).filter((each) => each.pet === id).map((each) => each.text)).toEqual(["Household: your VM was stopped while you could not run, and has started again. What was in /run/household/secrets is gone: city, token. If you still need it, ask for it again with secret_ask (city); else go on without it, or finish as blocked. Household could not record that token is gone: asking for it again may not work; then go on without it, or finish as blocked."]);
  expect(f.notices.slice(notices)).toEqual([expect.stringContaining("It was told, and may ask for them again, but Household could not record that token is gone.")]);
  expect(f.requests(id)).toEqual([{ key: "token", status: "given" }]);
  // Asked while writes still fail: refused in words, nothing asked of its bot.
  await expect(f.scouts.askSecret(self, "token")).rejects.toThrow("Household could not record that secret token is gone from your VM, so it cannot be asked for again now");
  expect(f.sent.slice(sent).filter((each) => each.pet === "parent")).toEqual([]);
  // Writable again: the loss is written, then it is asked again.
  fail = false;
  expect(await f.scouts.askSecret(self, "token")).toEqual({ key: "token", status: "pending" });
  expect(f.sent.slice(sent).filter((each) => each.pet === "parent" && each.text.includes("asks you for secret token"))).toHaveLength(1);
  await f.scouts.stop();
});

test("a running scout whose VM is gone (QA M2) ends failed at once, outside the reload: said on its card, its launch card (over its \"spawned\") and in its thread; allocation freed, no task again", async () => {
  const rewrites: { text: string; link: boolean }[] = [];
  const statuses: string[] = [];
  const f = fixture({ extra: {
    choose: async (_caller, card) => { if (card.text.includes("wants to run a scout")) { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; } return undefined; },
    rewrite: async (_r, _notice, text, link) => { rewrites.push({ text, link }); },
    status: async (_r, text) => { statuses.push(text); return "card"; },
  } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(rewrites.at(-1)).toMatchObject({ link: true }); // its thread is there: "spawned", linked
  expect(rewrites.at(-1)!.text).toContain("✅ Spawned new scout");
  const tasks = f.sent.filter((each) => each.pet === id).length;
  const reason = "its VM is gone, and what it was given and its session with it; a scout's VM is never made again";
  f.scouts.placementFailed("work", id, "vm-gone", reason);
  expect(f.scouts.run("work", id)!.status).toBe("running"); // never inside the reload's own call
  await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(placedScout(f.scouts, f.config)).toBeUndefined(); // placed no more: its allocation freed
  expect(f.logs).toContain(`scout work/${id}: stopped: vm-gone (${reason})`);
  const line = `❌ Stopped: ${reason}. Run it again if you still need it.`;
  expect(statuses.at(-1)).toContain(line);
  expect(f.notices).toContain(line);
  expect(rewrites.at(-1)).toEqual({ text: expect.stringContaining(line), link: true });
  expect(rewrites.at(-1)!.text).not.toContain("Spawned new scout");
  expect(f.sent.filter((each) => each.pet === id)).toHaveLength(tasks);
  await f.scouts.stop();
});

test("the launch card's last word is a failed start even once it links to the thread (QA m1): never left saying \"Spawned new scout\"", async () => {
  const rewrites: { text: string; link: boolean }[] = [];
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async (_r, _notice, text, link) => { rewrites.push({ text, link }); },
    // The thread is there as the reload lays it out: its card posted (and the launch card linked) before the failure.
    status: async () => "card",
    launch: async () => { await settle(); const placed = placedScout(f!.scouts, f!.config); if (placed) f!.scouts.placementFailed("work", placed.name, "image-missing", "its image is gone; run it again"); },
  } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle(); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(rewrites.some((each) => each.text.includes("✅ Spawned new scout"))).toBe(true);
  expect(rewrites.at(-1)!.text).toContain("❌ Could not start: its image is gone; run it again");
  expect(rewrites.at(-1)!.link).toBe(true); // the button to its thread stays
  await f.scouts.stop();
});

test("a run's closing notice says whether it had a VM (QA m2): removed, gone already, or never had one; one \"Scout\", its title given", async () => {
  const words: string[] = [];
  let f: ReturnType<typeof fixture> | undefined;
  let outcome: "made" | "image-missing" = "made";
  f = fixture({ extra: {
    closedNotice: () => async (say) => { words.push(say("🧭 Scout #1")); },
    launch: async () => {
      const placed = placedScout(f!.scouts, f!.config);
      if (!placed) return;
      if (outcome === "made") f!.scouts.vmMade("work", placed.name); else f!.scouts.placementFailed("work", placed.name, outcome, "its image is gone; run it again");
    },
  } });
  const made = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  await f.scouts.cancel(parent, made.id); await settle();
  expect(words.at(-1)).toBe("🧭 Scout #1 has ended; its VM was removed. Conversation history stays here.");
  outcome = "image-missing";
  const never = await f.scouts.spawn(parent, { task: "Find more", network: "open" }); await settle();
  expect(f.scouts.run("work", never.id)!.status).toBe("failed");
  expect(words.at(-1)).toBe("🧭 Scout #1 has ended; it never had a VM. Conversation history stays here.");
  outcome = "made";
  const lost = await f.scouts.spawn(parent, { task: "Find again", network: "open" }); await settle();
  f.scouts.placementFailed("work", lost.id, "vm-gone", "its VM is gone"); await settle();
  expect(words.at(-1)).toBe("🧭 Scout #1 has ended; its VM was gone already. Conversation history stays here.");
  await f.scouts.stop();
});

test("an owner's own run's card names no bot (QA m3): started by you, reports to you, nothing about a status some bot gets", async () => {
  const statuses: string[] = [];
  const f = fixture({ extra: { status: async (_r, text) => { statuses.push(text); return "card"; } } });
  await f.scouts.ownerSpawn("work", { task: "Look", network: "open", values: { city: "Paris" } }); await settle();
  const card = statuses.at(-1)!;
  expect(card).toContain("🧭 Scout #1 · started by you");
  expect(card).toContain("\nReports: to you in its own thread\n");
  expect(card).not.toContain("gets only its status");
  expect(card).not.toContain("called by");
  expect(card).toContain("Data from you: <code>city</code>");
  // A bot's run still says what its bot gets.
  const bot = runCard({ pet: "parent", decision: { task: "x", network: { mode: "open", entries: [] }, providers: [], secrets: [], values: [], valuesDigest: "", agent: { agent: "a", key: "k" }, resources: { cpus: 1, memoryMiB: 512 }, image, report: "owner", channel: "c", origin: "o", publicOrigin: "p", place: "p", placement: "thread" }, here: "🧭 Scout #2" });
  expect(bot).toContain("🧭 Scout #2 · called by parent");
  expect(bot).toContain("Reports: to you in its own thread; parent gets only its status");
  await f.scouts.stop();
});

test("a secret card, once answered, still says which scout gets which secret (QA m5)", async () => {
  const answered: string[] = [];
  const f = fixture({ extra: { choose: async (_caller, card) => {
    if (card.text.includes("wants to run a scout")) return "yes";
    answered.push(card.view("yes").text ?? "", card.view("no").text ?? "");
    return "yes";
  } } });
  const { id } = await f.scouts.spawn(parent, { task: "Buy", network: "open" }); await settle();
  await f.scouts.askSecret({ house: "work", pet: id }, "passport_number");
  await f.scouts.giveSecret(parent, id, "passport_number", "X1234567Z"); await settle();
  expect(answered[0]).toContain("parent gives 🧭 Scout #1 a secret");
  expect(answered[0]).toContain("Secret: <code>passport_number</code>");
  expect(answered[0]).toContain("<b>Allowed.</b>");
  expect(answered[1]).toContain("Secret: <code>passport_number</code>");
  expect(answered[1]).toContain("<b>Denied.</b>");
  for (const text of answered) expect(text).not.toContain("X1234567Z");
  // The owner's own card for one it gives (an escalation, or its own run's): the same.
  const owner = await f.scouts.ownerSpawn("work", { task: "Look", network: "open" }); await settle();
  await f.scouts.askSecret({ house: "work", pet: owner.id }, "city");
  await f.scouts.ownerSecret({ house: "work", pet: owner.id }, "city", "Paris");
  expect(answered.at(-2)).toContain("Give 🧭 Scout #2 a secret for this run?");
  expect(answered.at(-2)).toContain("Secret: <code>city</code>");
  expect(answered.at(-2)).toContain("<b>Allowed.</b>");
  await f.scouts.stop();
});

test("as a run ends, the service forgets that it was lost and that its launch card said its last word, even when its cleanup fails (its end written)", async () => {
  const f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async () => {},
    remove: async () => { throw new Error("its storage could not be removed"); },
  } });
  const held = f.scouts as unknown as { lost: Set<string>; cardsFinal: Set<string> };
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  f.scouts.placementFailed("work", id, "vm-gone", "its VM is gone");
  expect(held.lost.has(id)).toBe(true);
  await settle();
  expect(f.scouts.run("work", id)).toMatchObject({ status: "failed", cleanupPending: true }); // its cleanup failed
  expect(held.lost.has(id)).toBe(false);
  expect(held.cardsFinal.has(id)).toBe(false);
  await f.scouts.stop();
});

test("a run that ended while its thread's first card was still going up keeps its launch card's last word: no \"spawned\" once it has ended", async () => {
  const rewrites: string[] = [];
  let post!: () => void;
  const posted = new Promise<void>((resolve) => { post = resolve; });
  const f = fixture({ extra: {
    choose: async (_caller, card) => { if (card.text.includes("wants to run a scout")) { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; } return undefined; },
    rewrite: async (_r, _notice, text) => { rewrites.push(text); },
    // Its thread's first card held on the messenger (a slow chat); edits after it go through at once.
    status: async (_r, _text, handle) => { if (handle === undefined) await posted; return "card"; },
  } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  await f.scouts.cancel(parent, id); await settle();
  expect(rewrites.at(-1)).toContain("⏹ Stopped");
  post(); await settle();
  expect(rewrites.at(-1)).toContain("⏹ Stopped");
  expect(rewrites.some((text) => text.includes("Spawned new scout"))).toBe(false);
  await f.scouts.stop();
});

test("a linked launch card's last word is an agent that never came up too (review m1)", async () => {
  const rewrites: { text: string; link: boolean }[] = [];
  const f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async (_r, _notice, text, link) => { rewrites.push({ text, link }); },
    status: async () => "card", ready: async () => false,
  } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle(); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(rewrites.some((each) => each.text.includes("✅ Spawned new scout"))).toBe(true);
  expect(rewrites.at(-1)).toEqual({ text: expect.stringContaining("❌ Could not start: its agent did not come up."), link: true });
  await f.scouts.stop();
});

test("a closing notice tells a VM removed by its end (replaced, stopped) from one gone already; of a run from before the restart, it says no more than it knows (review m2)", async () => {
  const words: string[] = [];
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ extra: {
    closedNotice: () => async (say) => { words.push(say("🧭 Scout #1")); },
    launch: async () => { const placed = placedScout(f!.scouts, f!.config); if (placed) f!.scouts.vmMade("work", placed.name); },
  } });
  const lost = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  f.scouts.placementFailed("work", lost.id, "vm-lost", "its VM stopped"); await settle();
  expect(words.at(-1)).toBe("🧭 Scout #1 has ended; its VM was removed. Conversation history stays here.");
  // A run this process did not start (ended by the restart): its history unknown.
  const registry = memoryAgents();
  const old = { id: "scout-old1", house: "work", scout: "scout", parent: "parent", task: "old", report: "owner", status: "waiting_approval", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "a", key: "k", resources: { cpus: 1, memoryMiB: 512 } } };
  seedAgents(registry, { scouts: [old as never] });
  const g = fixture({ extra: { registry, closedNotice: () => async (say) => { words.push(say("🧭 Scout #9")); } } });
  await g.scouts.tick(); await settle();
  expect(words.at(-1)).toBe("🧭 Scout #9 has ended; its VM, if it had one, was removed. Conversation history stays here.");
  await f.scouts.stop(); await g.scouts.stop();
});

test("a lost run whose end could not be written is ended by the tick; a second report of its loss says nothing again (review 2)", async () => {
  const f = fixture();
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  const update = f.registry.update.bind(f.registry);
  let refuse = true;
  f.registry.update = (agentId, projection, data) => { if (refuse && agentId === id && data.includes('"status":"failed"')) { refuse = false; throw new Error("disk full"); } return update(agentId, projection, data); };
  const notices = f.notices.length;
  f.scouts.placementFailed("work", id, "vm-gone", "its VM is gone"); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("running"); // its end not written
  f.scouts.placementFailed("work", id, "vm-gone", "its VM is gone"); await settle();
  expect(f.notices.length - notices).toBe(1); // said once
  await f.scouts.tick(); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  expect(f.notices.length - notices).toBe(1);
  await f.scouts.stop();
});

test("an ended run's launch card takes no later edit: a late last word neither shows nor comes back as said (review 4)", async () => {
  const rewrites: string[] = [];
  const f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async (_r, _notice, text) => { rewrites.push(text); },
  } });
  const held = f.scouts as unknown as { cardsFinal: Set<string>; announce(r: unknown, line: string, final?: boolean, linked?: boolean): void };
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  await f.scouts.cancel(parent, id); await settle();
  const said = rewrites.length;
  held.announce(f.scouts.run("work", id), "❌ Could not start: its agent did not come up.", true, true); await settle();
  expect(rewrites).toHaveLength(said);
  expect(held.cardsFinal.has(id)).toBe(false);
  await f.scouts.stop();
});

test("a run retired by its VM's deletion forgets it was lost and its launch card's last word too, even when its cleanup fails (review)", async () => {
  const f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async () => {},
    remove: async () => { throw new Error("its storage could not be removed"); },
  } });
  const held = f.scouts as unknown as { lost: Set<string>; cardsFinal: Set<string> };
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  held.lost.add(id); held.cardsFinal.add(id);
  f.scouts.vmDeleted("work", id); await settle();
  expect(f.scouts.run("work", id)).toMatchObject({ status: "cancelled", cleanupPending: true });
  expect(held.lost.has(id)).toBe(false);
  expect(held.cardsFinal.has(id)).toBe(false);
  await f.scouts.stop();
});

test("a readiness result that comes after the run was lost and ended never covers why it ended, on its card or its launch card (review 4)", async () => {
  const rewrites: string[] = [], statuses: string[] = [];
  let answer!: (ready: boolean) => void;
  const f = fixture({ extra: {
    choose: async (_caller, card) => { card.posted?.({ place: "pet:parent@telegram:x" as never, ref: "post-1" as never }); return "yes"; },
    rewrite: async (_r, _notice, text) => { rewrites.push(text); },
    // Its thread's card never goes up (a chat refusing it): its launch card stays unlinked.
    status: async (_r, text) => { statuses.push(text); return undefined; },
    ready: () => new Promise<boolean>((resolve) => { answer = resolve; }),
  } });
  const held = f.scouts as unknown as { cardsFinal: Set<string> };
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  f.scouts.placementFailed("work", id, "vm-gone", "its VM is gone"); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("failed");
  answer(false); await settle();
  expect(statuses.at(-1)).toContain("❌ Stopped: its VM is gone");
  expect(rewrites.at(-1)).toContain("❌ Stopped: its VM is gone");
  expect([...statuses, ...rewrites].some((text) => text.includes("did not come up"))).toBe(false);
  expect(held.cardsFinal.has(id)).toBe(false);
  await f.scouts.stop();
});

test("QA o1: what was approved changing while its image is still downloading (a held pull) ends the wait and the run at once, not when the download ends", async () => {
  const a = heldImage(), card = launchCard();
  const f = fixture({ extra: { imageReady: a.imageReady, imageRecheckMs: 10, ...card.extra } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  expect(card.shown()).toContain("⏳ Getting its image ready…");
  f.house.scoutAgent = { ...f.house.scoutAgent!, model: "sonnet" };
  await new Promise((resolve) => setTimeout(resolve, 60)); await settle();
  expect(a.waits[0]!.signal.aborted).toBe(true); // its wait ended, the download never resolved
  expect(f.scouts.run("work", id)!.status).toBe("cancelled");
  expect(card.shown()).toContain("⏹ Not started: something you approved changed (the scouts' harness)");
  expect(f.prepared).toEqual([]);
  // Nothing changed: the wait goes on, checked again and again, until the image is there.
  const b = heldImage();
  const g = fixture({ extra: { imageReady: b.imageReady, imageRecheckMs: 10 } });
  const other = await g.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  await new Promise((resolve) => setTimeout(resolve, 60));
  expect(b.waits[0]!.signal.aborted).toBe(false);
  b.waits[0]!.resolve(READY_IMAGE); await settle();
  expect(g.scouts.run("work", other.id)!.status).toBe("running");
  await f.scouts.stop(); await g.scouts.stop();
});

test("GPT review of QA o1: the change that ended the image wait is its reason even when a later read fails; checks that keep failing end the wait, never silently go on", async () => {
  // A change found, then every read fails: it still ends as that change, never as a generic failure.
  const a = heldImage(), card = launchCard();
  let seenChange = false;
  let f: ReturnType<typeof fixture> | undefined;
  f = fixture({ extra: { imageReady: a.imageReady, imageRecheckMs: 10, ...card.extra,
    configured: async () => { if (f!.house.scoutAgent!.model === "sonnet") { if (seenChange) throw new Error("config unreadable"); seenChange = true; } return f!.config; } } });
  const { id } = await f.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  f.house.scoutAgent = { ...f.house.scoutAgent!, model: "sonnet" };
  await new Promise((resolve) => setTimeout(resolve, 80)); await settle();
  expect(f.scouts.run("work", id)!.status).toBe("cancelled");
  expect(card.shown()).toContain("⏹ Not started: something you approved changed (the scouts' harness)");
  // Reads that keep failing while it waits: the wait ends with that, after a bounded number of tries.
  const b = heldImage(), failCard = launchCard();
  let failing = false;
  let g: ReturnType<typeof fixture> | undefined;
  g = fixture({ extra: { imageReady: b.imageReady, imageRecheckMs: 10, ...failCard.extra, configured: async () => { if (failing) throw new Error("config unreadable"); return g!.config; } } });
  const other = await g.scouts.spawn(parent, { task: "Find tickets", network: "open" }); await settle();
  failing = true;
  await new Promise((resolve) => setTimeout(resolve, 100)); await settle();
  expect(b.waits[0]!.signal.aborted).toBe(true);
  expect(g.scouts.run("work", other.id)!.status).toBe("failed");
  expect(failCard.shown()).toContain("❌ Could not start: what you approved could not be checked again (Household could not read its settings)");
  expect(g.logs.some((line) => line.includes(`scout work/${other.id}: not started: recheck-failed`))).toBe(true);
  expect(JSON.stringify(g.logs)).not.toContain("config unreadable"); // the read's own words stay out of the card
  await f.scouts.stop(); await g.scouts.stop();
});
