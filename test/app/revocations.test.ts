import { expect, test } from "bun:test";
import { Revocations } from "../../src/app/revocations";
import { listenerCount } from "../helpers";

const chair = { house: "work", pet: "chair" };

test("an admission holds until its agent is revoked, lifted or pruned; a lift admits anew, never what was admitted before", () => {
  const revocations = new Revocations();
  const before = revocations.admit(chair);
  expect([revocations.admitted(before), before.signal.aborted]).toEqual([true, false]);
  revocations.revoke([chair]);
  expect([revocations.revoked(chair), revocations.admitted(before), before.signal.aborted, revocations.admit(chair).signal.aborted]).toEqual([true, false, true, true]);
  revocations.lift([chair]);
  const after = revocations.admit(chair);
  expect([revocations.revoked(chair), revocations.admitted(before), revocations.admitted(after)]).toEqual([false, false, true]);
  // A lift of an agent not revoked changes nothing: what it has under way goes on.
  revocations.lift([chair]);
  expect(revocations.admitted(after)).toBe(true);
});

test("pruning drops what is kept for an agent no longer anyone's: its entry goes, and what was admitted before is still refused", () => {
  const revocations = new Revocations();
  const sibling = { house: "work", pet: "sibling" };
  const old = revocations.admit(chair);
  const kept = revocations.admit(sibling);
  revocations.revoke([chair]);
  revocations.prune((_house, pet) => pet === "sibling");
  expect([revocations.kept(), revocations.list()]).toEqual([["work/sibling"], []]);
  expect([revocations.admitted(old), old.signal.aborted, revocations.admitted(kept)]).toEqual([false, true, true]);
  // One made again under the name starts on a fresh admission; the old one never matches it.
  const fresh = revocations.admit(chair);
  expect([revocations.admitted(fresh), revocations.admitted(old), fresh.generation > old.generation]).toEqual([true, false, true]);
});

test("a fence is released once its call is over: thousands of calls leave nothing on the bot's signal, and a revoke still aborts the one in flight", () => {
  const revocations = new Revocations();
  const held = listenerCount(revocations.admit(chair).signal);
  for (let i = 0; i < 5_000; i++) {
    const call = new AbortController();
    const fence = revocations.fence(chair, call.signal);
    fence.release();
  }
  expect(held()).toBe(0);
  const inFlight = revocations.fence(chair);
  expect([held(), inFlight.signal.aborted]).toEqual([1, false]);
  revocations.revoke([chair]);
  expect(inFlight.signal.aborted).toBe(true);
  inFlight.release();
});

test("releasing a fence twice changes nothing more", () => {
  const revocations = new Revocations();
  const held = listenerCount(revocations.admit(chair).signal);
  const other = revocations.fence(chair);
  const fence = revocations.fence(chair);
  fence.release();
  fence.release();
  expect(held()).toBe(1);
  other.release();
  expect(held()).toBe(0);
});
