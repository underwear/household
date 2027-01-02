import { connectorAccessWords, type ConnectorWritePolicy } from "../core/connector-write-policy";
import { momentWords } from "../core/when";
import type { ConnectorSummary } from "../core/connectors";
import { HouseholdError } from "../core/errors";
import type { Paths } from "../infra/paths";
import { api, textFrom } from "./commands";
import { UsageError } from "./usage";
import { onInterrupt } from "./interrupt";
import { say } from "./print";
import { consoleTerminal } from "./terminal";
import type { ConnectFlowView, FlowView } from "../core/connect-flows";

/*
 * Connectors from the CLI: the admin's routes (`/api/houses/<workspace>/connectors…`). Which kinds there are, and how
 * each is connected, comes from the daemon (`ConnectorSummary`): a form's settings or a device code here, a provider's
 * sign-in page or a QR code in the admin.
 */

export const CONNECTOR_USAGE = `  house connector ls <workspace>  its connectors: each kind, whether it can be connected here, and each account with its
                                 bots and their access (read only, ask me first, full access)
  house connector add <workspace> <kind> [<file>] [--bots a,b] [--access read|ask|full] [--flow <how>] [--reconnect <id>]
                                 connect an account: a kind with a form (email) takes the admin's form as JSON, from the
                                 file or stdin; one with a device code shows the code and waits for it to be entered;
                                 one with a sign-in page prints a link to open in the browser where the admin is signed
                                 in (house dashboard), and waits; one that ends on a page of its own asks for that
                                 page's address. --flow picks how, when a kind has several; --reconnect signs in to an
                                 account again, keeping its bots and access unless --bots or --access say otherwise
                                 and asking for what it shares now unless the settings do. Google's
                                 settings are {"services": [...]} (gmail, drive, calendar): {} shares all three unless you
                                 choose otherwise, and none is refused. Slack signs in through Household's Slack app
                                 (--flow paste: it asks for the address its page ends on), or takes a user token of your
                                 own app as {"token": "xoxp-..."} (--flow form). Some kinds are connected in the admin
                                 only (a QR code)
  house connector access <workspace> <kind> <id> [--bots a,b|none] [--access read|ask|full]
                                 change which bots use an account and what they may do (what you leave out stays);
                                 work under way through it stops. A connector not working can only lose bots or access
  house connector rm <workspace> <kind> <id>  disconnect it: its bots lose access, its sign-in is deleted here`;

export interface ConnectorValues {
  pets?: string;
  access?: string;
  flow?: string;
  reconnect?: string;
}


const enc = encodeURIComponent;
/** What an account whose sign-in allows no changes needs, though its access allows them. */
const SIGN_IN_READ_ONLY = "connect it again allowing changes";
const ACCESS: Record<string, ConnectorWritePolicy> = { read: "disabled", ask: "approval", full: "auto" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The kinds the daemon has, refusing one it has not. */
async function kindOf(paths: Paths, house: string, kind: string): Promise<ConnectorSummary> {
  const kinds = await api<ConnectorSummary[]>(paths, "GET", `/api/houses/${enc(house)}/connectors`);
  const found = kinds.find((each) => each.kind === kind);
  if (!found) throw new UsageError(`a connector kind is one of: ${kinds.map((each) => each.kind).join(", ")}`);
  return found;
}

/**
 * A plugin's kind connected by one of its flows (p4-design.md §3.3), as core frames each: a form's fields (secret ones
 * included) from a file or stdin, never the command line; a sign-in page through a one-time link to open in the
 * browser where the admin is signed in, then waited for; a pasted page's address asked here; a device code shown and
 * waited for. The bots and access are this command's own (--bots, --access); a reconnect keeps the account's where they
 * are left out.
 */
async function connectByFlow(paths: Paths, house: string, found: ConnectorSummary, at: string, file: string | undefined, choice: { pets?: string[]; writePolicy?: ConnectorWritePolicy; flow?: string; reconnect?: string }, wait: (ms: number) => Promise<unknown>, ask: (question: string) => Promise<string>): Promise<boolean> {
  const flows = (found.flows ?? []).filter((flow) => choice.reconnect === undefined || flow.reconnect);
  const flow: ConnectFlowView | undefined = choice.flow ? flows.find((each) => each.kind === choice.flow) : flows.length === 1 ? flows[0] : undefined;
  if (!flow) throw new UsageError(flows.length ? `say how with --flow: ${flows.map((each) => `${each.kind} (${each.label})`).join(", ")}` : `${found.label} can't ${choice.reconnect ? "reconnect an account" : "be connected"} here`);
  // A reconnect keeps the account's bots and access unless they are given, as the admin's dialog starts from them.
  const existing = choice.reconnect === undefined ? undefined : found.accounts.find((each) => each.id === choice.reconnect);
  if (choice.reconnect !== undefined && !existing) throw new HouseholdError(`no ${found.label} account ${choice.reconnect} in workspace '${house}' (house connector ls ${house})`);
  const pets = choice.pets ?? existing?.bots ?? [];
  const writePolicy = choice.writePolicy ?? existing?.access ?? "disabled";
  let fields: Record<string, unknown> = {};
  if (flow.fields.length) {
    try { fields = JSON.parse(await textFrom(file)) as Record<string, unknown>; } catch { throw new UsageError(`the ${found.label} settings are JSON (${flow.fields.map((field) => field.key).join(", ")}), from a file or stdin`); }
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw new UsageError(`the ${found.label} settings are a JSON object`);
  } else if (file !== undefined) throw new UsageError(`${found.label}'s ${flow.label} takes no settings file`);
  const begun = api<FlowView>(paths, "POST", `${at}/flows`, { flow: flow.kind, fields, pets, writePolicy, ...(choice.reconnect ? { reconnects: choice.reconnect } : {}) });
  // Ctrl-C ends the sign-in in the daemon too, as the admin's cancel does: no poll after it, no account from a late code.
  const undo = onInterrupt(async () => {
    const started = await begun.catch(() => undefined);
    if (started) await api(paths, "DELETE", `${at}/flows/${enc(started.id)}`);
  });
  try {
    let answer = await begun;
    if (flow.kind === "oauth") say(`open this link in the browser where Household's admin is signed in (house dashboard signs one in), and sign in to ${found.label} there:\n${answer.link ?? answer.url ?? ""}`);
    if (flow.kind === "device") say(`open ${answer.verificationUri ?? ""} and enter the code ${answer.userCode ?? ""} (until ${momentWords(answer.expiresAt)})`);
    if (flow.kind === "paste") {
      say(`open this page and sign in to ${found.label}; then copy the whole address your browser ends on:\n${answer.url ?? ""}`);
      const pasted = await ask("address: ");
      answer = await api<FlowView>(paths, "POST", `${at}/flows/${enc(answer.id)}/paste`, { url: pasted });
    }
    // What follows the provider's own page: waited for, as the admin's dialog waits.
    while (answer.status === "pending" && Date.now() < Date.parse(answer.expiresAt)) {
      await wait(Math.max(answer.interval ?? 2, 1) * 1000);
      answer = await api<FlowView>(paths, "GET", `${at}/flows/${enc(answer.id)}`);
    }
    if (answer.status === "connected") {
      say(`${found.label} connected to workspace '${house}': ${answer.connection ?? ""}${answer.account ? ` (${answer.account})` : ""}`);
      return true;
    }
    if (answer.status === "pending") {
      await api(paths, "DELETE", `${at}/flows/${enc(answer.id)}`).catch(() => undefined);
      throw new HouseholdError("the sign-in was not finished in time: run it again");
    }
    throw new HouseholdError(answer.error ?? `${found.label} was not connected`);
  } finally {
    undo();
  }
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runConnectors(paths: Paths, command: string | undefined, args: string[], values: ConnectorValues, wait: (ms: number) => Promise<unknown> = sleep, ask: (question: string) => Promise<string> = (question) => consoleTerminal().ask(question)): Promise<boolean> {
  if (command !== "connector") return false;
  const [verb, house, kind, rest] = args;
  if (verb === "ls" && house && args.length === 2) {
    const kinds = await api<ConnectorSummary[]>(paths, "GET", `/api/houses/${enc(house)}/connectors`);
    for (const each of kinds) {
      // One not working says so and why, alone: not how to connect it, nor that it has no accounts (unknown then).
      const how = each.trouble ? `not working: ${each.trouble}` : each.needsPlugin ? `not available: ${each.needsPlugin}` : !each.ready ? "not set up on this computer" : each.connect === "admin" ? "connect in the admin" : `connect: house connector add ${house} ${each.kind}`;
      say(`${each.label} (${each.kind})  ${how}`);
      if (each.accounts.length === 0 && !each.trouble) say("  no accounts");
      for (const account of each.accounts) say(`  ${account.id}  ${account.account}  bots: ${account.bots.join(", ") || "-"}  ${connectorAccessWords(account.access)}${account.signInReadOnly && account.access !== "disabled" ? ` (its sign-in allows no changes: ${SIGN_IN_READ_ONLY})` : ""}${account.needsReconnect ? "  ! connect again" : ""}`);
    }
    return true;
  }
  if (verb === "add" && house && kind && args.length <= 4) {
    const found = await kindOf(paths, house, kind);
    // Refused only while the connector itself is not working: its tools failing alone take nothing from connecting.
    if (found.notWorking) throw new HouseholdError(`${found.label} isn't working right now: ${found.trouble}`);
    if (found.needsPlugin) throw new HouseholdError(`${found.label} can't be connected now: ${found.needsPlugin}`);
    if (!found.ready) throw new HouseholdError(`${found.label} is not set up on this computer: see the admin's Connectors page`);
    const access = values.access === undefined ? undefined : ACCESS[values.access];
    if (values.access !== undefined && !access) throw new UsageError("--access read, ask or full");
    const pets = values.pets?.split(",").map((pet) => pet.trim()).filter(Boolean);
    const at = `/api/houses/${enc(house)}/connectors/${enc(found.kind)}`;
    if (found.connect === "flows") return connectByFlow(paths, house, found, at, rest, { ...(pets ? { pets } : {}), ...(access ? { writePolicy: access } : {}), ...(values.flow ? { flow: values.flow } : {}), ...(values.reconnect ? { reconnect: values.reconnect } : {}) }, wait, ask);
    if (found.connect === "admin") {
      say(`${found.label} is connected in the admin, where you sign in to it: run house dashboard, then open the workspace's Connectors`);
      return true;
    }
    if (found.connect === "form") {
      let form: Record<string, unknown>;
      try { form = JSON.parse(await textFrom(rest)) as Record<string, unknown>; } catch { throw new UsageError(`the ${found.label} settings are JSON (the admin's form), from a file or stdin`); }
      if (!form || typeof form !== "object" || Array.isArray(form)) throw new UsageError(`the ${found.label} settings are a JSON object`);
      const saved = await api<{ id: string }>(paths, "POST", at, { ...form, ...(pets ? { pets } : {}), ...(access ? { writePolicy: access } : {}) });
      say(`${found.label} connected to workspace '${house}': ${saved.id}`);
      return true;
    }
    throw new HouseholdError(`${found.label} can't be connected from here: see the admin's Connectors page`);
  }
  if (verb === "access" && house && kind && rest && args.length === 4) {
    const found = await kindOf(paths, house, kind);
    const account = found.accounts.find((each) => each.id === rest);
    const access = values.access === undefined ? undefined : ACCESS[values.access];
    if (values.access !== undefined && !access) throw new UsageError("--access read, ask or full");
    if (values.pets === undefined && !access) throw new UsageError("say what changes: --bots a,b (or none) and/or --access read|ask|full");
    // Bots left out stay as they are; `none` takes every bot off.
    const pets = values.pets === undefined ? account?.bots : values.pets.trim() === "none" ? [] : values.pets.split(",").map((pet) => pet.trim()).filter(Boolean);
    if (pets === undefined) throw new HouseholdError(`no ${found.label} account ${rest} in workspace '${house}' (house connector ls ${house})`);
    // Over its bots and access as just read (their revision, from a Household that gives one): a change made since is refused.
    await api(paths, "PATCH", `/api/houses/${enc(house)}/connectors/${enc(found.kind)}/${enc(rest)}/access`, { pets, ...(access ? { writePolicy: access } : {}), ...(account?.accessRevision !== undefined ? { accessRevision: account.accessRevision } : {}) });
    const after = (await kindOf(paths, house, kind)).accounts.find((each) => each.id === rest);
    say(after ? `${found.label} account ${rest}: bots: ${after.bots.join(", ") || "-"}  ${connectorAccessWords(after.access)}` : `${found.label} account ${rest}: changed`);
    return true;
  }
  if (verb === "rm" && house && kind && rest && args.length === 4) {
    const found = await kindOf(paths, house, kind);
    await api(paths, "DELETE", `/api/houses/${enc(house)}/connectors/${enc(found.kind)}/${enc(rest)}`);
    say(`${found.label} account ${rest} disconnected from workspace '${house}'`);
    return true;
  }
  return false;
}
