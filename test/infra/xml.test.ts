import { expect, test } from "bun:test";
import { pluginLib } from "../../src/app/plugin-host";
import { HouseholdError } from "../../src/core/errors";
import type { XmlNode } from "../../src/core/plugin";
import { parseXml, XML_REFUSED } from "../../src/infra/xml";

/* `lib.xml` (p5-design.md §3.5): Household's one reading of XML, in a shape of its own, bounded. */

const parse = (text: string, maxBytes = 2_000_000) => parseXml(text, { maxBytes });
const child = (node: XmlNode, name: string) => node.children.find((each) => each.name === name);
/** A node as plain data, to compare whole. */
const plain = (node: XmlNode): unknown => ({ name: node.name, attrs: { ...node.attrs }, text: node.text, children: node.children.map(plain) });

test("an element's attributes, children (grouped as the parser groups them) and own text", () => {
  const doc = parse(`<?xml version="1.0"?><rss xmlns:dc="x"><channel><item a="1"><dc:creator>Ann</dc:creator>hello <b>x</b> world<b>y</b></item><empty/><other k="v"/></channel></rss>`);
  expect(doc.name).toBe("");
  const channel = child(child(doc, "rss")!, "channel")!;
  expect(plain(channel)).toEqual({
    name: "channel", attrs: {}, text: "", children: [
      { name: "item", attrs: { a: "1" }, text: "helloworld", children: [{ name: "creator", attrs: {}, text: "Ann", children: [] }, { name: "b", attrs: {}, text: "x", children: [] }, { name: "b", attrs: {}, text: "y", children: [] }] },
      { name: "empty", attrs: {}, text: "", children: [] },
      { name: "other", attrs: { k: "v" }, text: "", children: [] },
    ],
  });
  // The declaration is the parser's like any other node; values stay text, never numbers.
  expect(child(doc, "?xml")!.attrs.version).toBe("1.0");
  expect(child(parse("<a><n>007</n></a>").children[0]!, "n")!.text).toBe("007");
});

test("entities and CDATA decoded, pieces trimmed; xml:base read as base", () => {
  const doc = parse(`<feed xml:base="https://example.com/"><t>  <![CDATA[ <p>x</p> ]]> &amp; y</t></feed>`);
  const feed = child(doc, "feed")!;
  expect(feed.attrs.base).toBe("https://example.com/");
  expect(child(feed, "t")!.text).toBe(" <p>x</p> & y");
});

test("attributes are a null-prototype map; a node is frozen", () => {
  const node = child(parse(`<a __proto__="x" constructor="y">t</a>`), "a")!;
  expect(Object.getPrototypeOf(node.attrs)).toBeNull();
  expect(node.attrs.__proto__).toBe("x");
  expect(Object.isFrozen(node)).toBe(true);
  expect(Object.isFrozen(node.children)).toBe(true);
  expect(Object.isFrozen(node.attrs)).toBe(true);
});

test("a DTD, an entity declaration or malformed XML is refused before anything is read", () => {
  for (const text of [`<!DOCTYPE x [<!ENTITY e "boom">]><x>&e;</x>`, `<!doctype html><x/>`, `<x><!ENTITY e "a"></x>`, "<a><b></a>", "not xml at all <", ""]) {
    expect(() => parse(text)).toThrow(XML_REFUSED);
  }
  try { parse("<a><b></a>"); } catch (error) { expect(error).toBeInstanceOf(HouseholdError); }
});

test("bounded: its size, its depth and its count of elements", () => {
  expect(() => parse("<a>" + "x".repeat(100) + "</a>", 50)).toThrow("larger than 50 bytes");
  const deep = (levels: number) => "<a>".repeat(levels) + "</a>".repeat(levels);
  expect(() => parse(deep(64))).not.toThrow();
  expect(() => parse(deep(66))).toThrow("deeper than 64 levels");
  expect(() => parse(deep(65))).toThrow("deeper than 64 levels");
  // Past the parser's own limit, well-formed: the same words, a HouseholdError, never the parser's (review m1).
  for (const levels of [66, 110, 5_000]) {
    const error = (() => { try { parse(deep(levels), 4_000_000); } catch (failure) { return failure; } })();
    expect(error).toBeInstanceOf(HouseholdError);
    expect((error as Error).message).toBe("The XML is nested deeper than 64 levels");
  }
  // The count, exact at its bound: the document node and the root count too.
  expect(() => parse(`<r>${"<i/>".repeat(999_998)}</r>`, 8_000_000)).not.toThrow();
  expect(() => parse(`<r>${"<i/>".repeat(999_999)}</r>`, 8_000_000)).toThrow("more than 1000000 elements");
});

test("a large feed the inboxes read before (5 000 entries of 20 elements, 2 MB at most) is read whole", () => {
  const entry = (n: number) => `<item>${Array.from({ length: 19 }, (_, i) => `<f${i}>${n}</f${i}>`).join("")}</item>`;
  const feed = `<rss><channel><title>t</title>${Array.from({ length: 5_000 }, (_, n) => entry(n)).join("")}</channel></rss>`;
  const channel = child(child(parse(feed, 8_000_000), "rss")!, "channel")!;
  expect(channel.children.filter((each) => each.name === "item")).toHaveLength(5_000);
  // The least elements 2 MB holds: under the bound.
  expect(() => parse(`<r>${"<i/>".repeat(499_990)}</r>`, 2_000_000)).not.toThrow();
});

test("a name the parser won't take is refused in fixed words, a HouseholdError", () => {
  for (const text of ["<constructor>x</constructor>", "<rss><channel><constructor/></channel></rss>", "<rss><__proto__>x</__proto__></rss>"]) {
    const error = (() => { try { return parse(text); } catch (failure) { return failure; } })();
    expect([error instanceof HouseholdError, (error as Error).message]).toEqual([true, XML_REFUSED]);
  }
  // Handed to a plugin: a lib.userError (a HouseholdError), never a failure of the plugin.
  expect(() => pluginLib().xml.parse("<constructor/>", { maxBytes: 100 })).toThrow(XML_REFUSED);
});

test("hostile input is refused or read within its time", () => {
  const started = performance.now();
  for (const text of ["<a>".repeat(200_000), `<r>${"<i a='1' b='2'/>".repeat(60_000)}</r>`, `<a b="${"&amp;".repeat(100_000)}"/>`]) {
    try { parse(text, 4_000_000); } catch (error) { expect(error).toBeInstanceOf(HouseholdError); }
  }
  expect(performance.now() - started).toBeLessThan(10_000);
});

test("plugins are handed it as lib.xml, frozen", () => {
  const lib = pluginLib();
  expect(Object.isFrozen(lib.xml)).toBe(true);
  expect(plain(child(lib.xml.parse("<a k='1'>t</a>", { maxBytes: 100 }), "a")!)).toEqual({ name: "a", attrs: { k: "1" }, text: "t", children: [] });
  expect(() => lib.xml.parse("<!DOCTYPE a><a/>", { maxBytes: 100 })).toThrow(XML_REFUSED);
});

test("fast-xml-parser is imported in one place only (Household's reading), and pinned exactly", async () => {
  const { readdirSync, readFileSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(name) && /from\s+["']fast-xml-parser["']|import\(\s*["']fast-xml-parser["']/.test(readFileSync(path, "utf8"))) importers.push(path);
    }
  };
  walk(join(import.meta.dir, "../../src"));
  walk(join(import.meta.dir, "../../web"));
  expect(importers.map((path) => path.slice(path.lastIndexOf("/src/") + 1))).toEqual(["src/infra/xml.ts"]);
  const manifest = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8")) as { dependencies: Record<string, string> };
  expect(manifest.dependencies["fast-xml-parser"]).toMatch(/^\d+\.\d+\.\d+$/);
});
