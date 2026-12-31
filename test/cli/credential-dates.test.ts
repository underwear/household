// The CLI lists keys and secrets with when each was added and replaced, as the admin does: from the same API fields.
import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { householdFixture } from "../app/household-fixture";
import { dayWords } from "../../src/core/when";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
// The CLI writes days in its machine's time zone; `bun test` runs this file in UTC whatever TZ the machine has, so a
// child left on the machine's zone disagrees with it near midnight. The CLI gets a zone of its own, far from UTC (+14),
// and the test reads the days in that same zone.
const zone = "Pacific/Kiritimati";

test("house ls shows when each key and secret was added and replaced: the API's createdAt and updatedAt; none while Household is stopped", async () => {
  const f = await householdFixture();
  const ls = async () => {
    const proc = Bun.spawn([process.execPath, cli, "ls"], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(f.paths.configFile), HOUSEHOLD_STATE_DIR: f.paths.stateDir, TZ: zone }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([code, err]).toEqual([0, ""]);
    return out.split("\n");
  };
  const daemon = await f.start();
  try {
    expect((await f.api("POST", "/api/houses/work/secrets", { name: "github", value: "ghp_dates-test-value-0123456789", hosts: ["api.github.com"], env: "GITHUB_TOKEN" }))?.status).toBe(201);
    expect((await f.api("PATCH", "/api/keys/fake", { value: "sk-ant-api03-fixture-key-replaced" }))?.status).toBe(200);
    const keys = (await f.api("GET", "/api/keys"))!.body as { name: string; createdAt: number | null; updatedAt: number | null }[];
    const secrets = (await f.api("GET", "/api/houses/work/secrets"))!.body as { name: string; createdAt: number | null; updatedAt: number | null }[];
    const day = (at: number | null) => dayWords(at!, zone); // in English, «3 Dec 2026» (QA m6)
    const key = keys.find((each) => each.name === "fake")!, secret = secrets.find((each) => each.name === "github")!;
    // The key was there before Household first looked: when it was added is not known, when it was replaced is.
    expect([key.createdAt, typeof key.updatedAt]).toEqual([null, "number"]);
    expect(typeof secret.createdAt).toBe("number");
    const lines = await ls();
    expect(lines.find((line) => line.startsWith("key fake "))).toContain(`  replaced ${day(key.updatedAt)}`);
    expect(lines.find((line) => line.startsWith("key fake "))).not.toContain("added");
    expect(lines.find((line) => line.startsWith("secret work/github "))).toContain(`  added ${day(secret.createdAt)}`);
  } finally {
    await daemon.stop();
  }
  const stopped = await ls();
  expect(stopped.find((line) => line.startsWith("secret work/github "))).not.toContain("added");
});

test("house ls lists all the same when Household stops while it gives the dates: without them, exit 0", async () => {
  const { createServer } = await import("node:net");
  const { writeFileSync } = await import("node:fs");
  const { CONFIG_VERSION } = await import("../../src/infra/config-migrations");
  const { resolvePaths } = await import("../../src/infra/paths");
  const { tempDir } = await import("../helpers");
  const dirs = { HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() };
  writeFileSync(join(dirs.HOUSEHOLD_CONFIG_DIR, "household.yaml"), `version: ${CONFIG_VERSION}\nkeys:\n  claude: {provider: anthropic, value: sk-ant-oat01-ls-drop-value-0123456789abcd}\nhouses:\n  work:\n    network: {allow: []}\n`);
  // A service that takes the request, then goes: the connection closes under the CLI.
  const server = createServer((socket) => socket.once("data", () => socket.destroy()));
  await new Promise<void>((done) => server.listen(resolvePaths(dirs).socket, done));
  try {
    const proc = Bun.spawn([process.execPath, cli, "ls"], { env: { ...process.env, ...dirs }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([code, err]).toEqual([0, ""]);
    expect(out).toContain("key claude  anthropic");
    expect(out).not.toContain("added");
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
});
