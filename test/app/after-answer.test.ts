import { expect, test } from "bun:test";
import { join } from "node:path";
import { answerThen, takeAfter } from "../../src/app/after-answer";
import { apiOverControl } from "../../src/app/daemon";
import { callControlOnce, serveControl } from "../../src/infra/control-socket";
import { tempDir } from "../helpers";

test("GPT M10: work put on an answer runs once its body has been read whole, never before, and not at all when it isn't", async () => {
  const ran: string[] = [];
  const answer = answerThen(Response.json({ done: true }, { status: 201, headers: { "x-kept": "yes" } }), () => ran.push("after"));
  expect([answer.status, answer.headers.get("x-kept")]).toEqual([201, "yes"]);
  const reader = answer.body!.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe('{"done":true}');
  expect(ran).toEqual([]); // the bytes handed out, the reader not yet back for more
  expect((await reader.read()).done).toBe(true);
  expect(ran).toEqual(["after"]);
  // Taken off (the control socket's envelope carries it instead): reading the body runs nothing.
  const taken = answerThen(Response.json({}), () => ran.push("taken"));
  const work = takeAfter(taken);
  await taken.text();
  expect(ran).toEqual(["after"]);
  work!();
  expect(ran).toEqual(["after", "taken"]);
  // The caller went away: nothing.
  const dropped = answerThen(Response.json({}), () => ran.push("dropped"));
  await dropped.body!.cancel();
  expect(ran).toEqual(["after", "taken"]);
  expect(takeAfter(Response.json({}))).toBeUndefined();
});

test("over the control socket: the routed answer's work moves onto the socket's reply and runs once the CLI has it", async () => {
  const socket = join(tempDir(), "household.sock");
  const ran: string[] = [];
  const server = await serveControl(socket, {
    "/api": (body) => apiOverControl(async () => answerThen(Response.json({ handed: "over" }), () => ran.push("stop")), body),
  });
  try {
    const answer = await callControlOnce<{ status: number; body: unknown }>(socket, "/api", { method: "POST", path: "/api/service", body: {} }, { timeoutMs: 5_000 });
    expect(answer).toEqual({ result: { status: 200, body: { handed: "over" } } });
    await Bun.sleep(20);
    expect(ran).toEqual(["stop"]);
  } finally { await server.stop(); }
});

test("GPT M10: the control socket's /api takes the work off the routed answer: nothing runs until its own reply has been read", async () => {
  const ran: string[] = [];
  const reply = await apiOverControl(async () => answerThen(Response.json({ ok: true }), () => ran.push("stop")), { method: "POST", path: "/api/service", body: {} });
  expect(ran).toEqual([]);
  expect(reply).toBeInstanceOf(Response);
  expect(await (reply as Response).json()).toEqual({ result: { status: 200, body: { ok: true } } });
  expect(ran).toEqual(["stop"]);
});
