import { expect, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

/** The CLI against a fake daemon whose `/api` answers `answer(call)`; every call it got, in order. */
async function house(args: string[], answer?: (call: ApiCall) => { status: number; body: unknown }) {
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  const calls: ApiCall[] = [];
  const control = answer ? await serveControl(resolvePaths(dirs).socket, { "/api": async (body) => { calls.push(body as ApiCall); return answer(body as ApiCall); } }) : undefined;
  try {
    const proc = Bun.spawn([process.execPath, cli, ...args], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, out: out + err, calls };
  } finally {
    await control?.stop();
  }
}

test("`house bot remove` asks the daemon's API, never edits the config itself, and says when its VM could not be deleted yet", async () => {
  const done = await house(["bot", "remove", "work", "chair"], () => ({ status: 200, body: {} }));
  expect(done.calls).toEqual([{ method: "DELETE", path: "/api/houses/work/pets/chair" }]);
  expect(done.out).toBe("bot 'chair' removed from workspace 'work' (its files stay on disk)\n");
  const waiting = await house(["bot", "rm", "work", "chair"], () => ({ status: 200, body: { deleting: ["chair"] } }));
  expect(waiting.out).toContain("chair: VM not deleted yet; each reload tries again");
  const refused = await house(["bot", "rm", "work", "nobody"], () => ({ status: 404, body: { error: "workspace 'work' has no bot 'nobody'" } }));
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("workspace 'work' has no bot 'nobody'");
  const down = await house(["bot", "rm", "work", "chair"]);
  expect(down.code).toBe(1);
  expect(down.out).toContain("daemon not running");
});

test("`house kept rm` deletes the kept VM as listed now, by its identity", async () => {
  const kept = [{ house: "work", pet: "desk", state: "stopped", vm: "id:d" }];
  const run = await house(["kept", "rm", "work", "desk"], (call) => ({ status: 200, body: call.method === "GET" ? kept : {} }));
  expect(run.calls).toEqual([{ method: "GET", path: "/api/kept-vms" }, { method: "DELETE", path: "/api/kept-vms/work/desk?vm=id%3Ad&action=delete" }]);
  expect(run.out).toBe("the VM of work/desk: deletion asked\n");
  const listed = await house(["kept"], () => ({ status: 200, body: kept }));
  expect(listed.out).toContain("bot work/desk: stopped, not in the config");
  const none = await house(["kept", "rm", "work", "chair"], () => ({ status: 200, body: kept }));
  expect(none.code).toBe(1);
  expect(none.out).toContain("no kept VM of work/chair");
});

test("`house kept retry` and `house kept rm` act on a deletion recorded for the VM listed: retry it, or forget one set aside", async () => {
  const kept = [{ house: "work", pet: "sibling", state: "placed", vm: "id:old", deletion: { state: "needs-owner", note: "the config changed since" } }];
  const retried = await house(["kept", "retry", "work", "sibling"], (call) => ({ status: 200, body: call.method === "GET" ? kept : { deleting: ["sibling"] } }));
  expect(retried.calls.at(-1)).toEqual({ method: "DELETE", path: "/api/kept-vms/work/sibling?vm=id%3Aold&action=retry" });
  expect(retried.out).toContain("sibling: VM not deleted yet");
  const forgotten = await house(["kept", "rm", "work", "sibling"], (call) => ({ status: 200, body: call.method === "GET" ? kept : {} }));
  expect(forgotten.calls.at(-1)).toEqual({ method: "DELETE", path: "/api/kept-vms/work/sibling?vm=id%3Aold&action=forget" });
  expect(forgotten.out).toContain("the record of work/sibling is forgotten; nothing was deleted");
});
