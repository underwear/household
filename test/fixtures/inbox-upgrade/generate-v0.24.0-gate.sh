#!/bin/bash
# Makes test/fixtures/inbox-upgrade/v0.24.0-gate.db (the step-5 gate's adoption and downgrade rows) with v0.24.0's own
# daemon: its inbox consumer, chat and RSS reader. Recipe:
#   1. `git archive v0.24.0` into a scratch folder (this script does, under $TMPDIR), with this checkout's node_modules
#      linked in (v0.24.0's dependencies are a subset of today's);
#   2. its test fixture's `start` takes one more option, `inboxPoller` (v0.24.0's DaemonDeps has it; its fixture's Pick
#      did not), so v0.24.0's own reader reads a local feed for `http://feeds.example.com/feed.xml`;
#   3. the generator below is written into its test/app and run there with `bun test`, `GATE_SEED_OUT` naming the file to
#      write; the database is checkpointed (no -wal) and copied out.
# What it leaves: workspace `work` with bots sibling and other; inbox `feed` (subscribers both, initial `latest`); its first
# check brought "Old one" and "Old two": "Old one" posted into chat `1` and queued for sibling, its delivery to other
# failed (a hand edit had taken other out of the chat), "Old two" pending; both in v0.24.0's journal. Times differ from
# one run to the next (the rows move their clock to the seed's due time).
# Usage: test/fixtures/inbox-upgrade/generate-v0.24.0-gate.sh [out.db]   (default: the fixture itself)
set -euo pipefail
repo=$(cd "$(dirname "$0")/../../.." && pwd)
out=${1:-$repo/test/fixtures/inbox-upgrade/v0.24.0-gate.db}
work=$(mktemp -d "${TMPDIR:-/tmp}/v024gen.XXXXXX")
trap 'rm -rf "$work"' EXIT
git -C "$repo" archive v0.24.0 | tar -x -C "$work"
ln -s "$repo/node_modules" "$work/node_modules"
sed -i.bak 's/"connectorKinds" | "plugins" | "purgeGiveUpMs" | "outbound"> = {}/"connectorKinds" | "plugins" | "purgeGiveUpMs" | "outbound" | "inboxPoller"> = {}/' "$work/test/app/household-fixture.ts"
grep -q '"inboxPoller"> = {}' "$work/test/app/household-fixture.ts"
cat > "$work/test/app/zz-generate-gate-seed.test.ts" <<'EOF'
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { houseInboxSchema } from "../../src/core/house-inboxes";
import { pollInbox } from "../../src/infra/inbox-pollers";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

const ENTRIES = [{ id: "old-1", title: "Old one", at: "2027-01-01T00:01:00Z" }, { id: "old-2", title: "Old two", at: "2027-01-01T00:02:00Z" }];
test("generate", async () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Gate feed</title><link>https://feed.example.org/</link>${ENTRIES.map((e) => `<item><guid>${e.id}</guid><title>${e.title}</title><description>About ${e.title}.</description><pubDate>${new Date(e.at).toUTCString()}</pubDate></item>`).join("")}</channel></rss>`;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(xml, { headers: { "content-type": "application/rss+xml" } }) });
  const f = await householdFixture();
  await f.config.addPet(FIXTURE.house, "other", { title: "Other", agent: "fake-harness", key: "fake" });
  const chatOf = (doc: any) => doc.getIn(["houses", FIXTURE.house, "channels"]).items.find((each: any) => String(each.get("chat")) === FIXTURE.chat);
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  chatOf(doc).set("pets", doc.createNode([FIXTURE.bot, "other"])); chatOf(doc).set("default", FIXTURE.bot);
  writeFileSync(f.paths.configFile, doc.toString());
  await f.config.putInbox(FIXTURE.house, houseInboxSchema.parse({ name: "feed", title: "Gate feed", channel: FIXTURE.chat, pets: [FIXTURE.bot, "other"], intervalSeconds: 60, initial: "latest", source: { kind: "rss", url: "http://feeds.example.com/feed.xml" } }), true);
  f.runtime.output = () => "READY";
  // A hand edit after: other no longer placed in the chat, still subscribed (nothing checks a hand edit so).
  const edited = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  chatOf(edited).set("pets", edited.createNode([FIXTURE.bot])); chatOf(edited).delete("default");
  writeFileSync(f.paths.configFile, edited.toString());
  const poller = async (source: any, cursor: any, initial: any, signal: AbortSignal, name?: string, scope?: string) => pollInbox({ ...source, url: `http://127.0.0.1:${server.port}/feed.xml` }, cursor, initial, signal, name, scope);
  const daemon = await f.start({ inboxPoller: poller as never });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 10_000);
    await waitFor(() => f.read((store) => (store as any).db.query("SELECT count(*) AS n FROM inbox_events").get().n) === 2, 15_000);
  } finally { await daemon.stop(); server.stop(true); }
  const db = new Database(`${f.paths.stateDir}/household.db`);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(`${f.paths.stateDir}/household.db`, process.env.GATE_SEED_OUT!);
}, 120_000);
EOF
(cd "$work" && GATE_SEED_OUT="$out" bun test test/app/zz-generate-gate-seed.test.ts)
echo "wrote $out"
