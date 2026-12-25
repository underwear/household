import { CONNECTOR_KIND } from "./plugin-manifest";

/*
 * The connector lists Household 0.21 and older keep, one key per kind (`house.connectors.<kind>.v1`, a JSON list of
 * connections), and the rule every writer of them follows from 0.22 on (p4-design.md D16, §7.2–7.4, N1): while a
 * downgrade to 0.21 is supported, an entry carries the bots and access it is used with only in the fail-closed shape
 * with the mark (no real bot, read only), so an older Household reads it as bound to no one; the owner's choice lives in
 * core's own records. Pure, and named for no kind: which kinds keep a list, and each one's fail-closed fields, are the
 * connectors' registry's (`LEGACY_CONNECTOR_LISTS`, app/connectors.ts). The check is the same for a plugin's
 * `ctx.kv.set` (app/plugin-host.ts) and for core's own writers (`guardedConnectorList`, wired into them by P4.4).
 */

/**
 * What a fail-closed entry's `pets` holds instead of bots: no bot's name can be it (names are lower-case slugs), so an
 * older Household binds no bot to the connection, and shows the owner why.
 */
export const CONNECTOR_MARK = "(bots are chosen in Household 0.22 or later)";

/** The key of `kind`'s list. */
export const legacyConnectorKey = (kind: string) => `house.connectors.${kind}.v1`;

/**
 * A kind's binding fields (which bots use a connection, and what they may do) as an entry of its list holds them
 * fail-closed: `pets` is always `[CONNECTOR_MARK]`; `fields` must be there with these values; `ifPresent` may be absent,
 * or else must be its value (a field an older reader takes before the others, as Mail's `writePolicy`).
 */
export interface FailClosedShape {
  fields: Readonly<Record<string, unknown>>;
  ifPresent?: Readonly<Record<string, unknown>>;
  /**
   * The fields an older Household's reader dereferences, each with its JSON type (`strings`: a list of texts), so no
   * writer leaves an entry that would crash it (a spread of a missing list); `maybe`: the same, when present.
   */
  types?: Readonly<Record<string, FieldType>>;
  maybe?: Readonly<Record<string, FieldType>>;
}

/** A field's JSON type, as an older reader takes it. */
export type FieldType = "string" | "number" | "boolean" | "object" | "strings";

const typeWords = (type: FieldType) => (type === "strings" ? "a list of texts" : type === "object" ? "an object" : `a ${type}`);

const typed = (value: unknown, type: FieldType): boolean => {
  if (type === "strings") return Array.isArray(value) && value.every((each) => typeof each === "string");
  if (type === "object") return !!value && typeof value === "object" && !Array.isArray(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
};

/** The binding fields of an entry in the fail-closed shape with the mark: what every writer puts there. */
export function failClosedBinding(shape: FailClosedShape): Record<string, unknown> {
  return { pets: [CONNECTOR_MARK], ...shape.fields };
}

/** Why `entry` is not in the fail-closed shape with the mark (its binding fields), or undefined when it is. */
export function failClosedProblem(shape: FailClosedShape, entry: unknown): string | undefined {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "an entry is not an object";
  const fields = entry as Record<string, unknown>;
  const pets = fields.pets;
  if (!Array.isArray(pets) || pets.length !== 1 || pets[0] !== CONNECTOR_MARK) return "an entry names bots";
  for (const [field, value] of Object.entries(shape.fields)) if (fields[field] !== value) return `an entry's ${field} is not ${JSON.stringify(value)}`;
  for (const [field, value] of Object.entries(shape.ifPresent ?? {})) if (Object.hasOwn(fields, field) && fields[field] !== value) return `an entry's ${field} is not ${JSON.stringify(value)}`;
  for (const [field, type] of Object.entries(shape.types ?? {})) if (!typed(fields[field], type)) return `an entry's ${field} is not ${typeWords(type)}`;
  for (const [field, type] of Object.entries(shape.maybe ?? {})) if (Object.hasOwn(fields, field) && !typed(fields[field], type)) return `an entry's ${field} is not ${typeWords(type)}`;
  return undefined;
}

/**
 * Whether `entry`'s binding fields alone (its `pets`, and `shape`'s `fields` and `ifPresent`) are exactly the
 * fail-closed shape with the mark: what start-time re-adoption reads as "untouched since Household 0.22 last wrote it"
 * (§7.3). Its other fields may be anything: tokens, folders and `needsReconnect` change legitimately.
 */
export function bindingFieldsFailClosed(shape: FailClosedShape, entry: Readonly<Record<string, unknown>>): boolean {
  const pets = entry.pets;
  if (!Array.isArray(pets) || pets.length !== 1 || pets[0] !== CONNECTOR_MARK) return false;
  for (const [field, value] of Object.entries(shape.fields)) if (entry[field] !== value) return false;
  for (const [field, value] of Object.entries(shape.ifPresent ?? {})) if (Object.hasOwn(entry, field) && entry[field] !== value) return false;
  return true;
}

/**
 * `entry` with its binding fields made the fail-closed shape with the mark, every other field as it was (in place, in
 * its order; a binding field it lacked added at the end): what re-adoption writes back once it took the owner's choice.
 */
export function failClosedEntry(shape: FailClosedShape, entry: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const closed: Record<string, unknown> = { ...entry, ...failClosedBinding(shape) };
  for (const [field, value] of Object.entries(shape.ifPresent ?? {})) if (Object.hasOwn(entry, field)) closed[field] = value;
  return closed;
}

/** A connection of a list as re-adoption reads it: an object with its id and workspace. */
export type ListedConnection = Readonly<Record<string, unknown>> & { id: string; house: string };

/**
 * A stored list read for re-adoption: its entries, each an object with a text `id` and `house`; or why it can't be read
 * (then nothing of its kind is concluded from it: never "every connection gone").
 */
export function readConnectorList(value: string): { entries: ListedConnection[] } | { unreadable: string } {
  let list: unknown;
  try { list = JSON.parse(value); } catch { return { unreadable: "it is not JSON" }; }
  if (!Array.isArray(list)) return { unreadable: "it is not a list" };
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { unreadable: "an entry is not an object" };
    const { id, house } = entry as Record<string, unknown>;
    if (typeof id !== "string" || typeof house !== "string") return { unreadable: "an entry has no id or workspace" };
  }
  return { entries: list as ListedConnection[] };
}

/**
 * What an entry an older Household wrote says of its binding, by its kind's own rules (each kind's `adopted`): the
 * names it binds as written, its write policy as that Household resolved it, the kind's own binding fields beyond it
 * (Mail's `sendPolicy` and `allowManage`), and the account it is, in the owner's words and by the provider's id.
 */
export interface AdoptedBinding {
  names: readonly string[];
  writePolicy: "disabled" | "approval" | "auto";
  fields?: Readonly<Record<string, unknown>>;
  account: string;
  accountId?: string;
}

/** Why `value`, to be stored as a list of `shape`'s kind, may not be (not a JSON list, or an entry not fail-closed). */
export function connectorListProblem(shape: FailClosedShape, value: string): string | undefined {
  let list: unknown;
  try { list = JSON.parse(value); } catch { return "it is not JSON"; }
  if (!Array.isArray(list)) return "it is not a list";
  for (const entry of list) {
    const problem = failClosedProblem(shape, entry);
    if (problem) return problem;
  }
  return undefined;
}

/** A write of a connector list refused by the rule: nothing was written. */
export class ConnectorListRefused extends Error {}

/**
 * The guard on core's own writers of a kind's list (§3.10): `items` as they are, or a throw before anything is written
 * when an entry is not in the fail-closed shape with the mark. The seam P4.4 wires into each core-side kind's write.
 */
export function guardedConnectorList<T>(kind: string, shape: FailClosedShape, items: readonly T[]): readonly T[] {
  for (const entry of items) {
    const problem = failClosedProblem(shape, entry);
    if (problem) throw new ConnectorListRefused(`Household was about to store the bots or access of a ${kind} connection in its list (${problem}); nothing was written`);
  }
  return items;
}

/**
 * The connector kinds Household keeps something of (D15): every `connector:<kind>` provider of its approvals, and
 * every kind with a list (`house.connectors.<kind>.v1`). Each such kind stays reserved for its own plugin.
 */
export function keptConnectorKinds(providers: Iterable<string>, keys: Iterable<string>): string[] {
  const kinds = new Set<string>();
  for (const provider of providers) {
    const kind = /^connector:(.+)$/.exec(provider)?.[1];
    if (kind !== undefined && CONNECTOR_KIND.test(kind)) kinds.add(kind);
  }
  for (const key of keys) {
    const kind = /^house\.connectors\.([^.]+)\.v1$/.exec(key)?.[1];
    if (kind !== undefined && CONNECTOR_KIND.test(kind)) kinds.add(kind);
  }
  return [...kinds].sort();
}
