import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { configCheck, knownChannelKinds } from "../../src/app/kinds";
import { knownAgents, reservedEnvOf } from "../../src/app/agents";
import { runScouts } from "../../src/cli/scouts";
import { ConfigStore } from "../../src/infra/config-store";
import { resolvePaths } from "../../src/infra/paths";
import { tempDir } from "../helpers";
import { daemonWithRoutes } from "./daemon-with-routes";

/*
 * `house features` against the real routes and config store (`daemonWithRoutes`): what an edit of who can open preview
 * links leaves in household.yaml (P5.10 re-review). Only the switches asked for are written: an address-only edit writes
 * none, so a switch read back at its default stays unset, and no first scouts' setup runs from merely reading `scouts`.
 */

const stops: (() => Promise<void>)[] = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function setup() {
  const paths = resolvePaths({ HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: tempDir() });
  // Scouts on, with no scouts or capabilities yet; no other switch set.
  writeFileSync(paths.configFile, "houses:\n  work:\n    network:\n      allow: []\n    features:\n      scouts: true # mine\n");
  const config = new ConfigStore(paths.configFile, knownChannelKinds, reservedEnvOf(), configCheck(knownAgents()));
  const daemon = await daemonWithRoutes(paths, config);
  stops.push(daemon.stop);
  const log = spyOn(console, "log").mockImplementation(() => {});
  stops.push(async () => log.mockRestore());
  return { paths, config };
}

test("an address-only edit writes the preview settings alone: no switch made explicit, no scout or capability added", async () => {
  const { paths, config } = await setup();
  await runScouts(paths, "features", ["work"], { "preview-host": "localhost" });
  const house = (await config.load()).houses.find((each) => each.name === "work")!;
  expect(house.features).toEqual({ scouts: true });
  expect(house.preview).toEqual({ bindAddress: "127.0.0.1", publicHost: "localhost" });
  expect(house.scouts ?? []).toEqual([]);
  expect(house.capabilities ?? []).toEqual([]);
  expect(readFileSync(paths.configFile, "utf8")).toContain("scouts: true # mine");
});

test("a combined edit writes only the switch asked for, beside the preview settings", async () => {
  const { paths, config } = await setup();
  await runScouts(paths, "features", ["work", "sideworkers=off"], { "preview-listen": "0.0.0.0", "preview-host": "mac-mini.local" });
  const house = (await config.load()).houses.find((each) => each.name === "work")!;
  expect(house.features).toEqual({ scouts: true, sideworkers: false });
  expect(house.preview).toEqual({ bindAddress: "0.0.0.0", publicHost: "mac-mini.local" });
  expect(house.scouts ?? []).toEqual([]);
});
