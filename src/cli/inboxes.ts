import type { WriteView } from "../app/web-views";
import { HouseholdError } from "../core/errors";
import { destinationWords, type InboxView } from "../core/house-inboxes";
import type { Paths } from "../infra/paths";
import { api, textFrom } from "./commands";
import { UsageError } from "./usage";
import { say, sayJson } from "./print";

/*
 * Inboxes from the CLI: the admin's routes (`/api/houses/<workspace>/inboxes…`), with the same fields (the admin's form
 * as JSON) and the same defaults: an inbox given no name is named by its kind ("RSS feed 1"), its id made from that.
 */

export const INBOX_USAGE = `  house inbox ls <workspace>     its inboxes: id, name, kind, what it watches, bots, and how its last check went
  house inbox show <workspace> <id>  one, as JSON: the fields add and set take (credentials left empty), and its
                                 revision
  house inbox add <workspace> [<file>]
                                 a new one from JSON, from the file or stdin: {"source": {"kind": "rss", "url": "…"},
                                 "channel": "<chat>", "bots": ["<bot>"]}, and any other field of the admin's form
                                 (title, intervalSeconds, quiet, delivery, initial, enabled); no title: one by its kind
                                 ("RSS feed 1"), and its id made from it
  house inbox set <workspace> <id> [<file>]
                                 change it from JSON (as show prints it); a password, token or header value left
                                 empty stays as saved; with show's revision in it, refused if the inbox changed
                                 since (or Household restarted)
  house inbox pause <workspace> <id>   stop checking and delivering it, once applied; its settings stay
  house inbox resume <workspace> <id>  check it again (its address is checked again first)
  house inbox rm <workspace> <id>   remove it; its history stays
  house inbox run <workspace> <id>  check it now`;

const enc = encodeURIComponent;
const inboxes = (house: string) => `/api/houses/${enc(house)}/inboxes`;

/** An inbox as the CLI shows and takes it: its bots under `bots` (the admin's form calls them `pets`). */
const shown = ({ pets, ...inbox }: InboxView["inbox"]) => ({ ...inbox, bots: pets });
const sent = ({ bots, ...fields }: Record<string, unknown>) => (bots === undefined ? fields : { ...fields, pets: bots });

/** The admin's form as JSON, from a file or stdin. */
async function form(file: string | undefined): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try { parsed = JSON.parse(await textFrom(file)); } catch { throw new UsageError("an inbox is JSON (the admin's form), from a file or stdin"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UsageError("an inbox is a JSON object");
  return parsed as Record<string, unknown>;
}

/** «2 failed checks: <why>», «checked 2026-12-19 10:04», or «not checked yet»; its workspace paused first, with why. */
function health(status: InboxView["status"]): string {
  if (status.paused !== undefined) return `not checked while its workspace is paused: ${status.paused}`;
  // The Inboxes plugin off or not working: its words say so (nothing is checked; settings and events are kept).
  if (status.off !== undefined) return status.off;
  if (status.unavailable !== undefined) return status.unavailable;
  if (status.error) return `${status.failures} failed check${status.failures === 1 ? "" : "s"}: ${status.error}`;
  return status.lastCheck ? `checked ${status.lastCheck.slice(0, 16).replace("T", " ")} UTC` : "not checked yet";
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runInboxes(paths: Paths, command: string | undefined, args: string[]): Promise<boolean> {
  if (command !== "inbox") return false;
  const [verb, house, id, file] = args;
  if (verb === "ls" && house && args.length === 2) {
    const views = await api<InboxView[]>(paths, "GET", inboxes(house));
    if (views.length === 0) say("no inboxes");
    for (const { inbox, target, status, destination } of views) {
      // Where it is reached, when the owner has something to look at: unavailable, waiting for its address, or pinned to a local address.
      const reach = destination && (destination.state !== "classified" || destination.class === "local") ? `  ${destinationWords(destination)}` : "";
      say(`${inbox.name}  "${inbox.title}"  ${inbox.source.kind}${target ? ` ${target}` : ""}  ${inbox.enabled ? `every ${inbox.intervalSeconds} s` : "paused"}  bots: ${inbox.pets.join(", ") || "-"}  ${health(status)}${status.pendingCount ? `  ${status.pendingCount} waiting` : ""}${reach}`);
    }
    return true;
  }
  if (verb === "show" && house && id && args.length === 3) {
    const found = (await api<InboxView[]>(paths, "GET", inboxes(house))).find((view) => view.inbox.name === id);
    if (!found) throw new HouseholdError(`workspace '${house}' has no inbox '${id}': house inbox ls ${house}`);
    // With its revision: `set` gives it back, refused once the inbox changed since.
    sayJson({ ...shown(found.inbox), ...(found.revision === undefined ? {} : { revision: found.revision }) });
    return true;
  }
  if (verb === "add" && house && args.length <= 3) {
    // Another inbox's revision (a copy of what show printed) names nothing here.
    const { revision: _revision, ...fields } = await form(id);
    const before = new Set((await api<InboxView[]>(paths, "GET", inboxes(house))).map((view) => view.inbox.name));
    const answer = await api<WriteView>(paths, "POST", inboxes(house), sent(fields));
    // Its name and id as made, when none were given (by its kind): read back as the admin shows them.
    const added = (await api<InboxView[]>(paths, "GET", inboxes(house))).find((view) => !before.has(view.inbox.name))?.inbox;
    say(`inbox ${added ? `${added.name} ("${added.title}") ` : ""}added to workspace '${house}'${answer.destination ? `; ${destinationWords(answer.destination)}` : ""}${answer.applying ? " (saved; Household is still applying it)" : ""}`);
    return true;
  }
  if (verb === "set" && house && id && args.length <= 4) {
    const fields = await form(file);
    if (fields.name !== undefined && fields.name !== id) throw new UsageError("an inbox's id cannot be changed: leave name out, or give its own");
    const answer = await api<WriteView>(paths, "PUT", `${inboxes(house)}/${enc(id)}`, sent({ ...fields, name: id }));
    say(`inbox ${id} of workspace '${house}' changed${answer.destination ? `; ${destinationWords(answer.destination)}` : ""}${answer.applying ? " (saved; Household is still applying it)" : ""}`);
    return true;
  }
  if ((verb === "pause" || verb === "resume") && house && id && args.length === 3) {
    const answer = await api<WriteView>(paths, "PUT", `${inboxes(house)}/${enc(id)}/enabled`, { enabled: verb === "resume" });
    const pending = answer.applying ? " (saved; Household is still applying it: house status shows when it is done)" : "";
    if (verb === "pause") say(`inbox ${id} of workspace '${house}' paused: once applied, nothing is checked or delivered until it is resumed${pending}`);
    else say(`inbox ${id} of workspace '${house}' resumed${answer.destination ? `; ${destinationWords(answer.destination)}` : ""}${pending}`);
    return true;
  }
  if (verb === "rm" && house && id && args.length === 3) {
    const answer = await api<WriteView>(paths, "DELETE", `${inboxes(house)}/${enc(id)}`);
    say(`inbox ${id} removed from workspace '${house}'; its history stays${answer.applying ? " (saved; Household is still applying it: it may be checked once more until then; house status shows when it is done)" : ""}`);
    return true;
  }
  if (verb === "run" && house && id && args.length === 3) {
    const view = await api<InboxView>(paths, "POST", `${inboxes(house)}/${enc(id)}/poll`);
    say(`inbox ${id}: ${health(view.status)}`);
    return true;
  }
  return false;
}
