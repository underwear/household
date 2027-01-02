import { z } from "zod";
import { HouseholdError } from "../core/errors";
import type { PluginManifest } from "../core/plugin-manifest";
import { checkSettings, issueWords, settingFields, shownSettings, type SettingField, type SettingIssue } from "../core/plugin-settings";
import { ChangedSince, partRevisionSchema, type ConfigStore } from "../infra/config-store";
import { configParts } from "../core/config-parts";
import type { PluginRecord, PluginRecords } from "../infra/plugin-store";
import { PluginFailure, RESTART_WORDS, type PendingView, type PluginHost, type PluginView } from "./plugin-host";
import { matchSegments, routePlace } from "../core/plugin-route-paths";
import type { PluginInstalls, PluginPreview } from "./plugin-installs";
import { tabled, type RouteEntry } from "./route-table";
import { withoutPaths } from "./web-routes";

/*
 * The plugins' API (p3-design.md §8), for the admin and `house plugin` alike: the list, turning one on and off, its
 * settings; adding a local plugin and removing its code only from the CLI, over the control socket (`surface: "cli"`):
 * the admin shows the command. One implementation; the CLI reaches it over the control socket.
 */

export const PLUGIN_ROUTES: readonly RouteEntry[] = [
  { method: "GET", pattern: /^\/api\/plugins$/ },
  { method: "POST", pattern: /^\/api\/plugins$/ },
  { method: "POST", pattern: /^\/api\/plugins\/[^/]+\/(?:enable|disable)$/ },
  { method: "GET", pattern: /^\/api\/plugins\/[^/]+\/settings$/ },
  { method: "PUT", pattern: /^\/api\/plugins\/[^/]+\/settings$/ },
  { method: "DELETE", pattern: /^\/api\/plugins\/[^/]+$/ },
  { method: "GET", pattern: /^\/api\/plugins\/[^/]+\/pending$/ },
  { method: "POST", pattern: /^\/api\/plugins\/[^/]+\/pending\/finish$/ },
];

/** The list as the API gives it. */
export interface PluginsView {
  plugins: PluginView[];
  /** Why local plugins are unknown now (their records cannot be read), if they are. */
  unknownLocal?: string;
  /** The python3 Household runs plugins' programs with (`pythonLine`): its path, or null when it found none. */
  python?: string | null;
}

/** What turning a plugin on or off came to: it on its own row, and what was done ("tried again": the breaker's mark cleared). */
export interface PluginToggleView {
  plugin: PluginView;
  done: "turned on" | "tried again" | "turned off" | "waits for a restart" | "turned on, but it failed" | `turning on in ${number} s: its previous run may still save data for a minute after it ended` | "turns on once its previous run has finished" | `turning off: ${string}`;
  /** The reload goes on past the wait (it starts bots): its result is the log's. */
  applying?: true;
}

/** A removed workspace's connection a plugin's connector kind still has to forget (`connector_pending`). */
export interface ConnectorPendingView {
  kind: string;
  house: string;
  connection: string;
  /** When its workspace was removed. */
  since: number;
}

/**
 * What a plugin still has to finish (`GET /api/plugins/:id/pending`, the admin and `house plugin pending` alike): the
 * deleted bots' data it keeps, and its connector kinds' connections of removed workspaces still to forget (forgotten
 * through it once it runs).
 */
export interface PluginPendingView {
  plugin: PluginView;
  pending: PendingView[];
  connectors: ConnectorPendingView[];
}

/** What finishing a plugin's pending data without its archive came to: the choice recorded on how many, and the plugin now. */
export interface PluginFinishView {
  plugin: PluginView;
  /** The rows the owner's choice was recorded on now (one decided before keeps its first choice), or forgotten. */
  recorded: number;
  /** The plugin gives no way to clear a bot's data: those rows were forgotten, the data left in its tables. */
  forgotten?: true;
  /** The rows still waiting after the reload (the plugin off: all of them, until it is next on). */
  pending: PendingView[];
  applying?: true;
}

/**
 * A plugin's settings (`GET`/`PUT /api/plugins/:id/settings`): what it declares, as fields the admin's form and
 * `house plugin set` check a value with, and their values (household.yaml's, else each one's default).
 */
export interface PluginSettingsView {
  plugin: PluginView;
  fields: SettingField[];
  values: Record<string, unknown>;
  /** What is wrong with the ones household.yaml has, if anything (then each shown is its default where its own is wrong). */
  problem?: string;
  /** The ones household.yaml has, as written (no defaults): what a form starts from, so saving writes no default. */
  written: Record<string, unknown>;
  /**
   * After a merged change: names household.yaml had that this version of the plugin does not take (one a newer version
   * wrote, before a downgrade), dropped from it now (each cut to 40 characters).
   */
  dropped?: string[];
  applying?: true;
  /**
   * The revision of its settings in household.yaml as read (after a save: as saved). A save may give it back (`revision`),
   * refused once they changed since; none given (`house plugin set`'s merge of the names it changes), not checked.
   */
  revision?: string;
}

/** A refused change of settings: in the words of the setting it is about (`field`, its name), if it is about one. */
export interface PluginSettingsRefusal {
  error: string;
  field?: string;
}

/**
 * `house plugin add`'s two answers: the preview, then what was installed. Installed off, or (`restored`) its approved
 * code put back while it is turned on, which starts at the next reload: `plugin` is what it is now.
 */
export type PluginAddView = { preview: PluginPreview } | { installed: Pick<PluginRecord, "id" | "version" | "digest"> & { restored?: true }; plugin?: PluginView };

export const ADD_COMMAND = "house plugin add <folder>";

const addBody = z.union([
  z.strictObject({ folder: z.string().min(1).max(4096), override: z.boolean().optional() }),
  // `restore`: the client knows a put-back copy starts at the next reload, and says so (an older one doesn't send it).
  z.strictObject({ nonce: z.string().max(64), confirm: z.string().max(100), restore: z.literal(true).optional() }),
]);
/** Settings given typed (a whole number as a number); null removes one, back to its default. `merge`: the others stay as written. */
const settingsBody = z.strictObject({ settings: z.record(z.string().max(100), z.unknown()), merge: z.boolean().optional(), revision: partRevisionSchema.optional() });
/**
 * The owner's confirmed choice: the data of the rows they were shown (`rows`, their ids) deleted without the archive,
 * and no other (one added since they looked stays as it is).
 */
const finishBody = z.strictObject({ withoutArchive: z.literal(true), rows: z.array(z.number().int().positive()).min(1).max(1000) });

export interface PluginRoutesDeps {
  host: Pick<PluginHost, "list" | "retry" | "label" | "knows" | "unknownLocal" | "manifestOf" | "pending" | "pendingDecided" | "isOn"> & Partial<Pick<PluginHost, "legacyBlocked" | "finishing">>;
  installs: Pick<PluginInstalls, "preview" | "confirm" | "remove">;
  /** The python3 plugins' programs run with as found now (null: none); none: not said. */
  python?(): string | null;
  /** A plugin's connector kinds' connections of removed workspaces still to forget (none: it has none). */
  connectorPending?(plugin: string): ConnectorPendingView[];
  /** Where the owner's choice on pending rows is recorded (none: there are no rows to finish). */
  records?: Pick<PluginRecords, "finishWithoutArchive" | "removePending">;
  /** Runs a job on the reload queue (the daemon's): the owner's choice is recorded there, as deciding on pending rows is (§6.5). */
  queued?<T>(job: () => Promise<T>): Promise<T>;
  now?: () => number;
  config: Pick<ConfigStore, "setPlugin" | "load" | "withCurrent" | "partRevision">;
  /** The reload that applies a change (on the queue); waited for `applyWaitMs` at most. */
  apply(): Promise<unknown>;
  applyWaitMs?: number;
  log(line: string): void;
}

export function pluginRoutes(deps: PluginRoutesDeps) {
  const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  const viewOf = (id: string) => deps.host.list().find((each) => each.id === id);
  /** The reload, waited for a few seconds (a reload that starts bots takes minutes): past that it goes on, "applying". */
  const applied = async (by?: number): Promise<{ applying?: true }> => {
    const run = deps.apply().then(() => ({}));
    run.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Within the request's one answer deadline when it has one (`by`): never a fresh wait after a slow step.
    const wait = Math.min(deps.applyWaitMs ?? 5000, by === undefined ? Number.POSITIVE_INFINITY : Math.max(0, by - Date.now()));
    const waited = new Promise<{ applying: true }>((resolve) => { timer = setTimeout(() => resolve({ applying: true }), wait); });
    try { return await Promise.race([run, waited]); } finally { clearTimeout(timer); }
  };
  const known = (rawId: string): string => {
    let id: string;
    try { id = decodeURIComponent(rawId); } catch { throw new NotFound(); }
    if (!deps.host.knows(id)) throw new NotFound(id);
    return id;
  };
  const queued = deps.queued ?? (<T>(job: () => Promise<T>) => job());
  /**
   * The plugins an enable, a retry or a disable is under way for (its write, then its reload queued), by id: an add's
   * preview or confirmation, or a removal, of one of them is refused until it settled (P8.0d).
   */
  const busy = new Map<string, number>();
  const during = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    busy.set(id, (busy.get(id) ?? 0) + 1);
    try { return await work(); } finally {
      const left = (busy.get(id) ?? 1) - 1;
      if (left > 0) busy.set(id, left);
      else busy.delete(id);
    }
  };
  const isBusy = (id: string) => busy.has(id);
  const answer = (surface: "admin" | "cli") => tabled(PLUGIN_ROUTES, async (request: Request): Promise<Response | undefined> => {
    try {
      const [, , , rawId, action, step] = new URL(request.url).pathname.split("/");
      if (rawId === undefined) {
        if (request.method === "GET") {
          const unknown = deps.host.unknownLocal();
          return json({ plugins: deps.host.list(), ...(unknown ? { unknownLocal: unknown } : {}), ...(deps.python ? { python: deps.python() } : {}) } satisfies PluginsView);
        }
        if (surface !== "cli") return json({ error: `a plugin is added on this computer, with \`${ADD_COMMAND}\`` }, 403);
        const body = addBody.safeParse(await request.json().catch(() => undefined));
        if (!body.success) return json({ error: "give the plugin's folder (and override), or the preview's nonce and the digest you confirm" }, 400);
        // Judged by household.yaml as written (read under its lock) and the host (P8.0d).
        if ("folder" in body.data) {
          const { folder, override } = body.data;
          const written = await deps.config.load();
          return json({ preview: await deps.installs.preview(folder, override ?? false, { written, busy: isBusy }) } satisfies PluginAddView);
        }
        const { nonce, confirm, restore } = body.data;
        // On the reload queue (behind any reload an enable or a disable asked for), with household.yaml read in the same
        // hold of its lock as the install: no enable, retry, disable or edit of the file comes between the check and it.
        const { record, restored } = await queued(async () => deps.config.withCurrent((written) => deps.installs.confirm(nonce, confirm, { written, busy: isBusy }, restore === true)));
        const installed = { id: record.id, version: record.version, digest: record.digest };
        if (!restored) {
          deps.log(`plugin ${record.id} ${record.version} added (${record.digest}), off`);
          return json({ installed } satisfies PluginAddView);
        }
        // Its approved code put back while it is turned on: it starts at the next reload, as household.yaml says (the
        // owner's `house plugin enable` starts it now). Nothing else is applied by an add.
        deps.log(`plugin ${record.id} ${record.version} added (${record.digest}): its approved code back; turned on, it starts at the next reload`);
        const now = viewOf(record.id);
        return json({ installed: { ...installed, restored: true }, ...(now ? { plugin: now } : {}) } satisfies PluginAddView);
      }
      const id = known(rawId);
      if (request.method === "DELETE") {
        if (surface !== "cli") return json({ error: `a plugin's code is removed on this computer, with \`house plugin remove ${id}\`` }, 403);
        // An older Household's copy of a bundled plugin's id kept that one from starting: tried at once, by a reload.
        const blocked = deps.host.legacyBlocked?.(id);
        // As a confirmation is: on the reload queue, household.yaml read in the same hold of its lock as the removal.
        await queued(async () => deps.config.withCurrent((written) => deps.installs.remove(id, { written, busy: isBusy })));
        deps.log(`plugin ${id}: its code removed (its data and record kept)`);
        return json({ removed: id, ...(blocked ? await applied() : {}) });
      }
      if (action === "pending") {
        if (request.method === "GET") return json({ plugin: viewOf(id)!, pending: deps.host.pending(id), connectors: deps.connectorPending?.(id) ?? [] } satisfies PluginPendingView);
        // Finishing (§6.5, review item A): only the owner's confirmed choice recorded on the rows, and a reload. Nothing
        // of the plugin runs here; its next activation (or the reload, while it is on) purges them, with no archive.
        const body = finishBody.safeParse(await request.json().catch(() => undefined));
        if (!body.success || step !== "finish") return json({ error: "confirm deleting their data without the archive, naming the ones you were shown: { withoutArchive: true, rows: [ids] }" }, 400);
        // A plugin that gives no way to clear a bot's data: its rows can only be forgotten, the data left in its tables,
        // and only while it is off (on, it would serve that data to a bot of the same name at once).
        // Read on the reload queue, where the drains run: what the plugin is then decides.
        let unclearable = false;
        // A retry under way from here to its reload queued (`pendingDecided`): no add or removal of it let in meanwhile.
        const finished = await during(id, async () => {
          const recorded = await queued(async (): Promise<number | "on"> => {
            unclearable = viewOf(id)?.pendingUnclearable === true;
            if (unclearable && deps.host.isOn(id)) return "on";
            const shown = new Set(body.data.rows);
            const chosen = deps.host.pending(id).filter((row) => shown.has(row.id) && (unclearable || !row.withoutArchive));
            if (chosen.length === 0) return 0;
            let count: number;
            if (unclearable) {
              for (const row of chosen) deps.records?.removePending?.(row.id);
              count = chosen.length;
            } else count = deps.records?.finishWithoutArchive?.(id, body.data.rows, surface, (deps.now ?? Date.now)()) ?? 0;
            deps.host.pendingDecided(id);
            return count;
          });
          if (recorded === "on" || recorded === 0) return { recorded };
          deps.log(unclearable
            ? `plugin ${id}: the owner chose to forget ${recorded} pending deletion(s); what the plugin kept of those bots stays in its tables (${surface})`
            : `plugin ${id}: the owner chose to finish ${recorded} deleted bot's data without the archive (${surface})`);
          return { recorded, state: await applied() };
        });
        const { recorded, state } = finished;
        if (recorded === "on") return json({ error: `plugin ${deps.host.label(id)} gives no way to clear a bot's data: turn it off first; finishing then forgets those deletions, and what it kept stays in its tables` }, 409);
        if (recorded === 0) return json({ error: `none of those is waiting for plugin ${deps.host.label(id)} any more: \`house plugin pending ${id}\` shows what is` }, 409);
        return json({ plugin: viewOf(id)!, recorded, pending: deps.host.pending(id), ...(unclearable ? { forgotten: true as const } : {}), ...state } satisfies PluginFinishView);
      }
      // A bundled plugin an older Household's local copy of its id keeps from starting (still installed, or no telling):
      // nothing written to its section until that copy is removed (p6-design.md, "legacy section, FINAL").
      const blocked = deps.host.legacyBlocked?.(id);
      if (blocked && (action === "enable" || action === "disable" || (action === "settings" && request.method !== "GET"))) return json({ error: blocked }, 409);
      if (action === "settings") {
        const manifest: PluginManifest | undefined = deps.host.manifestOf(id);
        if (!manifest) return json({ error: `plugin ${deps.host.label(id)} cannot be read: see why in \`house plugin ls\`` }, 409);
        const fields = settingFields(manifest);
        if (request.method === "GET") {
          const household = await deps.config.load();
          const raw = writtenSettings(household.plugins?.[id]);
          // As JSON can carry them: settings that refer back to themselves through household.yaml's aliases are shown
          // cut there, with what is wrong with them, never a failed answer.
          const shown = shownSettings(fields, raw);
          return json({ plugin: viewOf(id)!, fields, ...shown, values: jsonSafe(shown.values), written: jsonSafe(plainMap(raw)), revision: deps.config.partRevision(configParts.pluginSettings(id), household) } satisfies PluginSettingsView);
        }
        const body = settingsBody.safeParse(await request.json().catch(() => undefined));
        if (!body.success) return json({ error: "give the settings as a map of names to values" }, 400);
        const given = body.data.settings;
        if (fields.length === 0 && Object.values(given).some((value) => value !== null)) return json({ error: `plugin ${manifest.label} has no settings` } satisfies PluginSettingsRefusal, 400);
        // Merged into the ones written (`house plugin set` names only those it changes), or all of them (the form);
        // null removes one, back to its default. Read and written under household.yaml's lock.
        const declared = new Set(fields.map((field) => field.name));
        let dropped: string[] = [];
        let wanted: Record<string, unknown> = {};
        let values: Record<string, unknown> = {};
        let saved: Awaited<ReturnType<typeof deps.config.setPlugin>>;
        try {
          saved = await deps.config.setPlugin(id, {
            settings: (raw) => {
              const written = plainMap(raw);
              // Merging, a name written there that the plugin does not take (any more) is dropped, and said so.
              dropped = body.data.merge ? Object.keys(written).filter((name) => !declared.has(name) && !Object.hasOwn(given, name)) : [];
              // Built as a map: a name like __proto__ stays a name, never the object's prototype.
              const next = new Map(body.data.merge ? Object.entries(written).filter(([name]) => declared.has(name)) : []);
              for (const [name, value] of Object.entries(given)) {
                if (value === null) next.delete(name);
                else next.set(name, value);
              }
              wanted = Object.fromEntries(next);
              const checked = checkSettings(fields, wanted);
              if ("issue" in checked) throw new SettingsRefused(checked.issue);
              values = checked.values;
              return wanted;
            },
          }, { seen: { part: configParts.pluginSettings(id), revision: body.data.revision } });
        } catch (error) {
          if (!(error instanceof SettingsRefused)) throw error;
          return json({ error: `plugin ${manifest.label}: ${issueWords(fields, error.issue)}`, ...(error.issue.field === undefined ? {} : { field: error.issue.field }) } satisfies PluginSettingsRefusal, 400);
        }
        const state = await applied();
        // Which ones, never their values (a name not declared, escaped and cut short).
        const names = (list: string[]) => list.map((name) => (declared.has(name) ? name : JSON.stringify(name.slice(0, 40)))).join(", ");
        const named = Object.keys(given).filter((name) => declared.has(name) || given[name] === null);
        deps.log(`plugin ${id}: settings changed (${names(named)})${dropped.length ? `; dropped ones it does not take (${names(dropped)})` : ""}`);
        return json({ plugin: viewOf(id)!, fields, values, written: wanted, revision: deps.config.partRevision(configParts.pluginSettings(id), saved), ...(dropped.length ? { dropped: dropped.map((name) => name.slice(0, 40)) } : {}), ...state } satisfies PluginSettingsView);
      }
      if (action === "enable") {
        // On a plugin that failed (the breaker's, or its start's), turning it on means trying it again. Under way (its
        // retry, its write, its reload queued) no add or removal of it is let in.
        const { failed, breaker, state } = await during(id, async () => {
          const failed = viewOf(id)?.state === "failed";
          const breaker = deps.host.retry(id);
          await deps.config.setPlugin(id, { enabled: true });
          return { failed, breaker, state: await applied() };
        });
        deps.log(`plugin ${id}: turned on${failed ? " (tried again)" : ""}`);
        const now = viewOf(id)!;
        // On in household.yaml, but not running: said so, never as if it were (a restart to load its new code, its
        // failure, or its previous run still turning off: on by the reload that run's finish asks for, p6-design.md §4.7).
        const done: PluginToggleView["done"] = now.state === "disabling" ? "turns on once its previous run has finished"
          : state.applying ? (failed || breaker ? "tried again" : "turned on")
          : now.reason === RESTART_WORDS ? "waits for a restart" : now.state === "failed" ? "turned on, but it failed"
          // Its previous run's window still open (p4-design.md §2.6 c: its continuations may still write its records): on once it
          // closes, by a reload of its own.
          : now.startsIn !== undefined && now.state === "disabled" ? `turning on in ${now.startsIn} s: its previous run may still save data for a minute after it ended`
          : failed || breaker ? "tried again" : "turned on";
        return json({ plugin: now, done, ...state } satisfies PluginToggleView);
      }
      // One answer deadline for the whole request (the reload, then the plugin's finish): never a fresh wait per step.
      const answerBy = Date.now() + TURN_OFF_ANSWER_WAIT_MS;
      const state = await during(id, async () => {
        await deps.config.setPlugin(id, { enabled: false });
        return applied(answerBy);
      });
      deps.log(`plugin ${id}: turning off`);
      // Its finish runs outside the reload queue (p6-design.md §4.7): waited for here (its calls' drain and its
      // deactivate) within what is left of the deadline, never in the queue; answered early once it says it waits for a
      // renewal (that can take minutes).
      const finishing = deps.host.finishing?.(id);
      if (finishing) {
        let over = false;
        void finishing.then(() => { over = true; });
        while (!over && Date.now() < answerBy && !viewOf(id)?.reason?.startsWith("turning off: a sign-in renewal")) await Promise.race([finishing, Bun.sleep(50)]);
      }
      const now = viewOf(id)!;
      // Said as it is: still on (its reload queued behind another), finishing (draining, or a renewal under a lease), off.
      const done: PluginToggleView["done"] = now.state === "active" || now.state === "degraded" ? "turning off: once the reload under way gets to it"
        : now.state === "disabling" ? (now.reason?.startsWith("turning off: ") ? now.reason as `turning off: ${string}` : "turning off: what it had under way is finishing")
        : "turned off";
      return json({ plugin: now, done, ...state } satisfies PluginToggleView);
    } catch (error) {
      if (error instanceof NotFound) return json({ error: error.message }, 404);
      // Saved from a view older than household.yaml: nothing written, the page looks again.
      if (error instanceof ChangedSince) return json({ error: error.message }, 409);
      if (error instanceof HouseholdError) return json({ error: withoutPaths(error.message) }, 400);
      throw error;
    }
  });
  const routers = { admin: answer("admin"), cli: answer("cli") };
  return Object.assign((request: Request, surface: "admin" | "cli" = "admin") => routers[surface](request), { routes: PLUGIN_ROUTES });
}

/**
 * How long the owner's "turn off" waits for the plugin's finish before it answers (outside the reload queue): its calls'
 * drain and its deactivate, 5 s each, and a moment. A renewal under a lease takes longer: said as turning off.
 */
const TURN_OFF_ANSWER_WAIT_MS = 11_000;

/** A change of settings refused while household.yaml's lock is held: nothing written. */
class SettingsRefused extends Error {
  constructor(readonly issue: SettingIssue) { super(issue.problem); }
}

/** `plugins.<id>.settings` of a section as household.yaml has it. */
const writtenSettings = (section: unknown): unknown => (section && typeof section === "object" && !Array.isArray(section) ? (section as { settings?: unknown }).settings : undefined);

/** A map as written (anything else: none), copied. */
/** `value` as JSON can carry it: a map or list met again inside itself (an alias's cycle) is written as words there. */
function jsonSafe<T>(value: T): T {
  const up: object[] = [];
  const copy = (each: unknown): unknown => {
    if (!each || typeof each !== "object" || each instanceof Date) return each;
    if (up.includes(each)) return "(refers back to itself)";
    up.push(each);
    try { return Array.isArray(each) ? each.map(copy) : Object.fromEntries(Object.entries(each).map(([name, inner]) => [name, copy(inner)])); } finally { up.pop(); }
  };
  return copy(value) as T;
}

const plainMap = (raw: unknown): Record<string, unknown> => (raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {});

class NotFound extends Error {
  constructor(id?: string) { super(id === undefined ? "no such plugin" : `no plugin ${id}: \`house plugin ls\` lists them`); }
}

export interface PluginOwnerApiDeps {
  host: Pick<PluginHost, "ownerRoutes" | "label" | "keptWords"> & Partial<Pick<PluginHost, "botIncarnation">>;
  config: Pick<ConfigStore, "load">;
  /**
   * Whose bot-scoped data the agent `pet` of `house` uses when it is no bot of the config: a sideworker's parent (as
   * its tools are, `ToolCaller.bot`); undefined for a name that is neither (404).
   */
  helperOf?(house: string, pet: string): string | undefined;
  /**
   * Paths of the owner's API under a bot's own path that a plugin's bot routes answer as they were before it was a
   * plugin (`LegacyGrant.botRoutes`): `from` (segments after `/api/houses/:house/pets/:pet/`) stands for `to`, the rest
   * of the path and its query kept.
   */
  aliases?: readonly { from: string; to: string }[];
}

/** `pathname` with a legacy bot path (`aliases`) put as the plugin's, or as it is. */
export function aliasedPath(pathname: string, aliases: readonly { from: string; to: string }[]): string {
  const bot = /^(\/api\/houses\/[^/]+\/pets\/[^/]+\/)(.*)$/.exec(pathname);
  if (!bot) return pathname;
  const rest = bot[2]!;
  for (const { from, to } of aliases) {
    if (rest === from || rest.startsWith(`${from}/`)) return `${bot[1]}${to}${rest.slice(from.length)}`;
  }
  return pathname;
}

/** Headers of the owner's request a plugin's route is not handed: the sign-in's (its session) and any credential. */
const WITHHELD_HEADERS = ["cookie", "authorization", "proxy-authorization"];

/**
 * The plugins' owner routes (`Contributions.routes`, p3-design.md §4), dispatched under each one's own place
 * (core/plugin-route-paths.ts), after the API's sign-in like every `/api/` path: a request no plugin's place has is not
 * theirs (undefined: the API's). A plugin installed but off answers 409, a bot's route of a bot the config does not have
 * 404, a path or method it has no route for 404 or 405. Its handler runs as its code (`ownerRoutes`), handed a copy of the
 * request without the sign-in's headers: its answer as it gives it, its `lib.userError` as a refusal, anything else
 * as "internal error" with a ref.
 */
export function pluginOwnerApi(deps: PluginOwnerApiDeps) {
  const json = (value: unknown, status: number) => Response.json(value, { status, headers: { "cache-control": "no-store" } });
  return async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const pathname = aliasedPath(url.pathname, deps.aliases ?? []);
    const place = routePlace(pathname);
    if (!place) return undefined;
    const routes = deps.host.ownerRoutes(place.id);
    if (routes === undefined) return undefined;
    // What it keeps is kept while it is off or failed, and said so in its words ("the bots' memory is kept").
    const keeps = deps.host.keptWords(place.id);
    const kept = keeps ? `${keeps} is kept; ` : "";
    if (routes === "off") return json({ error: `plugin ${deps.host.label(place.id)} is off: ${kept}turn it on first (Settings → Plugins, or \`house plugin enable ${place.id}\`)` }, 409);
    if (routes === "failed") return json({ error: `plugin ${deps.host.label(place.id)} failed: ${kept}\`house plugin ls\` says why` }, 409);
    // The path's bot as it is when the request is recognised, before any await (the config's read waits on its lock):
    // a bot deleted and made again under the name meanwhile is another bot (P5.4 re-review, M6).
    const early = place.house !== undefined && deps.host.botIncarnation ? deps.host.botIncarnation(place.house, place.pet!) : undefined;
    const replaced = () => json({ error: `bot ${place.pet} of workspace ${place.house} was deleted or made again while this request came in; nothing was done` }, 409);
    let exact: string | undefined;
    let parent: string | undefined;
    if (place.house !== undefined) {
      const house = (await deps.config.load()).houses.find((each) => each.name === place.house);
      if (!house) return json({ error: `unknown workspace '${place.house}'` }, 404);
      const configured = (name: string | undefined) => name !== undefined && house.pets.some((pet) => pet.name === name);
      exact = configured(place.pet) ? place.pet : undefined;
      const helper = exact === undefined ? deps.helperOf?.(place.house, place.pet!) : undefined;
      parent = configured(helper) ? helper : undefined;
      if (exact === undefined && parent === undefined) return json({ error: `workspace '${place.house}' has no bot '${place.pet}'` }, 404);
    }
    url.pathname = pathname; // a legacy path is handed on as the plugin's
    const matching = routes.flatMap((route) => { const params = matchSegments(route.segments, pathname); return params ? [{ route, params }] : []; });
    if (matching.length === 0) return json({ error: "not found" }, 404);
    const chosen = matching.find(({ route }) => route.method === request.method);
    if (!chosen) return json({ error: "method not allowed" }, 405);
    // A sideworker's path stands for its parent only on a route that shares their data (`helpers: "parent"`, memory's);
    // any other answers a bot of the workspace's own path alone (P5.4 review, M5: a worker's tasks are no one's).
    const bot = exact ?? (chosen.route.helpers === "parent" ? parent : undefined);
    if (place.house !== undefined && bot === undefined) return json({ error: `workspace '${place.house}' has no bot '${place.pet}'` }, 404);
    const found = { route: chosen.route, params: bot === undefined ? chosen.params : { ...chosen.params, pet: bot } };
    // The bot's incarnation as bound when the request came in (its own path's), checked again now the config is read and
    // once more at dispatch, after the body (M6); a sideworker's parent's (memory's routes), as it is now.
    if (exact !== undefined && early !== undefined && deps.host.botIncarnation!(place.house!, exact) !== early) return replaced();
    const incarnation = place.house !== undefined && bot !== undefined && deps.host.botIncarnation ? (bot === exact ? early : deps.host.botIncarnation(place.house, bot)) : undefined;
    const headers = new Headers(request.headers);
    for (const name of WITHHELD_HEADERS) headers.delete(name);
    // A body with every method that may carry one: a DELETE names what it deletes in it too (memory's did, before it was a plugin).
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const handed = new Request(url.href, { method: request.method, headers, ...(body === undefined ? {} : { body }) });
    try {
      // A bot's route is handed its bot as core resolved it (a route bot handle, made by the host for this request).
      const answer: unknown = await found.route.handle(handed, found.params, place.house !== undefined && bot !== undefined ? { house: place.house, bot, ...(incarnation !== undefined ? { incarnation } : {}) } : undefined);
      if (!(answer instanceof Response)) return json({ error: `plugin ${deps.host.label(place.id)}: its route gave no answer` }, 500);
      return answer;
    } catch (error) {
      if (error instanceof PluginFailure) return json({ error: error.message }, 500);
      if (error instanceof HouseholdError) {
        const status = (error as { status?: unknown }).status;
        return json({ error: withoutPaths(error.message) }, typeof status === "number" && status >= 400 && status < 500 ? status : 400);
      }
      return json({ error: "internal error" }, 500);
    }
  };
}
