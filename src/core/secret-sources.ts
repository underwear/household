import { CONNECTION_ID } from "./connect-flows";
import { connectFlowsProblem, flowHandlersProblem, type ConnectHosts } from "./connector-contract";
import type { CredentialSourceContribution, DescribedCredentialSource, FormField, SourceRef } from "./plugin";
import { isSourceManaged, SOURCE_MARKER } from "./secrets";

export { isSourceManaged, SOURCE_MARKER };

/*
 * Workspace secrets whose value comes from a plugin's credential source (p4-design.md §5.2): the marker that names one,
 * the headers such a value may go in, what a source must describe and give, and what a value it publishes may be.
 * Pure: the host runs the plugin's code, `app/source-values.ts` keeps the values.
 *
 * Only a value that starts with the marker's prefix is a source's: a literal secret (a personal token) is never read as
 * one, never staged and never withdrawn.
 */


/** A source's id, as a manifest's `provides.credentialSources[].id` is (no colon: the marker splits on the first). */
const SOURCE_ID = /^(?!.*--)[a-z][a-z0-9-]{1,38}[a-z0-9]$/;


/** The source and account a secret's value names, or undefined when it is not a source's, or is one Household can't read. */
export function sourceMarker(value: string): { source: string; account: string } | undefined {
  if (!isSourceManaged(value)) return undefined;
  const rest = value.slice(SOURCE_MARKER.length);
  const colon = rest.indexOf(":");
  if (colon < 0) return undefined;
  const source = rest.slice(0, colon), account = rest.slice(colon + 1);
  return SOURCE_ID.test(source) && CONNECTION_ID.test(account) ? { source, account } : undefined;
}

/** A secret's value naming account `account` of source `source`. */
export const sourceMarkerOf = (source: string, account: string): string => `${SOURCE_MARKER}${source}:${account}`;

/**
 * The headers a source's value may be filled into: never `host`, `cookie` or a proxy's, which would carry it somewhere
 * else or into what a page keeps.
 */
export const SOURCE_HEADERS: readonly string[] = ["authorization", "x-api-key"];

/** Why a secret with `value` may not use `header`, or undefined: a source's value goes only in `SOURCE_HEADERS`. */
export function sourceHeaderProblem(value: string, header: string): string | undefined {
  if (!isSourceManaged(value) || SOURCE_HEADERS.includes(header.trim().toLowerCase())) return undefined;
  return `a secret whose value comes from a credential source goes in ${SOURCE_HEADERS.join(" or ")} only`;
}

/** The longest value a source may publish, and the shortest (what is shorter could not be redacted reliably). */
export const SOURCE_VALUE_MAX = 16 * 1024;
export const SOURCE_VALUE_MIN = 8;

/** Why `value` can't be a source's value (it goes into a header as it is, and is redacted wherever it would show), or undefined. Never quotes it. */
export function sourceValueProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return "it is not text";
  if (value.length < SOURCE_VALUE_MIN) return `it is shorter than ${SOURCE_VALUE_MIN} characters`;
  if (value.length > SOURCE_VALUE_MAX) return `it is longer than ${SOURCE_VALUE_MAX / 1024} KiB`;
  if (!/^[\x21-\x7e]+$/.test(value)) return "it has spaces, line breaks or characters a header can't carry";
  if (isSourceManaged(value)) return "it is a marker, not a value";
  return undefined;
}

/** A ref as core keys it (its source's id first): one string per secret and account. */
export const refKey = (source: string, ref: SourceRef): string => `${source}\n${ref.house}\n${ref.secret}\n${ref.account}`;

/** `raw` as a ref, if it is one in shape (what a plugin hands back is checked before it is compared). */
export function sourceRefOf(raw: unknown): SourceRef | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { target, house, secret, account } = raw as Record<string, unknown>;
  if (target !== "secret" || typeof house !== "string" || typeof secret !== "string" || typeof account !== "string") return undefined;
  return { target, house, secret, account };
}

const line = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

/** Why a described credential source is refused, or undefined. `connect`: what its manifest names for its flows. */
export function describedSourceProblem(raw: unknown, connect: ConnectHosts): string | undefined {
  const source = raw && typeof raw === "object" ? (raw as Partial<DescribedCredentialSource>) : undefined;
  if (!source || typeof source.id !== "string") return "a credential source it describes has no id";
  const of = `its credential source ${source.id}`;
  if (!line(source.label, 80)) return `${of} needs a label of one short line`;
  if (source.target !== "secret") return `${of}'s target is "secret": its values fill workspace secrets`;
  if (!Array.isArray(source.connect) || source.connect.length > 4) return `${of} has at most four ways to connect an account (connect), in a list`;
  const flows = connectFlowsProblem(of, source.connect, connect);
  if (flows) return flows;
  if (source.updatable !== undefined) {
    // Resolved as updates resolve them (`updatableFields`): every key a non-secret field of its form flow, one there is.
    const form = source.connect.find((flow) => (flow as { kind?: unknown }).kind === "form") as { fields?: { key: string; secret?: boolean }[] } | undefined;
    if (!form) return `${of} declares updatable fields but has no form flow`;
    const fields = form.fields ?? [];
    if (!Array.isArray(source.updatable) || !source.updatable.length || source.updatable.some((key) => typeof key !== "string" || !fields.some((field) => field.key === key && field.secret !== true))) return `${of}'s updatable fields are non-secret fields of its form`;
  }
  return undefined;
}

/**
 * The fields an account's update takes (`DescribedCredentialSource.updatable`), resolved once for the declaration's check,
 * updates and both clients: the named, non-secret fields of its form flow; none without one.
 */
export function updatableFields(source: Pick<DescribedCredentialSource, "connect" | "updatable"> | undefined): FormField[] {
  const form = source?.connect.find((flow) => flow.kind === "form");
  const fields = form && form.kind === "form" ? form.fields ?? [] : [];
  return fields.filter((field) => (source?.updatable ?? []).includes(field.key) && !(field.type === "string" && field.secret === true));
}

/** Why what `activate` gave for its credential sources does not match what it described, or undefined. */
export function sourceContributionsProblem(raw: unknown, described: readonly DescribedCredentialSource[]): string | undefined {
  if (!Array.isArray(raw)) return "its credential sources contribution is not a list";
  const ids = new Set<string>();
  for (const given of raw as unknown[]) {
    const each = given && typeof given === "object" ? (given as Partial<CredentialSourceContribution>) : undefined;
    const id = each?.id;
    const spec = described.find((source) => source.id === id);
    if (!each || typeof id !== "string" || !spec) return "it contributes a credential source it did not describe";
    if (ids.has(id)) return `it contributes its credential source ${id} twice`;
    ids.add(id);
    for (const name of ["accounts", "keep"] as const) if (typeof each[name] !== "function") return `its credential source ${id} needs ${name}()`;
    if (each.disconnect !== undefined && typeof each.disconnect !== "function") return `its credential source ${id}'s disconnect is not a function`;
    if (each.update !== undefined && typeof each.update !== "function") return `its credential source ${id}'s update is not a function`;
    if (spec.updatable?.length && typeof each.update !== "function") return `its credential source ${id} declares updatable fields but gives no update()`;
    const flowProblem = flowHandlersProblem(`its credential source ${id}`, each.flows, spec.connect);
    if (flowProblem) return flowProblem;
  }
  for (const spec of described) if (!ids.has(spec.id)) return `it describes its credential source ${spec.id} but does not contribute it`;
  return undefined;
}

/**
 * What a secret's value typed by hand (the admin's form, `house secret add|set`, a bot's request, a capability's key)
 * is refused with when it is a credential source's marker: only Household writes one, from an account the source has in
 * that workspace (Secrets → Add from <source>, `house secret add <workspace> <name> --from <source>`). A secret saved in
 * household.yaml by hand is read as before.
 */
export const TYPED_SOURCE_MARKER = `a value starting with ${SOURCE_MARKER} names a credential source's account, and only Household writes one: add the secret from its source instead (Secrets → Add from …, or house secret add <workspace> <name> --from <source>)`;

/** Why `value`, typed by hand as a secret's value, is refused (`TYPED_SOURCE_MARKER`), or undefined. */
export const typedSourceProblem = (value: string | undefined): string | undefined => (value !== undefined && isSourceManaged(value.trim()) ? TYPED_SOURCE_MARKER : undefined);

/** An account of a credential source in one workspace, as the admin and the CLI list it: never what it keeps (a key, a token). */
export interface SourceAccountView {
  id: string;
  /** The account as its owner knows it. */
  account: string;
  /** What is wrong with it now, in the owner's words (a new value could not be had, say). */
  trouble?: string;
  /** What its form was given, its non-secret fields only (checked against the form's fields; a secret field never). */
  fields?: Record<string, unknown>;
  /** Non-secret fields it has a value for that can't be shown as its form takes them: a change leaves them as they are. */
  unshown?: string[];
  /** The workspace's secrets whose value comes from it. */
  secrets: string[];
  /**
   * It as it is now, opaque: what its removal carries back (with the workspace's revision), refused once it was added
   * again, replaced or the workspace remade since, or Household restarted.
   */
  version: string;
}

/** A credential source as the admin and the CLI see it in one workspace (`GET /api/houses/<workspace>/sources`). */
export interface SourceSummary {
  id: string;
  label: string;
  plugin: string;
  pluginLabel: string;
  /** The hosts its values may go to (its manifest's): what a secret from it goes to unless the owner names fewer. */
  hosts: string[];
  /** Why its accounts can't be added or removed now, in the owner's words ("needs plugin … (off)"); none: they can. */
  unavailable?: string;
  /** How an account of it is added: its forms (their fields; a secret field is write-only). */
  flows: { kind: "form"; label: string; fields: FormField[] }[];
  /** Its accounts in this workspace (none while its plugin is off: they are kept, unread). */
  accounts: SourceAccountView[];
  /** The fields of its form an account's change takes (`DescribedCredentialSource.updatable`); none: remove, add again. */
  updatable?: string[];
  /**
   * The workspace's revision as this list was read (G2 v4.1): a request made from it (an account added, a secret from
   * one) carries it back, and is refused once the workspace was deleted or made again under its name since.
   */
  revision: string;
}

/** One source's accounts in a workspace as one whole, valid list from its plugin: an empty one is a record still to clear. */
export interface SourceAccountsListed { source: string; label: string; plugin: string; accounts: { id: string; account: string }[] }
/** A source whose accounts in a workspace can't be listed now (its plugin off, failed, removed, or another's), and why. */
export interface SourceAccountsUnknown { source: string; label: string; plugin: string; why: string }

/**
 * A workspace's accounts across every credential source, as Household read them at once (`GET /api/houses/<workspace>
 * /source-accounts`, and each orphaned name of `GET /api/sources/orphans`): what deleting it, or pruning them, concerns.
 */
export interface WorkspaceAccountsView {
  house: string;
  /** The workspace's revision now: a deletion made from this view carries it. */
  revision: string;
  /**
   * These exact accounts, as they are now (each one's own revision, this run of Household): what "remove these accounts"
   * and prune carry back, refused once any of them was added, replaced or removed since, or Household restarted.
   */
  consent: string;
  /** The sources with accounts there, or a record of having had some (an empty list: cleared by a prune or a deletion). */
  sources: SourceAccountsListed[];
  /** The sources Household has a record of there whose accounts can't be listed now. */
  unknown: SourceAccountsUnknown[];
}

/** The accounts of a view as one line ("GitHub App: accounts 7, 8; Vault: can't be listed (…)"). */
export const accountsLine = (view: Pick<WorkspaceAccountsView, "sources" | "unknown">): string => [
  ...view.sources.map((each) => `${each.label}: ${each.accounts.length ? `account${each.accounts.length === 1 ? "" : "s"} ${each.accounts.map((one) => one.id).join(", ")}` : "a record, no accounts"}`),
  ...view.unknown.map((each) => `${each.label}: can't be listed (${each.why})`),
].join("; ");

/** What removing a workspace's accounts did, exactly: each one removed, and where it stopped (what failed, what is left). */
export interface AccountsOutcome {
  removed: { source: string; account: string }[];
  /** The account whose removal failed, and why (in the owner's words): nothing after it was tried. */
  failed?: { source: string; account: string; why: string };
  /** The accounts whose removal can't be told (outlived its deadline, or the list can't be read): nothing after was tried. */
  uncertain?: { source: string; account: string; why: string }[];
  /** What is still there: listed accounts, and sources that can't be listed. */
  left?: { sources: SourceAccountsListed[]; unknown: SourceAccountsUnknown[] };
  /** The workspace's secrets that name an account removed: broken while the workspace stays (its deletion failed). */
  broken?: string[];
  /** Which secrets broke can't be told: household.yaml could not be read. */
  configUnreadable?: true;
}

/**
 * What a removal of accounts did, line by line, exactly (both clients say it): what was removed, what failed, what is
 * left (a record with no accounts too: it still keeps the name from being created), the secrets that broke.
 */
export function outcomeLines(outcome: AccountsOutcome): string[] {
  return [
    // None confirmed, while one may have been: never said as "none removed".
    outcome.removed.length ? `removed ${outcome.removed.map((one) => `${one.source} ${one.account}`).join(", ")}` : outcome.uncertain?.length ? "no removal was confirmed" : "no account was removed",
    ...(outcome.failed ? [`${outcome.failed.source} ${outcome.failed.account} could not be removed: ${outcome.failed.why}`] : []),
    ...(outcome.uncertain ?? []).map((one) => `${one.source} ${one.account} may or may not have been removed: ${one.why}`),
    ...(outcome.left && (outcome.left.sources.length || outcome.left.unknown.length) ? [`left: ${accountsLine(outcome.left)}`] : []),
    ...(outcome.broken?.length ? [`secret${outcome.broken.length === 1 ? "" : "s"} ${outcome.broken.join(", ")} now name${outcome.broken.length === 1 ? "s" : ""} an account that is gone`] : []),
    ...(outcome.configUnreadable ? ["which secrets name a removed account can't be told now: household.yaml could not be read"] : []),
  ];
}

/** Where a secret whose value comes from a credential source gets it, as the Secrets list shows it ("from GitHub App"). */
export interface SecretSourceView {
  source: string;
  /** The source's name for the owner (its plugin's while that is off). */
  label: string;
  account: string;
  /** The account as its owner knows it, while its plugin is on and lists it. */
  accountLabel?: string;
  /** Why it gets no value now, in the owner's words; none: it does. */
  unavailable?: string;
  /** What is wrong with its account now (its source's words). */
  trouble?: string;
}
