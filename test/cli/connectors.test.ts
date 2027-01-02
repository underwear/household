import { afterEach, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiCall } from "../../src/app/daemon";
import { runConnectors } from "../../src/cli/connectors";
import type { ConnectorSummary } from "../../src/core/connectors";
import { serveControl } from "../../src/infra/control-socket";
import type { Paths } from "../../src/infra/paths";
import { tempDir, waitFor } from "../helpers";

const stops: (() => Promise<void>)[] = [];
const cli = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

const KINDS: ConnectorSummary[] = [
  { kind: "mail", label: "Email", ready: true, connect: "form", accounts: [{ id: "m1", account: "me@example.org", bots: ["owl"], access: "approval", needsReconnect: false }] },
  { kind: "todo", label: "Tasks", ready: true, connect: "flows", plugin: "todo", accounts: [], flows: [{ kind: "device", label: "Enter a code on Tasks' site", fields: [], reconnect: true }] },
  { kind: "docs", label: "Docs", ready: false, connect: "admin", accounts: [] },
  { kind: "chat", label: "Chat", ready: true, connect: "admin", accounts: [] },
];

/** A daemon whose `/api` answers in turn from `answers` (by "METHOD path", the last one again) and records every call. */
async function daemon(answers: Record<string, unknown[]>) {
  const dir = tempDir();
  const paths = { socket: join(dir, "household.sock") } as Paths;
  const calls: ApiCall[] = [];
  const control = await serveControl(paths.socket, {
    "/api": async (body) => {
      const call = body as ApiCall;
      calls.push(call);
      const queue = answers[`${call.method} ${call.path}`] ?? [{ ok: true }];
      return { status: 200, body: queue.length > 1 ? queue.shift() : queue[0] };
    },
  });
  stops.push(control.stop);
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((text: string) => void said.push(text));
  stops.push(async () => log.mockRestore());
  return { paths, calls, said, dir };
}

test("connectors: each kind as the daemon lists it, with how it is connected and each account's bots and access", async () => {
  const { paths, said } = await daemon({ "GET /api/houses/work/connectors": [KINDS] });
  await runConnectors(paths, "connector", ["ls", "work"], {});
  expect(said).toEqual([
    "Email (mail)  connect: house connector add work mail", "  m1  me@example.org  bots: owl  ask me first",
    "Tasks (todo)  connect: house connector add work todo", "  no accounts",
    "Docs (docs)  not set up on this computer", "  no accounts",
    "Chat (chat)  connect in the admin", "  no accounts",
  ]);
});

test("an account whose sign-in allows no changes says so beside an access that would allow them; read only says nothing more", async () => {
  const slack: ConnectorSummary = { kind: "slack", label: "Slack", ready: true, connect: "flows", accounts: [
    { id: "s1", account: "Team · me", bots: ["owl"], access: "auto", needsReconnect: false, signInReadOnly: true },
    { id: "s2", account: "Team · you", bots: [], access: "disabled", needsReconnect: false, signInReadOnly: true },
  ] };
  const { paths, said } = await daemon({ "GET /api/houses/work/connectors": [[slack]] });
  await runConnectors(paths, "connector", ["ls", "work"], {});
  expect(said).toEqual([
    "Slack (slack)  connect: house connector add work slack",
    "  s1  Team · me  bots: owl  full access (its sign-in allows no changes: connect it again allowing changes)",
    "  s2  Team · you  bots: -  read only",
  ]);
});

test("a form's kind connects from the admin's form as JSON; a device code is shown and waited for; a sign-in page is the admin's", async () => {
  const { paths, calls, said, dir } = await daemon({
    "GET /api/houses/work/connectors": [KINDS],
    "POST /api/houses/work/connectors/mail": [{ id: "m2" }],
    "POST /api/houses/work/connectors/todo/flows": [{ id: "a1", flow: "device", status: "pending", userCode: "ABCD-1234", verificationUri: "https://login.example/device", expiresAt: new Date(Date.now() + 60_000).toISOString(), interval: 5 }],
    "GET /api/houses/work/connectors/todo/flows/a1": [{ id: "a1", flow: "device", status: "pending", expiresAt: new Date(Date.now() + 60_000).toISOString(), interval: 5 }, { id: "a1", flow: "device", status: "connected", expiresAt: new Date(Date.now() + 60_000).toISOString(), connection: "t1", account: "me@example.org" }],
  });
  const file = join(dir, "mail.json");
  writeFileSync(file, JSON.stringify({ title: "Me", email: "me@example.org", imap: { host: "imap.example.org", port: 993, username: "me", password: "app-password" } }));
  await runConnectors(paths, "connector", ["add", "work", "mail", file], { pets: "owl", access: "ask" });
  expect(calls.find((call) => call.method === "POST")).toEqual({ method: "POST", path: "/api/houses/work/connectors/mail", body: { title: "Me", email: "me@example.org", imap: { host: "imap.example.org", port: 993, username: "me", password: "app-password" }, pets: ["owl"], writePolicy: "approval" } });
  expect(said.at(-1)).toBe("Email connected to workspace 'work': m2");
  const waited: number[] = [];
  await runConnectors(paths, "connector", ["add", "work", "todo"], { pets: "owl" }, async (ms) => { waited.push(ms); });
  expect(calls.filter((call) => call.path.startsWith("/api/houses/work/connectors/todo/")).map((call) => [call.method, call.path, call.body])).toEqual([
    ["POST", "/api/houses/work/connectors/todo/flows", { flow: "device", fields: {}, pets: ["owl"], writePolicy: "disabled" }],
    ["GET", "/api/houses/work/connectors/todo/flows/a1", undefined],
    ["GET", "/api/houses/work/connectors/todo/flows/a1", undefined],
  ]);
  expect(waited).toEqual([5000, 5000]);
  expect(said.some((line) => line.startsWith("open https://login.example/device and enter the code ABCD-1234"))).toBe(true);
  expect(said.at(-1)).toBe("Tasks connected to workspace 'work': t1 (me@example.org)");
  await runConnectors(paths, "connector", ["add", "work", "chat"], {});
  expect(said.at(-1)).toBe("Chat is connected in the admin, where you sign in to it: run house dashboard, then open the workspace's Connectors");
  await expect(runConnectors(paths, "connector", ["add", "work", "docs"], {})).rejects.toThrow("Docs is not set up on this computer");
  await expect(runConnectors(paths, "connector", ["add", "work", "nope"], {})).rejects.toThrow("a connector kind is one of: mail, todo, docs, chat");
  await runConnectors(paths, "connector", ["rm", "work", "mail", "m1"], {});
  expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/houses/work/connectors/mail/m1" });
});

test("access: an account's bots and access through the one route every kind shares; what is left out stays; none takes every bot off", async () => {
  const { paths, calls, said } = await daemon({
    "GET /api/houses/work/connectors": [KINDS, KINDS, KINDS, KINDS, KINDS, KINDS],
    "PATCH /api/houses/work/connectors/mail/m1/access": [{ ok: true }],
  });
  await runConnectors(paths, "connector", ["access", "work", "mail", "m1"], { access: "read" });
  expect(calls.find((call) => call.method === "PATCH")).toEqual({ method: "PATCH", path: "/api/houses/work/connectors/mail/m1/access", body: { pets: ["owl"], writePolicy: "disabled" } });
  expect(said.at(-1)).toBe("Email account m1: bots: owl  ask me first");
  await runConnectors(paths, "connector", ["access", "work", "mail", "m1"], { pets: "none" });
  expect(calls.filter((call) => call.method === "PATCH").at(-1)!.body).toEqual({ pets: [] });
  await runConnectors(paths, "connector", ["access", "work", "mail", "m1"], { pets: "owl, hawk", access: "full" });
  expect(calls.filter((call) => call.method === "PATCH").at(-1)!.body).toEqual({ pets: ["owl", "hawk"], writePolicy: "auto" });
  await expect(runConnectors(paths, "connector", ["access", "work", "mail", "m1"], {})).rejects.toThrow("say what changes");
  await expect(runConnectors(paths, "connector", ["access", "work", "mail", "m1"], { access: "all" })).rejects.toThrow("--access read, ask or full");
  await expect(runConnectors(paths, "connector", ["access", "work", "mail", "m9"], { access: "read" })).rejects.toThrow("no Email account m9 in workspace 'work'");
});

const LEDGER: ConnectorSummary = {
  kind: "ledger", label: "Ledger", ready: true, connect: "flows", plugin: "ledger", accounts: [],
  flows: [
    { kind: "oauth", label: "Sign in on Ledger", fields: [], reconnect: true },
    { kind: "paste", label: "Paste the address", fields: [], reconnect: false },
    { kind: "device", label: "Enter a code", fields: [], reconnect: false },
    { kind: "form", label: "Use an API key", fields: [{ key: "apiKey", label: "API key", type: "string", secret: true }], reconnect: false },
  ],
};
const soon = () => new Date(Date.now() + 60_000).toISOString();

test("a plugin's kind: how is asked (--flow); a sign-in page is a one-time link to open in the signed-in browser, then waited for", async () => {
  const { paths, calls, said } = await daemon({
    "GET /api/houses/work/connectors": [[LEDGER]],
    "POST /api/houses/work/connectors/ledger/flows": [{ id: "f1", flow: "oauth", status: "pending", expiresAt: soon(), link: "http://127.0.0.1:8780/login?next=%2Fapi%2Fconnectors%2Fledger%2Fbegin%2Fabc" }],
    "GET /api/houses/work/connectors/ledger/flows/f1": [{ id: "f1", flow: "oauth", status: "pending", expiresAt: soon() }, { id: "f1", flow: "oauth", status: "connected", expiresAt: soon(), connection: "c1", account: "Ann's ledger" }],
  });
  await expect(runConnectors(paths, "connector", ["add", "work", "ledger"], {}, async () => {})).rejects.toThrow("say how with --flow: oauth (Sign in on Ledger), paste");
  await runConnectors(paths, "connector", ["add", "work", "ledger"], { pets: "owl", access: "ask", flow: "oauth" }, async () => {});
  expect(calls.find((call) => call.method === "POST")).toMatchObject({ path: "/api/houses/work/connectors/ledger/flows", body: { flow: "oauth", fields: {}, pets: ["owl"], writePolicy: "approval" } });
  expect(said.join("\n")).toContain("http://127.0.0.1:8780/login?next=%2Fapi%2Fconnectors%2Fledger%2Fbegin%2Fabc");
  expect(said.at(-1)).toBe("Ledger connected to workspace 'work': c1 (Ann's ledger)");
});

test("a plugin's kind: a pasted address asked at the terminal; a form's secret from a file, never the command line; a reconnect only by a flow that offers it", async () => {
  const { paths, calls, said, dir } = await daemon({
    "GET /api/houses/work/connectors": [[LEDGER]],
    "POST /api/houses/work/connectors/ledger/flows": [{ id: "f2", flow: "paste", status: "pending", expiresAt: soon(), url: "https://login.ledger-fixture.com/authorize?state=s" }, { id: "f3", flow: "form", status: "connected", expiresAt: soon(), connection: "c3" }],
    "POST /api/houses/work/connectors/ledger/flows/f2/paste": [{ id: "f2", flow: "paste", status: "connected", expiresAt: soon(), connection: "c2" }],
  });
  const asked: string[] = [];
  await runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "paste" }, async () => {}, async (question) => { asked.push(question); return "https://pages.ledger-fixture.com/callback/?state=s&code=c"; });
  expect(asked).toEqual(["address: "]);
  expect(calls.find((call) => call.path.endsWith("/paste"))).toMatchObject({ method: "POST", body: { url: "https://pages.ledger-fixture.com/callback/?state=s&code=c" } });
  expect(said.join("\n")).toContain("https://login.ledger-fixture.com/authorize?state=s");
  const file = join(dir, "key.json");
  writeFileSync(file, JSON.stringify({ apiKey: "ledger-api-key-0123456789" }));
  await runConnectors(paths, "connector", ["add", "work", "ledger", file], { flow: "form" }, async () => {});
  expect(calls.filter((call) => call.method === "POST").at(-1)).toMatchObject({ body: { flow: "form", fields: { apiKey: "ledger-api-key-0123456789" } } });
  expect(said.join("\n")).not.toContain("ledger-api-key-0123456789");
  await expect(runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "device", reconnect: "c1" }, async () => {})).rejects.toThrow("say how with --flow: oauth (Sign in on Ledger)");
});

test("a reconnect without --bots or --access starts from the account's own, as the admin's dialog does; given, they win; an account the workspace lacks is refused", async () => {
  const ledger: ConnectorSummary = { ...LEDGER, accounts: [{ id: "c1", account: "Ann's ledger", bots: ["owl", "hawk"], access: "approval", needsReconnect: false }] };
  const { paths, calls } = await daemon({
    "GET /api/houses/work/connectors": [[ledger]],
    "POST /api/houses/work/connectors/ledger/flows": [{ id: "f1", flow: "oauth", status: "connected", expiresAt: soon(), connection: "c2" }],
  });
  await runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "oauth", reconnect: "c1" }, async () => {});
  expect(calls.filter((call) => call.method === "POST").at(-1)!.body).toEqual({ flow: "oauth", fields: {}, pets: ["owl", "hawk"], writePolicy: "approval", reconnects: "c1" });
  await runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "oauth", reconnect: "c1", pets: "owl", access: "full" }, async () => {});
  expect(calls.filter((call) => call.method === "POST").at(-1)!.body).toEqual({ flow: "oauth", fields: {}, pets: ["owl"], writePolicy: "auto", reconnects: "c1" });
  await runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "oauth" }, async () => {});
  expect(calls.filter((call) => call.method === "POST").at(-1)!.body).toEqual({ flow: "oauth", fields: {}, pets: [], writePolicy: "disabled" });
  const posts = calls.filter((call) => call.method === "POST").length;
  await expect(runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "oauth", reconnect: "c9" }, async () => {})).rejects.toThrow("no Ledger account c9 in workspace 'work'");
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(posts);
});

test("Ctrl-C while a sign-in page, a pasted address or a device code is waited for ends that sign-in in the daemon (the admin's cancel), and the command exits 130", async () => {
  for (const flow of ["oauth", "paste", "device"] as const) {
    const { calls, dir } = await daemon({
      "GET /api/houses/work/connectors": [[LEDGER]],
      "POST /api/houses/work/connectors/ledger/flows": [{ id: `f-${flow}`, flow, status: "pending", expiresAt: soon(), interval: 1, link: "http://127.0.0.1:8780/login?next=x", url: "https://login.ledger-fixture.com/authorize?state=s", userCode: "LEDG-1234", verificationUri: "https://login.ledger-fixture.com/device" }],
      [`GET /api/houses/work/connectors/ledger/flows/f-${flow}`]: [{ id: `f-${flow}`, flow, status: "pending", expiresAt: soon(), interval: 1 }],
    });
    const child = Bun.spawn([process.execPath, cli, "connector", "add", "work", "ledger", "--flow", flow], {
      env: { ...process.env, HOUSEHOLD_CONFIG_DIR: tempDir(), HOUSEHOLD_STATE_DIR: dir, NO_COLOR: "1" },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      let out = "";
      const reading = (async () => { for await (const chunk of child.stdout) out += new TextDecoder().decode(chunk); })();
      const shown = { oauth: "http://127.0.0.1:8780/login?next=x", paste: "address: ", device: "enter the code LEDG-1234" }[flow];
      await waitFor(() => out.includes(shown), 15_000);
      if (flow !== "paste") await waitFor(() => calls.some((call) => call.method === "GET" && call.path.endsWith(`/f-${flow}`)), 15_000);
      child.kill("SIGINT");
      expect([flow, await child.exited]).toEqual([flow, 130]);
      await reading;
      expect([flow, calls.filter((call) => call.method === "DELETE").map((call) => call.path)]).toEqual([flow, [`/api/houses/work/connectors/ledger/flows/f-${flow}`]]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }
}, 60_000);

test("a plugin's kind whose plugin is off: listed with what it needs, not connected", async () => {
  const off: ConnectorSummary = { ...LEDGER, ready: false, flows: [], needsPlugin: "Ledger needs plugin Ledger, which is off: turn it on first (house plugin enable ledger)", accounts: [{ id: "c1", account: "Ann's ledger", bots: ["owl"], access: "auto", needsReconnect: false }] };
  const { paths, said } = await daemon({ "GET /api/houses/work/connectors": [[off]] });
  await runConnectors(paths, "connector", ["ls", "work"], {});
  expect(said).toEqual(["Ledger (ledger)  not available: Ledger needs plugin Ledger, which is off: turn it on first (house plugin enable ledger)", "  c1  Ann's ledger  bots: owl  full access"]);
  await expect(runConnectors(paths, "connector", ["add", "work", "ledger"], { flow: "form" })).rejects.toThrow("can't be connected now: Ledger needs plugin Ledger");
});

test("access over what was read: the account's access revision (from a Household that gives one) goes with the change; one changed since is refused by it, in its words", async () => {
  const revised = KINDS.map((kind) => ({ ...kind, accounts: kind.accounts.map((account) => ({ ...account, accessRevision: "0123456789abcdef" })) }));
  const { paths, calls } = await daemon({
    "GET /api/houses/work/connectors": [revised, revised],
    "PATCH /api/houses/work/connectors/mail/m1/access": [{ ok: true }],
  });
  await runConnectors(paths, "connector", ["access", "work", "mail", "m1"], { access: "read" });
  expect(calls.find((call) => call.method === "PATCH")!.body).toEqual({ pets: ["owl"], writePolicy: "disabled", accessRevision: "0123456789abcdef" });
});
