import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** A process whose log always throws, so every line falls back to stderr; its stderr as `redirect` sets it up. */
async function run(redirect: string) {
  const dir = mkdtempSync(join(tmpdir(), "quietly-")), script = join(dir, "run.ts");
  writeFileSync(script, `import { quietly } from ${JSON.stringify(resolve(import.meta.dir, "../../src/app/quietly.ts"))};
await new Promise((done) => setTimeout(done, 200));
for (let i = 0; i < 50; i++) quietly(() => { throw new Error("event log unwritable"); }, "scout work/x: its card could not be updated " + "-".repeat(2000));
await new Promise((done) => setTimeout(done, 200));
`);
  try {
    const proc = Bun.spawn(["bash", "-c", `set -o pipefail; "${process.execPath}" "${script}" ${redirect}`], { stdout: "pipe", stderr: "pipe" });
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return { code, out };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("with the log down, a line reaches stderr", async () => {
  const { code, out } = await run("2>&1 >/dev/null");
  expect(code).toBe(0);
  expect(out).toContain("scout work/x: its card could not be updated");
});
test("with the log down and stderr's pipe closed (EPIPE), or stderr closed, the process still exits 0", async () => {
  expect((await run("2>&1 >/dev/null | true")).code).toBe(0);
  expect((await run("2>&-")).code).toBe(0);
});
