import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { credentials, FACTS, ORG, seedLegacyPair } from "./claude-signin-kit";
import { dispatched, reconcileLives, rig } from "../app/signin-kit";

/*
 * M4 across renewals: a v0.26 pair's email (its `email` field, which v0.26 says in its bots' chats) is kept by a renewal's
 * metadata write as it was, never the plugin's to change or to copy into the new field; nor can the plugin add one.
 */

test("a renewal's metadata write keeps v0.26's email as it is and adds none: the owner-facing fields are never the plugin's", async () => {
  const r = rig(undefined, FACTS, "claude-signin");
  seedLegacyPair(r.dir, "k", credentials(Date.now() + 3_600_000), { orgId: ORG, email: "old@example.org", orgName: "Example Org" });
  await r.config.addKey("k", { provider: "anthropic", value: `${FACTS.marker.prefix}${ORG}` });
  await reconcileLives(r);
  const life = r.lives.of(FACTS.id, "k")!;
  const lease = dispatched(r, "k", life.id);
  await r.keys.writeMeta(FACTS.id, "k", life.id, JSON.stringify({ orgId: ORG, email: "changed@example.org", ownerEmail: "added@example.org", renewedAt: 5 }), lease);
  const meta = JSON.parse(readFileSync(join(r.root, "k", "account.json"), "utf8")) as Record<string, unknown>;
  expect(meta).toEqual({ orgId: ORG, email: "old@example.org", orgName: "Example Org", renewedAt: 5 });
});
