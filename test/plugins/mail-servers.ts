import { expect } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createSecureContext, createServer as createTLSServer, TLSSocket } from "node:tls";
import { pollSourceSchema } from "../../src/core/house-inboxes";
import { runCommand } from "../../src/infra/process";
import { tempDir } from "../helpers";

/*
 * Local fake IMAP and POP3 servers for plugin Mail's mailbox reader (P5.9a): TLS from the start or STARTTLS, each with a
 * certificate of its own made here (`mailCertificates`: for `localhost`, for another name, and for a name that resolves
 * nowhere). Plugin Mail's reader tests (test/plugins/mail-inbox.test.ts) and the step-5 gate's hosts part
 * (test/app/plugins-gate-p5-hosts.test.ts) read them.
 */

export interface CertificatePair { cert: string; key: string }
/** A certificate for `localhost` (and 127.0.0.1), one for `wrong.example`, one for `mail.household-test.invalid`. */
export interface MailCertificates { localhost: CertificatePair; wrong: CertificatePair; named: CertificatePair }

/** The name of the `named` certificate: one that resolves nowhere, so a reader reaches it only at an address it was given. */
export const NAMED_HOST = "mail.household-test.invalid";

/** Self-signed certificates for the servers, valid for a day. */
export async function mailCertificates(): Promise<MailCertificates> {
  const dir = tempDir();
  const made: Partial<Record<keyof MailCertificates, CertificatePair>> = {};
  for (const [which, name] of [["localhost", "localhost"], ["wrong", "wrong.example"], ["named", NAMED_HOST]] as const) {
    const key = join(dir, name + ".key"), cert = join(dir, name + ".pem");
    const generated = await runCommand(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}${name === "localhost" ? ",IP:127.0.0.1" : ""}`]);
    expect(generated.ok).toBe(true);
    made[which] = { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") };
  }
  return made as MailCertificates;
}

export interface MailboxOptions {
  unsupported?: boolean; rejectUpgrade?: boolean; rejectLogin?: boolean; wrongHost?: boolean; named?: boolean; oversized?: boolean; ipv6?: boolean;
  /** Its greeting held back from every connection until `release()` (a slow server: a reader waits on it meanwhile). */
  stalled?: boolean;
  /** The port it listens on (a free one unless given: a seed's mailbox keeps the port its identity was made with). */
  port?: number;
  /** Told how to close it the moment it exists (before it listens), so a setup that fails later leaks nothing. */
  dispose?: (close: () => Promise<void>) => void;
}

/**
 * A fake mailbox server on 127.0.0.1 (or IPv6's loopback alone: `ipv6`) holding `messages` (one old one to begin with);
 * every command it was sent (and whether over TLS), the name each TLS connection asked for (SNI), and its source as the
 * owner would save it (host 127.0.0.1, or `localhost` on IPv6).
 */
export async function mailbox(certificates: MailCertificates, kind: "imap" | "pop3", security: "tls" | "starttls", options: MailboxOptions = {}) {
  const messages = ["Subject: Old mail\r\nFrom: before@example.com\r\n\r\nold"], commands: { line: string; encrypted: boolean }[] = [], sockets = new Set<Socket>();
  const servernames: (string | false | null)[] = [];
  let validity = 99, accepted = 0;
  let stalled = options.stalled === true;
  const held: (() => void)[] = [];
  const pair = options.wrongHost ? certificates.wrong : options.named ? certificates.named : certificates.localhost;
  const tlsOptions = { key: pair.key, cert: pair.cert };
  const connect = (socket: Socket) => {
    const track = (socket: Socket) => { sockets.add(socket); socket.on("error", () => {}); socket.on("close", () => sockets.delete(socket)); };
    track(socket);
    if (socket instanceof TLSSocket) servernames.push(socket.servername);
    const greet = () => { if (!socket.destroyed) socket.write(kind === "pop3" ? "+OK inbox test\r\n" : "* OK IMAP4rev1 ready\r\n"); };
    if (stalled) held.push(greet); else greet();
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
  // Every connection as it is accepted, a TLS one before (and whether or not) its handshake ends.
  const raw = new Set<Socket>();
  server.on("connection", (socket: Socket) => { accepted++; raw.add(socket); socket.on("error", () => {}); socket.on("close", () => raw.delete(socket)); });
  const close = async () => {
    for (const socket of [...sockets, ...raw]) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  options.dispose?.(close);
  // Only on IPv6's loopback (`ipv6`): as a bridge that listens on ::1 alone, reached by `localhost`.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.ipv6 ? "::1" : "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const port = (server.address() as { port: number }).port;
  const source = pollSourceSchema.parse({ kind, host: options.ipv6 ? "localhost" : "127.0.0.1", port, username: "test", password: "test-only-password", security, tlsCertificate: tlsOptions.cert, ...(kind === "imap" ? { mailbox: "INBOX" } : {}) });
  return {
    source, port, commands, messages, servernames,
    /** How many connections it has accepted (a TLS one before its handshake ends). */
    connections: () => accepted,
    /** How many of its connections are open now. */
    connectedNow: () => raw.size,
    resetValidity: () => { validity++; },
    /** Holds back the greeting of every later connection (until `release`). */
    stall: () => { stalled = true; },
    /** Greets every connection held back, and every later one at once. */
    release: () => { stalled = false; for (const greet of held.splice(0)) greet(); },
    close,
  };
}
