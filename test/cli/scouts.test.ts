import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { FEATURES_USAGE, runScouts } from "../../src/cli/scouts";
import { HouseholdError } from "../../src/core/errors";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  process.exitCode = 0;
});

/** A daemon whose `/api` answers from `answers` (by "METHOD path", a function for a changing answer) and records every call. */
async function daemon(answers: Record<string, { status?: number; body: unknown } | (() => { status?: number; body: unknown })> = {}) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const calls: ApiCall[] = [], sent: unknown[] = [];
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      const found = answers[`${call.method} ${call.path}`];
      const answer = (typeof found === "function" ? found() : found) ?? { body: { ok: true } };
      return { status: answer.status ?? 200, body: answer.body };
    },
    "/send": async (body) => {
      sent.push(body);
      return { activity: "idle", queued: 1 };
    },
  });
  stops.push(control.stop);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  const error = spyOn(console, "error").mockImplementation(() => {});
  stops.push(async () => { log.mockRestore(); error.mockRestore(); });
  return { paths, calls, said, sent, dir };
}


test("features and scout settings are saved over what was read, by its revision: the features' from the workspace's view; the size's and harness's from theirs (\"none\": no harness yet)", async () => {
  const { paths, calls } = await daemon({
    "GET /api/houses/work": { body: { features: { scouts: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, parts: { features: "0123456789abcdef", sideworkerProfiles: "none" } } },
    "GET /api/houses/work/scout-limits": { body: { cpus: 2, memoryMiB: 2048, revision: "fedcba9876543210" } },
    "GET /api/houses/work/scout-agent": { body: null },
    "PUT /api/houses/work/scout-settings": { body: { limits: { cpus: 4, memoryMiB: 2048, revision: "1111111111111111" }, agent: { agent: "claude-code-tmux", key: "claude", revision: "2222222222222222" } } },
  });
  await runScouts(paths, "features", ["work", "scouts=on"], {});
  expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/houses/work/features", body: { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, revision: "0123456789abcdef" } });
  calls.length = 0;
  await runScouts(paths, "scout", ["settings", "work"], { cpus: "4", agent: "claude-code-tmux", key: "claude", json: true });
  // One save: a change made since to either refuses both.
  expect(calls.slice(2)).toEqual([
    { method: "PUT", path: "/api/houses/work/scout-settings", body: { limits: { cpus: 4, memoryMiB: 2048 }, limitsRevision: "fedcba9876543210", agent: { agent: "claude-code-tmux", key: "claude" }, agentRevision: "none" } },
  ]);
  // `scout ls --json` shows them as before revisions (those are for a save).
  calls.length = 0;
  const listing = await daemon({ "GET /api/houses/work/scout-runs": { body: [] }, "GET /api/houses/work/scout-limits": { body: { cpus: 2, memoryMiB: 2048, revision: "fedcba9876543210" } }, "GET /api/houses/work/scout-agent": { body: { agent: "claude-code-tmux", key: "claude", revision: "2222222222222222" } }, "GET /api/scouts-legacy": { body: { workspaces: [], vmKeys: [], hiddenSecrets: [], notice: null } } });
  await runScouts(listing.paths, "scout", ["ls", "work"], { json: true });
  expect(JSON.parse(listing.said.join("\n"))).toEqual({ agent: { agent: "claude-code-tmux", key: "claude" }, limits: { cpus: 2, memoryMiB: 2048 }, runs: [] });
});

test("scout settings against an older Household (no revisions): each saved by its own route as before, nothing it would refuse sent (Opus minor 1)", async () => {
  const { paths, calls } = await daemon({
    "GET /api/houses/work/scout-limits": { body: { cpus: 2, memoryMiB: 2048 } },
    "GET /api/houses/work/scout-agent": { body: null },
    "PUT /api/houses/work/scout-limits": { body: { cpus: 4, memoryMiB: 2048 } },
    "PUT /api/houses/work/scout-agent": { body: { agent: "claude-code-tmux", key: "claude" } },
  });
  await runScouts(paths, "scout", ["settings", "work"], { cpus: "4", agent: "claude-code-tmux", key: "claude", json: true });
  expect(calls.slice(2)).toEqual([
    { method: "PUT", path: "/api/houses/work/scout-limits", body: { cpus: 4, memoryMiB: 2048 } },
    { method: "PUT", path: "/api/houses/work/scout-agent", body: { agent: "claude-code-tmux", key: "claude" } },
  ]);
});

test("features: one changes, only it is sent (the route keeps the others as written), the preview settings stay", async () => {
  const { paths, calls, said } = await daemon({ "GET /api/houses/work": { body: { features: { scouts: false, preview: false, sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } } } });
  await runScouts(paths, "features", ["work", "scouts=on"], {});
  expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/houses/work/features", body: { features: { scouts: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } } });
  expect(said.at(-1)).toBe("workspace 'work': scouts on, preview off, sideworkers on");
  await expect(runScouts(paths, "features", ["work", "scouts=yes"], {})).rejects.toThrow("a feature change is <feature>=on|off, the features: scouts, preview, sideworkers");
  // What was typed is not said back: it may be anything.
  const typed = "ghp_pasted0123456789=on";
  const refused = await runScouts(paths, "features", ["work", typed], {}).catch((error: Error) => error);
  expect((refused as Error).message).not.toContain("ghp_");
});

test("features: a change says the running bots restart between their turns; httpChannels is one of them", async () => {
  const { paths, said } = await daemon({ "GET /api/houses/work": { body: { features: { scouts: false, httpChannels: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, pets: [{ state: "running" }, { state: "missing" }] } } });
  await runScouts(paths, "features", ["work", "httpChannels=on"], {});
  expect(said.slice(-2)).toEqual(["workspace 'work': scouts off, httpChannels on", "its running bots (1) restart to be told, each once it is next idle (within 10 minutes)"]);
  await runScouts(paths, "features", ["work", "httpChannels=off"], {}); // as it is: no restart
  expect(said.at(-1)).toBe("workspace 'work': scouts off, httpChannels off");
  expect(FEATURES_USAGE).toContain("httpChannels=on|off");
});

test("features: a plugin's switch alone promises no restart: its tools come and go at once, its bots restart only if it adds to their instructions", async () => {
  const { paths, said } = await daemon({
    "GET /api/houses/work": { body: { features: { scouts: false, notes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, pets: [{ state: "running" }] } },
    "GET /api/features": { body: [{ name: "scouts", label: "Scouts", description: "", default: false }, { name: "notes", label: "Notes", description: "", default: true, plugin: "notes" }] },
  });
  await runScouts(paths, "features", ["work", "notes=off"], {});
  expect(said.slice(-2)).toEqual(["workspace 'work': scouts off, notes off", "a plugin's tools come and go at once; its running bots (1) restart, each once it is next idle, only if the plugin adds to their instructions"]);
  await runScouts(paths, "features", ["work", "notes=off", "scouts=on"], {});
  expect(said.at(-1)).toBe("its running bots (1) restart to be told, each once it is next idle (within 10 minutes)");
});

test("scout run: the owner's start says where it may go (one of --open, --all-ports, --host), with secrets by name and data from files; --wait follows it, exit 1 unless it succeeded", async () => {
  let reads = 0;
  const { paths, calls, said, dir } = await daemon({
    "POST /api/houses/work/scout-runs": { body: { id: "scout-9", status: "running" } },
    "GET /api/houses/work/scout-runs/scout-9": () => ({ body: reads++ === 0 ? { id: "scout-9", title: "🧭 Scout #1", status: "running" } : { id: "scout-9", title: "🧭 Scout #1", status: "running", outcome: "blocked", report: "Need a token" } }),
    "GET /api/houses/work/scout-limits": { body: { cpus: 2, memoryMiB: 2048 } },
  });
  writeFileSync(join(dir, "passport"), "X1234567\n");
  await runScouts(paths, "scout", ["run", "work"], { task: "Find the 500s", host: "api.example.com,*.example.org:8443", secret: "github-token", "value-file": [`passport_number=${join(dir, "passport")}`], pet: "sibling", memory: "4", wait: true });
  expect(calls[0]).toEqual({ method: "GET", path: "/api/houses/work/scout-limits" });
  expect(calls[1]).toEqual({ method: "POST", path: "/api/houses/work/scout-runs", body: { task: "Find the 500s", network: ["api.example.com", "*.example.org:8443"], secrets: ["github-token"], values: { passport_number: "X1234567" }, pet: "sibling", cpus: 2, memoryMiB: 4096 } });
  expect(said.at(-1)).toBe("its last message:\nNeed a token");
  expect(process.exitCode).toBe(1);
  process.exitCode = 0;
  await runScouts(paths, "scout", ["run", "work"], { task: "Look", open: true });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/houses/work/scout-runs", body: { task: "Look", network: "open" } });
  await runScouts(paths, "scout", ["run", "work"], { task: "Look", "all-ports": true });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/houses/work/scout-runs", body: { task: "Look", network: "all-ports" } });
  for (const wrong of [{ task: "x" }, { task: "x", open: true, host: "a.example.com" }, { task: "x", host: "" }, { task: "x", open: true, "value-file": ["nofile"] }]) {
    await expect(runScouts(paths, "scout", ["run", "work"], wrong)).rejects.toThrow();
  }
  // QA m5: a file that isn't there is said in words (a HouseholdError, printed without a stack), nothing started.
  const before = calls.length;
  const missing = join(dir, "no-such-file");
  const error = await runScouts(paths, "scout", ["run", "work"], { task: "x", open: true, "value-file": [`passport=${missing}`] }).then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(HouseholdError);
  expect((error as Error).message).toBe(`can't read ${missing}: there is no such file`);
  expect(calls.length).toBe(before);
  // QA m4: the start says where its thread opens, true while it is still getting ready.
  expect(said).toContain("  its state: house scout status work scout-9    its thread opens in the chat once it is ready");
}, 10_000);

test("scout run refused by the daemon (a secret scouts may not use) fails the command: nothing said of a start, its words passed on (QA290vm m4)", async () => {
  const refusal = "secrets: scouts may not use noscout-key: allow it in Secrets → Scouts may use (house secret scouts work noscout-key on)";
  const { paths, said } = await daemon({ "POST /api/houses/work/scout-runs": { status: 400, body: { error: refusal } } });
  // Rejected: the entry point prints it and exits 1 (src/cli/main.ts), as for every failed command.
  await expect(runScouts(paths, "scout", ["run", "work"], { task: "Look", host: "api.example.com", secret: "scout-key,noscout-key" })).rejects.toThrow(refusal);
  await expect(runScouts(paths, "scout", ["run", "work"], { task: "Look", host: "api.example.com", secret: "noscout-key", json: true })).rejects.toBeInstanceOf(HouseholdError);
  expect(said.some((line) => line.includes("scout started"))).toBe(false);
});

test("scout run says each secret's hosts as approved, and scout places lists where its thread may open (titles made safe)", async () => {
  const { paths, calls, said } = await daemon({
    "POST /api/houses/work/scout-runs": { body: { id: "scout-9", status: "running", secrets: [{ name: "github", hosts: ["api.github.com:443"], unusable: ["uploads.github.com:443"] }, { name: "stripe", hosts: [], unusable: ["api.stripe.com:443"] }] } },
    "GET /api/houses/work/scout-places?pet=sibling": { body: [{ id: "telegram:1:-100:0", title: "Family\u001b[31m chat", channelName: "Telegram", available: true, placement: ["same", "thread"] }] },
  });
  await runScouts(paths, "scout", ["run", "work"], { task: "Look", host: "api.github.com", secret: "github,stripe" });
  expect(said.slice(1, 3)).toEqual(["  secret github → api.github.com:443 (not uploads.github.com:443: not in its network)", "  secret stripe: filled in nowhere (none of its hosts is in its network: api.stripe.com:443)"]);
  await runScouts(paths, "scout", ["places", "work"], { pet: "sibling" });
  expect(calls.at(-1)).toEqual({ method: "GET", path: "/api/houses/work/scout-places?pet=sibling" });
  expect(said.at(-1)).not.toContain("\u001b");
  expect(said.at(-1)).toContain("telegram:1:-100:0  Family");
  expect(said.at(-1)).toContain("(Telegram)  --placement same|thread");
});

test("earlier releases' scout and capability commands are refused in words; the old scouts are listed by name and count, the notice dismissed", async () => {
  const { paths, calls, said } = await daemon({
    "GET /api/scouts-legacy": { body: { workspaces: [{ workspace: "work", scouts: ["prod-ops"], capabilities: ["heroku-cli"], counts: { scouts: 1, capabilities: 1, routineLists: 1, drafts: 2, skillsFolders: 1 } }], vmKeys: [{ workspace: "work", capability: "heroku-cli", secret: "heroku" }], hiddenSecrets: [{ workspace: "work", secret: "heroku" }], notice: { lines: ["x"] } } },
  });
  for (const verb of ["show", "add", "set", "rm", "own", "instructions", "drafts", "draft"]) await expect(runScouts(paths, "scout", [verb, "work", "x"], {})).rejects.toThrow("v0.29");
  await expect(runScouts(paths, "capability", ["ls", "work"], {})).rejects.toThrow("capabilities are gone since v0.29");
  await runScouts(paths, "scouts", ["legacy"], {});
  expect(said).toEqual([
    "old scouts (inactive since v0.29): kept as they were, unused; going back to v0.28 finds them as they were",
    "work",
    "  named scouts (1)  prod-ops  (1 with a routine list)",
    "  capabilities (1)  heroku-cli",
    "  drafts from bots  2",
    "  capability skills folders  1",
    "keys that put a value inside the VM, gone: work/heroku-cli → heroku",
    "secrets hidden from bots that scouts may not use (house secret scouts <workspace> <name> on): work/heroku",
    "its notice shows until you dismiss it: house scout legacy --dismiss",
  ]);
  await runScouts(paths, "scout", ["legacy"], { dismiss: true });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/scouts-legacy/dismiss" });
});

test("a run's logs, its screen, a message to it; an ended one is refused, its kept setup failure shown", async () => {
  const write = spyOn(process.stdout, "write").mockImplementation(() => true);
  stops.push(async () => write.mockRestore());
  const { paths, calls, sent, said } = await daemon({
    "GET /api/houses/work/scout-runs/scout-1/logs?source=onStart&lines=20": { body: { source: "onStart", text: "line\n", cursor: "c", missing: false } },
    "GET /api/houses/work/scout-runs/scout-1": { body: { id: "scout-1", status: "running" } },
    "GET /api/houses/work/scout-runs/scout-2": { body: { id: "scout-2", status: "failed", setupFailure: "Setup failed: E: nope" } },
    "GET /api/houses/work/scout-runs/scout-2/logs?source=setup&lines=100": { status: 409, body: { error: "The run has ended (failed): its VM is gone" } },
  });
  await runScouts(paths, "scout", ["logs", "work", "scout-1"], { source: "on-start", lines: "20" });
  expect(write).toHaveBeenCalledWith("line\n");
  await runScouts(paths, "scout", ["send", "work", "scout-1", "try", "again"], {});
  expect(sent).toEqual([{ house: "work", pet: "scout-1", text: "try again" }]);
  await expect(runScouts(paths, "scout", ["send", "work", "scout-2", "hi"], {})).rejects.toThrow("has ended (failed)");
  await runScouts(paths, "scout", ["logs", "work", "scout-2"], {});
  expect(said.at(-1)).toBe("Setup failed: E: nope");
  await runScouts(paths, "scout", ["cancel", "work", "scout-1"], {});
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/houses/work/scout-runs/scout-1" });
  // QA m4: in the owner's words, true of a run that never had a VM too.
  expect(said.at(-1)).toBe("run scout-1 stopped; its VM, if it had one, is removed");
});

test("--json prints what the daemon answered", async () => {
  const runs = [{ id: "scout-1", scout: "scout", title: "🧭 Scout #1", status: "done", task: "t", secrets: [], values: [], parent: "p", steps: 0 }];
  const { paths, said } = await daemon({ "GET /api/houses/work/scout-runs": { body: runs } });
  await runScouts(paths, "scout", ["runs", "work"], { json: true });
  expect(JSON.parse(said.join("\n"))).toEqual(runs);
  expect(await runScouts(paths, "pet", ["ls"], {})).toBe(false); // not ours
});

test("features listed: a switch Household keeps reading while its plugin is off says so, and stays one to set", async () => {
  const { paths, calls, said } = await daemon({
    "GET /api/houses/work": { body: { features: { scouts: false, sideworkers: true, preview: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } } },
    "GET /api/features": { body: [{ name: "scouts" }, { name: "sideworkers" }, { name: "preview", plugin: "preview", off: "plugin HTTP previews is off" }] },
  });
  await runScouts(paths, "features", ["work"], {});
  expect(said).toEqual(["scouts       off", "sideworkers  on", "preview      on  (plugin HTTP previews is off)", "preview links: listen on 127.0.0.1, links use 127.0.0.1"]);
  await runScouts(paths, "features", ["work", "preview=off"], {});
  expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/houses/work/features", body: { features: { preview: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } } });
});

test("features: the preview switch is said as what it is: told like Household's own while its plugin is on, nothing for the bots while it is off; a gating plugin's switch, its tools", async () => {
  const view = { features: { scouts: false, preview: false, notes: true }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" }, pets: [{ state: "running" }] };
  const list = (previewOff: boolean) => [{ name: "scouts" }, { name: "notes", plugin: "notes" }, { name: "preview", plugin: "preview", kept: true, ...(previewOff ? { off: "plugin HTTP previews is off" } : {}) }];
  for (const previewOff of [false, true]) {
    const { paths, said } = await daemon({ "GET /api/houses/work": { body: view }, "GET /api/features": { body: list(previewOff) } });
    await runScouts(paths, "features", ["work", "preview=on"], {});
    expect(said.slice(1)).toEqual(previewOff
      ? ["preview: plugin HTTP previews is off; the switch is saved and applies once it is on again"]
      : ["its running bots (1) restart to be told, each once it is next idle (within 10 minutes)"]);
    said.length = 0;
    await runScouts(paths, "features", ["work", "notes=off"], {});
    expect(said.slice(1)).toEqual(["a plugin's tools come and go at once; its running bots (1) restart, each once it is next idle, only if the plugin adds to their instructions"]);
  }
});

test("features: who can open preview links is set with --preview-listen and --preview-host, sending no switch; only what the daemon reports of open previews is said", async () => {
  const before = { features: { scouts: true, preview: true, sideworkers: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } };
  const answered = (preview: { bindAddress: string; publicHost: string }, more: Record<string, unknown> = {}) => ({ body: { house: { ...before, preview }, ...more } });
  const { paths, calls, said } = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": () => answered({ bindAddress: "0.0.0.0", publicHost: "mac-mini.local" }, { previews: { closed: 1 } }) });
  await runScouts(paths, "features", ["work"], { "preview-listen": "0.0.0.0", "preview-host": "mac-mini.local" });
  expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/houses/work/features", body: { features: {}, preview: { bindAddress: "0.0.0.0", publicHost: "mac-mini.local" } } });
  expect(said).toEqual(["workspace 'work': preview links listen on 0.0.0.0, links use mac-mini.local", "1 preview closed"]);
  // Applied, the reload closing none (the running address restored, say): what was saved, nothing more.
  const kept = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": () => answered(before.preview, { previews: { closed: 0 } }) });
  await runScouts(kept.paths, "features", ["work"], { "preview-host": "127.0.0.1" });
  expect(kept.said).toEqual(["workspace 'work': preview links listen on 127.0.0.1, links use 127.0.0.1"]);
  // Several: plural.
  const many = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": () => answered(before.preview, { previews: { closed: 3 } }) });
  await runScouts(many.paths, "features", ["work", "preview=off"], {});
  expect(many.said).toContain("3 previews closed");
  // Still being applied: said so, and nothing of the links.
  const later = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": () => answered({ bindAddress: "127.0.0.1", publicHost: "192.168.1.5" }, { applying: true }) });
  await runScouts(later.paths, "features", ["work", "sideworkers=on"], { "preview-host": "192.168.1.5" });
  expect(later.calls.at(-1)!.body).toEqual({ features: { sideworkers: true }, preview: { bindAddress: "127.0.0.1", publicHost: "192.168.1.5" } });
  expect(later.said).toContain("saved; Household is still applying its changes, and goes on by itself");
  expect(later.said.join("\n")).not.toMatch(/closed|stay open/);
  // Nothing reported (no previews, or an older daemon): what was saved, nothing more.
  const quiet = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": () => answered({ bindAddress: "127.0.0.1", publicHost: "localhost" }) });
  await runScouts(quiet.paths, "features", ["work"], { "preview-host": "localhost" });
  expect(quiet.said).toEqual(["workspace 'work': preview links listen on 127.0.0.1, links use localhost"]);
});

test("features: the switches said, human and --json, are those the daemon saved: one this command did not touch, changed meanwhile, as it is now", async () => {
  const before = { features: { scouts: false, preview: true, inboxes: false }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } };
  // Between the read and the write, someone turned preview off: the answer has it off.
  const after = { ...before, features: { scouts: false, preview: false, inboxes: true } };
  const { paths, calls, said } = await daemon({ "GET /api/houses/work": { body: before }, "PUT /api/houses/work/features": { body: { house: after } } });
  await runScouts(paths, "features", ["work", "inboxes=on"], {});
  expect(calls.at(-1)!.body).toEqual({ features: { inboxes: true }, preview: before.preview });
  expect(said[0]).toBe("workspace 'work': scouts off, preview off, inboxes on");
  said.length = 0;
  await runScouts(paths, "features", ["work", "inboxes=on"], { json: true });
  expect(JSON.parse(said.join("\n"))).toEqual(after.features);
});

test("an approved run getting ready reads as getting ready in every listing (an owner's own run too), as the Scouts page and the docs say; never as waiting for approval; one not approved yet as it is", async () => {
  const preparing = { id: "scout-1", title: "🧭 Scout #1", status: "waiting_approval", stage: "preparing", byOwner: true, parent: "sibling", task: "Find tickets", secrets: [], values: [], steps: 0 };
  const asked = { id: "scout-2", title: "🧭 Scout #2", status: "waiting_approval", parent: "sibling", task: "Find more", secrets: [], values: [], steps: 0 };
  const { paths, said } = await daemon({
    "GET /api/houses/work/scout-runs": { body: [preparing, asked] },
    "GET /api/houses/work/scout-limits": { body: { cpus: 2, memoryMiB: 2048 } },
    "GET /api/houses/work/scout-agent": { body: null },
    "GET /api/scouts-legacy": { body: { workspaces: [], vmKeys: [], hiddenSecrets: [] } },
    "GET /api/houses/work/scout-runs/scout-1": { body: { ...preparing, createdAt: new Date().toISOString(), files: [], secretRequests: [], networkRequests: [], tools: {} } },
  });
  await runScouts(paths, "scout", ["ls", "work"], {});
  expect(said.find((line) => line.startsWith("running"))).toBe("running      scout-1 (🧭 Scout #1, getting ready), scout-2 (🧭 Scout #2, waiting_approval)");
  said.length = 0;
  await runScouts(paths, "scout", ["runs", "work"], {});
  expect(said.find((line) => line.startsWith("scout-1"))).toContain("getting ready  "); // QA290vm m6: the docs' words, in its column
  said.length = 0;
  await runScouts(paths, "scout", ["status", "work", "scout-1"], {});
  expect(said.find((line) => line.startsWith("status"))).toBe("status       getting ready");
  // QA m6: its times with their date and their zone named, never bare UTC.
  expect(said.find((line) => line.startsWith("times"))).toMatch(/^times {8}created \d{1,2} [A-Z][a-z]{2,3} \d{4}, \d{2}:\d{2} \S+  started - {2}ended -$/);
});

test("QA m6 (and its review): status shows a scout's last message with nothing of it lost: its channel's HTML read as text with each link's address; plain text exactly as written", async () => {
  const base = { id: "scout-1", title: "🧭 Scout #1", status: "done", outcome: "success", parent: "sibling", task: "Find tickets", secrets: [], values: [], steps: 0, createdAt: new Date().toISOString(), files: [], secretRequests: [], networkRequests: [], tools: {} };
  const html = { ...base, report: '&lt;!doctype html&gt; a &amp; b <b>bold</b>\n<code>x &lt; y</code> <a href="https://example.org/ticket/42">Book here</a> <a href="https://example.org/same">https://example.org/same</a>', reportFormat: "html" };
  const plain = { ...base, id: "scout-2", report: "Use the literal string <b>A&amp;B</b> and `<i>`" };
  const { paths, said } = await daemon({
    "GET /api/houses/work/scout-runs/scout-1": { body: html },
    "GET /api/houses/work/scout-runs/scout-2": { body: plain },
  });
  await runScouts(paths, "scout", ["status", "work", "scout-1"], {});
  expect(said.at(-1)).toBe("# its last message\n<!doctype html> a & b bold\nx < y Book here (https://example.org/ticket/42) https://example.org/same");
  await runScouts(paths, "scout", ["status", "work", "scout-2"], {});
  expect(said.at(-1)).toBe("# its last message\nUse the literal string <b>A&amp;B</b> and `<i>`");
});
