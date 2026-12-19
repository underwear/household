import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SubscriptionKeys } from "../../src/app/subscription-keys";
import { codexAppServer } from "../../src/agent-adapters/codex-app-server";
import { hostKeepers } from "../../src/app/agents";
import type { KeeperOptions } from "../../src/app/subscription-keys";
import type { PlacedPet } from "../../src/app/agents";
import { keySecret } from "../../src/app/gateway";
import { tempDir } from "../helpers";

const key = { name: "codex", provider: "openai" as const, value: "codex-chatgpt:account" };
const use = codexAppServer.useKey(key.provider, key.value);
if ("problem" in use) throw new Error(use.problem);
const pet: PlacedPet = { house: "work", pet: "sibling", agent: codexAppServer, key: key.name, keyUse: use, model: "gpt-6.1-terra" };

test("subscription staging isolates dedicated homes and publishes refresh/revocation only after commit", async () => {
  const dir = tempDir();
  const sessions: { options: KeeperOptions; stopped: boolean }[] = [];
  const refresh = async (options: KeeperOptions) => {
    const session = { options, stopped: false };
    sessions.push(session);
    await options.onToken("codex", "host-token");
    return { stop() { session.stopped = true; } };
  };
  const manager = new SubscriptionKeys(join(dir, "secrets"), () => {}, new Map([[codexAppServer.name, refresh]]));
  const first = await manager.prepare([pet], [key]);
  expect(sessions[0]!.options.keys).toEqual([key]);
  const secret = join(dir, "secrets", keySecret("codex"));
  expect(existsSync(secret)).toBe(false);
  expect(Object.values(first.credentials.secrets)).toEqual(["host-token"]);
  first.commit();
  expect(readFileSync(secret, "utf8")).toBe("host-token");
  const candidate = await manager.prepare([pet], [key]);
  candidate.cancel();
  expect(sessions[1]!.stopped).toBe(true);
  expect(sessions[0]!.stopped).toBe(false);
  await sessions[0]!.options.onToken("codex", "refreshed");
  expect(readFileSync(secret, "utf8")).toBe("refreshed");
  await sessions[0]!.options.onToken("codex", undefined);
  expect(readFileSync(secret, "utf8")).toBe("");
  manager.stop();
  expect(sessions[0]!.stopped).toBe(true);
});

test("failed initial authentication cannot inject a subscription marker as a bearer token", async () => {
  const dir = tempDir();
  let stopped = false;
  const manager = new SubscriptionKeys(dir, () => {}, new Map([[codexAppServer.name, async () => ({ stop() { stopped = true; } })]]));
  await expect(manager.prepare([pet], [key])).rejects.toThrow("not authenticated");
  expect(stopped).toBe(true);
  expect(existsSync(join(dir, keySecret("codex")))).toBe(false);
});

test("the host keeper refreshes each key's dedicated store, beside the config, on the refresher it is given", async () => {
  const dir = tempDir();
  const homes: string[] = [];
  const keeper = hostKeepers(join(dir, "config", "household.yaml"), { async refresh(home) { homes.push(home); throw new Error("no store"); } }).get(codexAppServer.name)!;
  await expect(keeper({ keys: [key], onToken() {} })).rejects.toThrow("authentication is unavailable or invalid");
  expect(homes).toEqual([join(dir, "config", "codex-auth", "codex")]);
});
