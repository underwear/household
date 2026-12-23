import { HouseholdError } from "../core/errors";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { knownCredentialSources } from "../app/agents";
import { backupContributors } from "../app/backup-data";
import { householdConfig } from "../app/kinds";
import { listParked, removeParked, restoreParked, type ParkedView } from "../app/parked";
import { api } from "./commands";
import { releaseHeld, takeBackupLock } from "../app/backup-guard";

/**
 * With Household stopped, a change of parked data holds the backup lock for its run (as an export or an import does):
 * no import writes the same folders meanwhile, and no start comes in the middle of it.
 */
async function withParkedLock<T>(paths: Paths, work: () => Promise<T>): Promise<T> {
  const held = takeBackupLock(paths.stateDir, "parked");
  try {
    held.lock.update({ mode: "standalone" });
    return await work();
  } finally {
    releaseHeld(held, paths.stateDir);
  }
}

/** A question answered at the terminal: yes only on `y`; no terminal, no. */
async function askYes(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  process.stdout.write(question);
  for await (const line of console) return /^y(es)?$/i.test(String(line).trim());
  return false;
}

/** `house parked …`'s usage lines. */
export const PARKED_USAGE = `  house parked                   list the data a restore set aside, unused (parked), and what each needs
  house parked restore <entry> [--force]  put a parked entry back where Household uses it (--force: with Household
                                 stopped, moves what is in the way aside)
  house parked remove <entry> [--yes]  delete a parked entry for good (asked first, unless --yes)`;

/** What a parked entry is, in one line: its name, what it is, where it came from, and whether it can be restored here. */
export const parkedViewLine = (view: ParkedView) =>
  `${view.id}  ${view.label}${view.data ? ` (${view.data.id} v${view.data.version})` : ""}, ${view.files} file(s), from the backup made ${view.archive.created} by Household ${view.archive.household}: ${view.restorable ? "can be restored" : view.why}`;

/**
 * `house parked`, `house parked restore <entry> [--force]`, `house parked remove <entry>`: through the running daemon's
 * API (the admin's very routes), or, with it stopped, the same functions here. Replacing what is in the way
 * (`--force`) needs Household stopped.
 */
export async function runParked(paths: Paths, command: string | undefined, args: string[], values: { force?: boolean; json?: boolean; yes?: boolean }, confirm: (question: string) => Promise<boolean> = askYes): Promise<boolean> {
  if (command !== "parked") return false;
  const [verb, id, ...rest] = args;
  if (rest.length || (verb !== undefined && verb !== "restore" && verb !== "remove") || (verb && !id)) throw new HouseholdError("usage: house parked [restore <entry> [--force] | remove <entry> [--yes]]");
  const running = (await callControl(paths.socket, "/status")) !== undefined;
  const contributors = () => backupContributors(knownCredentialSources());
  const path = (entry: string) => `/api/parked/${entry.split("/").map(encodeURIComponent).join("/")}`;
  if (!verb) {
    const list = running ? await api<ReturnType<typeof listParked>>(paths, "GET", "/api/parked") : listParked(paths.stateDir, contributors());
    if (values.json) return (console.log(JSON.stringify(list, null, 2)), true);
    if (!list.entries.length && !list.unreadable.length) console.log("nothing parked");
    for (const view of list.entries) console.log(parkedViewLine(view));
    for (const line of list.unreadable) console.log(`cannot be read: ${line}`);
    return true;
  }
  if (verb === "remove") {
    // For good: asked first (or `--yes`).
    if (!values.yes && !(await confirm(`Remove parked ${id} for good? Its files are deleted. [y/N] `))) throw new HouseholdError("not removed (add --yes to remove without being asked)");
    if (running) await api(paths, "DELETE", path(id!));
    else await withParkedLock(paths, () => removeParked(paths.stateDir, id!));
    console.log(`removed: ${id}`);
    return true;
  }
  if (values.force && running) throw new HouseholdError("replacing what is in the way needs Household stopped: stop it, then run this again");
  const written = running
    ? (await api<{ written: string[] }>(paths, "POST", `${path(id!)}/restore`, {})).written
    : await withParkedLock(paths, async () => restoreParked(paths.stateDir, paths.configFile, id!, (await householdConfig(paths.configFile).load()).keys, contributors(), { force: values.force ?? false }));
  for (const file of written) console.log(`restored: ${file}`);
  if (!running) console.log("next: `house start`");
  return true;
}
