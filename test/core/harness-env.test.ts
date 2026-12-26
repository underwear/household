import { expect, test } from "bun:test";
import { CORE_LAUNCH_NAMES, envSnapshot, HARNESS_ENV_MAX_BYTES, harnessEnvProblem, RELAY_TOKEN_VARIABLE, SKILL_LINK_VARIABLES } from "../../src/core/harness-env";
import { AGENT_TOOL_ENV } from "../../src/core/install-env";
import { skillLinks } from "../../src/app/pet-plane";

/*
 * The env checks on a plugin harness's environment (p6-design.md §2.5): names only, never values; what would reroute a
 * bot's traffic, what core sets itself, a key's placeholder, and what reads as a credential or an endpoint are refused.
 */

const rules = { coreNames: CORE_LAUNCH_NAMES, keyNames: new Set(["ECHO_KEY_PLACEHOLDER"]) };

test("a plain environment passes, whatever its values say", () => {
  expect(harnessEnvProblem({ HOME: "/home/agent", NODE_EXTRA_CA_CERTS: "/ca.pem", HOUSEHOLD_INSTRUCTIONS: "HTTPS_PROXY=http://x OPENAI_API_KEY=sk-123 GITHUB_TOKEN", ECHO_MODE: "ask", MAX_TOKENS: "4096", _private: "x" }, rules)).toBeUndefined();
});

test.each([
  ["HTTP_PROXY"], ["HTTPS_PROXY"], ["https_proxy"], ["NO_PROXY"], ["no_proxy"], ["ALL_PROXY"], ["all_proxy"], ["FTP_PROXY"], ["Http_Proxy"], ["PROXY"],
])("a proxy variable is refused: %s", (name) => {
  expect(harnessEnvProblem({ [name]: "x" }, rules)).toBe(`its environment sets ${name}, and where its bots' traffic goes is Household's alone (through its gateway)`);
});

test("core's own names, a key's placeholder and credential or endpoint names are refused, naming the variable and never its value", () => {
  expect(harnessEnvProblem({ [RELAY_TOKEN_VARIABLE]: "secret-value" }, rules)).toBe("its environment sets HOUSEHOLD_PET_TOKEN, which Household sets itself");
  for (const name of [...SKILL_LINK_VARIABLES, ...Object.keys(AGENT_TOOL_ENV)]) expect(harnessEnvProblem({ [name]: "x" }, rules)).toContain("which Household sets itself");
  expect(harnessEnvProblem({ ECHO_KEY_PLACEHOLDER: "x" }, rules)).toContain("the placeholder of one of its keys");
  for (const name of ["OPENAI_API_KEY", "ANTHROPIC_APIKEY", "ECHO_KEY", "GITHUB_TOKEN", "x_token", "ECHO_SECRET", "DB_PASSWORD", "ECHO_CREDENTIALS", "ANTHROPIC_BASE_URL", "OPENAI_API_BASE", "ECHO_API_URL", "ECHO_ENDPOINT"]) {
    const problem = harnessEnvProblem({ [name]: "value-never-said" }, rules)!;
    expect(problem).toContain("reads as a key, a token or where requests go");
    expect(problem).not.toContain("value-never-said");
  }
});

test("what is no map of strings, a name that is none, a NUL and a size past the cap are refused", () => {
  for (const given of [null, "x", [], new Map(), Object.assign(Object.create({ inherited: 1 }), { A: "b" })]) expect(harnessEnvProblem(given, rules)).toBe("its environment is not a map of variables");
  // A name that is none is never repeated (the plugin's own text, said in the owner's status).
  for (const name of ["1A", "A-B", `A${"B".repeat(64)}`, "A\u202eB"]) expect(harnessEnvProblem({ [name]: "x" }, rules)).toBe("its environment sets a variable whose name is none (letters, digits and _, not starting with a digit, at most 64)");
  expect(harnessEnvProblem(Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`V${i}`, "x"])), rules)).toBe("its environment sets more than 256 variables");
  expect(harnessEnvProblem(Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`V${i}`, "x"])), rules)).toBeUndefined();
  expect(harnessEnvProblem({ A: 5 }, rules)).toBe("its environment sets A to something that is not text");
  expect(harnessEnvProblem({ A: "a\0b" }, rules)).toBe("its environment sets A to text with a NUL character");
  expect(harnessEnvProblem({ A: "x".repeat(HARNESS_ENV_MAX_BYTES) }, rules)).toBe("its environment is larger than 512 KiB");
  expect(harnessEnvProblem({ A: "x".repeat(HARNESS_ENV_MAX_BYTES - 1) }, rules)).toBeUndefined();
});

test("the names core sets in a launch are all among those a harness may not set (pet-plane's skill links included)", () => {
  for (const name of Object.keys({ ...skillLinks("a", true), ...skillLinks("a", false) })) expect(CORE_LAUNCH_NAMES.has(name)).toBe(true);
});

test("what is checked is one snapshot: a getter or a Proxy is read once, and the copy is what is launched", () => {
  let reads = 0;
  const tricky = new Proxy({ ECHO_MODE: "ask" } as Record<string, string>, { get: (target, key) => { reads++; return reads > 1 ? "HTTPS_PROXY" : Reflect.get(target, key); } });
  const snapshot = envSnapshot(tricky)!;
  expect(snapshot).toEqual({ ECHO_MODE: "ask" });
  expect(reads).toBe(1);
  expect(harnessEnvProblem(snapshot, rules)).toBeUndefined();
  expect(envSnapshot([])).toBeUndefined();
  expect(envSnapshot(new Map())).toBeUndefined();
});
