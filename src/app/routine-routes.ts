import { z } from "zod";
import { HouseholdError, OwnerError } from "../core/errors";
import type { Secret } from "../core/secrets";
import { parseParams, renderTask, ROUTINE_SECRETS_MAX, ROUTINE_TASK_LINES, ROUTINE_TASK_MAX, type Routine, type RoutineRef } from "../core/routines";
import type { ScoutRun } from "../core/scouts";
import { ConfigStore, NotFoundError } from "../infra/config-store";
import type { Routines } from "./routines";
import type { Scouts } from "./scouts";
import type { ScoutEligibility } from "./scout-secret-access";
import { tabled, type RouteEntry, type Router } from "./route-table";

/*
 * The owner's routines (scouts phase 2): one `/api` for the admin and `house routine …` alike. CRUD, rename, drafts
 * (list, show, save, decline), a prefill from a run, and the owner's own start of a routine, which the server resolves
 * (its id, revision and slot values) at submission and records on the run.
 */

export interface RoutineRoutesDeps {
  config: ConfigStore;
  routines: Routines;
  scouts: Pick<Scouts, "list" | "today"> & Partial<Pick<Scouts, "ownerSpawn">>;
  /** Whether scouts may use a workspace secret now (the owner's words): what a render flags. */
  eligible(house: string, name: string, secret: Secret | undefined): ScoutEligibility;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown; try { raw = await request.json(); } catch { throw new HouseholdError("The body must be JSON"); }
  const value = schema.safeParse(raw); if (!value.success) throw new HouseholdError(z.prettifyError(value.error)); return value.data;
}
/** Raw JSON (the routine's own parser is strict, and names what is wrong). */
async function raw(request: Request): Promise<unknown> { try { return await request.json(); } catch { throw new HouseholdError("The body must be JSON"); } }

const expected = z.strictObject({ revision: z.number().int().min(1).optional() });
const renameBody = z.strictObject({ name: z.string(), revision: z.number().int().min(1).optional() });
const renderBody = z.strictObject({ params: z.record(z.string(), z.unknown()).optional() });
/** The owner's start of a routine: its slot values, and what the owner's own start takes besides; `secrets` replaces the routine's. */
const startBody = z.strictObject({
  params: z.record(z.string(), z.unknown()).optional(), revision: z.number().int().min(1).optional(),
  values: z.record(z.string(), z.string()).optional(), secrets: z.array(z.string()).max(16).optional(),
  pet: z.string().optional(), place: z.string().optional(), placement: z.enum(["same", "thread"]).optional(), cpus: z.number().optional(), memoryMiB: z.number().optional(),
});

const under = (path: string) => new RegExp(`^/api/houses/[^/]+/${path}$`);
const ONE = "[^/]+";
/** Every route the routine router answers, one concrete route each (`tabled`). */
export const ROUTINE_ROUTES: readonly RouteEntry[] = ([
  ["GET", "routines"], ["POST", "routines"], ["GET", `routines/${ONE}`], ["PUT", `routines/${ONE}`], ["DELETE", `routines/${ONE}`],
  ["POST", `routines/${ONE}/rename`], ["POST", `routines/${ONE}/render`], ["POST", `routines/${ONE}/start`],
  ["GET", "routine-drafts"], ["GET", `routine-drafts/${ONE}`], ["POST", `routine-drafts/${ONE}/save`], ["DELETE", `routine-drafts/${ONE}`],
  ["GET", `scout-runs/${ONE}/routine-prefill`],
] as const).map(([method, path]) => ({ method, pattern: under(path) }));

/**
 * A routine rendered for the owner's own start, with slot values `params`: the request as the server would make it,
 * what the owner reads before Start. `botProblem`: the rendered task is longer than a bot's run takes (its human's own
 * start takes it, a bot's `routine_run` would be refused).
 */
function rendered(house: string, routine: Routine, params: unknown, today: string, secretsOf: (name: string) => ScoutEligibility) {
  const task = renderTask(routine.task, parseParams(routine.params, params, today));
  const problems = routine.secrets.flatMap((name) => { const verdict = secretsOf(name); return verdict.ok ? [] : [verdict.reason]; });
  const tooLong = task.length > ROUTINE_TASK_MAX || task.split("\n").length > ROUTINE_TASK_LINES;
  return { house, routine: { id: routine.id, name: routine.name, revision: routine.revision } satisfies RoutineRef, task, network: routine.network, secrets: routine.secrets, placement: routine.placement, ...(routine.size ? { size: routine.size } : {}),
    ...(problems.length ? { secretProblems: problems } : {}), ...(tooLong ? { botProblem: `rendered, the task is longer than a bot's run takes (${ROUTINE_TASK_LINES} lines, ${ROUTINE_TASK_MAX} characters): your own start takes it, a bot's would be refused` } : {}) };
}

/**
 * What the owner's "Save as routine" starts from, for run `run`: its task, network, secret names, where it reported and
 * its size, as a form to finish (name, title, purpose, slots). What can't be a routine's is left out and said.
 */
export function prefill(run: ScoutRun): { form: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  let network: "open" | string[] | undefined;
  if (run.network?.mode === "open") network = "open";
  else if (run.network?.mode === "limited" && run.network.entries.length) network = [...run.network.entries];
  else notes.push(run.network?.mode === "all-ports" ? "Its network opened every port, which only your own start may: choose the open internet or its hosts." : "It has no network recorded (a run from before v0.29): choose one.");
  let secrets = run.secretNames ?? [];
  if (secrets.length > ROUTINE_SECRETS_MAX) { notes.push(`It used ${secrets.length} secrets; a routine names at most ${ROUTINE_SECRETS_MAX}: choose them.`); secrets = []; }
  if (run.task.length > ROUTINE_TASK_MAX || run.task.split("\n").length > ROUTINE_TASK_LINES) notes.push(`Its task is longer than a routine's (${ROUTINE_TASK_LINES} lines, ${ROUTINE_TASK_MAX} characters): shorten it.`);
  if (/[{}]/.test(run.task)) notes.push("Its task has braces: in a routine they stand only around a slot's name, as {date}.");
  if (run.values?.length) notes.push("Its data is not copied: a bot passes data with each run.");
  return { form: { task: run.task, ...(network ? { network } : {}), secrets: [...secrets], report: run.byOwner ? "owner" : run.report, placement: run.placement ?? "thread", size: { ...run.definition.resources }, ...(run.byOwner ? {} : { bots: [run.parent] }) }, notes };
}

/** Mounted behind the owner authentication (and on the owner's private CLI socket); gated by `ROUTINE_ROUTES`. */
export function routineRoutes(deps: RoutineRoutesDeps): Router & { routes: readonly RouteEntry[] } {
  return tabled(ROUTINE_ROUTES, async (request) => {
    const url = new URL(request.url);
    try {
      const match = /^\/api\/houses\/([^/]+)\/(routines|routine-drafts|scout-runs)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(url.pathname);
      if (!match) return undefined;
      const houseName = decodeURIComponent(match[1]!), area = match[2]!, name = match[3] && decodeURIComponent(match[3]), tail = match[4] ?? "";
      const config = await deps.config.load(), house = config.houses.find((each) => each.name === houseName);
      if (!house) throw new NotFoundError("Unknown workspace");
      const { routines } = deps;
      const eligible = (secret: string) => deps.eligible(houseName, secret, (house.secrets ?? []).find((each) => each.name === secret));
      const runs = () => deps.scouts.list(houseName);
      const stats = (routine: Routine) => {
        const mine = runs().filter((run) => run.fromRoutine?.id === routine.id);
        const last = mine.reduce<number | undefined>((most, run) => Math.max(most ?? 0, run.createdAt), undefined);
        return { runs: mine.length, ...(last ? { lastRun: new Date(last).toISOString() } : {}) };
      };
      const view = (routine: Routine) => ({ ...routines.view(houseName, routine), ...stats(routine), ...(routine.secrets.some((secret) => !eligible(secret).ok) ? { secretProblems: routine.secrets.flatMap((secret) => { const verdict = eligible(secret); return verdict.ok ? [] : [verdict.reason]; }) } : {}) });
      const found = (routineName: string) => { const routine = routines.get(houseName, routineName); if (!routine) throw new NotFoundError(`no routine named ${routineName}`); return routine; };

      if (area === "scout-runs") {
        // Save as routine on a run's page: the run as a form to finish (never written here).
        const run = runs().find((each) => each.id === name);
        if (!run || tail !== "routine-prefill") throw new NotFoundError("Unknown scout run");
        return json(prefill(run));
      }
      if (area === "routine-drafts") {
        if (!name) return json(routines.drafts(houseName).map((draft) => routines.draftView(houseName, draft)));
        const draft = routines.draft(houseName, name);
        if (!tail && request.method === "GET") { if (!draft) throw new NotFoundError("no such routine draft"); return json(routines.draftView(houseName, draft)); }
        if (!tail && request.method === "DELETE") { routines.decline(houseName, name); return json({ ok: true }); }
        if (tail === "save") return json(view(routines.save(houseName, name)), 201);
        return json({ error: "Not found" }, 404);
      }
      if (!routines.readable(houseName)) throw new HouseholdError(`The routines of workspace ${houseName} can't be read: nothing is offered from them, and the record is kept as it is`);
      if (!name) {
        if (request.method === "GET") return json(routines.entries(houseName).map(view));
        return json(view(await routines.create(houseName, await raw(request))), 201);
      }
      if (!tail && request.method === "GET") return json(view(found(name)));
      if (!tail && request.method === "PUT") {
        const given = await raw(request);
        const { revision, ...form } = (given && typeof given === "object" && !Array.isArray(given) ? given : {}) as Record<string, unknown>;
        if (revision !== undefined && (typeof revision !== "number" || !Number.isInteger(revision))) throw new HouseholdError("revision: the revision you edited");
        return json(view(await routines.update(houseName, name, form, revision === undefined ? undefined : { revision: revision as number })));
      }
      if (!tail && request.method === "DELETE") {
        const revision = url.searchParams.get("revision");
        routines.remove(houseName, name, revision ? expected.parse({ revision: Number(revision) }) : undefined);
        return json({ ok: true });
      }
      if (tail === "rename") { const given = await body(request, renameBody); return json(view(await routines.rename(houseName, name, given.name, given.revision === undefined ? undefined : { revision: given.revision }))); }
      if (tail === "render") { const given = await body(request, renderBody); return json(rendered(houseName, found(name), given.params ?? {}, deps.scouts.today(), eligible)); }
      if (tail === "start") {
        // Resolved here, at submission: the routine as it is now (at the revision the owner looked at, if given), its
        // slot values parsed and the task rendered by the server; the run records which routine and revision.
        if (!deps.scouts.ownerSpawn) return json({ error: "Scouts are unavailable" }, 503);
        const given = await body(request, startBody);
        const routine = found(name);
        if (given.revision !== undefined && given.revision !== routine.revision) throw new HouseholdError(`routine ${routine.name} changed since (revision ${routine.revision} now, not ${given.revision}): look at it again before you start it`);
        const task = renderTask(routine.task, parseParams(routine.params, given.params ?? {}, deps.scouts.today()));
        const started = await deps.scouts.ownerSpawn(houseName, {
          task, network: structuredClone(routine.network), secrets: given.secrets ?? [...routine.secrets], values: given.values, pet: given.pet, place: given.place,
          placement: given.placement ?? routine.placement, cpus: given.cpus ?? routine.size?.cpus, memoryMiB: given.memoryMiB ?? routine.size?.memoryMiB,
        }, { id: routine.id, name: routine.name, revision: routine.revision });
        return json({ ...started, routine: { id: routine.id, name: routine.name, revision: routine.revision } }, 201);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (!(error instanceof HouseholdError || error instanceof OwnerError)) throw error;
      return json({ error: error.message }, error instanceof NotFoundError ? 404 : 400);
    }
  });
}
