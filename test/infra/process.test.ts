import { expect, test } from "bun:test";
import { collectCommand, runCommand } from "../../src/infra/process";

// The shell is given a second to start and print (a busy machine can take a good part of one); the descendant
// holds the pipes for 12 s, past the 10 s bound, so a wait for it is told apart from the deadline without a tight
// clock (and is left behind for no longer).
test("command deadlines include output inherited by descendants after a successful parent exit", async () => {
  const start = Date.now();
  const result = await runCommand(["sh", "-c", "sleep 12 & printf 'parent output'; printf 'parent error' >&2"], { timeoutMs: 1000 });
  expect(result).toEqual({ ok: false, stdout: "parent output", stderr: "parent error" });
  expect(Date.now() - start).toBeLessThan(10_000);
}, 15_000);

test("cancellation releases inherited pipes even when the parent has already exited", async () => {
  const controller = new AbortController();
  const start = Date.now();
  const result = runCommand(["sh", "-c", "sleep 12 & printf parent"], { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    expect(await result).toEqual({ ok: false, stdout: "parent", stderr: "cancelled" });
    expect(Date.now() - start).toBeLessThan(10_000);
  } finally { clearTimeout(timer); }
}, 15_000);

test("the process deadline also kills a parent that is still running", async () => {
  const result = await runCommand(["sh", "-c", "printf started; exec sleep 30"], { timeoutMs: 1000 });
  expect(result).toEqual({ ok: false, stdout: "started", stderr: "timed out after 1000 ms" });
});

test("raw command capture preserves whitespace and UTF-8 while runCommand trims it", async () => {
  const command = ["sh", "-c", "printf '  привет\\n'; printf ' error\\n' >&2"];
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  expect(await collectCommand(child, { timeoutMs: 1000 })).toEqual({ ok: true, stdout: "  привет\n", stderr: " error\n", code: 0 });
  expect(await runCommand(command)).toEqual({ ok: true, stdout: "привет", stderr: "error" });
  expect(await runCommand(["sh", "-c", "printf failed >&2; exit 7"])).toEqual({ ok: false, stdout: "", stderr: "failed" });
});

/** A fake child whose streams give `chunks` (bytes), exiting 0. */
function child(stdout: Uint8Array[], stderr: Uint8Array[] = []) {
  const stream = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  let killed = false;
  return { proc: { stdout: stream(stdout), stderr: stream(stderr), exited: Promise.resolve(0), kill: () => { killed = true; } }, killed: () => killed };
}
const bytes = (text: string) => new TextEncoder().encode(text);

test("M7: with a byte limit, output past it fails with nothing kept, counted before decoding, on either stream", async () => {
  expect(await collectCommand(child([bytes("abcd"), bytes("efgh")]).proc, { maxBytes: 8 })).toEqual({ ok: true, stdout: "abcdefgh", stderr: "", code: 0 });
  const over = child([bytes("abcd"), bytes("efghi")]);
  expect(await collectCommand(over.proc, { maxBytes: 8 })).toMatchObject({ ok: false, stdout: "", refused: "size" });
  expect(over.killed()).toBe(true);
  expect(await collectCommand(child([bytes("ok")], [bytes("x".repeat(9))]).proc, { maxBytes: 8 })).toMatchObject({ ok: false, stdout: "", refused: "size" });
});

test("M7: strict output must be UTF-8 (a character split across chunks is fine); a BOM is kept, never stripped", async () => {
  const euro = bytes("€");
  expect(await collectCommand(child([euro.slice(0, 1), euro.slice(1)]).proc, { strict: true })).toMatchObject({ ok: true, stdout: "€" });
  expect(await collectCommand(child([new Uint8Array([0x7b, 0xff, 0x7d])]).proc, { strict: true })).toMatchObject({ ok: false, stdout: "", refused: "encoding" });
  expect(await collectCommand(child([euro.slice(0, 2)]).proc, { strict: true })).toMatchObject({ ok: false, refused: "encoding" });
  expect((await collectCommand(child([new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0x7d])]).proc, { strict: true })).stdout).toBe("\uFEFF{}");
  // Without strict, as before: lossy.
  expect((await collectCommand(child([new Uint8Array([0x7b, 0xff, 0x7d])]).proc, {})).ok).toBe(true);
});

test("review H1: msb's own stderr has its own, larger bound: it never kills a command whose stdout is capped small", async () => {
  const noisy = child([bytes("done\n")], [bytes("w".repeat(4096))]);
  expect(await collectCommand(noisy.proc, { maxBytes: 256, maxStderrBytes: 65_536, strict: true })).toMatchObject({ ok: true, stdout: "done\n" });
  expect(await collectCommand(child([bytes("x".repeat(300))]).proc, { maxBytes: 256, maxStderrBytes: 65_536 })).toMatchObject({ ok: false, refused: "size" });
});
