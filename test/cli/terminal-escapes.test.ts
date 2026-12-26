import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { runMore } from "../../src/cli/commands";
import { inline, jsonText } from "../../src/cli/print";
import { runScouts } from "../../src/cli/scouts";
import { printableLines, printableText } from "../../src/infra/event-log";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

/*
 * What a bot, its VM or a scout writes reaches the owner's terminal only with its controls made visible: no cursor
 * move or line erase (ESC/CSI, and the 8-bit CSI), no OSC 52 clipboard write, no CR, DEL or BS rewriting a line.
 * Every command that prints such text is run here against a daemon that answers it with them.
 */

/** ESC CSI cursor-up and erase-line, an OSC 52 clipboard write ended by BEL, the 8-bit CSI, CR, DEL, BS; a tab kept. */
const HOSTILE = "ok\x1b[2A\x1b[2Kforged\x1b]52;c;cHduZWQ=\x07 \x9b31mred\rover\x7fdel\bbs\tTab";
/** What no output may carry: every C0 control but the line break and the tab, DEL and every C1 control. */
const RAW = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  process.exitCode = 0;
});

/** A daemon answering every `/api` GET by `answer(path)` (a 500 when it gives none); and all that is printed, caught. */
async function daemon(answer: (path: string) => unknown) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock"), eventLog: join(dir, "events.jsonl") } as Paths;
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const { path } = body as ApiCall;
      const found = answer(path);
      return found === undefined ? { status: 500, body: { error: `stop ${HOSTILE}` } } : { status: 200, body: found };
    },
  });
  stops.push(control.stop);
  const printed: string[] = [];
  const catching = (text: unknown) => void printed.push(String(text ?? ""));
  const spies = [
    spyOn(console, "log").mockImplementation(catching),
    spyOn(console, "error").mockImplementation(catching),
    spyOn(console, "warn").mockImplementation(catching),
    spyOn(process.stdout, "write").mockImplementation((text) => (catching(text), true)),
  ];
  stops.push(async () => spies.forEach((spy) => spy.mockRestore()));
  return { paths, printed };
}

const run = { id: "r1", scout: "dev", capabilities: [], parent: "bot", task: HOSTILE, status: "done", steps: 1, createdAt: "2026-12-01T00:00:00Z", tools: {}, files: [], secretRequests: [], networkRequests: [], report: HOSTILE, setupFailure: HOSTILE };
const capability = { name: "media", description: HOSTILE, install: HOSTILE, network: { any: true, allow: [] }, keys: [], kind: "tool", usedBy: [], keyVariables: [], lastTest: { at: 0, ok: false, seconds: 1, output: HOSTILE }, testing: false };

function answers(path: string): unknown {
  const bot = "/api/houses/work/pets/bot";
  if (path.startsWith(`${bot}/logs?`)) return path.includes("after=") ? undefined : { source: "setup", text: HOSTILE, cursor: "1:1", missing: false };
  if (path === `${bot}/terminal`) return { text: HOSTILE };
  if (path === `${bot}/instructions`) return { content: HOSTILE, revision: "r1" };
  if (path === `${bot}/environment`) return { setup: HOSTILE, onStart: HOSTILE, lastRun: null, onStartLastRun: null };
  if (path === `${bot}/plugins/memory/entries/k`) return { key: "k", value: HOSTILE, revision: 1 };
  if (path.startsWith(`${bot}/plugins/memory/entries?`)) return { entries: [{ key: HOSTILE, excerpt: HOSTILE }] };
  if (path === `${bot}/previews`) return [{ house: "work", pet: "bot", id: "p1", port: 3000, title: HOSTILE, status: "pending", requested_at: "2026-12-01T00:00:00Z" }];
  if (path === `${bot}/plugins/cron/tasks`) return { timezone: "UTC", jobs: [{ id: "t1", state: "active", cron: "* * * * *", name: HOSTILE }], runs: [{ queued: "2026-12-01T00:00:00Z", name: HOSTILE, error: HOSTILE, status: "failed", outcome: { label: HOSTILE, tone: "danger" } }] };
  if (path.startsWith("/api/houses/work/skills/file?")) return { content: HOSTILE, revision: "r1" };
  if (path.startsWith("/api/houses/work/scout-runs/r1/logs?")) return path.includes("after=") ? undefined : { source: "setup", text: HOSTILE, cursor: "1:1", missing: false };
  if (path === "/api/houses/work/scout-runs/r1/screen") return { text: HOSTILE };
  if (path === "/api/houses/work/scout-runs/r1") return run;
  if (path === "/api/houses/work/scouts/dev/instructions") return { content: HOSTILE, revision: "r1" };
  if (path.startsWith("/api/houses/work/capabilities/media/skills/file?")) return { content: HOSTILE, revision: "r1" };
  if (path === "/api/houses/work/capabilities/media") return { capability, history: [{ rev: 1, summary: HOSTILE }], drafts: [] };
  return undefined;
}

test("no command prints a bot's, its VM's or a scout's controls raw: each shows as its code, tabs and line breaks kept", async () => {
  const { paths, printed } = await daemon(answers);
  const commands: [string, () => Promise<unknown>][] = [
    ["house bot logs", () => runMore(paths, "bot", ["logs", "work", "bot"], {})],
    ["house bot screen", () => runMore(paths, "bot", ["screen", "work", "bot"], {})],
    ["house bot env", () => runMore(paths, "bot", ["env", "work", "bot"], {})],
    ["house bot instructions", () => runMore(paths, "bot", ["instructions", "work", "bot"], {})],
    ["house bot memory get", () => runMore(paths, "bot", ["memory", "get", "work", "bot", "k"], {})],
    ["house bot memory", () => runMore(paths, "bot", ["memory", "work", "bot"], {})],
    ["house bot tasks", () => runMore(paths, "bot", ["tasks", "work", "bot"], {})],
    ["house bot previews", () => runMore(paths, "bot", ["previews", "work", "bot"], {})],
    ["house skills cat", () => runMore(paths, "skills", ["cat", "work", "SKILL.md"], {})],
    ["house scout logs", () => runScouts(paths, "scout", ["logs", "work", "r1"], {})],
    ["house scout screen", () => runScouts(paths, "scout", ["screen", "work", "r1"], {})],
    ["house scout status", () => runScouts(paths, "scout", ["status", "work", "r1"], {})],
    ["house scout instructions", () => runScouts(paths, "scout", ["instructions", "work", "dev"], {})],
    ["house capability skills cat", () => runScouts(paths, "capability", ["skills", "cat", "work", "media", "SKILL.md"], {})],
    ["house capability show", () => runScouts(paths, "capability", ["show", "work", "media"], {})],
  ];
  for (const [command, running] of commands) {
    printed.length = 0;
    await running();
    const out = printed.join("");
    expect(out, command).not.toMatch(RAW);
    // Shown, as its code: nothing of it is lost, and nothing of it acts.
    expect(out, command).toContain("ok\\x1b[2A\\x1b[2Kforged\\x1b]52;c;cHduZWQ=\\x07 \\x9b31mred\\x0dover\\x7fdel\\x08bs\tTab");
  }
});

test("--follow and -f of bot and scout logs: every piece read shows its controls as their codes", async () => {
  const { paths, printed } = await daemon(answers);
  // Each follows once (its second read fails, which ends it) at the same time: one wait for both.
  const ended = await Promise.all([
    runMore(paths, "bot", ["logs", "work", "bot"], { follow: true }).catch((error: Error) => error),
    runScouts(paths, "scout", ["logs", "work", "r1"], { follow: true }).catch((error: Error) => error),
  ]);
  expect(ended.every((each) => each instanceof Error)).toBe(true);
  expect(printed.join("")).not.toMatch(RAW);
  expect(printed.filter((each) => each.includes("\\x1b]52;"))).toHaveLength(2);
}, 10_000);

test("--json stays JSON, with the C1 controls and DEL as \\u escapes and the same values: a file's exact content", async () => {
  const { paths, printed } = await daemon(answers);
  await runScouts(paths, "scout", ["screen", "work", "r1"], { json: true });
  const out = printed.join("");
  expect(out).not.toMatch(RAW);
  expect(JSON.parse(out)).toEqual({ text: HOSTILE });
  // house skills cat --json: the file exactly, as capability skills cat --json gives it.
  for (const [command, running] of [
    ["house skills cat --json", () => runMore(paths, "skills", ["cat", "work", "SKILL.md"], { json: true })],
    ["house capability skills cat --json", () => runScouts(paths, "capability", ["skills", "cat", "work", "media", "SKILL.md"], { json: true })],
  ] as const) {
    printed.length = 0;
    await running();
    expect(printed.join(""), command).not.toMatch(RAW);
    expect(JSON.parse(printed.join("")), command).toEqual({ content: HOSTILE, revision: "r1" });
  }
  expect(jsonText({ tag: "a\u202eb\u{e0041}" })).toBe('{\n  "tag": "a\\u202eb\\udb40\\udc41"\n}');
});

test("one scheme: printableText is printableLines with tabs kept and a CRLF as a line break; inline escapes the line break too", () => {
  expect(printableText("a\r\nb\tc\rd\u202e")).toBe("a\nb\tc\\x0dd\\u{202e}");
  expect(printableLines("a\r\nb\tc")).toBe("a\\x0d\nb\\x09c");
  expect(inline("name\nforged line\x1b[8m")).toBe("name\\x0aforged line\\x1b[8m");
  // Escaping twice changes nothing: what is shown carries no control left to escape.
  expect(printableText(printableText(HOSTILE))).toBe(printableText(HOSTILE));
});

test("a zero-width joiner between two pictographs stays (one emoji); anywhere else it shows as its code", () => {
  const family = "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"; // 👨‍👩‍👧
  const heart = "\u2764\ufe0f\u200d\u{1f525}"; // ❤️‍🔥: past the presentation selector
  const tone = "\u{1f9d1}\u{1f3fd}\u200d\u{1f4bb}"; // 🧑🏽‍💻: past the skin tone
  for (const emoji of [family, heart, tone]) {
    expect(printableText(`a ${emoji} b`)).toBe(`a ${emoji} b`);
    expect(inline(emoji)).toBe(emoji);
  }
  // Not between two pictographs: after a letter, before one, at an end, doubled, or after a lone low surrogate.
  expect(printableText("a\u200d\u{1f468}")).toBe("a\\u{200d}\u{1f468}");
  expect(printableText("\u{1f468}\u200db")).toBe("\u{1f468}\\u{200d}b");
  expect(printableText("\u{1f468}\u200d")).toBe("\u{1f468}\\u{200d}");
  expect(printableText("\u200d\u{1f468}")).toBe("\\u{200d}\u{1f468}");
  expect(printableText("\u{1f468}\u200d\u200d\u{1f469}")).toBe("\u{1f468}\\u{200d}\\u{200d}\u{1f469}");
  expect(printableText("\udc68\u200d\u{1f469}")).toBe("\udc68\\u{200d}\u{1f469}");
  // Other format characters beside a pictograph still show: a bidi override, a zero-width space.
  expect(printableText("\u{1f468}\u202e\u{1f469}\u200b")).toBe("\u{1f468}\\u{202e}\u{1f469}\\u{200b}");
});
