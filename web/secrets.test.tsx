import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { KeyDialog } from "./components/keys";
import { SecretDialog, SecretsPage, blockedHosts } from "./components/secrets";

const github = { name: "github", credential: { last4: null, length: "16–31", fingerprint: null }, createdAt: null, updatedAt: null, hosts: ["github.com", "api.github.com"], header: "authorization", env: "GITHUB_TOKEN", placeholder: "household-secret-github", houses: ["work"], note: "mine", hiddenFromBots: false, scouts: "off" as const };

const heroku = { name: "heroku", credential: { last4: null, length: "under 16", fingerprint: null }, createdAt: null, updatedAt: null, hosts: ["api.heroku.com"], header: "authorization", env: "HEROKU_API_KEY", placeholder: "household-secret-heroku", note: null, hiddenFromBots: true, scouts: "on" as const };
const allow = [{ host: "github.com", byAgent: false }, { host: "*.github.com", byAgent: false }];

test("Workspace · Secrets: one page heading, the add button beside it, the list loading under the explanation", () => {
  const html = renderToStaticMarkup(<SecretsPage house="work" allow={allow} refresh={async () => {}} notify={() => {}} />);
  expect(html.match(/>Secrets</g)).toHaveLength(1); // the page's title, not a section's again
  expect(html).toContain('class="btn primary"');
  expect(html).toContain("+ Add secret");
  expect(html).toContain("the token never enters a VM");
  expect(html).toContain("Loading…");
});

test("a secret's hosts bots cannot reach: not covered by the workspace's allowlist (wildcards cover subdomains only)", () => {
  expect(blockedHosts(["github.com", "api.github.com", "raw.githubusercontent.com"], allow)).toEqual(["raw.githubusercontent.com"]);
  expect(blockedHosts(["github.com:8443"], allow)).toEqual(["github.com:8443"]); // another port, another entry
  expect(blockedHosts(["example.com"], [{ host: "*", byAgent: false }])).toEqual([]);
  expect(blockedHosts(["not a host"], [])).toEqual([]); // the form's own check says what is wrong with it
});

test("a new secret starts from a preset; the summary says what bots get and that a new variable waits for the next VM", () => {
  const fresh = renderToStaticMarkup(<SecretDialog house="work" onClose={() => {}} save={async () => {}} />);
  expect(fresh).toContain("Start from");
  expect(fresh).toContain('aria-pressed="true">Custom<');
  expect(fresh).toContain(">GitHub<");
  expect(fresh).toContain("Exact hosts, comma-separated.");
  expect(fresh).toContain("a placeholder in its variable");
  expect(fresh).toContain("at their next VM start.");
  const npm = renderToStaticMarkup(<SecretDialog house="work" preset="npm" allow={allow} onClose={() => {}} save={async () => {}} />);
  expect(npm).toContain('aria-pressed="true">npm<');
  expect(npm).toContain('value="registry.npmjs.org"');
  expect(npm).toContain("<code>NPM_TOKEN=household-secret-npm</code>");
  expect(npm).toContain("Not allowed in Network: registry.npmjs.org.");
  expect(npm).toContain('placeholder="npm_…"');
  expect(npm).toMatch(/>Value<\/label><input[^>]*type="password"/); // typed unseen, never shown again
});

test("editing: name and preset are set once; nothing that needs a new VM changed yet; the header waits under Advanced", () => {
  const edit = renderToStaticMarkup(<SecretDialog house="work" secret={github} allow={allow} onClose={() => {}} save={async () => {}} />);
  expect(edit).not.toContain("Start from");
  expect(edit).not.toContain(">Name<");
  expect(edit).toContain('value="github.com, api.github.com"');
  expect(edit).toContain("<code>GITHUB_TOKEN=household-secret-github</code>");
  expect(edit).not.toContain("at their next VM start.");
  expect(edit).not.toContain("Not allowed in Network");
  expect(edit).toMatch(/<details class="field-help disclosure">.*Advanced.*>Header</s);
  expect(edit).not.toContain(">Workspaces<"); // a secret belongs to its workspace
  // Write-only: the value field is a password field, empty, saying what is saved and that empty keeps it.
  expect(edit).toMatch(/>New value<\/label><input[^>]*type="password"[^>]*placeholder="Saved: 16–31 characters"[^>]*value=""/);
  expect(edit).toContain("Leave empty to keep the current one while it goes to the same hosts; adding a host takes the value again (removing one doesn&#x27;t).");
  expect(edit).not.toContain("Enter the value again"); // the hosts as saved: nothing to re-enter
  expect(edit).not.toContain("Reveal");
});

test("a name already used in the workspace is refused before saving", () => {
  const html = renderToStaticMarkup(<SecretDialog house="work" preset="github" taken={["github"]} onClose={() => {}} save={async () => {}} />);
  expect(html).toContain("github already exists in work.");
});

test("a secret hidden from bots says so, and how a scout gets it; no bot's network is weighed for it", () => {
  const html = renderToStaticMarkup(<SecretDialog house="work" secret={heroku} allow={[]} onClose={() => {}} save={async () => {}} />);
  expect(html).toContain("Hidden from bots: no bot or sideworker gets it, not even as a placeholder. A scout gets it only if you allow scouts to use it");
  expect(html).not.toContain("Who gets it");
  expect(html).not.toContain("Not allowed in Network"); // no bot's request ever goes there with it
});

test("provider keys can be restricted to the only existing workspace, excluding future workspaces", () => {
  const key = { name: "claude", provider: "anthropic" as const, kind: "subscription", credential: { last4: null, length: "under 16", fingerprint: null }, createdAt: null, updatedAt: null, note: null, pets: [], houses: ["work"], allowOverage: false, allowance: null, accountConnectors: false, signin: null, source: null };
  expect(renderToStaticMarkup(<KeyDialog houses={["work", "home"]} providers={["anthropic"]} keyView={key} onClose={() => {}} save={async () => {}} />)).toContain("Only bots in work.");
  expect(renderToStaticMarkup(<KeyDialog houses={["work"]} providers={["anthropic"]} onClose={() => {}} save={async () => {}} />)).toContain(">Workspaces<");
});
