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
