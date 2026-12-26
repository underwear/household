import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectedMissesOf, knownAgents, knownCredentialSources, reservedEnvOf } from "../../src/app/agents";
import { logLine } from "../../src/app/household-log";
import { keyProblemOf, keyUse, sameSubmission, type AgentAdapter, type Wire } from "../../src/core/agent";
import { declaredKeyEnv, describedHarnessProblem, harnessKeys } from "../../src/core/harness-contract";
import type { Endpoint } from "../../src/core/network-policy";
import type { DescribedHarness } from "../../src/core/plugin";
import type { ManifestHarness } from "../../src/core/plugin-manifest";
import { envProblem } from "../../src/core/secrets";
import { KEY_VALUES, PROVIDERS, SUBMISSIONS, tableOf, type Answers } from "./harness-declarations-grid";
import { withClaudeCode } from "../plugins/claude-code-kit";

/*
 * The table was recorded from the code before (commit "Record today's key matching…"): `useKey` of each adapter,
 * delivery's `sameText`, household-log's `EXPECTED_MISSES`, core/secrets' `RESERVED_ENV`. What the adapters declare
 * now, through core's matcher and helpers, must give it byte for byte: Claude Code's as its plugin declares it, composed
 * as the daemon composes it (test/plugins/claude-code-kit.ts).
 */
const TABLE = join(import.meta.dir, "harness-declarations-table.json");
const agents = withClaudeCode(knownAgents());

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

/** A wire target as a plugin declares it: `host`, or `host:port` when not 443. */
const hostOf = (target: Endpoint) => (target.port === 443 ? target.host : `${target.host}:${target.port}`);
const wireOf = (wire: readonly Wire[]) => wire.map(({ target, header, prefix }) => ({ target: hostOf(target), header: header as "authorization" | "x-api-key", prefix }));

/** A built-in adapter written out as a plugin harness would declare it: what `describe` gives, and its manifest entry. */
function asPlugin(agent: AgentAdapter): { described: DescribedHarness; manifest: ManifestHarness } {
  const accepts = agent.accepts ?? [];
  const described: DescribedHarness = {
    name: agent.name, label: agent.label, description: agent.description, setup: agent.setup, home: agent.home,
    attach: agent.attach, terminalSnapshot: agent.terminalSnapshot, models: agent.models, defaultModel: agent.defaultModel,
    acceptsModel: agent.acceptsModel, modelOptions: agent.modelOptions, acceptsReasoningEffort: agent.acceptsReasoningEffort, modes: agent.modes, settings: agent.settings,
    keys: agent.keys.map((kind) => ({ provider: kind.provider, kind: kind.kind, match: kind.match, env: kind.env, wire: wireOf(kind.wire), ...(kind.help === undefined ? {} : { help: kind.help }) })),
    accepts: accepts.map((use) => ({ source: use.source, kind: use.kind, env: use.env, wire: wireOf(use.wire), ...(use.connectorWire ? { connectorWire: wireOf(use.connectorWire) } : {}), ...(use.accountConnectors === undefined ? {} : { accountConnectors: use.accountConnectors }), withoutToken: use.withoutToken })),
    credentialHeaders: agent.credentialHeaders.map(({ target, headers }) => ({ target: hostOf(target), headers })),
    ...(agent.allowance ? { allowance: { target: hostOf(agent.allowance.target), read: (headers: Readonly<Record<string, string>>) => agent.allowance!.read(new Headers(headers)) } } : {}),
    sameSubmission: agent.sameSubmission, expectedMisses: agent.expectedMisses, dialogWaitMs: agent.dialogWaitMs,
  };
  const targets = [...agent.keys.flatMap((kind) => kind.wire), ...accepts.flatMap((use) => [...use.wire, ...(use.connectorWire ?? [])]), ...agent.credentialHeaders].map(({ target }) => hostOf(target));
  const wire = [...new Set([...targets, ...(agent.allowance ? [hostOf(agent.allowance.target)] : []), ...(agent.expectedMisses ?? []).map((miss) => miss.host)])];
  // Its files and the variables its driver sets are its manifest's (p6-design.md A.2.1).
  const files = Object.fromEntries(Object.entries({ skills: agent.skillsDirectory, workspaceSkills: agent.workspaceSkillsDirectory, instructions: agent.workspaceInstructionsFile, instructionOverrides: agent.instructionOverrides && [...agent.instructionOverrides], formerInstructions: agent.formerInstructionsFiles && [...agent.formerInstructionsFiles], session: agent.sessionFile }).filter(([, value]) => value !== undefined));
  // Its account connectors: the setting that turns them on, and the hosts only its uses' connectorWire reach.
  const setting = agent.settings?.find((each) => each.needsAccountConnectors)?.key;
  const connectorHosts = [...new Set(accepts.flatMap((use) => (use.connectorWire ?? []).map(({ target }) => hostOf(target))))].sort();
  const accountConnectors = setting === undefined ? {} : { accountConnectors: { setting, hosts: connectorHosts } };
  return { described, manifest: { name: agent.name, providers: [...agent.providers], wire, image: { context: "./image" }, reservedEnv: [...(agent.reservedEnv ?? [])], ...accountConnectors, envNames: [...agent.envNames], files } };
}

test("both built-in harnesses, written as plugin declarations, pass the describe check, and core's reading of their keys matches the same as they do", () => {
  const sources = knownCredentialSources();
  const known = { kinds: [...agents.values()].flatMap((agent) => agent.keys.map((kind) => kind.match)), markers: sources.map((source) => source.marker.prefix) };
  for (const agent of agents.values()) {
    const { described, manifest } = asPlugin(agent);
    const declared = declaredKeyEnv();
    expect({ harness: agent.name, problem: describedHarnessProblem(described, manifest, new Map(sources.map((source) => [source.id, source.harness])), declared, known) }).toEqual({ harness: agent.name, problem: undefined });
    // No value of their key env, placeholder or literal, holds an address.
    const values = [...described.keys.flatMap((kind) => Object.values(kind.env)), ...(described.accepts ?? []).flatMap((use) => Object.values(use.env("org-1")))];
    expect(values.filter((value) => value.includes("://"))).toEqual([]);
    // Their fixed literals are seen as such: Claude's scopes, Codex's login.
    const keys = harnessKeys(described, declared);
    const markers = new Map(sources.map((source) => [source.id, source.marker]));
    const asCore = { name: agent.name, providers: agent.providers, keys: keys.keys, accepts: keys.accepts.map((use) => ({ ...use, marker: markers.get(use.source)! })), keyProblem: keyProblemOf({ label: described.label, keys: keys.keys }, keys.accepts.map((use) => ({ source: use.source, label: markers.get(use.source)!.label }))) };
    expect(asCore.keyProblem).toBe(agent.keyProblem);
    for (const provider of PROVIDERS) for (const value of KEY_VALUES) {
      expect({ provider, value, use: JSON.stringify(keyUse(asCore, provider, value)) }).toEqual({ provider, value, use: JSON.stringify(keyUse(agent, provider, value)) });
    }
  }
  expect(knownCredentialSources().length).toBe(2);
});
