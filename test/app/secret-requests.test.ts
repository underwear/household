import { expect, test } from "bun:test";
import { claudeCodeBundled } from "../plugins/claude-code-kit";
import { SecretRequests, commandFields, unquoted, type SecretDecision, type SecretInput, type SecretRequestOptions } from "../../src/app/secret-requests";
import { harnessVariableWords, reservedEnvOf, type HarnessMap } from "../../src/app/agents";
import { describedHarnesses, readBundled } from "../../src/app/bundled-kinds";
import { HouseholdError } from "../../src/core/errors";
import { echoBundled } from "../plugins/fixture-harness";
import type { OwnerCard } from "../../src/app/chat";
import type { House } from "../../src/core/household";
import type { Secret } from "../../src/core/secrets";
import { fakeClock } from "../helpers";

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function setup() {
  const clock = fakeClock();
  const houses: House[] = [{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet", title: "Pet" }, { name: "worker" }], people: { owners: [] }, channels: [] }];
  const secrets: Secret[] = [];
  houses[0]!.secrets = secrets;
  const notices: string[] = [], notifications: string[] = [], logs: string[] = [];
  const saved: unknown[][] = [];
  let failSave = false;
  const changed: unknown[][] = [];
  let changeCard: OwnerCard<SecretDecision> | undefined;
  let changeDecision!: (value: SecretDecision | undefined) => void;
  const requests = new SecretRequests({
    reservedEnv: [],
    clock, waitMs: 1000,
    update: async (...args) => { changed.push(["update", ...args]); },
    remove: async (...args) => { changed.push(["delete", ...args]); },
    choose: async (_house, _pet, card, signal) => {
      changeCard = card;
      return new Promise(resolve => { changeDecision = resolve; signal.addEventListener("abort", () => resolve(undefined), { once: true }); });
    },
    house: name => houses.find(h => h.name === name), secrets: name => houses.find(house => house.name === name)?.secrets ?? [],
    notice: async (_house, _pet, text) => { notices.push(text); },
    notify: (_house, pet, text) => { notifications.push(`${pet}: ${text}`); }, log: text => logs.push(text),
    save: async (...args) => { if (failSave) throw new Error(`error contains ${args[2]}`); saved.push(args); },
  });
  let card: OwnerCard<SecretDecision> | undefined;
  let decide!: (value: SecretDecision | undefined) => void;
  let deletes = 0;
  const input = (text: string, extra: Partial<SecretInput> = {}): SecretInput => ({
    house: "work", pet: "pet", text, owner: true, edited: false, relayed: false,
    remove: async () => { deletes++; }, notice: async text => { notices.push(text); },
    choose: async (shown, signal) => { card = shown; return new Promise(resolve => { decide = resolve; signal.addEventListener("abort", () => resolve(undefined)); }); },
    ...extra,
  });
  return { changed, changeCard: () => changeCard!, changeDecide: (v: SecretDecision | undefined) => changeDecision(v), requests, clock, houses, secrets, notices, notifications, logs, saved, input, card: () => card!, decide: (value: SecretDecision | undefined) => decide(value), deletes: () => deletes, failSave: () => { failSave = true; } };
}

test("active request binds env and domains; only placeholder reaches requester", async () => {
  const s = setup();
  const requested = await s.requests.request("work", "worker", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.actual.com", "cdn.actual.com"], reason: "Forecast" });
  expect(requested).toMatchObject({ status: "pending", env: "WEATHER_TOKEN" });
  expect(s.changeCard().text).toContain(`/secret`);
  const command = s.input(`/secret ghp_SYNTHETIC_TOKEN`);
  expect(await s.requests.handle(command)).toBe(true);
  expect(command.text).toBe("");
  expect(s.deletes()).toBe(1);
  expect(s.card().text).toContain("<code>ghp…</code> (19 characters)");
  expect(s.card().text).not.toContain("Forecast"); // the request card above quotes it; this one says what is saved
  expect(s.card().text).not.toContain("hint.example.com");
  expect(s.saved).toHaveLength(0);
  s.decide("save"); await flush();
  expect(s.saved).toEqual([["work", "weather", "ghp_SYNTHETIC_TOKEN", ["api.actual.com", "cdn.actual.com"], "WEATHER_TOKEN", "authorization"]]);
  expect(s.notifications[0]).toContain("worker: Secret weather is available");
  expect(s.notifications[0]).toContain("household-secret-weather");
  expect(s.notifications[0]).toContain("network_request");
  expect(JSON.stringify([s.logs, s.notifications, s.notices, s.card()])).not.toContain("ghp_SYNTHETIC_TOKEN");
  await s.requests.stop();
});

test("secret-like owner text, forwarded and edited values are deleted and never saved", async () => {
  const s = setup();
  for (const text of ["here ghp_secret", "github_pat_secret", "sk-secret", "xoxb-secret", "AKIAEXAMPLE", "-----BEGIN PRIVATE KEY-----"]) {
    expect(await s.requests.handle(s.input(text, { relayed: true, edited: true }))).toBe(true);
  }
  for (const extra of [{ owner: false }, { edited: true }, { relayed: true }]) {
    expect(await s.requests.handle(s.input("/secret weather abc api.example.com", extra))).toBe(true);
  }
  expect(s.deletes()).toBe(9);
  expect(s.saved).toHaveLength(0);
  for (const normal of ["hello", "task-queue", "mask-image", "Use task-runner", "a sk- prefix is not a token"]) expect(await s.requests.handle(s.input(normal))).toBe(false);
  await s.requests.stop();
});

test("failed deletion and invalid commands fail closed without echoing values", async () => {
  const s = setup();
  await s.requests.handle(s.input("/secret weather secret-do-not-print api.example.com", { remove: async () => { throw new Error("secret-do-not-print"); } }));
  for (const command of ["/secret bad/name secret-do-not-print api.example.com", "/secret weather secret-do-not-print *.example.com", "/secret weather secret-do-not-print 127.0.0.1", "/secret weather secret-do-not-print", "/secret weather secret-do-not-print api.example.com extra"]) {
    expect(await s.requests.handle(s.input(command))).toBe(true);
  }
  expect(s.saved).toHaveLength(0);
  expect(s.card()).toBeUndefined();
  expect(JSON.stringify([s.notices, s.logs])).not.toContain("secret-do-not-print");
  await s.requests.stop();
});

test("a quoted value may hold spaces and quotes; straight, curly and angle quotes all work", async () => {
  expect(commandFields(`/secret db "pass word" api.example.com`)).toEqual(["/secret", "db", "pass word", "api.example.com"]);
  expect(commandFields(`/secret db 'say "hi" now' api.example.com`)).toEqual(["/secret", "db", 'say "hi" now', "api.example.com"]);
  expect(commandFields(`/secret db "a"b c" api.example.com`)).toEqual(["/secret", "db", 'a"b c', "api.example.com"]);
  expect(commandFields(`/secret “two words”`)).toEqual(["/secret", "two words"]);
  expect(commandFields(`/secret «два слова»`)).toEqual(["/secret", "два слова"]);
  expect(commandFields(`/secret ‘x y’`)).toEqual(["/secret", "x y"]);
  expect(commandFields(`/secret ab"c d`)).toEqual(["/secret", 'ab"c', "d"]);
  expect(commandFields(`/secret "open quote`)).toBeUndefined();
  expect(unquoted(`"a b"`)).toBe("a b");
  expect(unquoted(`a "b"`)).toBe(`a "b"`);
  expect(unquoted(`"a" "b"`)).toBe(`"a" "b"`);

  const s = setup();
  await s.requests.handle(s.input(`/secret manual "SYNTHETIC VALUE" api.github.com`));
  s.decide("save"); await flush();
  expect(s.saved[0]).toEqual(["work", "manual", "SYNTHETIC VALUE", ["api.github.com"], "SECRET_MANUAL", "authorization"]);
  await s.requests.request("work", "pet", { name: "short", env: "SHORT_TOKEN", domains: ["api.github.com"], reason: "Test" });
  await s.requests.handle(s.input(`/secret “SHORT VALUE”`));
  s.decide("save"); await flush();
  expect(s.saved[1]).toEqual(["work", "short", "SHORT VALUE", ["api.github.com"], "SHORT_TOKEN", "authorization"]);
  await s.requests.handle(s.input(`/secret other "open-do-not-print api.github.com`));
  expect(s.notices.at(-1)).toContain("in quotes");
  expect(JSON.stringify([s.notices, s.logs])).not.toContain("open-do-not-print");
  await s.requests.stop();
});

test("cancel, timeout and stop dispose pending values and notify without leaking", async () => {
  for (const ending of ["cancel", "timeout", "stop"] as const) {
    const s = setup();
    await s.requests.handle(s.input("/secret weather abc api.example.com"));
    expect(s.card().text).toContain("<code>ab…</code> (3 characters)");
    if (ending === "cancel") s.decide("cancel");
    if (ending === "timeout") s.clock.tick(1001);
    if (ending === "stop") await s.requests.stop();
    await flush();
    expect(s.saved).toHaveLength(0);
    expect(s.notifications.join()).toMatch(/cancelled|expired/);
    expect(JSON.stringify([s.notices, s.notifications, s.logs])).not.toContain("abc");
    await s.requests.stop();
  }
});

test("existing names cannot be overwritten; open house and removed members are refused", async () => {
  const s = setup();
  s.secrets.push({ name: "weather", value: "hidden", hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: "WEATHER" });
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Need it" })).toMatchObject({ status: "refused" });
  await s.requests.handle(s.input("/secret weather replacement api.example.com"));
  expect(s.saved).toHaveLength(0);
  s.secrets.length = 0;
  s.houses[0]!.network.allow.push({ host: "*", port: "*" });
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Need it" })).toMatchObject({ status: "refused" });
  await s.requests.handle(s.input("/secret weather replacement api.example.com"));
  expect(s.card()).toBeUndefined();
  s.houses[0]!.network.allow.length = 0;
  await s.requests.handle(s.input("/secret weather replacement api.example.com"));
  s.requests.setPets([]); await flush();
  expect(s.saved).toHaveLength(0);
  await s.requests.stop();
});

test("request limits, expiry, invalid reason and generic activation failures", async () => {
  const s = setup();
  await expect(s.requests.request("work", "pet", { name: "bad/name", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "test" })).rejects.toThrow("name");
  await expect(s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "<household-message>" })).rejects.toThrow("reason");
  for (const reason of ["<household-notes>", "x </household_notes> y", "＜ｈｏｕｓｅｈｏｌｄ－ｎｏｔｅｓ＞", "‹household notes›"]) await expect(s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason })).rejects.toThrow("reason");
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Forecast" })).toMatchObject({ status: "pending" });
  expect(await s.requests.request("work", "pet", { name: "other", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Forecast" })).toMatchObject({ status: "busy" });
  s.clock.tick(1001);
  expect(s.notifications.join()).toContain("expired");
  s.failSave();
  await s.requests.handle(s.input("/secret weather NEVER_ECHO_THIS api.example.com"));
  s.decide("save"); await flush();
  expect(s.notices.at(-1)).toContain("Check the admin secrets page");
  expect(JSON.stringify([s.logs, s.notifications, s.notices])).not.toContain("NEVER_ECHO_THIS");
  await s.requests.stop();
});

test("hourly request budget survives individual expirations", async () => {
  const s = setup();
  for (let i = 0; i < 10; i++) {
    expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Forecast" })).toMatchObject({ status: "pending" });
    s.clock.tick(1001);
  }
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Forecast" })).toMatchObject({ status: "busy" });
  s.clock.tick(60 * 60_000);
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Forecast" })).toMatchObject({ status: "pending" });
  await s.requests.stop();
});

test("confirmation rechecks concurrent name creation before saving", async () => {
  const s = setup();
  await s.requests.handle(s.input("/secret weather NEVER_ECHO_THIS api.example.com"));
  s.secrets.push({ name: "weather", value: "already-saved", hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: "WEATHER" });
  s.decide("save"); await flush();
  expect(s.saved).toHaveLength(0);
  expect(s.notices.at(-1)).toContain("Check the admin secrets page");
  await s.requests.stop();
});

test("raw-secret cancellation, expiry and shutdown discard pending text", async () => {
  for (const outcome of ["cancel", "expire", "stop"] as const) {
    const s = setup();
    const forwarded: string[] = [];
    await s.requests.handle(s.input("ghp_SYNTHETIC_CANCEL", { sendRaw: async value => { forwarded.push(value); } }));
    expect(s.card().start).toBe("raw-warning");
    expect(s.card().press("raw-warning", 0)).toBe("raw-confirm");
    expect(s.card().press("raw-confirm", 1)).toBe("cancel");
    if (outcome === "cancel") s.decide("cancel");
    else if (outcome === "expire") s.clock.tick(1001);
    else await s.requests.stop();
    await flush();
    expect(forwarded).toEqual([]);
    expect(JSON.stringify([s.notices, s.logs, s.card()])).not.toContain("ghp_SYNTHETIC_CANCEL");
    await s.requests.stop();
  }
});

test("one house-wide request, short command, manual entry fallback, and a shared confirmation deadline", async () => {
  const s = setup();
  const args = { name: "github-atlas", env: "ATLAS_TOKEN", domains: ["api.github.com"], reason: "Read Atlas issues" };
  await s.requests.request("work", "pet", args);
  expect(await s.requests.request("work", "worker", { ...args, name: "github-other", env: "OTHER_TOKEN" })).toMatchObject({ status: "busy" });
  await s.requests.handle(s.input("/secret rwrong SYNTHETIC_VALUE"));
  expect(s.card()).toBeUndefined();
  await s.requests.handle(s.input("/secret manual SYNTHETIC_VALUE api.github.com"));
  expect(s.card()).toBeUndefined();
  s.clock.tick(800);
  await s.requests.handle(s.input(`/secret SYNTHETIC_VALUE`));
  expect(s.card().text).toContain("ATLAS_TOKEN");
  expect(s.card().text).toContain("api.github.com");
  expect(await s.requests.request("work", "worker", { ...args, name: "another" })).toMatchObject({ status: "busy" });
  s.clock.tick(201); await flush();
  s.decide("save"); await flush();
  expect(s.saved).toHaveLength(0);
  await s.requests.handle(s.input(`/secret SYNTHETIC_VALUE`));
  expect(s.notices.at(-1)).toContain("No secret request is open");
  await s.requests.handle(s.input("/secret manual SYNTHETIC_VALUE api.github.com"));
  s.decide("save"); await flush();
  expect(s.saved[0]).toEqual(["work", "manual", "SYNTHETIC_VALUE", ["api.github.com"], "SECRET_MANUAL", "authorization"]);
  await s.requests.stop();
});

test("multiple tokens share domains with unique names/env; env conflicts are checked again at approval", async () => {
  const s = setup();
  const args = { name: "github-atlas", env: "ATLAS_TOKEN", domains: ["api.github.com"], reason: "Read issues" };
  s.secrets.push({ name: "github", value: "hidden", hosts: [{ host: "api.github.com", port: 443 }], header: "authorization", env: "GITHUB_TOKEN" });
  expect(await s.requests.request("work", "pet", { ...args, env: "GITHUB_TOKEN" })).toMatchObject({ status: "refused" });
  await expect(s.requests.request("work", "pet", { ...args, env: "PATH" })).rejects.toThrow("env");
  await s.requests.request("work", "pet", args);
  await s.requests.handle(s.input(`/secret SYNTHETIC_VALUE`));
  s.decide("save"); await flush();
  expect(s.saved[0]).toEqual(["work", "github-atlas", "SYNTHETIC_VALUE", ["api.github.com"], "ATLAS_TOKEN", "authorization"]);
  await s.requests.request("work", "pet", { ...args, name: "github-second", env: "SECOND_TOKEN" });
  await s.requests.handle(s.input(`/secret SYNTHETIC_VALUE`));
  s.secrets.push({ ...s.secrets[0]!, name: "race", env: "SECOND_TOKEN" });
  s.decide("save"); await flush();
  expect(s.saved).toHaveLength(1);
  await s.requests.stop();
});

test("a retaining chat accepts /secret on the host, never forwards raw tokens or claims deletion", async () => {
  const s = setup();
  const input = s.input("/secret weather ghp_RETAINED_SYNTHETIC api.example.com", { retainsIncomingSecrets: true });
  expect(await s.requests.handle(input)).toBe(true);
  expect(s.deletes()).toBe(0);
  expect(input.text).toBe("");
  expect(s.notices.join()).toContain("Delete it yourself");
  s.decide("save"); await flush();
  expect(s.saved[0]).toEqual(["work", "weather", "ghp_RETAINED_SYNTHETIC", ["api.example.com"], "SECRET_WEATHER", "authorization"]);
  expect(JSON.stringify([s.notifications, s.logs, s.notices])).not.toContain("ghp_RETAINED_SYNTHETIC");
  let forwarded = false;
  await s.requests.handle(s.input("xapp-SYNTHETIC-DO-NOT-FORWARD", { retainsIncomingSecrets: true, sendRaw: async () => { forwarded = true; } }));
  expect(forwarded).toBe(false);
  expect(s.deletes()).toBe(0);
  await s.requests.stop();
});


test("secret requests check names and variables only within their own house", async () => {
  const s = setup();
  s.houses.push({ ...s.houses[0]!, name: "other", secrets: [{ name: "weather", value: "private", hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: "WEATHER_TOKEN" }] });
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Need weather" })).toMatchObject({ status: "pending" });
  expect(await s.requests.request("other", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], reason: "Need weather" })).toMatchObject({ status: "refused" });
  await s.requests.stop();
});

const existingSecret = (): Secret => ({ name: "weather", value: "NEVER_SHOW_EXISTING_VALUE", hosts: [{ host: "api.example.com", port: 443 }], header: "authorization", env: "WEATHER_TOKEN" });

test("custom header is bound to request, approval and activation", async () => {
  const s = setup();
  expect(await s.requests.request("work", "pet", { name: "weather", env: "WEATHER_TOKEN", domains: ["api.example.com"], header: "X-Api-Key", reason: "Weather" })).toMatchObject({ status: "pending", header: "x-api-key" });
  expect(s.changeCard().text).toContain("x-api-key");
  await s.requests.handle(s.input("/secret SYNTHETIC_VALUE"));
  expect(s.card().text).toContain("x-api-key");
  s.decide("save"); await flush();
  expect(s.saved[0]?.at(-1)).toBe("x-api-key");
  expect(s.notifications.join()).toContain("in the x-api-key header");
  await s.requests.stop();
});

test("update and deletion require explicit approval and never show the stored value", async () => {
  for (const action of ["update", "delete"] as const) {
    const s = setup(); s.secrets.push(existingSecret());
    const args = { action, name: "weather", reason: "Fix integration", ...(action === "update" ? { header: "X-Api-Key", domains: ["new.example.com:8443"], env: "NEW_WEATHER_TOKEN" } : {}) };
    expect(await s.requests.request("work", "pet", args)).toMatchObject({ status: "pending", action });
    expect(s.changed).toHaveLength(0);
    expect(s.changeCard().view("waiting")).toEqual({ choices: [[`Yes, ${action}`], ["Cancel"]] });
    expect(s.changeCard().press("waiting", 1)).toBe("cancel");
    expect(s.changeCard().text).toContain("authorization");
    expect(s.changeCard().text).not.toContain("NEVER_SHOW_EXISTING_VALUE");
    // Before and After as blocks, a line each: never flattened into one line.
    if (action === "update") { expect(s.changeCard().text).toMatch(/\nBefore:\nHeader: <code>[^<]+<\/code>\nFor: .+\nIn: <code>\$[A-Z_]+<\/code>\nAfter:\nHeader: <code>x-api-key<\/code>\nFor: .+\nIn: <code>\$NEW_WEATHER_TOKEN<\/code>\n/); }
    expect(await s.requests.request("work", "worker", { name: "another", env: "ANOTHER_TOKEN", domains: ["api.example.com"], reason: "Test" })).toMatchObject({ status: "busy" });
    await s.requests.handle(s.input("/secret manual SYNTHETIC api.example.com"));
    expect(s.saved).toHaveLength(0);
    s.changeDecide("save"); await flush();
    expect(s.changed).toHaveLength(1);
    expect(s.changed[0]?.slice(0, 3)).toEqual([action, "work", "weather"]);
    if (action === "update") expect(s.changed[0]?.[3]).toEqual({ header: "x-api-key", hosts: ["new.example.com:8443"], env: "NEW_WEATHER_TOKEN" });
    expect(s.notifications.join()).toContain(action === "update" ? "updated" : "deleted");
    expect(JSON.stringify([s.changeCard(), s.notifications, s.notices, s.logs])).not.toContain("NEVER_SHOW_EXISTING_VALUE");
    await s.requests.stop();
  }
});

test("secret changes fail closed on cancel, expiry, shutdown, member removal or concurrent edit", async () => {
  for (const action of ["update", "delete"] as const) for (const end of ["cancel", "expiry", "stop", "removed", "race", "env-race"] as const) {
    const s = setup(); s.secrets.push(existingSecret());
    await s.requests.request("work", "pet", { action, name: "weather", reason: "Cleanup", ...(action === "update" ? { header: "x-api-key", env: "NEW_TOKEN" } : {}) });
    if (end === "cancel") s.changeDecide("cancel");
    if (end === "expiry") s.clock.tick(1001);
    if (end === "stop") await s.requests.stop();
    if (end === "removed") s.requests.setPets([]);
    if (end === "race") { s.secrets[0]!.header = "another-header"; s.changeDecide("save"); }
    if (end === "env-race") {
      if (action === "delete") s.secrets.length = 0;
      else s.secrets.push({ ...existingSecret(), name: "another", env: "NEW_TOKEN" });
      s.changeDecide("save");
    }
    await flush();
    expect(s.changed).toHaveLength(0);
    expect(JSON.stringify([s.notifications, s.notices, s.logs])).not.toContain("NEVER_SHOW_EXISTING_VALUE");
    await s.requests.stop();
  }
});

test("invalid custom headers and empty updates are rejected; capability secrets are inaccessible", async () => {
  const s = setup(); s.secrets.push(existingSecret());
  for (const header of ["x-key\r\ninjected", "", "x key", "x".repeat(65)]) {
    await expect(s.requests.request("work", "pet", { action: "update", name: "weather", header, reason: "Fix" })).rejects.toThrow("header");
  }
  await expect(s.requests.request("work", "pet", { action: "update", name: "weather", reason: "Fix" })).rejects.toThrow("update requires");
  await expect(s.requests.request("work", "pet", { action: "delete", name: "weather", header: "x-api-key", reason: "Fix" })).rejects.toThrow("delete only");
  s.secrets[0]!.onlyForCapabilities = ["weather"];
  expect(await s.requests.request("work", "pet", { action: "delete", name: "weather", reason: "Fix" })).toMatchObject({ status: "refused" });
  expect(s.changed).toHaveLength(0);
  await s.requests.stop();
});

test("a /secret whose name can't be one says what a name may be, never repeating it", async () => {
  const s = setup();
  expect(await s.requests.handle(s.input("/secret qa14_web value-do-not-print api.example.com"))).toBe(true);
  expect(s.notices.at(-1)).toContain("a name starts with a letter and has only lowercase letters, digits and dashes, up to 31 characters (like `github-token`)");
  expect(s.notices.at(-1)).toContain("Usage: `/secret <name> <value> <domain>");
  expect(s.notices.at(-1)).not.toContain("qa14_web");
  expect(JSON.stringify(s.notices)).not.toContain("value-do-not-print");
  expect(s.saved).toHaveLength(0);
  await s.requests.stop();
});

/** A bot's secret request judged with the harnesses as the daemon has them (`agents`): before any card. */
function harnessRequests(agents: HarnessMap, save: SecretRequestOptions["save"] = async () => {}) {
  const houses: House[] = [{ name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "pet", title: "Pet" }], people: { owners: [] }, channels: [], secrets: [] }];
  const cards: unknown[] = [], notices: string[] = [], notifications: string[] = [], logs: string[] = [];
  const requests = new SecretRequests({
    reservedEnv: () => reservedEnvOf(agents), variableProblem: (env) => harnessVariableWords(agents, env),
    house: (name) => houses.find((h) => h.name === name), secrets: () => houses[0]!.secrets ?? [], save,
    choose: async (_house, _pet, card) => { cards.push(card); return undefined; },
    notice: async (_house, _pet, text) => { notices.push(text); }, notify: (_house, pet, text) => { notifications.push(`${pet}: ${text}`); }, log: (text) => logs.push(text),
  });
  return { requests, cards, notices, notifications, logs };
}

test("a bot's secret on a harness's reserved prefix, or on a variable an off harness sets, is refused in plain words before any card", async () => {
  // With the bundled Claude Code plugin (on by default) beside Echo.
  const bundled = [claudeCodeBundled(), echoBundled()];
  const on = describedHarnesses(await readBundled({ echo: { enabled: true } }, bundled), bundled);
  const off = describedHarnesses(await readBundled({ echo: { enabled: false } }, bundled), bundled);
  for (const agents of [on, off]) {
    const s = harnessRequests(agents);
    await expect(s.requests.request("work", "pet", { name: "echo", env: "ECHO_PLACEHOLDER", domains: ["api.example.com"], reason: "Tool" })).rejects.toThrow("env ECHO_PLACEHOLDER starts with ECHO_, which harness Echo keeps for itself: choose another variable");
    await expect(s.requests.request("work", "pet", { name: "home", env: "HOUSEHOLD_INSTRUCTIONS_X", domains: ["api.example.com"], reason: "Tool" })).rejects.toThrow("env must be a non-reserved uppercase environment variable name");
    await expect(s.requests.request("work", "pet", { name: "timeout", env: "MCP_TOOL_TIMEOUT", domains: ["api.example.com"], reason: "Tool" })).rejects.toThrow("env MCP_TOOL_TIMEOUT is one harness Claude Code sets itself: choose another variable");
    expect(s.cards).toEqual([]);
    await s.requests.stop();
  }
  // A variable Echo's driver sets, with its plugin off: refused all the same, naming it.
  const s = harnessRequests(off);
  await expect(s.requests.request("work", "pet", { name: "voice", env: "ECHO_VOICE", domains: ["api.example.com"], reason: "Tool" })).rejects.toThrow("env ECHO_VOICE is one harness Echo sets itself: choose another variable");
  expect(s.cards).toEqual([]);
  // The prefixes are read at each request (a getter): one installed since is refused, words or none.
  let prefixes: string[] = [];
  const plain = new SecretRequests({ reservedEnv: () => prefixes, house: () => undefined, secrets: () => [], save: async () => {}, notice: async () => {}, notify: () => {}, log: () => {} });
  prefixes = ["ECHO_"];
  await expect(plain.request("work", "pet", { name: "echo", env: "ECHO_PLACEHOLDER", domains: ["api.example.com"], reason: "Tool" })).rejects.toThrow("env must be a non-reserved uppercase environment variable name");
  await plain.stop();
  // Any other variable goes to the owner's card as before.
  await expect(s.requests.request("work", "pet", { name: "tool", env: "TOOL_SETTING", domains: ["api.example.com"], reason: "Tool" })).resolves.toMatchObject({ status: "pending" });
  await s.requests.stop();
});

test("a secret refused at write after the owner's approval is said as refused, with why, never as a glitch", async () => {
  const s = setup();
  const refusing = new SecretRequests({
    reservedEnv: [], house: (name) => s.houses.find((h) => h.name === name), secrets: () => s.secrets,
    save: async () => { throw new HouseholdError("workspace work: secret weather: its variable WEATHER_MODE is one harness Echo sets itself: give it another variable"); },
    notice: async (_house, _pet, text) => { s.notices.push(text); }, notify: (_house, pet, text) => { s.notifications.push(`${pet}: ${text}`); }, log: (text) => s.logs.push(text),
  });
  const command = s.input("/secret weather ghp_SYNTHETIC_TOKEN api.actual.com");
  expect(await refusing.handle(command)).toBe(true);
  s.decide("save"); await flush();
  expect(s.notices.at(-1)).toBe("Secret weather was refused and not saved: workspace work: secret weather: its variable WEATHER_MODE is one harness Echo sets itself: give it another variable");
  expect(s.logs.at(-1)).toBe("secret refused at write: work/pet weather");
  expect(JSON.stringify([s.logs, s.notifications, s.notices])).not.toContain("ghp_SYNTHETIC_TOKEN");
  await refusing.stop();
});
