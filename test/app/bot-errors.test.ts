import { expect, spyOn, test } from "bun:test";
import { AttachmentFetcher } from "../../src/app/attachments";
import { botErrors, describeError, failureLog, type Failure } from "../../src/app/bot-errors";
import { HouseholdError, OwnerError } from "../../src/core/errors";
import type { Attachment, FileRef } from "../../src/core/attachment";
import type { Message } from "../../src/core/message";
import { internalErrorText, mcpHandler } from "../../src/infra/mcp-server";
import { withFileLock } from "../../src/infra/file-lock";
import { ConfigInvalid } from "../../src/infra/config-schema";
import { tempDir } from "../helpers";
import { join } from "node:path";
import { writeFileSync } from "node:fs";

const context = { house: "work", pet: "sibling", what: "the thing" };

test("a refusal is the bot's to read; anything else is a ref, logged with the error under the same ref", () => {
  const lines: string[] = [];
  const errors = botErrors(failureLog((text) => lines.push(text), () => ["s3cr3t-value"]));
  expect(errors.text(new HouseholdError("Unknown scout run"), context)).toBe("Unknown scout run");
  expect(lines).toEqual([]);
  const told = errors.text(new Error("open /Users/someone/x with s3cr3t-value"), context);
  const ref = /\(ref ([0-9a-f]{8})\)/.exec(told)![1]!;
  expect(told).toBe(internalErrorText(ref));
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith(`bot work/sibling: the thing failed (ref ${ref}): Error: open /Users/someone/x with [redacted]`);
  // An owner's error names host paths: a bot gets a ref for it like any other.
  expect(errors.text(new OwnerError("/Users/someone/.config/household/household.yaml is being edited"), context)).toStartWith("internal error (ref ");
  // A config that would not parse names its path: an owner's error too, wherever a bot's call loaded it.
  const invalid = new ConfigInvalid("/Users/someone/.config/household/household.yaml", "✖ at houses.work");
  expect(invalid).not.toBeInstanceOf(HouseholdError);
  expect(errors.text(invalid, context)).toStartWith("internal error (ref ");
});

test("the ref is never redacted: a secret that looks like the line's own words leaves the head alone", () => {
  const lines: string[] = [];
  const record = failureLog((text) => lines.push(text), () => ["work/sibling", "failed (ref"]);
  record({ ...context, ref: "0123abcd", error: new Error("work/sibling failed (ref x)") });
  expect(lines[0]).toStartWith("bot work/sibling: the thing failed (ref 0123abcd): Error: [redacted] [redacted] x)");
});

test("whatever was thrown, and whatever fails while logging it, a line with the ref is written somewhere", () => {
  const lines: string[] = [], fallback: string[] = [];
  const hostile = { toString() { throw new Error("no"); } };
  expect(describeError(hostile)).toBe("[an error that cannot be shown as text]");
  failureLog((text) => lines.push(text))({ ...context, ref: "00000001", error: hostile });
  expect(lines).toEqual(["bot work/sibling: the thing failed (ref 00000001): [an error that cannot be shown as text]"]);
  // Redaction fails: the ref, the error's kind and why when a HouseholdError says it, never the error's words.
  failureLog((text) => lines.push(text), () => { throw new Error("config gone"); })({ ...context, ref: "00000002", error: new Error("x") });
  expect(lines.at(-1)).toBe("bot work/sibling: the thing failed (ref 00000002): [Error; details withheld: they could not be redacted]");
  failureLog((text) => lines.push(text), () => { throw new HouseholdError("connector Google's saved data could not be read"); })({ ...context, ref: "00000004", error: new TypeError("sent secret-words-of-the-error") });
  expect(lines.at(-1)).toBe("bot work/sibling: the thing failed (ref 00000004): [TypeError; details withheld: connector Google's saved data could not be read]");
  // The log itself fails: the fallback (the service's stderr) gets the ref, not silence.
  failureLog(() => { throw new Error("disk full"); }, undefined, (text) => fallback.push(text))({ ...context, ref: "00000003", error: new Error("x") });
  expect(fallback).toEqual(["bot work/sibling: the thing failed (ref 00000003) [the log could not be written]"]);
});

test("the MCP server writes a line to stderr when even the failure log throws", async () => {
  const written: string[] = [];
  const spy = spyOn(process.stderr, "write").mockImplementation(((text: string) => { written.push(String(text)); return true; }) as typeof process.stderr.write);
  try {
    const handle = mcpHandler<string>({ name: "household", version: "1" }, [
      { name: "t", description: "", inputSchema: { type: "object" }, async call() { throw new Error("internal"); } },
    ], (failure: unknown) => { void (failure as Failure); throw new Error("log down"); });
    const response = await handle("x", new Request("http://x/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "t", arguments: {} } }) }));
    const text = ((await response.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text;
    const ref = /\(ref ([0-9a-f]{8})\)/.exec(text)![1]!;
    expect(written).toEqual([`household: tool t failed (ref ${ref}); its log entry could not be written\n`]);
  } finally { spy.mockRestore(); }
});

test("a file that did not come: a refusal says why, Household's own failure only a ref", async () => {
  const logs: string[] = [];
  const log = { info: (text: string) => logs.push(text), error: (text: string) => logs.push(`ERROR ${text}`) };
  const message = (attachments: Attachment[]) => ({ id: 1, attachments, header: { event: { kind: "message", id: "m3" } } }) as unknown as Message;
  const file: Attachment = { kind: "document", file: "f" as FileRef, name: "a.pdf" };
  const failing = (error: Error) => new AttachmentFetcher(async () => { throw error; }, { save: async () => "x" }, log, () => "UTC", { retriesMs: [], attemptMs: 1000 });
  const internal = await failing(new Error("fetch https://api.example/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/getFile from /Users/someone")).fetch("work", "sibling", "/home/agent", message([file]));
  expect(internal[0]!.failed).toMatch(/^not downloaded: internal error \(ref [0-9a-f]{8}\)/);
  expect(internal[0]!.failed).not.toContain("/Users/");
  expect(logs.some((line) => line.includes("/Users/someone") && !line.includes("AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"))).toBe(true);
  const refused = await failing(new HouseholdError("too big")).fetch("work", "sibling", "/home/agent", message([file]));
  expect(refused[0]!.failed).toBe("not downloaded: too big");
});

test("a config lock held by someone else is the owner's to read, not a bot's", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, "");
  writeFileSync(`${path}.lock`, String(process.pid));
  const error = await withFileLock(path, async () => "ran", 100).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(OwnerError);
  expect(error).not.toBeInstanceOf(HouseholdError);
});
