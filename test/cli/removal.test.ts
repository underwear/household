import { expect, test } from "bun:test";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { serveControl } from "../../src/infra/control-socket";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { filesChoice, type Asking } from "../../src/cli/commands";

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

test("`house bot remove` asks the daemon's API with the owner's choice for its files, never edits the config itself, and says when its VM could not be deleted yet", async () => {
  const done = await house(["bot", "remove", "work", "chair", "--keep-files"], () => ({ status: 200, body: {} }));
  expect(done.calls).toEqual([{ method: "DELETE", path: "/api/houses/work/pets/chair?files=keep" }]);
  expect(done.out).toBe("bot 'chair' removed from workspace 'work'\n");
  const archived = await house(["bot", "remove", "work", "chair", "--keep-files"], () => ({ status: 200, body: { outcomes: [{ pet: "chair", vm: "deleted", disk: "deleted", files: "archived", archive: "/state/homes/archived/work/chair-20261219T084218Z" }] } }));
  expect(archived.out).toContain("work/chair: its VM was deleted, its Docker disk deleted; its home folder and memory are archived in /state/homes/archived/work/chair-20261219T084218Z");
  const deleted = await house(["bot", "rm", "work", "chair", "--delete-files"], () => ({ status: 200, body: {} }));
  expect(deleted.calls).toEqual([{ method: "DELETE", path: "/api/houses/work/pets/chair?files=delete" }]);
  const waiting = await house(["bot", "rm", "work", "chair", "--delete-files"], () => ({ status: 200, body: { deleting: ["chair"] } }));
  expect(waiting.out).toContain("chair: VM not deleted yet; each reload tries again");
  const refused = await house(["bot", "rm", "work", "nobody", "--keep-files"], () => ({ status: 404, body: { error: "workspace 'work' has no bot 'nobody'" } }));
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("workspace 'work' has no bot 'nobody'");
  const down = await house(["bot", "rm", "work", "chair", "--keep-files"]);
  expect(down.code).toBe(1);
  expect(down.out).toContain("daemon not running");
});

test("deleting a bot or a workspace without --keep-files or --delete-files, not on a terminal: refused, nothing asked of the daemon", async () => {
  for (const args of [["bot", "rm", "work", "chair"], ["workspace", "delete", "work"]]) {
    const run = await house(args, () => ({ status: 200, body: {} }));
    expect(run.code).toBe(2);
    expect(run.calls).toEqual([]);
    expect(run.out).toContain("files: pass --keep-files (home folder archived, with its memory) or --delete-files");
  }
  const both = await house(["bot", "rm", "work", "chair", "--keep-files", "--delete-files"], () => ({ status: 200, body: {} }));
  expect(both.code).toBe(2);
  expect(both.calls).toEqual([]);
  expect(both.out).toContain("--keep-files or --delete-files, not both");
});

test("on a terminal, the choice is asked: keeping the files is the default answer; anything but keep or delete removes nothing", async () => {
  const asked: string[] = [];
  const terminal = (answer: string): Asking => ({ interactive: true, ask: async (question) => { asked.push(question); return answer; } });
  expect(await filesChoice({}, "its", terminal(""))).toBe("keep");
  expect(await filesChoice({}, "its", terminal("Keep"))).toBe("keep");
  expect(await filesChoice({}, "its", terminal(" d "))).toBe("delete");
  expect(await filesChoice({}, "its", terminal("delete"))).toBe("delete");
  await expect(filesChoice({}, "its", terminal("y"))).rejects.toThrow("nothing was removed: answer keep or delete");
  expect(asked[0]).toContain("[K]eep/[d]elete");
  // A flag given is the answer: nothing is asked.
  expect(await filesChoice({ "delete-files": true }, "its", terminal("keep"))).toBe("delete");
  expect(asked).toHaveLength(5);
  await expect(filesChoice({}, "its", { interactive: false, ask: async () => "keep" })).rejects.toThrow("pass --keep-files");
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

test("the service stopping while it handles a command is said in a line, exit 1, never a stack trace", async () => {
  const { createServer } = await import("node:net");
  for (const cut of ["before the answer", "halfway through the answer"]) {
    const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
    // A service that takes the request, then goes (killed): the connection closes under the CLI.
    const server = createServer((socket) => socket.once("data", () => {
      if (cut !== "before the answer") socket.write("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 200\r\n\r\n{\"result\":");
      socket.destroy();
    }));
    await new Promise<void>((done) => server.listen(resolvePaths(dirs).socket, done));
    try {
      const proc = Bun.spawn([process.execPath, cli, "bot", "rm", "work", "chair", "--delete-files"], { env: { ...process.env, ...dirs }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect([cut, code]).toEqual([cut, 1]);
      expect(out).toBe("");
      expect(err).toBe("the Household service stopped while it was handling this command, before it answered: part of it may be done; check `house status`\n");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  }
});
