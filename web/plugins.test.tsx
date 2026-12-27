import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConnectorForgets, PluginRow, PluginSettingsForm, PluginsSection, SettingsFields, savedWords, settingsDraft, settingsFromDraft } from "./components/plugins";
import type { PluginView } from "./api";
import { settingFields } from "../src/core/plugin-settings";

const plugin = (over: Partial<PluginView> = {}): PluginView => ({
  id: "notes", label: "Notes", description: "Keeps notes.", version: "1.0.0", source: "local", enabled: true, state: "active",
  grants: [{ grant: "bot-tools", words: "adds tools to bots" }], unstable: false, ports: [], provides: [], ...over,
});

test("a plugin's row: where it comes from, its state in words, what it may do, its switch", () => {
  const html = renderToStaticMarkup(<PluginRow plugin={plugin()} onToggle={() => {}} />);
  expect(html).toContain("<strong>Notes</strong>");
  expect(html).toContain("notes 1.0.0 · local");
  expect(html).toContain(">On<");
  expect(html).toContain("It may: adds tools to bots.");
  expect(html).toContain('aria-checked="true"');
  const failed = renderToStaticMarkup(<PluginRow plugin={plugin({ source: "bundled", state: "failed", reason: "Household stopped twice while starting it (during describe)", breaker: true, ports: [] })} onToggle={() => {}} />);
  expect(failed).toContain("built in");
  expect(failed).toContain("Failed: Household stopped twice while starting it (during describe)");
  expect(failed).toContain('aria-checked="true"'); // still on in household.yaml: the switch turns it off
  expect(failed).toContain(">Try again</button>");
  const off = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "failed", enabled: false, reason: "code missing" })} onToggle={() => {}} />);
  expect(off).toContain('aria-checked="false"');
  expect(off).not.toContain("Try again");
  expect(renderToStaticMarkup(<PluginRow plugin={plugin({ ports: [8123], unstable: true })} onToggle={() => {}} />)).toContain("Listens on port 8123.");
  expect(renderToStaticMarkup(<PluginRow plugin={plugin({ outbound: { dispatched: 12, refused: 1 } })} onToggle={() => {}} />)).toContain("Connects outward since Household started: 12 requests sent, 1 refused.");
  expect(renderToStaticMarkup(<PluginRow plugin={plugin()} onToggle={() => {}} />)).not.toContain("Connects outward");
});

test("the section says a plugin runs as Household, and how to add one", () => {
  const html = renderToStaticMarkup(<PluginsSection notify={() => {}} />);
  expect(html).toContain("A plugin runs as Household and could read every secret it holds: add only code you trust as much as Household itself.");
  expect(html).toContain("<code>house plugin add &lt;folder&gt;</code>");
});

test("a plugin's row lists the deleted bots' data it still keeps, and offers deleting it without the archive", () => {
  const pending = [
    { id: 1, house: "work", pet: "old", since: Date.UTC(2026, 11, 1), archive: "work/old-20261201T000000Z" },
    { id: 2, house: "work", pet: "older", since: Date.UTC(2026, 11, 2) },
  ];
  const html = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "failed", reason: "could not finish a deleted bot's data", pending, pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(html).toContain("It still keeps data of 2 deleted bots, archived and cleared when it is next on:");
  expect(html).toContain("work/old (since ");
  expect(html).toContain("to be archived, then cleared");
  expect(html).toContain("to be cleared (its files were deleted)");
  expect(html).toContain(">Delete without archive</button>");
  // Every one decided already: nothing more to offer.
  const decided = renderToStaticMarkup(<PluginRow plugin={plugin({ pending: [{ ...pending[0]!, withoutArchive: { by: "admin", at: 1 } }], pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(decided).toContain("to be deleted without its archive, as you chose");
  expect(decided).not.toContain("Delete without archive");
  expect(renderToStaticMarkup(<PluginRow plugin={plugin()} onToggle={() => {}} onFinish={() => {}} />)).not.toContain("deleted bot");
  // Simply off, nothing failed: listed, no way out offered (nothing needs one).
  const off = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "disabled", enabled: false, pending })} onToggle={() => {}} onFinish={() => {}} />);
  expect(off).toContain("archived and cleared when it is next on");
  expect(off).not.toContain("Delete without archive");
  // On and not working fully because finishing fails: said so, the way out offered.
  const degraded = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "degraded", reason: "could not finish a deleted bot's data", pending, pendingFailing: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(degraded).toContain("archived and cleared at each reload until it works");
  expect(degraded).toContain(">Delete without archive</button>");
});

test("a plugin that gives no way to clear a bot's data: off, it offers to forget the deletions (its data staying); on, it says to turn it off", () => {
  const pending = [{ id: 1, house: "work", pet: "old", since: Date.UTC(2026, 11, 1) }];
  const off = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "failed", pending, pendingFailing: true, pendingUnclearable: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(off).toContain(">Forget these deletions</button>");
  expect(off).toContain("forgetting these deletions leaves what it kept in its tables");
  expect(off).not.toContain("Delete without archive");
  const on = renderToStaticMarkup(<PluginRow plugin={plugin({ state: "degraded", pending, pendingFailing: true, pendingUnclearable: true })} onToggle={() => {}} onFinish={() => {}} />);
  expect(on).toContain("turn it off to forget these deletions");
  expect(on).not.toContain("Forget these deletions</button>");
});

/** A fixture plugin's settings: each kind the manifest's subset has. */
const fields = settingFields({
  settings: {
    type: "object",
    properties: {
      greeting: { type: "string", title: "Greeting", description: "What it says first.", default: "hi", maxLength: 10 },
      tone: { type: "string", title: "Tone", enum: ["calm", "loud"], default: "calm" },
      level: { type: "integer", title: "Level", minimum: 1, maximum: 5 },
      verbose: { type: "boolean", title: "Verbose", description: "Says more.", default: false },
    },
    required: ["level"],
  },
});
const values = { greeting: "hi", tone: "calm", level: 2, verbose: false };
/** What household.yaml has written: the level only; the others are their defaults. */
const written = { level: 2 };
const start = { written, draft: settingsDraft(fields, written) };

test("a plugin with settings shows them on its row; one without does not", () => {
  expect(renderToStaticMarkup(<PluginRow plugin={plugin({ hasSettings: true })} onToggle={() => {}} notify={() => {}} />)).toContain("Settings");
  expect(renderToStaticMarkup(<PluginRow plugin={plugin()} onToggle={() => {}} notify={() => {}} />)).not.toContain("Settings");
});

test("the settings form is drawn from the schema: text, a choice, a whole number, a switch, each with its words; defaults as placeholders", () => {
  const html = renderToStaticMarkup(<PluginSettingsForm view={{ plugin: plugin(), fields, values, written }} onSaved={() => {}} notify={() => {}} />);
  expect(html).toContain(">Greeting</label>");
  expect(html).toContain('placeholder="hi" class="control" autoComplete="off" value=""'); // not written: empty, its default shown
  expect(html).toContain('">One of calm, loud.</p>'); // a choice's default is its empty option
  expect(html).toContain("What it says first. Text, at most 10 characters; hi if left empty.");
  expect(html).toContain("<select");
  expect(html).toContain('<option value="" selected="">Default (calm)</option>');
  expect(html).toContain('<option value="loud">loud</option>');
  expect(html).toContain('inputMode="numeric"');
  expect(html).toContain("A whole number from 1 to 5.");
  expect(html).toContain('value="2"');
  expect(html).toContain('role="switch" aria-checked="false"');
  expect(html).toContain("Says more.");
  expect(html).toContain(">Save settings</button>");
  const wrong = renderToStaticMarkup(<PluginSettingsForm view={{ plugin: plugin(), fields, values, written: { level: 9 }, problem: "Level must be at most 5" }} onSaved={() => {}} notify={() => {}} />);
  expect(wrong).toContain("household.yaml has a setting it does not take: Level must be at most 5. Fix it below; a setting this version of the plugin doesn&#x27;t have is dropped when you save.");
  expect(wrong).not.toContain("default is shown");
  expect(wrong).toContain('value="9"'); // the wrong one as written, to fix
});

test("saving sends only what the owner changed, typed, to be merged: no default written that nobody chose, no change made meanwhile undone", () => {
  expect(start.draft).toEqual({ greeting: "", tone: "", level: "2", verbose: false });
  // Nothing changed: nothing sent (what is written stays, merged).
  expect(settingsFromDraft(fields, start.draft, start)).toEqual({ settings: {} });
  // A switch turned on, a choice made, a number typed: those, typed.
  expect(settingsFromDraft(fields, { ...start.draft, tone: "loud", level: " 4 ", verbose: true }, start)).toEqual({ settings: { tone: "loud", level: 4, verbose: true } });
  // One written and emptied goes back to its default (null); the written ones not changed are not sent.
  const all = { written: { greeting: "hey", verbose: false, level: 3 }, draft: settingsDraft(fields, { greeting: "hey", verbose: false, level: 3 }) };
  expect(settingsFromDraft(fields, { ...all.draft, greeting: "" }, all)).toEqual({ settings: { greeting: null } });
  // Checked as they will be: emptying the required one (written) is refused, though nothing else is sent.
  expect(settingsFromDraft(fields, { ...all.draft, level: "" }, all)).toEqual({ field: "level", error: "Level is required" });
  // A wrong one written and left alone is refused under its field, to fix.
  const wrong = { written: { level: 9 }, draft: settingsDraft(fields, { level: 9 }) };
  expect(settingsFromDraft(fields, { ...wrong.draft, verbose: true }, wrong)).toEqual({ field: "level", error: "Level must be at most 5" });
  // A name every object has is never read as a value.
  expect(settingsDraft(fields, Object.create({ greeting: "inherited" }) as Record<string, unknown>).greeting).toBe("");
});

test.each([
  [{ level: "9" }, "level", "Level must be at most 5"],
  [{ level: "9".repeat(30) }, "level", "Level must be at most 5"],
  [{ level: "three" }, "level", "Level must be a whole number"],
  [{ level: "" }, "level", "Level is required"],
  [{ greeting: "x".repeat(11) }, "greeting", "Greeting must be at most 10 characters"],
])("a bad value is refused under its field, in the field's own words: %j", (change, field, error) => {
  const read = settingsFromDraft(fields, { ...start.draft, ...change }, start);
  expect(read).toEqual({ field, error });
  const html = renderToStaticMarkup(<SettingsFields fields={fields} draft={start.draft} error={read as { field: string; error: string }} onChange={() => {}} />);
  expect(html).toContain(`<p id="${/id="([^"]+)-error"/.exec(html)![1]}-error" class="error">${error}</p>`);
  // Under the field it is about: the error follows that field's label.
  const label = fields.find((each) => each.name === field)!.label;
  expect(html.indexOf(error)).toBeGreaterThan(html.indexOf(`>${label}</label>`));
  const next = fields[fields.findIndex((each) => each.name === field) + 1];
  if (next) expect(html.indexOf(error)).toBeLessThan(html.indexOf(`>${next.label}<`));
});

test("saving says which names were dropped: ones this version of the plugin doesn't have", () => {
  expect(savedWords("Tuned", {})).toBe("Tuned: settings saved");
  expect(savedWords("Tuned", { dropped: ["fancy"] })).toBe("Tuned: settings saved; dropped fancy: this version of the plugin doesn't have it");
  expect(savedWords("Tuned", { dropped: ["a", "b"], applying: true })).toBe("Tuned: settings saved; dropped a, b: this version of the plugin doesn't have them (still applying)");
});

test("a connector plugin's connections of removed workspaces still to forget are listed, as house plugin pending lists them", () => {
  const rows = [{ kind: "ledger", house: "old-work", connection: "conn-1", since: Date.UTC(2026, 11, 1) }];
  const off = renderToStaticMarkup(<ConnectorForgets rows={rows} on={false} />);
  expect(off).toContain("It still has to forget a connection of removed workspaces, forgotten when it is next on:");
  expect(off).toContain("old-work: ledger connection conn-1 (workspace removed ");
  expect(renderToStaticMarkup(<ConnectorForgets rows={[...rows, { ...rows[0]!, connection: "conn-2" }]} on />)).toContain("2 connections of removed workspaces, tried again at each reload");
  expect(renderToStaticMarkup(<ConnectorForgets rows={[]} on />)).toBe("");
});

test("the plugins page says which python3 Household runs plugins' programs with, the words `house status` uses", async () => {
  const { PythonLine } = await import("./components/plugins");
  const { pythonLine } = await import("../src/core/plugin");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine("/usr/local/bin/python3")} />)).toContain("python3 for plugins&#x27; programs: /usr/local/bin/python3");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine(null)} />)).toContain("not found where Household runs");
  expect(renderToStaticMarkup(<PythonLine python={pythonLine(undefined)} />)).toBe("");
});
