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
 * - Removing: the plugin's `disconnect` (what it kept for the account deleted at once), refused while a secret names it
 *   or its plugin is off (its data is kept then).
 * - A secret added from a source names an account the source has in that same workspace, checked when it is added.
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
  /** After an account is deleted (a private key with it): the database's log moved into its file and emptied, so no copy lingers there. */
  checkpoint?(): void;
  /**
   * Whether workspace `house` is in the config as it is now, read under its lock: asked once an account was added, so
   * one whose workspace was removed meanwhile is never kept. None: always (tests of other things).
   */
  houseExists?(house: string): Promise<boolean>;
  /**
   * How long to wait before each locked read of a just-added account's workspace (`houseExists`) once a read could not
   * be had, and between later checks (doubling, at most `max`): tests make them short.
   */
  confirmMs?: { reads: readonly number[]; base: number; max: number };
  /**
   * Which workspaces each source has accounts in (owner `source-host`): a removed workspace's accounts are deleted through
   * their plugin, and never shown or used for a workspace of that name until they are. None: no workspace is ever hidden
   * (tests of other things).
   */
  houses?: SourceHouseStore;
  now?: () => number;
}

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

export class SourceAccounts {
  /** By source, its flows under way. */
  private readonly underway = new Map<string, number>();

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

  /**
   * An account added to workspace `house` through a form of source `source` (`{flow: "form", fields}`): its fields
   * checked, its secret ones redacted before the plugin is handed them, once; the account it makes checked. The account,
   * as the list shows it.
   */
  async connect(source: string, house: string, input: unknown): Promise<{ account: string; label: string }> {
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
      // Known before the plugin keeps anything: when the workspace goes, its accounts go with it (`noteConfig`). A
      // record that can't be written fails the add, so no account is ever kept that its workspace's removal would miss.
      try { this.deps.houses?.seen(source, house, this.now()); } catch { throw new HouseholdError(`Household's records of ${label} accounts can't be written now; nothing was added`); }
      this.added.set(`${source}\n${house}`, ++this.addedCount);
      const submit = provider.contribution.flows.form?.submit;
      if (typeof submit !== "function") throw new HouseholdError(`${label}'s accounts can't be added here`);
      const made: unknown = await provider.run("form flow's submit", () => submit({ house, fields: { ...fields.data }, signal: controller.signal }), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.flow);
      const checked = checkedNewConnection(made);
      if ("refused" in checked) {
        this.deps.trouble(provider.plugin, `its account's result was refused: ${checked.refused}`);
        throw new HouseholdError(`${label}'s account was refused: plugin ${provider.pluginLabel}'s ${checked.refused}`);
      }
      // Its workspace still there (under the config's lock), and not an earlier one's of its name being deleted. Only a
      // confirmed removal lets anything go (the new account, then the workspace's); a read that can't be had decides
      // nothing: the new account is kept, checked again later, and the add says so. Existing accounts are never touched.
      const verdict = await this.confirmHouse(house);
      const pending = this.pendingState(source, house);
      if (verdict === "removed" || pending === "pending") {
        await this.letGo(source, house, checked.connection, controller.signal);
        throw new HouseholdError(`workspace ${house} was removed while the ${label} account was being added: nothing was kept`);
      }
      if (verdict === "unknown" || pending === "unknown") {
        this.recheckLater(source, house, checked.connection, 0);
        throw new HouseholdError(`Household couldn't confirm that workspace ${house} is still in its config (it can't be read now): ${label} account ${checked.connection} is kept and checked again, and deleted only if the workspace turns out to be gone. Fix the config, then add the secret with --account ${checked.connection}`);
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

  /**
   * Account `account` of source `source` removed from workspace `house` by the owner: its plugin deletes what it kept
   * for it (a private key, its tokens) at once. Refused while a secret names it (`users`), while its plugin is off (its
   * data is kept then), and for an account the workspace doesn't have.
   */
  async remove(source: string, house: string, account: string, users: readonly string[]): Promise<void> {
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
      await provider.run("disconnect", () => disconnect(house, account, controller.signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect);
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

  /** By `<source>\n<workspace>\n<account>`, the next check of a just-added account whose workspace could not be confirmed. */
  private readonly unconfirmed = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  /**
   * Whether workspace `house` is in the config now, by its locked read: `present`, `removed` (confirmed), or `unknown`
   * when no read could be had (each tried after its wait): never taken as gone.
   */
  private async confirmHouse(house: string): Promise<"present" | "removed" | "unknown"> {
    const ask = this.deps.houseExists;
    if (!ask) return "present";
    for (const wait of this.deps.confirmMs?.reads ?? [0, 250, 1000]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      try { return (await ask(house)) ? "present" : "removed"; } catch { /* inconclusive: read again */ }
    }
    return "unknown";
  }

  /** Whether source `source`'s accounts in `house` are pending deletion (`pending`), not (`clear`), or can't be told (`unknown`). */
  private pendingState(source: string, house: string): "pending" | "clear" | "unknown" {
    const store = this.deps.houses;
    if (!store) return "clear";
    try { return !store.readable() ? "unknown" : store.list().some((row) => row.source === source && row.house === house && row.pending) ? "pending" : "clear"; } catch { return "unknown"; }
  }

  /** A just-added account of a workspace confirmed gone let go through its plugin, and the workspace's others with it (`follow`). */
  private async letGo(source: string, house: string, account: string, signal: AbortSignal): Promise<void> {
    const provider = this.provider(source);
    const disconnect = provider?.contribution?.disconnect;
    try { if (provider && typeof disconnect === "function") await provider.run("disconnect", () => disconnect(house, account, signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect); } catch { /* the workspace's record still has it deleted */ }
    try { this.deps.houses?.markPending(source, house); } catch { /* hidden() reads it fail-closed */ }
    this.checkpoint();
    void this.follow();
  }

  /**
   * A just-added account whose workspace could not be confirmed, checked again (doubling waits, at most five minutes):
   * kept once the workspace is confirmed there; let go once it is confirmed gone; nothing done while it can't be told.
   */
  private recheckLater(source: string, house: string, account: string, attempt: number): void {
    if (this.stopped) return;
    const key = `${source}\n${house}\n${account}`;
    const timing = this.deps.confirmMs ?? { reads: [0, 250, 1000], base: 5000, max: 300_000 };
    clearTimeout(this.unconfirmed.get(key));
    const timer = setTimeout(() => {
      void (async () => {
        if (this.stopped) return;
        const verdict = await this.confirmHouse(house);
        const pending = this.pendingState(source, house);
        if (verdict === "removed" || pending === "pending") {
          this.unconfirmed.delete(key);
          await this.letGo(source, house, account, AbortSignal.timeout(this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect));
          this.deps.log(`credential source ${source}: workspace ${house} is gone: account ${account}, added as it went, was deleted`);
        } else if (verdict === "present" && pending === "clear") {
          this.unconfirmed.delete(key);
          this.deps.log(`credential source ${source}: workspace ${house} is in the config: account ${account} is kept`);
        } else this.recheckLater(source, house, account, attempt + 1);
      })();
    }, Math.min(timing.max, timing.base * 2 ** attempt));
    timer.unref?.();
    this.unconfirmed.set(key, timer);
  }

  /** Household stops: no check of an unconfirmed account runs any more. */
  stop(): void {
    this.stopped = true;
    for (const timer of this.unconfirmed.values()) clearTimeout(timer);
    this.unconfirmed.clear();
  }

  private checkpoint(): void {
    try { this.deps.checkpoint?.(); } catch { /* the next checkpoint moves it; never the deletion's failure */ }
  }

  /**
   * Whether source `source`'s accounts in `house` are an earlier workspace's of that name, still to be deleted (pending):
   * never shown, added to or used then. Fail-closed: when the records can't be read, every workspace is.
   */
  hidden(source: string, house: string): boolean {
    const store = this.deps.houses;
    if (!store) return false;
    try { return !store.readable() || store.list().some((row) => row.source === source && row.house === house && row.pending); } catch { return true; }
  }

  /**
   * The workspaces of the config as it is now (`houses`), told from where it is written or read, never a snapshot an
   * older reload holds: a workspace a source has accounts in that is not among them has left, and is marked pending at
   * once (hidden from a workspace of that name), then its accounts are deleted (`follow`). `readAt`: `readMark()` as the
   * read that gave `houses` began (none: they are the config being written now): an account added in this run since then
   * may be for a workspace made since, so it is judged at the next look, never by this one. A count kept in memory, not a
   * time: a record's own time (another run's, a clock moved) never decides.
   */
  noteConfig(houses: readonly string[], readAt?: number): void {
    const store = this.deps.houses;
    if (!store) return;
    let marked = false;
    try {
      if (!store.readable()) return;
      for (const row of store.list()) {
        // Added in this run after the read began (an in-process count, never a clock: a record's time may be anything).
        const added = this.added.get(`${row.source}\n${row.house}`);
        if (row.pending || houses.includes(row.house) || (readAt !== undefined && added !== undefined && added > readAt)) continue;
        store.markPending(row.source, row.house);
        marked = true;
      }
    } catch { return; }
    if (marked) void this.follow();
  }

  /** The follows under way, one after another: two never delete the same workspace's accounts at once. */
  private following: Promise<void> = Promise.resolve();
  /** A count of accounts added in this run, and by `<source>\n<workspace>` the count when one was last added there. */
  private addedCount = 0;
  private readonly added = new Map<string, number>();

  /** The count of accounts added so far in this run: what a read of the config that begins now is told (`noteConfig`'s `readAt`). */
  readMark(): number { return this.addedCount; }

  /** `work` after every deletion already under way (`follow`, `registered`): one after another. */
  private chained(work: () => Promise<void>): Promise<void> {
    const next = this.following.then(work);
    this.following = next.catch(() => undefined);
    return next;
  }

  /**
   * The accounts of removed workspaces (pending) of every source running now deleted through its plugin. Decides
   * nothing about which workspaces are gone (`noteConfig` does, from the config as written or read). Resolves once
   * those it tried are done (a failure waits for the next one).
   */
  follow(): Promise<void> {
    return this.chained(() => this.forgetPending());
  }

  private async forgetPending(): Promise<void> {
    const store = this.deps.houses;
    if (!store) return;
    let rows: ReturnType<SourceHouseStore["list"]>;
    try { if (!store.readable()) return; rows = store.list().filter((row) => row.pending); } catch { return; }
    const providers = this.providers();
    for (const row of rows) {
      const provider = providers.find((each) => each.id === row.source);
      if (provider?.active && provider.contribution) await this.forgetHouse(provider, row.house);
    }
  }

  /**
   * Plugin `plugin`'s sources are being turned on (before they count as on): the accounts of removed workspaces they
   * still have are deleted first. A failure is said and waits for the next reload (they stay hidden).
   */
  registered(plugin: string): Promise<void> {
    return this.chained(async () => {
      const store = this.deps.houses;
      if (!store) return;
      let rows: ReturnType<SourceHouseStore["list"]>;
      try { if (!store.readable()) return; rows = store.list().filter((row) => row.pending); } catch { return; }
      for (const provider of this.providers().filter((each) => each.plugin === plugin && each.contribution)) {
        for (const row of rows.filter((each) => each.source === provider.id)) await this.forgetHouse(provider, row.house);
      }
    });
  }

  /** Every account of `provider` in removed workspace `house` deleted through its plugin, then its record; said either way. */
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
          try { await provider.run("disconnect", () => disconnect(house, id, controller.signal), this.deps.deadlineMs ?? CONNECTOR_DEADLINES_MS.disconnect); } finally { controller.abort(); }
        }
        if (listed().length) throw new HouseholdError(`plugin ${provider.pluginLabel} still lists them`);
      }
      this.deps.houses?.delete(provider.id, house);
      if (ids.length) this.checkpoint();
      if (ids.length) this.deps.log(`credential source ${label}: the accounts of removed workspace ${house} were deleted`);
    } catch (error) {
      this.deps.log(`credential source ${label}: the accounts of removed workspace ${house} could not be deleted (${error instanceof HouseholdError ? this.deps.redact(error.message).slice(0, 300) : "an error"}): tried again at the next reload; a workspace of that name never sees them meanwhile`);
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
