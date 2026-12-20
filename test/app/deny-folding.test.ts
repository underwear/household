import { afterEach, expect, test } from "bun:test";
import { DenyFolding } from "../../src/app/deny-folding";
import { logLine } from "../../src/app/household-log";
import { formatEvent } from "../../src/infra/event-log";
import type { ConnectLogEntry, ProxyLogEntry } from "../../src/infra/proxy-server";

const deny = (fields: Partial<ConnectLogEntry> = {}): ConnectLogEntry => ({
  kind: "connect", ts: "2026-11-06T16:00:00.000Z", verdict: "DENY", subject: { kind: "house", name: "work" }, pet: "owl",
  source: "10.0.0.2", method: "CONNECT", target: "chatgpt.com:443", reason: "not allowed", policy: true, ...fields,
});
const at = (minutes: number) => new Date(Date.parse("2026-11-06T16:00:00.000Z") + minutes * 60_000).toISOString();

const foldings: DenyFolding[] = [];
afterEach(() => { for (const folding of foldings.splice(0)) folding.stop(); });
/** A folding on a clock the test moves (`clock.now`, ms since 16:00), with what it wrote. */
function setup(options = { windowMs: 10 * 60_000, keys: 10_000 }) {
  const written: ProxyLogEntry[] = [];
  const clock = { now: 0 };
  const folding = new DenyFolding((entry) => written.push(entry), options, () => Date.parse("2026-11-06T16:00:00.000Z") + clock.now);
  foldings.push(folding);
  return { folding, written, clock };
}

test("a bot's repeats of one policy deny are one line with their count and how long they went on; others are written as they come", () => {
  const { folding, written, clock } = setup();
  for (let i = 0; i < 130; i++) folding.log(deny({ source: `10.0.0.2:${40000 + i}`, ts: at(i * 3 / 60) })); // 130 over 6.45 min
  folding.log(deny({ pet: "cat" })); // another bot
  folding.log(deny({ target: "example.com:443" })); // another host
  folding.log(deny({ reason: "another rule" })); // another reason
  const allowed: ProxyLogEntry = { ...deny(), verdict: "ALLOW" };
  folding.log(allowed);
  folding.log(allowed);
  expect(written).toHaveLength(6); // each deny's first, and every allow
  clock.now = 9 * 60_000;
  folding.expire();
  expect(written).toHaveLength(6); // its window is not over yet
  clock.now = 10 * 60_000;
  folding.expire(); // the sweep
  expect(written).toHaveLength(7);
  const folded = written.at(-1)!;
  expect(folded).toMatchObject({ kind: "connect", verdict: "DENY", pet: "owl", target: "chatgpt.com:443", repeated: { count: 129, since: at(0), last: at(129 * 3 / 60) } });
  expect(logLine({ type: "proxy", ...folded })).toMatchObject({ level: "warn", pet: "owl", text: "deny chatgpt.com:443 ×129 more in 6 min — not allowed" });
  expect(formatEvent({ type: "proxy", ...folded })).toContain("chatgpt.com:443 ×129 more in 6 min (not allowed)");
  // The window is over: the next one is written again, and counts start anew.
  folding.log(deny());
  expect(written).toHaveLength(8);
  expect(written.at(-1)).not.toHaveProperty("repeated");
});

test("a window that is over closes when the same deny comes again, without waiting for the sweep; short repeats say seconds", () => {
  const { folding, written, clock } = setup();
  folding.log(deny());
  folding.log(deny({ ts: "2026-11-06T16:00:20.000Z" }));
  clock.now = 11 * 60_000;
  folding.log(deny({ ts: at(11) }));
  expect(written.map((entry) => entry.kind === "connect" && entry.repeated?.count)).toEqual([undefined, 1, undefined]);
  expect(logLine({ type: "proxy", ...written[1]! })!.text).toBe("deny chatgpt.com:443 ×1 more in 20 s — not allowed");
});

test("only a bot's policy denies fold: unknown callers, revocations, gateway faults and scouts are a line each", () => {
  const { folding, written } = setup();
  const each = [
    deny({ policy: undefined, pet: undefined, subject: undefined, reason: "10.0.0.9 is not a known bot" }),
    deny({ policy: undefined, reason: "the caller's capability was revoked" }),
    deny({ policy: undefined, reason: "credential interception is not available on this gateway" }),
    deny({ subject: { kind: "agent", house: "run-1", pet: "owl", role: "scout" }, target: "[scout network activity]", reason: undefined }),
  ];
  for (const entry of each) for (let i = 0; i < 3; i++) folding.log(entry);
  expect(written).toHaveLength(12);
  folding.stop();
  expect(written).toHaveLength(12);
});

test("the table is bounded: past it, new denies are written unfolded; stopping writes the counts so far", () => {
  const { folding, written } = setup({ windowMs: 60_000, keys: 2 });
  for (const target of ["a.example:443", "b.example:443", "c.example:443"]) for (let i = 0; i < 3; i++) folding.log(deny({ target }));
  expect(written.map((entry) => entry.target)).toEqual(["a.example:443", "b.example:443", "c.example:443", "c.example:443", "c.example:443"]);
  folding.stop();
  expect(written.slice(5).map((entry) => [entry.target, entry.kind === "connect" ? entry.repeated?.count : undefined])).toEqual([["a.example:443", 2], ["b.example:443", 2]]);
  folding.stop();
  expect(written).toHaveLength(7);
});
