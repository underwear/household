import { expect, test } from "bun:test";
import { CONNECTOR_MARK } from "../../src/core/connector-lists";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture } from "./household-fixture";

/*
 * H2 through a running Household (p4-design.md §7.2, §11): what an older Household left behind, taken up by this one.
 */

test("Household 0.21's removal of a workspace planned a bot's deletion for the mark; this one resumes it without error: ended as complete, nothing deleted, said once", async () => {
  const f = await householdFixture();
  // As 0.21's `removeWorkspace` persists it (`leftNames` reads its connectors' bound names, the mark among them).
  f.read((store) => store.set("deletions.v1", JSON.stringify([{ id: "0123456789abcdef", house: "gone", pet: CONNECTOR_MARK, reason: "workspace", role: "bot", at: 1, phase: "asked", files: "delete" }])));
  f.runtime.output = () => "READY";
  const daemon = await f.start();
  try {
    await waitFor(() => f.read((store) => store.get("deletions.v1")) === "[]", 5000);
    await callControl(f.paths.socket, "/reload");
    expect(f.lines.filter((line) => line.includes("names no bot"))).toHaveLength(1);
    expect(f.lines.filter((line) => line.includes(CONNECTOR_MARK) && !line.includes("names no bot"))).toEqual([]);
    expect(f.runtime.calls.filter((call) => call.includes("bots are chosen"))).toEqual([]);
    // The fixture's own bot runs on, untouched.
    expect(f.read((store) => store.incarnations.current(FIXTURE.house, FIXTURE.bot))).toBeDefined();
  } finally { await daemon.stop(); }
}, 30_000);
