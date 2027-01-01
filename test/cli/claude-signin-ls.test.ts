// `house ls` says what the admin's Keys page says of a Claude sign-in (P6.8b, m7, M4): whose it is and until when, or why
// its token is withheld with the repair; an older release's generated note as the fixed note; never an email it can't
// check, and with Household stopped only what household.yaml holds.
import { expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { signinWords } from "../../src/cli/commands";
import { credentials, ORG, seedLegacyPair } from "../plugins/claude-signin-kit";
import { householdFixture } from "../app/household-fixture";

const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");

test("a sign-in's words: whose and until when, or why withheld with its repair", () => {
  const now = Date.parse("2027-01-10T08:00:00Z");
  const base = { email: "owner@example.org", orgName: "Example Org", subscriptionType: "max", expiresAt: now + 3_600_000, endsAt: now + 10 * 86_400_000, renewedAt: null, withheld: null, problem: null } as const;
  expect(signinWords(base, now)).toStartWith("signed in: owner@example.org · Example Org · max, token until ");
  expect(signinWords({ ...base, endsAt: now - 1 }, now)).toEndWith("its sign-in has ended: sign in again");
  expect(signinWords({ ...base, withheld: "mismatch", problem: "its sign-in data doesn't match the key: sign in again (x)" }, now)).toBe("! its sign-in data doesn't match the key: sign in again (x)");
  // In English, its date and zone (QA m6): «sign in again by 20 Jan 2027» (a day in the CLI's zone, never «2027-01-20»).
  expect(signinWords(base, now)).toMatch(/, sign in again by \d{1,2} Jan 2027$/);
  // A finite expiry past what a Date holds (GPT 6): `house ls` still lists it, with the fallback, never a RangeError.
  expect(signinWords({ ...base, expiresAt: 8_640_000_000_000_001, endsAt: null }, now)).toBe("signed in: owner@example.org · Example Org · max, token until an unknown time");
});

test("house ls with Household running: a v0.26 key's generated note shows as the fixed note, its sign-in's line from the daemon; a mismatched one says why", async () => {
  const f = await householdFixture();
  seedLegacyPair(dirname(f.paths.configFile), "good", credentials(Date.now() + 6 * 3_600_000, { refreshTokenExpiresAt: Date.now() + 20 * 86_400_000 }));
  seedLegacyPair(dirname(f.paths.configFile), "mixed", credentials(Date.now() + 6 * 3_600_000), { orgId: "org-other-2222" });
  await f.config.addKey("good", { provider: "anthropic", value: `claude-signin:${ORG}`, note: "Claude sign-in: owner@example.org · Example Org" });
  await f.config.addKey("mixed", { provider: "anthropic", value: `claude-signin:${ORG}` });
  const ls = async () => {
    const proc = Bun.spawn([process.execPath, cli, "ls"], { env: { ...process.env, HOUSEHOLD_CONFIG_DIR: dirname(f.paths.configFile), HOUSEHOLD_STATE_DIR: f.paths.stateDir }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect([code, err]).toEqual([0, ""]);
    return out.split("\n");
  };
  // Stopped: household.yaml alone, the note shown as the fixed one.
  const stopped = await ls();
  expect(stopped.find((line) => line.startsWith("key good "))).toContain("(Claude sign-in)");
  expect(stopped.join("\n")).not.toContain("owner@example.org");
  const daemon = await f.start();
  try {
    const lines = await ls();
    expect(lines.find((line) => line.startsWith("key good "))).toContain("signed in: owner@example.org · Example Org · max, token until ");
    expect(lines.find((line) => line.startsWith("key mixed "))).toContain("! its sign-in data doesn't match the key: sign in again (house key signin claude-signin mixed, or Sign in again in the admin)");
  } finally { await daemon.stop(); }
}, 60_000);
