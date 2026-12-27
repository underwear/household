import type { DescribedInboxSource, InboxSourceContribution, PluginLib, PollResult } from "../../plugin-api/index.ts";

/*
 * Mailboxes, the inbox source kinds `imap` and `pop3` (p5-design.md §4.4, P5.9a): read by the program `inbox`
 * (inbox-mail.py), which reads one batch of new messages and the cursor after it. Household hands each poll its own
 * inbox's source alone; the run names its destination as `inbox` (the inbox the call reads), which Household screens by
 * the class the owner's save fixed and pins to one address: the script connects to that address and checks TLS by the
 * server's name. What the script gives (items and cursors) is byte for byte what Household's own reader gave before it
 * was this plugin's, so an inbox keeps its state across the move; and its failures say the same fixed words: a code
 * the script prints, never what a server said. An address Household refused is handed on as Household says it.
 */

/** A source's fields beside `kind`, as household.yaml has always held them (strict): Household's own description of them. */
export function mailboxFields(z: PluginLib["z"]) {
  const mail = {
    host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9.:-]+$/),
    port: z.number().int().min(1).max(65535),
    username: z.string().min(1).max(320).refine(v => !/[\r\n\0]/.test(v)),
    password: z.string().min(1).max(8192).refine(v => !/[\r\n\0]/.test(v)),
    /** Omitted in older configs: implicit TLS. STARTTLS is required, never opportunistic. */
    security: z.enum(["tls", "starttls"]).optional(),
    tlsCertificate: z.string().trim().max(32768).regex(/^(?:-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+\s+-----END CERTIFICATE-----\s*)+$/, "Use PEM certificates only, never a private key").optional(),
  };
  return {
    imap: z.strictObject({ ...mail, mailbox: z.string().min(1).max(200).refine(v => !/[\r\n\0]/.test(v)).default("INBOX") }),
    pop3: z.strictObject({ ...mail }),
  };
}

/** The kinds as `describe` gives them: their fields, the password as their credential, the server as their owner destination. */
export function describedMailboxes(lib: Pick<PluginLib, "z">): DescribedInboxSource[] {
  const fields = mailboxFields(lib.z);
  return (["imap", "pop3"] as const).map((kind) => ({
    kind, label: "Mailbox", schema: fields[kind], credentials: ["password"], destination: { host: "host", port: "port" }, identity: { omit: ["password", "security", "tlsCertificate"] },
  }));
}

/** What each code the script prints says, in the owner's words (and the bots', masked): never a server's text. */
const MAIL_ERRORS: Readonly<Record<string, string>> = {
  mail: "Mail polling failed. Check server, port, connection security, credentials and folder; stable UIDs are required.",
  certificate: "Mail TLS certificate could not be verified. For Proton Bridge, export its TLS certificate and add it under Trusted certificate. Check the server name and certificate expiry too.",
  "certificate-config": "The trusted mail certificate could not be loaded. Use a PEM certificate exported by your mail server, without its private key.",
  starttls: "The mail server did not accept STARTTLS. Check its connection mode and port. No credentials were sent.",
  authentication: "Mail login was rejected. Check the username and app password. For Proton Bridge, use the password shown in Bridge, not your Proton account password.",
  tls: "Mail TLS negotiation failed. Check that connection security (TLS or STARTTLS) matches the server port.",
  connection: "The connection to the mail server failed. Check the server address and port.",
  "host-not-found": "The mail server's name could not be found. Check the server address.",
  refused: "The mail server refused the connection. Check the port, and that the server takes mail clients on it.",
  "refused-local": "Nothing on this computer answers at that port. Check the port, and that the mail bridge (Proton Mail Bridge, for example) is running.",
  unreachable: "The mail server cannot be reached from this computer. Check the network and the server address.",
  timeout: "The mail server timed out. Check host, port and connection security (TLS or STARTTLS).",
};

/** What a failure the script does not word says (it names nothing of the source). */
const POLL_FAILED = "Poll failed. Check connection, credentials and source format.";

/** An address Household refused, or a request of Household's that failed: handed on untouched (its words are Household's). */
const householdsOwn = (error: unknown): boolean => error instanceof Error && (error as { refused?: unknown }).refused !== undefined && typeof (error as { words?: unknown }).words === "string";

/** A run of the program `inbox`: its input (`{source, cursor, initial}`), cut by `signal`. */
export type RunMail = (stdin: unknown, signal: AbortSignal) => Promise<{ code: number; stdout: Uint8Array }>;

/**
 * The kinds as `activate` gives them: `poll` reads one batch from the cursor; `test` reads as a first poll does (nothing is
 * acknowledged at a mail server), so "Test connection" says how the server answers. `mark`: the source's password kept
 * out of every line Household writes.
 */
export function mailboxSources(run: RunMail, lib: Pick<PluginLib, "z" | "userError">, mark: (slot: string, value: string) => void): InboxSourceContribution[] {
  const z = lib.z;
  const errorSchema = z.object({ error: z.enum(Object.keys(MAIL_ERRORS) as [string, ...string[]]) });
  const read = async (source: Record<string, unknown>, cursor: string | undefined, initial: "new" | "latest", signal: AbortSignal): Promise<PollResult> => {
    if (typeof source.password === "string") mark(`mailbox/${String(source.host)}/${String(source.username)}`, source.password);
    let result: { code: number; stdout: Uint8Array };
    try {
      result = await run({ source, cursor, initial }, signal);
    } catch (error) {
      if (householdsOwn(error)) throw error;
      if (signal.aborted) throw lib.userError("Poll cancelled");
      // Its run refused or stopped (no slot within its time, its time up): as a failed poll of the reader always said it.
      throw lib.userError(MAIL_ERRORS.mail!);
    }
    if (signal.aborted) throw lib.userError("Poll cancelled");
    let output: unknown;
    try { output = JSON.parse(new TextDecoder().decode(result.stdout)); } catch { output = undefined; }
    if (result.code !== 0) {
      const said = errorSchema.safeParse(output);
      throw lib.userError(MAIL_ERRORS[said.success ? said.data.error : "mail"]!);
    }
    if (output === undefined || output === null || typeof output !== "object") throw lib.userError(POLL_FAILED);
    return output as PollResult;
  };
  return (["imap", "pop3"] as const).map((kind): InboxSourceContribution => ({
    kind,
    poll: (source, cursor, initial, signal) => read(source as Record<string, unknown>, cursor, initial, signal),
    // A mailbox's connection test reads it as a first poll does: nothing is acknowledged at the server.
    test: (source, signal) => read(source as Record<string, unknown>, undefined, "new", signal),
  }));
}
