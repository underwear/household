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
