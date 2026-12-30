/*
 * A frozen copy of how v0.28 read a scout run's record (src/app/scouts.ts's constructor and src/app/scout-routes.ts's
 * `runView` at main 24936908, scouts v2.2 amendment 11): what an earlier release does with a row this release writes.
 * Never edit it to follow a change here.
 */

/** A row's data as v0.28 took it in: its defaults filled, an earlier `template` read as its blueprint. */
export function v028ReadRun(data: string): Record<string, unknown> & { capabilities: { name: string }[]; definition: { title?: string; name: string; emoji?: string; resources: { cpus: number; memoryMiB: number } } } {
  const run = JSON.parse(data) as Record<string, unknown> & { capabilities?: unknown[]; files?: unknown[]; secretRequests?: unknown[]; actions?: unknown[]; template?: string; blueprint?: string; probe?: boolean; scout: string };
  run.capabilities ??= [];
  if (run.template) { run.blueprint ??= run.template; delete run.template; }
  if (!run.blueprint && !run.probe && run.scout !== "scout") run.blueprint = run.scout;
  run.files ??= []; run.secretRequests ??= []; run.actions ??= [];
  return run as never;
}

/** v0.28's owner view of a run (its list in the admin and the CLI). */
export const v028RunView = (run: ReturnType<typeof v028ReadRun> & { id?: string; scout?: string; number?: number; byOwner?: boolean; routine?: boolean; parent?: string; task?: string; status?: string; steps?: number; startedAt?: number; endedAt?: number; outcome?: string; reportText?: string; setupFailure?: string; blueprint?: string }) => ({
  id: run.id, scout: run.scout, ...(run.blueprint ? { blueprint: run.blueprint } : {}), ...(run.number ? { number: run.number } : {}), ...(run.byOwner ? { byOwner: true } : {}), ...(run.routine ? { routine: true } : {}),
  capabilities: run.capabilities.map(c => c.name), parent: run.parent, task: run.task, status: run.status, steps: run.steps,
  ...(run.startedAt ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
  ...(run.endedAt ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
  ...(run.outcome ? { outcome: run.outcome } : {}), ...(run.reportText ? { report: run.reportText } : {}), ...(run.setupFailure ? { setupFailure: run.setupFailure } : {}),
});

/** How v0.28 named a run in its thread and its lists ("🧭 General #3"). */
export const v028RunName = (run: ReturnType<typeof v028ReadRun> & { number?: number }) => `${run.definition.emoji ?? "🧭"} ${run.definition.title ?? run.definition.name}${run.number ? ` #${run.number}` : ""}`;
