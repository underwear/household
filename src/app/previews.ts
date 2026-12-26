import { CLOCK, type Clock } from "../core/clock";
import { previewSettings, previewSwitch } from "../core/house-features";
import type { House } from "../core/household";
import type { PetIdentity } from "../infra/agent-api";
import type { Admission, OwnerCard } from "./chat";
import { cardText, html } from "../core/card";
import { HouseholdError } from "../core/errors";
import { botErrors, failureLog, type BotErrors } from "./bot-errors";
import type { Requester } from "./owner-requests";

export const PREVIEW_TTL_MS = 15 * 60_000;
export const PREVIEW_WAIT_MS = 5 * 60_000;
export interface PreviewView extends PetIdentity {
  id: string; port: number; title: string; status: "pending" | "opening" | "active";
  requested_at: string; url?: string; expires_at?: string;
}
export interface PreviewListener { url: string; close(): Promise<void> }
interface Entry { view: PreviewView; at?: Admission; reason: string; requester?: Requester; settings?: { bindAddress: string; publicHost: string }; controller: AbortController; cancelTimer(): void; listener?: PreviewListener; done: boolean; result?: string; opening?: Promise<Decision>; closing?: Promise<void> }
type Decision = { state: "waiting" } | { state: "done"; text: string };
export interface PreviewDeps {
  house(name: string): House | undefined;
  ready(caller: PetIdentity): Promise<boolean>;
  open(caller: PetIdentity, port: number, settings: { bindAddress: string; publicHost: string }, signal: AbortSignal): Promise<PreviewListener>;
  choose(caller: PetIdentity, card: OwnerCard<Decision>, signal: AbortSignal, at?: Admission): Promise<Decision | undefined>;
  /** Where a request's card belongs, taken as the bot asks (`Chat.admission`). */
  admit?(caller: PetIdentity): Admission;
  notify(caller: PetIdentity, text: string): void;
  log(caller: PetIdentity, text: string): void;
  /** What the bot (and the card) may say of a preview that could not open (app/bot-errors.ts); the owner's log has the rest. */
  botErrors?: BotErrors;
  clock?: Clock;
}
/** `waiting`, or a refusal ("Request closed") the moment `signal` aborts, whichever comes first. */
function untilCancelled<T>(waiting: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new HouseholdError("Request closed"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new HouseholdError("Request closed"));
    signal.addEventListener("abort", abort, { once: true });
    waiting.then((value) => { signal.removeEventListener("abort", abort); resolve(value); }, (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); });
  });
}
const same = (a: PetIdentity, b: PetIdentity) => a.house === b.house && a.pet === b.pet;
function text(value: unknown, name: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\p{Cc}\p{Cf}]/u.test(value)) throw new HouseholdError(`${name} must be 1–${max} characters without control characters`);
  return value.trim();
}
/** Ephemeral owner-approved routes. Nothing is persisted or restored after daemon restart. */
export class Previews {
  private entries = new Map<string, Entry>();
  private tasks = new Set<Promise<unknown>>();
  private stopped = false;
  private clock: Clock;
  private botErrors: BotErrors;
  constructor(private deps: PreviewDeps) {
    this.clock = deps.clock ?? CLOCK;
    this.botErrors = deps.botErrors ?? botErrors(failureLog((text, failure) => deps.log({ house: failure.house, pet: failure.pet }, text)));
  }
  /** The ports of this computer its open previews listen on: no owner destination may reach one (p5-design.md §3.6). */
  ports(): number[] {
    return [...this.entries.values()].flatMap((entry) => {
      if (entry.done || !entry.listener) return [];
      try { const port = Number(new URL(entry.listener.url).port); return port ? [port] : []; } catch { return []; }
    });
  }
  list(caller: PetIdentity): PreviewView[] { return [...this.entries.values()].filter(e => !e.done && same(e.view, caller)).map(e => ({ ...e.view })); }
  private allowed(caller: PetIdentity) {
    const house = this.deps.house(caller.house);
    return !!house && previewSwitch(house) && house.pets.some(p => p.name === caller.pet && p.enabled !== false);
  }
  /**
   * A bot's request (`requester`: made through a plugin's `ctx.ownerRequests`, checked again before its card is raised
   * and at the owner's press, and cancelled as that plugin's run ends).
   */
  request(caller: PetIdentity, args: Record<string, unknown>, requester?: Requester) {
    if (this.stopped || !this.allowed(caller)) throw new HouseholdError("HTTP previews are disabled for this workspace or bot. Ask your owner to enable them in workspace settings.");
    if (typeof args.port !== "number" || !Number.isInteger(args.port) || args.port < 1 || args.port > 65535) throw new HouseholdError("port must be an integer from 1 to 65535 in your own VM");
    const title = text(args.title, "title", 100), reason = text(args.reason, "reason", 600);
    const existing = [...this.entries.values()].find(e => same(e.view, caller) && e.view.port === args.port);
    if (existing?.done) throw new HouseholdError("This preview is closing; retry once it has closed.");
    if (existing) return { ...existing.view };
    if (this.list(caller).length >= 8) throw new HouseholdError("Close a preview before requesting another (8 per bot maximum).");
    const entry: Entry = { at: this.deps.admit?.(caller), view: { ...caller, id: crypto.randomUUID(), port: args.port, title, status: "pending", requested_at: new Date(this.clock.now()).toISOString() }, reason, ...(requester ? { requester } : {}), controller: new AbortController(), cancelTimer: () => {}, done: false };
    this.entries.set(entry.view.id, entry);
    entry.cancelTimer = this.clock.after(PREVIEW_WAIT_MS, () => { this.track(this.finish(entry, "approval timed out")); });
    this.deps.log(caller, `requested ${entry.view.id} port ${entry.view.port}`);
    this.track(this.ask(entry));
    return { ...entry.view };
  }
  private track(task: Promise<unknown>) {
    this.tasks.add(task);
    void task.catch(() => {}).finally(() => this.tasks.delete(task));
  }
  private async ask(entry: Entry) {
    // Checked again before its card is raised: the plugin it came through still on, its caller still the one that asked.
    const before = entry.requester?.problem();
    if (before !== undefined) { await this.finish(entry, before); return; }
    const house = this.deps.house(entry.view.house)!;
    const settings = previewSettings(house);
    // The owner's settings it is shown (and opened) with: what a later reconcile holds it to.
    entry.settings = settings;
    const local = settings.bindAddress === "127.0.0.1" || settings.bindAddress === "::1";
    // Who wants to show what (its words, quoted), then where the link will be and that it has no login.
    const pet = house.pets.find(p => p.name === entry.view.pet)?.title ?? entry.view.pet;
    const question = cardText({
      title: `${html(pet)} wants to show you “${html(entry.view.title)}”`,
      quote: { label: "Why", text: entry.reason }, cut: false,
      facts: [
        `Port: <code>${entry.view.port}</code>`,
        `Link on: <code>${html(settings.publicHost)}</code> (${local ? "this computer only" : "reachable as your network and firewall allow"})`,
        "Open for: 15 minutes",
      ],
      note: "No login: whoever reaches the link sees the app.",
    });
    try {
      const result = await this.deps.choose(entry.view, {
        text: question, format: "html", start: { state: "waiting" },
        cancelledText: () => `<b>Preview closed.</b>\n\n${html(entry.result ?? "Request cancelled")}`,
        cancelledLine: () => `Preview closed: ${entry.result ?? "request cancelled"}`,
        view: s => s.state === "waiting" ? { choices: [["Open for 15 minutes"], ["Cancel"]], text: question } : { outcome: "", text: s.text },
        press: s => s,
        act: async (s, index) => {
          if (s.state !== "waiting" || entry.done) return s;
          if (index !== 0) { await this.finish(entry, "denied", false); return { state: "done", text: "<b>Not opened.</b>" }; }
          // At the press: the plugin it came through still on in the run that asked, its caller still the one that asked.
          const problem = entry.requester?.problem();
          if (problem !== undefined) { await this.finish(entry, problem, false); return { state: "done", text: `<b>Not opened.</b>\n\n${html(problem)}` }; }
          entry.opening = this.approve(entry, settings);
          return entry.opening;
        },
      }, entry.controller.signal, entry.at);
      if (!result && !entry.done) await this.finish(entry, "request unavailable");
    } catch { await this.finish(entry, "request unavailable"); }
  }
  private async approve(entry: Entry, settings: { bindAddress: string; publicHost: string }): Promise<Decision> {
    entry.cancelTimer();
    entry.view.status = "opening";
    this.deps.log(entry.view, `approved ${entry.view.id} port ${entry.view.port}`);
    try {
      // The VM's readiness (an inventory that may take its while) ends at once when the request is cancelled meanwhile
      // (its plugin turned off or failed, closed by hand): a closing entry never holds its port waiting on it.
      if (!this.allowed(entry.view) || this.stopped || !await untilCancelled(this.deps.ready(entry.view), entry.controller.signal)) throw new HouseholdError("The VM is not running or previews are disabled");
      if (entry.done) throw new HouseholdError("Request closed");
      const problem = entry.requester?.problem();
      if (problem !== undefined) throw new HouseholdError(problem);
      // Use the exact owner settings shown in the approval card. A config change cancels pending requests.
      const listener = await this.deps.open(entry.view, entry.view.port, settings, entry.controller.signal);
      if (entry.done || this.stopped || !this.allowed(entry.view) || entry.requester?.problem() !== undefined) { await listener.close(); throw new HouseholdError("Request closed"); }
      entry.listener = listener;
      entry.view.status = "active";
      entry.view.url = listener.url;
      entry.view.expires_at = new Date(this.clock.now() + PREVIEW_TTL_MS).toISOString();
      entry.cancelTimer = this.clock.after(PREVIEW_TTL_MS, () => { this.track(this.finish(entry, "expired")); });
      this.deps.log(entry.view, `opened ${entry.view.id} port ${entry.view.port}; expires ${entry.view.expires_at}`);
      this.deps.notify(entry.view, `Preview opened: ${JSON.stringify(entry.view)}`);
      return { state: "done", text: `<b>Open for 15 minutes:</b> <a href="${html(listener.url)}">${html(listener.url)}</a>` };
    } catch (error) {
      const message = this.botErrors.text(error, { house: entry.view.house, pet: entry.view.pet, what: `preview ${entry.view.id} (port ${entry.view.port})` });
      if (!entry.done) await this.finish(entry, `opening failed: ${message}`, false, false);
      return { state: "done", text: `<b>Preview could not be opened.</b>\n\n${html(message)}` };
    }
  }
  private async finish(entry: Entry, reason: string, abort = true, waitOpening = true) {
    if (entry.done) return entry.closing;
    entry.done = true; entry.result = reason; entry.cancelTimer();
    if (abort) entry.controller.abort();
    entry.closing = (async () => {
      try {
        await entry.listener?.close();
        if (waitOpening) await entry.opening;
      }
      finally {
        this.entries.delete(entry.view.id);
        this.deps.log(entry.view, `closed ${entry.view.id} port ${entry.view.port}: ${reason}`);
        this.deps.notify(entry.view, `Preview ${entry.view.id} closed: ${reason}. The application inside your VM was not stopped.`);
      }
    })();
    return entry.closing;
  }
  async close(caller: PetIdentity, id: string) {
    const entry = this.entries.get(id);
    if (!entry || !same(entry.view, caller)) throw new HouseholdError("Unknown preview for this bot");
    await this.finish(entry, "closed manually");
  }
  async closePet(caller: PetIdentity, reason = "VM stopped") {
    await Promise.all([...this.entries.values()].filter(e => same(e.view, caller)).map(e => this.finish(e, reason)));
  }
  /**
   * Plugin `plugin`'s run ended (turned off, failed): every request made through it is cancelled with `words.pending`,
   * its previews open closed with `words.open`, their ports freed; resolves once each listener is closed.
   */
  async endPlugin(plugin: string, words: { pending: string; open: string }) {
    await Promise.all([...this.entries.values()].filter(e => e.requester?.plugin === plugin).map(e => this.finish(e, e.view.status === "active" ? words.open : words.pending)));
  }
  /**
   * Closes every preview `houses` (a reload's config) no longer allows: its workspace or bot gone, the switch off, or the
   * owner's settings other than those it was shown and opened with. Called as a reload cancels what its config ends, and
   * again once it has published that config (a preview asked or approved meanwhile, on the settings in force then, is
   * closed then). Resolves, per workspace, how many previews this call closed (each counted by the call that starts its
   * closing, never again), once their listeners are closed.
   */
  async reconcile(houses: House[]): Promise<Map<string, number>> {
    const closing = [...this.entries.values()].filter(e => {
      if (e.done) return false;
      const house = houses.find(h => h.name === e.view.house);
      const shown = e.settings ?? previewSettings(this.deps.house(e.view.house) ?? house ?? {});
      return !house || !previewSwitch(house) || !house.pets.some(p => p.name === e.view.pet && p.enabled !== false) || JSON.stringify(previewSettings(house)) !== JSON.stringify(shown);
    });
    const closed = new Map<string, number>();
    for (const e of closing) closed.set(e.view.house, (closed.get(e.view.house) ?? 0) + 1);
    await Promise.all(closing.map(e => this.finish(e, "workspace settings changed or VM removed")));
    return closed;
  }
  async stop() {
    this.stopped = true;
    await Promise.all([...this.entries.values()].map(e => this.finish(e, "Household stopped")));
    await Promise.allSettled([...this.tasks]);
  }
}
