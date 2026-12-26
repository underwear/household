import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { telegramPrivate } from "../plugins/telegram-kit";
import { Chat } from "../../src/app/chat";
import { Dialogs } from "../../src/app/dialogs";
import { History, HISTORY_LIMITS } from "../../src/app/history";
import { HouseInboxes } from "../../src/app/house-inboxes";
import { inboxTools } from "../../src/app/inbox-tools";
import { channelKey, type ChannelConfig } from "../../src/core/channels";
import { defaultInboxTitle, houseInboxSchema, type PollSource } from "../../src/core/house-inboxes";
import type { House } from "../../src/core/household";
import { inboxDigest } from "../../src/core/inbox-digest";
import { promptText, type Message, type MessageDraft } from "../../src/core/message";
import type { PetIdentity } from "../../src/infra/agent-api";
import { EventLog } from "../../src/infra/event-log";
import { searchHistory } from "../../src/infra/history-store";
import { pollInbox } from "../../src/infra/inbox-pollers";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { tempDir } from "../helpers";
import { FakeChannel } from "./fake-channel";

void telegramPrivate;

/** What an inbox's address is made of, and the credential its requests carry: none of it may ever reach a bot. */
const WORD = "secretword", TOKEN = "AbCdEfGhIjKlMnOpQrStUvWx12", QUERY = "qsecretvalue", PIN = 482913, HEADER = "hdrsecret-4711";

/**
 * A source on a local server, at an address with a secret path word, a token segment and a query secret, asked with a
 * header credential (an address with a user and password is refused by the schema); it answers as each kind does,
 * echoing the address it was asked at and the credential it was asked with (as sources do, in titles and errors).
 */
function source(kind: PollSource["kind"]) {
  let mode: "ok" | "error" | "slow" = "ok";
  let generation = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async (request) => {
    if (mode === "error") return new Response(`not found: ${request.url}`, { status: 404 });
    if (mode === "slow") { await Bun.sleep(800); return new Response("late"); }
    const asked = `${request.url} (${request.headers.get("authorization")})`;
    generation++;
    const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    if (kind === "rss") return new Response(`<rss version="2.0"><channel><title>Feed at ${xml(asked)}</title>${generation === 1 ? "<link>https://news.example.org/</link>" : ""}<item><guid>g${generation}</guid><title>New on ${xml(asked)}</title><link>posts/${generation}.html</link><description>Read ${xml(encodeURIComponent(asked))} or ${xml(asked.replace(/\//g, "\\/"))}</description></item><item><guid>o${generation}</guid><title>Elsewhere</title><link>${new URL(request.url).origin}/other/page?api_key=${QUERY}&amp;pin=${PIN}</link><description>Back to ${xml(request.url.split("?")[0]!)}, see ${xml(request.url.split("?")[0]!)}.</description></item></channel></rss>`);
    if (kind === "health") return new Response("ok");
    if (kind === "json-watch") return Response.json({ generation, self: asked });
    if (kind === "http") return Response.json({ version: 1, items: [{ id: `h${generation}`, title: `Event from ${asked}`, text: `see ${asked}`, url: asked, metadata: { from: asked, pin: PIN } }] });
    if (kind === "grafana") return Response.json([{ fingerprint: `f${generation}`, startsAt: "2026-12-01T00:00:00Z", labels: { alertname: `Alert at ${asked}` }, annotations: { summary: `firing for ${asked}` }, status: { state: "active" } }]);
    return Response.json({ id: 7, name: `Monitor ${asked}`, overall_state: generation % 2 ? "Alert" : "OK", message: `see ${asked}` });
  } });
  const url = `http://127.0.0.1:${server.port}/${WORD}/${TOKEN}/feed?api_key=${QUERY}&pin=${PIN}`;
  const bare = url;
  const parsed = houseInboxSchema.parse({ name: `${kind}-inbox`, title: defaultInboxTitle(kind), channel: "1", pets: ["sibling"], intervalSeconds: 60, initial: "latest",
    source: { kind, url, headers: { Authorization: `Bearer ${HEADER}` }, ...(kind === "health" ? { timeoutMs: 300, failures: 1, expectedStatus: 200 } : {}), ...(kind === "datadog" ? { monitor: "7" } : {}) } });
  return { server, inbox: parsed, url, bare, set: (next: typeof mode) => { mode = next; } };
}

const dm: ChannelConfig = { kind: "telegram-private", token: "telegram-scan", chat: "1", pets: ["sibling"] };

test("no inbox address reaches a bot: not its URL, its host and path, its path word nor any credential, whatever the source says, in anything a bot gets or can query", async () => {
  const path = join(tempDir(), "household.db");
  const records = new SqliteStore(path);
  const drafts: MessageDraft[] = [];
  const delivery = {
    send: (house: string, pet: string, draft: MessageDraft) => { drafts.push(draft); records.add(house, pet, draft); return { activity: "idle" as const, queued: 1 }; },
    answered: () => {}, fenced: () => undefined, interrupt: async () => ({ status: "idle" as const }), reject: () => true,
  };
  const channel = new FakeChannel();
  const events = new EventLog(join(tempDir(), "events.jsonl"), () => {});
  const chat = new Chat(delivery, (houses) => new Map(houses.map((house) => [house.name, new Map([[channelKey(dm), { channel }]])])), events, new Dialogs(events), records);
  const kinds = ["rss", "health", "json-watch", "http", "grafana", "datadog"] as const;
  const sources = kinds.map(source);
  // And one whose host does not resolve (its path word and credentials the same).
  const lost = houseInboxSchema.parse({ name: "lost", title: defaultInboxTitle("rss", sources.map(({ inbox }) => inbox.title)), channel: "1", pets: ["sibling"], intervalSeconds: 60, initial: "latest", source: { kind: "rss", url: `http://${WORD}.invalid/${WORD}/${TOKEN}/feed?api_key=${QUERY}`, headers: { Authorization: `Bearer ${HEADER}` } } });
  const house: House = { name: "work", network: { kind: "allowlist", allow: [] }, pets: [{ name: "sibling" }], people: { owners: [{ platform: "telegram", id: "1" }] }, channels: [dm], features: { inboxes: true }, inboxes: [...sources.map(({ inbox }) => inbox), lost] };
  await chat.setHouses([house]);
  let now = 1_000_000;
  const inboxes = new HouseInboxes(records, { post: (h, i, e) => chat.postInbox(h, i, e), pet: (h, i, p, e, at) => chat.deliverInbox(h, i, p, e, at) }, pollInbox, () => now, records.inboxEvents);
  inboxes.setHouses([house]);
  try {
    for (const each of sources) {
      // A successful check (twice: changes come), then failing ones (an HTTP error, a timeout), three in a row (a notice), then back.
      await inboxes.run("work", each.inbox.name); now += 60_000;
      await inboxes.run("work", each.inbox.name); now += 60_000;
      each.set(each.inbox.source.kind === "health" ? "slow" : "error");
      for (let i = 0; i < 3; i++) { await inboxes.run("work", each.inbox.name).catch(() => {}); now += 60_000; }
      each.set("error");
      await inboxes.run("work", each.inbox.name).catch(() => {}); now += 60_000;
      each.set("ok");
      await inboxes.run("work", each.inbox.name).catch(() => {}); now += 60_000;
    }
    for (let i = 0; i < 3; i++) { await inboxes.run("work", "lost").catch(() => {}); now += 60_000; }
    // Everything a bot can ask: its inbox tools, its history.
    const caller = { house: "work", pet: "sibling" } as PetIdentity;
    // A fresh set of tools for each question: their rate limit is not what this asks about.
    const tool = (name: string, args: Record<string, unknown>) => inboxTools(records.inboxEvents, inboxes).find((each) => each.name === name)!.call(caller, args) as Promise<string>;
    const db = new Database(path);
    db.run("PRAGMA query_only = ON");
    const history = new History((h, p) => chat.conversation(h, p), records, { search: async (filter) => searchHistory(db, filter) }, { ...HISTORY_LIMITS, burst: 1000 });
    const channelId = chat.conversation("work", "sibling")!.channels[0]!.id;
    const asked = [
      await tool("inbox_list", {}),
      await tool("inbox_history", { limit: 50 }),
      ...await Promise.all(sources.map(({ inbox }) => tool("inbox_history", { inbox: inbox.name, limit: 50 }))),
      ...await Promise.all([WORD, TOKEN, QUERY, HEADER, "127", "feed"].map((query) => tool("inbox_search", { query }))),
      JSON.stringify(await history.find("work", "sibling", { channel: channelId, limit: 50 })),
      ...await Promise.all([WORD, "feed", "127"].map(async (query) => JSON.stringify(await history.find("work", "sibling", { channel: channelId, query, limit: 50 })))),
    ];
    // Everything it was given: each delivery as it is typed, a digest of them, and the posts its channel got.
    const messages = records.unfinished("work", "sibling") as Message[];
    const given = [...drafts.map((draft) => promptText({ ...draft, id: 0, status: "received" })), inboxDigest(messages as [Message, ...Message[]]), ...channel.calls];
    // Something happened: events, notices, a health transition, failures, the lost source's notice.
    const everything = [...asked, ...given].join("\n");
    expect(drafts.length).toBeGreaterThan(10);
    expect(everything).toContain("Health check «Health check 1» is down");
    expect(everything).toContain("Health check «Health check 1» is back");
    expect(everything).toContain("needs attention");
    // The failure's own words end their sentence before the next one starts.
    expect(everything).toContain("Automatic retries continue");
    expect(everything).not.toMatch(/[^.!?] Automatic retries continue/);
    expect(everything).toContain("https://news.example.org/posts/1.html"); // a relative link, against the feed's declared site
    for (const { url, bare, server } of sources) {
      const hostPath = bare.replace(/^http:\/\//, "").split("?")[0]!;
      for (const leak of [url, bare, hostPath, `127.0.0.1:${server.port}`, WORD, TOKEN, QUERY, String(PIN), HEADER, encodeURIComponent(bare)]) {
        expect([leak, everything.includes(leak)]).toEqual([leak, false]);
      }
    }
  } finally {
    await inboxes.stop();
    for (const { server } of sources) server.stop(true);
    await chat.stop();
  }
}, 30_000);
