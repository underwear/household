import { afterEach, expect, test } from "bun:test";
import { bundledPlugins } from "../../src/app/plugins";
import { MICROSOFT_SAMPLES } from "../infra/connector-operation-samples";
import { microsoftKit } from "./microsoft-kit";
import { frozenRequest, plainRequest, type ApprovalBlob, type ApprovalContext } from "../../src/core/approval-records";
import { APPROVAL_SAMPLES, GOOGLE_SAMPLES, sampleSeed, SLACK_WRITE_SAMPLES } from "../infra/connector-operation-samples";
import { googleKit, type Received } from "./google-kit";
import { ALL_SCOPES, slackKit } from "./slack-connector-kit";

/*
 * The execute harness (p4-design.md §3.7, M8): every write operation of every bundled connector plugin, run through its
 * plugin's own `execute` against a recording fake of its provider under `ctx.net`. Its first request on the wire is the
 * request Household built and pinned (`built`), byte for byte but for its authorization; anything after it is one of the
 * operation's declared follow-ups, and nothing else. So an approval's pin holds to the wire, not only to `request()`.
 */

/** What a wire request is, to compare with a built one: its method, URL, headers (no authorization) and body as bytes. */
const wireOf = (call: Received) => ({ method: call.method, url: call.url, headers: Object.fromEntries(Object.entries(call.headers).filter(([name]) => name !== "authorization")), body: [...call.body] });
const builtOf = (built: { method: string; url: string; headers: Record<string, string>; body?: string }) => ({ method: built.method, url: built.url, headers: Object.fromEntries(Object.entries(built.headers).map(([name, value]) => [name.toLowerCase(), value])), body: [...new TextEncoder().encode(built.body ?? "")] });

const kits: { stop(): Promise<void> }[] = [];
afterEach(async () => { for (const kit of kits.splice(0)) await kit.stop(); });

/** How each bundled connector plugin is driven here: its kind, its provider faked, and the follow-ups each write declares. */
const PLUGINS: Record<string, () => Promise<void>> = {
  // Microsoft To Do: each change one request to Graph, with no follow-up.
  microsoft: async () => {
    const k = await microsoftKit();
    kits.push(k);
    const connection = await k.connect("auto");
    const kind = k.kind();
    k.microsoft.api = (request) => (request.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ id: "done-1" }));
    const writes = kind.described!.approvals;
    // Every write operation it declares has its approval here (none forgotten, none extra).
    expect(writes.map((each) => each.id).sort()).toEqual(kind.described!.operations.filter((each) => each.access !== "read").map((each) => each.id).sort());
    for (const descriptor of writes) {
      const samples = (MICROSOFT_SAMPLES as Record<string, unknown[]>)[descriptor.id]!;
      for (const [index, params] of samples.entries()) {
        const content = descriptor.content.parse(params);
        const seed = sampleSeed(descriptor.id, index);
        const built = frozenRequest(plainRequest(descriptor.request(content, seed, []))) as { method: string; url: string; headers: Record<string, string>; body?: string };
        const context: ApprovalContext = { id: seed, house: "home", agent: "alice", connection, accountId: "account-1", account: "account-1@example.com" };
        const before = k.microsoft.calls.length;
        const run = kind.execute(() => kind.contribution!.write.execute(context, content, [], built, new AbortController().signal), 30_000);
        if ("off" in run) throw new Error("Microsoft To Do is off");
        await run.promise;
        const [first, ...rest] = k.microsoft.calls.slice(before);
        const name = `${descriptor.id}#${index}`;
        // The first request on the wire is the one built, byte for byte; its token was the connection's own.
        expect({ name, wire: wireOf(first!) }).toEqual({ name, wire: builtOf(built) });
        expect(first!.headers.authorization).toBe("Bearer private-access");
        // No follow-up: nothing else went out.
        expect({ name, followUps: rest.map((call) => `${call.method} ${call.url}`) }).toEqual({ name, followUps: [] });
        expect(new URL(first!.url).host).toBe("graph.microsoft.com");
      }
    }
  },
  google: async () => {
    const k = await googleKit();
    kits.push(k);
    const connection = await k.connect("auto");
    const kind = k.kind();
    const SESSION = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=harness-session";
    let revision = "";
    k.google.api = (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/upload/drive/v3/files" && url.searchParams.get("uploadType") === "resumable" && request.method === "POST") return new Response(null, { status: 200, headers: { location: SESSION } });
      if (/\/drafts\/[^/]+$/.test(url.pathname) && request.method === "GET") return Response.json({ id: "d", message: { id: revision } });
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ id: "done-1" });
    };
    const writes = kind.described!.approvals;
    // Every write operation it declares has its approval here (none forgotten, none extra).
    expect(writes.map((each) => each.id).sort()).toEqual(kind.described!.operations.filter((each) => each.access !== "read").map((each) => each.id).sort());
    for (const descriptor of writes) {
      const samples = APPROVAL_SAMPLES[`${descriptor.provider}/${descriptor.id}`] ?? (GOOGLE_SAMPLES as Record<string, unknown[]>)[descriptor.id]!.map((params) => ({ content: params, blobs: [] as ApprovalBlob[] }));
      for (const [index, sample] of samples.entries()) {
        const content = descriptor.content.parse(sample.content);
        const seed = sampleSeed(descriptor.id, index);
        const built = frozenRequest(plainRequest(descriptor.request(content, seed, sample.blobs))) as { method: string; url: string; headers: Record<string, string>; body?: string };
        revision = (content as { revision?: string }).revision ?? "";
        const context: ApprovalContext = { id: seed, house: "home", agent: "alice", connection, accountId: "123", account: "me@example.com" };
        const before = k.google.calls.length;
        const run = kind.execute(() => kind.contribution!.write.execute(context, content, sample.blobs, built, new AbortController().signal), 30_000);
        if ("off" in run) throw new Error("Google is off");
        await run.promise;
        const [first, ...rest] = k.google.calls.slice(before);
        const name = `${descriptor.id}#${index}`;
        // The first request on the wire is the one built, byte for byte; its token was the connection's own.
        expect({ name, wire: wireOf(first!) }).toEqual({ name, wire: builtOf(built) });
        expect(first!.headers.authorization).toBe("Bearer private-access");
        // Then its declared follow-ups only.
        const followUps = rest.map((call) => ({ method: call.method, url: call.url, ...(call.method === "PUT" ? { body: [...call.body], type: call.headers["content-type"] } : {}) }));
        if (descriptor.id === "drive.files.upload") expect({ name, followUps }).toEqual({ name, followUps: [{ method: "PUT", url: SESSION, body: [...sample.blobs[0]!.bytes], type: (content as { contentType: string }).contentType }] });
        else if (descriptor.id === "gmail.drafts.send") {
          const draft = encodeURIComponent((content as { draftId: string }).draftId);
          expect({ name, followUps }).toEqual({ name, followUps: [{ method: "GET", url: `https://www.googleapis.com/gmail/v1/users/me/drafts/${draft}?format=minimal` }, { method: "DELETE", url: `https://www.googleapis.com/gmail/v1/users/me/drafts/${draft}` }] });
        } else expect({ name, followUps }).toEqual({ name, followUps: [] });
        for (const call of [first!, ...rest]) expect(new URL(call.url).host).toBe("www.googleapis.com");
      }
    }
  },
  "slack-connector": async () => {
    const k = await slackKit();
    kits.push(k);
    k.slack.scopes = [...ALL_SCOPES];
    const connection = await k.connect("auto");
    const kind = k.kind();
    const UPLOAD = "https://files.slack.com/upload/v1/harness-signed";
    k.slack.api = (request) => request.url === "https://slack.com/api/files.getUploadURLExternal" ? Response.json({ ok: true, file_id: "F777", upload_url: UPLOAD })
      : request.url === UPLOAD ? new Response("OK") : Response.json({ ok: true, ts: "1700000000.000300" });
    const writes = kind.described!.approvals;
    // Every write operation it declares has its approval here (none forgotten, none extra).
    expect(writes.map((each) => each.id).sort()).toEqual(kind.described!.operations.filter((each) => each.access !== "read").map((each) => each.id).sort());
    for (const descriptor of writes) {
      const samples = APPROVAL_SAMPLES[`${descriptor.provider}/${descriptor.id}`] ?? SLACK_WRITE_SAMPLES[descriptor.id]!.map((params) => ({ content: params, blobs: [] as ApprovalBlob[] }));
      for (const [index, sample] of samples.entries()) {
        const content = descriptor.content.parse(sample.content);
        const seed = sampleSeed(descriptor.id, index);
        const built = frozenRequest(plainRequest(descriptor.request(content, seed, sample.blobs))) as { method: string; url: string; headers: Record<string, string>; body?: string } | { start: { method: string; url: string; headers: Record<string, string>; body: string }; complete: Record<string, unknown> };
        const context: ApprovalContext = { id: seed, house: "home", agent: "alice", connection, accountId: "T123:U123", account: "Personal · igor" };
        const before = k.slack.calls.length;
        const run = kind.execute(() => kind.contribution!.write.execute(context, content, sample.blobs, built, new AbortController().signal), 30_000);
        if ("off" in run) throw new Error("the Slack connector is off");
        await run.promise;
        const [first, ...rest] = k.slack.calls.slice(before);
        const name = `${descriptor.id}#${index}`;
        // The first request on the wire is the one built (an upload's: its start), byte for byte; its token the connection's own.
        const main = "start" in built ? built.start : built;
        expect({ name, wire: wireOf(first!) }).toEqual({ name, wire: builtOf(main) });
        expect(first!.headers.authorization).toBe("Bearer xoxp-private-token");
        // Then its declared follow-ups only: an upload's bytes to the URL Slack gave (no token), then its completion.
        const followUps = rest.map((call) => ({ method: call.method, url: call.url, authorization: call.headers.authorization, body: call.url === UPLOAD ? [...call.body] : JSON.parse(call.text) as unknown }));
        if ("start" in built) {
          const { title, ...share } = built.complete;
          expect({ name, followUps }).toEqual({ name, followUps: [
            { method: "POST", url: UPLOAD, authorization: undefined, body: [...sample.blobs[0]!.bytes] },
            { method: "POST", url: "https://slack.com/api/files.completeUploadExternal", authorization: "Bearer xoxp-private-token", body: { files: [{ id: "F777", title }], ...share } },
          ] });
        } else expect({ name, followUps }).toEqual({ name, followUps: [] });
        for (const call of [first!, ...rest]) expect(["slack.com", "files.slack.com"]).toContain(new URL(call.url).host);
      }
    }
  },
};

test("every bundled connector plugin is driven here", () => {
  const connectors = bundledPlugins().map((each) => (each.manifest as { household: { id: string; grants: string[] } }).household).filter((household) => household.grants.includes("connector")).map((household) => household.id);
  expect(Object.keys(PLUGINS).sort()).toEqual(connectors.sort());
});

for (const [plugin, drive] of Object.entries(PLUGINS)) {
  test(`${plugin}: each write's first wire request is the request built, but for its authorization; then its declared follow-ups only`, async () => {
    await drive();
  }, 60_000);
}
