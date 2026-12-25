import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { knownAgents } from "../../src/app/agents";
import { sameText } from "../../src/app/delivery";
import { logLine } from "../../src/app/household-log";
import { envProblem } from "../../src/core/secrets";
import { tableOf, type Answers } from "./harness-declarations-grid";

const TABLE = join(import.meta.dir, "harness-declarations-table.json");
const agents = knownAgents();

const answers: Answers = {
  keyUse: (harness, provider, value) => agents.get(harness)!.useKey(provider, value),
  sameSubmission: (_harness, typed, accepted) => sameText(typed, accepted),
  level: ({ status, method, target }) => logLine({ type: "proxy", kind: "request", ts: "2026-01-01T00:00:00.000Z", method, target, status } as never)!.level,
  envProblem: (name) => envProblem(name),
};

test("the harnesses' key kinds, submissions, expected misses and reserved names give exactly the recorded table", () => {
  expect(tableOf(answers)).toBe(readFileSync(TABLE, "utf8"));
});
