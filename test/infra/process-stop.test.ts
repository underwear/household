import { expect, test } from "bun:test";
import { elapsedSeconds, looksLikeHousehold, processIdentity, stopVerified } from "../../src/infra/process-stop";

test("ps's elapsed time, as macOS and Linux write it", () => {
  expect(["00:07", "12:34", "1:02:03", "2-01:00:00", "soon", ""].map(elapsedSeconds)).toEqual([7, 754, 3723, 176400, undefined, undefined]);
});

test("a Household daemon's command line: the release's house start, or a checkout's main.ts start; nothing else", () => {
  expect(looksLikeHousehold("/Users/a/.household/releases/v0.27.0/bin/house start")).toBe(true);
  expect(looksLikeHousehold("/opt/homebrew/bin/bun /Users/a/src/household/src/cli/main.ts start")).toBe(true);
  expect(looksLikeHousehold("/Users/a/.household/bin/house status")).toBe(false);
  expect(looksLikeHousehold("/usr/bin/vim house start")).toBe(false);
  expect(looksLikeHousehold("/bin/sleep 100")).toBe(false);
});

test("a process's identity from ps (the stub's output), its start worked back from its elapsed time", async () => {
  const run = async () => ({ ok: true, stdout: "    01:40 /Users/a/.household/releases/v1/bin/house start", stderr: "" });
  expect(await processIdentity(42, run, () => 1_000_000)).toEqual({ command: "/Users/a/.household/releases/v1/bin/house start", startedAt: 900_000 });
  expect(await processIdentity(42, async () => ({ ok: false, stdout: "", stderr: "" }))).toBeUndefined();
});

test("a verified stop: SIGTERM only to exactly the lock's Household, then a wait for its own stop; never SIGKILL", async () => {
  const started = "2026-12-29T10:00:00.000Z";
  const at = Date.parse(started);
  const house = { command: "/Users/a/.household/releases/v1/bin/house start", startedAt: at + 800 };
  const signals: number[] = [];
  let living = true;
  let clock = 0;
  const base = { pid: 77, started, timeoutMs: 150_000, alive: () => living, signal: (pid: number) => { signals.push(pid); }, now: () => clock };
  // Another program under the pid now, or one started at another time: left alone.
  expect(await stopVerified({ ...base, identity: async () => ({ command: "/usr/bin/python3 x.py", startedAt: at }) })).toBe("pid 77 doesn't look like Household now, so it was left alone");
  expect(await stopVerified({ ...base, identity: async () => ({ ...house, startedAt: at + 3_600_000 }) })).toBe("pid 77 started at another time than the Household its lock names, so it was left alone");
  expect(signals).toEqual([]);
  // That Household: signalled once, and waited for until it is gone.
  const said: string[] = [];
  expect(await stopVerified({ ...base, identity: async () => house, say: (line) => said.push(line), wait: async (ms) => { clock += ms; if (clock >= 20_000) living = false; } })).toBeUndefined();
  expect(signals).toEqual([77]);
  expect(said).toEqual(["Household is still stopping (pid 77, 15 s)…"]);
  // One that doesn't stop in time: said, and not killed.
  living = true; clock = 0;
  expect(await stopVerified({ ...base, identity: async () => house, wait: async (ms) => { clock += ms; } })).toBe("it is still stopping after 150 s");
  expect(signals).toEqual([77, 77]);
  // Gone already: nothing to do.
  living = false;
  expect(await stopVerified({ ...base, identity: async () => house })).toBeUndefined();
});
