import { expect, test } from "bun:test";
import { subjectLine } from "../../src/cli/status";

test("`house status` names each network subject, an agent by its role", () => {
  expect(subjectLine({ kind: "house", name: "work" })).toBe("house work");
  expect(subjectLine({ kind: "agent", house: "work", pet: "sc-1", role: "scout" })).toBe("agent (scout) work");
  expect(subjectLine({ kind: "agent", house: "household-auth", pet: "u-1", role: "utility" })).toBe("agent (utility) household-auth");
});

test("a daemon older than the CLI reports scouts and sign-in VMs in the old shapes: they read the same, never undefined", () => {
  expect(subjectLine({ kind: "scout", name: "work", pet: "sc-1" })).toBe("agent (scout) work");
  expect(subjectLine({ kind: "household", name: "household-auth", pet: "u-1" })).toBe("agent (utility) household-auth");
  expect(subjectLine({ kind: "something-new", house: "work" })).toBe("something-new work");
  for (const line of [subjectLine({ kind: "scout", name: "work" }), subjectLine({ kind: "household", name: "household-auth" })]) expect(line).not.toContain("undefined");
});
