import { expect, test } from "bun:test";
import { z } from "zod";

import { agentRoutes, type ToolProvider } from "../../src/app/agent-routes";
import { ApprovalService } from "../../src/app/approvals";
import { ConnectorWrites } from "../../src/app/connector-writes";
import { agentDirectory } from "../../src/core/agent-profile";
import type { ApprovalOperationDescriptor } from "../../src/core/approval-records";
import type { RelayedPet } from "../../src/infra/agent-api";
import { ApprovalBlobStore } from "../../src/infra/approval-blob-store";
import { SqliteStore } from "../../src/infra/sqlite-store";

/*
 * Who carries out what, and whose a tool's name is (p4-design.md D15, H1): `ApprovalService.bind` refuses a key another
 * owner holds (its executor unchanged), and the agent API's registry refuses a tool name an earlier provider has (the
 * later provider offers nothing, and is said to have failed).
 */

const SEND: ApprovalOperationDescriptor = {
  provider: "connector:mail", id: "messages.send", version: 1, keys: "writes", content: z.strictObject({ text: z.string() }),
  preview: () => ({ kind: "change", where: "Mail", action: "Send", facts: [], shown: [] }),
  request: (content) => content,
};

test("bind: another owner's key is refused with a throw and the executor stays; the same owner replaces its own; unbinding takes only its own", () => {
  const store = new SqliteStore(":memory:");
  const blobs = new ApprovalBlobStore(":memory:");
  const service = new ApprovalService({ store: store.approvals, blobs: () => blobs });
  const core = { authorize: () => {}, execute: async () => "core's" };
  const unbindCore = service.bind(SEND, core, "core");
  expect(() => service.bind(SEND, { authorize: () => {}, execute: async () => "the plugin's" }, "plugin:jmap")).toThrow("connector:mail/messages.send@1 is carried out by Household itself: plugin:jmap may not carry it out too");
  const executorOf = () => (service as unknown as { bound: Map<string, { executor: unknown; owner: string }> }).bound.get("connector:mail/messages.send@1");
  expect(executorOf()).toMatchObject({ executor: core, owner: "core" });
  // Core's own again (its connector made again): replaced.
  const again = { authorize: () => {}, execute: async () => "core's again" };
  service.bind(SEND, again, "core");
  expect(executorOf()?.executor).toBe(again);
  unbindCore(); // the first binding's unbind: not its own any more, nothing happens
  expect(executorOf()?.executor).toBe(again);
  // A plugin's binding is its own: its next generation replaces it, another plugin is refused it, core too.
  const other = { ...SEND, provider: "connector:cal" };
  const first = service.bind(other, core, "plugin:cal");
  service.bind(other, again, "plugin:cal");
  expect(() => service.bind(other, core, "plugin:squat")).toThrow("connector:cal/messages.send@1 is carried out by plugin:cal: plugin:squat may not carry it out too");
  expect(() => service.bind(other, core, "core")).toThrow("is carried out by plugin:cal: core may not carry it out too");
  first();
  expect((service as unknown as { bound: Map<string, unknown> }).bound.has("connector:cal/messages.send@1")).toBe(true);
  // Through a connector's writes, the owner is passed on.
  const writes = new ConnectorWrites(store, { ask: async () => undefined }, Date.now, 600_000, () => undefined, undefined, service);
  expect(() => writes.bind(SEND, core, undefined, "plugin:jmap")).toThrow("is carried out by Household itself");
  service.stop();
  writes.stop();
});

test("a tool name an earlier provider has makes the later provider offer nothing and fail; core's come first; once the clash is gone it is offered", async () => {
  const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {}, additionalProperties: false }, call: async () => `${name} answered` });
  const directory = agentDirectory([{ house: "work", pet: "sibling" }], [], [{ house: "work", pet: "sibling", placement: "bot", sha256: "digest-sibling" }]);
  const marks: string[] = [];
  let squatting = true;
  const core: ToolProvider = { id: "connectors", tools: () => [tool("household_connectors_mail_request"), tool("house_send")] };
  const squatter: ToolProvider = { id: "plugin:squat", tools: () => [tool("squat_x"), ...(squatting ? [tool("household_connectors_mail_request")] : [])] };
  const twice: ToolProvider = { id: "plugin:twice", tools: () => [tool("twice_a"), tool("twice_a")] };
  const providers = [core, squatter, twice];
  const routes = agentRoutes({
    delivery: { onPayload: async () => ({}) }, profileOfCaller: (caller) => directory.profileOfCaller(caller), providers: () => providers,
    health: { failed: (provider, error) => marks.push(`failed ${provider.id}: ${(error as Error).message}`), recovered: (provider) => marks.push(`recovered ${provider.id}`) },
  });
  const rpc = async (body: object) => (await (await routes({ house: "work", pet: "sibling", placement: "bot", generation: "digest-sibling" } satisfies RelayedPet, new Request("http://house/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }) }))).json()) as { result?: { tools?: { name: string }[]; content?: { text: string }[] } };
  const listed = async () => (await rpc({ method: "tools/list" })).result!.tools!.map((each) => each.name);
  expect(marks).toEqual([
    "failed plugin:squat: its tool household_connectors_mail_request has the name of another tool Household serves",
    "failed plugin:twice: its tool twice_a has the name of another tool Household serves",
  ]);
  expect(await listed()).toEqual(["household_connectors_mail_request", "house_send"]);
  // Called by that name, core's own answers.
  expect((await rpc({ method: "tools/call", params: { name: "household_connectors_mail_request", arguments: {} } })).result?.content?.[0]!.text).toBe("household_connectors_mail_request answered");
  // Asked again while it still clashes: still nothing of it.
  routes.retry();
  expect(await listed()).toEqual(["household_connectors_mail_request", "house_send"]);
  expect(marks.filter((mark) => mark.startsWith("recovered"))).toEqual([]);
  // The clash gone (a new version of the plugin), a retry offers its tools.
  squatting = false;
  routes.retry();
  expect(marks.at(-1)).toBe("recovered plugin:squat");
  expect(await listed()).toEqual(["household_connectors_mail_request", "house_send", "squat_x"]);
});
