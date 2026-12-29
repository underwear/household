import { expect, test } from "bun:test";
import { knownCredentialSources, knownDataContributors, knownSigninStores } from "../../src/app/agents";
import { backupContributors } from "../../src/app/backup-data";
import { LEGACY_GRANTS } from "../../src/app/plugins";
import { compileSigninStores, namesStore } from "../../src/app/signin-stores";
import { CLAUDE as claudeSignin } from "../plugins/claude-signin-kit";
import { codexSubscription } from "./codex-source";
import { namesSource, type CredentialSource } from "../../src/core/credential-source";
import { deletionRecord } from "../../src/app/key-deletions";

/*
 * The sign-ins' stores core owns (p6-design.md §4.5, §4.11): compiled once from Household's registry and the merged
 * source declarations, never from a plugin installed now; one owner per plugin, source, marker and folder.
 */

test("pins: the two stores are the declarations' (Claude's from its shipped facts, P6.8; Codex's built-in) with the registry's files", () => {
  const stores = knownSigninStores();
  expect(stores.map(({ plugin, source, provider, marker, folder, files }) => ({ plugin, source, provider, prefix: marker.prefix, folder, files }))).toEqual([
    { plugin: "claude-signin", source: "claude-signin", provider: "anthropic", prefix: "claude-signin:", folder: "claude-auth", files: ["credentials.json", "account.json"] },
    { plugin: "codex-chatgpt", source: "codex-chatgpt", provider: "openai", prefix: "codex-chatgpt:", folder: "codex-auth", files: ["auth.json"] },
  ]);
  // Claude's parser is its facts' (the static source's alike); Codex's too since P6.9 (built from the facts each time).
  for (const value of ["claude-signin:org-1", "claude-signin:bad org", "claude-signin:"]) expect(stores[0]!.marker.account(value)).toBe(claudeSignin.marker.account(value));
  expect(stores[1]!.marker.prefix).toBe(codexSubscription.marker.prefix);
  for (const value of ["codex-chatgpt:acct-1", "codex-chatgpt:", "codex-chatgpt:a b"]) expect(stores[1]!.marker.account(value)).toBe(codexSubscription.marker.account(value));
  expect(stores[0]!.backup).toEqual(claudeSignin.backup);
  expect(stores[1]!.backup).toBe(codexSubscription.backup);
  // A removed key's records are keyed by the source's id, as this release's built-in sources write them (P6.8, P6.9 read them).
  expect(stores.map((store) => deletionRecord(store.source, "k"))).toEqual(["claude-signin.delete.v1.k", "codex-chatgpt.delete.v1.k"]);
  // Which keys are a store's: namesSource's rule, by provider and marker.
  for (const value of ["claude-signin:org-1", "claude-signin:", "codex-chatgpt:acct", "sk-ant-api03-x"]) {
    for (const provider of ["anthropic", "openai"]) {
      expect(stores.map((store) => namesStore(store, { provider, value }))).toEqual([namesSource(claudeSignin, { provider, value }), namesSource(codexSubscription, { provider, value })]);
    }
  }
});

test("backups: the contributors from the stores are today's from the sources (Codex's account check included)", () => {
  const fromStores = knownDataContributors();
  const fromSources = backupContributors(knownCredentialSources());
  expect(fromStores.map(({ id, folder, data }) => ({ id, folder, data }))).toEqual(fromSources.map(({ id, folder, data }) => ({ id, folder, data })));
  const keys = [{ name: "c", provider: "anthropic", value: "claude-signin:org-1" }, { name: "g", provider: "openai", value: "codex-chatgpt:acct-1" }, { name: "p", provider: "openai", value: "sk-pasted" }] as never;
  expect(fromStores.map((each) => each.keys(keys))).toEqual(fromSources.map((each) => each.keys(keys)));
});

test("the compile refuses two owners of a plugin, a source, a marker or a folder, a missing source, and names that are not plain", () => {
  const sources = knownCredentialSources();
  // No grant of the registry has a store of its own any more (Claude's and Codex's facts are compiled apart since P6.8,
  // P6.9: `signinStoreDefs`): the rules held on stores a grant would add.
  const other: CredentialSource = { ...codexSubscription, id: "other-signin", marker: { ...codexSubscription.marker, prefix: "other-signin:" }, folder: "other-auth" };
  const third: CredentialSource = { ...other, id: "third-signin", marker: { ...other.marker, prefix: "third-signin:" }, folder: "third-auth" };
  const one = { more: { signinStore: { source: "other-signin", files: ["a.json"] } } };
  expect(compileSigninStores([...sources, other], { ...LEGACY_GRANTS, ...one }).length).toBe(1);
  expect(() => compileSigninStores([...sources, other], { ...LEGACY_GRANTS, ...one, again: { signinStore: { source: "other-signin", files: ["a.json"] } } })).toThrow("share a source");
  const both = { ...one, again: { signinStore: { source: "third-signin", files: ["a.json"] } } };
  expect(() => compileSigninStores([...sources, other, { ...third, folder: "other-auth" }], { ...LEGACY_GRANTS, ...both })).toThrow("share a folder");
  expect(() => compileSigninStores([...sources, other, { ...third, marker: other.marker }], { ...LEGACY_GRANTS, ...both })).toThrow("share a marker");
  expect(() => compileSigninStores([...sources, other, { ...third, marker: { ...other.marker, prefix: "other-signin:x" } }], { ...LEGACY_GRANTS, ...both })).toThrow("overlap");
  expect(() => compileSigninStores(sources, { ...LEGACY_GRANTS, more: { signinStore: { source: "none", files: ["a.json"] } } })).toThrow("no credential source none");
  for (const files of [[], ["a.json", "a.json"], [".hidden"], ["../x"], ["a/b"], ["A.json"], ["a..json"]]) {
    expect(() => compileSigninStores([...sources, other], { ...LEGACY_GRANTS, more: { signinStore: { source: "other-signin", files } } })).toThrow("plain names");
  }
  expect(() => compileSigninStores([...sources, { ...other, folder: "../other" }], { ...LEGACY_GRANTS, more: { signinStore: { source: "other-signin", files: ["a.json"] } } })).toThrow("folder is not a plain name");
});

test("GPT minor 5: the stored and built-in stores are checked together: a stored source sharing a built-in store's folder or marker is refused", async () => {
  const { LEGACY_GRANTS } = await import("../../src/app/plugins");
  const facts = LEGACY_GRANTS["claude-signin"]!.signinSource!;
  expect(() => knownSigninStores({ ...LEGACY_GRANTS, other: { signinSource: { ...facts, id: "other-signin", folder: "codex-auth", marker: { ...facts.marker, prefix: "other-signin:" } } } })).toThrow("share a plugin, a source or a folder");
  expect(() => knownSigninStores({ ...LEGACY_GRANTS, other: { signinSource: { ...facts, id: "other-signin", folder: "other-auth", marker: { ...facts.marker, prefix: "codex-chatgpt:x" } } } })).toThrow("overlap");
  expect(knownSigninStores().map((each) => each.source)).toEqual(["claude-signin", "codex-chatgpt"]);
});
