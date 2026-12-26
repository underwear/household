import { randomBytes } from "node:crypto";
import { checkedNewConnection, flowFieldsSchema, flowFieldsWithDefaults, secretFieldKeys } from "../core/connect-flows";
import { CONNECTOR_DEADLINES_MS } from "../core/connector-contract";
import { HouseholdError } from "../core/errors";
import { NotFoundError } from "../infra/config-store";
import type { ConnectFlowSpec, FormField } from "../core/plugin";
import { sourceMarker, type SecretSourceView, type SourceAccountView, type SourceSummary } from "../core/secret-sources";
import type { Secret } from "../core/secrets";
import type { SourceProvider } from "./source-values";
import type { SourceHouseStore } from "../infra/source-house-store";

/*
 * Core's frame around the accounts of plugins' credential sources (p4-design.md §5.2, §5.3; G2), binding-free: an
 * account of a source belongs to one workspace and is named by that workspace's secrets (`household-source:<source>:
 * <account>`), never bound to bots as a connector's connection is: which bots get a secret's placeholder is the secret's
 * own business. So a source's flow has no last step of bots and access.
 * - Adding an account: a `form` flow only in this version (§3.3): its fields checked against its spec, its secret fields
 *   redacted from the moment they arrive, handed to the plugin's `submit` once, never echoed, never logged; the account
 *   it makes checked. Several of one source at once are capped.
 * - Listing: a source's accounts in a workspace as the plugin keeps them (`accounts`, synchronous), with only the
 *   non-secret fields of its form, and which secrets name each; while its plugin is off, none, and why.
 * - Removing: only ever on the owner's word, never inferred from what a config read says: an account removed (refused
 *   while a secret names it or its plugin is off), a workspace deleted through Household (`deleteWorkspace`: its accounts
 *   deleted with it, or queued while its plugin is off and deleted before it next counts as on), or the accounts of a
 *   workspace that left household.yaml by hand, listed as orphans and pruned (`prune`).
 * - Everything that changes a workspace's accounts or its secrets from them runs alone for that workspace
 *   (`exclusive`), bound to the workspace's instance that started it: a deletion bumps it, so old work never lands on
 *   a workspace made again under its name.
 */

/** The most flows of one source under way at once. */
export const SOURCE_FLOWS_MAX = 4;
/** How long a plugin's call that outlived its deadline is still waited for, holding its workspace, before going on. */
export const LATE_CALL_MAX_MS = 5 * 60_000;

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
  /** How long a late plugin call is waited for (tests). */
  lateMs?: number;
  /**
   * Whether workspace `house` is in the config now, read under its lock: asked within the workspace's turn before an
   * account is added, so none is ever added to a workspace whose deletion committed. Only ever refuses an add: never
   * deletes anything. None: always (tests of other things).
   */
  houseExists?(house: string): Promise<boolean>;
  /** After an account is deleted (a private key with it): the database's log moved into its file and emptied, so no copy lingers there. */
  checkpoint?(): void;
  /**
   * Which workspaces each source has accounts in (owner `source-host`), and which workspaces' accounts are queued for
   * deletion (pending: hidden meanwhile). None: nothing is queued or hidden (tests of other things).
   */
  houses?: SourceHouseStore;
  now?: () => number;
}

/** What `exclusive` hands its work: the operations on that workspace, run within its turn (never waiting for it again). */
export interface LockedSourceAccounts {
  /** The workspace's instance as this turn found it. */
  readonly instance: number;
  connect(source: string, input: unknown): Promise<{ account: string; label: string }>;
  remove(source: string, account: string, users: readonly string[]): Promise<void>;
  check(source: string, account: string): { hosts: readonly string[]; label: string };
  /** The workspace was deleted through Household (committed): its accounts deleted, or queued while their plugin is off. */
  deleteWorkspace(): Promise<void>;
}

/** An account of a workspace that left household.yaml by hand: its source, and what the plugin lists (unknown while it is off). */
export interface OrphanedSourceAccounts { source: string; label: string; house: string; accounts?: string[] }

/** Strings of a plugin's as core shows them: one line, cut short. */
const shown = (value: unknown, max = 200) => (typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim().slice(0, max) : "");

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

/** Orphaned accounts as status and doctor say them, one line each, with how to delete them. */
export const orphanLines = (orphans: readonly OrphanedSourceAccounts[]): string[] => orphans.map((each) =>
  `workspace ${each.house} is no longer in the config, but ${each.label} still has ${each.accounts ? `account${each.accounts.length === 1 ? "" : "s"} ${each.accounts.join(", ")}` : "accounts"} of it (kept: removed by hand, not through Household): delete them with house secret source prune ${each.house}`);

export class SourceAccounts {
  /** By source, its flows under way. */
  private readonly underway = new Map<string, number>();
  /** By workspace, the turn under way (`exclusive`). */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** By workspace, its instance in this run: bumped each time it is deleted through Household. */
  private readonly instances = new Map<string, number>();

  constructor(private readonly deps: SourceAccountsDeps) {}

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

  /**
   * Its accounts in `house` as the plugin lists them (synchronous, its own data), each shown as core shows a plugin's
   * strings: a form's non-secret fields only (`fields`, checked), never a secret field's value. Undefined when they
   * can't be read.
   */
  private accountsOf(provider: SourceProvider, house: string): Omit<SourceAccountView, "secrets">[] | undefined {
    if (!provider.active || !provider.contribution) return undefined;
    // An earlier workspace of this name's accounts, still to be deleted: never this one's.
    if (this.hidden(provider.id, house)) return [];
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
      return [{ id, account: account || id, ...(trouble ? { trouble } : {}), ...(kept && Object.keys(kept).length ? { fields: kept } : {}) }];
    });
  }

  /** Every source, with its accounts in `house` and which of `secrets` (the workspace's) name each. */
  summaries(house: string, secrets: readonly Pick<Secret, "name" | "value">[]): SourceSummary[] {
    return this.providers().map((provider) => {
      const unavailable = sourceUnavailable(provider, provider.id);
      const accounts = (unavailable ? [] : this.accountsOf(provider, house) ?? []).map((account) => ({ ...account, secrets: this.usersOf(secrets, provider.id, account.id) }));
      return {
        id: provider.id, label: provider.label, plugin: provider.plugin, pluginLabel: provider.pluginLabel, hosts: [...provider.hosts],
        ...(unavailable ? { unavailable } : {}),
        flows: formsOf(provider).map((flow) => ({ kind: "form" as const, label: flow.label, fields: (flow.fields ?? []).map((field) => ({ ...field })) })),
        accounts,
      };
    });
  }

  /** The names of `secrets` whose value comes from account `account` of source `source`. */
  usersOf(secrets: readonly Pick<Secret, "name" | "value">[], source: string, account: string): string[] {
    return secrets.flatMap((secret) => { const marker = sourceMarker(secret.value); return marker?.source === source && marker.account === account ? [secret.name] : []; });
  }

  /** Workspace `house`'s instance now: what work started for it is bound to. */
  instance(house: string): number { return this.instances.get(house) ?? 0; }

  /**
   * `work` alone for workspace `house`: after whatever runs for it now (an add, a removal, a secret from one of its
   * accounts, its deletion), and before whatever comes next. Handed the operations to run within this turn.
   */
  exclusive<T>(house: string, work: (locked: LockedSourceAccounts) => Promise<T>): Promise<T> {
    const instance = this.instance(house);
    const locked: LockedSourceAccounts = {
      instance,
      connect: (source, input) => this.connectNow(source, house, input, instance),
      remove: (source, account, users) => this.removeNow(source, house, account, users, instance),
      check: (source, account) => this.check(source, house, account),
      deleteWorkspace: () => this.deleteNow(house, instance),
    };
    const turn = (this.turns.get(house) ?? Promise.resolve()).then(() => work(locked));
    const settled = turn.then(() => undefined, () => undefined);
    this.turns.set(house, settled);
    void settled.then(() => { if (this.turns.get(house) === settled) this.turns.delete(house); });
    return turn;
  }

  /** The workspace `instance` no longer is the one it was (deleted through Household since): refused in words. */
  private stillThere(house: string, instance: number): void {
    if (this.instance(house) !== instance) throw new HouseholdError(`workspace ${house} was deleted meanwhile: nothing was done`);
  }

  /**
   * A call into a plugin within its deadline. One that outlives it is still waited for (up to `LATE_CALL_MAX_MS`) before
   * the workspace's turn ends, so it never lands on whatever runs next for the workspace; what it gave late is returned.
   */
  private async callPlugin<T>(provider: SourceProvider, what: string, call: () => Promise<T>, ms: number): Promise<{ ok: T } | { error: unknown; late?: T }> {
    let underlying: Promise<T> | undefined;
    try {
      return { ok: await provider.run(what, () => (underlying = call()), ms) };
    } catch (error) {
      if (!underlying) return { error };
      let late: T | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([underlying.then((value) => { late = value; }, () => undefined), new Promise((resolve) => { timer = setTimeout(resolve, this.deps.lateMs ?? LATE_CALL_MAX_MS); })]).finally(() => clearTimeout(timer));
      return late === undefined ? { error } : { error, late };
    }
  }

  /**
   * An account added to workspace `house` through a form of source `source` (`{flow: "form", fields}`): its fields
   * checked, its secret ones redacted before the plugin is handed them, once; the account it makes checked. Alone for
   * the workspace (`exclusive`), bound to its instance now.
   */
  connect(source: string, house: string, input: unknown): Promise<{ account: string; label: string }> {
    return this.exclusive(house, (locked) => locked.connect(source, input));
  }

  private async connectNow(source: string, house: string, input: unknown, instance: number): Promise<{ account: string; label: string }> {
    this.stillThere(house, instance);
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
    if (this.hidden(source, house)) throw new HouseholdError(`${label} still has to delete the accounts of an earlier workspace named ${house}: try again in a moment (house doctor says if it can't)`);
    if ((this.underway.get(source) ?? 0) >= SOURCE_FLOWS_MAX) throw new HouseholdError(`Too many ${label} accounts being added at once; try again in a moment`);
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
    const controller = new AbortController();
    try {
      // Known before the plugin keeps anything: the workspace's deletion finds its accounts by it. A record that can't be
      // written fails the add.
      // The workspace in the config now, within its turn (its deletion runs in a turn of its own): else nothing is added.
      if (this.deps.houseExists) {
        let there: boolean;
        try { there = await this.deps.houseExists(house); } catch { throw new HouseholdError(`workspace ${house} can't be confirmed in the config now (it can't be read): nothing was added`); }
        if (!there) throw new HouseholdError(`no workspace ${house} in the config: nothing was added`);
        this.stillThere(house, instance);
      }
      try { this.deps.houses?.seen(source, house, this.now()); } catch { throw new HouseholdError(`Household's records of ${label} accounts can't be written now; nothing was added`); }
      const submit = provider.contribution.flows.form?.submit;
      if (typeof submit !== "function") throw new HouseholdError(`${label}'s accounts can't be added here`);
      const result = await this.callPlugin(provider, "form flow's submit", () => submit({ house, fields: { ...fields.data }, signal: controller.signal }), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.flow);
      if ("error" in result) {
        // Late, after its deadline: an account it made then is let go, since the owner was told it failed.
        const late = result.late === undefined ? undefined : checkedNewConnection(result.late);
        if (late && !("refused" in late)) await this.disconnectQuietly(provider, house, late.connection);
        throw result.error;
      }
      const checked = checkedNewConnection(result.ok);
      if ("refused" in checked) {
        this.deps.trouble(provider.plugin, `its account's result was refused: ${checked.refused}`);
        throw new HouseholdError(`${label}'s account was refused: plugin ${provider.pluginLabel}'s ${checked.refused}`);
      }
      // Bound to the instance that started it: a workspace deleted meanwhile (never, within this turn; said all the same)
      // keeps nothing of it.
      if (this.instance(house) !== instance) {
        await this.disconnectQuietly(provider, house, checked.connection);
        throw new HouseholdError(`workspace ${house} was deleted while the ${label} account was being added: nothing was kept`);
      }
      this.deps.log(`credential source ${label}: an account was added in workspace ${house}`);
      return { account: checked.connection, label: checked.account };
    } catch (error) {
      // As the owner may be shown it: a form's secret the plugin's words quote never comes back.
      throw new HouseholdError(error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 500) : `The ${label} account could not be added`);
    } finally {
      controller.abort();
      this.underway.set(source, Math.max(0, (this.underway.get(source) ?? 1) - 1));
      for (const slot of marks) { try { this.deps.unmark(provider.plugin, slot); } catch { /* never the flow's failure */ } }
    }
  }

  /** Account `account` of `house` let go through its plugin, whatever comes of it (an add that failed late). */
  private async disconnectQuietly(provider: SourceProvider, house: string, account: string): Promise<void> {
    const disconnect = provider.contribution?.disconnect;
    if (typeof disconnect !== "function") return;
    const controller = new AbortController();
    try { await this.callPlugin(provider, "disconnect", () => disconnect(house, account, controller.signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect); } finally { controller.abort(); }
    this.checkpoint();
  }

  /**
   * Account `account` of source `source` removed from workspace `house` by the owner: its plugin deletes what it kept
   * for it (a private key, its tokens) at once. Refused while a secret names it (`users`, read within the turn), while
   * its plugin is off (its data is kept then), and for an account the workspace doesn't have.
   */
  remove(source: string, house: string, account: string, users: readonly string[]): Promise<void> {
    return this.exclusive(house, (locked) => locked.remove(source, account, users));
  }

  private async removeNow(source: string, house: string, account: string, users: readonly string[], instance: number): Promise<void> {
    this.stillThere(house, instance);
    const provider = this.running(source);
    const label = provider.label;
    if (users.length) throw new HouseholdError(`${label} account ${account} is used by secret${users.length === 1 ? "" : "s"} ${users.join(", ")}: remove ${users.length === 1 ? "it" : "them"} first, or add ${users.length === 1 ? "it" : "them"} again from another account`);
    const listed = this.accountsOf(provider, house);
    if (!listed) throw new HouseholdError(`${label}'s accounts can't be read now: plugin ${provider.pluginLabel} isn't working`);
    if (!listed.some((each) => each.id === account)) throw new NotFoundError(`no ${label} account ${account} in workspace ${house}`);
    const disconnect = provider.contribution.disconnect;
    if (typeof disconnect !== "function") throw new HouseholdError(`plugin ${provider.pluginLabel} can't remove its accounts`);
    const controller = new AbortController();
    try {
      const result = await this.callPlugin(provider, "disconnect", () => disconnect(house, account, controller.signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect);
      if ("error" in result) throw result.error;
    } catch (error) {
      throw new HouseholdError(error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 500) : `The ${label} account could not be removed`);
    } finally { controller.abort(); }
    if (this.accountsOf(provider, house)?.some((each) => each.id === account)) {
      this.deps.trouble(provider.plugin, "an account it was told to remove is still listed");
      throw new HouseholdError(`The ${label} account could not be removed: plugin ${provider.pluginLabel} still lists it`);
    }
    this.checkpoint();
    this.deps.log(`credential source ${label}: account ${account} was removed from workspace ${house}`);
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
   * Whether source `source`'s accounts in `house` are a deleted workspace's, queued for deletion (pending): never shown,
   * added to or used then. Fail-closed: when the records can't be read, every workspace is.
   */
  hidden(source: string, house: string): boolean {
    const store = this.deps.houses;
    if (!store) return false;
    try { return !store.readable() || store.list().some((row) => row.source === source && row.house === house && row.pending); } catch { return true; }
  }

  /**
   * Workspace `house` was deleted through Household (the deletion committed), within its turn: its instance bumped, so
   * old work never lands on one made again under its name; each source it has accounts in marked pending first (hidden),
   * then its accounts deleted through the plugin while it runs; left queued while it is off or the deletion fails, and
   * deleted before its sources next count as on (`registered`) or at a later reload (`follow`). While queued, the name
   * can get no account of that source, so the queue only ever holds the deleted workspace's.
   */
  private async deleteNow(house: string, instance: number): Promise<void> {
    if (this.instance(house) === instance) this.instances.set(house, instance + 1);
    const store = this.deps.houses;
    if (!store) return;
    let rows: ReturnType<SourceHouseStore["list"]>;
    try { if (!store.readable()) return; rows = store.list().filter((row) => row.house === house); } catch { return; }
    const sources = new Set(rows.map((row) => row.source));
    // A source running that lists accounts there without a record (made before records were kept): queued too.
    for (const provider of this.providers()) if (!sources.has(provider.id) && (this.accountsOf(provider, house)?.length ?? 0) > 0) { store.seen(provider.id, house, this.now()); sources.add(provider.id); }
    for (const source of sources) store.markPending(source, house);
    for (const source of sources) {
      const provider = this.provider(source);
      if (provider?.active && provider.contribution) await this.forgetHouse(provider, house);
    }
  }

  /** The workspaces of the config as read now: the records of sources' accounts in a workspace not among them (orphans). */
  orphans(houses: readonly string[]): OrphanedSourceAccounts[] {
    const store = this.deps.houses;
    if (!store) return [];
    let rows: ReturnType<SourceHouseStore["list"]>;
    try { if (!store.readable()) return []; rows = store.list().filter((row) => !row.pending && !houses.includes(row.house)); } catch { return []; }
    return rows.flatMap((row) => {
      const provider = this.provider(row.source);
      const listed = provider ? this.accountsOf(provider, row.house) : undefined;
      if (listed && listed.length === 0) return [];
      return [{ source: row.source, label: provider?.label ?? row.source, house: row.house, ...(listed ? { accounts: listed.map((each) => each.id) } : {}) }];
    });
  }

  /**
   * The accounts of workspace `house`, which left household.yaml by hand (`houses`: the config as read now), deleted on
   * the owner's word: as a deletion through Household would (queued while a plugin is off). Refused for a workspace the
   * config has. How many sources it had accounts of.
   */
  prune(house: string, houses: readonly string[]): Promise<number> {
    return this.exclusive(house, async (locked) => {
      if (houses.includes(house)) throw new HouseholdError(`workspace ${house} is in the config: remove its accounts one by one, or delete the workspace`);
      const before = this.orphans(houses).filter((each) => each.house === house).length;
      await locked.deleteWorkspace();
      this.deps.log(`credential source accounts of workspace ${house} (no longer in the config) pruned on the owner's word`);
      return before;
    });
  }

  /** The deletions queued (pending) of every source running now, each in its workspace's turn: a retry, deciding nothing. */
  async follow(): Promise<void> {
    for (const row of this.pendingRows()) {
      const provider = this.provider(row.source);
      if (provider?.active && provider.contribution) await this.exclusive(row.house, async () => { if (this.pendingRows().some((each) => each.source === row.source && each.house === row.house)) await this.forgetHouse(provider, row.house); });
    }
  }

  /**
   * Plugin `plugin`'s sources are being turned on (before they count as on): the accounts queued for deletion are
   * deleted first, each in its workspace's turn. A failure is said and waits for the next reload (they stay hidden).
   */
  async registered(plugin: string): Promise<void> {
    for (const provider of this.providers().filter((each) => each.plugin === plugin && each.contribution)) {
      for (const row of this.pendingRows().filter((each) => each.source === provider.id)) {
        await this.exclusive(row.house, async () => { if (this.pendingRows().some((each) => each.source === row.source && each.house === row.house)) await this.forgetHouse(provider, row.house); });
      }
    }
  }

  private pendingRows(): ReturnType<SourceHouseStore["list"]> {
    const store = this.deps.houses;
    if (!store) return [];
    try { return store.readable() ? store.list().filter((row) => row.pending) : []; } catch { return []; }
  }

  /** Every account of `provider` in deleted workspace `house` deleted through its plugin, then its record; said either way. */
  private async forgetHouse(provider: SourceProvider, house: string): Promise<void> {
    const contribution = provider.contribution!;
    const label = provider.label;
    try {
      const listed = (): string[] => {
        const given: unknown = provider.run("accounts", () => contribution.accounts(house));
        return Array.isArray(given) ? given.flatMap((each: unknown) => (each && typeof each === "object" && typeof (each as { id?: unknown }).id === "string" ? [(each as { id: string }).id] : [])) : [];
      };
      const ids = listed();
      if (ids.length) {
        const disconnect = contribution.disconnect;
        if (typeof disconnect !== "function") throw new HouseholdError(`plugin ${provider.pluginLabel} can't remove its accounts`);
        for (const id of ids) {
          const controller = new AbortController();
          try {
            const result = await this.callPlugin(provider, "disconnect", () => disconnect(house, id, controller.signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect);
            if ("error" in result) throw result.error;
          } finally { controller.abort(); }
        }
        if (listed().length) throw new HouseholdError(`plugin ${provider.pluginLabel} still lists them`);
      }
      this.deps.houses?.delete(provider.id, house);
      if (ids.length) this.checkpoint();
      if (ids.length) this.deps.log(`credential source ${label}: the accounts of deleted workspace ${house} were deleted`);
    } catch (error) {
      this.deps.log(`credential source ${label}: the accounts of deleted workspace ${house} could not be deleted (${error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 300) : "an error"}): tried again at the next reload; a workspace of that name gets none of them, and no new one of ${label}, meanwhile`);
    }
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
