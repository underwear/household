import { beforeAll, expect, test } from "bun:test";
import { createServer as createTLSServer, createSecureContext, TLSSocket } from "node:tls";
import { createServer, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../../src/infra/process";
import { runScript, runsDir } from "../../src/infra/plugin-process";
import { pluginLib } from "../../src/app/plugin-host";
import { knownInboxKind } from "../../src/core/inbox-kinds";
import { pollSourceSchema, type PollSource } from "../../src/core/house-inboxes";
import { describedMailboxes, mailboxSources } from "../../src/plugins/mail/sources";
import { describe as describeMail } from "../../src/plugins/mail/daemon";
import helper from "../../src/plugins/mail/inbox-mail.py" with { type: "text" };
// Household 0.25.1's own reader (src/infra/inbox-mail.py then, run by core): what an upgraded inbox's state was kept by.
import released from "../fixtures/inbox-mail-v0.25.1/inbox-mail.py" with { type: "text" };
import { tempDir } from "../helpers";

/*
 * Plugin Mail's mailbox reader (P5.9a; Household's own before, test/infra/inbox-mail.test.ts): its program
 * (inbox-mail.py) against local fake IMAP and POP3 servers, TLS and STARTTLS, run as `ctx.process` runs it (its input in
 * the envelope, the address Household pinned in `household.connect`), and the plugin's words for each failure: byte for
 * byte what Household's reader said and kept. It connects only to the pinned address and checks TLS by the server's name.
 */

const PYTHON = Bun.which("python3")!;
const lib = pluginLib();
let certificate: string, privateKey: string, wrongCertificate: string, wrongKey: string, namedCertificate: string, namedKey: string;
beforeAll(async () => {
  const dir = tempDir();
  for (const name of ["localhost", "wrong.example", "mail.household-test.invalid"]) {
    const key = join(dir, name + ".key"), cert = join(dir, name + ".pem");
    const generated = await runCommand(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}${name === "localhost" ? ",IP:127.0.0.1" : ""}`]);
    expect(generated.ok).toBe(true);
    if (name === "localhost") { certificate = readFileSync(cert, "utf8"); privateKey = readFileSync(key, "utf8"); }
    else if (name === "wrong.example") { wrongCertificate = readFileSync(cert, "utf8"); wrongKey = readFileSync(key, "utf8"); }
    else { namedCertificate = readFileSync(cert, "utf8"); namedKey = readFileSync(key, "utf8"); }
  }
});

const old = "Subject: Old mail\r\nFrom: before@example.com\r\n\r\nold";
const fresh = "Subject: =?UTF-8?B?TmV3IG1haWw=?=\r\nFrom: sender@example.com\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello inbox</p><script>do bad things</script>";
async function mailbox(kind: "imap" | "pop3", security: "tls" | "starttls", options: { unsupported?: boolean; rejectUpgrade?: boolean; rejectLogin?: boolean; wrongHost?: boolean; named?: boolean; oversized?: boolean; ipv6?: boolean } = {}) {
  const messages = [old], commands: { line: string; encrypted: boolean }[] = [], sockets = new Set<Socket>();
  let validity = 99;
  const tlsOptions = { key: options.wrongHost ? wrongKey : options.named ? namedKey : privateKey, cert: options.wrongHost ? wrongCertificate : options.named ? namedCertificate : certificate };
  const connect = (socket: Socket) => {
    const track = (socket: Socket) => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); };
    track(socket);
    socket.write(kind === "pop3" ? "+OK inbox test\r\n" : "* OK IMAP4rev1 ready\r\n");
    let buffered = "", encrypted = security === "tls";
    const read = (data: Buffer) => {
      buffered += data.toString();
      for (;;) {
        const end = buffered.indexOf("\r\n"); if (end < 0) break;
        const line = buffered.slice(0, end); buffered = buffered.slice(end + 2);
        commands.push({ line, encrypted });
        const [tag, command, ...args] = line.split(" ");
        const upgrade = () => {
          if (options.rejectUpgrade) { socket.write(kind === "imap" ? `${tag} NO upgrade refused\r\n` : "-ERR upgrade refused\r\n"); return; }
          socket.write(kind === "imap" ? `${tag} OK begin TLS\r\n` : "+OK begin TLS\r\n");
          socket.removeListener("data", read);
          socket = new TLSSocket(socket, { isServer: true, secureContext: createSecureContext(tlsOptions) });
          encrypted = true; track(socket); socket.on("data", read);
        };
        if (kind === "pop3") {
          if (tag === "CAPA") socket.write("+OK\r\nUIDL\r\n" + (!encrypted && !options.unsupported ? "STLS\r\n" : "") + ".\r\n");
          else if (tag === "STLS") upgrade();
          else if (tag === "UIDL") socket.write("+OK\r\n" + messages.map((_, i) => `${i + 1} stable-${i + 1}\r\n`).join("") + ".\r\n");
          else if (tag === "LIST") socket.write(`+OK ${command} ${Buffer.byteLength(messages[Number(command) - 1]!)}\r\n`);
          else if (tag === "RETR" || tag === "TOP") socket.write("+OK\r\n" + messages[Number(command) - 1] + "\r\n.\r\n");
          else if (tag === "QUIT") socket.end("+OK bye\r\n");
          else if (options.rejectLogin && tag === "PASS") socket.write("-ERR test-only-password rejected\r\n");
          else socket.write("+OK\r\n");
        } else {
          const ok = () => socket.write(`${tag} OK completed\r\n`);
          if (command === "CAPABILITY") { socket.write("* CAPABILITY IMAP4rev1" + (!encrypted && !options.unsupported ? " STARTTLS" : "") + "\r\n"); ok(); }
          else if (command === "STARTTLS") upgrade();
          else if (command === "LOGIN") { if (options.rejectLogin) socket.write(`${tag} NO test-only-password rejected\r\n`); else ok(); }
          else if (command === "EXAMINE") { socket.write(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY ${validity}] stable\r\n* OK [UIDNEXT ${messages.length + 1}] next\r\n`); ok(); }
          else if (command === "UID" && args[0] === "SEARCH") { socket.write("* SEARCH " + messages.map((_, i) => i + 1).join(" ") + "\r\n"); ok(); }
          else if (command === "UID" && args[0] === "FETCH") {
            const n = Number(args[1]), raw = messages[n - 1]!;
            socket.write(`* ${n} FETCH (UID ${n} BODY[]<0> {${options.oversized ? 65537 : Buffer.byteLength(raw)}}\r\n${raw})\r\n`); ok();
          } else if (command === "LOGOUT") socket.end(`* BYE\r\n${tag} OK logout\r\n`);
          else socket.write(`${tag} BAD unsupported\r\n`);
        }
      }
    };
    socket.on("data", read);
  };
  const server = security === "tls" ? createTLSServer(tlsOptions, connect) : createServer(connect);
  // Only on IPv6's loopback (`ipv6`): as a bridge that listens on ::1 alone, reached by `localhost`.
  await new Promise<void>(resolve => server.listen(0, options.ipv6 ? "::1" : "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const source = pollSourceSchema.parse({ kind, host: options.ipv6 ? "localhost" : "127.0.0.1", port, username: "test", password: "test-only-password", security, tlsCertificate: tlsOptions.cert, ...(kind === "imap" ? { mailbox: "INBOX" } : {}) });
  return { source, commands, messages, resetValidity: () => { validity++; }, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
const runs = runsDir(join(tempDir(), "plugins"));
/** Its program as `ctx.process` runs it: `stdin` in the envelope, connecting to `address` (Household's pin) for the source's server. */
async function run(stdin: unknown, address: string | string[] = "127.0.0.1", connect?: unknown[]) {
  const input = stdin as { source: { host: string; port: number } };
  const addresses = Array.isArray(address) ? address : [address];
  const envelope = { input: stdin, household: { connect: connect ?? [{ host: input.source.host, port: input.source.port, address: addresses[0], addresses }] } };
  const outcome = await runScript({ python: PYTHON, root: runs, plugin: "mail", script: helper, stdin: JSON.stringify(envelope), deadline: Date.now() + 10_000, maxStdout: 16 * 1024 * 1024, signal: new AbortController().signal });
  if (outcome.ended !== "exited") throw new Error(`not exited: ${JSON.stringify(outcome)}`);
  return { code: outcome.code, stdout: outcome.stdout };
}
const rawPoll = async (source: PollSource, initial = "new", address?: string) => {
  const result = await run({ source, initial }, address);
  return { ok: result.code === 0, stdout: new TextDecoder().decode(result.stdout), stderr: "" };
};
/** The plugin's `poll` (its words for each failure), over its program run as above. */
const sources = (address?: string | string[]) => mailboxSources((stdin) => run(stdin, address), lib, () => {});
const poll = (source: PollSource, cursor?: string, address?: string | string[]) => sources(address).find((each) => each.kind === source.kind)!.poll(source, cursor, "new", new AbortController().signal, "Mail", "scope");

for (const kind of ["pop3", "imap"] as const) for (const security of ["tls", "starttls"] as const) {
  test(`${kind} ${security}: verified TLS, baseline, new mail, MIME, dedup and read-only commands`, async () => {
    const m = await mailbox(kind, security);
    try {
      // Missing security preserves the pre-existing implicit TLS behavior.
      const source = { ...m.source, ...(security === "tls" ? { security: undefined } : {}) };
      const baseline = await poll(source);
      expect(baseline.items).toHaveLength(0);
      m.messages.push(fresh);
      const next = await poll(source, baseline.cursor);
      expect(next.items).toHaveLength(1);
      expect(next.items[0]!.title).toBe("New mail");
      expect(next.items[0]!.text).toContain("Hello inbox");
      expect(next.items[0]!.text).not.toContain("do bad things");
      // The connection is no content: not its folder or server.
      expect(Object.keys(next.items[0]!.metadata ?? {})).not.toContain("mailbox");
      for (const part of ["127.0.0.1", "INBOX"]) expect(JSON.stringify(next.items[0]!.metadata ?? {})).not.toContain(part);
      expect((await poll(source, next.cursor)).items).toHaveLength(0);
      if (kind === "imap") {
        m.resetValidity();
        expect((await poll(source, next.cursor)).items).toHaveLength(0);
        expect(m.commands.some(c => c.line.includes("EXAMINE"))).toBe(true);
        expect(m.commands.some(c => c.line.includes("BODY.PEEK[]"))).toBe(true);
      }
      const auth = m.commands.filter(c => /\b(LOGIN|USER|PASS)\b/.test(c.line));
      expect(auth.length).toBeGreaterThan(0);
      expect(auth.every(c => c.encrypted)).toBe(true);
      expect(m.commands.some(c => /\b(DELE|STORE|EXPUNGE)\b/.test(c.line))).toBe(false);
      if (security === "starttls") expect(m.commands.some(c => /\b(STARTTLS|STLS)\b/.test(c.line))).toBe(true);
      const start = m.commands.length;
      const untrusted = { ...source, tlsCertificate: undefined };
      const rejected = await rawPoll(untrusted);
      expect(rejected.ok).toBe(false);
      expect(JSON.parse(rejected.stdout).error).toBe("certificate");
      await expect(poll(untrusted)).rejects.toThrow("certificate could not be verified");
      expect(m.commands.slice(start).some(c => /\b(LOGIN|USER|PASS)\b/.test(c.line))).toBe(false);
      expect(rejected.stdout + rejected.stderr).not.toContain("test-only-password");
    } finally { await m.close(); }
  }, 15000);

  test(`${kind} ${security}: rejects a trusted certificate for another hostname`, async () => {
    const m = await mailbox(kind, security, { wrongHost: true });
    try {
      await expect(poll(m.source)).rejects.toThrow("certificate could not be verified");
      expect(m.commands.some(c => /\b(LOGIN|USER|PASS)\b/.test(c.line))).toBe(false);
    } finally { await m.close(); }
  });

  test(`${kind} ${security}: safe authentication error without server text or password`, async () => {
    const m = await mailbox(kind, security, { rejectLogin: true });
    try {
      const result = await rawPoll(m.source);
      expect(JSON.parse(result.stdout)).toEqual({ error: "authentication" });
      expect(result.stdout + result.stderr).not.toContain("test-only-password");
      await expect(poll(m.source)).rejects.toThrow("Mail login was rejected");
    } finally { await m.close(); }
  });
}

for (const kind of ["imap", "pop3"] as const) for (const failure of ["unsupported", "rejectUpgrade"] as const) {
  test(`${kind} STARTTLS ${failure}: never falls back or sends credentials`, async () => {
    const m = await mailbox(kind, "starttls", { [failure]: true });
    try {
      await expect(poll(m.source)).rejects.toThrow("did not accept STARTTLS");
      expect(m.commands.some(c => /\b(LOGIN|USER|PASS)\b/.test(c.line))).toBe(false);
    } finally { await m.close(); }
  });
}

for (const security of ["tls", "starttls"] as const) test(`IMAP ${security}: oversized literals remain bounded`, async () => {
  const m = await mailbox("imap", security, { oversized: true });
  try {
    const result = await rawPoll(m.source, "latest");
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.stdout).error).toBe("mail");
  } finally { await m.close(); }
});

test("mail config accepts old TLS and STARTTLS with public certificates, refuses plaintext and private keys", () => {
  for (const kind of ["imap", "pop3"] as const) {
    const source = { kind, host: "127.0.0.1", port: 1143, username: "test", password: "test-only" };
    expect(pollSourceSchema.safeParse(source).success).toBe(true);
    expect(pollSourceSchema.safeParse({ ...source, security: "starttls", tlsCertificate: certificate }).success).toBe(true);
    for (const fields of [{ security: "none" }, { tlsCertificate: privateKey }, { tlsCertificate: certificate + privateKey }, { tlsCertificate: "/path/to/cert" }]) {
      expect(pollSourceSchema.safeParse({ ...source, ...fields }).success).toBe(false);
    }
  }
});

test("invalid PEM data reports a safe actionable error", async () => {
  const source = pollSourceSchema.parse({ kind: "imap", host: "127.0.0.1", port: 1143, username: "test", password: "test-only", tlsCertificate: "-----BEGIN CERTIFICATE-----\nYmFk\n-----END CERTIFICATE-----" });
  await expect(poll(source)).rejects.toThrow("certificate could not be loaded");
});

test("a mailbox that cannot be reached says why: nothing answering at a local port (a name that does not resolve is Household's screen's to say: it never runs)", async () => {
  const listening = createServer();
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  const { port } = listening.address() as { port: number };
  await new Promise<void>((resolve) => listening.close(() => resolve()));
  const source = (host: string, at: number) => pollSourceSchema.parse({ kind: "imap", host, port: at, username: "u", password: "p" });
  await expect(poll(source("127.0.0.1", port))).rejects.toThrow("Nothing on this computer answers at that port. Check the port, and that the mail bridge (Proton Mail Bridge, for example) is running.");
});

for (const kind of ["imap", "pop3"] as const) for (const security of ["tls", "starttls"] as const) {
  test(`${kind} ${security}: it connects to the address Household pinned and checks TLS by the server's name, never resolving it`, async () => {
    // A name that resolves nowhere, its server's certificate for that name: reached only at the pinned address.
    const m = await mailbox(kind, security, { named: true });
    try {
      const named = { ...m.source, host: "mail.household-test.invalid", tlsCertificate: namedCertificate } as PollSource;
      expect((await poll(named)).items).toHaveLength(0);
      // The same server, its certificate checked by the name Household connected for: another name is refused before login.
      const start = m.commands.length;
      await expect(poll({ ...named, host: "localhost" } as PollSource)).rejects.toThrow("certificate could not be verified");
      expect(m.commands.slice(start).some(c => /\b(LOGIN|USER|PASS)\b/.test(c.line))).toBe(false);
    } finally { await m.close(); }
  }, 15000);
}

test("its program runs only with the one destination Household pinned for the inbox's own server: none, two, or another server's refused before any connection", async () => {
  const m = await mailbox("imap", "tls");
  try {
    const at = (connect: unknown[]) => run({ source: m.source, initial: "new" }, undefined, connect);
    const said = (result: { code: number; stdout: Uint8Array }) => [result.code, JSON.parse(new TextDecoder().decode(result.stdout))];
    const mailbox = m.source as unknown as { host: string; port: number };
    const own = { host: mailbox.host, port: mailbox.port, address: "127.0.0.1" };
    for (const connect of [[], [own, own], [{ ...own, host: "elsewhere.example" }], [{ ...own, port: 1 }]]) expect(said(await at(connect))).toEqual([1, { error: "mail" }]);
    expect(m.commands).toHaveLength(0);
  } finally { await m.close(); }
});

test("its description is Household's own of the kinds: the fingerprint, masking and redaction of an inbox never change with the move", () => {
  const described = describedMailboxes(lib);
  expect(describeMail(lib).inboxSources?.map((each) => each.kind)).toEqual(["imap", "pop3"]);
  for (const each of described) {
    const { schema, ...rest } = each;
    const { schema: coreSchema, ...core } = knownInboxKind(each.kind)!;
    expect(rest).toEqual(core);
    const base = { host: " mail.example.com ", port: 993, username: "u", password: "p" };
    for (const value of [base, { ...base, security: "starttls" }, { ...base, security: "none" }, { ...base, port: 0 }, { ...base, mailbox: "Archive" }, { ...base, tlsCertificate: certificate }, { ...base, tlsCertificate: privateKey }, { ...base, extra: 1 }, {}]) {
      expect(JSON.stringify(schema.safeParse(value))).toBe(JSON.stringify(coreSchema.safeParse(value)));
    }
  }
});

test("its words: a run Household refused or stopped is the reader's failure; an address Household refused is handed on untouched; a cancelled poll says so", async () => {
  const source = pollSourceSchema.parse({ kind: "imap", host: "mail.example.com", port: 993, username: "u", password: "p" });
  const refused = Object.assign(new Error("plugin Mail mail.example.com now resolves elsewhere"), { refused: true, words: "mail.example.com now resolves elsewhere" });
  const marks: string[] = [];
  const reader = (fail: unknown) => mailboxSources(async () => { throw fail; }, lib, (slot) => marks.push(slot))[0]!;
  await expect(reader(refused).poll(source, undefined, "new", new AbortController().signal, "Mail", "scope")).rejects.toBe(refused);
  await expect(reader(new Error("its program inbox did not finish within 60 s, and was stopped")).poll(source, undefined, "new", new AbortController().signal, "Mail", "scope")).rejects.toThrow("Mail polling failed. Check server, port, connection security, credentials and folder; stable UIDs are required.");
  const aborted = new AbortController(); aborted.abort();
  await expect(reader(new Error("stopped")).poll(source, undefined, "new", aborted.signal, "Mail", "scope")).rejects.toThrow("Poll cancelled");
  // Its password marked for redaction before anything runs.
  expect(marks).toEqual(["mailbox/mail.example.com/u", "mailbox/mail.example.com/u", "mailbox/mail.example.com/u"]);
  // An exit with no code it knows, or output that is no JSON: the reader's own failure, never what it printed.
  const printed = (code: number, text: string) => mailboxSources(async () => ({ code, stdout: new TextEncoder().encode(text) }), lib, () => {})[0]!.poll(source, undefined, "new", new AbortController().signal, "Mail", "scope");
  await expect(printed(1, JSON.stringify({ error: "server said test-only-password" }))).rejects.toThrow("Mail polling failed.");
  await expect(printed(1, "Traceback: test-only-password")).rejects.toThrow("Mail polling failed.");
  await expect(printed(0, "not json")).rejects.toThrow("Poll failed. Check connection, credentials and source format.");
  // Valid JSON that is no poll result (another shape, past its bounds): the same words, checked here as the reader did.
  await expect(printed(0, JSON.stringify({ items: "x" }))).rejects.toThrow("Poll failed. Check connection, credentials and source format.");
  await expect(printed(0, JSON.stringify({ items: [], cursor: "c".repeat(2_000_000) }))).rejects.toThrow("Poll failed. Check connection, credentials and source format.");
  // The server's name not resolving just now (Household's screen, no rule refusing it): the reader's words for it.
  const unresolved = Object.assign(new Error("plugin Mail mail.example.com could not be resolved"), { refused: false, words: "mail.example.com could not be resolved" });
  await expect(reader(unresolved).poll(source, undefined, "new", new AbortController().signal, "Mail", "scope")).rejects.toThrow("The mail server's name could not be found. Check the server address.");
});

for (const kind of ["imap", "pop3"] as const) for (const security of ["tls", "starttls"] as const) {
  test(`${kind} ${security}: what it reads and keeps is byte for byte what Household 0.25.1's reader did; a cursor that reader kept goes on with nothing twice`, async () => {
    const m = await mailbox(kind, security);
    try {
      const old = async (cursor: string | undefined, initial: "new" | "latest") => {
        const result = await runCommand(["python3", "-I", "-X", "utf8", "-c", released], { stdin: JSON.stringify({ source: m.source, cursor, initial }), timeoutMs: 10_000 });
        expect(result.ok).toBe(true);
        return JSON.parse(result.stdout) as unknown;
      };
      const now = (cursor: string | undefined, initial: "new" | "latest") => sources().find((each) => each.kind === kind)!.poll(m.source, cursor, initial, new AbortController().signal, "Mail", "scope");
      // A first check, either way: the same items and cursor.
      for (const initial of ["new", "latest"] as const) expect(await now(undefined, initial)).toEqual(await old(undefined, initial) as never);
      // Its baseline kept by 0.25.1; new mail arrives; the plugin goes on from that cursor: the new message once, the same
      // cursor 0.25.1 would have kept.
      const kept = (await old(undefined, "new")) as { cursor: string };
      m.messages.push(fresh);
      const next = await now(kept.cursor, "new");
      expect(next.items.map((item) => item.title)).toEqual(["New mail"]);
      expect(next).toEqual(await old(kept.cursor, "new") as never);
      expect((await now(next.cursor, "new")).items).toHaveLength(0);
      // Back to 0.25.1 (a downgrade): its reader goes on from the cursor the plugin kept, nothing twice.
      expect(((await old(next.cursor, "new")) as { items: unknown[] }).items).toHaveLength(0);
    } finally { await m.close(); }
  }, 20000);
}

test("the registry names its program's script as a text import (what the release binary carries): the file, byte for byte", async () => {
  const { bundledPlugins, LEGACY_GRANTS } = await import("../../src/app/plugins");
  const mail = bundledPlugins().find((each) => (each.manifest as { household: { id: string } }).household.id === "mail")!;
  const loaded = (await mail.scripts!.inbox!()) as { default: string };
  expect(loaded.default).toBe(readFileSync(join(import.meta.dir, "../../src/plugins/mail/inbox-mail.py"), "utf8"));
  // Its kinds and its programs are the registry's to give: no other id provides imap or pop3, and no local plugin runs programs.
  expect(LEGACY_GRANTS.mail).toEqual({ inboxSources: ["imap", "pop3"], grants: ["process"] });
});

/** Whether this computer listens on IPv6's loopback (some CI containers have none): the IPv6-only rows skip without it. */
const IPV6 = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "::1", () => probe.close(() => resolve(true)));
});

for (const kind of ["imap", "pop3"] as const) {
  test.skipIf(!IPV6)(`${kind}: a bridge listening on IPv6's loopback alone, reached by localhost: tried after 127.0.0.1 refuses, in Household's order, TLS checked by the name; a cursor Household 0.25.1 kept goes on`, async () => {
    const m = await mailbox(kind, "tls", { ipv6: true });
    try {
      // As Household approves localhost: both loopback addresses, IPv4 first.
      const approved = ["127.0.0.1", "0:0:0:0:0:0:0:1"];
      const old = async (cursor?: string) => JSON.parse((await runCommand(["python3", "-I", "-X", "utf8", "-c", released], { stdin: JSON.stringify({ source: m.source, cursor, initial: "new" }), timeoutMs: 10_000 })).stdout) as { cursor: string; items: unknown[] };
      const kept = await old();
      m.messages.push(fresh);
      const next = await poll(m.source, kept.cursor, approved);
      expect(next.items.map((item) => item.title)).toEqual(["New mail"]);
      // Only the approved addresses: IPv4's alone never reaches it.
      await expect(poll(m.source, next.cursor, ["127.0.0.1"])).rejects.toThrow("Nothing on this computer answers at that port");
    } finally { await m.close(); }
  }, 20000);
}
