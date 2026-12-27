import { createHash, randomBytes } from "node:crypto";
import { checkedNewConnection, flowFieldsSchema, flowFieldsWithDefaults, secretFieldKeys } from "../core/connect-flows";
import { CONNECTOR_DEADLINES_MS } from "../core/connector-contract";
import { HouseholdError } from "../core/errors";
import { NotFoundError } from "../infra/config-store";
import type { ConnectFlowSpec, FormField } from "../core/plugin";
import { accountsLine, sourceMarker, type AccountsOutcome, type SecretSourceView, type SourceAccountsListed, type SourceAccountsUnknown, type SourceAccountView, type SourceSummary, type WorkspaceAccountsView } from "../core/secret-sources";
import type { Secret } from "../core/secrets";
import { accountIdentityKey, type SourceProvider } from "./source-values";
import { INITIAL_REVISION, MemorySourceHouseStore, PENDING_PREFIX, type SourceHouseStore, type SourceTrack } from "../infra/source-house-store";

/*
 * Core's frame around the accounts of plugins' credential sources (p4-design.md §5.2, §5.3; G2 v4.1), binding-free: an
 * account of a source belongs to one workspace and is named by that workspace's secrets (`household-source:<source>:
 * <account>`), never bound to bots as a connector's connection is. So a source's flow has no last step of bots and access.
 *
 * Nothing is ever deleted but on the owner's word about specific accounts: an account removed, the accounts of a
 * workspace removed before it is deleted ("remove its accounts, then delete"), or an orphan's pruned. Safety across
 * workspaces of one name comes from refusing, never from cleaning up:
 * - a workspace is never deleted through Household while any source has (or may have) accounts in it, unless the owner
 *   says to keep them (then they are orphans, listed with how to prune them);
 * - a name is never created through Household while a record of accounts in it stands (`createGuard`);
 * - every request is bound to the workspace's revision as the owner saw it (a random token, replaced at each creation
 *   and deletion), checked within the workspace's turn and again inside the config edit it makes;
 * - "remove these accounts" and prune carry a consent bound to the exact accounts reviewed, each one's own revision, and
 *   this run of Household.
 *
 * Within one workspace there is no compensation: a call into a plugin that outlives its deadline is told so (its signal)
 * and answered "may have been added" (or removed), and the workspace's turn is held until the call settles, or its
 * plugin's activation finished (its storage closed): nothing it does lands on whatever runs next for the workspace.
 * The plugin contract says every change to its accounts is made within the call (`CredentialSourceContribution`).
 *
 * Household's records of which names a source has accounts in (`SourceHouseStore`) are written before the plugin's
 * first possible write for a name, bound to the plugin that keeps them, and cleared only by a whole, valid, empty list
 * from that same plugin within the workspace's turn.
 */

/** The most flows of one source under way at once. */
export const SOURCE_FLOWS_MAX = 4;

export interface SourceAccountsDeps {
  /** Every credential source of every installed plugin, live (`PluginHost.credentialSources`). */
  sources(): readonly SourceProvider[];
  /** A value a plugin's code is handed (a form's secret field), redacted from then on; `unmark` lets it go once its flow is over. */
  mark(plugin: string, slot: string, value: string): void;
  unmark(plugin: string, slot: string): void;
  /** A plugin made degraded with why (what it gave was refused). */
  trouble(plugin: string, reason: string): void;
  /** Text as the owner may be shown it: every secret Household knows taken out. */
  redact(text: string): string;
  log(line: string): void;
  /** Shorter deadlines of calls into plugins (tests). */
  deadlineMs?: number;
  /**
   * Whether workspace `house` is in the config now, read under its lock, with `guard` run under that same lock (the
   * revision checked there): asked within the workspace's turn before an account is added. Only ever refuses an add.
   * None: always (tests of other things).
   */
  houseExists?(house: string, guard?: () => void): Promise<boolean>;
  /** After an account is deleted (a private key with it): the database's log moved into its file and emptied, so no copy lingers there. */
  checkpoint?(): void;
  /**
   * An account of plugin `plugin`'s source `source` in `house` is about to be added or replaced (`SourceValues.changing`):
   * no gateway file of an earlier value is served in place of a newer one from then on.
   */
  changing?(plugin: string, source: string, house: string, account: string): void;
  /** A change of an account in `house` settled (however it ended): the secrets applied again (no reload waited for). */
  refresh?(house: string): void;
  /**
   * Workspace `house`'s secrets as household.yaml has them now: asked within the workspace's turn before an account is
   * added, only ever to refuse it (secrets naming an account of that source it no longer has). None: none (tests).
   */
  secretsOf?(house: string): Promise<readonly Pick<Secret, "name" | "value">[]>;
  /** Household's records (owner `source-host`). None: held in memory (tests of other things). */
  houses?: SourceHouseStore;
  /** How long a read the owner acts on waits for its workspace's turn (tests). */
  readWaitMs?: number;
  /** This run of Household, which consent is bound to (tests). */
  boot?: string;
  now?: () => number;
}

/** What `exclusive` hands its work: the operations on that workspace, run within its turn (never waiting for it again). */
export interface LockedSourceAccounts {
  /** This turn (what its plugin calls hold). */
  readonly turn: Turn;
  /** Refused unless the workspace's revision is still `revision`. */
  expect(revision: string): void;
  /** Refused unless account `account` of `source` is still at `version` (as the owner chose it). */
  expectVersion(source: string, account: string, version: string): void;
  /** Account `account` of `source`'s version now (what an answer hands back for the owner to choose it by). */
  versionOf(source: string, account: string): string;
  connect(source: string, input: unknown): Promise<{ account: string; label: string; warning?: string }>;
  remove(source: string, account: string, users: readonly string[], version: string): Promise<void>;
  check(source: string, account: string): { hosts: readonly string[]; label: string };
  /** Its accounts across every source, read now. */
  inventory(): WorkspaceAccountsView;
  /** The accounts `consent` names (`WorkspaceAccountsView.consent`), removed one by one; refused when they changed since. */
  removeAll(consent: string): Promise<AccountsOutcome>;
  /** The records of `view` whose plugin listed none (whole, valid): cleared. */
  clearEmpty(view: WorkspaceAccountsView): void;
  /** Every source of `view` with accounts there recorded (one kept without a record included), so kept they are orphans. */
  keepRecords(view: WorkspaceAccountsView): void;
}

/**
 * What a config edit creating or deleting a workspace runs under the config's lock (`beforeWrite`), and once it is known
 * not to have been written (`notWritten`).
 */
export interface WorkspaceGuard { beforeWrite(): void; notWritten(): void }

/** A refusal or a partial removal, with exactly what was done (`AccountsOutcome`): the routes answer it as data. */
export class SourceAccountsRefusal extends HouseholdError {
  constructor(message: string, readonly outcome: AccountsOutcome) { super(message); }
}

/** A request bound to a workspace that is no longer the one it was (deleted, or made again under its name). */
export class StaleWorkspaceError extends HouseholdError {}

/** A removal through a plugin that did not remove the account (`failed`), or of which it can't be told (`uncertain`). */
export class DisconnectFailure extends HouseholdError {
  constructor(message: string, readonly state: "failed" | "uncertain") { super(message); }
}

/**
 * What the owner is told of an account whose last change's outcome Household could not record (its settled revision not
 * written, or a call that ended with no one to settle it), and what to do.
 */
const UNSETTLED = (account: string) => `Household could not record how the last change of account ${account} ended: its secrets get nothing until it does; turn its plugin off and on to settle it, or remove the account (and the secrets that use it) and add it again`;
/** An account listed with no record of it at all (its add's record never written): Household never settled it. */
const UNRECORDED = (account: string) => `Household holds no record of account ${account} (how its add ended was never recorded): its secrets get nothing; remove the account (and the secrets that use it) and add it again`;
/** A change of the account is under way now: nothing served meanwhile, nothing to do. */
const CHANGING = (account: string) => `a change of account ${account} is under way: its secrets get nothing until it is done`;

/** How long a read the owner acts on waits for a change of the workspace's accounts under way, before it answers busy. */
export const READ_WAIT_MS = 5_000;

/** Strings of a plugin's as core shows them: one line, cut short. */
const shown = (value: unknown, max = 200) => (typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max) : "");

/** An account's key in `SourceAccounts`' set of changes under way. */
const flightKey = (provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string) => `${provider.plugin}\n${provider.id}\n${house}\n${account}`;

/** A source's forms (its only flows here). */
const formsOf = (provider: SourceProvider): (ConnectFlowSpec & { kind: "form" })[] =>
  (provider.described?.connect ?? []).filter((flow): flow is ConnectFlowSpec & { kind: "form" } => flow.kind === "form");

/** Why a source's secrets get nothing now, in the owner's words (§8.1), or undefined while its plugin is on. */
export function sourceUnavailable(provider: SourceProvider | undefined, source: string): string | undefined {
  if (!provider) return `not available: no plugin installed provides ${source}`;
  if (provider.active && provider.contribution) return undefined;
  // What it keeps is kept meanwhile, and said so (P3): its accounts' private keys are not lost by turning it off.
  const kept = provider.keeps ? `; ${provider.keeps} is kept` : "";
  if (provider.state === "failed") return `not available: needs plugin ${provider.pluginLabel} (not working)${kept}`;
  return `not available: needs plugin ${provider.pluginLabel} (off)${kept}`;
}

/** Orphaned accounts as status and doctor say them, one line per name, with how to delete them. */
export const orphanLines = (orphans: readonly WorkspaceAccountsView[]): string[] => orphans.map((each) =>
  `workspace ${each.house} is no longer in the config, but credential sources keep ${accountsLine(each)}: delete them with house secret source prune ${each.house} (a workspace of that name can't be created through Household meanwhile; add it back by hand to keep them)`);

/** What a call past its deadline came to: its result, or its failure. */
type Late<T> = { value: T } | { failed: unknown };

/** By turn, the plugin calls it waits for before the next turn of its workspace starts. */
export interface Turn { holds: Promise<unknown>[] }

export class SourceAccounts {
  /** By source, its flows under way. */
  private readonly underway = new Map<string, number>();
  /** By workspace, the turn under way (`exclusive`). */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** The plugin calls past their deadline that still hold a turn (`held`). */
  private readonly late = new Set<{ house: string; plugin: string; what: string; since: number }>();
  /** Accounts whose change is under way now (plugin, source, house, account): their pending mark is not trouble yet. */
  private readonly inFlight = new Set<string>();
  /**
   * Adds under way now, by plugin, source and workspace (`flightKey` with no account): an id with no record there may be
   * the one an add is making, not trouble yet.
   */
  private readonly addsInFlight = new Map<string, number>();
  private readonly store: SourceHouseStore;
  private readonly boot: string;

  constructor(private readonly deps: SourceAccountsDeps) {
    this.store = deps.houses ?? new MemorySourceHouseStore();
    this.boot = deps.boot ?? randomBytes(12).toString("base64url");
  }

  private providers(): readonly SourceProvider[] {
    try { return this.deps.sources(); } catch { return []; }
  }

  private provider(source: string): SourceProvider | undefined {
    return this.providers().find((each) => each.id === source);
  }

  /** The source `source`, on: its contribution there to call. */
  private running(source: string): SourceProvider & { contribution: NonNullable<SourceProvider["contribution"]> } {
    const provider = this.provider(source);
    if (!provider) throw new NotFoundError(`no credential source ${source}: no plugin installed provides it`);
    const why = sourceUnavailable(provider, source);
    if (why) throw new HouseholdError(`${provider.label} can't be used now: ${why}`);
    return provider as SourceProvider & { contribution: NonNullable<SourceProvider["contribution"]> };
  }

  /** The records, readable: refused in words when they aren't (never guessed past). */
  private records(): SourceHouseStore {
    let readable = false;
    try { readable = this.store.readable(); } catch { readable = false; }
    if (!readable) throw new HouseholdError("Household's records of credential sources' accounts can't be read now: nothing was done (house doctor says why)");
    return this.store;
  }

  /** Workspace name `house`'s revision now: what a request made from what the owner sees carries back. */
  revision(house: string): string {
    const store = this.records();
    try { return store.revision(house); } catch { throw new HouseholdError("Household's records of credential sources' accounts can't be read now: nothing was done (house doctor says why)"); }
  }

  /** The records of `house` (every source and plugin). */
  private tracksOf(house: string): SourceTrack[] {
    return this.records().tracks().filter((row) => row.house === house);
  }

  /**
   * Its accounts in `house` as the plugin lists them (synchronous, its own data), each shown as core shows a plugin's
   * strings: a form's non-secret fields only (`fields`, checked), never a secret field's value. Undefined when they
   * can't be read. Forgiving (what the admin shows): an entry it can't read is left out.
   */
  private accountsOf(provider: SourceProvider, house: string): Omit<SourceAccountView, "secrets" | "version">[] | undefined {
    if (!provider.active || !provider.contribution) return undefined;
    let given: unknown;
    try { given = provider.run("accounts", () => provider.contribution!.accounts(house)); } catch { return undefined; }
    if (!Array.isArray(given)) return undefined;
    const fields: FormField[] = formsOf(provider).flatMap((flow) => flow.fields ?? []);
    const secret = new Set(formsOf(provider).flatMap((flow) => secretFieldKeys(flow.fields)));
    return given.flatMap((raw: unknown) => {
      const view = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : undefined;
      const id = view?.id;
      if (!view || typeof id !== "string" || !sourceMarker(`household-source:${provider.id}:${id}`)) return [];
      const kept = view.fields && typeof view.fields === "object" && !Array.isArray(view.fields)
        ? Object.fromEntries(Object.entries(view.fields as Record<string, unknown>).filter(([key, value]) => !secret.has(key) && fields.some((field) => field.key === key) && flowFieldsSchema(fields.filter((field) => field.key === key)).safeParse({ [key]: value }).success))
        : undefined;
      // Redacted before it is made one line: a secret of several lines (a private key) is matched as it was marked.
      const trouble = typeof view.trouble === "string" ? shown(this.deps.redact(view.trouble), 300) : "";
      const account = typeof view.account === "string" ? shown(this.deps.redact(view.account)) : "";
      // Unsettled (its outcome not recorded, or never recorded at all): said, beside what the plugin says; never while a
      // change of it is merely under way.
      const unsettled = this.unsettledWhy(provider, house, id) ?? "";
      const said = [unsettled, trouble].filter(Boolean).join("; ");
      return [{ id, account: account || id, ...(said ? { trouble: said } : {}), ...(kept && Object.keys(kept).length ? { fields: kept } : {}) }];
    });
  }

  /**
   * Its accounts in `house`, strictly (what a deletion, a prune or a record's clearing goes by): a whole list of entries
   * each with a usable id, or why there is none (off, failed, a list or an entry Household can't read).
   */
  private strictly(provider: SourceProvider | undefined, source: string, house: string): { accounts: { id: string; account: string }[] } | { why: string } {
    const off = sourceUnavailable(provider, source);
    if (off || !provider) return { why: off ?? `not available: no plugin installed provides ${source}` };
    let given: unknown;
    try { given = provider.run("accounts", () => provider.contribution!.accounts(house)); } catch { return { why: `plugin ${provider.pluginLabel} could not list them` }; }
    if (!Array.isArray(given)) return { why: `plugin ${provider.pluginLabel} gave a list Household can't read` };
    const accounts: { id: string; account: string }[] = [];
    for (const raw of given as unknown[]) {
      const id = raw && typeof raw === "object" ? (raw as { id?: unknown }).id : undefined;
      if (typeof id !== "string" || !sourceMarker(`household-source:${provider.id}:${id}`)) return { why: `plugin ${provider.pluginLabel} gave an account Household can't read` };
      const account = shown(this.deps.redact(typeof (raw as { account?: unknown }).account === "string" ? (raw as { account: string }).account : ""));
      accounts.push({ id, account: account || id });
    }
    return { accounts };
  }

  /** `house`'s accounts across every source and record, read now, with the consent that names exactly them. */
  private inventoryOf(house: string): WorkspaceAccountsView {
    const store = this.records();
    const tracks = this.tracksOf(house);
    const providers = this.providers();
    const sources: SourceAccountsListed[] = [];
    const unknown: SourceAccountsUnknown[] = [];
    // Every source on (a record or none: one that has accounts without a record is counted all the same).
    for (const provider of providers) {
      if (!provider.active || !provider.contribution) continue;
      const listed = this.strictly(provider, provider.id, house);
      const tracked = tracks.some((row) => row.source === provider.id && row.owner === provider.plugin);
      if ("why" in listed) unknown.push({ source: provider.id, label: provider.label, plugin: provider.plugin, why: listed.why });
      else if (listed.accounts.length || tracked) sources.push({ source: provider.id, label: provider.label, plugin: provider.plugin, accounts: listed.accounts });
    }
    // A record whose plugin is not the one on for its source (off, failed, removed, or another plugin claims the id): its
    // accounts can't be listed, and only its own plugin's list ever clears it.
    for (const row of tracks) {
      const provider = providers.find((each) => each.id === row.source && each.plugin === row.owner);
      if (provider?.active && provider.contribution) continue;
      const why = provider ? sourceUnavailable(provider, row.source)! : `not available: plugin ${row.owner}, which kept them, is not installed`;
      unknown.push({ source: row.source, label: provider?.label ?? row.source, plugin: row.owner, why });
    }
    const revision = store.revision(house);
    const hash = createHash("sha256").update(JSON.stringify({ boot: this.boot, house, revision }));
    // Each source's mutation revision (replaced before every add and removal there), and each account's id and
    // own revision.
    const mutation = (plugin: string, source: string) => tracks.find((row) => row.owner === plugin && row.source === source)?.revision ?? INITIAL_REVISION;
    for (const each of [...sources].sort((a, b) => `${a.plugin}\n${a.source}`.localeCompare(`${b.plugin}\n${b.source}`))) {
      hash.update(JSON.stringify([each.plugin, each.source, mutation(each.plugin, each.source), each.accounts.map((one) => [one.id, store.accountRevision(each.plugin, each.source, house, one.id)]).sort()]));
    }
    for (const each of [...unknown].sort((a, b) => `${a.plugin}\n${a.source}`.localeCompare(`${b.plugin}\n${b.source}`))) hash.update(JSON.stringify(["unknown", each.plugin, each.source]));
    return { house, revision, consent: hash.digest("base64url").slice(0, 32), sources, unknown };
  }

  /** Every workspace name's revision now (those never created or deleted through Household left out). */
  revisions(): Map<string, string> {
    return this.records().revisions();
  }

  /**
   * `house`'s accounts across every source, read in its turn (`GET /api/houses/<workspace>/source-accounts`): never
   * while a change of them is pending (waited for, a moment at most: busy then).
   */
  inventory(house: string): Promise<WorkspaceAccountsView> { return this.read(house, () => this.inventoryOf(house)); }

  /** The same, read at once (within a turn, and tests). */
  inventoryNow(house: string): WorkspaceAccountsView { return this.inventoryOf(house); }

  /**
   * Every source with its accounts in `house` (their versions included), read in its turn: what the admin and the CLI
   * choose an account from (`GET /api/houses/<workspace>/sources`).
   */
  summaries(house: string, secrets: readonly Pick<Secret, "name" | "value">[] | (() => Promise<readonly Pick<Secret, "name" | "value">[]>)): Promise<SourceSummary[]> {
    // The workspace's secrets read within that same turn (`secrets` a reader): which secrets use each account as of the
    // accounts listed, never a secret saved by the change it waited for left out.
    return this.read(house, async () => this.summariesNow(house, typeof secrets === "function" ? await secrets() : secrets));
  }

  /**
   * `work` in workspace `house`'s turn, for a read whose answer the owner acts on (versions, consent): it never sees a
   * change half-done. Waited for `READ_WAIT_MS` at most: past it, busy (the change under way goes on).
   */
  private read<T>(house: string, work: () => T | Promise<T>): Promise<T> {
    return this.exclusiveWithin(house, async () => work());
  }

  /**
   * `work` in workspace `house`'s turn (`exclusive`), once it is reached within `READ_WAIT_MS`: past it, busy, and `work`
   * never runs (a read the owner acts on, a deletion that removes accounts: never left waiting unbounded).
   */
  exclusiveWithin<T>(house: string, work: (locked: LockedSourceAccounts) => Promise<T>): Promise<T> {
    let gaveUp = false;
    const busy = () => new HouseholdError(`Household is still changing the credential source accounts of workspace ${house}: nothing was done; try again in a moment`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Only the wait for the turn is bounded: once `work` runs, its own answer is the answer (never "nothing was done"
    // while it goes on).
    const turn = this.exclusive(house, async (locked) => { if (gaveUp) throw busy(); clearTimeout(timer); return work(locked); });
    const waited = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { gaveUp = true; reject(busy()); }, this.deps.readWaitMs ?? READ_WAIT_MS); });
    turn.catch(() => undefined);
    waited.catch(() => undefined);
    return Promise.race([turn, waited]).finally(() => clearTimeout(timer));
  }

  /** Every source, with its accounts in `house` and which of `secrets` (the workspace's) name each, read at once. */
  summariesNow(house: string, secrets: readonly Pick<Secret, "name" | "value">[]): SourceSummary[] {
    const revision = this.revision(house);
    return this.providers().map((provider) => {
      const unavailable = sourceUnavailable(provider, provider.id);
      const accounts = (unavailable ? [] : this.accountsOf(provider, house) ?? []).map((account) => ({ ...account, secrets: this.usersOf(secrets, provider.id, account.id), version: this.version(provider, house, account.id) }));
      return {
        id: provider.id, label: provider.label, plugin: provider.plugin, pluginLabel: provider.pluginLabel, hosts: [...provider.hosts],
        ...(unavailable ? { unavailable } : {}),
        flows: formsOf(provider).map((flow) => ({ kind: "form" as const, label: flow.label, fields: (flow.fields ?? []).map((field) => ({ ...field })) })),
        accounts, revision,
      };
    });
  }

  /**
   * Account `account` of `provider` in `house` as it is now, opaque (`SourceAccountView.version`): this run of Household,
   * the workspace's revision, the plugin, the account and its own revision (replaced before and after every change of it,
   * never by a sibling's). A removal carries the one the owner saw, and is refused once it is another.
   */
  private version(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string {
    const store = this.records();
    // Its revision as stored, pending or settled: every write of it is new, so no two states share a version. One with no
    // revision recorded (its record never written) is told apart by the source's mutation revision, replaced before every
    // call that may add or remove one: two incarnations of the id never share a version.
    const own = store.accountRevision(provider.plugin, provider.id, house, account);
    const mutation = own === INITIAL_REVISION ? store.tracks().find((row) => row.owner === provider.plugin && row.source === provider.id && row.house === house)?.revision ?? INITIAL_REVISION : "";
    return createHash("sha256").update(JSON.stringify([this.boot, store.revision(house), provider.plugin, provider.id, account, own, mutation])).digest("base64url").slice(0, 24);
  }

  /**
   * Every account's revision now (pending or settled), by `accountIdentityKey`: taken right before household.yaml is read,
   * and kept with that read through placement (`SourceValues.prepare`), so a marker it holds is served only from the
   * very incarnation it named then. Empty when the records can't be read (nothing confirmed then).
   */
  identities(): ReadonlyMap<string, string> {
    try { return new Map(this.records().accountRevisions().map((row) => [accountIdentityKey({ plugin: row.owner, id: row.source }, row.house, row.account), row.revision])); } catch { return new Map(); }
  }

  /** Account `account`'s revision now (pending or settled), or none (no record, or records that can't be read). */
  identityOf(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string | undefined {
    try {
      const revision = this.records().accountRevision(provider.plugin, provider.id, house, account);
      return revision === INITIAL_REVISION ? undefined : revision;
    } catch { return undefined; }
  }

  /**
   * Account `account`'s settled revision; refused (`UNSETTLED`) while a change of it is under way, after one whose settled
   * revision wasn't written, and for an account this Household never settled (an incarnation of it starts with none).
   */
  private accountRevision(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string {
    const revision = this.records().accountRevision(provider.plugin, provider.id, house, account);
    if (revision === INITIAL_REVISION) throw new HouseholdError(this.adding(provider, house) ? CHANGING(account) : UNRECORDED(account));
    if (revision.startsWith(PENDING_PREFIX)) throw new HouseholdError(this.inFlight.has(flightKey(provider, house, account)) ? CHANGING(account) : UNSETTLED(account));
    return revision;
  }

  /** Whether an add of `provider`'s source is under way in `house` now (its call not settled). */
  private adding(provider: Pick<SourceProvider, "plugin" | "id">, house: string): boolean {
    return (this.addsInFlight.get(flightKey(provider, house, "")) ?? 0) > 0;
  }

  /** What the owner is told of account `account` left unsettled: no record of it at all, or its outcome not recorded. */
  private unsettledWords(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string {
    try { return this.records().accountRevision(provider.plugin, provider.id, house, account) === INITIAL_REVISION ? UNRECORDED(account) : UNSETTLED(account); } catch { return UNSETTLED(account); }
  }

  /**
   * Why account `account` is not served, as its view and status say it: its outcome not recorded, or no record of it at
   * all. None while it is settled, while a change of it is merely under way, and when the records can't be read (they
   * say so themselves).
   */
  private unsettledWhy(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): string | undefined {
    try { this.records(); } catch { return undefined; }
    if (this.inFlight.has(flightKey(provider, house, account))) return undefined;
    try { this.accountRevision(provider, house, account); return undefined; } catch (error) {
      if (!(error instanceof HouseholdError)) return UNSETTLED(account);
      return error.message === CHANGING(account) ? undefined : error.message;
    }
  }

  /**
   * A change of account `account` settled (added, removed, or neither): its revision replaced by a settled one, so nothing
   * published or kept while the change was pending carries it, and its value may be served again; its gateway files of an
   * earlier value never served in place of a newer one (`changing`, that account only). False when that can't be written:
   * the account stays pending (nothing served for it) until its next change settles.
   */
  private settled(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string, gone = false): boolean {
    let written = true;
    try {
      if (gone) this.store.forgetAccount(provider.plugin, provider.id, house, account);
      else this.store.bumpAccount(provider.plugin, provider.id, house, account);
    } catch { written = false; }
    try { this.deps.changing?.(provider.plugin, provider.id, house, account); } catch { /* the binding moved already */ }
    // However it ended (a refusal too): the rules in force made while it was pending are made again, without a reload.
    try { this.deps.refresh?.(house); } catch { /* the next reload makes them */ }
    return written;
  }

  /**
   * An account whose change's outcome is known now: settled as its plugin's whole list says (there: a fresh settled
   * revision; gone: forgotten). False when that can't be read or written: it stays unsettled (nothing served, said).
   */
  private settleFromList(provider: SourceProvider, house: string, account: string): boolean {
    const now = this.strictly(provider, provider.id, house);
    if ("why" in now) return false;
    return this.settled(provider, house, account, !now.accounts.some((each) => each.id === account));
  }

  /**
   * The accounts of plugin `plugin`'s sources left pending (its activation ended before their call settled, or Household
   * stopped in between), settled as its whole lists say now: at its activation, before its sources count as on.
   */
  reconcile(plugin: string): void {
    let pending: { owner: string; source: string; house: string; account: string }[];
    try { pending = this.records().pendingAccounts().filter((row) => row.owner === plugin); } catch { return; }
    for (const row of pending) {
      const provider = this.providers().find((each) => each.id === row.source && each.plugin === row.owner);
      if (!provider?.contribution) continue;
      if (this.settleFromList(provider, row.house, row.account)) this.deps.log(`credential source ${provider.label}: account ${row.account} of workspace ${row.house}, left unsettled, is settled again`);
    }
  }

  /**
   * Every account this Household holds unsettled, one line each (status, doctor), in the owner's words: those whose last
   * change's outcome was not recorded, and those its plugins list in `houses` (the config's workspaces) with no record
   * at all. None while a change of it is merely under way.
   */
  unsettledLines(houses: readonly string[] = []): string[] {
    let pending: { owner: string; source: string; house: string; account: string }[];
    try { pending = this.records().pendingAccounts(); } catch { return []; }
    const labelOf = (source: string) => this.providers().find((each) => each.id === source)?.label ?? source;
    const lines = pending.filter((row) => !this.inFlight.has(flightKey({ plugin: row.owner, id: row.source }, row.house, row.account))).map((row) => `workspace ${row.house}: ${labelOf(row.source)}: ${UNSETTLED(row.account)}`);
    for (const house of houses) {
      for (const provider of this.providers()) {
        if (!provider.active || !provider.contribution) continue;
        const listed = this.strictly(provider, provider.id, house);
        if ("why" in listed) continue;
        for (const { id } of listed.accounts) {
          if (this.inFlight.has(flightKey(provider, house, id))) continue;
          let revision: string;
          try { revision = this.records().accountRevision(provider.plugin, provider.id, house, id); } catch { continue; }
          if (revision === INITIAL_REVISION && !this.adding(provider, house)) lines.push(`workspace ${house}: ${provider.label}: ${UNRECORDED(id)}`);
        }
      }
    }
    return lines;
  }

  /** A new incarnation of account `account`, named by an add: pending at once (whatever an earlier one of the id left). */
  private incarnation(provider: Pick<SourceProvider, "plugin" | "id">, house: string, account: string): void {
    try { this.store.bumpAccount(provider.plugin, provider.id, house, account, true); } catch { try { this.store.forgetAccount(provider.plugin, provider.id, house, account); } catch { /* unsettled all the same: none read as settled */ } }
  }

  /** Account `account`'s revision replaced by a pending one before a call changes it: a refusal when it can't be. */
  private pending(provider: SourceProvider, house: string, account: string, what: string): void {
    try {
      this.records().track(provider.plugin, provider.id, house, this.now());
      this.records().bumpAccount(provider.plugin, provider.id, house, account, true);
    } catch { throw new HouseholdError(`Household's records of ${provider.label} accounts can't be written now; nothing was ${what}`); }
  }

  /**
   * The accounts that appeared in `house` since `had` (its plugin's whole list before an add whose answer is not to be
   * trusted: a failure, or a result after its deadline), each a new incarnation: pending, then settled from that list.
   * Said in the log; false when one of them can't be settled.
   */
  private settleAppeared(provider: SourceProvider, house: string, had: ReadonlySet<string>): boolean {
    const now = this.strictly(provider, provider.id, house);
    if ("why" in now) return true;
    let all = true;
    for (const { id } of now.accounts) {
      if (had.has(id)) continue;
      this.incarnation(provider, house, id);
      if (!this.settled(provider, house, id)) { all = false; this.deps.log(`credential source ${provider.label}: ${this.unsettledWords(provider, house, id)}`); }
      this.deps.log(`credential source ${provider.label}: account ${id} appeared in workspace ${house} though its add did not say so`);
    }
    return all;
  }

  /** The names of `secrets` whose value comes from account `account` of source `source`. */
  usersOf(secrets: readonly Pick<Secret, "name" | "value">[], source: string, account: string): string[] {
    return secrets.flatMap((secret) => { const marker = sourceMarker(secret.value); return marker?.source === source && marker.account === account ? [secret.name] : []; });
  }

  /**
   * `work` alone for workspace `house`: after whatever runs for it now (an add, a removal, a secret from one of its
   * accounts, its deletion), and before whatever comes next; the next waits as well for every plugin call this turn made
   * to settle (or its plugin's activation to finish), however long after its deadline. Handed the operations to run
   * within this turn.
   */
  exclusive<T>(house: string, work: (locked: LockedSourceAccounts) => Promise<T>): Promise<T> {
    const turn: Turn = { holds: [] };
    const locked: LockedSourceAccounts = {
      turn,
      expect: (revision) => this.expect(house, revision),
      versionOf: (source, account) => this.version(this.running(source), house, account),
      expectVersion: (source, account, version) => {
        const provider = this.running(source);
        if (this.version(provider, house, account) !== version) throw new StaleWorkspaceError(`${provider.label} account ${account} changed since you looked (removed and added again, or Household restarted): nothing was done; look again`);
      },
      connect: (source, input) => this.connectNow(turn, source, house, input),
      remove: (source, account, users, version) => this.removeNow(turn, source, house, account, users, version),
      check: (source, account) => this.check(source, house, account),
      inventory: () => this.inventoryOf(house),
      removeAll: (consent) => this.removeAllNow(turn, house, consent),
      clearEmpty: (view) => this.clearEmpty(house, view),
      keepRecords: (view) => { for (const each of view.sources) if (each.accounts.length && !this.records().tracks().some((row) => row.house === house && row.owner === each.plugin && row.source === each.source)) this.records().track(each.plugin, each.source, house, this.now()); },
    };
    const done = (this.turns.get(house) ?? Promise.resolve()).then(() => work(locked));
    const settled = done.then(() => undefined, () => undefined).then(() => Promise.all(turn.holds.map((hold) => hold.then(() => undefined, () => undefined))));
    this.turns.set(house, settled);
    void settled.then(() => { if (this.turns.get(house) === settled) this.turns.delete(house); });
    return done;
  }

  /** What a config edit bound to workspace `house` as `revision` runs under the config's lock: refused unless it still is. */
  stillGuard(house: string, revision: string): () => void {
    return () => this.expect(house, revision);
  }

  /** Refused unless workspace `house`'s revision is still `revision` (deleted or made again under its name since). */
  private expect(house: string, revision: string): void {
    if (this.revision(house) !== revision) throw new StaleWorkspaceError(`workspace ${house} was deleted or made again since this was asked: nothing was done; look again`);
  }

  /**
   * A call into a plugin within its deadline, handed a signal that fires at that deadline. One that outlives it is
   * answered at once (`late`: what it may still give), and held: the workspace's next turn waits until it settles, or its
   * plugin's activation finishes (its storage closed), so nothing it does lands on whatever runs next.
   */
  private async callPlugin<T>(turn: Turn, house: string, provider: SourceProvider, what: string, call: (signal: AbortSignal) => Promise<T>, ms: number): Promise<{ ok: T } | { error: unknown; late?: Promise<Late<T> | undefined> }> {
    const controller = new AbortController();
    let underlying: Promise<T> | undefined;
    let settled = false;
    try {
      return { ok: await provider.run(what, () => {
        underlying = call(controller.signal);
        underlying.then(() => { settled = true; }, () => { settled = true; });
        return underlying;
      }, ms) };
    } catch (error) {
      // Refused before it began, or settled (its own failure): no more of it to wait for.
      if (!underlying || settled) return { error };
      // Past its deadline: told before anything else (a submit checks it right before it commits).
      controller.abort();
      // Its outcome once it settles (a result, or its failure), or none once its activation finished first (no one's then:
      // reconciled at its next activation); the turn waits for either.
      const late = Promise.race([underlying.then((value): Late<T> => ({ value }), (error: unknown): Late<T> => ({ failed: error })), (provider.finished ?? new Promise<void>(() => {})).then(() => undefined)]);
      const held = { house, plugin: provider.plugin, what, since: this.now() };
      this.late.add(held);
      turn.holds.push(late.then(() => undefined, () => undefined).finally(() => this.late.delete(held)));
      return { error, late };
    }
  }

  /**
   * An account added to workspace `house` through a form of source `source` (`{flow: "form", fields}`): its fields
   * checked, its secret ones redacted before the plugin is handed them, once; the account it makes checked. Alone for
   * the workspace (`exclusive`), bound to `revision` (the workspace as the owner saw it).
   */
  connect(source: string, house: string, input: unknown, revision: string): Promise<{ account: string; label: string; warning?: string }> {
    return this.exclusive(house, async (locked) => { locked.expect(revision); return locked.connect(source, input); });
  }

  private async connectNow(turn: Turn, source: string, house: string, input: unknown): Promise<{ account: string; label: string; warning?: string }> {
    const provider = this.running(source);
    const label = provider.label;
    const body = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
    const forms = formsOf(provider);
    const spec = body.flow === undefined && forms.length === 1 ? forms[0] : forms.find((flow) => flow.kind === body.flow);
    if (!spec) throw new HouseholdError(forms.length ? `${label}'s accounts are added with its form` : `${label}'s accounts can't be added here`);
    const given = body.fields === undefined ? {} : body.fields;
    if (!given || typeof given !== "object" || Array.isArray(given)) throw new HouseholdError(`Check the ${label} form: its fields are an object`);
    const fields = flowFieldsSchema(spec.fields).safeParse(flowFieldsWithDefaults(spec.fields, given as Record<string, unknown>));
    // What is wrong is said by key, never with the value given (a secret field's included).
    if (!fields.success) throw new HouseholdError(`Check the ${label} form: ${fields.error.issues.map((issue) => `${issue.path.join(".") || "its fields"}: ${issue.message}`).join("; ").slice(0, 500)}`);
    if ((this.underway.get(source) ?? 0) >= SOURCE_FLOWS_MAX) throw new HouseholdError(`Too many ${label} accounts being added at once; try again in a moment`);
    const revision = this.revision(house);
    this.underway.set(source, (this.underway.get(source) ?? 0) + 1);
    // A form's secrets are redacted from the moment they arrive: before the plugin is handed them; let go once it is over
    // (still redacted for an hour then; the plugin marks what it keeps in its own slot).
    const flow = randomBytes(12).toString("base64url");
    const marks: string[] = [];
    for (const key of secretFieldKeys(spec.fields)) {
      const value = fields.data[key];
      if (typeof value !== "string" || !value) continue;
      const slot = `connect/source/${source}/${flow}/${key}`;
      this.deps.mark(provider.plugin, slot, value);
      marks.push(slot);
    }
    try {
      // The workspace in the config now, and still the one this turn found, read under the config's lock: else nothing is added.
      if (this.deps.houseExists) {
        let there: boolean;
        try { there = await this.deps.houseExists(house, () => this.expect(house, revision)); } catch (error) {
          if (error instanceof StaleWorkspaceError) throw error;
          throw new HouseholdError(`workspace ${house} can't be confirmed in the config now (it can't be read): nothing was added`);
        }
        if (!there) throw new HouseholdError(`no workspace ${house} in the config: nothing was added`);
      }
      // Known before the plugin can keep anything, bound to the plugin that keeps it: a workspace is never deleted, and its
      // name never made again, while it stands; its mutation revision replaced, so no consent, account version or gateway
      // binding made before names what this call may change. A record that can't be written fails the add.
      try { this.records().track(provider.plugin, source, house, this.now()); } catch { throw new HouseholdError(`Household's records of ${label} accounts can't be written now; nothing was added`); }
      const submit = provider.contribution.flows.form?.submit;
      if (typeof submit !== "function") throw new HouseholdError(`${label}'s accounts can't be added here`);
      // What it has now: an add never replaces one of these (an account is never changed in place: removed first).
      const before = this.strictly(provider, source, house);
      // What it has can't be read whole: an add that might replace one of them unseen is refused before the plugin is asked.
      if ("why" in before) throw new HouseholdError(`${label}'s accounts in workspace ${house} can't be read now (${before.why}): nothing was added`);
      const had = new Set(before.accounts.map((each) => each.id));
      // Secrets of the workspace still naming an account of this source it no longer has: an add could give them a new
      // account of that id they were never approved for. Refused until the owner removes or recreates them.
      if (this.deps.secretsOf) {
        let secrets: readonly Pick<Secret, "name" | "value">[];
        try { secrets = await this.deps.secretsOf(house); } catch { throw new HouseholdError(`workspace ${house}'s secrets can't be read now (household.yaml): nothing was added`); }
        const dangling = secrets.flatMap((secret) => { const marker = sourceMarker(secret.value); return marker?.source === source && !had.has(marker.account) ? [{ name: secret.name, account: marker.account }] : []; });
        if (dangling.length) throw new HouseholdError(`secret${dangling.length === 1 ? "" : "s"} ${dangling.map((each) => `${each.name} (account ${each.account})`).join(", ")} of workspace ${house} still name${dangling.length === 1 ? "s" : ""} ${label} account${new Set(dangling.map((each) => each.account)).size === 1 ? "" : "s"} it no longer has: remove ${dangling.length === 1 ? "that secret" : "those secrets"} first (${dangling.length === 1 ? "its name is" : "their names are"} free then, to add ${dangling.length === 1 ? "it" : "them"} again from an account the workspace has), then add the ${label} account: nothing was added`);
      }
      // Records left for ids it doesn't list (an account gone behind Household's back): forgotten before the plugin may
      // commit, so no incarnation it adds can find an earlier one's revision. Refused when that can't be written.
      try {
        for (const id of this.records().recordedAccounts(provider.plugin, source, house)) if (!had.has(id)) this.records().forgetAccount(provider.plugin, source, house, id);
      } catch { throw new HouseholdError(`Household's records of ${label} accounts can't be written now; nothing was added`); }
      /** One it had already: replaced through its form, which the contract forbids (said, the plugin degraded). */
      const replaced = (id: string): boolean => {
        if (!had.has(id)) return false;
        this.deps.trouble(provider.plugin, "its form replaced an account the workspace had");
        return true;
      };
      // Under way until its call settles (or its activation finishes): what appears meanwhile is not trouble yet.
      const adds = flightKey(provider, house, "");
      this.addsInFlight.set(adds, (this.addsInFlight.get(adds) ?? 0) + 1);
      const added = () => { const left = (this.addsInFlight.get(adds) ?? 1) - 1; if (left > 0) this.addsInFlight.set(adds, left); else this.addsInFlight.delete(adds); };
      let result: Awaited<ReturnType<typeof this.callPlugin<unknown>>>;
      try { result = await this.callPlugin(turn, house, provider, "form flow's submit", (signal) => submit({ house, fields: { ...fields.data }, signal }), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.flow); } catch (error) { added(); throw error; }
      if ("error" in result && result.late) void result.late.then(added, added); else added();
      if ("error" in result) {
        if (result.late) {
          // Never compensated: what it does late is the account's as it then is (the mutation revision was replaced before the
          // call, so nothing needs writing now); said in the log, unless its activation finished first (its result is no one's).
          void result.late.then((late) => {
            if (!late) return;
            // Still within the turn (it waits for this), however it ended (a failure too: it may have committed first):
            // what appeared since its list before, each a new incarnation, pending at once, then settled from its list.
            if (!("value" in late)) { this.settleAppeared(provider, house, had); return; }
            const checked = checkedNewConnection(late.value);
            if ("refused" in checked) { this.settleAppeared(provider, house, had); return; }
            this.incarnation(provider, house, checked.connection);
            if (!this.settleFromList(provider, house, checked.connection)) this.deps.log(`credential source ${label}: ${this.unsettledWords(provider, house, checked.connection)}`);
            this.settleAppeared(provider, house, new Set([...had, checked.connection]));
            if (replaced(checked.connection)) { this.deps.log(`credential source ${label}: plugin ${provider.pluginLabel} replaced account ${checked.connection} of workspace ${house} through its form, after its deadline`); return; }
            this.deps.log(`credential source ${label}: an account was added in workspace ${house} after its deadline`);
          }, () => undefined);
          throw new HouseholdError(`${label} did not answer in time: the account may have been added; look again (refresh) before trying again`);
        }
        // Failed in time: it may have committed before it failed; what appeared is settled all the same.
        this.settleAppeared(provider, house, had);
        throw result.error;
      }
      const checked = checkedNewConnection(result.ok);
      if ("refused" in checked) {
        this.settleAppeared(provider, house, had);
        this.deps.trouble(provider.plugin, `its account's result was refused: ${checked.refused}`);
        throw new HouseholdError(`${label}'s account was refused: plugin ${provider.pluginLabel}'s ${checked.refused}`);
      }
      // A new incarnation: pending as soon as it is named, never one an earlier account of that id settled; then settled.
      this.incarnation(provider, house, checked.connection);
      const written = this.settled(provider, house, checked.connection);
      if (replaced(checked.connection)) throw new HouseholdError(`${label} account ${checked.connection} was there already, and plugin ${provider.pluginLabel} replaced it through its form: look again (refresh)${written ? "" : `; ${this.unsettledWords(provider, house, checked.connection)}`}`);
      this.deps.log(`credential source ${label}: an account was added in workspace ${house}`);
      return { account: checked.connection, label: checked.account, ...(written ? {} : { warning: this.unsettledWords(provider, house, checked.connection) }) };
    } catch (error) {
      // As the owner may be shown it: a form's secret the plugin's words quote never comes back.
      if (error instanceof StaleWorkspaceError) throw error;
      throw new HouseholdError(error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 500) : `The ${label} account could not be added`);
    } finally {
      this.underway.set(source, Math.max(0, (this.underway.get(source) ?? 1) - 1));
      for (const slot of marks) { try { this.deps.unmark(provider.plugin, slot); } catch { /* never the flow's failure */ } }
    }
  }

  /**
   * Account `account` of source `source` removed from workspace `house` by the owner: its plugin deletes what it kept
   * for it (a private key, its tokens) at once. Refused while a secret names it (`users`, read within the turn), while
   * its plugin is off (its data is kept then), and for an account the workspace doesn't have. Bound to `revision`.
   */
  remove(source: string, house: string, account: string, users: readonly string[], revision: string, version: string): Promise<void> {
    return this.exclusive(house, async (locked) => { locked.expect(revision); await locked.remove(source, account, users, version); });
  }

  private async removeNow(turn: Turn, source: string, house: string, account: string, users: readonly string[], version: string): Promise<void> {
    const provider = this.running(source);
    const label = provider.label;
    if (users.length) throw new HouseholdError(`${label} account ${account} is used by secret${users.length === 1 ? "" : "s"} ${users.join(", ")}: remove ${users.length === 1 ? "it" : "them"} first (${users.length === 1 ? "its name is" : "their names are"} free then, to add ${users.length === 1 ? "it" : "them"} again from another account)`);
    const listed = this.accountsOf(provider, house);
    if (!listed) throw new HouseholdError(`${label}'s accounts can't be read now: plugin ${provider.pluginLabel} isn't working`);
    if (!listed.some((each) => each.id === account)) throw new NotFoundError(`no ${label} account ${account} in workspace ${house}`);
    // The account the owner chose, as it was then (`version`): one changed, or removed and added again, since is another.
    if (this.version(provider, house, account) !== version) throw new StaleWorkspaceError(`${label} account ${account} changed since you looked (removed and added again, or Household restarted): nothing was removed; look again`);
    await this.disconnect(turn, provider, house, account);
    this.deps.log(`credential source ${label}: account ${account} was removed from workspace ${house}`);
  }

  /**
   * Account `account` of `provider` in `house` deleted through its plugin; once the call settled (however it ended), what
   * it did is read from the plugin's whole list: gone (removed, even if the call failed after), still there (failed), or
   * can't be told (the call outlived its deadline, or the list can't be read). The record cleared once that list is empty.
   * Throws `DisconnectFailure` in the owner's words.
   */
  private async disconnect(turn: Turn, provider: SourceProvider, house: string, account: string): Promise<void> {
    const label = provider.label;
    const disconnect = provider.contribution?.disconnect;
    if (typeof disconnect !== "function") throw new DisconnectFailure(`plugin ${provider.pluginLabel} can't remove its accounts`, "failed");
    // Its revisions replaced first (the record kept, or made for an account kept without one): a refusal if they can't be.
    this.pending(provider, house, account, "removed");
    // Under way until it settles (or its late outcome does, or its activation finishes): not trouble meanwhile.
    const flight = flightKey(provider, house, account);
    this.inFlight.add(flight);
    let lateOutcome = false;
    let why: string | undefined;
    try {
      const result = await this.callPlugin(turn, house, provider, "disconnect", (signal) => disconnect(house, account, signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect);
      if ("error" in result) {
        if (result.late) {
          lateOutcome = true;
          // However it ends (a failure too), while its activation still owns it: settled as its list then says.
          void result.late.then((late) => { this.inFlight.delete(flight); if (late && !this.settleFromList(provider, house, account)) this.deps.log(`credential source ${label}: ${UNSETTLED(account)}`); }, () => { this.inFlight.delete(flight); });
          throw new DisconnectFailure(`${label} did not answer in time: account ${account} may have been removed; look again (refresh)`, "uncertain");
        }
        why = result.error instanceof HouseholdError ? this.deps.redact(result.error.message).slice(0, 500) : `The ${label} account could not be removed`;
      }
    } catch (error) {
      if (error instanceof DisconnectFailure) throw error;
      why = error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 500) : `The ${label} account could not be removed`;
    } finally {
      if (!lateOutcome) this.inFlight.delete(flight);
    }
    // Settled: what it did, as its whole list says now (gone: forgotten; there: a fresh settled revision).
    const after = this.strictly(provider, provider.id, house);
    if ("why" in after) throw new DisconnectFailure(`whether ${label} account ${account} was removed can't be told: ${after.why}; its secrets get nothing until it can (turning plugin ${provider.pluginLabel} off and on, once it works, settles it)`, "uncertain");
    const there = after.accounts.some((each) => each.id === account);
    const written = this.settled(provider, house, account, !there);
    if (there) {
      if (why === undefined) this.deps.trouble(provider.plugin, "an account it was told to remove is still listed");
      throw new DisconnectFailure(`${why ?? `The ${label} account could not be removed: plugin ${provider.pluginLabel} still lists it`}${written ? "" : `; ${UNSETTLED(account)}`}`, "failed");
    }
    if (why !== undefined) this.deps.log(`credential source ${label}: account ${account} of workspace ${house} is gone, though its removal said it failed`);
    if (after.accounts.length === 0) { try { this.store.untrack(provider.plugin, provider.id, house); } catch { /* kept: cleared by the next whole, empty list */ } }
    this.checkpoint();
  }

  /**
   * The accounts `consent` names in `house`, removed one by one through their plugins, each read back from its whole
   * list; refused, nothing done, when the accounts are not exactly those any more. Stops at the first that failed or
   * can't be told: what was removed, what failed or is uncertain, and what is left, said exactly (`SourceAccountsRefusal`).
   */
  private async removeAllNow(turn: Turn, house: string, consent: string): Promise<AccountsOutcome> {
    const view = this.inventoryOf(house);
    if (view.consent !== consent) throw new SourceAccountsRefusal(`the accounts of ${house} changed since you looked (one added or removed, or Household restarted): nothing was removed; look again`, { removed: [] });
    const removed: { source: string; account: string }[] = [];
    for (const each of view.sources) {
      const provider = this.providers().find((one) => one.id === each.source && one.plugin === each.plugin);
      for (const account of each.accounts) {
        try {
          if (!provider) throw new DisconnectFailure(`${each.label} can't be used now`, "failed");
          await this.disconnect(turn, provider, house, account.id);
          removed.push({ source: each.source, account: account.id });
          this.deps.log(`credential source ${each.label}: account ${account.id} was removed from workspace ${house} (the owner's removal of its accounts)`);
        } catch (error) {
          const why = error instanceof HouseholdError ? error.message : "it could not be removed";
          const uncertain = error instanceof DisconnectFailure && error.state === "uncertain";
          // What is left, if it can be read now (what was removed is said all the same).
          let left: WorkspaceAccountsView | undefined;
          try { left = this.inventoryOf(house); } catch { left = undefined; }
          const one = { source: each.source, account: account.id, why };
          throw new SourceAccountsRefusal(`${removed.length ? `removed ${removed.map((done) => `${done.source} ${done.account}`).join(", ")}; then ` : ""}${each.label} account ${account.id} ${uncertain ? "may or may not have been removed" : "could not be removed"}: ${why}`, { removed, ...(uncertain ? { uncertain: [one] } : { failed: one }), ...(left ? { left: { sources: left.sources, unknown: left.unknown } } : {}) });
        }
      }
      // A record with no accounts (a first add that failed): cleared on that plugin's whole, empty list.
      if (provider) {
        const after = this.strictly(provider, each.source, house);
        if (!("why" in after) && after.accounts.length === 0) { try { this.store.untrack(each.plugin, each.source, house); } catch { /* kept: cleared by the next one */ } }
      }
    }
    return { removed };
  }

  /** The records of `view` whose plugin, on, listed no account (whole, valid) in `house`: cleared, within the turn. */
  private clearEmpty(house: string, view: WorkspaceAccountsView): void {
    for (const each of view.sources) {
      if (each.accounts.length) continue;
      const provider = this.providers().find((one) => one.id === each.source && one.plugin === each.plugin);
      const now = this.strictly(provider, each.source, house);
      if (!("why" in now) && now.accounts.length === 0) { try { this.store.untrack(each.plugin, each.source, house); } catch { /* kept */ } }
    }
  }

  /**
   * What a secret added from account `account` of source `source` in workspace `house` may go to (its manifest's hosts),
   * once the source is on and has that account in that workspace; refused otherwise, in the owner's words.
   */
  check(source: string, house: string, account: string): { hosts: readonly string[]; label: string } {
    const provider = this.running(source);
    const listed = this.accountsOf(provider, house);
    if (!listed) throw new HouseholdError(`${provider.label}'s accounts can't be read now: plugin ${provider.pluginLabel} isn't working`);
    if (!listed.some((each) => each.id === account)) throw new HouseholdError(`no ${provider.label} account ${account} in workspace ${house}: add it first (its form), then the secret`);
    return { hosts: provider.hosts, label: provider.label };
  }

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  private checkpoint(): void {
    try { this.deps.checkpoint?.(); } catch { /* the next checkpoint moves it; never the deletion's failure */ }
  }

  /**
   * What a config edit deleting workspace `house` runs under the config's lock, before it writes (`beforeWrite`):
   * refused unless the workspace's revision is still `expected` and (unless the owner said to keep them) no record of
   * accounts in it stands; then its revision replaced, so nothing bound to the old one lands on a workspace made again.
   * `notWritten`: the edit was not written after all (its config check refused it, its write failed): the revision taken
   * back, unless something replaced it since, so a refused deletion moves nothing.
   */
  deleteGuard(house: string, expected: string, keepAccounts = false): WorkspaceGuard {
    let bumped: string | undefined;
    return {
      beforeWrite: () => {
        const store = this.records();
        if (store.revision(house) !== expected) throw new StaleWorkspaceError(`workspace ${house} was deleted or made again since this was asked: nothing was done; look again`);
        if (!keepAccounts && store.tracks().some((row) => row.house === house)) throw new HouseholdError(`workspace ${house} still has credential source accounts: remove them first (or delete it keeping them)`);
        bumped = store.bump(house);
      },
      notWritten: () => this.restore(house, bumped, expected),
    };
  }

  /** `house`'s revision back from `bumped` to `before` (a bump whose edit was not written), while nothing replaced it. */
  private restore(house: string, bumped: string | undefined, before: string): void {
    if (bumped === undefined) return;
    try { this.store.restore(house, bumped, before); } catch { /* left moved: requests bound to the old one refuse, and a full reload catches up */ }
  }

  /**
   * What a config edit creating workspace `name` runs under the config's lock, before it writes: refused while a record
   * of accounts in that name stands (orphans: pruned first, or the workspace added back by hand to keep them); then its
   * revision replaced (`revision()` says it, once written).
   */
  /**
   * Refuses creating workspace `name` while a record of accounts in it stands (an empty one too), or when the records
   * can't be read: what every creation of a workspace asks under the config's lock (`ConfigStore.onCreate`), whoever
   * creates it, and `createGuard` again.
   */
  refuseCreate(name: string): void {
    const left = this.records().tracks().filter((row) => row.house === name);
    if (left.length) {
      const labels = [...new Set(left.map((row) => this.providers().find((each) => each.id === row.source && each.plugin === row.owner)?.label ?? row.source))];
      throw new HouseholdError(`a workspace named ${name} was deleted keeping its accounts of ${labels.join(", ")}: prune them first (house secret source prune ${name}, or Plugins → orphaned accounts), or add the workspace back to household.yaml by hand to keep them`);
    }
  }

  createGuard(name: string): WorkspaceGuard & { revision(): string | undefined } {
    let made: string | undefined;
    let before = INITIAL_REVISION;
    return {
      beforeWrite: () => {
        const store = this.records();
        before = store.revision(name);
        this.refuseCreate(name);
        made = store.bump(name);
      },
      notWritten: () => { this.restore(name, made, before); made = undefined; },
      revision: () => made,
    };
  }

  /**
   * The workspaces of the config as read now: every name not among them with a record of accounts (an orphan), as
   * its sources list them now, with its revision and consent (what a prune carries back).
   */
  orphansNow(houses: readonly string[]): WorkspaceAccountsView[] {
    // Records that can't be read: unavailable, said so (never "none": creating any name is refused meanwhile).
    const tracks = this.records().tracks();
    return [...new Set(tracks.map((row) => row.house))].filter((house) => !houses.includes(house)).map((house) => this.inventoryOf(house));
  }

  /** The same, each name read in its turn (what a prune carries back: its consent): `GET /api/sources/orphans`. */
  async orphans(houses: readonly string[]): Promise<WorkspaceAccountsView[]> {
    const names = [...new Set(this.records().tracks().map((row) => row.house))].filter((house) => !houses.includes(house));
    const views: WorkspaceAccountsView[] = [];
    for (const house of names) views.push(await this.read(house, () => this.inventoryOf(house)));
    return views.filter((view) => view.sources.length || view.unknown.length);
  }

  /**
   * The plugin calls still holding a workspace's turn past their deadline for longer than `ms`, one line each (status,
   * doctor): with how to let it go (its plugin turned off and on, which finishes its activation).
   */
  held(ms = 60_000): string[] {
    const now = this.now();
    return [...this.late].filter((each) => now - each.since >= ms).map((each) => `workspace ${each.house}: plugin ${each.plugin}'s ${each.what} has not finished for ${Math.round((now - each.since) / 60_000)} min, and holds its credential source changes: turn the plugin off and on (house plugin disable ${each.plugin}, then enable) to let them go`);
  }

  /**
   * The accounts of workspace `house`, which is not in the config (`read`: the config read under its lock, and whether
   * that read is conclusive: a whole file with its workspaces' section), deleted on the owner's word: exactly those
   * `consent` names, each through its plugin; the records whose plugin then lists none cleared. Refused for a workspace
   * the config has, and on a read that can't tell (missing, blank). Sources that can't be listed are left, and said.
   */
  prune(house: string, consent: string, read: () => Promise<{ houses: readonly string[]; conclusive: boolean }>): Promise<AccountsOutcome> {
    return this.exclusive(house, async (locked) => {
      let config: { houses: readonly string[]; conclusive: boolean };
      try { config = await read(); } catch { throw new HouseholdError("household.yaml can't be read now: nothing was pruned"); }
      if (!config.conclusive) throw new HouseholdError("household.yaml has no workspaces section now (missing or blank): Household won't prune on a read that can't tell; nothing was pruned");
      if (config.houses.includes(house)) throw new HouseholdError(`workspace ${house} is in the config: remove its accounts one by one, or delete the workspace`);
      const outcome = await locked.removeAll(consent);
      let left: WorkspaceAccountsView;
      try { left = locked.inventory(); } catch { return outcome; }
      this.deps.log(`credential source accounts of workspace ${house} (no longer in the config) pruned on the owner's word`);
      return { ...outcome, ...(left.sources.length || left.unknown.length ? { left: { sources: left.sources, unknown: left.unknown } } : {}) };
    });
  }

  /**
   * The binding of a gateway rule for secret `secret` of `house` from account `account` of `provider` (G1 v4.1): the
   * workspace's revision, the plugin that keeps the account, the account and its own revision (replaced before and once
   * any change of it settled; never by a sibling's), and the secret. A waiter, a publication or a file of another binding is never served for it.
   */
  binding(provider: Pick<SourceProvider, "plugin" | "id">, house: string, secret: string, account: string): string {
    const store = this.records();
    return createHash("sha256").update(JSON.stringify([store.revision(house), provider.plugin, provider.id, account, this.accountRevision(provider, house, account), secret])).digest("base64url").slice(0, 24);
  }

  /** The hosts source `source`'s values may go to, while it is on (refused otherwise, in the owner's words). */
  hostsOf(source: string): { hosts: readonly string[]; label: string } {
    const provider = this.running(source);
    return { hosts: provider.hosts, label: provider.label };
  }

  /** Where a secret of `house` whose value is `value` gets it (Secrets: "from …"), or undefined for a literal value. */
  secretSource(house: string, value: string): SecretSourceView | undefined {
    const marker = sourceMarker(value);
    if (!marker) return undefined;
    const provider = this.provider(marker.source);
    const base = { source: marker.source, label: provider?.label ?? marker.source, account: marker.account };
    const why = sourceUnavailable(provider, marker.source);
    if (why) return { ...base, unavailable: why };
    const found = this.accountsOf(provider!, house)?.find((each) => each.id === marker.account);
    if (!found) return { ...base, unavailable: `not available: ${provider!.label} has no account ${marker.account} in this workspace` };
    return { ...base, accountLabel: found.account, ...(found.trouble ? { trouble: found.trouble } : {}) };
  }
}
