import { z } from "zod";
import { HouseholdError, OwnerError } from "../core/errors";
import { runNetworkWords, scoutLimits, type ScoutRun } from "../core/scouts";
import { scoutAgentSchema, scoutLimitsSchema } from "../infra/config-schema";
import { ChangedSince, ConfigStore, NotFoundError, partRevisionSchema } from "../infra/config-store";
import { configParts } from "../core/config-parts";
import { isPetLogSource, PET_LOG_SOURCES, type PetLogSource, type PetLogView } from "./pet-logs";
import { ownerRunBot, type Scouts } from "./scouts";
import type { OldScouts } from "./old-scouts";
import { tabled, type RouteEntry, type Router } from "./route-table";

export interface ScoutRoutesDeps {
  config: ConfigStore;
  /** `redact`: what of a run's VM goes out (its log, its screen) with the values that went into it masked. */
  scouts: Pick<Scouts, "list" | "cancel" | "redact"> & Partial<Pick<Scouts, "ownerSpawn" | "live">>;
  /** A run's VM, while it runs: a log inside it (as a pet's), and its agent's terminal screen (agents with one). */
  vm?: {
    log(house: string, run: string, source: PetLogSource, read: { lines?: number; after?: string }): Promise<PetLogView | undefined>;
    screen(house: string, run: string): Promise<{ text: string } | undefined>;
  };
  /**
   * Where a bot may open a scout's thread (the owner's own start, `place`/`placement`): its places as the `places` tool
   * lists them, each with the placements it takes.
   */
  places?(house: string, pet: string): { id: string; title: string; channelName?: string; available: boolean; placement: string[] }[];
  /** Earlier releases' scouts, inert: their names and counts, and the one-time notice. */
  oldScouts?: Pick<OldScouts, "view" | "dismiss">;
  apply(): Promise<unknown>;
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
/**
 * A run as the owner's views show it. A run from before v0.29 keeps what it had: its scout's name (`blueprint`) and the
 * names of its capabilities, never their scripts. `live`: what the service adds in memory (`Scouts.live`): `stage`
 * "preparing" while an approved run gets ready (its record still says `waiting_approval`), and why its start failed.
 */
export const runView = (run: ScoutRun, live: { stage?: "preparing"; startFailure?: string } = {}) => {
  const legacyNames = run.network ? [] : run.capabilities.flatMap((capability) => (capability && typeof capability === "object" && typeof (capability as { name?: unknown }).name === "string" ? [(capability as { name: string }).name] : []));
  return {
    id: run.id, scout: run.scout, ...(run.blueprint ? { blueprint: run.blueprint } : {}), ...(run.number ? { number: run.number } : {}), ...(run.byOwner ? { byOwner: true } : {}),
    title: `${run.definition.emoji ?? "🧭"} ${run.definition.title ?? run.scout}${run.number ? ` #${run.number}` : ""}`,
    ...(runNetworkWords(run) ? { network: runNetworkWords(run) } : {}), secrets: run.secretNames ?? [], ...(run.secretHosts ? { secretHosts: run.secretHosts } : {}), values: run.values ?? [], ...(run.image ? { image: run.image } : {}),
    ...(legacyNames.length ? { capabilities: legacyNames } : {}), ...(run.fromRoutine ? { fromRoutine: { ...run.fromRoutine } } : {}),
    parent: run.parent, task: run.task, status: run.status, ...(live.stage ? { stage: live.stage } : {}), steps: run.steps,
    ...(run.startedAt ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
    ...(run.endedAt ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
    ...(run.outcome ? { outcome: run.outcome } : {}), ...(run.reportText ? { report: run.reportText, ...(run.reportFormat ? { reportFormat: run.reportFormat } : {}) } : {}), ...(run.setupFailure ? { setupFailure: run.setupFailure } : {}),
    ...(live.startFailure ? { startFailure: live.startFailure } : {}),
  };
};
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown; try { raw = await request.json(); } catch { throw new HouseholdError("The body must be JSON"); }
  const value = schema.safeParse(raw); if (!value.success) throw new HouseholdError(z.prettifyError(value.error)); return value.data;
}
/** A save's body: its fields as `schema` takes them, and the revision of what it replaces as the owner saw it (`configParts`). */
async function revised<T>(request: Request, schema: z.ZodType<T>): Promise<{ value: T; revision: string | undefined }> {
  const { revision, ...fields } = await body(request, z.looseObject({ revision: partRevisionSchema.optional() }));
  const value = schema.safeParse(fields); if (!value.success) throw new HouseholdError(z.prettifyError(value.error));
  return { value: value.data, revision };
}
const ended = (status: string) => ["done", "failed", "cancelled"].includes(status);
/** The owner's own start: the same fields as a bot's, and "all-ports" (theirs only). Values come from the owner's files. */
const ownerStart = z.strictObject({
  task: z.string(), network: z.union([z.enum(["open", "all-ports"]), z.array(z.string()).max(32)]), secrets: z.array(z.string()).max(16).optional(),
  values: z.record(z.string(), z.string()).optional(), cpus: z.number().optional(), memoryMiB: z.number().optional(),
  pet: z.string().optional(), place: z.string().optional(), placement: z.enum(["same", "thread"]).optional(),
});

const under = (path: string) => new RegExp(`^/api/houses/[^/]+/${path}$`);
const ONE = "[^/]+";
/**
 * Every route the scout router answers (`tabled`: a request none matches never reaches it), one concrete route
 * (method and path) each, never an alternation: a scan counts a route covered only by a request of that route.
 */
export const SCOUT_ROUTES: readonly RouteEntry[] = [
  ...([
    ["GET", "scout-runs"], ["POST", "scout-runs"], ["GET", `scout-runs/${ONE}`], ["DELETE", `scout-runs/${ONE}`], ["GET", `scout-runs/${ONE}/logs`], ["GET", `scout-runs/${ONE}/screen`],
    ["GET", "scout-limits"], ["PUT", "scout-limits"], ["GET", "scout-agent"], ["PUT", "scout-agent"], ["PUT", "scout-settings"], ["GET", "scout-places"],
  ] as const).map(([method, path]) => ({ method, pattern: under(path) })),
  // Global, outside the workspace matcher: earlier releases' scouts across workspaces, and dismissing the notice.
  { method: "GET", pattern: /^\/api\/scouts-legacy$/ }, { method: "POST", pattern: /^\/api\/scouts-legacy\/dismiss$/ },
];

/** Mounted behind the existing owner authentication (and on the owner's private CLI socket); gated by `SCOUT_ROUTES`. */
export function scoutRoutes(deps: ScoutRoutesDeps): Router & { routes: readonly RouteEntry[] } {
  return tabled(SCOUT_ROUTES, async request => {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/scouts-legacy" || url.pathname === "/api/scouts-legacy/dismiss") {
        if (!deps.oldScouts) return json({ error: "Scouts are unavailable" }, 503);
        if (url.pathname.endsWith("/dismiss")) { deps.oldScouts.dismiss(); return json({ ok: true }); }
        return json(deps.oldScouts.view(await deps.config.load()));
      }
      const match = /^\/api\/houses\/([^/]+)\/(scout-runs|scout-limits|scout-agent|scout-settings|scout-places)(?:\/([^/]+))?(?:\/(.*))?$/.exec(url.pathname);
      if (!match) return undefined;
      const houseName = decodeURIComponent(match[1]!), area = match[2]!, name = match[3] && decodeURIComponent(match[3]), tail = match[4] ?? "";
      const config = await deps.config.load(), house = config.houses.find(h => h.name === houseName);
      if (!house) throw new NotFoundError("Unknown workspace");
      const runs = () => deps.scouts.list(houseName);
      // Where the owner's own run may open its thread, beside bot `pet` (`?pet=`): that bot's places.
      if (area === "scout-places" && !name && request.method === "GET") {
        if (!deps.places) return json({ error: "Scouts are unavailable" }, 503);
        const pet = url.searchParams.get("pet") ?? ownerRunBot(house) ?? "";
        // An enabled bot of the workspace only (one turned off opens no thread); only places a run can open in.
        if (!house.pets.some((each) => each.name === pet && each.enabled !== false)) throw new NotFoundError(pet ? `no enabled bot '${pet}'` : "A scout's thread opens beside a bot: this workspace has no enabled bot");
        return json(deps.places(houseName, pet).filter((place) => place.placement.length > 0).map(({ id, title, channelName, available, placement }) => ({ id, title, ...(channelName ? { channelName } : {}), available, placement })));
      }

      if (area === "scout-runs") {
        if (!name) {
          if (request.method === "GET") return json(runs().map((run) => runView(run, deps.scouts.live?.(houseName, run.id))));
          // The owner starts one themself: no Run card.
          if (!deps.scouts.ownerSpawn) return json({ error: "Scouts are unavailable" }, 503);
          return json(await deps.scouts.ownerSpawn(houseName, await body(request, ownerStart)), 201);
        }
        const run = runs().find(r => r.id === name);
        if (!run) throw new NotFoundError("Unknown scout run");
        if (!tail && request.method === "GET") {
          return json({ ...runView(run, deps.scouts.live?.(houseName, run.id)), createdAt: new Date(run.createdAt).toISOString(), ...(run.runtime ? { runtime: run.runtime } : {}),
            files: run.files, secretRequests: run.secretRequests, networkRequests: run.networkRequests ?? [], tools: run.actions.reduce<Record<string, number>>((counts, action) => ({ ...counts, [action.tool]: (counts[action.tool] ?? 0) + 1 }), {}) });
        }
        if (!tail && request.method === "DELETE") { await deps.scouts.cancel({ house: houseName, pet: "owner" }, name); return json({ ok: true }); }
        if ((tail === "logs" || tail === "screen") && request.method === "GET") {
          if (!deps.vm) return json({ error: "Scout VMs are unavailable" }, 503);
          if (ended(run.status)) return json({ error: `The run has ended (${run.status}): its VM is gone` }, 409);
          if (tail === "screen") {
            const screen = await deps.vm.screen(houseName, name);
            return screen ? json({ ...screen, text: deps.scouts.redact(houseName, name, screen.text) }) : json({ error: "No terminal screen: its VM is not up yet, or its agent has none" }, 409);
          }
          const source = url.searchParams.get("source") ?? "setup";
          if (!isPetLogSource(source)) throw new HouseholdError(`source: ${Object.keys(PET_LOG_SOURCES).join(", ")}`);
          const lines = url.searchParams.get("lines"), after = url.searchParams.get("after");
          const view = await deps.vm.log(houseName, name, source, { ...(lines ? { lines: Number(lines) } : {}), ...(after ? { after } : {}) });
          return view ? json({ ...view, text: deps.scouts.redact(houseName, name, view.text) }) : json({ error: "Its VM is not up yet" }, 409);
        }
        return json({ error: "Not found" }, 404);
      }
      if (area === "scout-limits") {
        if (name) return json({ error: "Not found" }, 404);
        // With its revision (a save gives it back, refused once it changed since: `configParts.scoutLimits`), and the new
        // one after a save.
        const part = configParts.scoutLimits(houseName);
        if (request.method === "GET") return json({ ...scoutLimits(house), revision: deps.config.partRevision(part, config) });
        const { value, revision } = await revised(request, scoutLimitsSchema);
        const saved = await deps.config.setScoutLimits(houseName, value, { seen: { part, revision } }); await deps.apply();
        return json({ ...value, revision: deps.config.partRevision(part, saved) });
      }
      // Size and harness in one save (the settings dialog's, `house scout settings`'s), each over its revision as read:
      // one changed since refuses both, nothing written.
      if (area === "scout-settings") {
        if (name) return json({ error: "Not found" }, 404);
        const given = await body(request, z.strictObject({ limits: z.unknown().optional(), limitsRevision: partRevisionSchema.optional(), agent: z.unknown().optional(), agentRevision: partRevisionSchema.optional() }));
        const parsedLimits = given.limits === undefined ? undefined : scoutLimitsSchema.safeParse(given.limits);
        const parsedAgent = given.agent === undefined ? undefined : scoutAgentSchema.safeParse(given.agent);
        if (parsedLimits && !parsedLimits.success) throw new HouseholdError(z.prettifyError(parsedLimits.error));
        if (parsedAgent && !parsedAgent.success) throw new HouseholdError(z.prettifyError(parsedAgent.error));
        if (!parsedLimits && !parsedAgent) throw new HouseholdError("Give the scouts' size (limits), their harness (agent), or both");
        const limitsPart = configParts.scoutLimits(houseName), agentPart = configParts.scoutAgent(houseName);
        const saved = await deps.config.inOneEdit(async (tx) => {
          let last = config;
          if (parsedLimits) last = await tx.setScoutLimits(houseName, parsedLimits.data, { seen: { part: limitsPart, revision: given.limitsRevision } });
          if (parsedAgent) last = await tx.setScoutAgent(houseName, parsedAgent.data, { seen: { part: agentPart, revision: given.agentRevision } });
          return last;
        });
        await deps.apply();
        const now = saved.houses.find(h => h.name === houseName)!;
        return json({ limits: { ...scoutLimits(now), revision: deps.config.partRevision(limitsPart, saved) }, agent: now.scoutAgent ? { ...now.scoutAgent, revision: deps.config.partRevision(agentPart, saved) } : null });
      }
      if (name) return json({ error: "Not found" }, 404);
      // As the size: its revision with it ("none" for a workspace with none: a save gives that back too).
      const part = configParts.scoutAgent(houseName);
      if (request.method === "GET") return json(house.scoutAgent ? { ...house.scoutAgent, revision: deps.config.partRevision(part, config) } : null);
      const { value, revision } = await revised(request, scoutAgentSchema);
      const saved = await deps.config.setScoutAgent(houseName, value, { seen: { part, revision } }); await deps.apply();
      return json({ ...value, revision: deps.config.partRevision(part, saved) });
    } catch (error) {
      // Any other error is the API's to answer (`failureAnswer`: a ref, its text masked in the log), never its text here.
      if (!(error instanceof HouseholdError || error instanceof OwnerError)) throw error;
      return json({ error: error.message }, error instanceof NotFoundError ? 404 : error instanceof ChangedSince ? 409 : 400);
    }
  });
}
