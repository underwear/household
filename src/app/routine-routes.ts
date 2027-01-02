import { z } from "zod";
import { HouseholdError, OwnerError } from "../core/errors";
import type { Secret } from "../core/secrets";
import { parseParams, renderTask, ROUTINE_SECRETS_MAX, ROUTINE_TASK_LINES, ROUTINE_TASK_MAX, type Routine, type RoutineRef } from "../core/routines";
import type { ScoutRun } from "../core/scouts";
import { ConfigStore, NotFoundError } from "../infra/config-store";
import type { Expected, Routines } from "./routines";
import { previewTask, type Scouts } from "./scouts";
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
  scouts: Pick<Scouts, "list" | "today"> & Partial<Pick<Scouts, "ownerSpawn" | "routineDestination">>;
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

const revisionOf = z.number().int().min(1);
const renameBody = z.strictObject({ name: z.string(), id: z.string().optional(), revision: revisionOf.optional() });
/** A preview of the owner's start: slot values, the data it would pass (masked in what comes back, never echoed), the bot. */
const renderBody = z.strictObject({ params: z.record(z.string(), z.unknown()).optional(), values: z.record(z.string(), z.string()).optional(), pet: z.string().optional() });
/**
 * The owner's start of a routine, bound to what they looked at: its id and revision (a routine made again under the
 * name is another one) and the private place it would work in; its slot values and data, the bot it opens beside.
 * `secrets`, `cpus`, `memoryMiB` change what the routine would ask: such a start is the owner's own manual run, not
 * the routine's (still in the private place). No place of its own: a routine's scout works privately.
 */
const startBody = z.strictObject({
  id: z.string(), revision: revisionOf, destination: z.string(), params: z.record(z.string(), z.unknown()).optional(),
  values: z.record(z.string(), z.string()).optional(), secrets: z.array(z.string()).max(16).optional(),
  pet: z.string().optional(), cpus: z.number().optional(), memoryMiB: z.number().optional(),
});
/** `?id=…&revision=…` of a guarded delete, in words when wrong. */
function guardOf(url: URL): Expected | undefined {
  const id = url.searchParams.get("id") ?? undefined, revision = url.searchParams.get("revision") ?? undefined;
  if (revision !== undefined && !/^[1-9][0-9]*$/.test(revision)) throw new HouseholdError("revision: the revision you looked at, a whole number");
  if (id === undefined && revision === undefined) return undefined;
  return { ...(id !== undefined ? { id } : {}), ...(revision !== undefined ? { revision: Number(revision) } : {}) };
}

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
function rendered(house: string, routine: Routine, params: unknown, values: Record<string, string>, today: string, secretsOf: (name: string) => ScoutEligibility) {
  // The one rendering: hidden characters out, the data masked anywhere in it, as the run itself makes it (`maskedTask`).
  const { task, taskMasked, hidden, botTooLong } = previewTask(renderTask(routine.task, parseParams(routine.params, params, today)), values);
  const problems = routine.secrets.flatMap((name) => { const verdict = secretsOf(name); return verdict.ok ? [] : [verdict.reason]; });
  // Spawn's own measure, on the task before any value is masked in it (what a bot's run would be refused for).
  const tooLong = botTooLong;
  return { house, routine: { id: routine.id, name: routine.name, revision: routine.revision } satisfies RoutineRef, task, ...(taskMasked ? { masked: true } : {}), ...(hidden ? { hidden } : {}), network: routine.network, secrets: routine.secrets, placement: routine.placement, ...(routine.size ? { size: routine.size } : {}),
    ...(problems.length ? { secretProblems: problems } : {}), ...(tooLong ? { botProblem: `rendered, the task is longer than a bot's run takes (${ROUTINE_TASK_LINES} lines, ${ROUTINE_TASK_MAX} characters): your own start takes it, a bot's would be refused` } : {}) };
}

/**
 * What the owner's "Save as routine" starts from, for run `run`: its task, network, secret names, where it reported and
 * its size, as a form to finish (name, title, purpose, slots). What can't be a routine's is left out and said.
 */
export function prefill(run: ScoutRun, live?: (pet: string) => string | undefined): { form: Record<string, unknown>; notes: string[] } {
  const notes: string[] = [];
  // Its bot is offered only while it is the very bot that ran it (its incarnation then and now): a bot made again under
  // its name, or one that can't be told, is left off, and the owner chooses who may use the routine.
  const sameBot = !run.byOwner && run.parentIncarnation !== undefined && live?.(run.parent) === run.parentIncarnation;
  if (run.byOwner) notes.push("You started that run yourself: choose which bots may use the routine.");
  else if (!sameBot) notes.push(`Bot ${run.parent} is not the one that ran it any more (deleted and made again, turned off, or from before bots were told apart): it is not listed; choose which bots may use the routine.`);
  let network: "open" | string[] | undefined;
  if (run.network?.mode === "open") network = "open";
  else if (run.network?.mode === "limited" && run.network.entries.length) network = [...run.network.entries];
  else notes.push(run.network?.mode === "all-ports" ? "Its network opened every port, which only your own start may: choose the open internet or its hosts." : "It has no network recorded (a run from before v0.29): choose one.");
  let secrets = run.secretNames ?? [];
  if (secrets.length > ROUTINE_SECRETS_MAX) { notes.push(`It used ${secrets.length} secrets; a routine names at most ${ROUTINE_SECRETS_MAX}: choose them.`); secrets = []; }
  if (run.task.length > ROUTINE_TASK_MAX || run.task.split("\n").length > ROUTINE_TASK_LINES) notes.push(`Its task is longer than a routine's (${ROUTINE_TASK_LINES} lines, ${ROUTINE_TASK_MAX} characters): shorten it.`);
  if (/[{}]/.test(run.task)) notes.push("Its task has braces: in a routine they stand only around a slot's name, as {date}.");
  if (run.values?.length) notes.push("Its data is not copied: a bot passes data with each run.");
  return { form: { task: run.task, ...(network ? { network } : {}), secrets: [...secrets], report: run.byOwner ? "owner" : run.report, placement: run.placement ?? "thread", size: { ...run.definition.resources }, bots: sameBot ? [run.parent] : [] }, notes };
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
      // The secrets scouts may not use now, each with what to do (`secretProblems`) and by name (`unavailableSecrets`, in
      // the same order): the owner's list names them short, the fix a step away.
      const view = (routine: Routine) => {
        const problems = routine.secrets.flatMap((secret) => { const verdict = eligible(secret); return verdict.ok ? [] : [{ secret, reason: verdict.reason }]; });
        return { ...routines.view(houseName, routine), ...stats(routine), ...(problems.length ? { secretProblems: problems.map((each) => each.reason), unavailableSecrets: problems.map((each) => each.secret) } : {}) };
      };
      const found = (routineName: string) => { const routine = routines.get(houseName, routineName); if (!routine) throw new NotFoundError(`no routine named ${routineName}`); return routine; };

      if (area === "scout-runs") {
        // Save as routine on a run's page: the run as a form to finish (never written here).
        const run = runs().find((each) => each.id === name);
        if (!run || tail !== "routine-prefill") throw new NotFoundError("Unknown scout run");
        return json(prefill(run, (pet) => routines.liveIncarnation(houseName, pet)));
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
        const { revision, id, ...form } = (given && typeof given === "object" && !Array.isArray(given) ? given : {}) as Record<string, unknown>;
        if (revision !== undefined && (typeof revision !== "number" || !Number.isInteger(revision))) throw new HouseholdError("revision: the revision you edited");
        if (id !== undefined && typeof id !== "string") throw new HouseholdError("id: the routine you edited");
        return json(view(await routines.update(houseName, name, form, revision === undefined && id === undefined ? undefined : { ...(id !== undefined ? { id: id as string } : {}), ...(revision !== undefined ? { revision: revision as number } : {}) })));
      }
      if (!tail && request.method === "DELETE") {
        routines.remove(houseName, name, guardOf(url));
        return json({ ok: true });
      }
      if (tail === "rename") { const given = await body(request, renameBody); return json(view(await routines.rename(houseName, name, given.name, given.revision === undefined && given.id === undefined ? undefined : { ...(given.id !== undefined ? { id: given.id } : {}), ...(given.revision !== undefined ? { revision: given.revision } : {}) }))); }
      if (tail === "render") {
        // What the owner reads before Start: the request as the server makes it, where it would work (the bot's private
        // place), what it is bound to. Data goes in masked, never back.
        const given = await body(request, renderBody);
        const destination = await deps.scouts.routineDestination?.(houseName, given.pet).catch((error: unknown) => ({ problem: error instanceof Error ? error.message : "no private place" }));
        return json({ ...rendered(houseName, found(name), given.params ?? {}, given.values ?? {}, deps.scouts.today(), eligible), ...(destination ? { destination } : {}) });
      }
      if (tail === "start") {
        // Resolved here, at submission: the routine by the id and revision the owner looked at (never another one under
        // its name), its slot values parsed and the task rendered by the server, in the private place they were shown.
        if (!deps.scouts.ownerSpawn || !deps.scouts.routineDestination) return json({ error: "Scouts are unavailable" }, 503);
        const given = await body(request, startBody);
        const routine = found(name);
        if (routine.id !== given.id) throw new HouseholdError(`routine ${routine.name} is not the one you looked at (it was deleted and made again since): look at it again before you start it`);
        if (given.revision !== routine.revision) throw new HouseholdError(`routine ${routine.name} changed since (revision ${routine.revision} now, not ${given.revision}): look at it again before you start it`);
        const destination = await deps.scouts.routineDestination(houseName, given.pet);
        if (given.destination !== destination.publicOrigin) throw new HouseholdError(`where it would work changed since you looked (now ${destination.place}): look at it again before you start it`);
        const task = renderTask(routine.task, parseParams(routine.params, given.params ?? {}, deps.scouts.today()));
        const secrets = given.secrets ?? [...routine.secrets];
        const cpus = given.cpus ?? routine.size?.cpus, memoryMiB = given.memoryMiB ?? routine.size?.memoryMiB;
        // Its secrets or size changed: the owner's own manual run of that task, not the routine's (no provenance).
        const manual = JSON.stringify([...secrets].sort()) !== JSON.stringify([...routine.secrets].sort()) || cpus !== routine.size?.cpus || memoryMiB !== routine.size?.memoryMiB;
        const ref = { id: routine.id, name: routine.name, revision: routine.revision };
        // Bound to the place previewed all the way into the run: a spawn that finds another private place refuses.
        const started = await deps.scouts.ownerSpawn(houseName, { task, network: structuredClone(routine.network), secrets, values: given.values, pet: destination.bot, placement: routine.placement, cpus, memoryMiB }, manual ? undefined : ref, true, given.destination);
        return json({ ...started, destination, ...(manual ? { manual: true } : { routine: ref }) }, 201);
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      if (!(error instanceof HouseholdError || error instanceof OwnerError)) throw error;
      return json({ error: error.message }, error instanceof NotFoundError ? 404 : 400);
    }
  });
}
