import { expect, test } from "bun:test";
import { connectorKinds, type ConnectorKind, type ConnectorOptions, type ConnectorService } from "../../src/app/connectors";
import type { StatusReport } from "../../src/app/daemon";
import { degradedFindings } from "../../src/app/doctor";
import { degradedLines } from "../../src/cli/status";
import type { House } from "../../src/core/household";
import type { ConnectorSummary } from "../../src/core/connectors";
import { callControl } from "../../src/infra/control-socket";
import { waitFor } from "../helpers";
import { FIXTURE, householdFixture, type HouseholdFixture } from "./household-fixture";
import { runConnectors } from "../../src/cli/connectors";
import { spyOn } from "bun:test";

/** What the fake steps of the Microsoft To Do connector do now: fail, or go on as the real one. */
interface Failing { build?: boolean; setHouses?: boolean; stop?: boolean; tools?: boolean; unreadable?: boolean; secretsUnreadable?: boolean }

/**
 * The real kinds of connector, the Microsoft To Do one (the bot has a connection of it: `withMicrosoft`) wrapped to fail as `failing`
 * says, and every kind's updates recorded.
 */
function kinds(failing: Failing, updated: string[]) {
  return (options: ConnectorOptions): ConnectorKind[] => connectorKinds(options).map((kind) => ({
    ...kind,
    build: (gate): ConnectorService => {
      if (kind.provider === "microsoft" && failing.build) throw new Error("the Microsoft store could not be read");
      const service = kind.build(gate);
      return {
        ...service,
        setHouses: (houses: House[]) => {
          // Its saved data unreadable: what the parser says quotes it.
          if (kind.provider === "microsoft" && failing.unreadable) throw new SyntaxError("JSON Parse error: Unexpected identifier \"fake-stored-password\"");
          if (kind.provider === "microsoft" && failing.setHouses) throw new Error("the Microsoft store could not be read: refresh token fake-refresh-token");
          service.setHouses(houses);
          updated.push(kind.provider);
        },
        secretValues: () => {
          if (kind.provider === "microsoft" && (failing.unreadable || failing.secretsUnreadable)) throw new SyntaxError("JSON Parse error: Unexpected identifier \"fake-stored-password\"");
          return service.secretValues();
        },
        tools: () => {
          if (kind.provider === "microsoft" && failing.tools) throw new Error("the Microsoft tools could not be made: access token fake-access-token");
          return service.tools();
        },
        stop: () => {
          if (kind.provider === "microsoft" && failing.stop) throw new Error("the Microsoft connector could not stop");
          service.stop();
        },
      };
    },
  }));
}

/** The fixture with a Microsoft To Do connection of its bot's too (as an older Household left it: taken in at the start), its tokens fakes. */
async function withMicrosoft() {
  const f = await householdFixture();
  f.read((store) => store.set("house.connectors.microsoft.v1", JSON.stringify([{ id: "microsoft-fixture", house: FIXTURE.house, subject: "fixture-subject", clientId: "fixture-client", account: "owner@example.com", displayName: "Owner", writable: false, pets: [FIXTURE.bot], accessToken: "fake-access-token", refreshToken: "fake-refresh-token", expiresAt: 0, connectedAt: "2026-01-01T00:00:00.000Z", needsReconnect: false }])));
  return f;
}
const status = (f: HouseholdFixture) => callControl<StatusReport>(f.paths.socket, "/status");
const toolNames = async (f: HouseholdFixture) => ((await f.mcp(FIXTURE.bot, { method: "tools/list" })).result.tools as { name: string }[]).map((tool) => tool.name);
const ofKind = (names: string[], kind: string) => names.filter((name) => name.startsWith(`household_connectors_${kind}_`));

test("a connector whose update fails: the start and reloads succeed, the others are updated, it is degraded in status, doctor and the admin, and its callers are refused; a reload that works clears it", async () => {
  const f = await withMicrosoft();
  f.runtime.output = () => "READY";
  const failing: Failing = { setHouses: true, stop: true };
  const updated: string[] = [];
  const daemon = await f.start({ connectorKinds: kinds(failing, updated) });
  let stopped = false;
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    // Every other kind was told of the workspaces; Microsoft To Do failed alone.
    expect(new Set(updated)).toEqual(new Set(["mail", "slack", "whatsapp"]));
    const reason = "its bots' access could not be updated, so none of its bots may use it";
    const report = (await status(f))!;
    expect(report.state).toBe("running");
    expect(report.degraded).toEqual([{ what: "connector Microsoft To Do", reason }]);
    expect(degradedFindings(report)).toEqual([{ ok: false, text: `connector Microsoft To Do: not working: ${reason} (the daemon's log says what failed; house reload tries again)` }]);
    expect(degradedLines(report)).toEqual([`connector Microsoft To Do: not working: ${reason} (the log says more; a reload tries again)`]);
    // Never the error's words where the owner reads it; they go to the log, redacted of the connector's own tokens.
    expect(JSON.stringify(report)).not.toContain("fake-refresh-token");
    expect(f.lines.some((line) => line.includes("connector Microsoft To Do is not working: its bots' access could not be updated") && line.includes("the Microsoft store could not be read: refresh token"))).toBe(true);
    expect(f.lines.filter((line) => line.includes("fake-refresh-token"))).toEqual([]);
    // The admin's Connectors page (and `house connector ls`) says why, for Microsoft To Do alone.
    const summaries = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors`))!.body as ConnectorSummary[];
    expect(summaries.filter((each) => each.trouble).map((each) => [each.kind, each.trouble])).toEqual([["microsoft", reason]]);
    // Its own section and paths say why it is not working, never that the workspace is unavailable: the admin's, the CLI's.
    const own = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/microsoft`))!;
    expect([own.status, (own.body as { error: string }).error]).toEqual([503, `Microsoft To Do is not working now: ${reason}`]);
    await expect(runConnectors(f.paths, "connector", ["rm", FIXTURE.house, "microsoft", "any"], {})).rejects.toThrow(`Microsoft To Do is not working now: ${reason}`);
    expect((await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/mail`))!.status).toBe(200);
    // Fails closed: its tools refuse the bot bound to its connection; the others' are offered.
    const names = await toolNames(f);
    expect(ofKind(names, "microsoft")).toEqual([]);
    expect(ofKind(names, "mail").length).toBeGreaterThan(0);
    expect((await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_microsoft_accounts", arguments: {} } })).error?.code).toBe(-32602);

    // A reload while it still fails: it succeeds, the others updated again.
    updated.length = 0;
    await f.reload();
    expect(new Set(updated)).toEqual(new Set(["mail", "slack", "whatsapp"]));
    expect((await status(f))!.degraded).toEqual([{ what: "connector Microsoft To Do", reason }]);

    // Working again: the next reload clears the mark, and its bot may use it.
    failing.setHouses = false;
    await f.reload();
    expect((await status(f))!.degraded).toBeUndefined();
    expect(ofKind(await toolNames(f), "microsoft").length).toBeGreaterThan(0);
    const again = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors`))!.body as ConnectorSummary[];
    expect(again.some((each) => each.trouble)).toBe(false);

    // Failing again on a later reload, it still has the workspaces it took before: refused all the same (fails closed).
    failing.setHouses = true;
    await f.reload();
    expect((await status(f))!.degraded).toEqual([{ what: "connector Microsoft To Do", reason }]);
    expect(ofKind(await toolNames(f), "microsoft")).toEqual([]);
    expect((await f.mcp(FIXTURE.bot, { method: "tools/call", params: { name: "household_connectors_microsoft_accounts", arguments: {} } })).error?.code).toBe(-32602);

    // Its stop fails: the daemon stops all the same.
    await daemon.stop();
    stopped = true;
    expect(f.lines.some((line) => line.includes("connector Microsoft To Do is not working: it did not stop cleanly"))).toBe(true);
  } finally {
    if (!stopped) await daemon.stop();
  }
});

test("a connector whose saved data cannot be read: the log says so once per reload, naming the error's kind, never its words", async () => {
  const f = await withMicrosoft();
  f.runtime.output = () => "READY";
  const daemon = await f.start({ connectorKinds: kinds({ unreadable: true }, []) });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const said = () => f.lines.filter((line) => line.includes("connector Microsoft To Do is not working"));
    const line = "connector Microsoft To Do is not working: its bots' access could not be updated, so none of its bots may use it: [SyntaxError; details withheld: its saved data could not be read, and the error's words may quote it]";
    expect(said().map((each) => each.slice(each.indexOf("connector")))).toEqual([line]);
    await f.reload();
    expect(said().map((each) => each.slice(each.indexOf("connector")))).toEqual([line, line]);
    expect(f.lines.filter((each) => each.includes("fake-stored-password"))).toEqual([]);
    // What status and doctor point to is there.
    expect(degradedFindings((await status(f))!)[0]!.text).toContain("(the daemon's log says what failed; house reload tries again)");
  } finally {
    await daemon.stop();
  }
});

test("a connector's tools that cannot be made while its saved data cannot be read: the log says why its words are withheld", async () => {
  const f = await withMicrosoft();
  f.runtime.output = () => "READY";
  const daemon = await f.start({ connectorKinds: kinds({ tools: true, secretsUnreadable: true }, []) });
  try {
    await waitFor(() => f.lines.some((line) => line.includes("connector Microsoft To Do's tools: not offered")), 5000);
    expect(f.lines.filter((line) => line.includes("connector Microsoft To Do's tools: not offered")).map((line) => line.slice(line.indexOf("connector")))[0]).toBe("connector Microsoft To Do's tools: not offered: [Error; details withheld: its saved data could not be read, and the error's words may quote it]");
    expect(f.lines.filter((line) => line.includes("fake-access-token") || line.includes("fake-stored-password"))).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test("a connector whose tools cannot be made: the others' tools are listed, its own are not, status says so; a reload that finds them lists them", async () => {
  const f = await withMicrosoft();
  f.runtime.output = () => "READY";
  const failing: Failing = { tools: true };
  const daemon = await f.start({ connectorKinds: kinds(failing, []) });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const names = await toolNames(f);
    expect(ofKind(names, "microsoft")).toEqual([]);
    expect(ofKind(names, "slack").length).toBeGreaterThan(0);
    expect(names).toContain("reply");
    expect((await status(f))!.degraded).toEqual([{ what: "connector Microsoft To Do's tools", reason: "its tools could not be made, so bots don't get them" }]);
    const summaries = (await f.api("GET", `/api/houses/${FIXTURE.house}/connectors`))!.body as ConnectorSummary[];
    expect(summaries.find((each) => each.kind === "microsoft")).toMatchObject({ trouble: "its tools could not be made, so bots don't get them" });
    expect(summaries.find((each) => each.kind === "microsoft")).not.toHaveProperty("notWorking");
    // Logged redacted of the connector's own tokens.
    expect(f.lines.some((line) => line.includes("connector Microsoft To Do's tools: not offered: the Microsoft tools could not be made: access token"))).toBe(true);
    expect(f.lines.filter((line) => line.includes("fake-access-token"))).toEqual([]);
    // Its tools failing alone take nothing from its accounts: its own paths answer, never that it isn't working.
    expect((await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/microsoft`))!.status).toBe(200);

    failing.tools = false;
    await f.reload();
    expect((await status(f))!.degraded).toBeUndefined();
    expect(ofKind(await toolNames(f), "microsoft").length).toBeGreaterThan(0);
  } finally {
    await daemon.stop();
  }
});

test("a connector that cannot be made: the start succeeds, one line says so everywhere, removals wait for it; a reload that makes it offers its tools at once", async () => {
  const f = await withMicrosoft();
  f.runtime.output = () => "READY";
  const failing: Failing = { build: true };
  const daemon = await f.start({ connectorKinds: kinds(failing, []) });
  const said: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => { said.push(line); });
  try {
    await waitFor(() => f.gateway.policy.tokens.some((entry) => entry.pet === FIXTURE.bot), 5000);
    const reason = "it could not be started, so its bots can't use it";
    // One line for it, not one more for its tools.
    expect((await status(f))!.degraded).toEqual([{ what: "connector Microsoft To Do", reason }]);
    expect(ofKind(await toolNames(f), "microsoft")).toEqual([]);
    expect(ofKind(await toolNames(f), "mail").length).toBeGreaterThan(0);
    // Its error's words withheld from the log: its own secrets could not be read to redact them.
    expect(f.lines.filter((line) => line.includes(`connector Microsoft To Do is not working: ${reason}`)).map((line) => line.slice(line.indexOf("connector")))).toEqual([`connector Microsoft To Do is not working: ${reason}: [Error; details withheld: it could not be made, so its secrets are unknown, and the error's words may quote them]`]);
    // `house connector ls`: why it is not working, alone.
    await runConnectors(f.paths, "connector", ["ls", FIXTURE.house], {});
    expect(said.filter((line) => line.startsWith("Microsoft To Do"))).toEqual([`Microsoft To Do (microsoft)  not working: ${reason}`]);
    expect(said[said.indexOf(`Microsoft To Do (microsoft)  not working: ${reason}`) + 1]).not.toBe("  no accounts");
    // `house connector add` refuses it, with why.
    await expect(runConnectors(f.paths, "connector", ["add", FIXTURE.house, "microsoft"], {})).rejects.toThrow(`Microsoft To Do isn't working right now: ${reason}`);
    // Its admin paths say why.
    const answer = await f.api("GET", `/api/houses/${FIXTURE.house}/connectors/microsoft`);
    expect(answer!.status).toBe(503);
    // Removing the workspace waits for it: Household can't tell which bots its accounts have.
    const removal = await f.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`);
    expect([removal!.status, (removal!.body as { error: string }).error]).toEqual([400, "connector Microsoft To Do is not working now (house doctor says why): try again once it works"]);
    expect((await f.config.load()).houses.map((house) => house.name)).toEqual([FIXTURE.house]);

    failing.build = false;
    await f.reload();
    expect((await status(f))!.degraded).toBeUndefined();
    expect(ofKind(await toolNames(f), "microsoft").length).toBeGreaterThan(0);
  } finally {
    log.mockRestore();
    await daemon.stop();
  }
});
