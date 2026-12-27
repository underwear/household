import { expect, test } from "bun:test";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { SqliteStore } from "../../src/infra/sqlite-store";
import { householdFixture } from "../app/household-fixture";
import { waitFor } from "../helpers";
import { journalOf } from "./inbox-kit";

/*
 * A bot whose only trace is its place in its workspace's inbox history (taken out of household.yaml by hand, no VM, no
 * home, nothing else kept) is still found when its workspace is deleted (P5.6 review H4): the records count the
 * audience rows of the plugin's journal, joined to their events' workspace, so the deletion clears them, whether
 * Inboxes is on, off or failed, and a bot made later under the workspace's and bot's names reads none of them.
 */

const inbox = houseInboxSchema.parse({ name: "alerts", title: "Alerts", channel: "1", pets: ["ghost"], source: { kind: "http", url: "https://example.com/feed" } });

test("the records find a bot by its inbox history alone, in its own workspace only", () => {
  const store = new SqliteStore(":memory:");
  try {
    journalOf(store).recordInbox("lab", inbox, { id: "a", title: "CPU spike", text: "high" });
    expect(store.hasBotRecords("lab", "ghost")).toBe(true);
    expect(store.botsWithRecords("lab")).toContain("ghost");
    expect(store.hasBotRecords("work", "ghost")).toBe(false);
    expect(store.botsWithRecords("work")).not.toContain("ghost");
    store.forgetBot("lab", "ghost");
    expect(store.hasBotRecords("lab", "ghost")).toBe(false);
    expect(store.botsWithRecords("lab")).not.toContain("ghost");
  } finally { store.close(); }
});

for (const state of ["on", "off", "failed"] as const) {
  test(`deleting a workspace clears a bot known only by its inbox history, Inboxes ${state}; the name reused reads nothing of it`, async () => {
    const f = await householdFixture();
    await f.config.createHouse("lab");
    f.read((store) => journalOf(store).recordInbox("lab", inbox, { id: "a", title: "CPU spike", text: "high" }));
    if (state === "off") {
      const YAML = await import("yaml");
      const yaml = YAML.parse(await Bun.file(f.paths.configFile).text());
      yaml.plugins = { ...yaml.plugins, inbox: { enabled: false } };
      await Bun.write(f.paths.configFile, YAML.stringify(yaml));
    }
    const daemon = await f.start();
    try {
      const stateOf = async () => ((await f.api("GET", "/api/plugins"))!.body as { plugins: { id: string; state: string }[] }).plugins.find((each) => each.id === "inbox")?.state;
      // An error nothing handled from its code: the plugin is failed (not a harness: at once).
      if (state === "failed") daemon.strayError("inbox");
      const want = state === "on" ? "active" : state === "off" ? "disabled" : "failed";
      let now: string | undefined;
      await waitFor(() => { void stateOf().then((each) => { now = each; }); return now === want; }, 5_000);
      const deleted = (await f.api("DELETE", "/api/houses/lab?files=delete"))!;
      expect([200, 202]).toContain(deleted.status);
      await waitFor(() => f.read((store) => !store.hasBotRecords("lab", "ghost")), 10_000);
      // A workspace and bot made again under those names: no history of the old one is theirs.
      expect(f.read((store) => journalOf(store).find("lab", "ghost", {}).events)).toEqual([]);
      expect(f.read((store) => store.botsWithRecords("lab"))).toEqual([]);
    } finally { await daemon.stop(); }
  }, 30_000);
}
