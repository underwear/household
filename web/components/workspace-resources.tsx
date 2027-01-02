import { useEffect, useRef, useState } from "react";
import { gib, hostRamMiB, RAM_STEP_MIB, workspaceResourcesSchema, type HostCapacity, type PetResources, type ResourceAllocation, type WorkspaceBudget } from "../../src/core/resources";
import { api, type WorkspaceBudgetView, type WorkspaceView } from "../api";
import { botPath, workspacePath } from "../router";
import { Dialog } from "./dialog";
import { StepperField } from "./fields";
import { Cell, FormGrid, List, ListRow, Page, Section } from "./layout";
import { Link } from "./link";
import { written } from "./section";

type Notify = (text: string, warning?: boolean) => void;
type Key = keyof PetResources;

/** «2 GiB», «1.5 GiB», «4 vCPU»: one resource's amount in its unit. */
const amount = (key: Key, value: number) => (key === "cpus" ? `${value} vCPU` : gib(value));
/** «4», «1.5»: the same amount without its unit, for «4 / 8 vCPU». */
const bare = (key: Key, value: number) => (key === "cpus" ? String(value) : String(Number((value / 1024).toFixed(3))));
/** «1 vCPU · 2 GiB»: both resources. */
export const resourcesText = ({ cpus, memoryMiB }: PetResources) => `${cpus} vCPU · ${gib(memoryMiB)}`;
/** Whether what is reserved and running already goes beyond the workspace's total (a lowered total, an old config). */
export const overBudget = (budget: WorkspaceBudget) =>
  (["cpus", "memoryMiB"] as const).some((key) => budget.reserved[key] + budget.helpers[key] > budget.total[key]);

/** A workspace's budget and the generation of the request that brought it: when it started (larger is later). */
export interface StampedBudget {
  budget: WorkspaceBudget;
  at: number;
}

/**
 * `book` with each of `updates` whose request started after the one that brought what `book` holds for that
 * workspace; an answer superseded by a later-started request's is dropped, whichever came back first. The same
 * `book` when nothing is newer; the same budget object when a newer answer says the same.
 */
export function keepNewer(book: ReadonlyMap<string, StampedBudget>, updates: Iterable<readonly [string, StampedBudget]>): ReadonlyMap<string, StampedBudget> {
  let next: Map<string, StampedBudget> | undefined;
  for (const [house, stamped] of updates) {
    const known = (next ?? book).get(house);
    if (known && known.at >= stamped.at) continue;
    next ??= new Map(book);
    next.set(house, known && JSON.stringify(known.budget) === JSON.stringify(stamped.budget) ? { budget: known.budget, at: stamped.at } : stamped);
  }
  return next ?? book;
}

/**
 * The one budget per workspace the whole admin shows (the Resources page, the sidebar's over-capacity dot), from
 * both the workspaces' fetch and Resources' poll. Every request takes a generation as it starts; its answer counts
 * only if no request started after it has answered already (`keepNewer`). `update` changes the book (a state setter).
 */
export function budgetSync(resources: (house: string) => Promise<WorkspaceBudget>, update: (change: (book: ReadonlyMap<string, StampedBudget>) => ReadonlyMap<string, StampedBudget>) => void) {
  let generation = 0;
  return {
    /** A fetch of the workspaces starts: its generation, for `fetched`. */
    start: () => ++generation,
    /** What the fetch started at `at` brought: each workspace's budget, unless a later-started request's is there. */
    fetched: (houses: readonly WorkspaceView[], at: number) =>
      update((book) => keepNewer(book, houses.flatMap((house) => (house.resources ? [[house.name, { budget: house.resources, at }] as const] : [])))),
    /** Polls one workspace's budget, kept on the same terms; rejects as its request does. */
    poll: async (house: string) => {
      const at = ++generation;
      const budget = await resources(house);
      update((book) => keepNewer(book, [[house, { budget, at }]]));
    },
  };
}

/** The workspaces, each with the budget of `book` (the newest) in place of the one it was fetched with. */
export function withBudgets(houses: WorkspaceView[], book: ReadonlyMap<string, StampedBudget>): WorkspaceView[] {
  if (book.size === 0) return houses;
  return houses.map((house) => {
    const budget = book.get(house.name)?.budget;
    return budget && budget !== house.resources ? { ...house, resources: budget } : house;
  });
}

/**
 * «… · 1 vCPU · 2 GiB free»: what scouts and sideworkers can still take, linked to the Resources page; for the
 * pages of scouts and sideworkers, which no longer have counts of their own.
 */
export function FreeLink({ house }: { house: WorkspaceView }) {
  if (!house.resources) return null;
  return <Link href={workspacePath(house.name, "resources")} className="text-link">{resourcesText(house.resources.available)} free</Link>;
}

/** One resource's meter: bots' reservations, then scouts' and sideworkers' VMs, then what is free. */
function Meter({ label, budget, field }: { label: string; budget: WorkspaceBudget; field: Key }) {
  const total = budget.total[field];
  const share = (value: number) => `${total > 0 ? Math.min(100, (value / total) * 100) : 0}%`;
  const over = budget.reserved[field] + budget.helpers[field] > total;
  return (
    <div className="resource-meter">
      <span className="strong">{label}</span>
      <div className={over ? "resource-bar over" : "resource-bar"} role="img"
        aria-label={`${label}: ${amount(field, budget.reserved[field])} for bots, ${amount(field, budget.helpers[field])} for scouts and sideworkers, ${amount(field, budget.available[field])} free of ${amount(field, total)}`}>
        <span className="resource-bots" style={{ width: share(budget.reserved[field]) }} />
        <span className="resource-helpers" style={{ width: share(budget.helpers[field]) }} />
      </div>
      <span className={over ? "resource-free danger" : "resource-free"}>
        <span className="strong">{bare(field, budget.available[field])}</span><span className="muted"> / {amount(field, total)} free</span>
      </span>
    </div>
  );
}

/** An allocation's state in words, with its dot (pets: reserved, or a resident VM; helpers: their run or record). */
function stateOf({ kind, state }: ResourceAllocation): { dot: string; text: string } {
  switch (state) {
    case "running": case "allocated": return { dot: "idle", text: "running" };
    case "resident": return { dot: "idle", text: "VM up" };
    case "resize pending": return { dot: "busy", text: "smaller at next start" };
    case "waiting_approval": return { dot: "wait", text: "waiting for your approval" };
    case "preparing": return { dot: "busy", text: "getting ready" };
    case "waiting_owner": return { dot: "wait", text: "waiting for you" };
    case "closing": case "cleanup": return { dot: "busy", text: "being removed" };
    default: return { dot: "off", text: kind === "pet" ? "reserved" : (state?.replaceAll("_", " ") ?? "reserved") };
  }
}

const KIND: Record<ResourceAllocation["kind"], string> = { pet: "Bot", scout: "Scout", sideworker: "Sideworker" };

/**
 * Workspace · Resources: what its VMs may take of this machine, and who holds what. Bots keep their size reserved
 * (even paused); scouts and sideworkers start from what is left and give it back once their VM is gone.
 */
export function ResourcesPage({ house, host, refresh, notify, poll }: {
  /** Its `resources`: the admin's one budget for it (`budgetSync`), which `poll` keeps current. */
  house: WorkspaceView;
  host: HostCapacity;
  refresh: () => Promise<void>;
  notify: Notify;
  /** Asks for the workspace's budget now (every 5 s here); the answer reaches `house` unless a newer one did. */
  poll: () => Promise<void>;
}) {
  const budget = house.resources;
  const [error, setError] = useState<string>();
  const [changing, setChanging] = useState(false);
  // The latest `poll`, so a new one each render does not restart the timer.
  const latest = useRef(poll);
  latest.current = poll;
  useEffect(() => {
    let active = true;
    const ask = () => void latest.current().then(() => { if (active) setError(undefined); }, (e: Error) => { if (active) setError(e.message); });
    ask();
    const timer = setInterval(ask, 5000);
    return () => { active = false; clearInterval(timer); };
  }, [house.name]);
  // Bots by their titles, as every other page names them.
  const bots = new Map(house.pets.map((pet) => [pet.name, pet.title || pet.name]));
  return (
    <Page title="Resources" actions={<button type="button" className="btn" disabled={!budget} onClick={() => setChanging(true)}>Change capacity…</button>}>
      <Section>
        {error && <p className="error" role="alert">{error}</p>}
        {budget ? (
          <div className="resource-meters">
            <Meter label="CPU" budget={budget} field="cpus" />
            <Meter label="RAM" budget={budget} field="memoryMiB" />
            <p className="resource-legend hint">
              <span><i className="resource-bots" />Bots {resourcesText(budget.reserved)}</span>
              <span><i className="resource-helpers" />Scouts & sideworkers {resourcesText(budget.helpers)}</span>
            </p>
            {overBudget(budget) && <p className="hint danger" role="alert">Over capacity: new scouts and sideworkers wait until some close.</p>}
          </div>
        ) : !error && <p className="hint">Loading…</p>}
      </Section>
      {budget && (
        <Section title="In use">
          <List columns="minmax(0, 1fr) minmax(0, 1fr) auto" empty="Nothing running.">
            {budget.allocations.map((allocation) => {
              const state = stateOf(allocation);
              return (
                <ListRow key={`${allocation.kind}/${allocation.name}`}>
                  <Cell lines>
                    {allocation.kind !== "scout" && bots.has(allocation.name)
                      ? <Link href={botPath(house.name, allocation.name, allocation.kind === "pet" ? "resources" : "overview")} className="row-link strong ellipsis">{bots.get(allocation.name)}</Link>
                      : <span className="strong ellipsis">{allocation.name}</span>}
                    <span className="muted">{KIND[allocation.kind]}</span>
                  </Cell>
                  <Cell label="State"><span className={`dot ${state.dot}`} /> {state.text}</Cell>
                  <Cell label="Holds"><span className="resource-amount">{resourcesText(allocation)}</span></Cell>
                </ListRow>
              );
            })}
          </List>
        </Section>
      )}
      {changing && budget && (
        <CapacityDialog house={house.name} budget={budget} host={host} onClose={() => setChanging(false)}
          save={async (value, revision) => {
            const warning = await written(api.setWorkspaceResources(house.name, value, revision));
            await poll();
            await refresh();
            notify(warning ?? `Capacity set to ${resourcesText(value)}`, warning !== undefined);
          }} />
      )}
    </Page>
  );
}

/**
 * Why capacity `value` would be refused for resource `key`, by the server's rule (`floor`: the workspace's enabled bots,
 * then the scouts and sideworkers running, as `house workspace budget` is held to); none when it is taken. A disabled
 * bot is not counted. A save that changes nothing is never refused: it adds no problem.
 */
export function capacityProblem(budget: Pick<WorkspaceBudget, "total" | "enabled" | "floor">, value: PetResources, key: Key): string | undefined {
  if (value.cpus === budget.total.cpus && value.memoryMiB === budget.total.memoryMiB) return undefined;
  if (value[key] < budget.enabled[key]) return `Enabled bots alone take ${amount(key, budget.enabled[key])}: make one smaller or turn one off first.`;
  if (value[key] < budget.floor[key]) return `${amount(key, budget.floor[key])} is held now: close a scout or sideworker first, or wait for one to finish.`;
  return undefined;
}

/**
 * The workspace's total CPU and RAM: up to this machine's, and not below what the server's rule holds it to
 * (`capacityProblem`). The server refuses the same.
 */
export function CapacityDialog({ house, budget, host, onClose, save }: { house: string; budget: WorkspaceBudgetView; host: HostCapacity; onClose: () => void; save: (value: PetResources, revision: string | undefined) => Promise<void> }) {
  // The budget as the dialog opened on it, by revision (the page goes on polling): a save over a change made since is refused.
  const [seen] = useState(budget.revision);
  // Up to this machine's, in whole steps of RAM; a total beyond it (the 8 vCPU · 8 GiB default on a small host) opens at the host's.
  const maxRam = hostRamMiB(host) / 1024;
  const [cpus, setCpus] = useState(String(Math.min(budget.total.cpus, host.cpus)));
  const [ram, setRam] = useState(String(Math.min(budget.total.memoryMiB / 1024, maxRam)));
  const value = { cpus: Number(cpus), memoryMiB: Number(ram) * 1024 };
  const below = (key: Key) => capacityProblem(budget, value, key);
  return (
    <Dialog onClose={onClose} spec={{
      title: `Capacity of ${house}`,
      confirmLabel: "Save",
      busyLabel: "Saving…",
      onConfirm: async () => {
        if (!workspaceResourcesSchema.safeParse(value).success) throw new Error("Whole CPUs, and RAM from 0.5 GiB in steps of 0.125 GiB.");
        const problem = below("cpus") ?? below("memoryMiB");
        if (problem) throw new Error(problem);
        await save(value, seen);
      },
      children: (
        <>
          <FormGrid>
            <StepperField label="CPU" value={cpus} onChange={setCpus} min={1} max={host.cpus} step={1} unit="vCPU" error={below("cpus")} />
            <StepperField label="RAM" value={ram} onChange={setRam} min={0.5} max={maxRam} step={RAM_STEP_MIB / 1024} unit="GiB" error={below("memoryMiB")} />
          </FormGrid>
          <p className="hint">Bots reserve {resourcesText(budget.reserved)}; scouts and sideworkers share the rest.</p>
        </>
      ),
    }} />
  );
}
