import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PluginRow, PluginsSection } from "./components/plugins";
import type { PluginView } from "./api";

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
