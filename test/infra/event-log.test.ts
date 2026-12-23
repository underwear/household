import { expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { EventLog, formatEvent } from "../../src/infra/event-log";
import { tempDir } from "../helpers";

test("untrusted proxy fields cannot inject terminal escapes or fake lines", () => {
  const line = formatEvent({
    type: "proxy",
    kind: "connect",
    ts: "2026-11-02T10:00:00.000Z",
    verdict: "DENY",
    source: "172.20.0.3",
    method: "CONNECT",
    target: "x\u001b[2J\n10:00:00 ALLOW house 'work'\u009b",
    reason: "bad",
  });
  expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  expect(line).toContain("x\\x1b[2J\\x0a10:00:00 ALLOW house 'work'\\x9b");
});

test("agent events read as one short line per event", () => {
  const line = formatEvent({
    type: "agent",
    ts: "2026-11-02T10:00:00.000Z",
    house: "work",
    pet: "sibling",
    event: { kind: "turn-finished", text: `Hi!\n\nSecond paragraph \u001b[31m${"x".repeat(400)}` },
  });
  expect(line).toMatch(/^\d\d:\d\d:\d\d BOT   work\/sibling answer: Hi! Second paragraph \\x1b\[31mx+…$/);
  expect(line.length).toBeLessThan(350);
});

test("tool names are cut to one line too, and bidi or zero-width characters show as escapes", () => {
  const line = formatEvent({
    type: "agent",
    ts: "2026-11-02T10:00:00.000Z",
    house: "work",
    pet: "sibling",
    event: { kind: "tool-started", tool: `Bash\n10:00:00 PET   work/other${"x".repeat(400)}`, summary: "ls \u202egnp.exe\u200b" },
  });
  expect(line).not.toMatch(/[\n\u202e\u200b]/);
  expect(line).toContain("tool Bash 10:00:00 PET");
  expect(line).toContain("ls \\u{202e}gnp.exe\\u{200b}");
  expect(line.length).toBeLessThan(400);
});

test("an error written without holding up the caller lands in the file with the others, and rotation still counts it", async () => {
  const path = join(tempDir(), "events.jsonl");
  const printed: string[] = [];
  const log = new EventLog(path, (line) => printed.push(line), { maxBytes: 300, keep: 1 });
  log.error("first, written at once");
  await log.errorAsync("second, written later");
  await log.errorAsync("third, past the size: the file rotates first");
  const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line).message);
  expect([...lines(`${path}.1`), ...lines(path)]).toEqual(["first, written at once", "second, written later", "third, past the size: the file rotates first"]);
  expect(lines(path)).toEqual(["third, past the size: the file rotates first"]);
  expect(printed).toHaveLength(3);
});

test("information written without holding up the caller is information: no problem line", async () => {
  const path = join(tempDir(), "events.jsonl");
  const log = new EventLog(path, () => {});
  await log.infoAsync("a refusal, said as it came");
  await log.errorAsync("a problem");
  expect(readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line).level)).toEqual(["info", "error"]);
});

test("the event log's files are its owner's alone (0600): made so, an older one tightened as it opens, a rotated one too", async () => {
  const umask = process.umask(0o022);
  try {
    const path = join(tempDir(), "events.jsonl");
    const mode = (file: string) => statSync(file).mode & 0o777;
    const log = new EventLog(path, () => {}, { maxBytes: 200, keep: 2 });
    log.info("first");
    expect(mode(path)).toBe(0o600);
    for (let n = 0; n < 5; n++) log.info(`line ${n} ${"x".repeat(60)}`);
    await log.infoAsync("async line");
    expect([mode(path), mode(`${path}.1`)]).toEqual([0o600, 0o600]);
    // Ones an older Household made readable by others, its old generations too: tightened at the next start.
    chmodSync(path, 0o644);
    chmodSync(`${path}.1`, 0o644);
    new EventLog(path, () => {}, { maxBytes: 200, keep: 2 }).info("again");
    expect([mode(path), mode(`${path}.1`)]).toEqual([0o600, 0o600]);
  } finally { process.umask(umask); }
});
