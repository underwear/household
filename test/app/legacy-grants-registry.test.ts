import { expect, test } from "bun:test";
import { REGISTRY_GRANTS } from "../../src/core/plugin";
import { isHouseFeature } from "../../src/core/house-features";
import { LEGACY_GRANTS } from "../../src/app/plugins";

/*
 * Household's registry of what each id keeps from before it was a plugin (`LEGACY_GRANTS`, p5-design.md §3.0, §3.2,
 * D17), as core reads it: no origin is two ids', `inbox-delivery` goes only with the id that owns `inbox`, `bot-turns`
 * only with an id owning an origin, `owner-requests` only with kinds, and a switch gating tools is Household's own or
 * one the id keeps.
 */

const entries = Object.entries(LEGACY_GRANTS);

test("every origin belongs to one id", () => {
  const origins = entries.flatMap(([, grant]) => grant.origins ?? []);
  expect(new Set(origins).size).toBe(origins.length);
});

test("inbox-delivery goes only with the id owning inbox; bot-turns with an origin; owner-requests with kinds; each grant a registry one", () => {
  for (const [id, grant] of entries) {
    for (const each of grant.grants ?? []) expect([id, REGISTRY_GRANTS.includes(each)]).toEqual([id, true]);
    if (grant.grants?.includes("inbox-delivery")) expect([id, grant.origins ?? []]).toEqual([id, expect.arrayContaining(["inbox"])]);
    if (grant.origins?.includes("inbox")) expect([id, grant.grants ?? []]).toEqual([id, expect.arrayContaining(["inbox-delivery"])]);
    if (grant.grants?.includes("bot-turns")) expect([id, (grant.origins ?? []).length > 0]).toEqual([id, true]);
    if (grant.grants?.includes("owner-requests")) expect([id, (grant.ownerRequests ?? []).length > 0]).toEqual([id, true]);
    if (grant.toolSwitch !== undefined) expect([id, isHouseFeature(grant.toolSwitch) || (grant.features ?? []).includes(grant.toolSwitch)]).toEqual([id, true]);
  }
  // At most one id may deliver inbox events (one consumer).
  expect(entries.filter(([, grant]) => grant.grants?.includes("inbox-delivery")).length).toBeLessThanOrEqual(1);
});
