import { createHash } from "node:crypto";
import { z } from "zod";
import { HouseholdError, OwnerError } from "../core/errors";
import { blueprintNetwork, capabilityKind, scoutLimits, scoutNetwork, scoutProblems, blueprintCapabilities, routineBlocker, type CapabilityDefinition, type ScoutDefinition } from "../core/scouts";
import { formatAllowEntry } from "../core/network-policy";
import { CAPABILITY_TEMPLATES } from "../builtin-capabilities";
import { capabilityDefinitionSchema, scoutAgentSchema, scoutDefinitionSchema, scoutLimitsSchema } from "../infra/config-schema";
import { ConfigStore, NotFoundError, ScoutRevisionError, capabilityDefinitionInput, scoutDefinitionInput } from "../infra/config-store";
import { isReservedSkillPath, SkillFileError } from "../infra/house-skills";
import type { ScoutStorage } from "../infra/scout-storage";
import type { Capabilities } from "./capabilities";
import type { CapabilityTests } from "./capability-test";
import { isPetLogSource, PET_LOG_SOURCES, type PetLogSource, type PetLogView } from "./pet-logs";
import type { Scouts } from "./scouts";
import type { ScoutRun } from "../core/scouts";
import { AppliedNotLiveError, type ScoutDrafts } from "./scout-drafts";
import { tabled, type RouteEntry, type Router } from "./route-table";

export interface ScoutRoutesDeps {
  config: ConfigStore;
  storage: ScoutStorage;
  /** `redact`: what of a run's VM goes out (its log, its screen) with the values that went into it masked. */
  scouts: Pick<Scouts, "list" | "cancel" | "redact"> & Partial<Pick<Scouts, "ownerSpawn">>;
  /** A run's VM, while it runs: a log inside it (as a pet's), and its agent's terminal screen (agents with one). */
  vm?: {
    log(house: string, run: string, source: PetLogSource, read: { lines?: number; after?: string }): Promise<PetLogView | undefined>;
    screen(house: string, run: string): Promise<{ text: string } | undefined>;
  };
  capabilities: Capabilities;
  /** Scouts bots proposed (`scout_draft`), for the owner to review, apply or discard. */
  drafts?: ScoutDrafts;
  tests?: CapabilityTests;
  apply(): Promise<unknown>;
  /** Secrets changed: the gateway takes them at once. */
  applySecrets(): Promise<unknown>;
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const document = (content: string) => ({ content, revision: createHash("sha256").update(content).digest("hex") });
const runView = (run: ScoutRun) => ({ id: run.id, scout: run.scout, ...(run.blueprint ? { blueprint: run.blueprint } : {}), ...(run.number ? { number: run.number } : {}), ...(run.byOwner ? { byOwner: true } : {}), ...(run.routine ? { routine: true } : {}),
  capabilities: run.capabilities.map(c => c.name), parent: run.parent, task: run.task, status: run.status, steps: run.steps,
  ...(run.startedAt ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
  ...(run.endedAt ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
  ...(run.outcome ? { outcome: run.outcome } : {}), ...(run.reportText ? { report: run.reportText } : {}), ...(run.setupFailure ? { setupFailure: run.setupFailure } : {}),
});
async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown; try { raw = await request.json(); } catch { throw new HouseholdError("The body must be JSON"); }
  const value = schema.safeParse(raw); if (!value.success) throw new HouseholdError(z.prettifyError(value.error)); return value.data;
}
/** A body that may be left out (the CLI sends none when there is nothing to say): `{}` then. */
async function optionalBody<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
  const text = await request.text();
  let raw: unknown = {}; if (text.trim()) try { raw = JSON.parse(text); } catch { throw new HouseholdError("The body must be JSON"); }
  const value = schema.safeParse(raw); if (!value.success) throw new HouseholdError(z.prettifyError(value.error)); return value.data;
}
const fileBody = z.strictObject({ path: z.string(), content: z.string().max(24 * 1024 * 1024), revision: z.string().nullable() });
const ended = (status: string) => ["done", "failed", "cancelled"].includes(status);
const keyBody = z.strictObject({
  secret: z.string(), value: z.string().min(1).max(4096), hosts: z.array(z.string()).min(1).max(20),
  via: z.enum(["gateway", "vm"]), env: z.string(), header: z.string().nullish(),
});

/** Lowercase first: a phrase that goes on after a colon. */
const phrase = (text: string) => `${text[0]!.toLowerCase()}${text.slice(1)}`;
/**
 * What the config would refuse, said for the owner before anything is saved: a routine scout that would reach the
 * open internet or a wildcard host. `capability`: the change is to that capability, not to the scout itself.
 */
function assertRoutine(scouts: readonly ScoutDefinition[], capabilities: readonly CapabilityDefinition[], capability?: string) {
  for (const scout of scouts) {
    if (!scout.routine?.length) continue;
    const blocker = routineBlocker(blueprintNetwork(scout, capabilities));
    if (!blocker) continue;
    const title = scout.title ?? scout.name, bots = scout.routine.join(", ");
    throw new HouseholdError(capability
      ? `${capability} backs routine scout ${title} (run without asking by ${bots}). With this change it ${phrase(blocker)}. Untick its bots first.`
      : `${blocker}, so ${title} cannot run without asking. Untick its bots (${bots}), or limit its network to exact hosts.`);
  }
}

const under = (path: string) => new RegExp(`^/api/houses/[^/]+/${path}$`);
const ONE = "[^/]+";
/**
 * Every route the scout router answers (`tabled`: a request none matches never reaches it), one concrete route
 * (method and path) each, never an alternation: a scan counts a route covered only by a request of that route.
 */
export const SCOUT_ROUTES: readonly RouteEntry[] = ([
  ["GET", "scout-runs"], ["GET", `scout-runs/${ONE}`], ["DELETE", `scout-runs/${ONE}`], ["GET", `scout-runs/${ONE}/logs`], ["GET", `scout-runs/${ONE}/screen`],
  ["GET", "scout-limits"], ["PUT", "scout-limits"], ["GET", "scout-agent"], ["PUT", "scout-agent"],
  ["GET", "scout-drafts"], ["GET", `scout-drafts/${ONE}`], ["POST", `scout-drafts/${ONE}/apply`], ["DELETE", `scout-drafts/${ONE}`],
  ["GET", "capability-templates"],
  ["GET", "capability-drafts"], ["POST", `capability-drafts/${ONE}/apply`], ["DELETE", `capability-drafts/${ONE}`],
  ["GET", "capabilities"], ["POST", "capabilities"], ["GET", `capabilities/${ONE}`], ["PUT", `capabilities/${ONE}`], ["DELETE", `capabilities/${ONE}`],
  ["POST", `capabilities/${ONE}/restore`], ["POST", `capabilities/${ONE}/duplicate`], ["POST", `capabilities/${ONE}/test`], ["POST", `capabilities/${ONE}/keys`],
  ["DELETE", `capabilities/${ONE}/keys/${ONE}`],
  ["GET", `capabilities/${ONE}/skills`], ["GET", `capabilities/${ONE}/skills/file`], ["PUT", `capabilities/${ONE}/skills/file`], ["DELETE", `capabilities/${ONE}/skills/file`],
  ["GET", "scouts"], ["POST", "scouts"], ["GET", `scouts/${ONE}`], ["PATCH", `scouts/${ONE}`], ["DELETE", `scouts/${ONE}`],
  ["POST", `scouts/${ONE}/runs`], ["POST", `scouts/${ONE}/own`], ["GET", `scouts/${ONE}/instructions`], ["PUT", `scouts/${ONE}/instructions`],
] as const).map(([method, path]) => ({ method, pattern: under(path) }));

/** Mounted behind the existing owner authentication (and on the owner's private CLI socket); gated by `SCOUT_ROUTES`. */
export function scoutRoutes(deps: ScoutRoutesDeps): Router & { routes: readonly RouteEntry[] } {
  return tabled(SCOUT_ROUTES, async request => {
    const url = new URL(request.url), match = /^\/api\/houses\/([^/]+)\/(scouts|scout-runs|scout-limits|scout-agent|scout-drafts|capabilities|capability-drafts|capability-templates)(?:\/([^/]+))?(?:\/(.*))?$/.exec(url.pathname);
    if (!match) return undefined;
    try {
      const houseName = decodeURIComponent(match[1]!), area = match[2]!, name = match[3] && decodeURIComponent(match[3]), tail = match[4] ?? "";
      const config = await deps.config.load(), house = config.houses.find(h => h.name === houseName);
      if (!house) throw new NotFoundError("Unknown workspace");
      const runs = () => deps.scouts.list(houseName);
      const capabilities = house.capabilities ?? [];
      const envOf = (secret: string) => (house.secrets ?? []).find(item => item.name === secret)?.env;
      const capabilityView = (capability: CapabilityDefinition) => ({
        ...capabilityDefinitionInput(capability), kind: capabilityKind(capability),
        ...(capability.owner ? { ownerTitle: (house.scouts ?? []).find(scout => scout.name === capability.owner)?.title ?? capability.owner } : {}),
        usedBy: capability.owner ? [capability.owner] : (house.scouts ?? []).filter(scout => scout.capabilities.includes(capability.name)).map(scout => scout.name),
        keyVariables: capability.keys.map(key => ({ secret: key.secret, via: key.via, env: key.via === "vm" ? key.env : envOf(key.secret) ?? "" })),
        lastTest: deps.tests?.last(houseName, capability.name) ?? null, testing: deps.tests?.busy(houseName, capability.name) ?? false,
        // Routine scouts it backs: a change to it reaches runs nobody approves one by one.
        routineScouts: (house.scouts ?? []).filter(scout => scout.routine?.length && (capability.owner === scout.name || scout.capabilities.includes(capability.name))).map(scout => ({ name: scout.name, title: scout.title ?? scout.name, bots: scout.routine! })),
        revisions: deps.capabilities.history(houseName, capability.name).length,
      });
      // Routine bots are bots of this workspace, said plainly (the config would refuse them less readably).
      const assertBots = (scout: ScoutDefinition) => { for (const bot of scout.routine ?? []) if (!house.pets.some(pet => pet.name === bot)) throw new HouseholdError(`${bot} is not a bot of this workspace`); };
      const draftView = (draft: ReturnType<Capabilities["drafts"]>[number]) => ({ ...draft, definition: capabilityDefinitionInput(draft.definition) });
      // Bots' drafts waiting for review, as a list shows them: who, new or a change, when, stale, asking for routine.
      const draftsWaiting = async () => (await deps.drafts?.views(houseName) ?? []).map(draft => ({ id: draft.id, scout: draft.scout, pet: draft.pet, petTitle: draft.petTitle, at: draft.at, change: draft.change, stale: draft.stale, wantsRoutine: draft.wantsRoutine }));
      const scoutView = (scout: NonNullable<typeof house.scouts>[number]) => {
        const names = blueprintCapabilities(scout, capabilities), network = scoutNetwork({ capabilities: names, workspace: scout.workspace }, capabilities);
        const own = capabilities.find(c => c.owner === scout.name);
        return { ...scout, own: own ? capabilityView(own) : null, network: { open: network.open, allow: network.allow.map(formatAllowEntry), limitedBy: network.limitedBy },
          keysInVm: capabilities.filter(c => names.includes(c.name)).flatMap(c => c.keys.filter(k => k.via === "vm").map(k => ({ capability: c.name, env: k.via === "vm" ? k.env : "" }))),
          problems: scoutProblems({ capabilities: names }, capabilities, envOf),
          // Why its bots cannot run it without asking (open network, a wildcard host); null when they can.
          routineBlocker: routineBlocker(network) ?? null };
      };

      if (area === "scout-runs") {
        if (!name) return request.method === "GET" ? json(runs().map(runView)) : json({ error: "Not found" }, 404);
        const run = runs().find(r => r.id === name);
        if (!run) throw new NotFoundError("Unknown scout run");
        if (!tail && request.method === "GET") {
          return json({ ...runView(run), createdAt: new Date(run.createdAt).toISOString(), ...(run.runtime ? { runtime: run.runtime } : {}),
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
        if (request.method === "GET") return json(scoutLimits(house));
        if (request.method !== "PUT") return json({ error: "Not found" }, 404);
        const value = await body(request, scoutLimitsSchema);
        await deps.config.setScoutLimits(houseName, value); await deps.apply(); return json(value);
      }
      if (area === "scout-agent") {
        if (name) return json({ error: "Not found" }, 404);
        if (request.method === "GET") return json(house.scoutAgent ?? null);
        if (request.method !== "PUT") return json({ error: "Not found" }, 404);
        const value = await body(request, scoutAgentSchema);
        await deps.config.setScoutAgent(houseName, value); await deps.apply(); return json(value);
      }
      if (area === "scout-drafts") {
        if (!deps.drafts) return json({ error: "Scout drafts are unavailable" }, 503);
        if (!name) return request.method === "GET" ? json(await deps.drafts.views(houseName)) : json({ error: "Not found" }, 404);
        if (!tail && request.method === "GET") return json(await deps.drafts.view(houseName, name));
        if (tail === "apply" && request.method === "POST") {
          // Who runs it without asking is the owner's, said here; none said, every run asks (whatever it did before).
          // `keys`: the keys in its VM a change puts at stake (keep, or drop its own setup's); `force`: a draft its scout outran.
          const value = await optionalBody(request, z.strictObject({ routine: z.array(z.string()).max(64).optional(), keys: z.enum(["keep", "drop"]).optional(), force: z.boolean().optional(), reviewed: z.string().max(64).optional() }));
          // An apply is a decision on what the review showed: it comes with that review's fingerprint, or not at all.
          if (!value.reviewed) throw new HouseholdError("reviewed: send the fingerprint of the draft view you decided on (house scout draft show prints it), so that your decision holds only for what you saw");
          // The same checks as the owner's own edit of a scout (PATCH below), said for the owner; the config checks it all again.
          return json(await deps.drafts.apply(houseName, name, value, ({ definition, capabilities: after }) => {
            const problems = scoutProblems({ capabilities: blueprintCapabilities(definition, after) }, after, envOf); if (problems.length) throw new HouseholdError(problems.join("; "));
            assertRoutine([definition], after); assertBots(definition);
          }));
        }
        if (!tail && request.method === "DELETE") { await deps.drafts.discard(houseName, name); return json({ ok: true }); }
        return json({ error: "Not found" }, 404);
      }
      if (area === "capability-templates") {
        if (request.method !== "GET" || name) return json({ error: "Not found" }, 404);
        return json(CAPABILITY_TEMPLATES.map(({ installHosts, ...template }) => ({ ...template, network: { any: template.network.any, allow: template.network.allow.map(formatAllowEntry) }, ...(installHosts?.length ? { installHosts: installHosts.map(formatAllowEntry) } : {}) })));
      }
      if (area === "capability-drafts") {
        if (!name) return request.method === "GET" ? json(deps.capabilities.drafts(houseName).map(draftView)) : json({ error: "Not found" }, 404);
        if (tail === "apply" && request.method === "POST") {
          const draft = deps.capabilities.drafts(houseName).find(d => d.id === name);
          if (draft && capabilities.some(c => c.name === draft.capability)) assertRoutine(house.scouts ?? [], capabilities.map(c => c.name === draft.capability ? { ...c, network: draft.definition.network } : c), draft.capability);
          return json(await deps.capabilities.applyDraft(houseName, name));
        }
        if (!tail && request.method === "DELETE") { deps.capabilities.discard(houseName, name); return json({ ok: true }); }
        return json({ error: "Not found" }, 404);
      }
      if (area === "capabilities") {
        if (!name) {
          if (request.method === "GET") return json({ capabilities: capabilities.filter(c => !c.owner).map(capabilityView), drafts: deps.capabilities.drafts(houseName).map(draftView) });
          if (request.method === "POST") { const value = await body(request, capabilityDefinitionSchema); if (capabilities.some(c => c.name === value.name)) throw new HouseholdError(`A capability named ${value.name} already exists`); const { owner: _owner, ...shared } = value; return json(await deps.capabilities.save(houseName, { ...shared, keys: [] }), 201); }
          return json({ error: "Not found" }, 404);
        }
        const capability = capabilities.find(c => c.name === name);
        if (!capability) throw new NotFoundError("Unknown capability");
        if (!tail) {
          if (request.method === "GET") return json({ capability: capabilityView(capability), history: deps.capabilities.history(houseName, name).map(revision => ({ ...revision, definition: capabilityDefinitionInput(revision.definition) })).reverse(), drafts: deps.capabilities.drafts(houseName).filter(d => d.capability === name).map(draftView) });
          if (request.method === "PUT") {
            const value = await body(request, capabilityDefinitionSchema);
            if (value.name !== name) throw new HouseholdError("A capability's name cannot be changed");
            // Keys are added and removed on their own (they create and remove secrets), its blueprint is fixed: a save keeps both.
            const { owner: _owner, ...fields } = value;
            assertRoutine(house.scouts ?? [], capabilities.map(c => c.name === name ? { ...c, network: value.network } : c), name);
            return json(await deps.capabilities.save(houseName, { ...fields, keys: capability.keys, ...(capability.owner ? { owner: capability.owner } : {}) }));
          }
          if (request.method === "DELETE") {
            await deps.capabilities.remove(houseName, name); await deps.storage.removeCapability(houseName, name); deps.tests?.forget(houseName, name);
            return json({ ok: true });
          }
        }
        if (tail === "restore" && request.method === "POST") {
          const value = await body(request, z.strictObject({ rev: z.number().int().min(1) }));
          const revision = deps.capabilities.history(houseName, name).find(r => r.rev === value.rev);
          if (revision) assertRoutine(house.scouts ?? [], capabilities.map(c => c.name === name ? { ...c, network: revision.definition.network } : c), name);
          return json(await deps.capabilities.restore(houseName, name, value.rev));
        }
        if (tail === "duplicate" && request.method === "POST" && !capability.owner) { const value = await body(request, z.strictObject({ as: z.string() })); return json(await deps.capabilities.duplicate(houseName, name, value.as), 201); }
        if (tail === "test" && request.method === "POST") {
          if (!deps.tests) return json({ error: "Tests are unavailable" }, 503);
          return json(await deps.tests.run(houseName, capability));
        }
        if (tail === "keys" && request.method === "POST") {
          const value = await body(request, keyBody);
          if ((house.secrets ?? []).some(secret => secret.name === value.secret)) throw new HouseholdError(`A secret named ${value.secret} already exists`);
          await deps.config.addSecret(houseName, value.secret, { value: value.value, hosts: value.hosts, env: value.env, header: value.header ?? null, onlyForCapabilities: [name] });
          try {
            await deps.capabilities.save(houseName, { ...capability, keys: [...capability.keys, value.via === "vm" ? { secret: value.secret, via: "vm", env: value.env } : { secret: value.secret, via: "gateway" }] });
          } catch (error) { await deps.config.removeSecret(houseName, value.secret).catch(() => {}); throw error; }
          await deps.applySecrets(); return json({ ok: true }, 201);
        }
        const keyMatch = /^keys\/([^/]+)$/.exec(tail);
        if (keyMatch && request.method === "DELETE") {
          const secret = decodeURIComponent(keyMatch[1]!);
          if (!capability.keys.some(key => key.secret === secret)) throw new NotFoundError("Unknown key");
          await deps.capabilities.save(houseName, { ...capability, keys: capability.keys.filter(key => key.secret !== secret) });
          await deps.config.removeSecret(houseName, secret); await deps.applySecrets(); return json({ ok: true });
        }
        if (tail === "skills" && request.method === "GET") return json(await deps.storage.skills(houseName, name).list());
        if (tail === "skills/file") {
          const skills = deps.storage.skills(houseName, name);
          if (request.method === "GET") return json(await skills.read(url.searchParams.get("path") ?? ""));
          if (request.method === "PUT") {
            const value = await body(request, fileBody); if (isReservedSkillPath(value.path)) throw new HouseholdError("Names starting with household- are Household's own skills");
            return json(await skills.write(value.path, value.content, value.revision));
          }
          if (request.method === "DELETE") { const value = await body(request, z.strictObject({ path: z.string(), revision: z.string() })); return json(await skills.delete(value.path, value.revision)); }
        }
        return json({ error: "Not found" }, 404);
      }

      // Scouts.
      if (!name) {
        if (request.method === "GET") return json({ scouts: (house.scouts ?? []).map(scoutView), capabilities: capabilities.filter(c => !c.owner).map(capabilityView), runs: runs().map(runView), limits: scoutLimits(house), agent: house.scoutAgent ?? null,
          drafts: await draftsWaiting() });
        if (request.method === "POST") {
          const value = await body(request, scoutDefinitionSchema);
          if (value.capabilities.some(c => capabilities.find(each => each.name === c)?.owner)) throw new HouseholdError("A blueprint ticks shared capabilities only");
          const problems = scoutProblems(value, capabilities, envOf); if (problems.length) throw new HouseholdError(problems.join("; "));
          assertRoutine([value], capabilities); assertBots(value);
          await deps.config.addScout(houseName, value); await deps.apply(); return json({ scout: scoutView(value) }, 201);
        }
        return json({ error: "Not found" }, 404);
      }
      const scout = house.scouts?.find(s => s.name === name);
      if (!scout) throw new NotFoundError("Unknown scout");
      if (!tail) {
        if (request.method === "GET") return json({ scout: scoutView(scout), capabilities: capabilities.filter(c => !c.owner).map(capabilityView), runs: runs().filter(r => r.blueprint === name).map(runView), defaults: { agent: house.scoutAgent ?? null, limits: scoutLimits(house) },
          drafts: (await draftsWaiting()).filter(draft => draft.scout === name) });
        if (request.method === "PATCH") {
          const fields = await body(request, z.record(z.string(), z.unknown()));
          const merged: Record<string, unknown> = { ...scoutDefinitionInput(scout), ...fields };
          for (const optional of ["title", "emoji", "workspace", "agent", "resources", "routine"]) if (merged[optional] === null) delete merged[optional];
          const parsed = scoutDefinitionSchema.safeParse(merged);
          if (!parsed.success) throw new HouseholdError(z.prettifyError(parsed.error));
          if (parsed.data.capabilities.some(c => capabilities.find(each => each.name === c)?.owner)) throw new HouseholdError("A blueprint ticks shared capabilities only");
          const problems = scoutProblems({ capabilities: blueprintCapabilities(parsed.data, capabilities) }, capabilities, envOf); if (problems.length) throw new HouseholdError(problems.join("; "));
          assertRoutine([parsed.data], capabilities); assertBots(parsed.data);
          await deps.config.updateScout(houseName, name, parsed.data); await deps.apply(); return json({ scout: scoutView(parsed.data) });
        }
        if (request.method === "DELETE") {
          if (runs().some(r => r.blueprint === name && !ended(r.status))) return json({ error: "Stop this scout's running jobs before deleting it" }, 409);
          // Its own capability goes with it, in the same config edit (then its history, skills, test); its keys stay, kept for no one.
          const own = capabilities.find(c => c.owner === name);
          await deps.config.removeScout(houseName, name);
          if (own) { deps.capabilities.forget(houseName, own.name); await deps.storage.removeCapability(houseName, own.name); deps.tests?.forget(houseName, own.name); }
          await deps.apply(); return json({ ok: true });
        }
      }
      // The owner starts it themself: no Run card.
      if (tail === "runs" && request.method === "POST") {
        if (!deps.scouts.ownerSpawn) return json({ error: "Scouts are unavailable" }, 503);
        const value = await body(request, z.strictObject({ task: z.string(), pet: z.string().optional(), place: z.string().optional(), placement: z.enum(["same", "thread"]).optional() }));
        return json(await deps.scouts.ownerSpawn(houseName, name, value), 201);
      }
      // A blueprint's own capability: created here, edited on its capability page, deleted with the blueprint.
      if (tail === "own" && request.method === "POST") {
        if (capabilities.some(c => c.owner === name)) throw new HouseholdError("This blueprint already has its own capability");
        if (capabilities.some(c => c.name === name)) throw new HouseholdError(`A shared capability is already named ${name}: rename one of them`);
        return json(await deps.capabilities.save(houseName, { name, description: `${scout.title ?? name}'s own`, install: "", network: { any: true, allow: [] }, keys: [], owner: name }), 201);
      }
      if (tail === "instructions") {
        if (request.method === "GET") return json(document(scout.instructions));
        if (request.method === "PUT") {
          const value = await body(request, z.strictObject({ content: z.string().max(100_000), revision: z.string() }));
          await deps.config.updateScoutDocument(houseName, name, "instructions", value.content, value.revision); await deps.apply(); return json(document(value.content));
        }
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      // Any other error is the API's to answer (`failureAnswer`: a ref, its text masked in the log), never its text here.
      if (!(error instanceof HouseholdError || error instanceof OwnerError || error instanceof SkillFileError)) throw error;
      const status = error instanceof NotFoundError ? 404 : error instanceof ScoutRevisionError ? 409 : error instanceof SkillFileError ? error.status : error instanceof AppliedNotLiveError ? 500 : 400;
      return json({ error: error.message }, status);
    }
  });
}
