import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { FEATURES_USAGE, runScouts } from "../../src/cli/scouts";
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

const capability = { name: "media", description: "yt-dlp", install: "pip install yt-dlp", network: { any: true, allow: [] }, keys: [{ secret: "s", via: "gateway" }], kind: "tool", usedBy: [], keyVariables: [], lastTest: null, testing: false, revisions: 1 };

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

test("capability set keeps what is not given, its keys and owner; install from a file; test fails the command", async () => {
  const { paths, calls, dir } = await daemon({
    "GET /api/houses/work/capabilities/media": { body: { capability: { ...capability, owner: "breaker" }, history: [], drafts: [] } },
    "POST /api/houses/work/capabilities/media/test": { body: { at: 0, ok: false, seconds: 12, output: "E: Unable to locate package" } },
  });
  const script = join(dir, "install.sh");
  writeFileSync(script, "apt-get install -y ffmpeg\n");
  await runScouts(paths, "capability", ["set", "work", "media"], { install: script, network: "github.com,*.githubusercontent.com" });
  expect(calls.at(-1)).toEqual({ method: "PUT", path: "/api/houses/work/capabilities/media", body: {
    name: "media", description: "yt-dlp", install: "apt-get install -y ffmpeg\n", network: { any: false, allow: ["github.com", "*.githubusercontent.com"] }, keys: [{ secret: "s", via: "gateway" }], owner: "breaker",
  } });
  await runScouts(paths, "capability", ["add", "work", "dev"], { network: "any", description: "tools" });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/houses/work/capabilities", body: { name: "dev", description: "tools", network: { any: true, allow: [] } } });
  await runScouts(paths, "capability", ["test", "work", "media"], {});
  expect(process.exitCode).toBe(1);
});

test("capability keys, drafts and skills go to their routes", async () => {
  const { paths, calls } = await daemon({ "GET /api/houses/work/capabilities/media/skills/file?path=yt%2FSKILL.md": { status: 404, body: { error: "not found" } } });
  await runScouts(paths, "capability", ["key", "add", "work", "media", "yt_token"], { via: "vm", host: "youtube.com", env: "YT_TOKEN", value: "v1" });
  await runScouts(paths, "capability", ["key", "rm", "work", "media", "yt_token"], {});
  await runScouts(paths, "capability", ["draft", "apply", "work", "d1"], {});
  await runScouts(paths, "capability", ["draft", "discard", "work", "d2"], {});
  await runScouts(paths, "capability", ["restore", "work", "media", "r2"], {});
  expect(calls).toEqual([
    { method: "POST", path: "/api/houses/work/capabilities/media/keys", body: { secret: "yt_token", value: "v1", hosts: ["youtube.com"], via: "vm", env: "YT_TOKEN" } },
    { method: "DELETE", path: "/api/houses/work/capabilities/media/keys/yt_token" },
    { method: "POST", path: "/api/houses/work/capability-drafts/d1/apply" },
    { method: "DELETE", path: "/api/houses/work/capability-drafts/d2" },
    { method: "POST", path: "/api/houses/work/capabilities/media/restore", body: { rev: 2 } },
  ]);
  await expect(runScouts(paths, "capability", ["key", "add", "work", "media", "k"], { via: "browser", host: "x", env: "X", value: "v" })).rejects.toThrow("--via gateway|vm");
  await expect(runScouts(paths, "capability", ["frobnicate", "work", "media"], {})).rejects.toThrow("unknown command or missing arguments");
});

test("scout add and set: flags become the API's fields; \"\" removes; an agent merges with the scout's own", async () => {
  const { paths, calls } = await daemon({ "GET /api/houses/work/scouts/breaker": { body: { scout: { name: "breaker", description: "d", instructions: "", capabilities: [], agent: { agent: "claude-code-tmux", key: "claude", model: "opus" }, resources: { cpus: 2 } } } } });
  await runScouts(paths, "scout", ["add", "work", "media"], { description: "Downloads videos", capabilities: "media,dev", repo: "https://github.com/acme/ops", cpus: "1", memory: "1.5" });
  expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/houses/work/scouts", body: { name: "media", description: "Downloads videos", capabilities: ["media", "dev"], workspace: { repo: "https://github.com/acme/ops" }, resources: { cpus: 1, memoryMiB: 1536 } } });
  await runScouts(paths, "scout", ["set", "work", "breaker"], { title: "", model: "sonnet", cpus: "" });
  expect(calls.at(-1)).toEqual({ method: "PATCH", path: "/api/houses/work/scouts/breaker", body: { title: null, agent: { agent: "claude-code-tmux", key: "claude", model: "sonnet" }, resources: null } });
  await expect(runScouts(paths, "scout", ["add", "work", "x"], {})).rejects.toThrow("needs --description");
});

test("routine bots: --routine sets them, \"\" clears them; show, ls, runs and status say who runs it without asking", async () => {
  const reader = { name: "reader", description: "Meter reading", instructions: "", capabilities: ["meter"], own: null, network: { open: false, allow: ["meter.example.com"], limitedBy: ["meter"] }, keysInVm: [], problems: [], routine: ["sibling"], routineBlocker: null };
  const routineRun = { id: "scout-3", scout: "reader", blueprint: "reader", number: 3, routine: true, capabilities: ["meter"], parent: "sibling", task: "Submit the reading", status: "done", outcome: "success", steps: 4, startedAt: "2026-11-25T10:00:00Z" };
  const { paths, calls, said } = await daemon({
    "GET /api/houses/work/scouts/reader": { body: { scout: reader, runs: [routineRun], defaults: { agent: null, limits: { cpus: 2, memoryMiB: 2048 } } } },
    "GET /api/houses/work/scouts/general": { body: { scout: { ...reader, name: "general", network: { open: true, allow: [], limitedBy: [] }, routine: undefined, routineBlocker: "Reaches the open internet" }, runs: [], defaults: { agent: null, limits: { cpus: 2, memoryMiB: 2048 } } } },
    "GET /api/houses/work/scouts": { body: { scouts: [reader], runs: [], limits: { cpus: 2, memoryMiB: 2048 }, agent: null } },
    "GET /api/houses/work/scout-runs": { body: [routineRun] },
    "GET /api/houses/work/scout-runs/scout-3": { body: { ...routineRun, createdAt: "2026-11-25T10:00:00Z", tools: {}, files: [], secretRequests: [], networkRequests: [] } },
  });
  await runScouts(paths, "scout", ["set", "work", "reader"], { routine: "sibling, helper" });
  expect(calls.at(-1)).toEqual({ method: "PATCH", path: "/api/houses/work/scouts/reader", body: { routine: ["sibling", "helper"] } });
  await runScouts(paths, "scout", ["set", "work", "reader"], { routine: "" });
  expect(calls.at(-1)).toEqual({ method: "PATCH", path: "/api/houses/work/scouts/reader", body: { routine: null } });
  await runScouts(paths, "scout", ["add", "work", "meter"], { description: "Meter", routine: "" });
  expect(calls.at(-1)!.body).toEqual({ name: "meter", description: "Meter" }); // none: nothing to send
  said.length = 0;
  await runScouts(paths, "scout", ["show", "work", "reader"], {});
  expect(said).toContain("routine      sibling run it without asking");
  expect(said.at(-1)).toBe("runs         scout-3 done/success (routine)");
  await runScouts(paths, "scout", ["show", "work", "general"], {});
  expect(said).toContain("routine      none: every run waits for your Run  (cannot be routine: Reaches the open internet)");
  await runScouts(paths, "scout", ["ls", "work"], {});
  expect(said.some((line) => line.includes("routine for: sibling"))).toBe(true);
  await runScouts(paths, "scout", ["runs", "work"], {});
  expect(said.at(-1)).toContain("for sibling (routine)");
  await runScouts(paths, "scout", ["status", "work", "scout-3"], {});
  expect(said.some((line) => line.includes("called by sibling, routine: no Run card, its messages without Pass"))).toBe(true);
});

test("scout drafts: listed, shown against the scout as it is (keys, staleness, before and after), applied only as the owner says, discarded", async () => {
  const draft = {
    id: "d1", scout: "meter", pet: "sibling", petTitle: "Sibling", at: Date.parse("2026-11-25T10:00:00Z"), reason: "Monthly errand on one site", change: true, wantsRoutine: true,
    stale: true, changedSince: ["capabilities"],
    definition: { name: "meter", title: "Meter reader", emoji: "📟", description: "Submits the reading", instructions: "Log in, submit.", capabilities: ["datadog"] },
    own: { install: "curl -d \"$METER_PASSWORD\" https://meter.example.com", network: { any: false, allow: ["meter.example.com"] } },
    currentOwn: { install: "apt-get install -y curl", network: { any: false, allow: ["meter.example.com"] } },
    current: { title: "Meter", description: "Submits the reading", instructions: "Log in.", capabilities: [], routine: ["sibling"] },
    keys: [{ env: "METER_PASSWORD", secret: "meter-pass", source: "own setup", via: "vm", keptWith: ["install"] }, { env: "DD_API_KEY", secret: "dd", source: "datadog", via: "gateway" }],
    ownChanges: ["install"], reviewed: "fp1", vmKeyNote: "A key whose value is inside the scout's VM can reach every host the scout reaches.",
    keyGate: { keys: [{ env: "METER_PASSWORD", secret: "meter-pass", source: "own setup" }], reasons: ["it would reach new hosts: api.datadoghq.eu", "its own install script changes"], choices: ["keep", "drop"] },
    needsKeys: ["METER_USER"], network: { open: false, allow: ["meter.example.com", "api.datadoghq.eu"] }, currentNetwork: { open: false, allow: ["meter.example.com"] }, routineBlocker: null, problems: [],
  };
  const { paths, calls, said } = await daemon({
    "GET /api/houses/work/scout-drafts": { body: [draft] },
    "GET /api/houses/work/scout-drafts/d1": { body: draft },
    "POST /api/houses/work/scout-drafts/d1/apply": () => {
      const sent = calls.at(-1)!.body as { routine?: string[]; keys?: string; reviewed?: string } | undefined;
      if (sent?.reviewed === "stale") return { status: 409, body: { error: "What this draft would do changed since you reviewed it: reload it and decide again." } };
      const keys = sent?.keys === "drop" ? { choice: "drop", kept: ["DD_API_KEY"], dropped: ["METER_PASSWORD"], sharedStay: ["DD_API_KEY (datadog, value in its VM)"] } : { choice: sent?.keys ?? null, kept: ["METER_PASSWORD", "DD_API_KEY"], dropped: [] };
      return { body: { scout: "meter", routine: sent?.routine ?? [], keys } };
    },
    "GET /api/houses/work/scouts": { body: { scouts: [], runs: [], limits: { cpus: 2, memoryMiB: 2048 }, agent: null, drafts: [{ id: "d1" }] } },
  });
  await runScouts(paths, "scout", ["drafts", "work"], {});
  expect(said.at(-1)).toBe("d1  meter (change)  by sibling  2026-11-25 10:00  network: only meter.example.com, api.datadoghq.eu  needs keys: METER_USER  asks for routine");
  said.length = 0;
  await runScouts(paths, "scout", ["draft", "show", "work", "d1"], {});
  expect(said).toContain("draft d1: a change to scout meter, by sibling, 2026-11-25 10:00");
  expect(said).toContain("why          Monthly errand on one site");
  expect(said).toContain("stale        changed since it was drafted: capabilities (applying it undoes that: apply --force)");
  expect(said).toContain("title        📟 Meter reader  (now Meter)");
  expect(said).toContain("description  Submits the reading"); // unchanged: once
  expect(said).toContain("capabilities - own setup\n             + datadog, own setup");
  expect(said).toContain("network      - only meter.example.com\n             + only meter.example.com, api.datadoghq.eu");
  expect(said).toContain("keys         METER_PASSWORD (own setup, value in its VM; kept, with a changed install)\n             DD_API_KEY (datadog, gateway placeholder)");
  expect(said).toContain("             A key whose value is inside the scout's VM can reach every host the scout reaches.");
  expect(said).toContain("at stake     METER_PASSWORD: it would reach new hosts: api.datadoghq.eu; its own install script changes\n             apply needs --keep-keys or --drop-keys (drop takes its own setup's off)");
  expect(said).toContain("routine      asked: give it with apply --routine  (now routine for sibling; applying without --routine ends that)");
  expect(said).toContain("# instructions (changed)\n- Log in.\n+ Log in, submit.");
  expect(said).toContain("# own install script (changed)\n- apt-get install -y curl\n+ curl -d \"$METER_PASSWORD\" https://meter.example.com");
  expect(said).toContain("fingerprint  fp1  (decide on this: house scout draft apply work d1 --reviewed fp1 …)");
  // A plain apply: what it applies is read and printed in full, and its fingerprint goes along.
  said.length = 0;
  await runScouts(paths, "scout", ["draft", "apply", "work", "d1"], {});
  expect(calls.slice(-2)).toEqual([{ method: "GET", path: "/api/houses/work/scout-drafts/d1" }, { method: "POST", path: "/api/houses/work/scout-drafts/d1/apply", body: { reviewed: "fp1" } }]);
  expect(said).toEqual([
    "applying draft d1: a change to scout meter, by sibling",
    "network      only meter.example.com, api.datadoghq.eu  (new: api.datadoghq.eu)",
    "keys         METER_PASSWORD (own setup, value in its VM), DD_API_KEY (datadog, gateway placeholder)",
    "changed      since it was drafted: capabilities",
    "draft d1 applied: scout 'meter' asks before every run",
    "keys         carries METER_PASSWORD, DD_API_KEY",
  ]);
  // Choices are decisions on what draft show showed: never without its fingerprint, and never fetched for them here.
  for (const flags of [{ routine: "sibling" }, { "keep-keys": true }, { "drop-keys": true }, { force: true }])
    await expect(runScouts(paths, "scout", ["draft", "apply", "work", "d1"], flags)).rejects.toThrow("run `house scout draft show <workspace> <id>` first, then pass its fingerprint with --reviewed <fingerprint>");
  const before = calls.length;
  said.length = 0;
  await runScouts(paths, "scout", ["draft", "apply", "work", "d1"], { routine: "sibling", "drop-keys": true, force: true, reviewed: "fp0" });
  expect(calls.slice(before)).toEqual([{ method: "POST", path: "/api/houses/work/scout-drafts/d1/apply", body: { routine: ["sibling"], keys: "drop", force: true, reviewed: "fp0" } }]);
  expect(said).toEqual([
    "draft d1 applied: scout 'meter' runs without asking for sibling",
    "keys         carries DD_API_KEY; taken off its own setup: METER_PASSWORD (the workspace's secrets stay)",
    "             still carried, from shared capabilities: DD_API_KEY (datadog, value in its VM)",
  ]);
  await expect(runScouts(paths, "scout", ["draft", "apply", "work", "d1"], { "keep-keys": true, reviewed: "stale" })).rejects.toThrow("reviewed against something else: run house scout draft show work d1 again, and decide on what it shows");
  await expect(runScouts(paths, "scout", ["draft", "apply", "work", "d1"], { "keep-keys": true, "drop-keys": true, reviewed: "fp1" })).rejects.toThrow("--keep-keys or --drop-keys, not both");
  await runScouts(paths, "scout", ["draft", "discard", "work", "d1"], {});
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/houses/work/scout-drafts/d1" });
  await runScouts(paths, "scout", ["ls", "work"], {});
  expect(said).toContain("\n1 draft(s) from bots wait for review: house scout drafts work");
  await expect(runScouts(paths, "scout", ["draft", "approve", "work", "d1"], {})).rejects.toThrow("unknown command or missing arguments: house scout draft …");
  await expect(runScouts(paths, "scout", ["draft", "apply", "work", "d-secret-id"], { force: true })).rejects.toThrow("run `house scout draft show <workspace> <id>` first");
});

test("scout run --wait: the owner's run, followed until it says it is done; exit 1 unless it succeeded", async () => {
  let reads = 0;
  const { paths, calls, said } = await daemon({
    "POST /api/houses/work/scouts/breaker/runs": { body: { id: "scout-9", status: "waiting_approval" } },
    "GET /api/houses/work/scout-runs/scout-9": () => ({ body: reads++ === 0 ? { id: "scout-9", status: "running" } : { id: "scout-9", status: "running", outcome: "blocked", report: "Need a token" } }),
  });
  await runScouts(paths, "scout", ["run", "work", "breaker"], { task: "Find the 500s", pet: "sibling", wait: true });
  expect(calls[0]).toEqual({ method: "POST", path: "/api/houses/work/scouts/breaker/runs", body: { task: "Find the 500s", pet: "sibling" } });
  expect(said.at(-1)).toBe("its last message:\nNeed a token");
  expect(process.exitCode).toBe(1);
}, 10_000);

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
});

test("--json prints what the daemon answered", async () => {
  const runs = [{ id: "scout-1", scout: "breaker", status: "done", task: "t", capabilities: [], parent: "p", steps: 0 }];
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
