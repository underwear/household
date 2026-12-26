import { z } from "zod";
import { flowSpecProblem, pasteRedirectOf } from "./connect-flows";
import type { ConnectFlowSpec, ConnectorContribution, DescribedConnector } from "./plugin";

/*
 * The connector contract's static rules (p4-design.md §3.1): what a plugin's `describe` must say of each connector kind,
 * and what its `activate` must give for it. Pure: the host runs the plugin's code and hands the results here.
 */

/** Calls a bot may make in a minute unless the kind says otherwise, and the most it may say. */
export const DEFAULT_CALLS_PER_MINUTE = 10;
export const MAX_CALLS_PER_MINUTE = 600;
/** The most a read's answer may be unless the kind says less, and at most (as JSON, UTF-8). */
export const DEFAULT_MAX_RESULT_BYTES = 256 * 1024;
export const MAX_RESULT_BYTES = 1024 * 1024;
/**
 * How long each async call into a connector may take (§3.1: deadlines on async calls only; synchronous ones are timed
 * for the log, never cut off). Flows' provider steps (authorize is synchronous) share `flow`. A read that moves a whole
 * file (`files: "download"`) has `transfer`: its deadline passing is the file's size or the link's speed, never a sign
 * the plugin is broken, so it does not make the plugin degraded. Each deadline also aborts the call's signal.
 */
export const CONNECTOR_DEADLINES_MS = { read: 120_000, transfer: 300_000, prepare: 120_000, recheck: 30_000, execute: 300_000, flow: 30_000, disconnect: 30_000, forget: 30_000 } as const;

/** The longest `notes` a kind may add to its tools' descriptions. */
export const NOTES_MAX = 1000;
/** The most operations one kind may declare. */
export const MAX_OPERATIONS = 200;

/** Names a parameter may not have at any depth: who calls is core's, never an argument's. */
const IDENTITY = new Set(["house", "workspace", "pet", "bot", "agent"]);

/** Whether a JSON Schema names an identity property at any depth (its name, or undefined). */
export function identityPropertyOf(schema: unknown, depth = 0): string | undefined {
  if (!schema || typeof schema !== "object" || depth > 32) return undefined;
  if (Array.isArray(schema)) { for (const each of schema) { const found = identityPropertyOf(each, depth + 1); if (found) return found; } return undefined; }
  const record = schema as Record<string, unknown>;
  const properties = record.properties;
  if (properties && typeof properties === "object" && !Array.isArray(properties)) {
    for (const name of Object.keys(properties)) if (IDENTITY.has(name.toLowerCase())) return name;
  }
  for (const value of Object.values(record)) { const found = identityPropertyOf(value, depth + 1); if (found) return found; }
  return undefined;
}

/** Keys of a JSON Schema whose value is one sub-schema, a map of them, or a list of them. */
const ONE = ["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "unevaluatedProperties", "unevaluatedItems", "additionalItems"];
const MAP = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"];
const LIST = ["anyOf", "oneOf", "allOf", "prefixItems"];
/** Keys that say nothing of what a value may be: a schema of only these takes anything. */
const NOTES = new Set(["$schema", "$id", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment"]);

/**
 * Where a JSON Schema of parameters is not strict, in a few words, or undefined: an object that takes properties it
 * doesn't name (`additionalProperties` not false: a loose object, a record), named by pattern (`patternProperties`,
 * `propertyNames`), or a sub-schema that takes anything (`{}` or `true`: what `z.any`, `z.unknown` and `z.custom` make).
 * So nothing a bot passes reaches a plugin under a name no one checked (an identity among them).
 */
export function loosenessOf(schema: unknown, depth = 0): string | undefined {
  if (depth > 32) return "parameters nested too deeply";
  if (schema === true) return "a value of any kind";
  if (schema === false || schema === null || typeof schema !== "object" || Array.isArray(schema)) return undefined;
  const node = schema as Record<string, unknown>;
  if (Object.keys(node).every((key) => NOTES.has(key))) return "a value of any kind";
  if ("patternProperties" in node || "propertyNames" in node) return "properties named by a pattern (a record)";
  if ((node.type === "object" || "properties" in node) && node.additionalProperties !== false) return "properties it doesn't name (a loose object or a record)";
  for (const key of ONE) if (key in node && !(key === "additionalProperties" && node[key] === false)) { const found = loosenessOf(node[key], depth + 1); if (found) return found; }
  for (const key of MAP) {
    const map = node[key];
    if (map && typeof map === "object") for (const each of Object.values(map)) { const found = loosenessOf(each, depth + 1); if (found) return found; }
  }
  for (const key of LIST) if (Array.isArray(node[key])) for (const each of node[key] as unknown[]) { const found = loosenessOf(each, depth + 1); if (found) return found; }
  return undefined;
}

const line = (value: unknown, max: number) => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

/** What a kind's flows need of the manifest: the hosts the owner's browser may be sent to, the pages a paste may come from. */
export interface ConnectHosts { browserHosts: readonly string[]; pasteRedirects: readonly string[] }

/**
 * Why a described connector kind is refused (§3.1 "Validation in describe"), or undefined. `schemaOf` gives the JSON
 * Schema of an operation's parameters (the host makes it, inside the plugin's call); `connect` is the manifest's.
 */
export function describedConnectorProblem(raw: unknown, connect: ConnectHosts, schemaOf: (params: z.ZodType) => unknown): string | undefined {
  const connector = raw && typeof raw === "object" ? (raw as Partial<DescribedConnector>) : undefined;
  if (!connector || typeof connector.kind !== "string") return "a connector it describes has no kind";
  const kind = connector.kind;
  const of = `its connector ${kind}`;
  if (!line(connector.label, 80)) return `${of} needs a label of one short line`;
  if (connector.notes !== undefined && (typeof connector.notes !== "string" || connector.notes.length > NOTES_MAX || /[\p{Cc}\p{Cf}]/u.test(connector.notes.replace(/\n/g, " ")))) return `${of}'s notes are printable text of at most ${NOTES_MAX} characters`;
  if (connector.callsPerMinute !== undefined && (typeof connector.callsPerMinute !== "number" || !Number.isInteger(connector.callsPerMinute) || connector.callsPerMinute < 1 || connector.callsPerMinute > MAX_CALLS_PER_MINUTE)) return `${of}'s callsPerMinute is a whole number from 1 to ${MAX_CALLS_PER_MINUTE}`;
  if (connector.maxResultBytes !== undefined && (typeof connector.maxResultBytes !== "number" || !Number.isInteger(connector.maxResultBytes) || connector.maxResultBytes < 1024 || connector.maxResultBytes > MAX_RESULT_BYTES)) return `${of}'s maxResultBytes is from 1 KiB to 1 MiB`;
  // Its flows: at most one of each, each with what the manifest must name for it.
  if (!Array.isArray(connector.connect) || connector.connect.length === 0 || connector.connect.length > 4) return `${of} needs one to four ways to connect (connect)`;
  const flowProblem = connectFlowsProblem(of, connector.connect, connect);
  if (flowProblem) return flowProblem;
  // Its operations: unique ids, strict schemas with no identity at any depth, a write's descriptor each.
  if (!Array.isArray(connector.operations) || connector.operations.length > MAX_OPERATIONS) return `${of} declares at most ${MAX_OPERATIONS} operations, in a list`;
  if (!Array.isArray(connector.approvals)) return `${of}'s approvals must be a list`;
  const ids = new Set<string>();
  for (const operation of connector.operations) {
    const id = operation && typeof operation === "object" ? operation.id : undefined;
    if (typeof id !== "string" || !/^[a-z][A-Za-z0-9._-]{0,79}$/.test(id)) return `${of} has an operation whose id is not a short name`;
    if (ids.has(id)) return `${of} declares the operation ${id} twice`;
    ids.add(id);
    if (operation.access !== undefined && operation.access !== "read" && operation.access !== "write") return `${of}'s operation ${id} is read or write`;
    if (operation.service !== undefined && !(typeof operation.service === "string" && /^[a-z][a-z0-9-]{0,39}$/.test(operation.service))) return `${of}'s operation ${id} names its service by a short name`;
    if (operation.files !== undefined && operation.files !== "upload" && operation.files !== "download") return `${of}'s operation ${id} moves files by upload or download`;
    if (!line(operation.description, 2000)) return `${of}'s operation ${id} needs a description`;
    if (!(operation.params instanceof z.ZodType)) return `${of}'s operation ${id} has no parameters' schema (made with lib.z)`;
    const schema = schemaOf(operation.params);
    if (schema === undefined || schema === null || typeof schema !== "object") return `${of}'s operation ${id} has parameters that can't be read as JSON Schema`;
    const loose = loosenessOf(schema);
    if (loose) return `${of}'s operation ${id} takes ${loose}: its parameters are strict all the way down (lib.z.strictObject, no records, no any or custom)`;
    const identity = identityPropertyOf(schema);
    if (identity) return `${of}'s operation ${id} takes ${JSON.stringify(identity.slice(0, 40))}: who calls comes from Household, never from parameters`;
    const write = operation.access !== "read";
    const descriptors = connector.approvals.filter((each) => each && typeof each === "object" && each.id === id);
    if (!write && descriptors.length) return `${of}'s operation ${id} reads, so it has no approval`;
    if (write && descriptors.length !== 1) return `${of}'s operation ${id} changes the account, so it needs exactly one approval (its request)`;
  }
  for (const descriptor of connector.approvals) {
    const id = descriptor && typeof descriptor === "object" ? descriptor.id : undefined;
    if (typeof id !== "string" || !ids.has(id)) return `${of} has an approval for an operation it does not declare`;
    if (descriptor.provider !== `connector:${kind}`) return `${of}'s approval of ${id} is not connector:${kind}'s`;
    if (typeof descriptor.version !== "number" || !Number.isInteger(descriptor.version) || descriptor.version < 1) return `${of}'s approval of ${id} needs a version of 1 or more`;
    if (descriptor.keys !== "writes") return `${of}'s approval of ${id} keeps its keys as connectors' writes do (keys: "writes")`;
    if (!(descriptor.content instanceof z.ZodType)) return `${of}'s approval of ${id} has no content schema (made with lib.z)`;
    if (typeof descriptor.preview !== "function" || typeof descriptor.request !== "function") return `${of}'s approval of ${id} needs preview() and request()`;
  }
  return undefined;
}

/**
 * Why the flows `of` (a connector kind, a credential source) describes are refused, or undefined: each by its own rules,
 * at most one of each kind, each with what the manifest must name for it (`connect`).
 */
export function connectFlowsProblem(of: string, list: readonly unknown[], connect: ConnectHosts): string | undefined {
  const flows = new Set<string>();
  for (const raw of list) {
    const problem = flowSpecProblem(raw);
    if (problem) return `${of}: ${problem}`;
    const flow = raw as ConnectFlowSpec;
    if (flows.has(flow.kind)) return `${of} has two ${flow.kind} flows`;
    flows.add(flow.kind);
    if (flow.kind === "paste" && connect.pasteRedirects.length === 0) return `${of} connects by a pasted address without naming the page it comes from (household.connect.pasteRedirects)`;
    if (flow.kind === "paste" && flow.redirect !== undefined && !connect.pasteRedirects.includes(flow.redirect)) return `${of}'s paste flow ends on a page its manifest does not name (household.connect.pasteRedirects)`;
    if (flow.kind === "paste" && pasteRedirectOf(flow, connect.pasteRedirects) === undefined) return `${of}'s paste flow must say which of its manifest's pasteRedirects it ends on (redirect)`;
    if ((flow.kind === "oauth" || flow.kind === "paste" || flow.kind === "device") && connect.browserHosts.length === 0) return `${of} sends the owner's browser to a sign-in page without naming its hosts (household.connect.browserHosts)`;
  }
  return undefined;
}

/** Why the flows' handlers `given` (a contribution's `flows`) lack one a described flow needs (`ConnectHandlers`), or undefined. */
export function flowHandlersProblem(of: string, given: unknown, described: readonly ConnectFlowSpec[]): string | undefined {
  const flows = given && typeof given === "object" ? given : undefined;
  if (!flows) return `${of} needs its flows' handlers`;
  for (const flow of described) {
    const handlers = (flows as Record<string, unknown>)[flow.kind];
    for (const name of FLOW_HANDLERS[flow.kind] ?? []) {
      if (!handlers || typeof handlers !== "object" || typeof (handlers as Record<string, unknown>)[name] !== "function") return `${of}'s ${flow.kind} flow needs ${name}()`;
    }
  }
  return undefined;
}

/** The handlers each flow needs (`ConnectHandlers`). */
const FLOW_HANDLERS: Readonly<Record<string, readonly string[]>> = { oauth: ["authorize", "exchange"], paste: ["authorize", "exchange"], device: ["start", "poll"], form: ["submit"] };

/** Why what `activate` gave for its connectors does not match what it described (§3.1), or undefined. */
export function connectorContributionsProblem(raw: unknown, described: readonly DescribedConnector[]): string | undefined {
  if (!Array.isArray(raw)) return "its connectors contribution is not a list";
  const kinds = new Set<string>();
  for (const given of raw as unknown[]) {
    const each = given && typeof given === "object" ? (given as Partial<ConnectorContribution>) : undefined;
    const kind = each?.kind;
    const spec = described.find((connector) => connector.kind === kind);
    if (!each || typeof kind !== "string" || !spec) return "it contributes a connector it did not describe";
    if (kinds.has(kind)) return `it contributes its connector ${kind} twice`;
    kinds.add(kind);
    for (const name of ["connections", "disconnect", "read"] as const) if (typeof each[name] !== "function") return `its connector ${kind} needs ${name}()`;
    if (each.forget !== undefined && typeof each.forget !== "function") return `its connector ${kind}'s forget is not a function`;
    const write = each.write && typeof each.write === "object" ? each.write : undefined;
    if (!write || typeof write.execute !== "function") return `its connector ${kind} needs write.execute()`;
    for (const name of ["validate", "prepare", "recheck", "lockKey"] as const) if (write[name] !== undefined && typeof write[name] !== "function") return `its connector ${kind}'s write.${name} is not a function`;
    const flowProblem = flowHandlersProblem(`its connector ${kind}`, each.flows, spec.connect);
    if (flowProblem) return flowProblem;
  }
  for (const spec of described) if (!kinds.has(spec.kind)) return `it describes its connector ${spec.kind} but does not contribute it`;
  return undefined;
}
