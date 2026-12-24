import { expect, test } from "bun:test";
import { agentRoutes, chatTools, toolFailureLog } from "../../src/app/agent-routes";
import { PROFILES } from "../../src/core/agent-profile";
import { failureLog } from "../../src/app/bot-errors";
import { HouseMessages, houseMessageTools } from "../../src/app/house-messages";
import type { House } from "../../src/core/household";
import { memoryHost } from "./memory-plugin";
import { HouseholdError } from "../../src/core/errors";
import type { PetIdentity } from "../../src/infra/agent-api";
import type { McpTool } from "../../src/infra/mcp-server";
import { tempDir } from "../helpers";
import { join } from "node:path";

/** The agent API's MCP route with `tools` besides its own, logging unexpected failures as the daemon does. */
function routes(tools: McpTool<PetIdentity>[], secrets: string[] = [], scoutSecrets: string[] = []) {
  const logged: string[] = [];
  const handle = agentRoutes({
    delivery: { onPayload: async () => ({}) },
    profileOfCaller: () => PROFILES.bot,
    providers: [
      { id: "chat", tools: () => chatTools({ reply: async () => ({ id: "m1", channel: "c1" }), react: async () => ({ id: "m1", reaction: null }) }, { find: async () => ({ messages: [], more: false }) }) },
      { id: "test", tools: () => tools },
    ],
    failed: toolFailureLog(failureLog((text) => logged.push(text), (_house, pet) => pet === "sibling" ? [...secrets, ...scoutSecrets] : secrets)),
  });
  const call = async (name: string, args: object = {}) => {
    const response = await handle({ house: "work", pet: "sibling" }, new Request("http://house/mcp", {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }));
    return (await response.json() as { result: { content: { type: string; text: string }[]; isError?: boolean } }).result;
  };
  return { call, logged };
}

const tool = (name: string, fail: () => never): McpTool<PetIdentity> => ({ name, description: "", inputSchema: { type: "object" }, async call() { fail(); } });

test("a refusal reaches the bot as it is; nothing is logged for it", async () => {
  const { call, logged } = routes([tool("refuse", () => { throw new HouseholdError("Unknown scout run"); })]);
  expect(await call("refuse")).toEqual({ content: [{ type: "text", text: "Unknown scout run" }], isError: true });
  expect(logged).toEqual([]);
});

test("an internal error reaches the bot as a ref only; the owner's log has it under that ref, secrets taken out", async () => {
  const value = "secret-value-of-the-house", scoutValue = "scout-only-value-42";
  const { call, logged } = routes([tool("crash", () => {
    throw new Error(`open /Users/someone/.local/state/household/x failed; sent ${value} and ${scoutValue} with Authorization: Bearer abcdefghijklmnop`);
  })], [value], [scoutValue]);
  const result = await call("crash");
  expect(result.isError).toBe(true);
  const text = result.content[0]!.text;
  for (const leak of ["/Users/", value, scoutValue, "abcdefghijklmnop"]) expect(text).not.toContain(leak);
  const ref = /\(ref ([0-9a-f]{8})\)/.exec(text)![1]!;
  expect(logged).toHaveLength(1);
  expect(logged[0]).toStartWith(`bot work/sibling: tool crash failed (ref ${ref}): Error: open /Users/someone/.local/state/household/x failed`);
  for (const leak of [value, scoutValue, "abcdefghijklmnop"]) expect(logged[0]).not.toContain(leak);
  expect(logged[0]).toContain("Bearer [redacted]");
});

test("the refusals tools give bots are HouseholdErrors, so they still reach the bot", async () => {
  // house_send: its recipient checks.
  const messages = new HouseMessages(() => [{ name: "sibling" }, { name: "worker-1" }], { send: () => ({ activity: "idle", queued: 1 }) });
  // memory (a plugin's tools, as the plugin host wraps them): its stale-revision refusal and its argument checks.
  const memory = await memoryHost(join(tempDir(), "db.sqlite"), [{ name: "work", pets: [{ name: "sibling" }], features: {} }] as unknown as House[]);
  const { call, logged } = routes([...houseMessageTools(messages), ...Object.values(memory.tools)]);
  expect((await call("house_send", { to: "stranger", text: "Hi" })).content[0]!.text).toBe("Recipient is not in your workspace; use house_members");
  expect((await call("house_send", { to: "worker-1", text: " " })).content[0]!.text).toBe("text must contain 1–32000 characters");
  await call("memory_set", { key: "notes", value: "one", revision: 0 });
  expect((await call("memory_set", { key: "notes", value: "two", revision: 0 })).content[0]!.text).toBe("Memory changed. Read its current revision before editing again.");
  expect(logged).toEqual([]);
});
