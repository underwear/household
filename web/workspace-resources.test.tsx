import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CapacityDialog, FreeLink, ResourcesPage, capacityProblem, overBudget, resourcesText } from "./components/workspace-resources";
import { useResourceForm } from "./components/bots";
import { budgetExcess, liveBudgetExcess, workspaceBudget } from "../src/core/resources";
import type { WorkspaceView } from "./api";

const host = { cpus: 10, memoryMiB: 32768 };
const budget = workspaceBudget({ resources: { cpus: 8, memoryMiB: 8192 }, pets: [{ name: "sibling" }] }, [
  { name: "scout-one", kind: "scout", cpus: 2, memoryMiB: 2048, state: "waiting_approval" },
  { name: "fix-tests", kind: "sideworker", cpus: 2, memoryMiB: 1024, state: "closing" },
]);
const house = { name: "work", pets: [{ name: "sibling", title: "Sibling" }], resources: budget } as unknown as WorkspaceView;

test("Workspace · Resources: a meter per resource in words for screen readers, then who holds what, each state in words", () => {
  const html = renderToStaticMarkup(<ResourcesPage house={house} host={host} refresh={async () => {}} notify={() => {}} poll={async () => {}} />);
  expect(html).toContain(">Resources<");
  expect(html).toContain("Change capacity…");
  expect(html).toContain('aria-label="CPU: 2 vCPU for bots, 4 vCPU for scouts and sideworkers, 2 vCPU free of 8 vCPU"');
  expect(html).toContain('aria-label="RAM: 1 GiB for bots, 3 GiB for scouts and sideworkers, 4 GiB free of 8 GiB"');
  expect(html).toContain("In use");
  expect(html).toContain("2</span><span class=\"muted\"> / 8 vCPU free");
  expect(html).toContain('href="/workspaces/work/bots/sibling/resources"'); // a bot's size is set on its own page
  // QA m14: a bot by its title, as every other page names it, never its id.
  expect(html).toContain('class="row-link strong ellipsis">Sibling</a>');
  expect(html).not.toContain('class="row-link strong ellipsis">sibling</a>');
  expect(html).toContain("waiting for your approval");
  expect(html).toContain("being removed");
  expect(html).not.toContain("Over capacity");
});

test("more held than the capacity (an old config) is flagged; a capacity below what is held is refused before saving", () => {
  const over = { ...budget, total: { cpus: 4, memoryMiB: 8192 } };
  expect(overBudget(budget)).toBe(false);
  expect(overBudget(over)).toBe(true);
  const page = renderToStaticMarkup(<ResourcesPage house={{ ...house, resources: over } as WorkspaceView} host={host} refresh={async () => {}} notify={() => {}} poll={async () => {}} />);
  expect(page).toContain("Over capacity");
  expect(page).toContain('class="resource-bar over"');
  // By the server's rule: the bot and the scout running (the sideworker being closed holds nothing it counts).
  expect(capacityProblem(over, { cpus: 3, memoryMiB: 8192 }, "cpus")).toBe("4 vCPU is held now: close a scout or sideworker first, or wait for one to finish.");
  expect(capacityProblem(over, { cpus: 3, memoryMiB: 8192 }, "memoryMiB")).toBeUndefined();
  expect(capacityProblem(over, { cpus: 1, memoryMiB: 8192 }, "cpus")).toBe("Enabled bots alone take 2 vCPU: make one smaller or turn one off first.");
  // Saved as it is, a capacity adds no problem: never refused.
  expect(capacityProblem(over, over.total, "cpus")).toBeUndefined();
  const dialog = renderToStaticMarkup(<CapacityDialog house="work" budget={over} host={host} onClose={() => {}} save={async () => {}} />);
  expect(dialog).not.toContain("is held now");
});

test("the capacity dialog holds a capacity to the rule `house workspace budget` is held to: a disabled bot is not counted", () => {
  // One enabled and one disabled bot of 2 vCPU each, no scout or sideworker running.
  const two = workspaceBudget({ resources: { cpus: 8, memoryMiB: 8192 }, pets: [{ name: "alpha", cpus: 2 }, { name: "beta", cpus: 2, enabled: false }] });
  expect([two.reserved.cpus, two.enabled.cpus, two.floor.cpus]).toEqual([4, 2, 2]);
  expect(capacityProblem(two, { cpus: 3, memoryMiB: 8192 }, "cpus")).toBeUndefined();
  expect(capacityProblem(two, { cpus: 2, memoryMiB: 8192 }, "cpus")).toBeUndefined();
  expect(capacityProblem(two, { cpus: 1, memoryMiB: 8192 }, "cpus")).toBe("Enabled bots alone take 2 vCPU: make one smaller or turn one off first.");
  // The very rule the server saves by (`ConfigStore`: `budgetExcess`, then `liveBudgetExcess`), with a scout running.
  const pets = [{ name: "alpha", cpus: 2 }, { name: "beta", cpus: 2, enabled: false }];
  const helpers = [{ name: "scout-one", kind: "scout" as const, cpus: 1, memoryMiB: 1024, state: "running" }];
  const live = workspaceBudget({ resources: { cpus: 8, memoryMiB: 8192 }, pets }, helpers);
  for (let cpus = 1; cpus <= 8; cpus++) {
    const value = { cpus, memoryMiB: 8192 };
    const server = budgetExcess({ resources: value, pets }).length === 0 && liveBudgetExcess({ resources: value, pets }, helpers).length === 0;
    expect([cpus, capacityProblem(live, value, "cpus") === undefined]).toEqual([cpus, server]);
  }
});

test("scouts and sideworkers link to what is free instead of a count of their own", () => {
  expect(resourcesText({ cpus: 2, memoryMiB: 1536 })).toBe("2 vCPU · 1.5 GiB");
  expect(renderToStaticMarkup(<FreeLink house={house} />)).toBe('<a href="/workspaces/work/resources" class="text-link">2 vCPU · 4 GiB free</a>');
});

test("on a small host the capacity dialog opens within it, its RAM in whole steps (never «3.697265625 GiB»)", () => {
  const small = { cpus: 4, memoryMiB: 3786 };
  const dialog = renderToStaticMarkup(<CapacityDialog house="work" budget={workspaceBudget({ pets: [] })} host={small} onClose={() => {}} save={async () => {}} />);
  expect(dialog).toMatch(/value="4"[\s\S]*of 4 vCPU/);
  expect(dialog).toMatch(/value="3.625"[\s\S]*of 3.625 GiB/);
  expect(dialog).not.toContain("3.697");
});

test("a new bot's allocation is bounded by its workspace's capacity, and the line under it counts that capacity", () => {
  const tight = { name: "home", pets: [], resources: workspaceBudget({ resources: { cpus: 2, memoryMiB: 1024 }, pets: [] }) } as unknown as WorkspaceView;
  const Form = () => <>{useResourceForm({ host: { cpus: 4, memoryMiB: 3786 }, houses: [tight] }, "home").fields}</>;
  const html = renderToStaticMarkup(<Form />);
  expect(html).toMatch(/value="2"[\s\S]*of 2 vCPU/);
  expect(html).toMatch(/value="1"[\s\S]*of 1 GiB/);
  expect(html).toContain("In this workspace: 2 of 2 vCPU · 1 of 1 GiB");
  expect(html).not.toContain("of 4 vCPU");
});
