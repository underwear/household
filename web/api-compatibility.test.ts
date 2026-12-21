import { expect, test } from "bun:test";
import { api, ApiError } from "./api";
import { scoutApi } from "./scout-api";

test("renamed bot and harness controls preserve daemon endpoints and serialized fields", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    const harness = { agent: "claude-code-tmux", model: "default", key: "provider" };
    await scoutApi.agent("my workspace");
    await scoutApi.setHarness("my workspace", harness);
    await scoutApi.update("my workspace", "helper", { agent: undefined });
    await api.updateBot("my workspace", "my/bot", harness);
    expect(requests).toEqual([
      { url: "/api/houses/my%20workspace/scout-agent", method: "GET" },
      { url: "/api/houses/my%20workspace/scout-agent", method: "PUT", body: harness },
      { url: "/api/houses/my%20workspace/scouts/helper", method: "PATCH", body: { agent: null } },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot", method: "PATCH", body: harness },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("the web chat's calls: its agents, a bot's chat, pages of it, the owner's words and presses", async () => {
  const original = globalThis.fetch;
  const requests: { url: string; method: string; body?: unknown }[] = [];
  try {
    globalThis.fetch = (async (url, options) => {
      requests.push({ url: String(url), method: options!.method!, ...(options!.body ? { body: JSON.parse(options!.body as string) } : {}) });
      return Response.json({});
    }) as typeof fetch;
    await api.chatAgents("my workspace");
    await api.chatChannels("my workspace", "my/bot");
    await api.chatMessages("my workspace", "my/bot");
    await api.chatMessages("my workspace", "my/bot", { before: "m40", limit: 20 });
    await api.chatSend("my workspace", "my/bot", "hi", "i1");
    await api.chatPress("my workspace", "my/bot", { message: "m3", index: 1, state: "tok" });
    await api.chatPress("my workspace", "my/bot", { status: "web.s1" });
    await api.updateBot("my workspace", "my/bot", { home: null });
    expect(requests).toEqual([
      { url: "/api/houses/my%20workspace/chat", method: "GET" },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat", method: "GET" },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat/messages", method: "GET" },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat/messages?before=m40&limit=20", method: "GET" },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat/messages", method: "POST", body: { text: "hi", incarnation: "i1" } },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat/press", method: "POST", body: { message: "m3", index: 1, state: "tok" } },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot/chat/press", method: "POST", body: { status: "web.s1" } },
      { url: "/api/houses/my%20workspace/pets/my%2Fbot", method: "PATCH", body: { home: null } },
    ]);
    // Every one of them is a route the daemon's chat router answers.
    const { CHAT_ROUTES } = await import("../src/app/chat-routes");
    for (const request of requests.slice(0, 7)) {
      const path = new URL(request.url, "http://x").pathname;
      expect(CHAT_ROUTES.some((route) => route.method === request.method && route.pattern.test(path))).toBe(true);
    }
  } finally {
    globalThis.fetch = original;
  }
});

test("a refusal keeps its status and what came with it (a 409's entry)", async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => Response.json({ error: "this changed", entry: { id: "m3" } }, { status: 409 })) as unknown as typeof fetch;
    const error = await api.chatPress("w", "b", { status: "x" }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).message).toBe("this changed");
    expect((error as ApiError).data).toEqual({ error: "this changed", entry: { id: "m3" } });
  } finally {
    globalThis.fetch = original;
  }
});
