import { expect, test } from "bun:test";
import { houseFeatures, previewSettings, previewSettingsSchema } from "../../src/core/house-features";

test("feature defaults keep previews off", () => {
  expect(houseFeatures({})).toEqual({ preview: false, sideworkers: true, scouts: false, inboxes: false });
  expect(previewSettings({})).toEqual({ bindAddress: "127.0.0.1", publicHost: "127.0.0.1" });
});

test("preview owner addresses cannot contain URLs, ports, credentials or paths", () => {
  for (const value of ["http://localhost", "localhost:8780", "user@localhost", "localhost/path", "localhost?x=y", ":::garbage", "0.0.0.0", "::"]) {
    expect(previewSettingsSchema.safeParse({ bindAddress: "127.0.0.1", publicHost: value }).success).toBe(false);
  }
  expect(previewSettingsSchema.safeParse({ bindAddress: "localhost", publicHost: "localhost" }).success).toBe(false);
  expect(previewSettingsSchema.safeParse({ bindAddress: "::", publicHost: "::1" }).success).toBe(true);
  expect(previewSettingsSchema.safeParse({ bindAddress: "0.0.0.0", publicHost: "preview.example.com" }).success).toBe(true);
});

test("an inbox's queued event is still for a bot only while the inbox runs with it subscribed and not quiet", async () => {
  const { inboxStillFor } = await import("../../src/core/house-inboxes");
  const inbox = { name: "cve", enabled: true, pets: ["zd"], quiet: [] as string[] } as never;
  const house = (over: object = {}, features = { inboxes: true }) => ({ features, inboxes: [{ ...(inbox as object), ...over }] }) as never;
  const ref = "house-inbox:cve:abc:zd";
  expect(inboxStillFor(house(), "zd", ref)).toBe(true);
  expect(inboxStillFor(house({ pets: [] }), "zd", ref)).toBe(false);       // unsubscribed
  expect(inboxStillFor(house({ quiet: ["zd"] }), "zd", ref)).toBe(false);  // quiet: history only
  expect(inboxStillFor(house({ enabled: false }), "zd", ref)).toBe(false); // paused
  expect(inboxStillFor(house({ name: "other" }), "zd", ref)).toBe(false);  // removed
  expect(inboxStillFor(house({}, { inboxes: false }), "zd", ref)).toBe(false); // the feature off
  expect(inboxStillFor(house({ pets: [] }), "zd", "something-else")).toBe(true); // not an inbox's to judge
  expect(inboxStillFor(house({ pets: [] }), "zd", undefined)).toBe(true);
  expect(inboxStillFor(house({ pets: [] }), "zd", "house-inbox:cve:poller-status:1f2e:failed:zd")).toBe(false); // a poller's own notice
  expect(inboxStillFor(house(), "zd", "house-inbox:cve:poller-status:1f2e:failed:zd")).toBe(true);
});

test("what an inbox watches, safe to show: host and path, a mailbox's user at its host, a bot by its id; never a query or credentials", async () => {
  const { inboxTarget, inboxLink, defaultInboxTitle } = await import("../../src/core/house-inboxes");
  expect(inboxTarget({ kind: "health", url: "https://user:pw@api.example.com/health?token=t#f" })).toBe("api.example.com/health");
  expect(inboxTarget({ kind: "rss", url: "https://cve.now/" })).toBe("cve.now");
  expect(inboxTarget({ kind: "imap", host: "imap.example.com", username: "me@example.com" })).toBe("me@example.com@imap.example.com");
  expect(inboxTarget({ kind: "telegram-bot", token: "123456:AAHsecret" })).toBe("bot 123456");
  expect(inboxTarget({ kind: "rss", url: "not a url" })).toBeUndefined();
  expect(inboxLink({ url: "https://user:pw@api.example.com/health?token=t#f" })).toBe("https://api.example.com/health");
  expect(defaultInboxTitle("Health check", { kind: "health", url: "https://api.example.com/health" })).toBe("Health check · api.example.com");
  expect(defaultInboxTitle("Health check", { kind: "health", url: "" })).toBe("Health check");
});
