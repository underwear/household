import { CLOCK, type Clock } from "../core/clock";
import { secretCommandShape } from "../core/secret-command";
import type { House } from "../core/household";
import { isWholeInternet } from "../core/network-policy";
import { NAME_PATTERN } from "../core/names";
import { DEFAULT_SECRET_HEADER, envProblem, formatHosts, secretHost, secretPlaceholder, type Secret } from "../core/secrets";
import { carriesAnyHouseholdTag } from "../core/tags";
import type { PetIdentity } from "../infra/agent-api";
import type { McpTool } from "../infra/mcp-server";
import type { OwnerCard } from "./chat";
import { cardText, html } from "../core/card";
import { CREDENTIAL_MAX } from "../infra/config-schema";
import { HouseholdError } from "../core/errors";

export type SecretDecision = "waiting" | "save" | "cancel" | "raw-warning" | "raw-confirm" | "raw-send";
export interface SecretInput {
  house: string;
  pet?: string;
  text: string;
  owner: boolean;
  edited: boolean;
  relayed: boolean;
  /** Its text began with the channel's own spelling of a command, turned into `/…` (`InboundMessage.commandSpelling`): never a path. */
  commandSpelling?: true;
  sendRaw?(text: string): Promise<void>;
  remove(): Promise<void>;
  /** Explicit channel limitation: accept managed secrets on the host without promising deletion. */
  retainsIncomingSecrets?: boolean;
  notice(text: string): Promise<void>;
  choose(card: OwnerCard<SecretDecision>, signal: AbortSignal): Promise<SecretDecision | undefined>;
  /**
   * Any card where the message was written, given only when only its owner reads there (a private chat, the web chat):
   * a secret's confirmation may go there.
   */
  privately?<S>(card: OwnerCard<S>, signal: AbortSignal): Promise<S | undefined>;
}
export interface SecretRequestOptions {
  house(name: string): House | undefined;
  secrets(house: string): readonly Secret[];
  save(house: string, name: string, value: string, hosts: string[], env: string, header?: string): Promise<void>;
  update?(house: string, name: string, fields: { header?: string; hosts?: string[]; env?: string }, expected: Secret): Promise<void>;
  remove?(house: string, name: string, expected: Secret): Promise<void>;
  notice(house: string, pet: string, text: string): Promise<void>;
  choose?(house: string, pet: string, card: OwnerCard<SecretDecision>, signal: AbortSignal): Promise<SecretDecision | undefined>;
  notify(house: string, pet: string, text: string): void;
  log(text: string): void;
  /**
   * The environment variable name prefixes the harnesses keep for themselves (`envProblem`): every installed harness's,
   * on or off, read at each request (a getter), or a fixed list.
   */
  reservedEnv: readonly string[] | (() => readonly string[]);
  /**
   * Why a secret may not take variable `env` because of a harness, in plain words (one it sets itself, or one under a
   * prefix it keeps), or undefined: asked before any card, so the bot is told and the owner is never asked for a secret
   * the config would refuse at write.
   */
  variableProblem?(env: string): string | undefined;
  clock?: Clock;
  waitMs?: number;
}
interface Request { house: string; pet: string; name: string; reason: string; id: string; env: string; header: string; hosts: string[]; expiresAt: number; controller: AbortController; cancelTimer(): void }
interface Confirmation { house: string; pet?: string; name: string; env: string; header: string; value: string; controller: AbortController; cancelTimer(): void }
/** What the owner is told of such a message. */
const UNREADABLE = "That looked like /secret but I couldn't read it: nothing was sent.";
const TOKEN = /(?:^|[^\p{L}\p{N}_])(?:ghp_[A-Za-z0-9_]{4,}|github_pat_[A-Za-z0-9_]{4,}|sk-[A-Za-z0-9_-]{4,}|(?:xox[bp]|xapp)-[A-Za-z0-9-]{4,}|AKIA[A-Z0-9]{4,}|-----BEGIN)/u;
const WAIT_MS = 10 * 60_000;
const HOUR = 60 * 60_000;
const MAX_REQUESTS = 10;
/** What is wrong with a `/secret`'s name (never repeated: given in the wrong place, it could be the value). */
const BAD_NAME = "That name can't be a secret's: a name starts with a letter and has only lowercase letters, digits and dashes, up to 31 characters (like `github-token`).";
const USAGE = "Usage: `/secret <name> <value> <domain>[,<domain>…]`: the value in one word or in quotes, the exact domains it is for.";
/** Each opening quote and the marks that close it: straight quotes, and the curly or angle ones phones and keyboards put in their place. */
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "“": "”“", "„": "“”", "‘": "’", "«": "»" };

/**
 * A `/secret` command's words. A word that opens with a quote runs to the matching quote that is followed by a space
 * or the end, so a value may hold spaces (and quotes of its own); the quotes are not part of it. Undefined when a quote is left open.
 */
export function commandFields(text: string): string[] | undefined {
  const fields: string[] = [];
  let i = 0;
  while (true) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (i >= text.length) return fields;
    const closers = QUOTES[text[i]!];
    if (closers) {
      let end = i + 1;
      while (end < text.length && !(closers.includes(text[end]!) && (end + 1 === text.length || /\s/.test(text[end + 1]!)))) end++;
      if (end >= text.length) return undefined;
      fields.push(text.slice(i + 1, end)); i = end + 1;
    } else {
      let end = i;
      while (end < text.length && !/\s/.test(text[end]!)) end++;
      fields.push(text.slice(i, end)); i = end;
    }
  }
}

/** A whole value in quotes, without them; anything else as is. */
export function unquoted(value: string): string {
  const fields = QUOTES[value.trimStart()[0] ?? ""] ? commandFields(value) : undefined;
  return fields?.length === 1 ? fields[0]! : value;
}
/** Hosts in a card: each as code, on one line. */
const hostList = (hosts: string[]) => hosts.map(host => `<code>${html(host)}</code>`).join(", ");
const keyOf = (house: string, pet: string) => `${house}/${pet}`;
const validName = (name: unknown): name is string => typeof name === "string" && NAME_PATTERN.test(name);
const safeText = (text: string) => text.replace(/[\p{Cc}\p{Cf}<>]/gu, " ");

/** Requests and unconfirmed values live only in memory. No raw command or failure is logged. */
export class SecretRequests {
  private readonly clock: Clock;
  private readonly pending = new Map<string, Request>();
  private readonly confirmations = new Map<string, Confirmation>();
  private readonly changes = new Map<string, { pet: string; controller: AbortController }>();
  private readonly rate = new Map<string, number[]>();
  private readonly rawConfirmations = new Map<string, { pet: string; value: string; controller: AbortController }>();
  private readonly tasks = new Set<Promise<void>>();
  private stopped = false;

  constructor(private readonly options: SecretRequestOptions) { this.clock = options.clock ?? CLOCK; }

  /** The reserved prefixes as they are now. */
  private reserved(): readonly string[] { const given = this.options.reservedEnv; return typeof given === "function" ? given() : given; }

  /** Refuses, in plain words, a variable a harness sets or keeps (before any card: the config would refuse it at write). */
  private harnessVariable(env: unknown): void {
    const problem = typeof env === "string" ? this.options.variableProblem?.(env) : undefined;
    if (problem) throw new HouseholdError(`env ${problem}: choose another variable`);
  }

  async request(house: string, pet: string, args: { name: unknown; env?: unknown; domains?: unknown; reason: unknown; header?: unknown; action?: unknown }) {
    if (!validName(args.name)) throw new HouseholdError("name must start with a–z and contain only a–z, 0–9 or hyphens, up to 31 characters");
    if (typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 600 || /[\p{Cc}\p{Cf}]/u.test(args.reason) || carriesAnyHouseholdTag(args.reason))
      throw new HouseholdError("reason must be 1–600 characters without control characters or Household tags");
    const action = args.action ?? "create";
    if (!["create", "update", "delete"].includes(action as string)) throw new HouseholdError("action must be create, update or delete");
    if (args.header !== undefined && (typeof args.header !== "string" || !/^[a-z0-9-]{1,64}$/i.test(args.header))) throw new HouseholdError("header must be a header name: 1–64 letters, digits or hyphens");
    if (action !== "create") return this.change(house, pet, args, action as "update" | "delete");
    const header = typeof args.header === "string" ? args.header.toLowerCase() : DEFAULT_SECRET_HEADER;
    this.harnessVariable(args.env);
    if (typeof args.env !== "string" || envProblem(args.env, this.reserved())) throw new HouseholdError("env must be a non-reserved uppercase environment variable name (A–Z, 0–9, _; up to 64 characters)");
    if (!Array.isArray(args.domains) || args.domains.length < 1 || args.domains.length > 16 || args.domains.some(domain => typeof domain !== "string" || domain.length > 253 || "problem" in secretHost(domain))) throw new HouseholdError("domains must contain 1–16 exact hostnames, optionally with ports");
    const hosts = [...new Set(args.domains.map(domain => formatHosts([secretHost(domain) as { host: string; port: number }])[0]!))];
    const env = args.env;
    const { name } = args;
    const configured = this.options.house(house);
    if (this.stopped || !configured?.pets.some(p => p.name === pet) || configured.network.allow.some(isWholeInternet)) return { status: "refused", message: "Secret requests require an existing member of a restricted-network workspace." };
    const existing = this.options.secrets(house).find(s => s.name === name);
    if (existing) return { status: "refused", message: "That secret name already exists; choose a unique name. Nothing will be overwritten." };
    if (this.options.secrets(house).some(s => s.env === env)) return { status: "refused", message: "That env is already used in this workspace; choose a unique environment variable." };
    const key = keyOf(house, pet);
    if (this.changes.has(house) || this.confirmations.has(house) || [...this.pending.values()].some(r => r.house === house)) return { status: "busy", message: "This workspace already has an active secret request or confirmation. Wait for its outcome." };
    const recent = (this.rate.get(house) ?? []).filter(t => t > this.clock.now() - HOUR);
    if (recent.length >= MAX_REQUESTS) return { status: "busy", message: "This workspace has reached its hourly secret request limit." };
    recent.push(this.clock.now()); this.rate.set(house, recent);
    const request: Request = { house, pet, name, reason: args.reason.trim(), id: `r${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`, env, header, hosts, expiresAt: this.clock.now() + (this.options.waitMs ?? WAIT_MS), controller: new AbortController(), cancelTimer: () => {} };
    this.pending.set(key, request);
    request.cancelTimer = this.clock.after(this.options.waitMs ?? WAIT_MS, () => this.finishRequest(request, "expired"));
    const member = configured.pets.find(p => p.name === pet)!;
    try {
      // Who asks and why (its own words, quoted), what it would be, then the one thing to do.
      const text = cardText({
        title: `${html(safeText(member.title ?? member.name))} asks for a secret`,
        quote: { label: "Why", text: request.reason }, cut: false,
        facts: [`Secret: <code>${name}</code>`, `For: ${hostList(hosts)}`, `In: <code>$${env}</code>`, `Header: <code>${header}</code>`, "Expires in: 10 minutes"],
        note: "Reply <code>/secret &lt;value&gt;</code>. The bot never sees the value. Household removes your message where supported; otherwise delete it yourself.",
      });
      if (this.options.choose) {
        const task = this.options.choose(house, pet, {
          text, format: "html", start: "waiting",
          view: state => state === "waiting" ? { choices: [["Cancel request"]] } : { outcome: "Cancelled", text: "<b>Secret request cancelled.</b>" },
          press: (state, index) => state === "waiting" && index === 0 ? "cancel" : state,
        }, request.controller.signal).then(() => {
          if (this.pending.get(key) === request) this.finishRequest(request, "cancelled");
        }).catch(() => { if (this.pending.get(key) === request) this.finishRequest(request, "unavailable"); });
        this.tasks.add(task);
        void task.finally(() => this.tasks.delete(task));
      } else await this.options.notice(house, pet, text);
      if (this.pending.get(key) !== request) return { status: "cancelled" };
      this.options.log(`secret requested: ${house}/${pet} ${name}`);
      return { status: "pending", name, env, header, request_id: request.id, domains: hosts, message: "Your owner was asked. Continue other work or wait for Household's internal notification; never ask them to send the value directly to you." };
    } catch {
      this.dropRequest(request);
      return { status: "unavailable", message: "The secret request could not be shown in chat. Ask your owner to use Household's admin secrets page." };
    }
  }

  private async change(house: string, pet: string, args: { name: unknown; reason: unknown; header?: unknown; env?: unknown; domains?: unknown }, action: "update" | "delete") {
    const configured = this.options.house(house);
    if (this.stopped || !configured?.pets.some(p => p.name === pet) || configured.network.allow.some(isWholeInternet)) return { status: "refused" };
    const existing = this.options.secrets(house).find(s => s.name === args.name && s.onlyForCapabilities === undefined);
    if (!existing) return { status: "refused", message: "No shared workspace secret by that name." };
    if (!this.options.choose || (action === "update" ? !this.options.update : !this.options.remove)) return { status: "unavailable" };
    if (this.changes.has(house) || this.confirmations.has(house) || [...this.pending.values()].some(r => r.house === house)) return { status: "busy" };
    const fields: { header?: string; env?: string; hosts?: string[] } = {};
    if (action === "delete" && [args.header, args.env, args.domains].some(v => v !== undefined)) throw new HouseholdError("delete only accepts name and reason");
    if (args.header !== undefined) fields.header = (args.header as string).toLowerCase();
    if (args.env !== undefined) {
      this.harnessVariable(args.env);
      if (typeof args.env !== "string" || envProblem(args.env, this.reserved())) throw new HouseholdError("env must be a non-reserved uppercase environment variable name");
      fields.env = args.env;
      if (this.options.secrets(house).some(s => s.name !== existing.name && s.env === fields.env)) return { status: "refused", message: "That env is already used." };
    }
    if (args.domains !== undefined) {
      if (!Array.isArray(args.domains) || args.domains.length < 1 || args.domains.length > 16 || args.domains.some(d => typeof d !== "string" || d.length > 253 || "problem" in secretHost(d))) throw new HouseholdError("domains must contain 1–16 exact hostnames, optionally with ports");
      fields.hosts = [...new Set(args.domains.map(d => formatHosts([secretHost(d) as { host: string; port: number }])[0]!))];
    }
    if (action === "update" && !Object.keys(fields).length) throw new HouseholdError("update requires header, env or domains");
    const recent = (this.rate.get(house) ?? []).filter(t => t > this.clock.now() - HOUR);
    if (recent.length >= MAX_REQUESTS) return { status: "busy" };
    recent.push(this.clock.now()); this.rate.set(house, recent);
    const snapshot = structuredClone(existing);
    const pending = { pet, controller: new AbortController() };
    this.changes.set(house, pending);
    const cancelTimer = this.clock.after(this.options.waitMs ?? WAIT_MS, () => pending.controller.abort());
    const before = [`Header: <code>${existing.header}</code>`, `For: ${hostList(formatHosts(existing.hosts))}`, `In: <code>$${existing.env}</code>`];
    const after = [`Header: <code>${fields.header ?? existing.header}</code>`, `For: ${hostList(fields.hosts ?? formatHosts(existing.hosts))}`, `In: <code>$${fields.env ?? existing.env}</code>`];
    const card: OwnerCard<SecretDecision> = {
      text: cardText({ title: `${html(safeText(configured.pets.find(p => p.name === pet)!.title ?? pet))} asks to ${action} secret ${existing.name}`, quote: { label: "Why", text: args.reason as string }, cut: false,
        facts: action === "delete" ? before : ["Before:", ...before, "After:", ...after], // a line each: a fact is one line
        note: action === "delete" ? "Removes this shared secret for all workspace members. Expires in 10 minutes." : "Keeps the existing value. Changes apply to all workspace members; the environment variable refreshes on VM start. Expires in 10 minutes." }),
      format: "html", start: "waiting",
      view: state => state === "waiting" ? { choices: [[action === "delete" ? "Yes, delete" : "Yes, update"], ["Cancel"]] } : { outcome: state === "save" ? "Approved" : "Cancelled" },
      press: (state, index) => state === "waiting" ? index === 0 ? "save" : index === 1 ? "cancel" : state : state,
    };
    const task = (async () => {
      try {
        const aborted = new Promise<undefined>(resolve => pending.controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
        const decision = await Promise.race([this.options.choose!(house, pet, card, pending.controller.signal), aborted]);
        if (decision !== "save" || pending.controller.signal.aborted || this.stopped) { this.notify(house, pet, `Secret ${existing.name} ${action} request cancelled or expired. Nothing changed.`); return; }
        const currentHouse = this.options.house(house);
        const current = this.options.secrets(house).find(s => s.name === snapshot.name);
        if (!currentHouse?.pets.some(p => p.name === pet) || currentHouse.network.allow.some(isWholeInternet) || JSON.stringify(current) !== JSON.stringify(snapshot) || (fields.env && this.options.secrets(house).some(s => s.name !== snapshot.name && s.env === fields.env))) throw new Error("Secret changed while awaiting approval");
        if (action === "delete") await this.options.remove!(house, snapshot.name, snapshot);
        else await this.options.update!(house, snapshot.name, fields, snapshot);
        this.notify(house, pet, action === "delete" ? `Secret ${snapshot.name} deleted. Its placeholder no longer works.` : `Secret ${snapshot.name} updated. Use ${secretPlaceholder(snapshot.name)} in the ${fields.header ?? snapshot.header} header. Domains: ${(fields.hosts ?? formatHosts(snapshot.hosts)).join(", ")}. Env: ${fields.env ?? snapshot.env} (next VM start). Network access is separate.`);
        await this.options.notice(house, pet, `Secret ${snapshot.name} ${action === "delete" ? "deleted" : "updated"}.`);
        this.options.log(`secret ${action}: ${house}/${pet} ${snapshot.name}`);
      } catch {
        this.notify(house, pet, `Could not confirm secret ${snapshot.name} ${action}. Ask your owner to check the admin secrets page.`);
        await this.options.notice(house, pet, "Could not confirm the secret change. Check the admin secrets page before retrying.").catch(() => {});
      } finally {
        cancelTimer(); pending.controller.abort();
        if (this.changes.get(house) === pending) this.changes.delete(house);
      }
    })();
    this.tasks.add(task); void task.finally(() => this.tasks.delete(task));
    return { status: "pending", action, name: existing.name, message: "Owner approval requested. Wait for the internal notification." };
  }

  /** Called before chat history/security rejection. True means the message must never reach a journal or pet. */
  async handle(input: SecretInput): Promise<boolean> {
    // Something the owner wrote themselves that looks like the command but is none (a typo, no space after it): never
    // a message to the bot nor a line of the history, in any channel; it is taken out as a secret would be, and they
    // are told why. Anyone else's text (a guest's, an owner's forward) is routed as any of theirs is.
    if (input.owner && !input.relayed && secretCommandShape(input.text, input.commandSpelling) === "malformed") {
      input.text = "";
      if (input.retainsIncomingSecrets) await input.notice(`${UNREADABLE} This chat cannot remove your message: delete it yourself. ${USAGE}`).catch(() => {});
      else try { await input.remove(); await input.notice(`${UNREADABLE} ${USAGE}`).catch(() => {}); } catch {
        await input.notice(`${UNREADABLE} Could not delete it: delete it yourself. ${USAGE}`).catch(() => {});
      }
      return true;
    }
    const command = secretCommandShape(input.text) === "command";
    if (!command && !(input.owner && TOKEN.test(input.text))) return false;
    let raw = input.text;
    input.text = "";
    if (input.retainsIncomingSecrets) {
      await input.notice("This chat cannot remove your message. Delete it yourself; the value is withheld from the agent and its history.").catch(() => {});
      // Raw-token forwarding is deliberately unavailable on a retaining channel.
      if (!command) return true;
    } else try { await input.remove(); } catch {
      await input.notice("Could not delete that message: delete it yourself. It was not sent to the agent or saved.").catch(() => {});
      return true;
    }
    if (!command) {
      if (!input.pet || !input.sendRaw || input.edited || input.relayed || this.stopped) {
        await input.notice(`Looks like a secret: deleted, not sent to the agent. ${USAGE}`).catch(() => {});
        return true;
      }
      if (this.rawConfirmations.has(input.house)) {
        await input.notice("Deleted: answer the open question about the last one first.").catch(() => {});
        return true;
      }
      const pending = { pet: input.pet, value: raw, controller: new AbortController() };
      raw = "";
      this.rawConfirmations.set(input.house, pending);
      const task = this.confirmRaw(input, pending);
      this.tasks.add(task);
      void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task));
      return true;
    }
    if (!input.owner || input.edited || input.relayed) {
      await input.notice("Only the workspace's owner adds a secret, with a new `/secret` message. Nothing saved.").catch(() => {});
      return true;
    }
    const fields = commandFields(raw) ?? [];
    const active = [...this.pending.values()].find(r => r.house === input.house);
    const short = fields.length === 2;
    const request = short ? active : undefined;
    const supplied = short ? fields[1] : fields[2];
    if (fields[0]?.toLowerCase() !== "/secret" || ![2, 4].includes(fields.length) || !supplied || supplied.length > CREDENTIAL_MAX || /[\p{Cc}\p{Cf}]/u.test(supplied)) {
      await input.notice(USAGE).catch(() => {}); return true;
    }
    if (short && (!request || request.expiresAt <= this.clock.now())) {
      await input.notice(`No secret request is open. Nothing saved. ${USAGE}`).catch(() => {}); return true;
    }
    if (!short && active) {
      await input.notice("A secret request is open: answer it with `/secret <value>`, or cancel it first.").catch(() => {}); return true;
    }
    const name = request?.name ?? fields[1]!;
    if (!validName(name)) { await input.notice(`${BAD_NAME} Nothing saved. ${USAGE}`).catch(() => {}); return true; }
    const env = request?.env ?? `SECRET_${name.toUpperCase().replaceAll("-", "_")}`;
    let value = supplied!;
    const parsed = (request?.hosts ?? fields[3]!.split(",")).map(secretHost);
    if (parsed.length > 16 || parsed.some(h => "problem" in h)) {
      await input.notice("Domains: 1–16 exact names, a port allowed; no URLs, IP addresses or wildcards. Nothing saved.").catch(() => {}); return true;
    }
    const hosts = [...new Set(parsed.map(h => formatHosts([h as { host: string; port: number }])[0]!))];
    const house = this.options.house(input.house);
    if (this.stopped || !house || house.network.allow.some(isWholeInternet)) {
      await input.notice("Secrets work only in a workspace with a network allowlist. Nothing saved.").catch(() => {}); return true;
    }
    if (this.options.secrets(input.house).some(s => s.name === name)) {
      await input.notice("A secret by that name exists: change it on the admin's Secrets page. `/secret` never overwrites.").catch(() => {}); return true;
    }
    if (this.changes.has(input.house) || this.confirmations.has(input.house)) {
      await input.notice("Another secret is waiting for your answer: finish it first.").catch(() => {}); return true;
    }
    if (this.options.secrets(input.house).some(s => s.env === env)) {
      await input.notice("That variable is taken in this workspace. Nothing saved.").catch(() => {}); return true;
    }
    const pet = request?.pet ?? input.pet;
    if (pet && !house.pets.some(p => p.name === pet)) {
      await input.notice("The requesting bot is no longer in this workspace.").catch(() => {}); return true;
    }
    if (request) this.dropRequest(request);
    const pending: Confirmation = { house: input.house, pet, name, env, header: request?.header ?? DEFAULT_SECRET_HEADER, value, controller: new AbortController(), cancelTimer: () => {} };
    raw = ""; fields.fill(""); value = "";
    this.confirmations.set(input.house, pending);
    let expired = false;
    pending.cancelTimer = this.clock.after(request ? Math.max(0, request.expiresAt - this.clock.now()) : (this.options.waitMs ?? WAIT_MS), () => { expired = true; pending.value = ""; pending.controller.abort(); });
    // Pass only safe context to the background task; the raw command and its split fields go out of scope now.
    const task = this.confirm(pending, hosts, input.choose, input.notice, () => expired);
    this.tasks.add(task);
    void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task));
    return true;
  }

  private async confirmRaw(input: SecretInput, pending: { pet: string; value: string; controller: AbortController }): Promise<void> {
    const cancelTimer = this.clock.after(this.options.waitMs ?? WAIT_MS, () => {
      pending.value = "";
      pending.controller.abort();
    });
    const card: OwnerCard<SecretDecision> = {
      text: cardText({ title: "🔒 Looks like a secret", note: "Deleted before the agent saw it. To keep it out of the VM, add it with <code>/secret &lt;name&gt; &lt;value&gt; &lt;domain&gt;</code>. Or send it as is (within 10 minutes)." }),
      format: "html", start: "raw-warning",
      view: state => state === "raw-warning" ? { choices: [["Send anyway"], ["Cancel"]] }
        : state === "raw-confirm" ? {
          text: cardText({ title: "Send it as is?", note: "The agent and its model provider see the value, and it stays in the chat history." }),
          choices: [["Yes, send raw secret"], ["No"]],
        } : { outcome: state === "raw-send" ? "Sending approved" : "Not sent", text: state === "raw-send" ? "<b>Sent as is</b> to the agent." : "<b>Not sent</b> to the agent." },
      press: (state, index) => state === "raw-warning" ? index === 0 ? "raw-confirm" : "cancel"
        : state === "raw-confirm" ? index === 0 ? "raw-send" : "cancel" : state,
    };
    try {
      const decision = await input.choose(card, pending.controller.signal);
      if (decision !== "raw-send" || pending.controller.signal.aborted || this.stopped) return;
      if (!this.options.house(input.house)?.pets.some(pet => pet.name === pending.pet)) return;
      const value = pending.value;
      pending.value = "";
      await input.sendRaw!(value);
    } catch {
      await input.notice("Could not forward the message. Check the conversation before retrying.").catch(() => {});
    } finally {
      pending.value = "";
      cancelTimer();
      if (this.rawConfirmations.get(input.house) === pending) this.rawConfirmations.delete(input.house);
    }
  }

  private async confirm(pending: Confirmation, hosts: string[], choose: SecretInput["choose"], notice: SecretInput["notice"], expired: () => boolean): Promise<void> {
    const { house, pet, name, env, header } = pending;
    // Very short values must never be shown in full, even though the normal preview uses three characters.
    const preview = safeText(pending.value.slice(0, Math.min(3, Math.max(0, pending.value.length - 1))));
    // What would be saved, as the request card put it (its reason is on that card), and what the VM gets instead.
    const text = cardText({
      title: "🔑 Save this secret?",
      facts: [`Secret: <code>${name}</code>`, `For: ${hostList(hosts)}`, `In: <code>$${env}</code>`, `Header: <code>${header}</code>`, `Value: <code>${html(preview)}…</code> (${pending.value.length} characters)`],
      note: `The VM only gets <code>${secretPlaceholder(name)}</code>; Household puts the value in on the way out. Reaching these hosts is a separate network request.`,
    });
    const card: OwnerCard<SecretDecision> = {
      text, format: "html", start: "waiting",
      view: state => state === "waiting" ? { choices: [["Yes, save"], ["Cancel"]] } : { outcome: state === "save" ? "Save approved" : "Cancelled" },
      press: (state, index) => state === "waiting" ? index === 0 ? "save" : index === 1 ? "cancel" : state : state,
    };
    try {
      const aborted = new Promise<undefined>(resolve => pending.controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      const decision = await Promise.race([choose(card, pending.controller.signal), aborted]);
      if (decision !== "save" || pending.controller.signal.aborted || this.stopped) {
        await notice(expired() ? "Secret confirmation expired; nothing was saved." : "Secret confirmation cancelled; nothing was saved.");
        if (pet) this.notify(house, pet, `Secret ${name} request ${expired() ? "expired" : "was cancelled"}. No value is available.`);
        this.options.log(`secret ${expired() ? "expired" : "cancelled"}: ${house}${pet ? `/${pet}` : ""} ${name}`);
        return;
      }
      const configured = this.options.house(house);
      if (!configured || configured.network.allow.some(isWholeInternet) || (pet && !configured.pets.some(p => p.name === pet)) || this.options.secrets(house).some(s => s.name === name || (s.env === env))) throw new Error("not applicable");
      pending.cancelTimer();
      const value = pending.value;
      pending.value = "";
      await this.options.save(house, name, value, hosts, env, header);
      await notice(`✅ Secret ${name} saved for ${hosts.join(", ")}.`);
      if (pet) this.notify(house, pet, `Secret ${name} is available. Use ${secretPlaceholder(name)} in the ${header} header. Domains: ${hosts.join(", ")}. Network access is separate: if a host is blocked, request network_request. It works now; Household does not restart you for it. $${env} is empty in this session and is set when your VM next starts for its own reasons: until then write the placeholder literally, or set it in the command that uses it (${env}=${secretPlaceholder(name)} <command>).`);
      this.options.log(`secret saved: ${house}${pet ? `/${pet}` : ""} ${name} hosts=${hosts.join(",")}`);
    } catch (error) {
      // Refused at write (the config's own check, say): told as refused, with why (its words name no value).
      if (error instanceof HouseholdError) {
        const why = error.message.replace(/\s+/g, " ").trim().slice(0, 300);
        await notice(`Secret ${name} was refused and not saved: ${why}`).catch(() => {});
        if (pet) this.notify(house, pet, `Secret ${name} was refused and not saved: ${why}. No value is available.`);
        this.options.log(`secret refused at write: ${house}${pet ? `/${pet}` : ""} ${name}`);
        return;
      }
      await notice("Could not confirm secret activation. Check the admin secrets page before retrying.").catch(() => {});
      if (pet) this.notify(house, pet, `Could not confirm activation of secret ${name}. Ask your owner to check the admin secrets page.`);
      this.options.log(`secret activation unconfirmed: ${house}${pet ? `/${pet}` : ""} ${name}`);
    } finally {
      pending.value = "";
      pending.cancelTimer();
      if (this.confirmations.get(house) === pending) this.confirmations.delete(house);
    }
  }

  private notify(house: string, pet: string, text: string): void {
    try { this.options.notify(house, pet, text); } catch { /* A requester may have left while approval was pending. */ }
  }

  private dropRequest(request: Request): void {
    request.cancelTimer();
    request.controller.abort();
    if (this.pending.get(keyOf(request.house, request.pet)) === request) this.pending.delete(keyOf(request.house, request.pet));
  }
  private finishRequest(request: Request, status: string): void {
    this.dropRequest(request);
    this.notify(request.house, request.pet, `Secret ${request.name} request ${status}. No value was supplied.`);
    this.options.log(`secret request ${status}: ${request.house}/${request.pet} ${request.name}`);
  }
  /** `frozen`: the workspaces whose config drives no cleanup now (paused): nothing of theirs is dropped. */
  setPets(pets: { house: string; pet: string }[], frozen: ReadonlySet<string> = new Set()): void {
    this.drop((house, pet) => !frozen.has(house) && !pets.some(p => p.house === house && p.pet === pet));
  }
  /** A deleted bot's requests go, whatever the config says now (a bot made again under its name asked none of them). */
  forget(house: string, pet: string): void { this.drop((h, p) => h === house && p === pet); }
  private drop(gone: (house: string, pet: string) => boolean): void {
    for (const [house, change] of this.changes) if (gone(house, change.pet)) change.controller.abort();
    for (const [house, pending] of this.rawConfirmations) if (gone(house, pending.pet)) { pending.value = ""; pending.controller.abort(); }
    for (const request of this.pending.values()) if (gone(request.house, request.pet)) this.dropRequest(request);
    for (const pending of this.confirmations.values()) if (pending.pet && gone(pending.house, pending.pet)) { pending.value = ""; pending.controller.abort(); }
  }
  async stop(): Promise<void> {
    this.stopped = true;
    for (const change of this.changes.values()) change.controller.abort();
    for (const pending of this.rawConfirmations.values()) { pending.value = ""; pending.controller.abort(); }
    for (const request of this.pending.values()) this.dropRequest(request);
    for (const pending of this.confirmations.values()) { pending.value = ""; pending.controller.abort(); }
    await Promise.allSettled(this.tasks);
  }
}

export function secretRequestTool(requests: SecretRequests): McpTool<PetIdentity> {
  return {
    name: "secret_request",
    description: "Ask your human to create, update or delete a workspace secret, always with owner approval. action defaults to create (requires env and domains); header defaults to authorization. update changes header, domains and/or env without exposing or replacing the value. delete removes an existing secret. No values in arguments. One active request per workspace; returns promptly and sends an internal notification on completion. Network access requires network_request separately.",
    inputSchema: { type: "object", additionalProperties: false, required: ["name", "reason"], properties: {
      action: { type: "string", enum: ["create", "update", "delete"] },
      name: { type: "string" }, env: { type: "string" }, header: { type: "string", pattern: "^[A-Za-z0-9-]{1,64}$" }, domains: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16 }, reason: { type: "string", minLength: 1, maxLength: 600 },
    } },
    async call({ house, pet }, args) { return JSON.stringify(await requests.request(house, pet, { action: args.action, name: args.name, env: args.env, header: args.header, domains: args.domains, reason: args.reason })); },
  };
}
