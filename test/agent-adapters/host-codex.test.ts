import { expect, test } from "bun:test";
import root from "../../package.json" with { type: "json" };
import image from "../../src/agent-adapters/codex-app-server/codex/package.json" with { type: "json" };
import { hostCodex } from "../../src/agent-adapters/codex-app-server/host-codex";
import { tempDir } from "../helpers";

test("Household's own Codex is the version the pets' image runs", () => {
  expect(root.dependencies["@openai/codex"]).toBe(image.dependencies["@openai/codex"]);
});

test("on this machine it is the pinned package's binary, not one on PATH; elsewhere, PATH's", () => {
  const binary = hostCodex(process.platform, process.arch, {});
  expect(binary).toContain(`@openai/codex-${process.platform}-${process.arch}`);
  // Codex writes into its home on every start (even `--version`): one of its own, never the real ~/.codex.
  const env = { PATH: process.env.PATH ?? "", HOME: tempDir(), CODEX_HOME: tempDir() };
  expect(Bun.spawnSync([binary, "--version"], { env }).stdout.toString()).toContain(image.dependencies["@openai/codex"]);
  expect(hostCodex("sunos", "x64", {})).toBe("codex");
  // A platform Codex ships for, whose package this machine didn't install: PATH's, not a throw.
  const other = ["darwin-arm64", "linux-x64"].find((key) => key !== `${process.platform}-${process.arch}`)!.split("-");
  expect(hostCodex(other[0] as NodeJS.Platform, other[1] as NodeJS.Architecture, {})).toBe("codex");
  expect(hostCodex(process.platform, process.arch, { HOUSEHOLD_CODEX: "/opt/my/codex" })).toBe("/opt/my/codex");
});
