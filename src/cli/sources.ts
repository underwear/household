import { HouseholdError } from "../core/errors";
import { hostsOutside } from "../core/secrets";
import type { FormField } from "../core/plugin";
import { accountsLine, outcomeLines, type AccountsOutcome, type SourceSummary, type WorkspaceAccountsView } from "../core/secret-sources";
import type { Paths } from "../infra/paths";
import type { SecretView } from "../app/web-views";
import { api } from "./commands";
import { inline, say } from "./print";
import { consoleTerminal, hiddenBlock, hiddenLine } from "./terminal";
import { UsageError } from "./usage";

/*
 * Secrets whose value comes from a plugin's credential source (a GitHub App's installation tokens), from the CLI: the
 * daemon's routes, as the admin calls them (`/api/houses/<workspace>/sources…`, `POST …/secrets` with `from`). An
 * account is added by the source's form: its fields as `--set <key>=<value>`, or asked here; a secret field (a private
 * key) never on the command line, where the shell's history and the process list keep it: asked hidden at a terminal,
 * or piped in.
 */

export const SOURCE_USAGE = `  house secret add <workspace> <name> --from <source> [--account <id>] [--hosts h1,h2] --env VAR [--header <name>] [--note <text>] [--set <field>=<value>]...
                                 a secret whose value a plugin's credential source gives (--from github-app: a GitHub
                                 App's installation tokens, renewed by Household): bots get a placeholder in VAR, as for
                                 any secret. --account names an account the workspace has (house secret source ls);
                                 without it, one is added first by the source's form: its fields --set or asked, its
                                 secret ones (a private key) asked hidden or piped in, never on the command line.
                                 --hosts: fewer of the source's hosts (all of them when left out)
  house secret source ls <workspace>
                                 the credential sources, whether each can be used, and each account the workspace has
                                 with the secrets that use it
  house secret source set <workspace> <source> <account> [--set <field>=<value>]... [--clear <field>]...
                                 change an account (a GitHub App installation's repositories and permissions): only the
                                 fields named change; --clear lifts a field's restriction (all repositories, say). Only
                                 what its source lets change; anything else, remove it and add it again
  house secret source rm <workspace> <source> <account>
                                 remove an account: what its plugin keeps for it (a private key) is deleted at once;
                                 refused while a secret uses it
  house secret source prune <workspace>
                                 delete the accounts of a workspace name that is not in household.yaml (deleted keeping
                                 them, or removed by hand; house doctor lists them): exactly those listed now. A
                                 workspace of that name can't be created through Household until they are pruned`;

export interface SourceValues {
  from: string;
  account?: string;
  hosts?: string;
  env?: string;
  header?: string;
  note?: string;
  value?: string;
  set?: string[];
}

/** How a command reads a form's fields here: a secret one hidden at a terminal (else from stdin), another asked. */
export interface FormIo {
  /** A secret field's value. */
  secret(field: FormField): Promise<string>;
  /** Whether fields left out may be asked (a terminal); else they are left out. */
  interactive: boolean;
  ask(question: string): Promise<string>;
}

/** The real terminal's: hidden (several lines for a multiline field, until its END line or Ctrl-D) or piped in whole. */
export const terminalForm = (): FormIo => ({
  secret: async (field) => {
    if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
    return field.type === "string" && field.multiline ? hiddenBlock(`${field.label} (hidden; paste it, then Enter after its last line, or Ctrl-D): `) : hiddenLine(`${field.label} (hidden): `);
  },
  interactive: Boolean(process.stdin.isTTY),
  ask: (question) => consoleTerminal().ask(question),
});

const enc = encodeURIComponent;
const listOf = (text: string | undefined) => text?.split(",").map((each) => each.trim()).filter(Boolean);
const isSecret = (field: FormField) => field.type === "string" && field.secret === true;

/** A field's value as typed (`--set` or asked): an option's value, several, a switch, or the text. */
function fieldValue(field: FormField, text: string): unknown {
  if (field.type === "boolean") {
    if (!["true", "false", "yes", "no", "on", "off"].includes(text)) throw new UsageError(`${inline(field.label)} is true or false`);
    return ["true", "yes", "on"].includes(text);
  }
  if (field.type === "enums") return listOf(text) ?? [];
  return text;
}

/**
 * A form's fields: `--set` for the plain ones (never a secret one), the rest asked at a terminal; its secret ones read
 * as `io` reads them. Only one secret field may come piped in.
 */
async function formFields(fields: readonly FormField[], given: readonly string[], io: FormIo): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const pair of given) {
    const at = pair.indexOf("=");
    if (at <= 0) throw new UsageError("a form's field is --set <field>=<value>");
    const key = pair.slice(0, at);
    const field = fields.find((each) => each.key === key);
    if (!field) throw new UsageError(`the form has no field ${inline(key)}: its fields are ${fields.map((each) => each.key).join(", ")}`);
    if (isSecret(field)) throw new UsageError(`${inline(field.label)} is a secret: it never goes on the command line, where the shell's history and the process list keep it: leave it out, and paste it when asked (hidden) or pipe it in`);
    out[key] = fieldValue(field, pair.slice(at + 1));
  }
  const secrets = fields.filter(isSecret);
  if (secrets.length > 1 && !io.interactive) throw new UsageError(`pipe in only one secret: ${secrets.map((field) => field.label).join(", ")} are asked at a terminal`);
  for (const field of fields) {
    if (Object.hasOwn(out, field.key)) continue;
    if (isSecret(field)) {
      const value = await io.secret(field);
      if (!value) throw new HouseholdError(`${inline(field.label)}: nothing was given; nothing was added`);
      out[field.key] = value;
    } else if (io.interactive) {
      const typed = await io.ask(`${field.label}${field.hint ? ` (${field.hint})` : ""}: `);
      if (typed) out[field.key] = fieldValue(field, typed);
    }
  }
  return out;
}

/** The source `id` in workspace `house`, as the daemon lists it; refused when there is none or it can't be used now. */
async function sourceOf(paths: Paths, house: string, id: string): Promise<SourceSummary> {
  const sources = await api<SourceSummary[]>(paths, "GET", `/api/houses/${enc(house)}/sources`);
  const found = sources.find((each) => each.id === id);
  if (!found) throw new UsageError(sources.length ? `a credential source is one of: ${sources.map((each) => each.id).join(", ")}` : "no plugin installed provides a credential source");
  if (found.unavailable) throw new HouseholdError(`${inline(found.label)} can't be used now: ${inline(found.unavailable)}${found.unavailable.includes("(off)") ? ` (house plugin enable ${found.plugin})` : ""}`);
  return found;
}

/**
 * `house secret add <workspace> <name> --from <source>`: an account the workspace has (`--account`), or one added
 * first by the source's form; then the secret from it, through the daemon's route. Resolves to what is said.
 */
export async function addSecretFrom(paths: Paths, house: string, name: string, values: SourceValues, io: FormIo = terminalForm()): Promise<string[]> {
  if (values.value !== undefined) throw new UsageError("a secret from a credential source takes no --value: its source gives it");
  if (!values.env) throw new UsageError("say the variable bots find its placeholder in: --env VAR");
  const source = await sourceOf(paths, house, values.from);
  const hosts = listOf(values.hosts);
  // A host the source gives no values for: the secret's placeholder is refused there (403), never filled. Said, as the
  // admin's dialog says it.
  const outside = hostsOutside(hosts ?? [], source.hosts);
  const warning = outside.length ? [`warning: ${source.label} gives values only for ${source.hosts.join(", ")}: requests to ${outside.join(", ")} that carry this secret are refused, never filled`] : [];
  const secret = { name, env: values.env, ...(hosts?.length ? { hosts } : {}), ...(values.header ? { header: values.header } : {}), ...(values.note ? { note: values.note } : {}) };
  if (values.account !== undefined) {
    if (values.set?.length) throw new UsageError("--set is for a new account's form: leave out --account to add one");
    // The account as listed when fetched (its version): one changed, or removed and added again, since is refused.
    const chosen = source.accounts.find((each) => each.id === values.account);
    if (!chosen) throw new HouseholdError(`no ${inline(source.label)} account ${inline(values.account)} in workspace '${inline(house)}': add it first (its form), then the secret`);
    await api<{ secrets: SecretView[] }>(paths, "POST", `/api/houses/${enc(house)}/secrets`, { ...secret, from: { source: source.id, revision: source.revision, account: values.account, version: chosen.version } });
    return [`secret '${house}/${name}' added: its value from ${source.label} account ${values.account}; bots get a placeholder in ${values.env} from their next VM`, ...warning];
  }
  const form = source.flows[0];
  if (!form) throw new HouseholdError(`${inline(source.label)}'s accounts can't be added here`);
  if (!values.set?.length && !io.interactive && form.fields.some((field) => !isSecret(field))) throw new UsageError(`give ${inline(source.label)}'s form's fields with --set: ${form.fields.filter((field) => !isSecret(field)).map((field) => field.key).join(", ")}`);
  const fields = await formFields(form.fields, values.set ?? [], io);
  // One request: the daemon checks the secret before it adds or changes the account, and says so if the account went in
  // but the secret did not (with how to add only the secret).
  // Bound to the workspace as it was fetched, before anything was asked: one deleted or made again meanwhile refuses it.
  const answer = await api<{ secrets: SecretView[]; account?: { account: string; label: string; warning?: string } }>(paths, "POST", `/api/houses/${enc(house)}/secrets`, { ...secret, from: { source: source.id, revision: source.revision, fields } });
  const made = answer.account;
  return [
    ...(made ? [`${source.label} account ${made.account} (${made.label}) added to workspace '${house}'`] : []),
    ...(made?.warning ? [`warning: ${made.warning}`] : []),
    `secret '${house}/${name}' added: its value from ${source.label}${made ? ` account ${made.account}` : ""}; bots get a placeholder in ${values.env} from their next VM`,
    ...warning,
  ];
}

/** `house secret source ls|rm|set|prune`; false when `args` is none of them. `set`: an update's `--set` pairs. */
export async function runSecretSources(paths: Paths, args: readonly string[], set: readonly string[] = [], clear: readonly string[] = []): Promise<boolean> {
  const [verb, house, source, account] = args;
  if (verb === "ls" && house && args.length === 2) {
    const sources = await api<SourceSummary[]>(paths, "GET", `/api/houses/${enc(house)}/sources`);
    if (!sources.length) say("no plugin installed provides a credential source");
    for (const each of sources) {
      say(`${inline(each.label)} (${each.id})  ${each.unavailable ? inline(each.unavailable) : `add: house secret add ${house} <name> --from ${each.id} --env VAR`}`);
      if (!each.unavailable && each.accounts.length === 0) say("  no accounts");
      for (const one of each.accounts) say(`  ${inline(one.id)}  ${inline(one.account)}  secrets: ${one.secrets.join(", ") || "-"}${one.trouble ? `  ! ${inline(one.trouble)}` : ""}`);
    }
    return true;
  }
  if (verb === "prune" && house && args.length === 2) {
    // Exactly the accounts listed now (their consent): one added, replaced or removed meanwhile refuses the prune.
    const orphan = (await api<WorkspaceAccountsView[]>(paths, "GET", "/api/sources/orphans")).find((each) => each.house === house);
    if (!orphan) { say(`no credential source accounts of a workspace '${house}' that is not in the config`); return true; }
    say(`pruning ${accountsLine(orphan)}`);
    for (const line of outcomeLines(await api<AccountsOutcome>(paths, "DELETE", `/api/sources/orphans/${enc(house)}?consent=${enc(orphan.consent)}`))) say(inline(line));
    return true;
  }
  if (verb === "rm" && house && source && account && args.length === 4) {
    // The account as the daemon lists it now (the workspace's revision, the account's version): its removal carries both.
    // Its plugin off: said so (the account is kept), never "no such account".
    const listed = await sourceOf(paths, house, source);
    const chosen = listed.accounts.find((each) => each.id === account);
    if (!chosen) throw new HouseholdError(`no ${inline(listed.label)} account ${inline(account)} in workspace '${inline(house)}' (house secret source ls ${house})`);
    await api(paths, "DELETE", `/api/houses/${enc(house)}/sources/${enc(source)}/accounts/${enc(account)}?revision=${enc(listed.revision)}&version=${enc(chosen.version)}`);
    say(`account ${account} of ${source} removed from workspace '${house}': what it kept for it is deleted`);
    return true;
  }
  if (verb === "set" && house && source && account && args.length === 4) {
    // An account changed: only the fields its source lets change, as `--set <field>=<value>`; bound to it as listed now.
    const listed = await sourceOf(paths, house, source);
    const chosen = listed.accounts.find((each) => each.id === account);
    if (!chosen) throw new HouseholdError(`no ${inline(listed.label)} account ${inline(account)} in workspace '${inline(house)}' (house secret source ls ${house})`);
    const updatable = listed.updatable ?? [];
    if (!updatable.length) throw new HouseholdError(`${inline(listed.label)}'s accounts can't be changed: remove one (house secret source rm) and add it again`);
    const formFields = listed.flows[0]?.fields ?? [];
    const fields: Record<string, unknown> = {};
    const fieldOf = (key: string) => {
      const field = formFields.find((each) => each.key === key);
      if (!field || !updatable.includes(key) || isSecret(field)) throw new UsageError(`${inline(listed.label)} changes only ${updatable.join(", ")}: for anything else, remove the account and add it again`);
      return field;
    };
    // An explicit patch: what is named changes, the rest stays; a restriction is lifted only by --clear, never by an empty value.
    for (const pair of set) {
      const at = pair.indexOf("=");
      if (at <= 0) throw new UsageError("a field is --set <field>=<value>");
      const key = pair.slice(0, at), value = pair.slice(at + 1);
      const field = fieldOf(key);
      if (!value.trim()) throw new UsageError(`${inline(field.label)} is empty: to lift its restriction, say --clear ${key}`);
      fields[key] = fieldValue(field, value);
    }
    for (const key of clear) {
      fieldOf(key);
      if (Object.hasOwn(fields, key)) throw new UsageError(`${key}: --set or --clear, not both`);
      fields[key] = null;
    }
    if (!Object.keys(fields).length) throw new UsageError(`say what changes: --set <field>=<value> or --clear <field> (${updatable.join(", ")})`);
    const answer = await api<{ warning?: string }>(paths, "PATCH", `/api/houses/${enc(house)}/sources/${enc(source)}/accounts/${enc(account)}`, { revision: listed.revision, version: chosen.version, fields });
    say(`account ${account} of ${source} changed in workspace '${house}': ${answer.warning ? inline(answer.warning) : "its secrets get tokens as it is now"}`);
    return true;
  }
  return false;
}
