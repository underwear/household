import { expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bundledPlugins } from "../../src/app/plugins";
import type { KeyRef } from "../../src/plugin-api";
import { waitFor } from "../helpers";
import { CODE, FIXTURE_FACTS, folderOf, pair } from "./signin-kit";
import { apiSignin, botOn, fixtureEcho, fixtureLegacy, gatewayToken, householdFixture, renew, signerPlugin, signerState, signinDaemon, tokenOf } from "./signin-daemon-kit";

/*
 * The P6.8a review's reproductions through the daemon (GPT and Opus reviews of 289f5e81), each as a regression test:
 * the finding's id in each test's name.
 */

const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const storeRoot = (f: Awaited<ReturnType<typeof householdFixture>>) => join(dirname(f.paths.configFile), FIXTURE_FACTS.folder);

async function signedIn(f: Awaited<ReturnType<typeof householdFixture>>, state = signerState()) {
  const daemon = await signinDaemon(f, state);
  expect((await apiSignin(f, "sub")).status).toBe(201);
  await botOn(f, "sub");
  const token = tokenOf(folderOf(storeRoot(f), "sub")["credentials.json"]!);
  await waitFor(() => gatewayToken(f, "sub") === token, 5000);
  return { daemon, state, token };
}

test("H1, M1: a flow's throw (its text, a refusal code, at start or finish) reaches neither the log nor the owner: core's fixed words only", async () => {
  const f = await householdFixture();
  const state = signerState();
  const daemon = await signinDaemon(f, state);
  try {
    const leak = "status said owner@leak.example of Leaky Org, code part abcdefgh, tok-fresh-0123456789abcdefghij";
    state.finishThrows = () => new Error(leak);
    const thrown = await apiSignin(f, "sub");
    expect(thrown.status).toBe(400);
    expect(JSON.stringify(thrown.body)).toContain("the sign-in did not finish; nothing was saved");
    state.finishThrows = () => Object.assign(new Error(leak), { signinRefused: "code-rejected" });
    expect(JSON.stringify((await apiSignin(f, "sub")).body)).toContain("the code was not accepted");
    state.finishThrows = undefined;
    state.startThrows = () => new Error(leak);
    const started = await f.api("POST", "/api/sources/fixture-signin/signin", { key: "sub" });
    expect(JSON.stringify(started!.body)).toContain("the sign-in did not finish");
    const everything = `${f.lines.join("\n")}\n${JSON.stringify([thrown.body, started!.body])}`;
    for (const text of ["owner@leak.example", "Leaky Org", "abcdefgh", "tok-fresh"]) expect(everything).not.toContain(text);
  } finally { await daemon.stop(); }
}, 60_000);

test("H2: a dispatched rotation's read-back, candidate and promotion go on through a disable (the narrow right, until the cap)", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    const ctx = state.ctx!;
    const store = ctx.signins!.store(state.refs.get("sub")!.ref);
    const vm = await ctx.agents!.utility("fixture-signin", "renew");
    const lease = store.lease("renewal")!;
    const read = await store.read("credentials.json");
    const exchanged = await vm.exec(["fixture", "exchange"], read!.text, 30_000, lease, { dispatch: true });
    expect(exchanged.ok).toBe(true);
    await f.api("POST", "/api/plugins/signer/disable", {});
    // A separate read-back on the same VM and lease runs (never `unrun`).
    const back = await vm.exec(["fixture", "status"], undefined, 30_000, lease);
    expect(back.unrun).toBeUndefined();
    expect(state.ran.filter((each) => each === "fixture status")).toHaveLength(1);
    await store.writeCandidate(exchanged.output, lease);
    const candidate = await (async () => { try { return await store.candidate(); } catch { return undefined; } })();
    // (A disabled run reads nothing more: H3; the holder promotes the digest it wrote.)
    expect(candidate).toBeUndefined();
    const { sha256Hex } = await import("../../src/infra/plain-folder");
    await store.promote(sha256Hex(exchanged.output), { account: "org-a" }, lease);
    lease.end();
    expect(folderOf(storeRoot(f), "sub")["credentials.json"]).toBe(exchanged.output);
  } finally { await daemon.stop(); }
}, 60_000);

test("H3: a store handle kept past a disable reads nothing and gets no lease", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  try {
    const store = state.ctx!.signins!.store(state.refs.get("sub")!.ref);
    await f.api("POST", "/api/plugins/signer/disable", {});
    expect(store.current()).toBe(false);
    await expect(store.read("credentials.json")).rejects.toThrow();
    expect(store.readNow("credentials.json")).toBeUndefined();
    expect(store.lease("late")).toBeUndefined();
  } finally { await daemon.stop(); }
}, 60_000);

test("H4: a provisional exchange lease taken before the stop's signal dispatches nothing after it", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon } = await signedIn(f, state);
  const ctx = state.ctx!;
  const store = ctx.signins!.store(state.refs.get("sub")!.ref);
  const vm = await ctx.agents!.utility("fixture-signin", "renew");
  const lease = store.lease("renewal")!;
  const stopping = daemon.stop();
  const ran = await vm.exec(["fixture", "exchange"], "x", 30_000, lease, { dispatch: true }).catch((error: Error) => ({ ok: false, output: error.message }));
  await stopping;
  expect(ran.ok).toBe(false);
  expect(state.ran.filter((each) => each === "fixture exchange")).toHaveLength(0);
}, 60_000);

test("H8: a stored sign-in can't be pasted over or typed back; removed through the deletion path its data goes for good; a name whose store holds data can't be added", async () => {
  const f = await householdFixture();
  const daemon = await signinDaemon(f, signerState());
  try {
    expect((await apiSignin(f, "sub")).status).toBe(201);
    const pasted = await f.api("PATCH", "/api/keys/sub", { value: "sk-ant-api03-pasted-0123456789abcdef" });
    expect(JSON.stringify(pasted!.body)).toContain("is a sign-in, so remove it first");
    const typed = await f.api("POST", "/api/keys", { name: "other", provider: "anthropic", value: MARKER("org-a") });
    expect(JSON.stringify(typed!.body)).toContain("it keeps itself, not a key");
    expect((await f.api("DELETE", "/api/keys/sub"))!.status).toBe(200);
    await waitFor(() => !existsSync(join(storeRoot(f), "sub")), 5000);
    expect((await f.api("POST", "/api/keys", { name: "sub", provider: "anthropic", value: "sk-ant-api03-pasted-0123456789abcdef" }))!.status).toBe(201);
    mkdirSync(join(storeRoot(f), "ghost"), { recursive: true });
    writeFileSync(join(storeRoot(f), "ghost", "credentials.json"), pair("org-a")["credentials.json"]);
    const ghost = await f.api("POST", "/api/keys", { name: "ghost", provider: "anthropic", value: "sk-ant-api03-pasted-0123456789abcdef" });
    expect(JSON.stringify(ghost!.body)).toContain("still has sign-in data from before");
  } finally { await daemon.stop(); }
}, 60_000);

test("m10, stale withdrawal: a value not of the canonical file, or a withdrawal read under an earlier revision of the live generation, changes nothing", async () => {
  const f = await householdFixture();
  const state = signerState();
  const { daemon, token } = await signedIn(f, state);
  try {
    const { ref, out } = state.refs.get("sub")!;
    const store = state.ctx!.signins!.store(ref);
    const read = (await store.read("credentials.json"))!;
    out.publish({ ...ref, rev: read.rev } as KeyRef, "tok-not-its-own-0123456789abcdefgh");
    await Bun.sleep(100);
    expect(gatewayToken(f, "sub")).toBe(token);
    expect(await renew(state, "sub")).toBe("promoted");
    await f.reload();
    const rotated = tokenOf(folderOf(storeRoot(f), "sub")["credentials.json"]!);
    await waitFor(() => gatewayToken(f, "sub") === rotated, 5000);
    const { ref: now, out: live } = state.refs.get("sub")!;
    live.withdraw({ ...now, rev: read.rev } as KeyRef);
    await Bun.sleep(100);
    expect(gatewayToken(f, "sub")).toBe(rotated);
  } finally { await daemon.stop(); }
}, 60_000);

test("M8: a manifest declaring the stored source with other hosts than shipped is refused", async () => {
  const f = await householdFixture();
  f.runtime.output = () => "READY";
  const daemon = await f.start({ plugins: { bundled: [...bundledPlugins(), signerPlugin(signerState(), ["api.other.example"]), fixtureEcho()], legacy: fixtureLegacy } });
  try {
    const listed = ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string; reason?: string }[] }).plugins.find((each) => each.id === "signer")!;
    expect(listed.state).toBe("failed");
    expect(listed.reason).toContain("declared otherwise than Household ships it");
  } finally { await daemon.stop(); }
}, 60_000);

test("M6: a cancel with the client's id for another key leaves the sign-in alone; while saving it is too late", async () => {
  const f = await householdFixture();
  const daemon = await signinDaemon(f, signerState());
  try {
    const attempt = crypto.randomUUID();
    expect((await f.api("POST", "/api/sources/fixture-signin/signin", { key: "sub", attempt }))!.status).toBe(201);
    await f.api("DELETE", `/api/sources/fixture-signin/signin/other?id=${attempt}`);
    expect(((await f.api("GET", "/api/sources/fixture-signin/signin/sub"))!.body as { status: string }).status).toBe("waiting");
    expect((await f.api("POST", `/api/sources/fixture-signin/signin/${attempt}/code`, { code: CODE }))!.status).toBe(201);
  } finally { await daemon.stop(); }
}, 60_000);

test("m2: a stored source's sign-in VM runs commands for its sign-in flow only (never another continuation's)", async () => {
  const f = await householdFixture();
  const state = signerState();
  const daemon = await signinDaemon(f, state);
  try {
    const vm = await state.ctx!.agents!.utility("fixture-signin", "signin");
    await expect(vm.exec(["fixture", "exchange"], "x")).rejects.toThrow("runs commands for its sign-in only");
    await vm.close();
    // Its flow still runs its own commands there.
    expect((await apiSignin(f, "sub")).status).toBe(201);
  } finally { await daemon.stop(); }
}, 60_000);
