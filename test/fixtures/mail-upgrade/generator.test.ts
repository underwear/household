// The generator of v0.25.1-gate.db beside it: run at the v0.25.1 tag, v0.25.1's own daemon, its own inbox consumer and its
// core mailbox reader (python3, src/infra/inbox-mail.py there) read one IMAP and one POP3 mailbox once and leave the
// database the step-5 gate's mailbox adoption and downgrade rows start from (test/app/plugins-gate-p5-hosts.test.ts,
// `mailUpgradeGate`). Skipped unless GATE_SEED_OUT names where to write it, so it never runs in this repository's suite.
//
// To make the seed again (outside a sandbox: the daemon listens on a unix socket; needs python3 and openssl):
//   mkdir /tmp/v0251 && git archive v0.25.1 | tar -x -C /tmp/v0251 && cd /tmp/v0251 && bun install --frozen-lockfile
//   cp <repo>/test/plugins/mail-servers.ts test/plugins/            (the tag has no fake mail servers of its own)
//   mkdir -p test/fixtures/mail-upgrade && cp <repo>/test/fixtures/mail-upgrade/generator.test.ts test/fixtures/mail-upgrade/
//   GATE_SEED_OUT=<repo>/test/fixtures/mail-upgrade/v0.25.1-gate.db bun test ./test/fixtures/mail-upgrade/generator.test.ts
// The mailboxes listen on 14993 (IMAP) and 14995 (POP3): their ports are part of their identity, so the gate listens on
// them again. Their destinations' records are deleted at the end (the gate adopts them at its start).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { houseInboxSchema } from "../../../src/core/house-inboxes";
import { FIXTURE, householdFixture } from "../../app/household-fixture";
import { waitFor } from "../../helpers";
import { mailbox, mailCertificates } from "../../plugins/mail-servers";

const OUT = process.env.GATE_SEED_OUT;
const count = (path: string, sql: string) => { const db = new Database(path); try { return (db.query(sql).get() as { n: number }).n; } finally { db.close(); } };

test.skipIf(!OUT)("generate v0.25.1-gate.db (at the v0.25.1 tag)", async () => {
  const certificates = await mailCertificates();
  const closers: (() => Promise<void>)[] = [];
  const imap = await mailbox(certificates, "imap", "tls", { port: 14993, dispose: (close) => closers.push(close) });
  const pop = await mailbox(certificates, "pop3", "tls", { port: 14995, dispose: (close) => closers.push(close) });
  imap.messages[0] = "Subject: Old IMAP mail\r\nFrom: before@example.com\r\n\r\nold imap";
  pop.messages[0] = "Subject: Old POP3 mail\r\nFrom: before@example.com\r\n\r\nold pop3";
  const f = await householdFixture();
  const database = `${f.paths.stateDir}/household.db`;
  const doc = parseDocument(readFileSync(f.paths.configFile, "utf8"));
  doc.setIn(["houses", FIXTURE.house, "features", "inboxes"], true);
  writeFileSync(f.paths.configFile, doc.toString());
  const inbox = (name: string, server: typeof imap) => houseInboxSchema.parse({ name, title: name === "mailbox" ? "Gate IMAP" : "Gate POP3", channel: FIXTURE.chat, pets: [FIXTURE.bot], intervalSeconds: 3600, initial: "latest", source: { ...server.source, username: "gate@example.com", password: "gate-mail-password-0251" } });
  await f.config.putInbox(FIXTURE.house, inbox("mailbox", imap), true);
  await f.config.putInbox(FIXTURE.house, inbox("popbox", pop), true);
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 10_000);
    // Its own loop checks both at once as it starts (a "Check now" meanwhile says they are being checked).
    for (const name of ["mailbox", "popbox"]) await f.api("POST", `/api/houses/${FIXTURE.house}/inboxes/${name}/poll`);
    await waitFor(() => count(database, "SELECT count(*) AS n FROM messages WHERE origin = 'inbox'") >= 2, 20_000);
  } finally {
    await daemon.stop();
    for (const close of closers) await close();
  }
  const db = new Database(database);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.run("DELETE FROM state WHERE key LIKE 'destinations.v1.%'");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(database, OUT!);
  expect(count(OUT!, "SELECT count(*) AS n FROM inbox_events")).toBe(2);
}, 120_000);
