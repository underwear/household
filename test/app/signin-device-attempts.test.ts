import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkSignin, signinDisplay, staticSource } from "../../src/core/signin-facts";
import type { CodeFlowCall } from "../../src/app/signin-attempts";
import { DEVICE_PAGE } from "../../src/plugins/codex-chatgpt/facts";
import { storeText } from "../plugins/codex-chatgpt-kit";
import { CODEX_FACTS } from "./codex-source";
import { attemptsOf, dispatched, drainLeases, folderOf, reconcileLives, rig } from "./signin-kit";

/*
 * Core's device mode of a sign-in attempt (P6.9), on the ChatGPT source's shipped facts over a real household.yaml and
 * store folder: the page and the code a flow shows are checked by the pin and the pattern before either is shown, the
 * code marked secret, then its finish's answer is checked (C0) and saved by core: an absent key added (the owner's note
 * or the fixed one), a present key of the same account reset then added (A2), another account refused before anything
 * changes (D1).
 */

const ACCOUNT = "3f9c2a6e-7d41-4b8a-9e21-0c5d6b7a8f90"; // shaped as ChatGPT's account ids are: token-shaped itself
const CODE = "FRZT-9KQ2M";
const DAY = 86_400_000;

/** A device flow (fake): it shows `shown`, then answers with `answer`; each call counted, its attempt's signal kept. */
function deviceFlow(answer: () => unknown, shown: () => unknown = () => ({ url: DEVICE_PAGE, code: CODE })) {
  const flow = {
    starts: 0, finishes: 0, signals: [] as AbortSignal[], release: Promise.resolve(),
    start: async (attempt: { signal: AbortSignal }) => { flow.starts++; flow.signals.push(attempt.signal); return shown() as never; },
    finish: async (attempt: { signal: AbortSignal }) => { flow.finishes++; await flow.release; if (attempt.signal.aborted) throw new Error("cancelled"); return answer() as never; },
  };
  return flow;
}

const answerOf = (text: string, account = ACCOUNT) => ({ files: { "auth.json": text }, account, plan: "plus" });

function codexRig() {
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const secrets: string[] = [];
  const saved: string[] = [];
  return { r, secrets, saved, attempts: (flow: ReturnType<typeof deviceFlow>) => {
    const attempts = attemptsOf(r, () => flow as unknown as CodeFlowCall, (key) => saved.push(key));
    (attempts as unknown as { deps: { secret: (code: string) => void } }).deps.secret = (code) => secrets.push(code);
    return attempts.device();
  } };
}

test("a device sign-in shows the pinned page and the code alone, marks the code secret, then saves Codex's bytes under an added key", async () => {
  const { r, secrets, saved, attempts } = codexRig();
  const text = storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT, email: "owner@example.org" });
  const flow = deviceFlow(() => answerOf(text));
  const login = await attempts(flow).start("chatgpt", "my own note");
  expect({ url: login.url, code: login.code }).toEqual({ url: DEVICE_PAGE, code: CODE });
  expect(secrets).toEqual([CODE]);
  await login.done;
  expect(flow.finishes).toBe(1);
  const key = (await r.config.load()).keys.find((each) => each.name === "chatgpt")!;
  expect({ provider: key.provider, value: key.value, note: key.note }).toEqual({ provider: "openai", value: `codex-chatgpt:${ACCOUNT}`, note: "my own note" });
  // Exactly Codex's bytes: a store that is its own metadata is never rewritten by core (no safe projection).
  expect(readFileSync(join(r.root, "chatgpt", "auth.json"), "utf8")).toBe(text);
  expect(Object.keys(folderOf(r.root, "chatgpt"))).toEqual(["auth.json"]);
  expect(saved).toEqual(["chatgpt"]);
  // An email core wouldn't show is not cut out of the store (its tokens' claims are Codex's): the bytes stay, the owner's view hides it.
  const odd = storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT, email: "not an email" });
  await (await attempts(deviceFlow(() => answerOf(odd))).start("odd")).done;
  expect(readFileSync(join(r.root, "odd", "auth.json"), "utf8")).toBe(odd);
  // Without a note of the owner's: the fixed one.
  const other = await attempts(deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT })))).start("second");
  await other.done;
  expect((await r.config.load()).keys.find((each) => each.name === "second")!.note).toBe("Household ChatGPT subscription");
});

test("a page or a code core would not pass on is refused before anything is shown: a query, a second link, another host, a code of another shape", async () => {
  for (const shown of [
    { url: `${DEVICE_PAGE}?next=https://evil.example`, code: CODE },
    { url: `${DEVICE_PAGE} https://evil.example`, code: CODE },
    { url: "https://auth.openai.com.evil.example/codex/device", code: CODE },
    { url: `${DEVICE_PAGE}#x`, code: CODE },
    { url: DEVICE_PAGE, code: "FRZT-9KQ2M EXTRA" },
    { url: DEVICE_PAGE, code: " FRZT-9KQ2M" },
    { url: DEVICE_PAGE, code: "frzt-9kq2m" },
    { url: DEVICE_PAGE },
  ]) {
    const { r, secrets, attempts } = codexRig();
    const flow = deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })), () => shown);
    await expect(attempts(flow).start("chatgpt")).rejects.toThrow("nothing was saved; try again");
    expect([JSON.stringify(shown), flow.finishes, secrets.length, r.fences.of("chatgpt")]).toEqual([JSON.stringify(shown), 0, 0, undefined]);
  }
});

test("D1: a present key signed in again with another account is refused before its reset: its store and key as they were", async () => {
  const { r, attempts } = codexRig();
  const first = storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT });
  await (await attempts(deviceFlow(() => answerOf(first))).start("chatgpt")).done;
  await reconcileLives(r);
  const other = storeText({ expiresAt: Date.now() + 10 * DAY, account: "other-account" });
  const refused = await attempts(deviceFlow(() => answerOf(other, "other-account"))).start("chatgpt");
  await expect(refused.done).rejects.toThrow("of another account than key 'chatgpt'");
  expect(readFileSync(join(r.root, "chatgpt", "auth.json"), "utf8")).toBe(first);
  expect((await r.config.load()).keys.find((each) => each.name === "chatgpt")!.value).toBe(`codex-chatgpt:${ACCOUNT}`);
  expect(r.fences.of("chatgpt")).toBeUndefined();
  // The same account again: checked, reset, then added into the signed-out key (the key and its note stay).
  const again = storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT, refresh: "refresh-again" });
  await (await attempts(deviceFlow(() => answerOf(again))).start("chatgpt", "ignored for a present key")).done;
  expect(readFileSync(join(r.root, "chatgpt", "auth.json"), "utf8")).toBe(again);
  expect((await r.config.load()).keys.find((each) => each.name === "chatgpt")!.note).toBe("Household ChatGPT subscription");
});

test("a cancel while the person is at the page ends it (its flow's signal), nothing saved, the name free; one saving can't be cancelled", async () => {
  const { r, attempts } = codexRig();
  const flow = deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })));
  let release!: () => void;
  flow.release = new Promise<void>((resolve) => { release = resolve; });
  const login = await attempts(flow).start("chatgpt");
  expect(login.cancel()).toBe(true);
  expect(flow.signals[0]!.aborted).toBe(true);
  release();
  await expect(login.done).rejects.toThrow("cancelled or replaced");
  expect(r.fences.of("chatgpt")).toBeUndefined();
  expect((await r.config.load()).keys).toEqual([]);
  // Saving: too late (its outcome still comes).
  r.seams.push({ at: "config", how: "kill" });
  const saving = await attempts(deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })))).start("late");
  for (let i = 0; i < 100 && !r.reached.includes("config"); i++) await Bun.sleep(5);
  expect(saving.cancel()).toBe(false);
});

test("C0 on a store that names its own account: the account's own text is no echo of a secret; a token of the store echoed is", () => {
  const text = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  expect(checkSignin(CODEX_FACTS, answerOf(text), { secrets: [], prefixes: [] })).toMatchObject({ account: ACCOUNT });
  const refresh = "rt-0123456789abcdefghijklmnopqrstuv";
  const echoing = storeText({ expiresAt: Date.now() + DAY, account: refresh.slice(0, 20), refresh });
  expect(checkSignin(CODEX_FACTS, answerOf(echoing, refresh.slice(0, 20)), { secrets: [], prefixes: [] })).toEqual({ refused: "echo" });
  // The owner's view of it: its email and plan from the claims, each checked at display time.
  expect(signinDisplay(CODEX_FACTS, storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT, email: "owner@example.org" }), ACCOUNT, { secrets: [], prefixes: [] })).toEqual({ email: "owner@example.org" });
  expect(signinDisplay(CODEX_FACTS, storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT, email: "not an email" }), ACCOUNT, { secrets: [], prefixes: [] })).toEqual({ email: "(hidden)" });
  expect(staticSource(CODEX_FACTS).connect).toBe("device");
});

test("a store that is its own metadata is never written apart from a promotion: writeMeta refused, even under its dispatched lease", async () => {
  const { r, attempts } = codexRig();
  await (await attempts(deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })))).start("chatgpt")).done;
  await reconcileLives(r);
  const life = r.lives.of(CODEX_FACTS.id, "chatgpt")!;
  const lease = dispatched(r, "chatgpt", life.id);
  await expect(r.keys.writeMeta(CODEX_FACTS.id, "chatgpt", life.id, storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT }), lease)).rejects.toThrow("only a promotion changes it");
  lease.end();
});

test("a parked restore into a stored source's folder, as a running Household makes it: household.yaml checked again under the key's lock (the key changed since: nothing written), then the key's life ends so the next reload mints it afresh", async () => {
  const { PluginSignins } = await import("../../src/app/plugin-signins");
  const { r } = codexRig();
  const signins = new PluginSignins({
    stores: [r.def], config: r.commitConfig,
    keyNow: (key) => r.config.loadSync().keys.find((each) => each.name === key),
    deletion: () => "missing", flow: () => ({ off: "none" }), secrets: () => [], secret: () => {},
    saved: async () => {}, changed: () => {}, log: { info: () => {}, warn: () => {} },
  });
  await r.config.addKey("chatgpt", { provider: "openai", value: `codex-chatgpt:${ACCOUNT}` });
  await signins.reconcile(signins.livesRead(), await r.config.load());
  const before = signins.lives.of(CODEX_FACTS.id, "chatgpt")!;
  // Found for another account than household.yaml names now (it changed while the restore waited): nothing written.
  let wrote = 0;
  const parked = (key: string, account: string, text = storeText({ expiresAt: Date.now() + DAY, account })) => [{ path: `${key}/auth.json`, key, content: text }];
  await expect(signins.restoring(CODEX_FACTS.id, [{ name: "chatgpt", account: "another-account" }], async () => { wrote++; }, parked("chatgpt", "another-account"))).rejects.toThrow("changed since the restore began");
  await expect(signins.restoring(CODEX_FACTS.id, [{ name: "gone", account: ACCOUNT }], async () => { wrote++; }, parked("gone", ACCOUNT))).rejects.toThrow("changed since the restore began");
  // M6: a store the live reading refuses (no id token: what an older backup's tolerant check let through), or another
  // account's, or none at all, is refused before anything is written.
  const legacy = JSON.parse(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })) as { tokens: Record<string, unknown> };
  delete legacy.tokens.id_token;
  for (const files of [parked("chatgpt", ACCOUNT, JSON.stringify(legacy)), parked("chatgpt", "someone-else"), []]) {
    await expect(signins.restoring(CODEX_FACTS.id, [{ name: "chatgpt", account: ACCOUNT }], async () => { wrote++; }, files)).rejects.toThrow("is not one this Household can use");
  }
  expect(wrote).toBe(0);
  expect(signins.lives.of(CODEX_FACTS.id, "chatgpt")).toBe(before);
  // As found: written under the lock, and the key's life ends (the reload that follows mints a new one).
  await signins.restoring(CODEX_FACTS.id, [{ name: "chatgpt", account: ACCOUNT }], async () => { wrote++; }, parked("chatgpt", ACCOUNT));
  expect(wrote).toBe(1);
  expect(signins.lives.of(CODEX_FACTS.id, "chatgpt")?.state ?? "revoked").toBe("revoked");
  expect(signins.fences.of("chatgpt")).toBeUndefined();
});

// ---- P6.9 fix round 1: core -----------------------------------------------------------------------------------------

/** A key `k` of ACCOUNT with store `text`, its life minted: the rig, the life. */
async function storedKey(text: string) {
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  mkdirSync(join(r.root, "k"), { recursive: true, mode: 0o700 });
  writeFileSync(join(r.root, "k", "auth.json"), text, { mode: 0o600 });
  await r.config.addKey("k", { provider: "openai", value: `codex-chatgpt:${ACCOUNT}` });
  await reconcileLives(r);
  return { r, life: r.lives.of(CODEX_FACTS.id, "k")! };
}

test("H3: a candidate is kept only over the very file its exchange went out with: one saved meanwhile from outside is kept, nothing written over it", async () => {
  const before = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  const { r, life } = await storedKey(before);
  const lease = dispatched(r, "k", life.id, before);
  const outside = storeText({ expiresAt: Date.now() + 5 * DAY, account: ACCOUNT, refresh: "refresh-outside" });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(r.root, "k", "auth.json"), outside);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", life.id, storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "refresh-rotated" }), lease)).toBe("changed");
  expect(folderOf(r.root, "k")).toEqual({ "auth.json": outside });
  expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBeUndefined();
  lease.end();
  // The file it went out with still there: written.
  const second = dispatched(r, "k", life.id);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", life.id, storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "refresh-rotated-2" }), second)).toBeUndefined();
  expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
  second.end();
});

test("m3: a candidate renamed into place whose folder's sync failed is written: no throw, the key pending, decided as any", async () => {
  const before = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  const { r, life } = await storedKey(before);
  const lease = dispatched(r, "k", life.id);
  // The candidate file's own rename lands, its folder's sync after it fails (the descriptor's went through).
  let syncs = 0;
  r.syncs.fail = (folder) => { if (folder.endsWith(".household-candidate") && ++syncs === 2) throw new Error("sync failed"); };
  const rotated = storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "refresh-rotated" });
  await r.keys.writeCandidate(CODEX_FACTS.id, "k", life.id, rotated, lease);
  delete r.syncs.fail;
  expect(folderOf(r.root, "k")[".household-candidate/auth.json"]).toBe(rotated);
  expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
  lease.end();
});

test("H4: at a start, a third digest supersedes a waiting candidate only when it is a complete sign-in of the key's account; text an interrupted older write left keeps both, the key withheld for repair", async () => {
  for (const [third, superseded] of [["{", false], [storeText({ expiresAt: Date.now() + DAY, account: "someone-else" }), false], [storeText({ expiresAt: Date.now() + 2 * DAY, account: ACCOUNT, refresh: "refresh-older-release" }), true]] as const) {
    const before = storeText({ expiresAt: Date.now() - DAY, account: ACCOUNT });
    const { r, life } = await storedKey(before);
    const lease = dispatched(r, "k", life.id);
    const rotated = storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "refresh-rotated" });
    await r.keys.writeCandidate(CODEX_FACTS.id, "k", life.id, rotated, lease);
    lease.end();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(r.root, "k", "auth.json"), third);
    const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
    await next.commits.recover(next.def);
    await reconcileLives(next);
    const files = folderOf(r.root, "k");
    expect([third.slice(0, 20), files[".household-candidate/auth.json"] === rotated]).toEqual([third.slice(0, 20), !superseded]);
    expect(files["auth.json"]).toBe(third);
    expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe(superseded ? undefined : "incomplete");
  }
});

test("M4: a store core never rewrites whose shown field echoes only the code (display can't know it later) is refused at C0; a field hidden for its own shape stays hidden at display", () => {
  const code = "TEST-12345";
  const echoing = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT, email: "TEST@example.org" });
  expect(checkSignin(CODEX_FACTS, answerOf(echoing), { code, secrets: [], prefixes: [] })).toEqual({ refused: "echo" });
  const odd = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT, email: "not an email" });
  expect(checkSignin(CODEX_FACTS, answerOf(odd), { code, secrets: [], prefixes: [] })).toMatchObject({ account: ACCOUNT });
  expect(signinDisplay(CODEX_FACTS, odd, ACCOUNT, { secrets: [], prefixes: [] })).toEqual({ email: "(hidden)" });
});

test("M5: the withheld words are source-neutral (no cadence of one source's), and the other-account refusal says the previous sign-in is unchanged", async () => {
  const { withheldWords } = await import("../../src/core/credential-source");
  const pending = withheldWords("pending", "house key signin codex-chatgpt k");
  expect(pending).toContain("Household retries automatically while the sign-in plugin is on and a bot uses this key");
  expect(pending).not.toContain("5 minutes");
  const { attempts } = codexRig();
  const { r } = codexRig();
  void r;
  const first = storeText({ expiresAt: Date.now() + 10 * DAY, account: ACCOUNT });
  const own = codexRig();
  await (await own.attempts(deviceFlow(() => answerOf(first))).start("chatgpt")).done;
  const refused = await own.attempts(deviceFlow(() => answerOf(storeText({ expiresAt: Date.now() + DAY, account: "other" }), "other"))).start("chatgpt");
  const error = await refused.done.catch((thrown: unknown) => thrown as Error);
  expect((error as Error).message).toContain("the previous sign-in is unchanged");
  expect((error as Error).message).not.toContain("organization");
  void attempts;
});

test("minor 3: a stored source's device sign-in has one reload owner (core's save): the sign-in route asks for none more", async () => {
  const { SourceSignins } = await import("../../src/app/source-signins");
  let applied = 0;
  const done = Promise.withResolvers<void>();
  const flow = { start: async () => ({ url: DEVICE_PAGE, code: CODE, done: done.promise, cancel: () => true }) };
  for (const reloads of [true, false]) {
    applied = 0;
    const signins = new SourceSignins({ flows: [{ source: { id: "codex-chatgpt", service: "ChatGPT" }, mint: { kind: "device", flow }, ...(reloads ? { reloads: true as const } : {}) }], apply: async () => { applied++; } });
    await signins.start("codex-chatgpt", "k");
    done.resolve();
    await Bun.sleep(10);
    expect([reloads, applied]).toEqual([reloads, reloads ? 0 : 1]);
    signins.stopAll();
  }
});

test("M6 (GPT parked): a parked store the live reading refuses is not restored by a running Household: nothing written, the parked entry kept, said why", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const { PluginSignins } = await import("../../src/app/plugin-signins");
  const { restoreParked } = await import("../../src/app/parked");
  const { knownDataContributors } = await import("../../src/app/agents");
  const { PARKED_INDEX, parkedRoot } = await import("../../src/infra/parked-data");
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(parkedRoot(r.dir), "r1");
  await r.config.addKey("k", { provider: "openai", value: `codex-chatgpt:${ACCOUNT}` });
  const signins = new PluginSignins({ stores: [r.def], config: r.commitConfig, keyNow: () => undefined, deletion: () => "missing", flow: () => ({ off: "none" }), secrets: () => [], secret: () => {}, saved: async () => {}, changed: () => {}, log: { info: () => {}, warn: () => {} } });
  mkdirSync(join(dir, CODEX_FACTS.id, "k"), { recursive: true });
  const legacy = JSON.parse(storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT })) as { tokens: Record<string, unknown> };
  delete legacy.tokens.id_token;
  writeFileSync(join(dir, CODEX_FACTS.id, "k", "auth.json"), JSON.stringify(legacy));
  writeFileSync(join(dir, PARKED_INDEX), JSON.stringify({ archive: { created: "2027-01-01T00:00:00Z", household: "0.26.1" }, parkedAt: "2027-01-02T00:00:00Z", entries: [{ name: CODEX_FACTS.id, label: "Codex subscription", reason: "unclaimed", data: { id: CODEX_FACTS.id, version: 1 }, files: ["k/auth.json"] }] }));
  await expect(restoreParked(r.dir, join(r.dir, "household.yaml"), `r1/${CODEX_FACTS.id}`, (await r.config.load()).keys, knownDataContributors(), { writes: (contributor, keys, write, files) => signins.restoring(contributor, keys, write, files) })).rejects.toThrow("is not one this Household can use");
  expect(existsSync(join(dir, CODEX_FACTS.id, "k", "auth.json"))).toBe(true);
  expect(existsSync(join(r.root, "k", "auth.json"))).toBe(false);
});

// ---- P6.9 fix round 2: core (GPT's probes B) ------------------------------------------------------------------------

for (const mode of ["partial", "format-live", "format-restart", "sync-descriptor", "sync-file", "sync-always"] as const) {
  test(`round 2 ${mode}: the rotation is never lost to a file that only changed form, an interrupted write, or a folder sync that failed after a rename`, async () => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
    const dir = join(r.root, "k"), path = join(dir, "auth.json");
    mkdirSync(dir, { recursive: true });
    const old = storeText({ expiresAt: Date.now() - 1e5, account: ACCOUNT }), fresh = storeText({ expiresAt: Date.now() + 9e8, account: ACCOUNT, refresh: "rotated-fake" });
    writeFileSync(path, old, { mode: 0o600 });
    await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
    await reconcileLives(r);
    const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
    const candidate = join(dir, ".household-candidate", "auth.json");
    const formatted = JSON.stringify(JSON.parse(old));
    if (mode === "partial") writeFileSync(path, "{");
    if (mode === "format-live") writeFileSync(path, formatted);
    let syncs = 0;
    r.syncs.fail = (folder) => {
      if (!folder.endsWith(".household-candidate")) return;
      syncs++;
      if (mode === "sync-always" || syncs === (mode === "sync-descriptor" ? 1 : mode === "sync-file" ? 2 : 0)) throw new Error("unsynced");
    };
    const result = await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, fresh, lease);
    delete r.syncs.fail;
    lease.end();
    expect(existsSync(candidate) && readFileSync(candidate, "utf8") === fresh).toBe(true);
    // An interrupted outside write: both kept, the key withheld for repair, neither chosen (never promoted).
    expect([mode, result, r.lives.of(CODEX_FACTS.id, "k")!.withheld]).toEqual([mode, mode === "partial" ? "conflict" : undefined, mode === "partial" ? "incomplete" : "pending"]);
    if (mode === "format-restart") {
      // The spent base reformatted while Household was stopped: it never supersedes the candidate, which stays to renew it.
      writeFileSync(path, formatted);
      const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
      await next.commits.recover(next.def);
      await reconcileLives(next);
      expect(existsSync(candidate) && readFileSync(candidate, "utf8") === fresh).toBe(true);
      expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
    }
  });
}

test("round 2 M-B: a field core can't rewrite that overlaps the code is refused, even while another live value also masks it", () => {
  const code = "TEST-12345";
  const text = storeText({ expiresAt: Date.now() + 9e8, account: ACCOUNT, email: "TEST-12345+abcdefgh@example.invalid" });
  expect(checkSignin(CODEX_FACTS, answerOf(text), { prefixes: [CODEX_FACTS.marker.prefix], secrets: ["other-fake-abcdefgh"], code })).toEqual({ refused: "echo" });
});

test("round 2 minor: the account-run exception is a store's that embeds its account only: Claude's separate metadata keeps the earlier rule (an account echoing a credentials run is refused)", async () => {
  const { FACTS: CLAUDE_FACTS, credentials, pairFiles } = await import("../plugins/claude-signin-kit");
  const { canonicalRuns } = await import("../../src/core/signin-facts");
  const account = "org-123456789012345678901234";
  const files = pairFiles(credentials(Date.now() + 1e7, { scopes: [account] }), { orgId: account });
  expect(checkSignin(CLAUDE_FACTS, { account, files }, { prefixes: [CLAUDE_FACTS.marker.prefix], secrets: [] })).toEqual({ refused: "echo" });
  expect(canonicalRuns(CLAUDE_FACTS, files["credentials.json"], account)).toContain(account);
  const store = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  expect(canonicalRuns(CODEX_FACTS, store, ACCOUNT)).not.toContain(ACCOUNT);
});

test("round 2 minor: ChatGPT's facts name what the gateway may serve (the access token alone) and the credential (the refresh token)", () => {
  const store = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT, refresh: "refresh-named" });
  const tokens = JSON.parse(store).tokens as Record<string, string>;
  expect(CODEX_FACTS.published!(store)).toBe(tokens.access_token!);
  expect(CODEX_FACTS.credential!(store)).toBe("refresh-named");
  expect([CODEX_FACTS.published!("{"), CODEX_FACTS.credential!("{")]).toEqual([undefined, undefined]);
});

test("round 2 H-A: a rotation kept beside an unusable file is never promoted, even under its own lease, and stays withheld for repair across a restart", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(r.root, "k");
  mkdirSync(dir, { recursive: true });
  const old = storeText({ expiresAt: Date.now() - 1e5, account: ACCOUNT }), fresh = storeText({ expiresAt: Date.now() + 9e8, account: ACCOUNT, refresh: "rotated-fake" });
  writeFileSync(join(dir, "auth.json"), old, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
  writeFileSync(join(dir, "auth.json"), "{");
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, fresh, lease)).toBe("conflict");
  const { sha256Hex } = await import("../../src/infra/plain-folder");
  await expect(r.keys.promote(CODEX_FACTS.id, "k", id, sha256Hex(fresh), { account: ACCOUNT }, lease)).rejects.toThrow();
  lease.end();
  expect(readFileSync(join(dir, "auth.json"), "utf8")).toBe("{");
  const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
  await next.commits.recover(next.def);
  await reconcileLives(next);
  expect(existsSync(join(dir, ".household-candidate", "auth.json"))).toBe(true);
  expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("incomplete");
});

// ---- P6.9 round 3 (GPT's probes) -------------------------------------------------------------------------------------

for (const mode of ["missing", "truncated", "removed"] as const) {
  test(`round 3 H1 (${mode}): ${mode === "removed" ? "a key folder gone (a removed key) is never recreated for a rotation" : "a live file gone or cut mid-character under a live lease keeps the rotation as a conflict, withheld for repair across a restart"}`, async () => {
    const { mkdirSync, writeFileSync, existsSync, renameSync, rmSync } = await import("node:fs");
    const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
    const dir = join(r.root, "k"), path = join(dir, "auth.json");
    mkdirSync(dir, { recursive: true });
    const old = storeText({ expiresAt: Date.now() - 1e5, account: ACCOUNT }), fresh = storeText({ expiresAt: Date.now() + 9e8, account: ACCOUNT, refresh: "rotated-fake" });
    writeFileSync(path, old, { mode: 0o600 });
    await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
    await reconcileLives(r);
    const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
    if (mode === "missing") renameSync(path, `${path}.old`);
    if (mode === "truncated") writeFileSync(path, Buffer.from([123, 34, 195]));
    if (mode === "removed") rmSync(dir, { recursive: true, force: true });
    if (mode === "removed") {
      await expect(r.keys.writeCandidate(CODEX_FACTS.id, "k", id, fresh, lease)).rejects.toThrow();
      lease.end();
      expect(existsSync(dir)).toBe(false);
      return;
    }
    expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, fresh, lease)).toBe("conflict");
    lease.end();
    const candidate = join(dir, ".household-candidate", "auth.json");
    expect(readFileSync(candidate, "utf8")).toBe(fresh);
    expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("incomplete");
    const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
    await next.commits.recover(next.def);
    await reconcileLives(next);
    expect(existsSync(candidate) && readFileSync(candidate, "utf8") === fresh).toBe(true);
    expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("incomplete");
  });
}

// ---- P6.9 round 3 M1 (GPT): the same refresh token beside another access token -------------------------------------

const M1_MODES = ["drop", "later", "fresher", "rotated", "unreadable", "different", "format"] as const;
const m1Title: Record<(typeof M1_MODES)[number], string> = {
  drop: "drops an expired candidate holding nothing the newer outside copy lacks (the same refresh token): said once, the key serves the outside copy",
  later: "drops a candidate whose access token expires before the outside copy's (the same refresh token): the key serves the outside copy",
  fresher: "keeps both when the candidate's access token is the fresher: the key withheld, the owner told another copy was saved outside Household",
  rotated: "keeps both when the candidate carries a rotated refresh token the outside copy lacks: withheld as diverged, across restarts",
  unreadable: "keeps both when the expiries can't be read: withheld as diverged",
  different: "drops a candidate a real replacement (another credential) superseded",
  format: "rebases a candidate over its base only reformatted",
};

for (const mode of M1_MODES) {
  test(`r3 M1 (${mode}): a restart ${m1Title[mode]}`, async () => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const { withheldWords } = await import("../../src/core/credential-source");
    const facts = mode === "unreadable" ? { ...CODEX_FACTS, times: () => undefined } : CODEX_FACTS;
    const r = rig(undefined, facts, "codex-chatgpt");
    const dir = join(r.root, "k"), path = join(dir, "auth.json"), candidate = join(dir, ".household-candidate", "auth.json");
    mkdirSync(dir, { recursive: true });
    const now = Date.now(), h = 3_600_000;
    const file = (at: number, expires: number, refresh = "refresh-fake-1") => storeText({ issuedAt: now + at * h, lastRefreshAt: now + at * h, expiresAt: now + expires * h, account: ACCOUNT, refresh });
    const old = file(-24, -8);
    // The candidate, issued eight hours ago (Household stopped meanwhile): run out an hour ago, or still valid.
    const stale = file(-8, mode === "later" ? 5 : mode === "fresher" ? 300 : -1, mode === "rotated" ? "rotated-fake" : undefined);
    const newer = mode === "format" ? JSON.stringify(JSON.parse(old)) : file(-2, 220, mode === "different" ? "different-fake" : undefined);
    writeFileSync(path, old, { mode: 0o600 });
    await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
    await reconcileLives(r);
    const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
    expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, stale, lease)).toBeUndefined();
    lease.end();
    // Saved from outside while Household was stopped.
    writeFileSync(path, newer);
    const next = rig(r.dir, facts, "codex-chatgpt");
    await next.commits.recover(next.def);
    await reconcileLives(next);
    const life = next.lives.of(CODEX_FACTS.id, "k")!;
    const check = next.keys.verifyLease(CODEX_FACTS.id, "k", life.id, drainLeases()) as { end(): void } | undefined;
    check?.end();
    expect(readFileSync(path, "utf8")).toBe(newer);
    const superseded = next.lines.filter((line) => line.includes("the newer one is kept and used"));
    if (mode === "format") {
      // Its base only reformatted: the candidate still renews it, pending and eligible for its check.
      expect([life.withheld, check !== undefined, readFileSync(candidate, "utf8") === stale]).toEqual(["pending", true, true]);
    } else if (mode === "different" || mode === "drop" || mode === "later") {
      // The candidate goes; the live file is served (its life not withheld, its access token what the gateway gets).
      expect([life.withheld, check, existsSync(candidate)]).toEqual([undefined, undefined, false]);
      const read = await next.keys.read(CODEX_FACTS.id, "k", life.id, "auth.json");
      expect(read?.text).toBe(newer);
      expect(next.lives.publishable(CODEX_FACTS.id, "k", life.id, read!.rev)).toBe(true);
      expect(superseded).toHaveLength(mode === "different" ? 0 : 1);
      expect(next.lines.join("\n")).not.toContain(JSON.parse(newer).tokens.access_token);
    } else {
      // Freshness unresolvable: neither lost, neither chosen, no check issued; the owner told what happened.
      expect([life.withheld, check, readFileSync(candidate, "utf8") === stale, superseded.length]).toEqual(["diverged", undefined, true, 0]);
      expect(withheldWords("diverged", "house key signin codex-chatgpt k")).toContain("saved outside Household");
      const again = rig(r.dir, facts, "codex-chatgpt");
      await again.commits.recover(again.def);
      await reconcileLives(again);
      expect([again.lives.of(CODEX_FACTS.id, "k")!.withheld, readFileSync(path, "utf8") === newer, readFileSync(candidate, "utf8") === stale]).toEqual(["diverged", true, true]);
    }
  });
}

for (const mode of ["kept", "dropped"] as const) {
  test(`r3 M1 (live, ${mode}): a copy saved from outside during the exchange with the same refresh token and another access token ${mode === "kept" ? "keeps a rotation carrying a new refresh token beside it, withheld as diverged, never rebased over it" : "makes a rotation with nothing it lacks redundant: the outside copy kept, the rotation set aside"}`, async () => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
    const dir = join(r.root, "k"), path = join(dir, "auth.json"), candidate = join(dir, ".household-candidate", "auth.json");
    mkdirSync(dir, { recursive: true });
    const old = storeText({ expiresAt: Date.now() - 1e5, account: ACCOUNT });
    const fresh = storeText({ expiresAt: Date.now() + (mode === "kept" ? 9e8 : 7e8), account: ACCOUNT, ...(mode === "kept" ? { refresh: "rotated-fake" } : {}) });
    const outside = storeText({ expiresAt: Date.now() + 8e8, account: ACCOUNT });
    writeFileSync(path, old, { mode: 0o600 });
    await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
    await reconcileLives(r);
    const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
    writeFileSync(path, outside);
    expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, fresh, lease)).toBe(mode === "kept" ? "conflict" : "changed");
    if (mode === "kept") {
      const { sha256Hex } = await import("../../src/infra/plain-folder");
      await expect(r.keys.promote(CODEX_FACTS.id, "k", id, sha256Hex(fresh), { account: ACCOUNT }, lease)).rejects.toThrow();
    }
    lease.end();
    expect(readFileSync(path, "utf8")).toBe(outside);
    if (mode === "kept") {
      expect(readFileSync(candidate, "utf8")).toBe(fresh);
      expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("diverged");
      const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
      await next.commits.recover(next.def);
      await reconcileLives(next);
      expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("diverged");
    } else {
      expect(existsSync(candidate)).toBe(false);
      expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBeUndefined();
    }
  });
}
