import { connectorAccessWords, type ConnectorWritePolicy } from "../core/connector-write-policy";
import type { ConnectorSummary } from "../core/connectors";
import { HouseholdError } from "../core/errors";
import type { Paths } from "../infra/paths";
import { api, textFrom } from "./commands";
import { UsageError } from "./usage";
import { say } from "./print";

/*
 * Connectors from the CLI: the admin's routes (`/api/houses/<workspace>/connectors…`). Which kinds there are, and how
 * each is connected, comes from the daemon (`ConnectorSummary`): a form's settings or a device code here, a provider's
 * sign-in page or a QR code in the admin.
 */

export const CONNECTOR_USAGE = `  house connector ls <workspace>  its connectors: each kind, whether it can be connected here, and each account with its
                                 bots and their access (read only, ask me first, full access)
  house connector add <workspace> <kind> [<file>] [--bots a,b] [--access read|ask|full]
                                 connect an account: a kind with a form (email) takes the admin's form as JSON, from the
                                 file or stdin; one with a device code shows the code and waits for it to be entered;
                                 one with a sign-in page or a QR code is connected in the admin (house dashboard)
  house connector access <workspace> <kind> <id> [--bots a,b|none] [--access read|ask|full]
                                 change which bots use an account and what they may do (what you leave out stays);
                                 work under way through it stops. A connector not working can only lose bots or access
  house connector rm <workspace> <kind> <id>  disconnect it: its bots lose access, its sign-in is deleted here`;

export interface ConnectorValues {
  pets?: string;
  access?: string;
}

const enc = encodeURIComponent;
const ACCESS: Record<string, ConnectorWritePolicy> = { read: "disabled", ask: "approval", full: "auto" };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The kinds the daemon has, refusing one it has not. */
async function kindOf(paths: Paths, house: string, kind: string): Promise<ConnectorSummary> {
  const kinds = await api<ConnectorSummary[]>(paths, "GET", `/api/houses/${enc(house)}/connectors`);
  const found = kinds.find((each) => each.kind === kind);
  if (!found) throw new UsageError(`a connector kind is one of: ${kinds.map((each) => each.kind).join(", ")}`);
  return found;
}

/** Runs one of these commands; false when `command` is none of them. */
export async function runConnectors(paths: Paths, command: string | undefined, args: string[], values: ConnectorValues, wait: (ms: number) => Promise<unknown> = sleep): Promise<boolean> {
  if (command !== "connector") return false;
  const [verb, house, kind, rest] = args;
  if (verb === "ls" && house && args.length === 2) {
    const kinds = await api<ConnectorSummary[]>(paths, "GET", `/api/houses/${enc(house)}/connectors`);
    for (const each of kinds) {
      // One not working says so and why, alone: not how to connect it, nor that it has no accounts (unknown then).
      const how = each.trouble ? `not working: ${each.trouble}` : !each.ready ? "not set up on this computer" : each.connect === "admin" ? "connect in the admin" : `connect: house connector add ${house} ${each.kind}`;
      say(`${each.label} (${each.kind})  ${how}`);
      if (each.accounts.length === 0 && !each.trouble) say("  no accounts");
      for (const account of each.accounts) say(`  ${account.id}  ${account.account}  bots: ${account.bots.join(", ") || "-"}  ${connectorAccessWords(account.access)}${account.needsReconnect ? "  ! connect again" : ""}`);
    }
    return true;
  }
  if (verb === "add" && house && kind && args.length <= 4) {
    const found = await kindOf(paths, house, kind);
    // Refused only while the connector itself is not working: its tools failing alone take nothing from connecting.
    if (found.notWorking) throw new HouseholdError(`${found.label} isn't working right now: ${found.trouble}`);
    if (!found.ready) throw new HouseholdError(`${found.label} is not set up on this computer: see the admin's Connectors page`);
    const access = values.access === undefined ? undefined : ACCESS[values.access];
    if (values.access !== undefined && !access) throw new UsageError("--access read, ask or full");
    const pets = values.pets?.split(",").map((pet) => pet.trim()).filter(Boolean);
    const at = `/api/houses/${enc(house)}/connectors/${enc(found.kind)}`;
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
    if (rest !== undefined) throw new UsageError(`${found.label} takes no settings file: it signs in with a code`);
    // A device code: shown here, entered on the provider's site; this waits for it, as the admin's dialog does.
    const policy = access ?? "disabled";
    const started = await api<{ id: string; userCode: string; verificationUri: string; expiresAt: string; interval: number }>(paths, "POST", `${at}/authorize`, { pets: pets ?? [], write: policy !== "disabled", writePolicy: policy });
    say(`open ${started.verificationUri} and enter the code ${started.userCode} (until ${new Date(started.expiresAt).toLocaleTimeString()})`);
    let interval = started.interval;
    while (Date.now() < Date.parse(started.expiresAt)) {
      await wait(interval * 1000);
      const poll = await api<{ status: "pending"; interval: number } | { status: "connected" }>(paths, "POST", `${at}/poll`, { id: started.id });
      if (poll.status === "connected") {
        say(`${found.label} connected to workspace '${house}'`);
        return true;
      }
      interval = poll.interval;
    }
    await api(paths, "POST", `${at}/cancel`, { id: started.id }).catch(() => undefined);
    throw new HouseholdError("the code was not entered in time: run it again for a new one");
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
    await api(paths, "PATCH", `/api/houses/${enc(house)}/connectors/${enc(found.kind)}/${enc(rest)}/access`, { pets, ...(access ? { writePolicy: access } : {}) });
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
