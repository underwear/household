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

test("H3 (round 1 policy): a candidate over a file saved meanwhile from outside with a credential of its own is contested: both kept, nothing written over it, the candidate pending for both to be checked", async () => {
  const before = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  const { r, life } = await storedKey(before);
  const lease = dispatched(r, "k", life.id, before);
  const outside = storeText({ expiresAt: Date.now() + 5 * DAY, account: ACCOUNT, refresh: "refresh-outside" });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(r.root, "k", "auth.json"), outside);
  const rotated = storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "refresh-rotated" });
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", life.id, rotated, lease)).toBe("contested");
  expect(folderOf(r.root, "k")["auth.json"]).toBe(outside);
  expect(folderOf(r.root, "k")[".household-candidate/auth.json"]).toBe(rotated);
  expect(r.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
  // Its check gets both copies; the candidate is never promoted over the outside copy before that copy failed its own.
  expect((await r.keys.candidate(CODEX_FACTS.id, "k", life.id))?.outside).toBe(outside);
  const { sha256Hex } = await import("../../src/infra/plain-folder");
  await expect(r.keys.promote(CODEX_FACTS.id, "k", life.id, sha256Hex(rotated), { account: ACCOUNT }, lease)).rejects.toThrow("not checked yet");
  lease.end();
});

test("H3: a candidate over the very file its exchange went out with is written as usual", async () => {
  const before = storeText({ expiresAt: Date.now() + DAY, account: ACCOUNT });
  const { r, life } = await storedKey(before);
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

test("H4 (round 1): at a start, a third digest never supersedes a waiting candidate: text an interrupted older write left keeps both, withheld for repair; a complete sign-in of the key's account with a credential of its own contests it (both kept, both checked)", async () => {
  for (const [third, contested] of [["{", false], [storeText({ expiresAt: Date.now() + DAY, account: "someone-else" }), false], [storeText({ expiresAt: Date.now() + 2 * DAY, account: ACCOUNT, refresh: "refresh-older-release" }), true]] as const) {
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
    expect([third.slice(0, 20), files[".household-candidate/auth.json"] === rotated]).toEqual([third.slice(0, 20), true]);
    expect(files["auth.json"]).toBe(third);
    const now = next.lives.of(CODEX_FACTS.id, "k")!;
    expect(now.withheld).toBe(contested ? "pending" : "incomplete");
    if (contested) expect((await next.keys.candidate(CODEX_FACTS.id, "k", now.id))?.outside).toBe(third);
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

// ---- P6.9 round 3 M1 and fix round 1: a candidate beside a copy that changed, decided by credential -----------------

const H = 3_600_000;
/** A store of ACCOUNT issued `at` hours from now, expiring in `expires` hours, with refresh token `refresh`. */
const storeAt = (now: number, at: number, expires: number, refresh = "refresh-fake-1") => storeText({ issuedAt: now + at * H, lastRefreshAt: now + at * H, expiresAt: now + expires * H, account: ACCOUNT, refresh });

/**
 * A candidate left from an exchange of `old` (its base), the live file replaced by `live` while Household was stopped,
 * then a start: what the key is, what is kept, what was said.
 */
async function leftCandidate(old: string, candidateText: string, live: (old: string) => string, facts = CODEX_FACTS, descriptor?: (d: Record<string, unknown>) => Record<string, unknown>) {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  // The candidate written as the real source writes it; the start reads with `facts`.
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(r.root, "k"), path = join(dir, "auth.json"), candidate = join(dir, ".household-candidate", "auth.json"), descriptorPath = join(dir, ".household-candidate", "candidate.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, old, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, candidateText, lease)).toBeUndefined();
  lease.end();
  if (descriptor) writeFileSync(descriptorPath, JSON.stringify(descriptor(JSON.parse(readFileSync(descriptorPath, "utf8")) as Record<string, unknown>)));
  const liveText = live(old);
  writeFileSync(path, liveText);
  const next = rig(r.dir, facts, "codex-chatgpt");
  await next.commits.recover(next.def);
  await reconcileLives(next);
  const life = next.lives.of(CODEX_FACTS.id, "k")!;
  const read = await next.keys.read(CODEX_FACTS.id, "k", life.id, "auth.json");
  return {
    r: next, life, liveText,
    withheld: life.withheld,
    candidateKept: existsSync(candidate) && readFileSync(candidate, "utf8") === candidateText,
    liveKept: readFileSync(path, "utf8") === liveText,
    served: read !== undefined && next.lives.publishable(CODEX_FACTS.id, "k", life.id, read.rev),
    outside: life.withheld === "pending" ? (await next.keys.candidate(CODEX_FACTS.id, "k", life.id))?.outside : undefined,
    redundantSaid: next.lines.filter((line) => line.includes("that copy is kept and used")).length,
  };
}

test("round 1 rule 2 (r3 M1): an expired candidate with the same refresh token as a fresher copy saved from outside goes (said once, no token), the key serves that copy", async () => {
  const now = Date.now();
  const out = await leftCandidate(storeAt(now, -24, -8), storeAt(now, -8, -1), () => storeAt(now, -2, 220));
  expect([out.withheld, out.candidateKept, out.liveKept, out.served, out.redundantSaid]).toEqual([undefined, false, true, true, 1]);
  expect(out.r.lines.join("\n")).not.toContain(JSON.parse(out.liveText).tokens.access_token);
});

test("round 1 rule 2 (Opus M1): the same refresh token, the candidate's access token the fresher: rebased onto the copy, pending (checked, then promoted), never withheld", async () => {
  const now = Date.now();
  const out = await leftCandidate(storeAt(now, -24, -8), storeAt(now, -1, 200), () => storeAt(now, -2, 100));
  expect([out.withheld, out.candidateKept, out.liveKept, out.outside]).toEqual(["pending", true, true, undefined]);
});

test("round 1 rule 2 (GPT M1): identical copies are never withheld: the candidate's own bytes, or the same tokens reformatted, as the live file", async () => {
  const now = Date.now();
  const candidate = storeAt(now, -1, 200);
  const exact = await leftCandidate(storeAt(now, -24, -8), candidate, () => candidate);
  expect([exact.withheld, exact.candidateKept, exact.served]).toEqual([undefined, false, true]);
  const compact = await leftCandidate(storeAt(now, -24, -8), candidate, () => JSON.stringify(JSON.parse(candidate)));
  expect([compact.withheld, compact.candidateKept, compact.served, compact.redundantSaid]).toEqual([undefined, false, true, 1]);
});

test("round 1 rule 2 (GPT M2): freshness is the two files' expiries against each other, never the local clock: a candidate expiring later than the copy is kept, also when both have run out", async () => {
  const now = Date.now();
  const soon = await leftCandidate(storeAt(now, -24, -8), storeText({ expiresAt: now + 60_000, account: ACCOUNT }), () => storeAt(now, -3, -1));
  expect([soon.withheld, soon.candidateKept, soon.redundantSaid]).toEqual(["pending", true, 0]);
  const both = await leftCandidate(storeAt(now, -48, -30), storeAt(now, -8, -1), () => storeAt(now, -30, -24));
  expect([both.withheld, both.candidateKept, both.redundantSaid]).toEqual(["pending", true, 0]);
});

test("round 1 rule 2: expiries that can't be read with the same refresh token: the same credential, either kept (the copy), never withheld", async () => {
  const now = Date.now();
  const out = await leftCandidate(storeAt(now, -24, -8), storeAt(now, -1, 200), () => storeAt(now, -2, 100), { ...CODEX_FACTS, times: () => undefined });
  expect([out.withheld, out.candidateKept, out.liveKept, out.served]).toEqual([undefined, false, true, true]);
});

for (const form of ["reformatted", "another access token"] as const) {
  test(`round 1 rule 1 (Opus M1): the copy kept the refresh token the exchange spent (${form}): the candidate, with its rotated refresh token, is its successor: rebased, pending, never withheld`, async () => {
    const now = Date.now();
    const out = await leftCandidate(storeAt(now, -24, -8), storeAt(now, -1, 200, "rotated-fake"), (old) => (form === "reformatted" ? JSON.stringify(JSON.parse(old)) : storeAt(now, -2, 220)));
    expect([out.withheld, out.candidateKept, out.liveKept, out.outside]).toEqual(["pending", true, true, undefined]);
  });
}

test("round 1 rule 3 (GPT H1): an older backup with a third refresh token never erases the only rotated one: both kept, the candidate contested (its check gets both copies)", async () => {
  const now = Date.now();
  // R0, R1, R2 in rotation order: the exchange spent R1 and got R2; the file put back is R0, two rotations old.
  const out = await leftCandidate(storeAt(now, -30, -24, "refresh-r1"), storeAt(now, -1, 200, "refresh-r2"), () => storeAt(now, -80, -72, "refresh-r0"));
  expect([out.withheld, out.candidateKept, out.liveKept, out.outside === out.liveText]).toEqual(["pending", true, true, true]);
  // Decided again at every start while unresolved, never skipped for good.
  const again = rig(out.r.dir, CODEX_FACTS, "codex-chatgpt");
  await again.commits.recover(again.def);
  await reconcileLives(again);
  expect(again.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
});

test("round 1 rule 3 (Opus m1): an older descriptor without the spent credential over its base reformatted is contested (checked), never said a crash's", async () => {
  const now = Date.now();
  const out = await leftCandidate(storeAt(now, -24, -8), storeAt(now, -1, 200, "rotated-fake"), (old) => JSON.stringify(JSON.parse(old)), CODEX_FACTS, (d) => { const { baseCredential: _spent, ...rest } = d; return rest; });
  expect([out.withheld, out.candidateKept, out.liveKept]).toEqual(["pending", true, true]);
});

test("round 1 (GPT M1): a rotation kept beside a broken file is decided again at a start once that file is a sign-in again", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(r.root, "k"), path = join(dir, "auth.json");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const old = storeAt(now, -24, -8), candidate = storeAt(now, -1, 100);
  writeFileSync(path, old, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
  writeFileSync(path, "{");
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, candidate, lease)).toBe("conflict");
  lease.end();
  // Repaired while stopped with a copy of the same sign-in whose token is fresher.
  const repaired = storeAt(now, -1, 200);
  writeFileSync(path, repaired);
  const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
  await next.commits.recover(next.def);
  await reconcileLives(next);
  expect([next.lives.of(CODEX_FACTS.id, "k")!.withheld, existsSync(join(dir, ".household-candidate")), readFileSync(path, "utf8") === repaired]).toEqual([undefined, false, true]);
});

for (const mode of ["redundant", "identical", "fresher", "spent"] as const) {
  test(`round 1 (live, ${mode}): a copy saved from outside during the exchange ${mode === "redundant" ? "with the rotation's refresh token and a fresher access token keeps the copy, the rotation set aside" : mode === "identical" ? "that is the rotation itself is redundant, never withheld (GPT M1)" : mode === "fresher" ? "with the rotation's refresh token and an older access token: the rotation rebased onto it, pending (Opus M1)" : "that kept the spent refresh token: the rotated candidate is its successor, pending (Opus M1)"}`, async () => {
    const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
    const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
    const dir = join(r.root, "k"), path = join(dir, "auth.json"), candidate = join(dir, ".household-candidate", "auth.json");
    mkdirSync(dir, { recursive: true });
    const old = storeText({ expiresAt: Date.now() - 1e5, account: ACCOUNT });
    const rotation = storeText({ expiresAt: Date.now() + (mode === "redundant" ? 7e8 : 9e8), account: ACCOUNT, ...(mode === "spent" ? { refresh: "rotated-fake" } : { refresh: "refresh-new" }) });
    const outside = mode === "identical" ? rotation : mode === "spent" ? storeText({ expiresAt: Date.now() + 8e8, account: ACCOUNT }) : storeText({ expiresAt: Date.now() + 8e8, account: ACCOUNT, refresh: "refresh-new" });
    writeFileSync(path, old, { mode: 0o600 });
    await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
    await reconcileLives(r);
    const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
    writeFileSync(path, outside);
    const said = await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, rotation, lease);
    lease.end();
    expect(readFileSync(path, "utf8")).toBe(outside);
    if (mode === "redundant" || mode === "identical") {
      expect([said, existsSync(candidate), r.lives.of(CODEX_FACTS.id, "k")!.withheld]).toEqual(["redundant", false, undefined]);
    } else {
      expect([said, readFileSync(candidate, "utf8") === rotation, r.lives.of(CODEX_FACTS.id, "k")!.withheld]).toEqual([undefined, true, "pending"]);
      // Its check can promote it over the copy it was rebased onto.
      const { sha256Hex } = await import("../../src/infra/plain-folder");
      const check = r.keys.verifyLease(CODEX_FACTS.id, "k", id, drainLeases()) as { end(): void } | undefined;
      expect(check).toBeDefined();
      await r.keys.promote(CODEX_FACTS.id, "k", id, sha256Hex(rotation), { account: ACCOUNT }, check);
      check!.end();
      expect(readFileSync(path, "utf8")).toBe(rotation);
    }
  });
}

test("round 1 H2 (GPT): a Claude exchange, whose stdin is no file, is bound to the credentials file as it was at the spawn: a newer sign-in saved meanwhile is contested, never overwritten", async () => {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { FACTS: CLAUDE_FACTS, credentials, pairFiles, ORG } = await import("../plugins/claude-signin-kit");
  const { sha256Hex } = await import("../../src/infra/plain-folder");
  const r = rig(undefined, CLAUDE_FACTS, "claude-signin");
  const dir = join(r.root, "k");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const before = pairFiles(credentials(now - H), { orgId: ORG });
  for (const [name, text] of Object.entries(before)) writeFileSync(join(dir, name), text, { mode: 0o600 });
  await r.config.addKey("k", { provider: CLAUDE_FACTS.provider, value: `${CLAUDE_FACTS.marker.prefix}${ORG}` });
  await reconcileLives(r);
  const id = r.lives.of(CLAUDE_FACTS.id, "k")!.id;
  // Its stdin is the refresh token and scopes, as the keeper sends them.
  const lease = dispatched(r, "k", id, `${JSON.parse(before["credentials.json"]!).claudeAiOauth.refreshToken}\nuser:inference\n`);
  const newer = pairFiles(credentials(now + 9 * H), { orgId: ORG });
  writeFileSync(join(dir, "credentials.json"), newer["credentials.json"]!);
  const rotated = pairFiles(credentials(now + 7 * H), { orgId: ORG })["credentials.json"]!;
  expect(await r.keys.writeCandidate(CLAUDE_FACTS.id, "k", id, rotated, lease)).toBe("contested");
  await expect(r.keys.promote(CLAUDE_FACTS.id, "k", id, sha256Hex(rotated), { account: ORG }, lease)).rejects.toThrow("not checked yet");
  lease.end();
  expect(readFileSync(join(dir, "credentials.json"), "utf8")).toBe(newer["credentials.json"]);
});

test("round 1 (Opus m5): no reminder times for a key held back for anything but a renewal's check: a foreign candidate's key gets none, a pending one's keeps its sign-in's", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { PluginSignins } = await import("../../src/app/plugin-signins");
  const { sha256Hex } = await import("../../src/infra/plain-folder");
  const timesOf = async (dir: string) => {
    const r = rig(dir, CODEX_FACTS, "codex-chatgpt");
    const signins = new PluginSignins({ stores: [r.def], config: r.commitConfig, keyNow: () => undefined, deletion: () => "missing", flow: () => ({ off: "none" }), secrets: () => [], secret: () => {}, saved: async () => {}, changed: () => {}, log: { info: () => {}, warn: () => {} } });
    await signins.recover();
    const household = await r.config.load();
    await signins.reconcile(signins.livesRead(), household);
    const key = household.keys.find((each) => each.name === "k")!;
    return { withheld: signins.withheld(key), times: signins.times(key) };
  };
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  mkdirSync(join(r.root, "k"), { recursive: true });
  const old = storeText({ expiresAt: Date.now() - DAY, account: ACCOUNT });
  writeFileSync(join(r.root, "k", "auth.json"), old, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
  const rotated = storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT, refresh: "rotated-fake" });
  await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, rotated, lease);
  lease.end();
  const pending = await timesOf(r.dir);
  expect(pending.withheld).toBe("pending");
  expect(pending.times).toBeDefined();
  const check = r.keys.verifyLease(CODEX_FACTS.id, "k", id, drainLeases()) as { end(): void };
  await r.keys.reject(CODEX_FACTS.id, "k", id, sha256Hex(rotated), check);
  check.end();
  const foreign = await timesOf(r.dir);
  expect([foreign.withheld, foreign.times]).toEqual(["foreign", undefined]);
});

// ---- round 2 (GPT r2) ------------------------------------------------------------------------------------------------

/** A Claude key `k` with pair `files`, its life minted: the rig and the life's id. */
async function claudeKey(files: Record<string, string>) {
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const { FACTS: CLAUDE_FACTS, ORG } = await import("../plugins/claude-signin-kit");
  const r = rig(undefined, CLAUDE_FACTS, "claude-signin");
  const dir = join(r.root, "k");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o600 });
  await r.config.addKey("k", { provider: CLAUDE_FACTS.provider, value: `${CLAUDE_FACTS.marker.prefix}${ORG}` });
  await reconcileLives(r);
  return { r, id: r.lives.of(CLAUDE_FACTS.id, "k")!.id, dir, facts: CLAUDE_FACTS, org: ORG };
}

test("r2 H3 (GPT): a Claude exchange is dispatched only while the credentials file is still the read its stdin was built from; one never read under its lease dispatches nothing", async () => {
  const { writeFileSync } = await import("node:fs");
  const { credentials, pairFiles } = await import("../plugins/claude-signin-kit");
  const now = Date.now();
  const { r, id, dir, facts } = await claudeKey(pairFiles(credentials(now - H)));
  const lease = r.keys.lease(facts.id, "k", id, drainLeases())! as { end(): void };
  const guardOf = () => r.keys.execGuard(lease, facts.exchange, true, () => true, "refresh\nscopes\n") as { precheck(): boolean; still(): boolean };
  // Never read under the lease: nothing dispatched.
  expect(guardOf().still()).toBe(false);
  // Read A, then a newer sign-in B saved before the spawn: nothing dispatched (the renewal looks again).
  await r.keys.read(facts.id, "k", id, "credentials.json", lease);
  writeFileSync(join(dir, "credentials.json"), pairFiles(credentials(now + 9 * H))["credentials.json"]!);
  const guard = guardOf();
  expect(guard.precheck()).toBe(true);
  expect(guard.still()).toBe(false);
  expect(r.keys.holderOf(facts.id, "k")).toBe("provisional");
  // B read under the lease: dispatched, bound to B.
  await r.keys.read(facts.id, "k", id, "credentials.json", lease);
  expect(guardOf().still()).toBe(true);
  expect(r.keys.holderOf(facts.id, "k")).toBe("dispatched");
  lease.end();
});

for (const mode of ["rejected rewritten", "third copy"] as const) {
  test(`r2 H4 (GPT): after a Claude renewal was found another account's, ${mode === "rejected rewritten" ? "the rejected credentials rewritten as the live file keep their verdict: the key stays ended, nothing served" : "a third copy beside old metadata is served only after its organization is checked (contested, the verdict gone)"}`, async () => {
    const { writeFileSync, existsSync } = await import("node:fs");
    const { credentials, pairFiles } = await import("../plugins/claude-signin-kit");
    const { credentialsFile } = await import("../../src/plugins/claude-signin/facts");
    const { sha256Hex } = await import("../../src/infra/plain-folder");
    const now = Date.now();
    const a = pairFiles(credentials(now - H));
    const { r, id, dir, facts } = await claudeKey(a);
    const lease = dispatched(r, "k", id);
    const foreignCreds = credentials(now + 6 * H);
    const b = credentialsFile(foreignCreds);
    expect(await r.keys.writeCandidate(facts.id, "k", id, b, lease)).toBeUndefined();
    await r.keys.reject(facts.id, "k", id, sha256Hex(b), lease);
    lease.end();
    expect(r.lives.of(facts.id, "k")!.withheld).toBe("foreign");
    const live = mode === "rejected rewritten" ? JSON.stringify(JSON.parse(b)) : credentialsFile(credentials(now + 9 * H));
    writeFileSync(join(dir, "credentials.json"), live);
    const next = rig(r.dir, facts, "claude-signin");
    await next.commits.recover(next.def);
    await reconcileLives(next);
    const life = next.lives.of(facts.id, "k")!;
    if (mode === "rejected rewritten") {
      expect([life.withheld, existsSync(join(dir, ".household-candidate", "verdict.json"))]).toEqual(["foreign", true]);
    } else {
      expect([life.withheld, existsSync(join(dir, ".household-candidate", "verdict.json")), (await next.keys.candidate(facts.id, "k", life.id))?.outside === live]).toEqual(["pending", false, true]);
    }
    expect(readFileSync(join(dir, "credentials.json"), "utf8")).toBe(live);
  });
}

test("r2 M2 (GPT): a rotation kept as a conflict while the live file was moved away is decided again at a start once that very file is back: rebased, pending, never incomplete for good", async () => {
  const { mkdirSync, writeFileSync, renameSync } = await import("node:fs");
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(r.root, "k"), path = join(dir, "auth.json");
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const old = storeAt(now, -24, -8), rotated = storeAt(now, -1, 200, "rotated-fake");
  writeFileSync(path, old, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, old);
  renameSync(path, `${path}.away`);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, rotated, lease)).toBe("conflict");
  lease.end();
  renameSync(`${path}.away`, path);
  for (let start = 0; start < 2; start++) {
    const next = rig(r.dir, CODEX_FACTS, "codex-chatgpt");
    await next.commits.recover(next.def);
    await reconcileLives(next);
    expect(next.lives.of(CODEX_FACTS.id, "k")!.withheld).toBe("pending");
  }
  expect(readFileSync(join(dir, ".household-candidate", "auth.json"), "utf8")).toBe(rotated);
});

test("r2 M6 (GPT): over an unchanged file, a rotation with that file's own refresh token and an older access token brings nothing newer: nothing written, the usable file kept", async () => {
  const { mkdirSync, writeFileSync, existsSync } = await import("node:fs");
  const r = rig(undefined, CODEX_FACTS, "codex-chatgpt");
  const dir = join(r.root, "k"), path = join(dir, "auth.json");
  mkdirSync(dir, { recursive: true });
  const live = storeText({ expiresAt: Date.now() + H, account: ACCOUNT });
  writeFileSync(path, live, { mode: 0o600 });
  await r.config.addKey("k", { provider: CODEX_FACTS.provider, value: `${CODEX_FACTS.marker.prefix}${ACCOUNT}` });
  await reconcileLives(r);
  const id = r.lives.of(CODEX_FACTS.id, "k")!.id, lease = dispatched(r, "k", id, live);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, storeText({ expiresAt: Date.now() - H, account: ACCOUNT }), lease)).toBe("stale");
  lease.end();
  expect([readFileSync(path, "utf8") === live, existsSync(join(dir, ".household-candidate")), r.lives.of(CODEX_FACTS.id, "k")!.withheld]).toEqual([true, false, undefined]);
  // A fresher one with the same refresh token (a provider that doesn't rotate it) is an ordinary renewal.
  const again = dispatched(r, "k", id, live);
  expect(await r.keys.writeCandidate(CODEX_FACTS.id, "k", id, storeText({ expiresAt: Date.now() + 9 * DAY, account: ACCOUNT }), again)).toBeUndefined();
  again.end();
});
