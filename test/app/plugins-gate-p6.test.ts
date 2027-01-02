import type { Database } from "bun:sqlite";
import { placementLines } from "../../src/cli/status";
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { INSIDE_RELOAD_WORDS } from "../../src/app/utility-vms";
import { tokenWithdrawnOff } from "../../src/app/source-values";
import { credentialsFile } from "../../src/plugins/claude-signin/facts";
import { USABLE_MARGIN_MS } from "../../src/plugins/codex-chatgpt/facts";
import { SigninState, SigninStore, startClaudeRefresh } from "../fixtures/v0261/credential-source";
import { signedOutLine } from "../../src/app/agents";
import { doctor } from "../../src/app/doctor";
import { MICROSANDBOX_VERSION } from "../../src/infra/microsandbox-runtime";
import { runCommand } from "../../src/infra/process";
import { accessOf, storeText } from "../plugins/codex-chatgpt-kit";
import { credentials, seedLegacyPair } from "../plugins/claude-signin-kit";
import { waitFor } from "../helpers";
import { configSnapshot, exported } from "./plugins-gate-fixture";
import { A, APPROVAL, API_KEY, API_VALUE, B, C, CHATGPT_KEY, CLAUDE_KEY, CLAUDE_MARKER, CODEX_ACCOUNT, S, SECRET, VM, W, p6Gate, p6Snapshot, spiedHarnesses, stopProviders, type P6Gate } from "./plugins-gate-p6-fixture";

/*
 * The step-6 gate (p6-design.md §9 and its A.7 rows, P6.10), each NEW row against the real daemon on the gate's seed
 * (plugins-gate-p6-fixture.ts): Claude Code, Codex, Claude sign-in and ChatGPT sign-in as Household ships them, over a
 * fake runtime (Claude Code's screen, Codex's bridge, the sign-ins' renewal VMs) and a fake provider behind the
 * gateway's interception. A row the step's slices already prove is named with the test that proves it (COVERED); a
 * row, or part of one, that a later decision changed says which (OBSOLETE). Paths are test/app/ unless said.
 *
 *   §9 row                          where
 *   Adoption                        NEW "Adoption: …" (a start adopting A, B, C, S as they run, the sign-ins' tokens
 *                                   from the same files, nothing renewed early). Launch byte-equality against main's
 *                                   adapters: claude-code-launch.test.ts "Claude Code bots launch byte for byte as
 *                                   before…" and codex-launch.test.ts "Codex bots launch byte for byte as before…"
 *   Zero plugins                    NEW "Zero plugins: …" (the four off; doctor; an archive holding codex-auth's store,
 *                                   claude-signin excluded). A's pending change is cancelled as any of a bot not running
 *                                   at a start is (step 1's rule, approvals.ts `notPlaced`). PARTLY COVERED, the CLI
 *                                   with both harnesses off: harness-facts.test.ts "offline with Codex off: …" checks
 *                                   what the CLI judges with (the config check, typed placeholders refused); no `house`
 *                                   command is run with both off
 *   Claude Code off                 NEW "Claude Code off, and opaque while off: …"; its notice (§4.9) was missing: fixed
 *                                   (`harnessOffNotice`; plugin-harness-daemon.test.ts "a bot on a plugin's harness…")
 *   Claude sign-in off              NEW "Claude sign-in off: …" (403 in the off words through the real gateway, C
 *                                   untouched, served again on). OBSOLETE: "file deleted": emptied at step 1
 *                                   (source-values.ts, a withdrawal empties the file); "reminders stop": they go on,
 *                                   saying to turn the plugin on (claude-signin-daemon.test.ts "revert #17 / Opus m4:
 *                                   …"). "A told once": NEW "Source off, told once (§4.9): Claude sign-in …"; it was
 *                                   missing: fixed (`sourceOffNotice`, `sourceOffWords`)
 *   ChatGPT sign-in off             NEW "ChatGPT sign-in off: …" (B and R held, nothing else relaunched); told once in
 *                                   the off words, never the lapse's "sign in again": NEW "Source off, told once (§4.9):
 *                                   ChatGPT sign-in …" (it got the lapse notice after the grace period: fixed); a real
 *                                   lapse keeps its words: NEW "A real lapse with its plugin on keeps the lapse words: …";
 *                                   one under way when it is turned off ends as the off: NEW "A lapse under way when its
 *                                   plugin is turned off ends as the off: …"; the off state itself: source-failure.test.ts
 *                                   "§4.9: a sign-in source is off …". Who is told, and when (P6.10 review): NEW "Told
 *                                   once per turn-off (§4.9): …", "A start that finds a sign-in plugin off tells nothing
 *                                   (§4.9): …" (status and doctor agree at once), "Only bots that depend on the source,
 *                                   or on the harness, are told (§4.9): …" (the harness notice's too), "Told once per
 *                                   bot, by its life (§4.9): …"
 *   Renewal under a lease           NEW "Renewal under a lease, disabling is off, downgrade: …" (rotated, the write
 *                                   held, the off waits and says so; the old refresh token dead; on again, the new token)
 *   Disable before the lease        COVERED utility-vms-daemon.test.ts "a sign-in VM still booting when its plugin is
 *                                   turned off (step 1): …"; plugin-signins-daemon.test.ts "turned off before its
 *                                   dispatch, a renewal's provisional lease ends at once and nothing is sent"
 *   Lease cap                       COVERED plugin-leases.test.ts "H1b: … the lease cap ends a renewal that never
 *                                   finishes …", "a disable's lease cap counts from step 1: …"; stop-ladder.test.ts
 *   Stop during a lease             COVERED plugin-leases-daemon.test.ts "H1c: …", "the stop's lease deadline counts
 *                                   from the signal, however long the steps before it took: …" (the late signal
 *                                   backdated instead of slow scouts), "as a process: a stop that ends past its hard
 *                                   bound …"; stop-ladder.test.ts "the hard stop counts from the signal, …";
 *                                   codex-renewal-daemon.test.ts "stop: an exchange under way still saves …"
 *   No lease after step 1           COVERED plugin-leases.test.ts "no lease after step 1: …"; utility-vms.test.ts "a
 *                                   leased command (p6-design.md §4.7): …"
 *   Re-enable within the window     COVERED plugin-leases-daemon.test.ts "stopAll after a disable: …" (enable answers
 *                                   it turns on once its previous run has finished); plugin-leases.test.ts "H1b: …";
 *                                   codex-chatgpt-daemon.test.ts "the plugin turned off and on again during a renewal:
 *                                   …" (one exchange, the rotated store served)
 *   Managed hold                    COVERED host-network-plane.test.ts "a sign-in's key through the real interceptor,
 *                                   from SourceValues: …" (held, 503 + retry-after 10, 403 ended, 403 off). The off
 *                                   words through the daemon: NEW rows above. PARTLY COVERED, a request without the
 *                                   placeholder left untouched: mitm-server.test.ts (test/infra) "an owner's secret a
 *                                   credential source keeps: …" shows it for a workspace secret a source keeps; no test
 *                                   sends a sign-in key's host a request without its placeholder
 *   Values never in plugin code     NEW "Values never in plugin code (D4): …"
 *   Env checks                      COVERED plugin-harness-daemon.test.ts (HTTPS_PROXY: degraded, nothing launched);
 *                                   plugin-harness.test.ts (the names; owner text never refused)
 *   Wire hosts                      COVERED plugin-harness.test.ts (key wire / source wire outside: failed at describe).
 *                                   OBSOLETE: "values only on the intersection, doctor warning": a source use outside
 *                                   its source's hosts is refused at describe (core/harness-contract.ts; test/plugins/
 *                                   claude-signin.test.ts "the harness restriction…")
 *   Reserved names                  COVERED test/core/plugin-manifest-harness.test.ts and plugin-harness.test.ts (a
 *                                   local harness refused, `claude-code-tmux` reserved, a harness the config names
 *                                   kept); plugin-names-p4.test.ts "refused at add and at load: a sign-in's id".
 *                                   OBSOLETE: `claude-signin:` as a claimed marker prefix: no manifest field declares
 *                                   one (markers come from shipped facts, decision 2026-12-28 "no generic ctx.files")
 *   Opaque while off                NEW in "Claude Code off, …"; Echo: plugin-harness.test.ts "off, its bots need the
 *                                   plugin and their model, mode and settings are opaque; …"
 *   Image pins                      COVERED test/infra/microsandbox-runtime.test.ts (a config digest unlike the lock
 *                                   refused; no tag, no build); agent-images.test.ts (compiled: digest only);
 *                                   test/core/plugin-manifest-harness.test.ts and utility-vms-daemon.test.ts "sign-in
 *                                   VMs are Household's own plugins' alone, …" (a local harness or `utility` refused);
 *                                   an override on the bundled image: plugin-harness.test.ts "a local plugin added in
 *                                   place of a bundled harness plugin (--override) runs on that one's image; …" with
 *                                   claude-code-plugin.test.ts "in a release its plugin has no folder, …" (a release
 *                                   takes the lock whatever folder a plugin names). A tampered layer is msb's own check,
 *                                   measured in P6.0a against a registry serving tampered blobs (contributing/
 *                                   architecture.md, images): no fake can stand in for it
 *   Image layout (N4)               COVERED test/scripts/check-repo-rules.test.ts (the plugin-image rows);
 *                                   test/scripts/release-build.test.ts "the release compiles house in production
 *                                   mode …" (models.ts in, no Dockerfile sentinel)
 *   Utility VM limits               COVERED utility-vms-daemon.test.ts "the built-in Claude sign-in boots through
 *                                   core's utility VMs: …"; utility-vms.test.ts "two per source at once, …", "its
 *                                   lifetime counts from its boot, …", "the VM PetPlane boots for it: …";
 *                                   builtin-renewal-cut.test.ts (a request elsewhere refused by the proxy)
 *   CLI parity                      COVERED test/cli/key-signin.test.ts "with a daemon running, no credential source
 *                                   runs in the CLI: …", "the old commands are aliases: …"; test/cli/codex-login.test.ts;
 *                                   test/cli/no-credential-sources.test.ts
 *   Downgrade                       COVERED claude-signin-old-reader.test.ts "every frozen state opened by v0.26.1: …",
 *                                   codex-chatgpt-old-reader.test.ts. NEW in "Renewal under a lease, …": v0.26.1's
 *                                   reader on the pair the plugin wrote; household.yaml as it was; no table, no token
 *                                   in the database
 *   Agnostic core                   COVERED by the vendor-names ratchet (scripts/check-repo-rules.ts, in `bun run
 *                                   lint`; test/scripts/check-repo-rules.test.ts): today's baseline is what is left,
 *                                   none of it a harness branch (P6.10 found nothing to lower)
 *   Polling renewal (H1a)           COVERED plugin-leases.test.ts "H1a: …"
 *   Config edit, lease wait (H1b)   COVERED plugin-leases-daemon.test.ts "stopAll after a disable: …" (a bot added and
 *                                   placed within one reload); plugin-leases.test.ts "H1b: …"; utility-vms.test.ts
 *                                   "closing one never waits on the reload queue: …"
 *   SIGTERM at rotation (H1c)       COVERED plugin-leases-daemon.test.ts "H1c: …"; utility-vms-daemon.test.ts "an
 *                                   active built-in renewal exchange still saves at a stop: …" (claude-signin);
 *                                   codex-renewal-daemon.test.ts "stop: …" (codex-chatgpt)
 *   Stray rejection (M3, N2)        COVERED plugin-harness-failure.test.ts (degraded works; five: failed, kept, queued,
 *                                   told once; enable: adopted, looked at first); delivery.test.ts "a bot kept while its
 *                                   harness is not working: …"; harness-watch.test.ts. OBSOLETE form: `translate` is
 *                                   synchronous (junk gives no events), so the stray error is injected; attributing a
 *                                   real one: plugin-breaker.test.ts, stray-errors.test.ts
 *   Fence at each exec index        COVERED test/plugins/harness-contract.test.ts (Claude Code, Codex, Echo: send,
 *                                   interrupt; choose for Claude Code added in P6.10, Codex's answer runs no command);
 *                                   delivery.test.ts "Claude: a freeze before its paste …", "Codex: a backup's freeze
 *                                   …"; harness-send-contract.test.ts (now on the shipped harnesses: it ran none)
 *   Due ChatGPT store (M5)          NEW "Due ChatGPT store at a start (M5): …"; test/plugins/codex-chatgpt-keeper.test.ts
 *                                   "the first look publishes the usable token …" (no boot before the commit).
 *                                   A deliberate deviation from §4.6 ("rides on the lapse grace period at a start"): an
 *                                   expired store holds B unplaced until the renewal brings a token
 *                                   (codex-renewal-daemon.test.ts "M3: …"), since Codex never runs without one
 *   utility inside a reload         COVERED utility-vms-daemon.test.ts "ctx.agents.utility: refused inside the start's
 *                                   reload; …"; utility-vms.test.ts "refused at once from inside a reload's job …"
 *   Offline `house key rm` (M8)     COVERED test/cli/key-signin.test.ts "with no daemon, a key's removal starts no source:
 *                                   …", "house key rm with no daemon deletes that key's sign-in folder, and only it"
 *   Removal during a lease (M8)     OBSOLETE: a removed key's renewal is cut at once, never waited for (decision
 *                                   2026-12-27, P6.3c round 4; p68-design.md §3.8): codex-renewal-daemon.test.ts "a key
 *                                   removed mid-exchange: …", key-deletions.test.ts "a removal during a renewal cuts it
 *                                   at once: …"; not recreated: signin-device-attempts.test.ts "round 3 H1 (removed): …"
 *   Four concurrent renewals        NEW "Four concurrent renewals (minor 3): …"; lifetime from boot: utility-vms.test.ts
 *   Breaker trips mid-renewal (N3)  COVERED plugin-leases.test.ts "N3: the breaker trips mid-renewal: …";
 *                                   source-failure-daemon.test.ts "N3 through the daemon: …"
 *   Failed source's hold (N3)       COVERED source-failure.test.ts "N3 hold: …" (both), "N3: past the hold, …", "N3:
 *                                   turning a failed source off …", "N3 within one run only: …"; test/infra/
 *                                   mitm-server.test.ts (403 naming the plugin, not working)
 *   `disabling` is off              NEW for keys in "Renewal under a lease, …" (the key off from step 1, 403 in the off
 *                                   words); COVERED plugin-leases.test.ts "disabling is off: …" (a source's descriptions
 *                                   gone from step 1). PARTLY COVERED, a messenger's channels "needs plugin" from step
 *                                   1's reload: that test's fixture declares no messenger, and plugins-gate-p4-
 *                                   messengers.test.ts "Telegram off, re-enabled: …" asserts the words only once the
 *                                   disable has finished; none while it drains
 *   Sign-in VM booting at step 1    COVERED utility-vms-daemon.test.ts "a sign-in VM still booting when its plugin is
 *                                   turned off (step 1): …"; plugin-utility.test.ts
 *   First look and `committed`      COVERED utility-vms.test.ts "refused at once from inside a reload's job …";
 *                                   source-values-keys.test.ts "each reload's outs are told how it ended (committed):
 *                                   …"; test/plugins/claude-signin-keeper.test.ts "the first-look rule: …". The keepers
 *                                   wait on `out.reloaded` (decision 2026-12-28, P6.4: "reloaded ?? committed")
 *   Removal waits outside queue     COVERED: the answer never waits (claude-signin-daemon.test.ts "Opus m8 / GPT M2 …",
 *                                   key-deletions.test.ts); a crash meanwhile: source-failure-daemon.test.ts "a removed
 *                                   key's deletion a crash left pending: …". OBSOLETE: the wait for a lease (as above)
 *   `stopAll` after a disable       COVERED plugin-leases-daemon.test.ts "stopAll after a disable: …"; plugin-leases.test.ts
 *                                   "the stop: no lease after its signal; a disable under way is joined …"
 *   Harness contract suite          COVERED test/plugins/harness-contract.test.ts (Claude Code, Codex, Echo)
 *   Release build                   test/scripts/release-build.test.ts "the release compiles house in production mode
 *                                   …" (the four plugins compiled in, no image folder, no sentinel), "a lock imported
 *                                   as JSON is in the compiled binary, …", the archive rows (no codex binary);
 *                                   test/scripts/image-lock.test.ts; CI's release.yml builds each target with them.
 *                                   PARTLY COVERED, the four loaded by a compiled daemon: the metafile shows them
 *                                   compiled in, and claude-code-plugin.test.ts / codex-plugin.test.ts start a
 *                                   release-like daemon (compiled, no plugin folders) with them on; no test runs the
 *                                   built `house` and sees the four come up
 *   Linux container                 test/infra/plain-folder.test.ts, in CI's ubuntu leg (ci.yml runs `bun test` on
 *                                   ubuntu-latest and macos-latest). OBSOLETE wording: `ctx.files` became core's
 *                                   plain-folder rules (decision 2026-12-28, "no generic ctx.files")
 *
 *   A.7 rows (P6.5c1, P6.5c2; rerun on Claude Code in P6.6, on Codex in P6.7), all COVERED:
 *   Built-ins through describe      test/core/harness-declarations.test.ts (both, and the recorded table)
 *   Literals, key-env names, setup  test/core/harness-key-env.test.ts; plugin-harness.test.ts (a literal like any
 *   prefix, key-problem words       installed harness's key, a source use's literal per key), plugin-harness-daemon.test.ts;
 *                                   codex-plugin.test.ts and claude-code-plugin.test.ts (their words, Claude's help)
 *   Env merge                       plugin-harness.test.ts "a fixed literal of a key kind goes into its bots' env …"
 *                                   (refused at describe through envNames, A.2.1)
 *   Offline equals daemon (+ off)   harness-facts.test.ts "offline equals daemon: …", "… on Claude Code: …", Codex's,
 *                                   "offline with the plugin off: …", "offline with Codex off: …"
 *   Env names (A.2.4)               plugin-harness.test.ts "what its driver sets is its manifest's envNames: …";
 *                                   plugin-harness-daemon.test.ts; harness-facts.test.ts (a secret on an off harness's
 *                                   variable refused, one there warned)
 *   Skill links stable              harness-facts.test.ts "skill links stable: …", "Claude Code off, on, failed: a Codex
 *                                   bot's launch is unchanged", Codex's
 *   `files` bounds and overrides    test/core/plugin-manifest-harness.test.ts; plugin-harness.test.ts (--override);
 *                                   harness-facts.test.ts (launches unchanged)
 *   Sources without harnesses,      harness-facts-daemon.test.ts "sources without harnesses: …", "a renewal armed while
 *   sign-in VM without the harness  Claude Code ran still renews once it has failed …"; claude-code-plugin.test.ts
 *                                   (the lock); backup.test.ts (claude-signin excluded)
 *   Source uses bound to harness    plugin-harness.test.ts (another harness's source refused); claude-code-plugin.test.ts
 *   Keys page with the harness off  harness-facts.test.ts "the Keys page with a sign-in's harness off: …"
 *   Utility env order (A.3)         harness-facts.test.ts "a sign-in VM's env: …"; utility-vms.test.ts "an env a source
 *                                   may not give is refused …". OBSOLETE part: a source env naming HOME or HOUSEHOLD_*
 *                                   is refused (core/credential-source.ts), core's values still put after it
 *   `plugin-image` and ARG          test/scripts/check-repo-rules.test.ts (the ARG and images.yml rows)
 *
 * Snapshots (§9): `p6Snapshot` covers config, the source folders' bytes, the VMs with their labels, homes, agent
 * records, messages, last places, the Google binding, approvals and cron jobs; the event log is grepped by the rows that
 * hand tokens around (no token in it, nor in the database).
 */

afterEach(stopProviders);

const HOUR = 3_600_000;
const PLUGINS = ["claude-code", "codex", "claude-signin", "codex-chatgpt"] as const;
/** The runtime's calls on `pet`'s VM since `from` (an index into `calls`). */
const callsOn = (g: P6Gate, pet: string, from = 0) => g.runtime.calls.slice(from).filter((call) => call.endsWith(` ${VM(pet)}`) || call.endsWith(VM(pet)));
/** `house doctor`'s findings now, its runtime answering as the pinned one (as the zero-plugins row runs it). */
async function doctorOf(g: P6Gate) {
  const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
  const msb = async (args: string[]) => ({ ok: true, stdout: args[0] === "--version" ? `msb ${MICROSANDBOX_VERSION}` : "", stderr: "" });
  return await doctor({ paths: g.paths, config: g.config, agents: g.agents, run: healthy, msb });
}
/** Household's notices to `pet` that its key's sign-in plugin is off, and that its harness's plugin was turned off. */
const sourceOffTold = (g: P6Gate, pet: string) => g.notices(pet).filter((text) => text.includes("signs in through"));
const harnessOffTold = (g: P6Gate, pet: string) => g.notices(pet).filter((text) => text.includes("was turned off in Household"));
/** Polls `check` (every 50 ms) until it holds, for `ms` at most. */
async function until(check: () => Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await Bun.sleep(50);
  }
}
/** The utility VMs booted (sign-ins and renewals). */
const utilitySpecs = (g: P6Gate) => g.runtime.specs.filter((spec) => spec.name.startsWith("household-utility-"));

test("Adoption: a start over the seed adopts A, B, C and S as they run (nothing stopped or relaunched, the same specs, labels and env), publishes each sign-in's token from the same files, and renews nothing before it is due", async () => {
  const g = await p6Gate();
  const before = p6Snapshot(g);
  const specs = Object.fromEntries([A, B, C, S].map((pet) => [pet, g.runtime.specs.filter((spec) => spec.name === VM(pet))]));
  const env = Object.fromEntries([A, B, C, S].map((pet) => [pet, g.runtime.containers.get(VM(pet))!.env]));
  const booted = utilitySpecs(g).length;
  g.runtime.calls = [];
  const daemon = await g.start();
  try {
    for (const pet of [A, B, C, S]) {
      expect({ pet, state: g.runtime.containers.get(VM(pet))?.state }).toEqual({ pet, state: "running" });
      expect({ pet, calls: callsOn(g, pet) }).toEqual({ pet, calls: [] });
      expect({ pet, specs: g.runtime.specs.filter((spec) => spec.name === VM(pet)) }).toEqual({ pet, specs: specs[pet]! });
      expect({ pet, env: g.runtime.containers.get(VM(pet))!.env }).toEqual({ pet, env: env[pet] });
    }
    // Each sign-in's token as its files hold it (v0.26's pair, Codex's store), served as it was.
    expect(g.gatewayToken(CLAUDE_KEY)).toBe(g.claudePair.accessToken);
    expect(g.gatewayToken(CHATGPT_KEY)).toBe(accessOf(g.codexStore));
    // Neither is due: no renewal VM, no exchange.
    await Bun.sleep(1500);
    expect(utilitySpecs(g).length).toBe(booted);
    expect([g.claude.exchanged, g.codex.exchanges]).toEqual([[], 0]);
    // What the seed had is as it was.
    const now = p6Snapshot(g);
    expect(now).toEqual(before);
    for (const plugin of PLUGINS) expect({ plugin, state: await g.pluginState(plugin) }).toEqual({ plugin, state: "active" });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("Zero plugins: with the step's four plugins off in household.yaml, Household runs; A, B, C and S are unavailable, needing their plugin, their VMs stopped and kept; homes, records, places, queues and bindings intact (A's pending change cancelled, as any of a bot not running at a start is); the admin and doctor work; an archive holds the ChatGPT store and leaves the Claude sign-in out", async () => {
  const g = await p6Gate();
  const before = p6Snapshot(g);
  for (const plugin of PLUGINS) await g.config.setPlugin(plugin, { enabled: false });
  const daemon = await g.start({}, []);
  try {
    expect((await g.status()).state).toBe("running");
    for (const plugin of PLUGINS) expect({ plugin, state: await g.pluginState(plugin) }).toEqual({ plugin, state: "disabled" });
    expect(await g.problem(A)).toBe("harness claude-code-tmux is plugin Claude Code's, which is off: turn it on (Settings → Plugins, or `house plugin enable claude-code`)");
    expect(await g.problem(C)).toBe(await g.problem(A));
    expect(await g.problem(B)).toBe("harness codex-app-server is plugin Codex's, which is off: turn it on (Settings → Plugins, or `house plugin enable codex`)");
    expect(await g.problem(S)).toEqual(expect.stringContaining("plugin Claude Code"));
    for (const pet of [A, B, C, S]) {
      expect({ pet, state: g.runtime.containers.get(VM(pet))?.state }).toEqual({ pet, state: "stopped" });
      expect({ pet, placed: g.placed(pet) }).toEqual({ pet, placed: false });
    }
    // Nothing of theirs lost: their VMs (stopped, kept), homes, records, messages, places, binding, crons. A's pending
    // change is cancelled as any of a bot not running at a start is (step 1's rule, approvals.ts `notPlaced`).
    expect(p6Snapshot(g)).toEqual({ ...before, approvals: [{ id: APPROVAL, state: "cancelled" }] });
    expect(g.queued(A)).toEqual(["queued for A"]);
    expect(g.queued(B)).toEqual(["queued for B"]);
    expect(g.queued(C)).toEqual(["queued for C"]);
    // The admin's page and doctor.
    expect((await g.api("GET", `/api/houses/${W}`))!.status).toBe(200);
    const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
    const msb = async (args: string[]) => ({ ok: true, stdout: args[0] === "--version" ? `msb ${MICROSANDBOX_VERSION}` : "", stderr: "" });
    const findings = await doctor({ paths: g.paths, config: g.config, agents: g.agents, run: healthy, msb });
    // doctor runs, and says why each bot doesn't (and nothing else is wrong).
    // In status's words (QA280 m3), nothing of models for a harness that is off.
    const off = (pet: string, plugin: string, harness: string, id: string) => `bot ${W}/${pet}: unavailable: needs its plugin: harness ${harness} is plugin ${plugin}'s, which is off: turn it on (Settings → Plugins, or \`house plugin enable ${id}\`) (stopped; its messages, memory and grants are kept until this is fixed)`;
    const failing = findings.filter(({ ok }) => !ok).map(({ text }) => text);
    expect(failing).toEqual([
      off(A, "Claude Code", "claude-code-tmux", "claude-code"),
      off(B, "Codex", "codex-app-server", "codex"),
      off(C, "Claude Code", "claude-code-tmux", "claude-code"),
      off(S, "Claude Code", "claude-code-tmux", "claude-code"),
    ]);
    const said = placementLines(await g.status());
    for (const line of failing) expect(said).toContain(line);
  } finally {
    await daemon.stop();
  }
  // An archive made with Household stopped and every plugin off: the ChatGPT store from its declared path; Claude's
  // sign-ins left out, said in its manifest.
  const archive = await exported(g, "zero-plugins.tar.gz");
  const listed = (await runCommand(["tar", "-tzf", archive])).stdout.split("\n");
  expect(listed).toContain("./data/codex-chatgpt/chatgpt/auth.json");
  expect(listed.filter((path) => path.includes("claude"))).toEqual([]);
  const manifest = JSON.parse((await runCommand(["tar", "-xzOf", archive, "./manifest.json"])).stdout) as { excluded?: { id: string }[] };
  expect(manifest.excluded?.map((each) => each.id)).toEqual(["claude-signin"]);
}, 60_000);

test("Claude Code off, and opaque while off: A, C and S unavailable at once, needing it, their VMs stopped and kept, A's and C's chats told once; B and its scout run R go on untouched (B's token and VM as they were, its messages answered); messages to A wait; a restart with it off tells nothing new; A's model edits unjudged, another bot's edit saved; on again a wrong model is said, and once put right A, C and S are placed and A's waiting message is typed once", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  let again: Awaited<ReturnType<P6Gate["start"]>> | undefined;
  try {
    const run = await g.scoutRun();
    // What waited for A, B and C is answered first (a turn under way is cut by the off: p6-design.md §6.2).
    await g.finish(A, "queued for A");
    await g.finish(B, "queued for B");
    await g.finish(C, "queued for C");
    const token = g.gatewayToken(CHATGPT_KEY);
    const mark = g.runtime.calls.length;
    await g.turn("claude-code", false);
    await waitFor(() => [A, C, S].every((pet) => g.runtime.containers.get(VM(pet))?.state === "stopped"), 10_000);
    for (const pet of [A, C, S]) {
      expect({ pet, problem: await g.problem(pet) }).toEqual({ pet, problem: expect.stringContaining("is plugin Claude Code's, which is off") });
      expect({ pet, placed: g.placed(pet) }).toEqual({ pet, placed: false });
    }
    // B and R: their VMs never touched, B's token as it was, a message to B answered.
    expect(callsOn(g, B, mark)).toEqual([]);
    expect(callsOn(g, run, mark)).toEqual([]);
    expect(g.runtime.containers.get(VM(run))?.state).toBe("running");
    expect(g.gatewayToken(CHATGPT_KEY)).toBe(token);
    expect(await g.send(B, "still there, B?")).toMatchObject({ queued: expect.any(Number) });
    await g.finish(B, "still there, B?");
    // A message to A waits.
    expect(await g.send(A, "when you are back")).toMatchObject({ waiting: true });
    // A's and C's chats told once (never a sideworker's: told with its bot); B's nothing.
    const told = (title: string) => `${title} is unavailable: its harness, <b>Claude Code</b>, was turned off in Household. Messages to it wait.`;
    await waitFor(() => g.notices(A).includes(told("🤖 Sibling")) && g.notices(C).includes(told("🤖 Keeper")), 5000);
    await g.reload();
    const offNotices = () => [A, B, C, S].map((pet) => g.notices(pet).filter((text) => text.includes("was turned off in Household")));
    expect(offNotices()).toEqual([[told("🤖 Sibling")], [], [told("🤖 Keeper")], []]);
    await daemon.stop();
    // A restart with it off: the same.
    again = await g.start({}, [B]);
    expect(await g.problem(A)).toEqual(expect.stringContaining("is plugin Claude Code's, which is off"));
    expect(g.queued(A)).toContain("when you are back");
    // Nothing new told at a start that finds it off.
    await g.reload();
    expect(offNotices()).toEqual([[told("🤖 Sibling")], [], [told("🤖 Keeper")], []]);
    // Opaque while off: A's model can be edited and is not judged; an edit to another bot saves.
    const edit = async (pet: string, fields: Record<string, unknown>) => (await g.api("PATCH", `/api/houses/${W}/pets/${pet}`, fields))!;
    expect((await edit(A, { model: "no-such-model" })).status).toBe(200);
    expect((await edit(B, { title: "Coder the second" })).status).toBe(200);
    // On again: a wrong model is reported as usual; put right, A, C and S placed; the waiting message typed once.
    await g.turn("claude-code", true);
    await until(async () => (await g.problem(A)) === "unknown model 'no-such-model' for harness claude-code-tmux (its models: opus, sonnet, haiku, fable)", 10_000);
    expect((await edit(A, { model: "opus" })).status).toBe(200);
    await waitFor(() => [A, C, S].every((pet) => g.placed(pet)), 15_000);
    await g.finish(A, "when you are back");
    await Bun.sleep(1500);
    expect(g.given(A, "when you are back")).toHaveLength(1);
  } finally {
    await (again ?? daemon).stop();
  }
}, 90_000);

test("ChatGPT sign-in off: B unavailable at once (Codex never runs without its token), needing its key, its VM stopped and its scout run R held with it; its token withdrawn, its store kept; A, C and S untouched; on again, B and R run again and no other bot is relaunched", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  try {
    const run = await g.scoutRun();
    const store = g.sourceFiles();
    const mark = g.runtime.calls.length;
    await g.turn("codex-chatgpt", false);
    // At once: the disable's own reload finds B without a token (its step 1 withdrew it), never the grace period's.
    await waitFor(() => !g.placed(B) && g.runtime.containers.get(VM(B))?.state === "stopped" && g.runtime.containers.get(VM(run))?.state === "stopped", 5000);
    expect(await g.problem(B)).toBe(`key '${CHATGPT_KEY}': its sign-in comes from plugin ChatGPT sign-in, which is off: turn it on (Settings → Plugins, or \`house plugin enable codex-chatgpt\`)`);
    expect(await g.problem(run)).toBe(await g.problem(B));
    expect(g.gatewayToken(CHATGPT_KEY)).toBe("");
    expect(g.sourceFiles()).toEqual(store);
    for (const pet of [A, C, S]) expect({ pet, calls: callsOn(g, pet, mark), placed: g.placed(pet) }).toEqual({ pet, calls: [], placed: true });
    // On again: the store's token served, B and R running again.
    await g.turn("codex-chatgpt", true);
    await waitFor(() => g.placed(B) && g.runtime.containers.get(VM(run))?.state === "running", 15_000);
    expect(g.gatewayToken(CHATGPT_KEY)).toBe(accessOf(g.codexStore));
    expect(await g.problem(run)).toBeUndefined();
    for (const pet of [A, C, S]) expect({ pet, calls: callsOn(g, pet, mark) }).toEqual({ pet, calls: [] });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("A scout run held with its bot starts again without the values in its memory: on again, the scout and its thread are told which, by name only, once", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  try {
    const run = await g.scoutRun({ meter_code: "synthetic-7731" });
    const gone = "What was in /run/household/secrets is gone: meter_code.";
    await g.turn("codex-chatgpt", false);
    await waitFor(() => g.runtime.containers.get(VM(run))?.state === "stopped", 5000);
    // Nothing said while it is held: its values are lost only when its VM starts again.
    expect(g.given(run, gone)).toEqual([]);
    await g.turn("codex-chatgpt", true);
    await waitFor(() => g.runtime.containers.get(VM(run))?.state === "running" && g.given(run, gone).length > 0, 15_000);
    await waitFor(() => g.notices(run).some((text) => text.includes("The values it was given are gone from its VM: meter_code.")), 5000);
    await Bun.sleep(500);
    expect(g.given(run, gone)).toHaveLength(1);
    expect(g.notices(run).filter((text) => text.includes("gone from its VM"))).toHaveLength(1);
    // Names only: the value is in no notice, no message and not in the event log, which says it by name too.
    expect(JSON.stringify([g.notices(run), g.given(run, "secrets"), g.messages(run)])).not.toContain("synthetic-7731");
    expect(g.lines.some((line) => line.includes(`scout ${W}/${run}: its VM started again after a hold; the values it was given are gone: meter_code`))).toBe(true);
    expect(g.lines.join("\n")).not.toContain("synthetic-7731");
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("A held scout's restart is told even when the reload that started it fails after it (review M1): the next reload tells it, once", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  try {
    const run = await g.scoutRun({ meter_code: "synthetic-7731" });
    const gone = "What was in /run/household/secrets is gone: meter_code.";
    await g.turn("codex-chatgpt", false);
    await waitFor(() => g.runtime.containers.get(VM(run))?.state === "stopped", 5000);
    // The reload that starts it again fails once its VM runs (its inventory can't be read after the reconcile).
    const refresh = g.pets.refreshResources.bind(g.pets);
    let failed = false;
    g.pets.refreshResources = async () => {
      if (!failed && g.runtime.containers.get(VM(run))?.state === "running") { failed = true; throw new Error("inventory unreadable"); }
      return await refresh();
    };
    // The enable's own reload may be the one that fails: then its answer says so (an internal error), nothing else.
    const enabled = await g.turn("codex-chatgpt", true).then(() => "ok", (error: unknown) => String(error));
    expect(enabled === "ok" || enabled.includes("turning codex-chatgpt on answered 500")).toBe(true);
    await waitFor(() => failed, 15_000);
    // A later reload (the one after a failure, or the owner's) adopts it as it runs, and tells what its restart lost.
    await g.reload();
    await waitFor(() => g.given(run, gone).length > 0, 15_000);
    await waitFor(() => g.notices(run).some((text) => text.includes("The values it was given are gone from its VM: meter_code.")), 5000);
    await g.reload();
    await Bun.sleep(500);
    expect(g.given(run, gone)).toHaveLength(1);
    expect(g.notices(run).filter((text) => text.includes("gone from its VM"))).toHaveLength(1);
  } finally {
    await daemon.stop();
  }
}, 60_000);

for (const plugin of ["claude-signin", "codex-chatgpt"] as const) {
  const claude = plugin === "claude-signin";
  const label = claude ? "Claude sign-in" : "ChatGPT sign-in";
  const key = claude ? CLAUDE_KEY : CHATGPT_KEY, bot = claude ? A : B, title = claude ? "🤖 Sibling" : "🤖 Coder";
  test(`Source off, told once (§4.9): ${label} turned off tells ${claude ? "A (still placed, refused at the gateway)" : "B (unavailable)"} at once, in the off words, never "sign in again" nor a lapse after the grace period; no sideworker, scout run or other bot told; status and doctor say it in the same words; a restart while off is silent; on again clears it, with nothing more told`, async () => {
    const g = await p6Gate();
    let daemon = await g.start({ signinGraceMs: 300 });
    // Claude's bots run on (their messages delivered, their provider's answers refused): no promise that messages wait.
    const told = `${title} gets no answers: key <b>${key}</b> signs in through plugin <b>${label}</b>, which is off. ${claude ? "Turn it on to get answers again." : "Messages wait."}`;
    const words = `its sign-in comes from plugin ${label}, which is off: turn it on (Settings → Plugins, or \`house plugin enable ${plugin}\`)`;
    const notices = () => [A, B, C, S].map((pet) => g.notices(pet).filter((text) => text.includes("signs in through") || text.includes("not signed in on this Household")));
    const quiet = [[], [], [], []] as string[][];
    try {
      const run = claude ? undefined : await g.scoutRun();
      await g.turn(plugin, false);
      await waitFor(() => g.notices(bot).includes(told), 5000);
      // QA280 m1: sent as the HTML it is, never as text showing its tags.
      expect(g.noticeFormats(bot)).toContain(`html: ${told}`);
      // Past the grace period: nothing else (no lapse notice), and nobody else told.
      await Bun.sleep(1500);
      await g.reload();
      expect(notices()).toEqual(quiet.map((each, at) => ([A, B, C, S][at] === bot ? [told] : each)));
      if (run) expect(g.notices(run).filter((text) => text.includes("signs in through") || text.includes("not signed in"))).toEqual([]);
      // Status and doctor: the off words, not "not signed in".
      const line = claude
        ? `key ${key} (Claude sign-in): its bots (${W}/${A}, ${W}/${S}) get no answers: ${words}`
        : `key ${key} (ChatGPT subscription): its bots (${W}/${B}, ${W}/${run}) get no answers: ${words}`;
      expect(((await g.status()).signedOut ?? []).map(signedOutLine)).toEqual([line]);
      const found = (await doctorOf(g)).filter(({ ok }) => !ok).map(({ text }) => text);
      expect(found).toContain(line);
      expect(found.filter((text) => text.includes("not signed in"))).toEqual([]);
      if (claude) expect(g.placed(A)).toBe(true);
      else expect(await g.problem(B)).toBe(`key '${key}': ${words}`);
      // The log says why too: the plugin is off, nothing to renew or sign in again.
      expect(g.lines.filter((text) => text.includes(`key ${key}: token withdrawn`))).toEqual([expect.stringContaining(tokenWithdrawnOff(key))]);
      // A restart while off: nothing new told, the same words.
      await daemon.stop();
      daemon = await g.start({ signinGraceMs: 300 }, claude ? [A, B, C, S] : [A, C, S]);
      await Bun.sleep(1000);
      await g.reload();
      expect(notices()).toEqual(quiet.map((each, at) => ([A, B, C, S][at] === bot ? [told] : each)));
      if (!claude) expect(await g.problem(B)).toBe(`key '${key}': ${words}`);
      // On again: served, placed, the off state gone, nothing more told.
      await g.turn(plugin, true);
      await waitFor(() => g.gatewayToken(key) !== "" && g.placed(bot), 15_000);
      await Bun.sleep(1000);
      expect(await g.problem(bot)).toBeUndefined();
      expect((await g.status()).signedOut ?? []).toEqual([]);
      expect(notices()).toEqual(quiet.map((each, at) => ([A, B, C, S][at] === bot ? [told] : each)));
    } finally {
      await daemon.stop();
      g.provider.stop();
    }
  }, 90_000);
}

test("A real lapse with its plugin on keeps the lapse words: B's ChatGPT token runs out while its renewal can't finish; after the grace period B is unavailable as not signed in, its chat told to sign in again once, never the off words", async () => {
  const g = await p6Gate();
  // B's store due, usable for a few seconds more (its keeper withdraws a token its margin before it ends); its renewal
  // held (it never lands).
  writeFileSync(join(g.codexHome, "auth.json"), storeText({ expiresAt: Date.now() + USABLE_MARGIN_MS + 5000, issuedAt: Date.now() - 9 * HOUR, account: CODEX_ACCOUNT, refresh: "refresh-lapsing" }), { mode: 0o600 });
  let release!: () => void;
  g.codexHold.gate = () => new Promise<void>((resolve) => { release = resolve; });
  const daemon = await g.start({ signinGraceMs: 300 });
  try {
    expect(g.placed(B)).toBe(true);
    await waitFor(() => g.notices(B).some((text) => text.includes("not signed in on this Household any more")), 20_000);
    expect(g.noticeFormats(B).filter((text) => text.includes("not signed in on this Household any more")).map((text) => text.slice(0, text.indexOf(":")))).toEqual(["html"]); // QA280 m1
    expect(await g.problem(B)).toBe(`key '${CHATGPT_KEY}': ChatGPT subscription is not signed in (no token)`);
    expect(g.notices(B).filter((text) => text.includes("sign in again"))).toHaveLength(1);
    expect(g.notices(B).filter((text) => text.includes("signs in through"))).toEqual([]);
  } finally {
    release?.();
    await daemon.stop();
    g.provider.stop();
  }
}, 60_000);

test("Claude sign-in off: its key's token withdrawn at once (its gateway file emptied, its pair kept); A stays placed and its requests are refused 403 in the off words, never sent; C on its API key is untouched; on again, the pair's token is served and A is answered", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  const messages = "https://api.anthropic.com/v1/messages";
  try {
    const oauth = { authorization: `Bearer ${g.envOf(A).CLAUDE_CODE_OAUTH_TOKEN}` };
    const apiKey = { "x-api-key": g.envOf(C).ANTHROPIC_API_KEY! };
    expect(await g.asBot(A, messages, oauth)).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
    expect(g.provider.seen.at(-1)?.authorization).toBe(`Bearer ${g.claudePair.accessToken}`);
    const pair = g.sourceFiles();
    const mark = g.runtime.calls.length;
    await g.turn("claude-signin", false);
    await waitFor(() => g.gatewayToken(CLAUDE_KEY) === "", 5000);
    const sent = g.provider.seen.length;
    expect(await g.asBot(A, messages, oauth)).toEqual({ status: 403, text: "Household gateway: the key's sign-in comes from plugin Claude sign-in, which is off: it gets no token until that plugin is on again\n" });
    expect(g.provider.seen.length).toBe(sent);
    expect(g.placed(A)).toBe(true);
    expect(callsOn(g, A, mark)).toEqual([]);
    expect(g.sourceFiles()).toEqual(pair);
    expect((await g.asBot(C, messages, apiKey)).status).toBe(200);
    expect(g.provider.seen.at(-1)).toMatchObject({ authorization: null, apiKey: API_VALUE });
    await g.turn("claude-signin", true);
    await waitFor(() => g.gatewayToken(CLAUDE_KEY) === g.claudePair.accessToken, 10_000);
    expect(await g.asBot(A, messages, oauth)).toEqual({ status: 200, text: JSON.stringify({ ok: true }) });
    expect(g.provider.seen.at(-1)?.authorization).toBe(`Bearer ${g.claudePair.accessToken}`);
    expect(callsOn(g, A, mark)).toEqual([]);
  } finally {
    await daemon.stop();
    g.provider.stop();
  }
}, 60_000);

test("Renewal under a lease, disabling is off, downgrade: Claude sign-in turned off while A's due renewal has rotated and its write lags: the turn-off waits and says so; meanwhile the key is off (its token withdrawn, A refused 403 in the off words); the new pair lands, the old refresh token dead at the provider; v0.26.1's reader serves the new pair; household.yaml, the database and the log hold nothing of it; on again, the new token is served and A answered", async () => {
  const g = await p6Gate({ due: true });
  let release!: () => void;
  g.claude.gate = () => new Promise<void>((resolve) => { release = resolve; });
  const messages = "https://api.anthropic.com/v1/messages";
  const tables = () => g.read((store) => ((store as unknown as { db: Database }).db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name));
  const yaml = configSnapshot(g), before = tables();
  const daemon = await g.start();
  try {
    const oauth = { authorization: `Bearer ${g.envOf(A).CLAUDE_CODE_OAUTH_TOKEN}` };
    // The first look served the pair on disk; the renewal came after it, and the provider has rotated.
    await waitFor(() => g.claude.inExchange === 1, 15_000);
    expect(g.claude.exchanged).toEqual([g.claudePair.refreshToken]);
    expect(g.lines.join("\n")).not.toContain(INSIDE_RELOAD_WORDS);
    // Turned off now: it answers at once and waits for the renewal, saying so.
    const asked = Date.now();
    await g.turn("claude-signin", false);
    expect(Date.now() - asked).toBeLessThan(5000);
    expect(await g.pluginState("claude-signin")).toBe("disabling: turning off: a sign-in renewal is finishing (180 s)");
    // Disabling is off: the key's token withdrawn from step 1, A refused in the off words.
    await waitFor(() => g.gatewayToken(CLAUDE_KEY) === "", 5000);
    expect(await g.asBot(A, messages, oauth)).toEqual({ status: 403, text: "Household gateway: the key's sign-in comes from plugin Claude sign-in, which is off: it gets no token until that plugin is on again\n" });
    // The write lands; then the turn-off finishes.
    release();
    const rotated = g.claude.rotated[0]!;
    await waitFor(() => readFileSync(join(g.configDir, "claude-auth", CLAUDE_KEY, "credentials.json"), "utf8") === credentialsFile(rotated), 15_000);
    await until(async () => (await g.pluginState("claude-signin")) === "disabled", 15_000);
    expect(g.claude.dead.has(g.claudePair.refreshToken)).toBe(true);
    expect(g.claude.exchanged).toHaveLength(1);
    // v0.26.1's own reader and keeper serve the new pair.
    const keys = (await g.config.load()).keys.filter((each) => each.name === CLAUDE_KEY);
    const published: (string | undefined)[] = [];
    const keeper = await startClaudeRefresh({ keys, onToken: (_name, token) => { published.push(token); }, committed: Promise.resolve(false), reloaded: Promise.resolve(false) }, { store: new SigninStore(join(g.configDir, "claude-auth")), state: new SigninState(), launch: () => Promise.reject(new Error("no VM here")) });
    keeper.stop();
    expect(published.at(-1)).toBe(rotated.accessToken);
    // On again: the new token served, A answered with it.
    await g.turn("claude-signin", true);
    await waitFor(() => g.gatewayToken(CLAUDE_KEY) === rotated.accessToken, 10_000);
    expect((await g.asBot(A, messages, oauth)).status).toBe(200);
    expect(g.provider.seen.at(-1)?.authorization).toBe(`Bearer ${rotated.accessToken}`);
  } finally {
    await daemon.stop();
    g.provider.stop();
  }
  // household.yaml as it was but for the plugins' section the turn-off and on wrote; no table added; no token in the
  // database's file or the event log.
  expect(configSnapshot(g)).toBe(yaml);
  expect(tables()).toEqual(before);
  const db = readFileSync(g.database), log = g.lines.join("\n");
  for (const token of [g.claudePair.accessToken, g.claudePair.refreshToken, g.claude.rotated[0]!.accessToken, g.claude.rotated[0]!.refreshToken]) {
    expect({ inDatabase: db.includes(token), inLog: log.includes(token) }).toEqual({ inDatabase: false, inLog: false });
  }
}, 90_000);

test("Due ChatGPT store at a start (M5): the first look serves the store's token and boots no VM inside the start's reload; B is placed by that reload while its renewal, after the commit, is held; nothing waits on it; once it lands, the new token is served", async () => {
  const g = await p6Gate();
  // B's store as Codex left it, due (an hour before its access token ends).
  const due = storeText({ expiresAt: Date.now() + HOUR, issuedAt: Date.now() - 9 * HOUR, account: CODEX_ACCOUNT, refresh: "refresh-due" });
  writeFileSync(join(g.codexHome, "auth.json"), due, { mode: 0o600 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  g.codexHold.gate = () => held;
  const codex = g.codex;
  const started = Date.now();
  const daemon = await g.start();
  try {
    // Placed by the start's reload, on the store's own token, the renewal not finished (it can't: it is held).
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(g.placed(B)).toBe(true);
    expect(g.gatewayToken(CHATGPT_KEY)).toBe(accessOf(due));
    await waitFor(() => codex.inExchange, 10_000);
    expect(g.lines.join("\n")).not.toContain(INSIDE_RELOAD_WORDS);
    release();
    await waitFor(() => g.gatewayToken(CHATGPT_KEY) !== accessOf(due) && g.gatewayToken(CHATGPT_KEY) !== "", 10_000);
    expect(codex.exchanges).toBe(1);
    expect(JSON.parse(readFileSync(join(g.codexHome, "auth.json"), "utf8")).tokens.refresh_token).toStartWith("refresh-rotated-");
  } finally {
    release();
    await daemon.stop();
    g.provider.stop();
  }
}, 60_000);

test("Four concurrent renewals (minor 3): four Claude sign-ins due at one start renew through two VMs at a time, the other two queued, and each lands its own rotation (on disk and at the gateway), never another's", async () => {
  const g = await p6Gate({ due: true });
  const extra = ["dora", "eric", "faye"] as const;
  const pairs = new Map<string, ReturnType<typeof credentials>>([[CLAUDE_KEY, g.claudePair]]);
  for (const [at, pet] of extra.entries()) {
    const key = `claude${at + 2}`;
    const pair = credentials(Date.now() + HOUR, { refreshTokenExpiresAt: Date.now() + 20 * 24 * HOUR });
    seedLegacyPair(g.configDir, key, pair);
    pairs.set(key, pair);
    await g.config.addKey(key, { provider: "anthropic", value: CLAUDE_MARKER, note: "Claude sign-in" });
    await g.config.addPet(W, pet, { title: pet, agent: "claude-code-tmux", key });
  }
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  g.claude.gate = () => held;
  const renewVms = () => [...g.runtime.containers.keys()].filter((name) => name.startsWith("household-utility-") && g.runtime.containers.get(name)?.env?.HOUSEHOLD_UTILITY === "renew");
  const daemon = await g.start({}, [A, B, C, S, ...extra]);
  try {
    await waitFor(() => g.claude.inExchange === 2, 15_000);
    await Bun.sleep(1000);
    // Two at a time: the other two wait for a place.
    expect(g.claude.inExchange).toBe(2);
    expect(renewVms()).toHaveLength(2);
    release();
    await waitFor(() => g.claude.exchanged.length === 4, 30_000);
    expect(new Set(g.claude.exchanged)).toEqual(new Set([...pairs.values()].map((pair) => pair.refreshToken)));
    // Each key's own rotation, never another's: the pair its refresh token was rotated to, on disk and at the gateway.
    const own = (key: string) => g.claude.rotations.get(pairs.get(key)!.refreshToken)!;
    await waitFor(() => [...pairs.keys()].every((key) => g.gatewayToken(key) === own(key).accessToken), 15_000);
    for (const key of pairs.keys()) {
      expect({ key, stored: readFileSync(join(g.configDir, "claude-auth", key, "credentials.json"), "utf8") }).toEqual({ key, stored: credentialsFile(own(key)) });
    }
    expect(new Set([...pairs.keys()].map((key) => own(key).accessToken)).size).toBe(4);
    await waitFor(() => renewVms().length === 0, 10_000);
  } finally {
    release();
    await daemon.stop();
    g.provider.stop();
  }
}, 90_000);

test("Values never in plugin code (D4): every function Claude Code and Codex describe or activate (its arguments), and what their ctx's functions give back (returns, resolved promises; `lib`'s pure helpers apart), spied through starts, placements, deliveries, a model listing, a turn-off and on: no key value, secret value or token (any bot token of the run among them) is ever among what their code is given", async () => {
  const g = await p6Gate();
  const { bundled, recorded } = spiedHarnesses();
  const daemon = await g.start({ plugins: { bundled } });
  // Every bot token of the run (each relaunch mints new ones): the first, and each after a change.
  const botTokens = new Set<string>();
  const noteTokens = () => { for (const pet of [A, B, C, S]) botTokens.add(g.tokens.tokenFor({ house: W, pet })); };
  try {
    noteTokens();
    await g.finish(A, "queued for A");
    await g.finish(B, "queued for B");
    await g.finish(C, "queued for C");
    // A model listing for each harness and key (the admin's form asks it): whatever it answers, its arguments are seen.
    for (const [agent, key] of [["codex-app-server", CHATGPT_KEY], ["claude-code-tmux", CLAUDE_KEY], ["claude-code-tmux", API_KEY]] as const) {
      expect({ agent, key, status: (await g.api("GET", `/api/agents/${agent}/models?key=${key}`))!.status }).toEqual({ agent, key, status: 200 });
    }
    await g.turn("claude-code", false);
    await g.turn("claude-code", true);
    await waitFor(() => [A, C, S].every((pet) => g.placed(pet)), 15_000);
    await g.reload();
    noteTokens();
  } finally {
    await daemon.stop();
    g.provider.stop();
  }
  const codex = JSON.parse(g.codexStore) as { tokens: Record<string, string> };
  const values = {
    apiKey: API_VALUE, secret: SECRET.value, claudeAccess: g.claudePair.accessToken, claudeRefresh: g.claudePair.refreshToken,
    codexAccess: codex.tokens.access_token!, codexRefresh: codex.tokens.refresh_token!, codexId: codex.tokens.id_token!,
    ...Object.fromEntries([...botTokens].map((token, at) => [`bot token ${at}`, token])),
    agentApi: readFileSync(join(g.paths.gatewaySecretsDir, "household-agent-api"), "utf8"),
  };
  // Spied, and called: their sign-in uses asked for env, their drivers for env, sends, models and their hooks' events.
  for (const call of ["claude-code.activate.harnesses[0].env(", "claude-code.activate.harnesses[0].send(", "codex.activate.harnesses[0].env(", "codex.activate.harnesses[0].send(", "codex.activate.harnesses[0].listModels(", "claude-code.activate.harnesses[0].translate(", "claude-code.describe.harnesses[0].accepts[0].env("]) {
    expect({ call, made: recorded.some((line) => line.startsWith(call)) }).toEqual({ call, made: true });
  }
  // And what their ctx gave back (Claude Code's driver waits on its timers).
  expect(recorded.some((line) => line.startsWith("claude-code.ctx.timers.sleep => "))).toBe(true);
  const all = recorded.join("\n");
  for (const [what, value] of Object.entries(values)) expect({ what, found: all.includes(value) }).toEqual({ what, found: false });
}, 90_000);

test("A lapse under way when its plugin is turned off ends as the off: B's token gone and its grace period running, ChatGPT sign-in turned off tells B in the off words only, never the lapse's \"sign in again\" once the grace period is over", async () => {
  const g = await p6Gate();
  writeFileSync(join(g.codexHome, "auth.json"), storeText({ expiresAt: Date.now() + USABLE_MARGIN_MS + 4000, issuedAt: Date.now() - 9 * HOUR, account: CODEX_ACCOUNT, refresh: "refresh-lapsing" }), { mode: 0o600 });
  let release!: () => void;
  g.codexHold.gate = () => new Promise<void>((resolve) => { release = resolve; });
  const daemon = await g.start({ signinGraceMs: 3000 });
  try {
    // Its token withdrawn (the lapse's grace period starts), then the plugin turned off within it.
    await waitFor(() => g.gatewayToken(CHATGPT_KEY) === "", 20_000);
    await g.turn("codex-chatgpt", false);
    await Bun.sleep(4500);
    await g.reload();
    expect(g.notices(B).filter((text) => text.includes("signs in through") || text.includes("not signed in"))).toEqual(["🤖 Coder gets no answers: key <b>chatgpt</b> signs in through plugin <b>ChatGPT sign-in</b>, which is off. Messages wait."]);
  } finally {
    release?.();
    await daemon.stop();
    g.provider.stop();
  }
}, 60_000);

test("Told once per turn-off (§4.9): ChatGPT sign-in off, then Codex off and on again while it stays off: B told the sign-in is off once and Codex was turned off once (though already unplaced for its key); a bot added later on another key of that source is told once too; a workspace paused and recovered tells none again, nor a harness turned off while it was paused", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  try {
    await g.turn("codex-chatgpt", false);
    await waitFor(() => sourceOffTold(g, B).length === 1, 5000);
    await g.turn("codex", false);
    await until(async () => (await g.problem(B))?.includes("plugin Codex's") === true, 10_000);
    await waitFor(() => harnessOffTold(g, B).length === 1, 5000);
    await g.turn("codex", true);
    await until(async () => (await g.problem(B))?.includes("its sign-in comes from plugin ChatGPT sign-in") === true, 15_000);
    await g.reload();
    await Bun.sleep(1000);
    expect([sourceOffTold(g, B).length, harnessOffTold(g, B).length]).toEqual([1, 1]);
    // A bot added while it is off, on another key of that source: said off, and told once (this turn-off's, as B was).
    await g.config.addKey("chatgpt2", { provider: "openai", value: "codex-chatgpt:other-account" });
    await g.config.addPet(W, "dora", { title: "Dora", agent: "codex-app-server", key: "chatgpt2" });
    await g.reload();
    expect(await g.problem("dora")).toBe("key 'chatgpt2': its sign-in comes from plugin ChatGPT sign-in, which is off: turn it on (Settings → Plugins, or `house plugin enable codex-chatgpt`)");
    await waitFor(() => sourceOffTold(g, "dora").length === 1, 5000);
    await g.reload();
    // The workspace paused (an owner typed wrong, by hand) and recovered: nobody told again.
    const yaml = readFileSync(g.paths.configFile, "utf8");
    const doc = parseDocument(yaml);
    doc.addIn(["houses", W, "people", "owners", "telegram"], "@oleg");
    writeFileSync(g.paths.configFile, doc.toString());
    await g.reload();
    await g.reload();
    // Codex turned off while the workspace is paused: its bots aren't told (their chats say the workspace is paused).
    await g.turn("codex", false);
    await g.reload();
    writeFileSync(g.paths.configFile, yaml);
    await g.reload();
    await Bun.sleep(1000);
    expect([sourceOffTold(g, B).length, sourceOffTold(g, "dora").length, harnessOffTold(g, B).length]).toEqual([1, 1, 1]);
  } finally {
    await daemon.stop();
  }
}, 90_000);

test("A start that finds a sign-in plugin off tells nothing (§4.9): Codex and ChatGPT sign-in off at the start, Codex turned on: B is said to be off in one voice by status and doctor at once (before any further reload), and told nothing", async () => {
  const g = await p6Gate();
  await g.config.setPlugin("codex", { enabled: false });
  await g.config.setPlugin("codex-chatgpt", { enabled: false });
  const daemon = await g.start({}, [A, C, S]);
  try {
    await g.reload();
    await g.turn("codex", true);
    const words = "its sign-in comes from plugin ChatGPT sign-in, which is off: turn it on (Settings → Plugins, or `house plugin enable codex-chatgpt`)";
    // The turn-on's own placement: the bot's line and the key's agree, as doctor says them.
    const found = (await doctorOf(g)).filter(({ ok }) => !ok).map(({ text }) => text);
    expect(found.filter((text) => text.includes(`${W}/${B}`))).toEqual([
      expect.stringContaining(`bot ${W}/${B}: unavailable: needs its key: key '${CHATGPT_KEY}': ${words}`),
      `key ${CHATGPT_KEY} (ChatGPT subscription): its bots (${W}/${B}) get no answers: ${words}`,
    ]);
    expect(found.filter((text) => text.includes("not signed in"))).toEqual([]);
    await g.reload();
    await Bun.sleep(1000);
    expect([sourceOffTold(g, B), harnessOffTold(g, B)]).toEqual([[], []]);
  } finally {
    await daemon.stop();
  }
}, 90_000);

test("Only bots that depend on the source, or on the harness, are told (§4.9): C on ChatGPT's key name under Claude Code (which can't use it) is not told ChatGPT sign-in is off; C moved onto Codex once it is off is not told Codex was turned off; a bot its owner turned off is not told Claude Code was", async () => {
  const g = await p6Gate();
  const daemon = await g.start();
  try {
    // C on the key name `chatgpt`, still on Claude Code: unavailable for its key's provider, nothing of ChatGPT sign-in.
    const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
    doc.setIn(["houses", W, "pets", C, "key"], CHATGPT_KEY);
    writeFileSync(g.paths.configFile, doc.toString());
    await g.reload();
    await until(async () => (await g.problem(C)) !== undefined, 5000);
    await g.turn("codex-chatgpt", false);
    await waitFor(() => sourceOffTold(g, B).length === 1, 5000);
    await g.reload();
    expect(sourceOffTold(g, C)).toEqual([]);
    // Codex off: B told; C then moved onto it (already off): not told.
    await g.turn("codex", false);
    await waitFor(() => harnessOffTold(g, B).length === 1, 5000);
    expect((await g.api("PATCH", `/api/houses/${W}/pets/${C}`, { agent: "codex-app-server" }))!.status).toBe(200);
    await g.reload();
    await Bun.sleep(1000);
    expect(harnessOffTold(g, C)).toEqual([]);
    // C turned off by its owner and moved back to Claude Code; then Claude Code off: A told, C not.
    expect((await g.api("PATCH", `/api/houses/${W}/pets/${C}`, { agent: "claude-code-tmux", key: API_KEY, enabled: false }))!.status).toBe(200);
    await g.reload();
    await g.turn("claude-code", false);
    await waitFor(() => harnessOffTold(g, A).length === 1, 5000);
    await Bun.sleep(1000);
    expect([harnessOffTold(g, C), harnessOffTold(g, S)]).toEqual([[], []]);
  } finally {
    await daemon.stop();
  }
}, 90_000);

test("Told once per bot, by its life (§4.9): with ChatGPT sign-in off, B deleted and a bot made again under its name is told in its own chat, as a new bot beside it is; each once", async () => {
  const g = await p6Gate();
  const daemon = await g.start({ signinGraceMs: 300 });
  const told = (pet: string) => g.lifeNotices(pet).filter((text) => text.includes("signs in through"));
  try {
    await g.turn("codex-chatgpt", false);
    await g.reload();
    await waitFor(() => told(B).length === 1, 5000);
    const before = g.read((store) => store.incarnations.current(W, B)!.id);
    expect((await g.api("DELETE", `/api/houses/${W}/pets/${B}?files=delete`))!.status).toBe(200);
    for (const [name, title] of [[B, "Second"], ["dora", "Control"]] as const) {
      expect((await g.api("POST", `/api/houses/${W}/pets`, { name, title, agent: "codex-app-server", key: CHATGPT_KEY }))!.status).toBe(201);
    }
    await g.reload();
    expect(g.read((store) => store.incarnations.current(W, B)!.id)).not.toBe(before);
    await waitFor(() => told(B).length === 1 && told("dora").length === 1, 5000);
    await Bun.sleep(1100);
    await g.reload();
    expect([told(B).length, told("dora").length]).toEqual([1, 1]);
  } finally {
    await daemon.stop();
  }
}, 90_000);
