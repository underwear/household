import { expect, test } from "bun:test";
import { declaredFile, expandPaths, validRelative } from "../../src/core/backup-data";
import { codexSubscription } from "../../src/agent-adapters/codex-app-server/credential-source";
import { claudeSignin } from "../../src/agent-adapters/claude-code-tmux/credential-source";
import { knownCredentialSources } from "../../src/app/agents";

const keys = [{ name: "work", account: "acct-1" }, { name: "home", account: "acct-2" }];

test("a path a backup may name: relative plain segments only", () => {
  for (const path of ["auth.json", "work/auth.json", "a b/c-d_e.f", "@x/+y"]) expect(validRelative(path)).toBe(true);
  for (const path of ["", "/etc/passwd", "a/../b", "..", ".", "a/./b", "a//b", "a/", "a\u0000b", "a\u001b[2Jb", "a\\b", " lead", "trail ", "é", "x".repeat(129), Array(17).fill("a").join("/")]) {
    expect(validRelative(path)).toBe(false);
  }
});

test("`{key}` paths expand once per key; plain ones once; a file is declared only for a configured key", () => {
  const data = { paths: ["{key}/auth.json", "shared/state.json"] };
  expect(expandPaths(data, keys)).toEqual([
    { path: "work/auth.json", key: keys[0] },
    { path: "home/auth.json", key: keys[1] },
    { path: "shared/state.json" },
  ]);
  expect(expandPaths(data, [])).toEqual([{ path: "shared/state.json" }]);
  expect(declaredFile(data, "home/auth.json", keys)).toEqual({ path: "home/auth.json", key: keys[1] });
  expect(declaredFile(data, "shared/state.json", keys)).toEqual({ path: "shared/state.json" });
  // Not declared: another key's, another file of a key's folder, a climb out.
  expect(declaredFile(data, "other/auth.json", keys)).toBeUndefined();
  expect(declaredFile(data, "work/config.toml", keys)).toBeUndefined();
  expect(declaredFile(data, "work/../home/auth.json", keys)).toBeUndefined();
});

test("the declarations: the ChatGPT stores per key, accepted only as their key's account with a refresh token; the Claude sign-ins excluded", () => {
  const data = codexSubscription.backup;
  if (data.kind !== "files") throw new Error("files expected");
  expect(expandPaths(data, keys).map((file) => file.path)).toEqual(["work/auth.json", "home/auth.json"]);
  const store = (account: string, refresh = "r") => JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: account, access_token: "a", refresh_token: refresh } });
  expect(data.accept!("work/auth.json", store("acct-1"), keys[0])).toBe(true);
  expect(data.accept!("work/auth.json", store("acct-2"), keys[0])).toBe(false);
  expect(data.accept!("work/auth.json", store("acct-1", ""), keys[0])).toBe(false);
  expect(data.accept!("work/auth.json", store("acct-1"))).toBe(false);
  expect(claudeSignin.backup).toMatchObject({ kind: "excluded", label: "Claude sign-in" });
});

test("every registered contributor's id names folders safely, and its paths expand to paths a backup may name", () => {
  for (const source of knownCredentialSources()) {
    expect(source.id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    if (source.backup.kind !== "files") continue;
    expect(source.backup.version).toBeGreaterThanOrEqual(1);
    for (const file of expandPaths(source.backup, [{ name: "a-key", account: "x" }])) expect(validRelative(file.path)).toBe(true);
  }
});
