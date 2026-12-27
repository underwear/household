import type { Contributions, Described, PluginContext, PluginLib } from "../../plugin-api/index.ts";
import { describedMailboxes, mailboxSources } from "./sources.ts";

/*
 * Mail, a bundled plugin (p5-design.md §4.4, P5.9a), on by default: it reads the mailboxes owners set up as inboxes, the
 * source kinds `imap` and `pop3`, with its program `inbox` (inbox-mail.py) through `ctx.process`. Household hands each
 * poll its own inbox's source alone, screens and pins the mail server's address (the script connects to the address
 * Household gives it and checks TLS by the server's name), and masks what comes back before anyone reads it. Turned
 * off, mailbox inboxes are not checked, and what is kept of them stays for when it is on again. Email connections (the
 * Mail connector) are still Household's own: not this plugin's.
 */

export function describe(lib: PluginLib): Described {
  return { inboxSources: describedMailboxes(lib) };
}

export function activate(ctx: PluginContext): Contributions {
  const process = ctx.process;
  if (!process) throw ctx.lib.userError("it has no grant to run its mailbox reader");
  return { inboxSources: mailboxSources((stdin, signal) => process.run("inbox", { stdin, destinations: [{ resource: "inbox" }], timeoutMs: 60_000, signal }), ctx.lib, (slot, value) => ctx.secrets.mark(slot, value)) };
}
