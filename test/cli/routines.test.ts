import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { ROUTINE_ROUTES } from "../../src/app/routine-routes";
import { runRoutines } from "../../src/cli/routines";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { routineApi } from "../../web/scout-api";
import { form, routesFixture } from "../routines-helpers";
import { tempDir } from "../helpers";
import { momentWords } from "../../src/core/when";

/*
 * Parity (AGENTS.md): `house routine` and the admin's Scouts → Routines call one `/api`, the routine router. Both are
 * driven here against the very same router (the CLI over the control socket, the web through fetch), and each call is
 * a route of its table.
 */

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function both() {
  const f = await routesFixture();
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const calls: ApiCall[] = [];
  const answer = async (method: string, path: string, body?: unknown) => {
    const response = await f.router(new Request(`http://household${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }));
    if (!response) return { status: 404, body: { error: `no route: ${method} ${path}` } };
    return { status: response.status, body: await response.json() };
  };
  const control = await serveControl(paths.socket, { "/api": async (body) => { const call = body as ApiCall; calls.push(call); return answer(call.method, call.path, call.body); } });
  stops.push(control.stop);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  const error = spyOn(console, "error").mockImplementation(() => {});
  const original = globalThis.fetch;
  const fetched: { method: string; path: string }[] = [];
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    const path = String(url);
    // The CLI's own call to the control socket goes through as it is; the web's (relative to the admin) is answered here.
    if (!path.startsWith("/")) return original(url, options);
    fetched.push({ method: options.method!, path: new URL(path, "http://x").pathname });
    const { status, body } = await answer(options.method!, path, options.body ? JSON.parse(options.body as string) : undefined);
    return Response.json(body, { status });
  }) as typeof fetch;
  stops.push(async () => { log.mockRestore(); error.mockRestore(); globalThis.fetch = original; });
  return { f, paths, calls, said, fetched, dir };
}
const routed = (method: string, path: string) => ROUTINE_ROUTES.some((route) => route.method === method && route.pattern.test(new URL(path, "http://x").pathname));

test("the CLI and the web make, edit, start and delete routines through the same routes, with the same results", async () => {
  const { f, paths, calls, said, fetched, dir } = await both();
  // The CLI: a routine from its YAML form, shown back, edited, started with slot values, renamed.
  const file = join(dir, "bus.yaml");
  writeFileSync(file, "name: bus-tickets\ntitle: Bus tickets\npurpose: Find bus tickets.\ntask: Find buses for {date}, {when}.\nparams:\n  date: { type: date, from: 0, to: 30 }\n  when: { type: choice, values: [morning, evening] }\nnetwork: open\nsecrets: [alsa]\nbots: [assistant]\n");
  await runRoutines(paths, "routine", ["add", "work"], { file });
  expect(said.at(-1)).toBe("routine bus-tickets saved (revision 1); bots that may use it: assistant");
  await runRoutines(paths, "routine", ["show", "work", "bus-tickets"], {});
  expect(said.at(-1)).toContain("task: Find buses for {date}, {when}.");
  writeFileSync(file, "name: bus-tickets\ntitle: Buses\npurpose: Find bus tickets.\ntask: Find buses for {date}, {when}.\nparams:\n  date: { type: date, from: 0, to: 30 }\n  when: { type: choice, values: [morning, evening] }\nnetwork: open\n");
  await runRoutines(paths, "routine", ["edit", "work", "bus-tickets"], { file });
  expect(f.routines.get("work", "bus-tickets")).toMatchObject({ title: "Buses", revision: 2, secrets: [], bots: [{ name: "assistant" }] });
  await runRoutines(paths, "routine", ["start", "work", "bus-tickets"], { param: ["date=2027-01-05", "when=morning"] });
  expect(said).toContain("task         Find buses for 2027-01-05 (Tuesday), morning.");
  expect(said).toContain("works in     your private chat with it (Messenger), beside Assistant (privately)");
  expect(said.at(-1)).toBe("  secret alsa: filled in nowhere (none of its hosts is in its network: tickets.example.com:443)");
  expect(f.started.at(-1)).toMatchObject({ routine: { name: "bus-tickets", revision: 2 }, privately: true, input: { task: "Find buses for 2027-01-05 (Tuesday), morning.", pet: "assistant" } });
  await expect(runRoutines(paths, "routine", ["start", "work", "bus-tickets"], { param: ["date=2027-01-05", "when=morning"], place: "pet:assistant@c1" })).rejects.toThrow("--place and --placement are not taken");
  await runRoutines(paths, "routine", ["rename", "work", "bus-tickets", "buses"], {});
  // The web: the same routine read, edited, started, deleted, through the same routes.
  const [listed] = await routineApi.list("work");
  expect(listed).toMatchObject({ name: "buses", revision: 3, runs: 1 });
  await routineApi.update("work", "buses", { ...form, name: "buses" } as never, listed!.id, listed!.revision);
  const shown = await routineApi.render("work", "buses", { params: { date: "2027-01-06", when: "evening" }, pet: "assistant" });
  const where = shown.destination as { bot: string; publicOrigin: string };
  await routineApi.start("work", "buses", { id: listed!.id, params: { date: "2027-01-06", when: "evening" }, revision: shown.routine.revision, destination: where.publicOrigin, pet: where.bot });
  expect(f.started.at(-1)).toMatchObject({ routine: { name: "buses", revision: 4 }, input: { task: "Find buses for 2027-01-06 (Wednesday), evening." } });
  await runRoutines(paths, "routine", ["list", "work"], {});
  expect(said.at(-1)).toContain("buses");
  await routineApi.remove("work", "buses", listed!.id, 4);
  await runRoutines(paths, "routine", ["list", "work"], {});
  expect(said.at(-1)).toBe("no routines: house routine add, or Save as routine on a run");
  for (const call of calls) expect([call.method, call.path, routed(call.method, call.path)]).toEqual([call.method, call.path, true]);
  for (const call of fetched) expect([call.method, call.path, routed(call.method, call.path)]).toEqual([call.method, call.path, true]);
});

test("drafts: the CLI and the web list, save and decline bots' proposals alike; a saved one is gone for both", async () => {
  const { f, paths, said } = await both();
  const bot = { house: "work", pet: "assistant", incarnation: "i-a-1" };
  const a = f.routines.propose(bot, { form: { ...form, report: "owner", placement: "thread" } as never }).draft;
  const b = f.routines.propose(bot, { form: { ...form, name: "second", report: "owner", placement: "thread" } as never }).draft;
  await runRoutines(paths, "routine", ["drafts", "work"], {});
  expect(said.at(-2)).toContain(`${a}  from assistant`);
  expect((await routineApi.drafts("work")).map((d) => d.id)).toEqual([a, b]);
  await runRoutines(paths, "routine", ["save", "work", a], {});
  expect(said.at(-1)).toBe("routine bus-tickets saved (revision 1)");
  await expect(routineApi.save("work", a)).rejects.toThrow("no longer pending");
  await routineApi.decline("work", b);
  await expect(runRoutines(paths, "routine", ["decline", "work", b], {})).rejects.toThrow("no longer pending");
  expect(await routineApi.drafts("work")).toEqual([]);
});

test("M4: with Household stopped, every routine command says to start it, and nothing is written", async () => {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const file = join(dir, "bus.yaml");
  writeFileSync(file, "name: bus\ntitle: Bus\npurpose: p\ntask: Go\nnetwork: open\n");
  for (const args of [["list", "work"], ["add", "work"], ["edit", "work", "bus"], ["rm", "work", "x"], ["save", "work", "rd-0000000000"]]) {
    await expect(runRoutines(paths, "routine", args, { file })).rejects.toThrow("daemon not running; start it with `house start`");
  }
});

test("GPT 6 / D4: the CLI reads the data first and prints the task as the run will have it: the data masked, never printed", async () => {
  const { f, paths, said, dir } = await both();
  const file = join(dir, "find.yaml"), data = join(dir, "data.txt");
  writeFileSync(file, "name: find\ntitle: Find\npurpose: Find a thing.\ntask: Find {note}.\nparams:\n  note: { type: text, maxLength: 40 }\nnetwork: open\nbots: [assistant]\n");
  writeFileSync(data, "demo123\n");
  await runRoutines(paths, "routine", ["add", "work"], { file });
  await runRoutines(paths, "routine", ["start", "work", "find"], { param: ["note=demo123"], "value-file": [`data=${data}`] });
  expect(said).toContain("task         Find [masked].");
  expect(said.join("\n")).not.toContain("demo123");
  expect(f.started.at(-1)!.input).toMatchObject({ values: { data: "demo123" } });
});

test("GPT 13 / Opus minor 6: add --from-run with a file says what the run could not give; show leaves a replaced bot out of the form", async () => {
  const { f, paths, said, dir } = await both();
  const errors: string[] = [];
  const error = spyOn(console, "error").mockImplementation((text: string) => void errors.push(text));
  stops.push(async () => error.mockRestore());
  f.runs.push({ id: "scout-old", house: "work", scout: "scout", parent: "assistant", parentIncarnation: "i-a-1", task: "Old errand", report: "owner", status: "done", outcome: "success", createdAt: 1, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], secretNames: Array.from({ length: 9 }, (_, i) => `s${i}`), definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "a", key: "k", resources: { cpus: 2, memoryMiB: 2048 } } } as never);
  const file = join(dir, "from.yaml");
  writeFileSync(file, "name: old-errand\ntitle: Old\npurpose: Again.\nnetwork: open\n");
  await runRoutines(paths, "routine", ["add", "work"], { file, "from-run": "scout-old" });
  expect(errors.join("\n")).toMatch(/note: It has no network recorded[\s\S]*note: It used 9 secrets/);
  expect(f.routines.get("work", "old-errand")!.secrets).toEqual([]);
  // A bot replaced since is left out of the form show prints: saving it back never lists the new one.
  f.incarnations.set("work/assistant", "i-a-2");
  await runRoutines(paths, "routine", ["show", "work", "old-errand"], {});
  expect(said.join("\n")).toContain("# bot assistant was replaced since it was listed: it is left out below");
  expect(said.at(-1)).toMatch(/bots:\n\s+- helper|bots: \[\]|bots:\n  - helper/);
  expect(said.at(-1)).not.toMatch(/- assistant/);
});

test("C: a data name given twice is refused before anything is rendered or started, for a routine's start and a manual run alike", async () => {
  const { f, paths, dir, calls } = await both();
  const file = join(dir, "find.yaml"), one = join(dir, "one.txt"), two = join(dir, "two.txt");
  writeFileSync(file, "name: find\ntitle: Find\npurpose: Find a thing.\ntask: Find {note}.\nparams:\n  note: { type: text, maxLength: 40 }\nnetwork: open\nbots: [assistant]\n");
  writeFileSync(one, "demo123\n"); writeFileSync(two, "demo456\n");
  await runRoutines(paths, "routine", ["add", "work"], { file });
  const before = calls.length;
  const refused = await runRoutines(paths, "routine", ["start", "work", "find"], { param: ["note=demo123"], "value-file": [`ref=${one}`, `ref=${two}`] }).catch((error: Error) => error.message);
  expect(refused).toBe("--value-file: the name ref is given twice");
  expect(calls.slice(before).map((call) => call.path)).toEqual(["/api/houses/work/routines/find"]); // read, never rendered or started
  expect(f.started).toEqual([]);
  const { runScouts } = await import("../../src/cli/scouts");
  await expect(runScouts(paths, "scout", ["run", "work"], { open: true, task: "x", "value-file": [`ref=${one}`, `ref=${two}`] })).rejects.toThrow("--value-file: the name ref is given twice");
});

test("QA m2: show says a routine's last run as Household writes moments (date, time, zone), never a bare ISO stamp", async () => {
  const { f, paths, said, dir } = await both();
  const file = join(dir, "find.yaml");
  writeFileSync(file, "name: find\ntitle: Find\npurpose: Find a thing.\ntask: Find {note}.\nparams:\n  note: { type: text, maxLength: 40 }\nnetwork: open\nbots: [assistant]\n");
  await runRoutines(paths, "routine", ["add", "work"], { file });
  const routine = f.routines.get("work", "find")!;
  const at = Date.parse("2027-01-01T18:18:22.936Z");
  f.runs.push({ id: "scout-last", house: "work", scout: "scout", parent: "assistant", task: "Find x.", report: "owner", status: "done", outcome: "success", createdAt: at, steps: 0, actions: [], secretRequests: [], files: [], capabilities: [], fromRoutine: { id: routine.id, name: "find", revision: 1 }, definition: { name: "scout", description: "", instructions: "", capabilities: [], agent: "a", key: "k", resources: { cpus: 2, memoryMiB: 2048 } } } as never);
  said.length = 0;
  await runRoutines(paths, "routine", ["show", "work", "find"], {});
  expect(said[0]).toBe(`# routine find, revision 1 (${routine.id}); runs: 1, last ${momentWords(at)}`);
  expect(said[0]).toMatch(/last \d{1,2} Jan 2027, \d{2}:\d{2} UTC/);
});

test("QA m1: house routine list names the secrets a routine needs (the owner's CLI), show says what to do; nothing said once allowed", async () => {
  const { f, paths, said, dir } = await both();
  const file = join(dir, "bus.yaml");
  writeFileSync(file, "name: bus-tickets\ntitle: Bus tickets\npurpose: Find bus tickets.\ntask: Find buses for {date}.\nparams:\n  date: { type: date, from: 0, to: 30 }\nnetwork: open\nsecrets: [alsa]\nbots: [assistant]\n");
  await runRoutines(paths, "routine", ["add", "work"], { file });
  said.length = 0;
  await runRoutines(paths, "routine", ["list", "work"], {});
  expect(said).toHaveLength(1);
  expect(said[0]).toEndWith("runs: 0  (needs attention: secret alsa; house routine show says what to do)");
  expect(said[0]).not.toContain("a secret");
  said.length = 0;
  await runRoutines(paths, "routine", ["show", "work", "bus-tickets"], {});
  expect(said).toContain("# needs attention: scouts may not use alsa");
  f.allowed.add("alsa");
  said.length = 0;
  await runRoutines(paths, "routine", ["list", "work"], {});
  expect(said[0]).toEndWith("runs: 0");
});
