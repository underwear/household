/*
 * The inputs of the harness-declaration table test (`harness-declarations.test.ts`): every combination it runs the key
 * matcher, the submission comparison, the expected network misses and the env-name check over. Its fixture
 * (`harness-declarations-table.json`) was recorded from the code before these moved into what the adapters declare
 * (`useKey`, `delivery.ts`'s `sameText`, `household-log.ts`'s `EXPECTED_MISSES`, `core/secrets.ts`'s `RESERVED_ENV`),
 * and the test proves the declarations give exactly the same, byte for byte. Since recorded, only the words of the two
 * `keyProblem`s changed (they name `house key signin <source> <name>`, P6.1c; core renders them for every harness,
 * `keyProblemOf`, P6.5c1), edited in the fixture by hand.
 */

import { PLACEHOLDER_API_KEY as CLAUDE_API_PLACEHOLDER, PLACEHOLDER_TOKEN as CLAUDE_TOKEN_PLACEHOLDER } from "../../src/agent-adapters/claude-code-tmux";
import { PLACEHOLDER_API_KEY as CODEX_API_PLACEHOLDER } from "../../src/agent-adapters/codex-app-server";
import { createPlaceholderJwt } from "../../src/agent-adapters/codex-app-server/auth";

export const HARNESSES = ["claude-code-tmux", "codex-app-server"] as const;
export const PROVIDERS = ["anthropic", "openai", "other", "", "Anthropic"] as const;

const PREFIXES = ["sk-ant-oat", "sk-ant-api", "sk-ant-ort", "sk-", "claude-signin:", "codex-chatgpt:", "household-source:", "wait-signin:"];
const ACCOUNTS = ["", "a", "org-1", "A_b-9", "x".repeat(128), "x".repeat(129), "bad!", "with space", "ünï", "a:b", "a/b", "a\n", "household-source:org"];

/** Key values: around every prefix a harness or a source knows, the length bounds, markers well- and ill-formed, placeholders. */
export const KEY_VALUES: readonly string[] = [...new Set([
  "", " ", "x", "s", "sk", "SK-", "Bearer sk-ant-oat01-abc",
  ...PREFIXES.flatMap((prefix) => [
    prefix, prefix.slice(0, -1), `${prefix}01-abc`, `${prefix}x`, ` ${prefix}x`, `${prefix}x `, `${prefix}x\n`, prefix.toUpperCase() + "x",
    `${prefix}${"x".repeat(200)}`,
  ]),
  ...Array.from({ length: 13 }, (_, length) => `sk-${"a".repeat(length)}`),
  ...Array.from({ length: 4 }, (_, length) => `sk-ant-oat${"a".repeat(length)}`),
  ...["claude-signin:", "codex-chatgpt:", "wait-signin:"].flatMap((prefix) => ACCOUNTS.map((account) => prefix + account)),
  "sk-ant-oat01-household-placeholder", CLAUDE_TOKEN_PLACEHOLDER, CLAUDE_API_PLACEHOLDER, CODEX_API_PLACEHOLDER, createPlaceholderJwt("acct"),
  "sk-proj-abc123", "sk-ant-api03-abc", "sk-ant-oat01-abc\u0000", "claude-signin:org codex-chatgpt:acct", "codex-chatgpt:sk-abcdefghij",
])];

/** What a prompt was typed as and what its agent said it accepted. */
export const SUBMISSIONS: readonly (readonly [string, string])[] = [
  ["hello", "hello"], ["hello", "hello "], ["hello  world", "hello world"], ["hello\nworld", "hello world"], ["hello", "hel\u0007lo"],
  ["hello", "Hello"], ["", ""], ["", " "], ["a", ""],
  ["hello", '<pasted_content id="1">hello</pasted_content>'],
  ["hello", "<pasted_content id='1'>hello</pasted_content>"],
  ["hello", '<pasted_content id="1">hello</pasted_content id="1">'],
  ["hello", '<pasted_content id="1">hello</pasted_content id="2">'],
  ["hello", '<pasted_content id="1">hello</pasted_content id=\'1\'>'],
  ["hello", '<pasted_content id="1"> hello\n</pasted_content>'],
  ["hello world", '<pasted_content id="1">hello\n\nworld</pasted_content>'],
  ["hello", '  <pasted_content id="1">hello</pasted_content>  '],
  ["hello", '<pasted_content id="1">hello'],
  ["hello", 'x<pasted_content id="1">hello</pasted_content>'],
  ["hello", '<pasted_content id="1">hello</pasted_content>x'],
  ["hello", '<pasted_content id="1">bye</pasted_content>'],
  ["hello", '<pasted_content id=1>hello</pasted_content>'],
  ["hello", '<pasted_content id="">hello</pasted_content>'],
  ["hello", '<pasted_content id="1" >hello</pasted_content>'],
  ["hello", '<pasted_content id="1"><pasted_content id="2">hello</pasted_content></pasted_content>'],
  ['<pasted_content id="2">hello</pasted_content>', '<pasted_content id="1"><pasted_content id="2">hello</pasted_content></pasted_content>'],
  ['<pasted_content id="1">hello</pasted_content>', '<pasted_content id="1">hello</pasted_content>'],
  ['<pasted_content id="1">hello</pasted_content>', "hello"],
  ["", '<pasted_content id="1"></pasted_content>'],
  ["", '<pasted_content id="1">   </pasted_content>'],
  ["a\u0000b", '<pasted_content id="1">ab</pasted_content>'],
  ["hello", '<pasted_content id="1">hel\u0007lo</pasted_content>'],
  ["hello", '<PASTED_CONTENT id="1">hello</PASTED_CONTENT>'],
  ["hello", '<pasted_content id="1">hello</pasted_content id="1"> '],
];

const METHODS = ["GET", "POST", "get"];
const STATUSES = [404, 403, 200, 500];
const TARGETS = [
  "api.anthropic.com/api/claude_code/settings", "api.anthropic.com:443/api/claude_code/settings", "api.anthropic.com:8443/api/claude_code/settings",
  "api.anthropic.com/api/claude_code/settings?x=1", "api.anthropic.com/api/claude_code/settings/", "API.anthropic.com/api/claude_code/settings",
  "api.anthropic.com/api/claude_code/setting", "xapi.anthropic.com/api/claude_code/settings", "api.anthropic.comx/api/claude_code/settings",
  "api.anthropic.com/v1/messages", "chatgpt.com/api/claude_code/settings", "api.openai.com/v1/models",
];
/** Logged network requests: status, method and target. */
export const REQUESTS: readonly { status: number; method: string; target: string }[] = STATUSES.flatMap((status) => METHODS.flatMap((method) => TARGETS.map((target) => ({ status, method, target }))));

/** Environment variable names a workspace secret might take. */
export const ENV_NAMES: readonly string[] = [
  "GITHUB_TOKEN", "PATH", "HOME", "HTTPS_PROXY", "FOO_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "HOUSEHOLD_X", "HOUSEHOLD_",
  "ANTHROPIC_API_KEY", "ANTHROPIC_", "ANTHROPIC", "XANTHROPIC_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_", "CLAUDE", "OPENAI_API_KEY", "OPENAI_",
  "OPENAI", "CODEX_HOME", "CODEX_", "CODEX", "MY_CODEX_KEY", "anthropic_api_key", "github-token", "1ABC", "_PRIVATE", "A".repeat(64), "A".repeat(65),
];

/** What the table is computed with: each function as the code under test answers it. */
export interface Answers {
  keyUse(harness: string, provider: string, value: string): unknown;
  sameSubmission(harness: string, typed: string, accepted: string): boolean;
  /** The level a logged request is shown at. */
  level(request: { status: number; method: string; target: string }): string;
  envProblem(name: string): string | undefined;
}

/**
 * The table, as `answers` give it: every input with its answer, answers repeated by reference (`results`, each the JSON
 * of one answer) so the file stays small. Written as JSON, one entry a line.
 */
export function tableOf(answers: Answers): string {
  const results: string[] = [];
  const ref = (answer: unknown) => {
    const text = JSON.stringify(answer === undefined ? null : answer);
    const at = results.indexOf(text);
    return at >= 0 ? at : results.push(text) - 1;
  };
  const keys = HARNESSES.flatMap((harness) => PROVIDERS.flatMap((provider) => KEY_VALUES.map((value) => [harness, provider, value, ref(answers.keyUse(harness, provider, value))])));
  const submissions = HARNESSES.flatMap((harness) => SUBMISSIONS.map(([typed, accepted]) => [harness, typed, accepted, answers.sameSubmission(harness, typed, accepted)]));
  const requests = REQUESTS.map((request) => [request.status, request.method, request.target, answers.level(request)]);
  const env = ENV_NAMES.map((name) => [name, answers.envProblem(name) ?? null]);
  const lines = (rows: unknown[]) => rows.map((row) => `  ${JSON.stringify(row)}`).join(",\n");
  return `{\n"results": [\n${lines(results.map((text) => JSON.parse(text)))}\n],\n"keys": [\n${lines(keys)}\n],\n"submissions": [\n${lines(submissions)}\n],\n"requests": [\n${lines(requests)}\n],\n"env": [\n${lines(env)}\n]\n}\n`;
}
