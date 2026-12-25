import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectedMissesOf, knownAgents, reservedEnvOf } from "../../src/app/agents";
import { logLine } from "../../src/app/household-log";
import { keyUse, sameSubmission } from "../../src/core/agent";
import { envProblem } from "../../src/core/secrets";
import { KEY_VALUES, PROVIDERS, SUBMISSIONS, tableOf, type Answers } from "./harness-declarations-grid";

/*
 * The table was recorded from the code before (commit "Record today's key matching…"): `useKey` of each adapter,
 * delivery's `sameText`, household-log's `EXPECTED_MISSES`, core/secrets' `RESERVED_ENV`. What the adapters declare
 * now, through core's matcher and helpers, must give it byte for byte.
 */
const TABLE = join(import.meta.dir, "harness-declarations-table.json");
const agents = knownAgents();

const answers: Answers = {
  keyUse: (harness, provider, value) => keyUse(agents.get(harness)!, provider, value),
  sameSubmission: (harness, typed, accepted) => sameSubmission(agents.get(harness)!, typed, accepted),
  level: ({ status, method, target }) => logLine({ type: "proxy", kind: "request", ts: "2026-01-01T00:00:00.000Z", method, target, status } as never, expectedMissesOf(agents))!.level,
  envProblem: (name) => envProblem(name, reservedEnvOf(agents)),
};

/** Text as core compares a prompt. */
const plain = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").replace(/\s+/g, " ").trim();

type Table = { results: unknown[]; keys: [string, string, string, number][]; submissions: unknown[][]; requests: unknown[][]; env: unknown[][] };
/** Every row of a table as one line of JSON, its answer written out: tables are compared row by row. */
const rows = (text: string) => {
  const table = JSON.parse(text) as Table;
  return [
    ...table.keys.map(([harness, provider, value, at]) => JSON.stringify(["key", harness, provider, value, table.results[at]])),
    ...table.submissions.map((row) => JSON.stringify(["submission", ...row])),
    ...table.requests.map((row) => JSON.stringify(["request", ...row])),
    ...table.env.map((row) => JSON.stringify(["env", ...row])),
  ];
};

test("the harnesses' declarations give exactly the recorded table, but for two differences no caller can see", () => {
  const recorded = rows(readFileSync(TABLE, "utf8"));
  const now = rows(tableOf(answers));
  expect(now.length).toBe(recorded.length);
  const changed = now.flatMap((line, at) => (line === recorded[at] ? [] : [[recorded[at], line]]));
  // 1. A key of a provider the harness does not take: core says so in its own words now. Claude Code's words were the
  // same; Codex's differed. No caller asks for one: each looks only at keys of the harness's providers (`keyFor`,
  // `keyKind`, `typedKeyProblem`, `AgentModels.list`).
  const otherProvider = PROVIDERS.filter((provider) => provider !== "openai").flatMap((provider) => KEY_VALUES.map((value) => [
    JSON.stringify(["key", "codex-app-server", provider, value, { problem: "codex-app-server requires an OpenAI key or ChatGPT subscription reference" }]),
    JSON.stringify(["key", "codex-app-server", provider, value, { problem: `codex-app-server runs on openai keys, not ${provider}` }]),
  ]));
  // 2. The paste envelope is Claude Code's, declared by its adapter alone (`sameSubmission`): Codex never sends one, and
  // core's own comparison is exact (normalized). Those rows of Codex's go from true to false.
  const envelopeOnly = SUBMISSIONS.filter(([typed, accepted]) => plain(typed) !== plain(accepted) && sameSubmission(agents.get("claude-code-tmux")!, typed, accepted));
  expect(envelopeOnly.length).toBeGreaterThan(5);
  const envelope = envelopeOnly.map(([typed, accepted]) => [true, false].map((answer) => JSON.stringify(["submission", "codex-app-server", typed, accepted, answer])));
  // Every other row (Claude Code's keys, Codex's of its own provider, the submissions of Claude Code, the requests
  // and the names) is byte-equal.
  expect(changed).toEqual([...otherProvider, ...envelope]);
});
