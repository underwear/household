import { expect, test } from "bun:test";
import { FIXTURE } from "./household-fixture";
import { baseline, gateFixture } from "./plugins-gate-fixture";

/*
 * What the admin and `house workspace show` (the same view) say of what a plugin that is off kept (QA v0.21.0 m1, m2):
 * the HTTP channel off, its endpoint and its owner `http homepod` are said to be the plugin's, kept until it is on.
 */

test("the HTTP channel off: its owner is said to be its platform's, kept, with no advice to remove it; its endpoint names the plugin it needs", async () => {
  const g = await gateFixture();
  const { daemon } = await baseline(g);
  try {
    expect((await g.api("POST", "/api/plugins/http-channel/disable", {}))!.status).toBe(200);
    const view = (await g.api("GET", `/api/houses/${FIXTURE.house}`))!.body as { owners: { platform: string; id: string; problem: string | null; unknownPlatform?: true }[]; channels: { kind: string; needs?: { id: string; label: string }; fields: Record<string, string> }[] };
    const owner = view.owners.find((each) => each.platform === "http")!;
    expect(owner).toMatchObject({ id: "homepod", unknownPlatform: true, problem: "This platform is plugin HTTP channel's, which is off (Settings → Plugins, or `house plugin enable http-channel`): the owner is kept as written and makes nobody an owner until the plugin is on." });
    expect(owner.problem).not.toContain("Remove it");
    const endpoint = view.channels.find((each) => each.kind === "http-endpoint")!;
    expect(endpoint.needs).toEqual({ id: "http-channel", label: "HTTP channel" });
    // On again: neither is said.
    expect((await g.api("POST", "/api/plugins/http-channel/enable", {}))!.status).toBe(200);
    const on = (await g.api("GET", `/api/houses/${FIXTURE.house}`))!.body as typeof view;
    expect(on.owners.find((each) => each.platform === "http")).toMatchObject({ problem: null });
    expect(on.channels.find((each) => each.kind === "http-endpoint")!.needs).toBeUndefined();
  } finally {
    await daemon.stop();
  }
}, 60_000);
