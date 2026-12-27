import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { keyUse } from "../../src/core/agent";
import type { PlacedPet } from "../../src/app/agents";
import { keeperSource } from "../../src/app/credential-sources";
import { keySecret } from "../../src/app/gateway";
import { QueueJobs } from "../../src/app/queue-jobs";
import { SourceValues, type KeySource } from "../../src/app/source-values";
import type { KeeperOptions } from "../../src/core/credential-source";
import type { SourceOut } from "../../src/core/plugin";
import { claudeSignin, SigninState, SigninStore, startClaudeRefresh } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { credentialsFile } from "../../src/agent-adapters/claude-code-tmux/signin";
import { claudeCodeTmux } from "../plugins/claude-code-kit";
import { tempDir, waitFor } from "../helpers";

/*
 * The reload queue's jobs as code sees them (p6-design.md §4.4, M5), and the signal sources wait for before a renewal
 * boots a VM (`SourceOut.reloaded`): the reload that called `keep` committed **and** finished. `committed` is the
 * handover alone, and comes while the job still runs.
 */

const outcome = <T>(promise: Promise<T>) => Promise.race([promise, Bun.sleep(30).then(() => "pending" as const)]);

test("a job's record: what it starts (an await, a timer it armed) sees it running until it returns, then finished; nothing outside a job sees one", async () => {
  const jobs = new QueueJobs();
  expect([jobs.running(), jobs.current()]).toEqual([false, undefined]);
  const seen: boolean[] = [];
  let ended: Promise<void> | undefined;
  await jobs.run(async () => {
    ended = jobs.current()!.ended;
    setTimeout(() => seen.push(jobs.running()), 5); // while it runs
    setTimeout(() => seen.push(jobs.running()), 80); // after it returned: the same record, finished
    await Bun.sleep(30);
    seen.push(jobs.running());
  });
  expect(await outcome(ended!)).toBeUndefined();
  await Bun.sleep(100);
  expect(seen).toEqual([true, true, false]);
  // A job that throws is finished all the same; a job run from inside another has a record of its own.
  let inner: boolean | undefined;
  await jobs.run(async () => { throw new Error("failed"); }).catch(() => {});
  await jobs.run(async () => { await jobs.run(async () => { inner = jobs.running(); }); expect(jobs.running()).toBe(true); });
  expect(inner).toBe(true);
});

function recording(id: string): { source: KeySource; outs: SourceOut[] } {
  const outs: SourceOut[] = [];
  return { outs, source: { id, keep: (_generation, _refs, out) => { outs.push(out); }, stop: () => {} } };
}

const codexKey = { name: "codex", provider: "openai" as const, value: "codex-chatgpt:account" };

test("reloaded: true only once the reload committed and its job ended (never before the commit, nor while the job runs); false when it failed or was replaced", async () => {
  const jobs = new QueueJobs();
  const keyed = recording("codex-chatgpt");
  const { codexAppServer } = await import("../plugins/codex-kit");
  const use = keyUse(codexAppServer, codexKey.provider, codexKey.value);
  if ("problem" in use) throw new Error(use.problem);
  const pet: PlacedPet = { house: "work", pet: "sibling", agent: codexAppServer, key: "codex", keyUse: use, model: "gpt-6.1-terra" };
  const values = new SourceValues({ directory: tempDir(), sources: () => [], log: { info: () => {}, warn: () => {} }, mark: () => {}, keySources: [keyed.source], jobEnded: () => jobs.current()?.ended });
  const prepare = () => values.prepare([], undefined, undefined, { placed: [pet], keys: [codexKey] });
  // Committed inside its job, which goes on a while after the commit.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const job = jobs.run(async () => {
    const stage = prepare();
    await stage.signins;
    stage.commit({ pets: [], secrets: {} });
    await held;
  });
  await waitFor(() => keyed.outs.length === 1);
  const out = keyed.outs[0]!;
  expect(await outcome(out.committed)).toBe(true);
  expect(await outcome(out.reloaded)).toBe("pending");
  release();
  await job;
  expect(await outcome(out.reloaded)).toBe(true);
  // Failed: false at once, whatever the job does after.
  let failed!: SourceOut;
  await jobs.run(async () => {
    const stage = prepare();
    await stage.signins;
    failed = keyed.outs.at(-1)!;
    stage.cancel();
    expect(await outcome(failed.reloaded)).toBe(false);
  });
  // Replaced before it committed: false.
  await jobs.run(async () => {
    const first = prepare();
    await first.signins;
    const replaced = keyed.outs.at(-1)!;
    const second = prepare();
    await second.signins;
    expect(await outcome(replaced.reloaded)).toBe(false);
    second.commit({ pets: [], secrets: {} });
  });
  expect(await outcome(keyed.outs.at(-1)!.reloaded)).toBe(true);
  // Outside any job: as committed.
  const outside = prepare();
  await outside.signins;
  outside.commit({ pets: [], secrets: {} });
  expect(await outcome(keyed.outs.at(-1)!.reloaded)).toBe(true);
  values.stop();
});

test("a secret source's out is told reloaded too, after its job", async () => {
  const jobs = new QueueJobs();
  const outs: SourceOut[] = [];
  const values = new SourceValues({
    directory: tempDir(), log: { info: () => {}, warn: () => {} }, mark: () => {}, jobEnded: () => jobs.current()?.ended,
    sources: () => [{ plugin: "vault", pluginLabel: "Vault plugin", id: "vault", label: "Vault", hosts: ["api.vault-fixture.com"], active: true, generation: 1, run: (_what, fn) => fn(), contribution: { id: "vault", flows: {}, accounts: () => [], keep: (_generation, _refs, out) => { outs.push(out); } } }],
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const job = jobs.run(async () => { const stage = values.prepare([]); await stage.signins; stage.commit({ pets: [], secrets: {} }); await held; });
  await waitFor(() => outs.length === 1);
  expect([await outcome(outs[0]!.committed), await outcome(outs[0]!.reloaded)]).toEqual([true, "pending"]);
  release();
  await job;
  expect(await outcome(outs[0]!.reloaded)).toBe(true);
  values.stop();
});

test("Claude's renewal due at the first look waits for reloaded: none while the reload's job runs past the commit (a VM asked then would be refused), one once it has finished", async () => {
  const jobs = new QueueJobs();
  const claudeKey = { name: "claude", provider: "anthropic" as const, value: "claude-signin:org-1" };
  const claudeUse = keyUse(claudeCodeTmux, claudeKey.provider, claudeKey.value);
  if ("problem" in claudeUse) throw new Error(claudeUse.problem);
  const claudePet: PlacedPet = { house: "work", pet: "sibling", agent: claudeCodeTmux, key: "claude", keyUse: claudeUse, model: "opus" };
  const account = { email: "me@example.com", orgId: "org-1" };
  const store = new SigninStore(join(tempDir(), "claude-auth"));
  const credentials = (access: string, expiresAt: number) => ({ accessToken: `sk-ant-oat01-${access}`, refreshToken: `sk-ant-ort01-${access}`, expiresAt, refreshTokenExpiresAt: Date.now() + 20 * 24 * 3_600_000, scopes: ["user:inference"] });
  await store.save("claude", credentials("old", Date.now() + 30 * 60_000), account);
  // Asked for a VM: refused while the job it belongs to runs, as `UtilityVms` refuses one.
  const asked: boolean[] = [];
  const launch = async () => {
    asked.push(jobs.running());
    if (jobs.running()) throw new Error("a sign-in VM can't start inside a reload");
    return {
      exec: async (command: string[]) => {
        const words = command.join(" ");
        if (words.startsWith("sh -c")) return { ok: true, output: "" };
        if (command[0] === "cat") return { ok: true, output: credentialsFile(credentials("new", Date.now() + 8 * 3_600_000)) };
        if (words.includes("claude auth status")) return { ok: true, output: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", ...account }) };
        return { ok: false, output: "" };
      },
      close: async () => {},
    };
  };
  const directory = tempDir();
  const values = new SourceValues({
    directory, sources: () => [], mark: () => {}, log: { info: () => {}, warn: () => {}, error: () => {} }, jobEnded: () => jobs.current()?.ended,
    keySources: [keeperSource(claudeSignin.id, (options: KeeperOptions) => startClaudeRefresh(options, { store, state: new SigninState(), launch }), "harness claude-code-tmux")],
  });
  // The reload commits, then runs on (placing bots, starting VMs) well past the keeper's soonest timer (a second).
  let committedAt = 0;
  await jobs.run(async () => {
    const stage = values.prepare([], undefined, undefined, { placed: [claudePet], keys: [claudeKey] });
    await stage.signins;
    stage.commit({ pets: [], secrets: {} });
    committedAt = Date.now();
    await Bun.sleep(1800);
    expect(asked).toEqual([]);
  });
  expect(Date.now() - committedAt).toBeGreaterThanOrEqual(1700);
  await waitFor(() => asked.length === 1 && readFileSync(join(directory, keySecret("claude")), "utf8") === "sk-ant-oat01-new", 4000);
  expect(asked).toEqual([false]);
  values.stop();
}, 15_000);
