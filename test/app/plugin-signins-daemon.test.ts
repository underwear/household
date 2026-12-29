import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { waitFor } from "../helpers";
import { CODE, FIXTURE_FACTS, folderOf, pair } from "./signin-kit";
import { apiSignin, botOn, keyView, FIXTURE, gatewayToken, householdFixture, renew, signerState, signinDaemon, tokenOf, verify } from "./signin-daemon-kit";

/*
 * P6.8a through the daemon (p68-design.md §4, §8): the signer's `fixture-signin` as a key source whose sign-ins core
 * stores, over real config, SQLite, plugin host, gateway and API, with a fake VM. Each test names the matrix row it
 * covers.
 */

const MARKER = (account: string) => `${FIXTURE_FACTS.marker.prefix}${account}`;
const storeRoot = (f: Awaited<ReturnType<typeof householdFixture>>) => join(dirname(f.paths.configFile), FIXTURE_FACTS.folder);

test("a sign-in through the API adds the key (marker, fixed note); a bot on it gets the token at the gateway; the owner sees the checked email and org, the log never does", async () => {
  const f = await householdFixture();
  const state = signerState();
  const daemon = await signinDaemon(f, state);
  try {
    const answer = await apiSignin(f, "sub");
    expect(answer.status).toBe(201);
    const key = (await f.config.load()).keys.find((each) => each.name === "sub");
    expect(key).toMatchObject({ provider: "anthropic", value: MARKER("org-a"), note: "Fixture sign-in" });
    const files = folderOf(storeRoot(f), "sub");
    expect(Object.keys(files).sort()).toEqual(["account.json", "credentials.json"]);
    await botOn(f, "sub");
    await waitFor(() => gatewayToken(f, "sub") === tokenOf(files["credentials.json"]!), 5000);
    const view = await keyView(f, "sub");
    expect(view).toMatchObject({ source: "fixture-signin", note: "Fixture sign-in", signin: { email: "owner@example.org", orgName: "Example Org" } });
    const log = f.lines.join("\n");
    for (const text of ["owner@example.org", "Example Org", CODE, tokenOf(files["credentials.json"]!)]) expect(log).not.toContain(text);
  } finally { await daemon.stop(); }
}, 60_000);
