import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { doctor } from "../../src/app/doctor";
import { importHousehold } from "../../src/app/import";
import { homesRoot, homeVolume } from "../../src/app/homes";
import { pluginsDir } from "../../src/app/plugin-host";
import type { MessageRef, SenderRef } from "../../src/core/channel";
import { connect } from "node:net";
import { runCommand } from "../../src/infra/process";
import { MICROSANDBOX_VERSION } from "../../src/infra/microsandbox-runtime";
import { tempDir, waitFor } from "../helpers";
import { FIXTURE } from "./household-fixture";
import { A, B, CORE_A, ENDPOINT, ENDPOINT_TOKEN, GUEST, OWNER, QUEUED_THROUGH_ENDPOINT, S, VM_A, VM_B, VM_S, configSnapshot, localPlugin, exported, baseline, live, LIVE, LIVE_HTTP_OFF, endpointProblem, gateFixture, given, noPilots, snapshot, spiedPlugins, unchanged, unspy, type Gate, type Source, type Spied } from "./plugins-gate-fixture";

/*
 * The step-3 gate's scenarios (p3-design.md §10) for the pilots on and off in a running Household, on the gate's seed
 * (plugins-gate-fixture.ts): run with the pilots as Household ships them (plugins-gate.test.ts), and again as local
 * copies added with --override (plugins-gate-local.test.ts, the "local folder" row). Each scenario starts from a fresh
 * seed with both pilots on (the baseline: the snapshot every later one is compared with), then does what its row says.
 */

const memoryPath = (pet: string, rest = "") => `/api/houses/${FIXTURE.house}/pets/${pet}/plugins/memory/entries${rest}`;
const oldMemoryPath = (pet: string, rest = "") => `/api/houses/${FIXTURE.house}/pets/${pet}/memory${rest}`;

/** A message from A to its sideworker (`house_send`): what S is given with it. */
async function toWorker(g: Gate, words: string): Promise<string> {
  await g.call(A, "house_send", { to: S, text: words });
  await waitFor(() => given(g, VM_S, words) !== undefined, 5000);
  return given(g, VM_S, words)!;
}

/** The deletions in force, as the daemon recorded them. */
const deleting = (g: Gate, pet: string) => g.read((store) => (JSON.parse(store.get("deletions.v1") ?? "[]") as { pet: string }[]).some((intent) => intent.pet === pet));
const rowsOf = (g: Gate, pet: string) => (snapshot(g).memory.rows as { pet: string }[]).filter((row) => row.pet === pet);

/** The gate's scenarios, with the pilots from `source`. */
export function gateRows(source: Source): void {
  afterEach(unspy);
  describe(`the pilots ${source === "bundled" ? "as Household ships them" : "as local copies (--override)"}`, () => {
    test(`zero plugins (${source === "bundled" ? "none bundled; " : ""}both off in household.yaml): Household runs, its API, admin, status, doctor and export work; the endpoint is closed, http owners trust nobody, no memory for A, B or S; A and B answer in the web chat; nothing is lost`, async () => {
      const g = await gateFixture({ source });
      const { daemon, before } = await baseline(g);
      await daemon.stop();
      const healthy = async () => ({ ok: true, stdout: "", stderr: "" });
      for (const variant of source === "bundled" ? ["none bundled", "both off"] as const : ["both off"] as const) {
        if (variant === "both off") { await g.config.setPlugin("http-channel", { enabled: false }); await g.config.setPlugin("memory", { enabled: false }); }
        const running = await g.start(variant === "none bundled" ? { plugins: { bundled: noPilots() } } : {});
        try {
          unchanged(g, before);
          // Household runs: its status, its API, the admin's page.
          const status = await g.status();
          expect(status.state).toBe("running");
          expect(status.plugins).toBeUndefined(); // none failed, none listening
          expect(await g.plugins()).toEqual(variant === "none bundled" ? {} : { "http-channel": "disabled", memory: "disabled" });
          expect((await g.api("GET", `/api/houses/${FIXTURE.house}`))!.status).toBe(200);
          expect((await fetch((status.web as { url: string }).url)).status).toBe(200);
          // `house doctor`: nothing wrong (its runtime answers as the pinned one); the endpoint and its owner said, as warnings.
          const msb = async (args: string[]) => ({ ok: true, stdout: args[0] === "--version" ? `msb ${MICROSANDBOX_VERSION}` : "", stderr: "" });
          const findings = await doctor({ paths: g.paths, config: g.config, agents: g.agents, run: healthy, msb, released: async () => "released", messengers: { checkBots: async () => [] }, ...(variant === "none bundled" ? { bundled: noPilots() } : {}) });
          expect(findings.filter(({ ok }) => !ok)).toEqual([]);
          const warned = findings.filter((finding) => (finding as { warning?: true }).warning).map(({ text }) => text);
          expect(warned).toContainEqual(variant === "none bundled"
            ? "channel http-endpoint of workspace work: this Household has no messenger for its kind 'http-endpoint' (one removed, or the config is from a newer Household): it is unavailable and stays in the config as it is, its history kept"
            : "channel http-endpoint of workspace work: unavailable: it needs plugin HTTP channel, which is off (Settings → Plugins, or `house plugin enable http-channel`); it stays in the config as it is, its history kept, and opens once the plugin is on");
          expect(warned.some((text) => text.startsWith("workspace work: owner 2 ") && text.includes("makes nobody an owner"))).toBe(true);
          // The endpoint: unavailable, said so, its port closed.
          expect(await endpointProblem(g)).toMatch(variant === "none bundled" ? /^this Household has no messenger for its kind 'http-endpoint'/ : /^unavailable: it needs plugin HTTP channel, which is off/);
          expect(await g.listening()).toBe(false);
          expect(await g.post("anyone there?")).toEqual({ refused: expect.any(String) });
          // An owner on `http` is no one now: a sender who goes by the endpoint's caller's name elsewhere is a guest.
          // Whoever goes by the endpoint's path on the Telegram-kind chat (its fake channel's sender `fake.user.<id>`).
          expect(await g.sayInChat("fake.user.homepod" as SenderRef, "I am the HomePod")).toBe("guest");
          expect(await g.sayInChat(OWNER, "owner still here")).toBe("owner");
          expect(await g.sayInChat(GUEST, "guest still here")).toBe("guest");
          // No memory tools or block for A, B or S.
          expect([await g.memoryTools(A), await g.memoryTools(B), await g.memoryTools(S)]).toEqual([[], [], []]);
          // A and B answer in the web chat; what they are given has no memory block.
          for (const [pet, vm] of [[A, VM_A], [B, VM_B]] as const) {
            expect((await g.webWrite(pet, `hello ${pet}, ${variant}`))!.status).toBe(200);
            expect(await g.answer(pet, `hello ${pet}, ${variant}`, `${pet} here`)).toMatchObject({ place: expect.stringMatching(/^pet:/) });
            expect(given(g, vm, `hello ${pet}, ${variant}`)).not.toContain("household-memory");
            expect((await g.webEntries(pet)).map((entry) => (entry as { body?: { text?: string } }).body?.text)).toContain(`${pet} here`);
          }
          // Nor for S, which A writes to.
          expect(await toWorker(g, `to the worker, ${variant}`)).not.toContain("household-memory");
          // What each would be sent now, as the daemon makes it: no memory block.
          expect([g.hasMemoryBlock(A), g.hasMemoryBlock(B), g.hasMemoryBlock(S)]).toEqual([false, false, false]);
          // The owner trusted through the chat; no endpoint to trust through; Household's own ports listening, no plugin's.
          expect(await live(g)).toEqual(LIVE_HTTP_OFF);
        } finally {
          await running.stop();
        }
        before.lastPlaces = snapshot(g).lastPlaces; // the bots' last places are the web chat now, where they answered
        // `house export` after it: the database whole (memory's tables in it), with no plugin to ask.
        const archive = await exported(g, `zero-plugins-${variant.replace(" ", "-")}.tar.gz`);
        expect((await runCommand(["tar", "-tzf", archive])).stdout).toContain("household.db");
      }
      // Both on again: everything back as it was.
      await g.config.setPlugin("http-channel", { enabled: true });
      await g.config.setPlugin("memory", { enabled: true });
      const again = await g.start();
      try {
        expect(await g.plugins()).toEqual({ "http-channel": "active", memory: "active" });
        expect(await g.memoryTools(A)).toHaveLength(6);
        expect(await g.call(A, "memory_get", { key: "core" })).toMatchObject({ value: CORE_A, revision: 2 });
        const asked = g.post("back again?");
        await g.answer(A, "back again?", "Yes.");
        expect(await asked).toEqual({ status: 200, text: "Yes." });
      } finally {
        await again.stop();
      }
    }, 60_000);

    test("HTTP off with a request waiting and one arriving: the waiting one is answered, the port closes; A's reply to it goes nowhere else; B is unaffected; memory works; nothing is lost", async () => {
      const g = await gateFixture({ source });
      const { bundled, spied } = spiedPlugins();
      const { daemon, before } = await baseline(g, { plugins: { bundled } });
      try {
        const waiting = g.post("are you there?");
        await waitFor(() => given(g, VM_A, "are you there?") !== undefined, 5000);
        // A request under way on a connection of its own, its headers not all sent yet as the plugin is turned off.
        const late = connect(g.port, "127.0.0.1");
        await new Promise((resolve) => late.once("connect", resolve));
        let lateAnswer = "";
        late.on("data", (data) => { lateAnswer += data.toString(); });
        late.write(`POST /${ENDPOINT} HTTP/1.1\r\nHost: endpoint\r\n`);
        const [old] = spied.http;
        const takes = old!.takes;
        const turnedOff = Date.now();
        expect((await g.api("POST", "/api/plugins/http-channel/disable", {}))!.status).toBe(200);
        // Answered as it was turned off (the endpoint waits 20 s for a turn), with its reply text; then nothing listens.
        expect(await waiting).toEqual({ status: 200, text: "Got it." });
        expect(Date.now() - turnedOff).toBeLessThan(10_000);
        expect(await g.listening()).toBe(false);
        expect(await g.post("one arriving")).toEqual({ refused: expect.any(String) });
        // The request whose headers end after it went off: the old activation's server refuses it (404), its endpoint
        // never handed it.
        late.write(`Authorization: Bearer ${ENDPOINT_TOKEN}\r\nContent-Length: 4\r\n\r\nlate`);
        await waitFor(() => lateAnswer.includes("\r\n\r\n"), 5000);
        late.destroy();
        expect(lateAnswer).toStartWith("HTTP/1.1 404 ");
        expect(old!.takes).toBe(takes);
        // What core gave the old endpoint to pass messages on: a message through it now is dropped, never kept.
        const kept = snapshot(g).messages.length;
        for (const onMessage of old!.onMessage) await onMessage({ kind: "text", ref: "http.homepod.after" as MessageRef, from: { ref: "http.homepod" as SenderRef, name: "HTTP caller" }, external: {}, text: "through the old endpoint" }).catch(() => undefined);
        expect(old!.onMessage.length).toBeGreaterThan(0);
        expect(snapshot(g).messages.length).toBe(kept);
        expect(await endpointProblem(g)).toMatch(/^unavailable: it needs plugin HTTP channel, which is off/);
        unchanged(g, before);
        // A answers the request it was given: its place is closed, so the reply is refused, and sent nowhere else.
        expect(await g.answer(A, "are you there?", "A late answer")).toEqual({ error: expect.stringContaining("not open") });
        expect(g.channel!.calls.filter((call) => call.includes("A late answer"))).toEqual([]);
        expect(JSON.stringify(await g.webEntries(A))).not.toContain("A late answer");
        // B is unaffected; A's memory works.
        expect((await g.webWrite(B, "still here, B?"))!.status).toBe(200);
        expect(await g.answer(B, "still here, B?", "Yes, B.")).toMatchObject({ place: `pet:${B}@c3` });
        expect(await g.call(A, "memory_get", { key: "core" })).toMatchObject({ value: CORE_A, revision: 2 });
        expect(given(g, VM_B, "still here, B?")).toContain("household-memory");
        expect([g.hasMemoryBlock(A), g.hasMemoryBlock(B), g.hasMemoryBlock(S)]).toEqual([true, true, true]);
        before.lastPlaces = snapshot(g).lastPlaces; // B answered in the web chat
        unchanged(g, before);
        expect(await live(g)).toEqual(LIVE_HTTP_OFF);
      } finally {
        await daemon.stop();
      }
    }, 60_000);

    test("memory off during a memory_set: the call commits or fails whole; the tools and the block are gone at once; its routes answer 409; the endpoint still answers; nothing is lost", async () => {
      const g = await gateFixture({ source });
      const { daemon, before } = await baseline(g);
      try {
        const [set, off] = await Promise.all([
          g.call(A, "memory_set", { key: "gate.note", value: "Written as memory goes off.", revision: 0 }),
          g.api("POST", "/api/plugins/memory/disable", {}),
        ]);
        expect(off!.status).toBe(200);
        const after = snapshot(g);
        if ("error" in set) expect(after.memory).toEqual(before.memory);
        else {
          // Committed whole: the entry, its history row and its search index together, nothing else changed.
          expect(set).toMatchObject({ key: "gate.note", revision: 1 });
          const added = (rows: unknown[]) => rows.filter((row) => (row as { key: string }).key === "gate.note");
          expect(added(after.memory.rows)).toHaveLength(1);
          expect(added(after.memory.versions)).toHaveLength(1);
          expect(after.memory.rows.filter((row) => (row as { key: string }).key !== "gate.note")).toEqual(before.memory.rows);
          expect(after.memory.versions.filter((row) => (row as { key: string }).key !== "gate.note")).toEqual(before.memory.versions);
          before.memory = after.memory;
        }
        unchanged(g, before);
        // Gone at once, for A, B and S.
        expect([await g.memoryTools(A), await g.memoryTools(B), await g.memoryTools(S)]).toEqual([[], [], []]);
        expect(await g.call(A, "memory_get", { key: "core" })).toMatchObject({ error: expect.any(String) });
        for (const path of [memoryPath(A), oldMemoryPath(A, "/core")]) {
          expect((await g.api("GET", path))!).toEqual({ status: 409, body: { error: "plugin Memory is off: the bots' memory is kept; turn it on first (Settings → Plugins, or `house plugin enable memory`)" } });
        }
        // The endpoint still answers, and what A is given has no memory block.
        const asked = g.post("what do you remember?");
        expect(await g.answer(A, "what do you remember?", "Nothing now.")).toMatchObject({ place: expect.stringMatching(/^pet:sibling@/) });
        expect(await asked).toEqual({ status: 200, text: "Nothing now." });
        expect(given(g, VM_A, "what do you remember?")).not.toContain("household-memory");
        expect([g.hasMemoryBlock(A), g.hasMemoryBlock(B), g.hasMemoryBlock(S)]).toEqual([false, false, false]);
        unchanged(g, before);
        expect(await live(g)).toEqual(LIVE);
      } finally {
        await daemon.stop();
      }
    }, 60_000);

    test("the workspace switch memory=off: A and S lose memory's tools and block, the owner's routes still work; on again, S has memory_* and A's block, as before", async () => {
      const g = await gateFixture({ source });
      const { daemon, before } = await baseline(g);
      const features = (memory?: boolean) => ({ features: { scouts: true, preview: true, sideworkers: true, inboxes: true, httpChannels: true, ...(memory === undefined ? {} : { memory }) }, preview: { bindAddress: "127.0.0.1", publicHost: "127.0.0.1" } });
      try {
        expect(await toWorker(g, "first, with the switch on")).toContain(`<household-memory>\n{"key":"core","revision":2,"value":${JSON.stringify(CORE_A)}`);
        expect((await g.api("PUT", `/api/houses/${FIXTURE.house}/features`, features(false)))!.status).toBe(200);
        expect([await g.memoryTools(A), await g.memoryTools(S), await g.memoryTools(B)]).toEqual([[], [], []]);
        expect(await toWorker(g, "second, with the switch off")).not.toContain("household-memory");
        expect([g.hasMemoryBlock(A), g.hasMemoryBlock(B), g.hasMemoryBlock(S)]).toEqual([false, false, false]);
        expect((await g.webWrite(A, "no notes now?"))!.status).toBe(200);
        await g.answer(A, "no notes now?", "None.");
        expect(given(g, VM_A, "no notes now?")).not.toContain("household-memory");
        // The owner still reads it, by the plugin's path and the old one.
        for (const path of [memoryPath(A, "/core"), oldMemoryPath(A, "/core")]) expect((await g.api("GET", path))!.body).toMatchObject({ value: CORE_A, revision: 2 });
        expect((await g.api("PUT", `/api/houses/${FIXTURE.house}/features`, features(true)))!.status).toBe(200);
        expect((await g.memoryTools(S)).length).toBe(6);
        expect(await toWorker(g, "third, with the switch on again")).toContain(`<household-memory>\n{"key":"core","revision":2,"value":${JSON.stringify(CORE_A)}`);
        expect([g.hasMemoryBlock(A), g.hasMemoryBlock(B), g.hasMemoryBlock(S)]).toEqual([true, true, true]);
        // household.yaml as it was but for the switch, now written as on.
        expect(configSnapshot(g)).toBe(before.config.replace("      httpChannels: true\n", "      httpChannels: true\n      memory: true\n"));
        before.config = configSnapshot(g);
        before.lastPlaces = snapshot(g).lastPlaces; // A answered in the web chat
        unchanged(g, before);
        expect(await live(g)).toEqual(LIVE);
      } finally {
        await daemon.stop();
      }
    }, 60_000);

    test("restart, then re-enable: the same token works and a wrong one is refused; the queued message was delivered once; memory is identical and the next revision is +1; the old activations are refused everything and their endpoint gets no request (M7)", async () => {
      const g = await gateFixture({ source });
      const { bundled, spied } = spiedPlugins();
      const daemon = await g.start({ plugins: { bundled } });
      let running = daemon;
      try {
        await g.answer(A, "queued before the start", "Done.");
        await g.answer(A, QUEUED_THROUGH_ENDPOINT, "Done too.");
        const first = g.post("before the restart?");
        await g.answer(A, "before the restart?", "Before.");
        expect(await first).toEqual({ status: 200, text: "Before." });
        const before = snapshot(g);
        expect((await g.api("POST", "/api/plugins/http-channel/disable", {}))!.status).toBe(200);
        expect((await g.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
        await running.stop();
        running = await g.start({ plugins: { bundled } });
        expect(await g.plugins()).toEqual({ "http-channel": "disabled", memory: "disabled" });
        expect((await g.api("POST", "/api/plugins/memory/enable", {}))!.body).toMatchObject({ done: "turned on", plugin: { state: "active" } });
        expect((await g.api("POST", "/api/plugins/http-channel/enable", {}))!.body).toMatchObject({ done: "turned on", plugin: { state: "active" } });
        unchanged(g, before);
        // The endpoint: the same token works, a wrong one is refused.
        const asked = g.post("same token?");
        await g.answer(A, "same token?", "Same token.");
        expect(await asked).toEqual({ status: 200, text: "Same token." });
        expect(await g.post("wrong token?", "not-the-endpoint-token-at-all")).toEqual({ status: 401, text: "" });
        // The message queued through the endpoint before the first start reached A once.
        expect(g.sentTo(VM_A).filter((exec) => exec.includes(QUEUED_THROUGH_ENDPOINT))).toHaveLength(1);
        // Memory identical; the next revision follows on.
        expect(snapshot(g).memory).toEqual(before.memory);
        expect(await g.call(A, "memory_set", { key: "core", value: `${CORE_A} Back on Monday.`, revision: 2 })).toMatchObject({ revision: 3 });
        // The old activations (one each before the restart, one each with the plugins off: none): refused everything.
        expect([spied.http.length, spied.memory.length]).toEqual([2, 2]);
        const [oldHttp, newHttp] = spied.http as [Spied["http"][number], Spied["http"][number]];
        const [oldMemory] = spied.memory as [Spied["memory"][number]];
        expect([oldHttp.ctx.signal.aborted, oldMemory.ctx.signal.aborted]).toEqual([true, true]);
        expect([oldHttp.takes, newHttp.takes]).toEqual([1, 1]); // the request before the restart; the one with the right token after

        expect(() => oldMemory.ctx.timers.timeout(() => {}, 10)).toThrow();
        expect(() => oldHttp.ctx.net!.listen!("127.0.0.1", 0, async () => new Response("old"))).toThrow();
        expect(() => oldMemory.ctx.storage!.query("SELECT count(*) AS n FROM pet_memory").all()).toThrow();
        // Its raw tool and route, as its code captured them, reach nothing: what they use is refused.
        const tool = oldMemory.contributions.tools!.tools().find((each) => each.name === "memory_get")!;
        await expect(tool.call({ house: FIXTURE.house, bot: A, agent: A, role: "bot", signal: new AbortController().signal }, { key: "core" })).rejects.toThrow();
        const route = oldMemory.contributions.routes!.find((each) => each.method === "GET" && each.path.endsWith("/:key"))!;
        await expect(Promise.resolve().then(() => route.handle(new Request("http://admin/"), { house: FIXTURE.house, pet: A, key: "core" }))).rejects.toThrow();
        expect(await live(g)).toEqual(LIVE);
      } finally {
        await running.stop();
      }
    }, 60_000);

    test("a bot deleted while memory is off: a pending row, said so; as memory comes on its memory.md is archived (a new archive when its folder was moved away, logged) and its rows cleared before its tools are listed; a new bot of its name starts empty. A drain that keeps failing fails memory; finished without the archive while off, the next enable purges and activates", async () => {
      const g = await gateFixture({ source });
      let archiveFails = false;
      const { bundled, spied } = spiedPlugins({ archiveFails: () => archiveFails });
      const archived = join(homesRoot(g.paths), "archived");
      // Their homes on the host, so a deletion that keeps a bot's files archives them there.
      for (const pet of [A, B]) {
        mkdirSync(join(homesRoot(g.paths), homeVolume(FIXTURE.house, pet)), { recursive: true });
        writeFileSync(join(homesRoot(g.paths), homeVolume(FIXTURE.house, pet), "notes.md"), `What ${pet} wrote.`);
      }
      /** `pet` deleted with its files kept, while memory is off: its pending row (memory named as clearing it later). */
      const deleteWhileOff = async (pet: string) => {
        expect((await g.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
        const removed = (await g.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${pet}?files=keep`))!;
        expect([removed.status, (removed.body as { later?: string[] }).later]).toEqual([200, ["Memory"]]);
        await waitFor(() => !deleting(g, pet), 10_000);
        expect(g.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${pet}: its data in plugin Memory is archived and cleared when that plugin is next on`))).toBe(true);
        // The deletion's own line claims nothing of memory's: it is the plugin's to clear, later.
        const removedLine = g.lines.findLast((line) => line.includes(`removed household.${FIXTURE.house}.${pet} and its Docker disk, as asked`))!;
        expect(removedLine).toContain("; its home archived in ");
        expect(removedLine).not.toContain("memory");
        const row = g.read((store) => store.plugins.pendingOf("memory")).find((each) => each.pet === pet)!;
        expect(existsSync(join(archived, row.archive!, "home", "notes.md"))).toBe(true); // its home, archived
        return row;
      };
      const daemon = await g.start({ plugins: { bundled } });
      try {
        await g.answer(A, "queued before the start", "Done.");
        await g.answer(A, QUEUED_THROUGH_ENDPOINT, "Done too.");
        const kept = snapshot(g).memory;
        const [aRows, bRows] = [rowsOf(g, A), rowsOf(g, B)];
        expect([aRows.length > 0, bRows.length > 0]).toEqual([true, true]);

        // A deleted while off: nothing of its memory cleared yet.
        const rowA = await deleteWhileOff(A);
        expect(snapshot(g).memory).toEqual(kept);
        // On: its memory.md in its archive, its rows cleared, before any of memory's tools is asked for.
        expect((await g.api("POST", "/api/plugins/memory/enable", {}))!.body).toMatchObject({ plugin: { state: "active" } });
        expect(g.read((store) => store.plugins.pendingOf("memory"))).toEqual([]);
        const markdown = readFileSync(join(archived, rowA.archive!, "memory.md"), "utf8");
        expect(markdown).toStartWith(`# Memory of bot ${A} (workspace ${FIXTURE.house})`);
        expect(markdown).toContain(CORE_A);
        expect(rowsOf(g, A)).toEqual([]);
        expect(rowsOf(g, B)).toEqual(bRows);
        expect(spied.memory.at(-1)!.rowsAtFirstTools).toBe(0);
        // A bot made again under its name starts with no memory.
        await g.config.addPet(FIXTURE.house, A, { title: "Sibling", agent: "fake-harness", key: "fake" });
        await g.reload();
        expect((await g.api("GET", memoryPath(A)))!.body).toEqual({ entries: [] });

        // B deleted while off, its archive's folder moved away meanwhile: a new archive of its name, said in the log.
        const rowB = await deleteWhileOff(B);
        const movedAway = join(tempDir(), "moved-away");
        renameSync(join(archived, rowB.archive!), movedAway);
        expect((await g.api("POST", "/api/plugins/memory/enable", {}))!.body).toMatchObject({ plugin: { state: "active" } });
        const fresh = readdirSync(join(archived, FIXTURE.house)).filter((name) => name.startsWith(`${B}-`));
        expect(fresh).toHaveLength(1);
        // (Its name may be the old one's: that is free again, and names go by the second.)
        expect(existsSync(join(movedAway, "memory.md"))).toBe(false);
        expect(existsSync(join(archived, FIXTURE.house, fresh[0]!, "home"))).toBe(false);
        expect(readFileSync(join(archived, FIXTURE.house, fresh[0]!, "memory.md"), "utf8")).toContain("The other bot's own notes about deploy windows.");
        expect(g.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${B}: its archive ${join(archived, rowB.archive!)} was moved or deleted: plugin Memory's data of it goes into ${join(archived, FIXTURE.house, fresh[0]!)}`))).toBe(true);
        expect(rowsOf(g, B)).toEqual([]);

        // The new A writes a note, is deleted while off, and its archive keeps failing as memory comes on: memory fails,
        // A's rows kept, no tools.
        await waitFor(() => g.gateway.policy.tokens.some((entry) => entry.pet === A), 10_000);
        expect(await g.call(A, "memory_set", { key: "core", value: "The second A's note.", revision: 0 })).toMatchObject({ revision: 1 });
        mkdirSync(join(homesRoot(g.paths), homeVolume(FIXTURE.house, A)), { recursive: true });
        writeFileSync(join(homesRoot(g.paths), homeVolume(FIXTURE.house, A), "notes.md"), `What ${A} wrote.`);
        const secondA = rowsOf(g, A);
        const rowAgain = await deleteWhileOff(A);
        archiveFails = true;
        await g.api("POST", "/api/plugins/memory/enable", {});
        expect((await g.plugins()).memory).toMatch(/^failed: could not finish a deleted bot's data \(.*\); `house plugin pending memory` lists what waits/);
        expect(rowsOf(g, A)).toEqual(secondA);
        // Turned off, the owner's choice recorded on the row shown: it waits for memory to be on.
        expect((await g.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
        const pending = (await g.api("GET", "/api/plugins/memory/pending"))!.body as { pending: { id: number; pet: string }[] };
        expect(pending.pending.map((each) => [each.id, each.pet])).toEqual([[rowAgain.id, A]]);
        const finished = (await g.api("POST", "/api/plugins/memory/pending/finish", { withoutArchive: true, rows: [rowAgain.id] }))!;
        expect(finished.body).toMatchObject({ recorded: 1, pending: [{ pet: A, withoutArchive: { by: "cli" } }] });
        expect(rowsOf(g, A)).toEqual(secondA);
        // On: its rows purged with no archive (its archive has no memory.md), and memory runs.
        expect((await g.api("POST", "/api/plugins/memory/enable", {}))!.body).toMatchObject({ plugin: { state: "active" } });
        expect(rowsOf(g, A)).toEqual([]);
        expect(existsSync(join(archived, rowAgain.archive!, "home", "notes.md"))).toBe(true);
        expect(existsSync(join(archived, rowAgain.archive!, "memory.md"))).toBe(false);
        expect(g.lines.some((line) => line.includes(`bot ${FIXTURE.house}/${A}: its data in plugin Memory deleted without its archive, as you chose`))).toBe(true);
        expect(g.read((store) => store.plugins.pendingOf("memory"))).toEqual([]);
      } finally {
        await daemon.stop();
      }
    }, 60_000);

    test("while a deleted bot's memory waits for memory to be on, its name is left behind (leftNames): the workspace taken out of household.yaml by hand, its deletion's plan has it", async () => {
      const g = await gateFixture({ source });
      const { daemon } = await baseline(g);
      try {
        expect((await g.api("POST", "/api/plugins/memory/disable", {}))!.status).toBe(200);
        expect((await g.api("DELETE", `/api/houses/${FIXTURE.house}/pets/${A}?files=keep`))!.status).toBe(200);
        await waitFor(() => !deleting(g, A), 10_000);
        expect(g.read((store) => store.plugins.pendingOf("memory")).map((row) => row.pet)).toEqual([A]);
        // Gone from household.yaml by hand: what is left of the workspace is its VMs (B's, S's) and A, by its pending row.
        const doc = parseDocument(readFileSync(g.paths.configFile, "utf8"));
        doc.deleteIn(["houses", FIXTURE.house]);
        writeFileSync(g.paths.configFile, doc.toString());
        await g.reload();
        const removed = (await g.api("DELETE", `/api/houses/${FIXTURE.house}?files=keep`))!;
        expect(removed.status).toBe(200);
        expect((removed.body as { outcomes?: { pet: string }[] }).outcomes?.map((each) => each.pet)).toContain(A);
      } finally {
        await daemon.stop();
      }
    }, 60_000);

    (source === "bundled" ? test : test.skip)("restore with no plugins: memory's data and its owner's version intact, the endpoint unavailable; enabling restores both. A config with a local plugin on but no code: that plugin is failed, code missing, and nothing loads from elsewhere", async () => {
      const g = await gateFixture({ source });
      const { daemon, before } = await baseline(g);
      // A local plugin added and on, then the archive made: its code is never in it.
      const folder = localPlugin("notes", "export const activate = () => undefined;\n");
      const preview = (await g.api("POST", "/api/plugins", { folder }))!.body as { preview: { nonce: string; digest: string } };
      expect((await g.api("POST", "/api/plugins", { nonce: preview.preview.nonce, confirm: preview.preview.digest }))!.status).toBe(200);
      expect((await g.api("POST", "/api/plugins/notes/enable", {}))!.body).toMatchObject({ plugin: { state: "active" } });
      await daemon.stop();
      const archive = await exported(g, "with-a-local-plugin.tar.gz");
      expect((await runCommand(["tar", "-tzf", archive])).stdout).not.toContain("plugins/");
      for (const file of [g.archive, archive]) {
        // Restored on another computer: no VM of it there (the fixture's are its test instance's), no plugin's code.
        g.runtime.containers.clear();
        rmSync(pluginsDir(g.paths.stateDir), { recursive: true, force: true });
        await importHousehold({ paths: g.paths, runtime: g.runtime, log: () => {} }, file, { force: true });
        const loads: string[] = [];
        const loader = async (load: { folder: string }) => { loads.push(load.folder); throw new Error("nothing loads"); };
        const restored = await g.start({ plugins: { bundled: [], loader } });
        try {
          expect(snapshot(g).memory).toEqual({ ...before.memory, owners: before.memory.owners });
          expect(await endpointProblem(g)).toMatch(/^this Household has no messenger for its kind 'http-endpoint'/);
          expect(await g.listening()).toBe(false);
          expect(await g.plugins()).toEqual(file === archive ? { notes: "failed: code missing: run `house plugin add`" } : {});
          expect(loads).toEqual([]);
        } finally {
          await restored.stop();
        }
        const enabled = await g.start();
        try {
          expect((await g.plugins())["http-channel"]).toBe("active");
          expect(await g.call(B, "memory_get", { key: "core" })).toMatchObject({ value: "The other bot's own notes about deploy windows." });
          const words = `restored from ${file === archive ? "the second" : "the first"}?`;
          const asked = g.post(words);
          await g.answer(A, words, "Restored.");
          expect(await asked).toEqual({ status: 200, text: "Restored." });
        } finally {
          await enabled.stop();
        }
      }
    }, 60_000);
  });
}
