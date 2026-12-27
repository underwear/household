import { XMLParser, XMLValidator } from "fast-xml-parser";
import { HouseholdError } from "../core/errors";
import type { XmlNode } from "../core/plugin";

/*
 * Household's one reading of XML (p5-design.md §3.5, D8): fast-xml-parser, pinned exactly in package.json, behind a shape
 * of Household's own (`XmlNode`), built here from the parser's output, never the parser's object model. What it accepts
 * and how it reads it is what the inbox feeds were read with before they were a plugin's (`lib.xml`): a document with a
 * DTD or an entity declaration is refused before it is parsed, as is one the validator refuses; namespace prefixes are
 * dropped (`xml:base` is `base`), values stay text (never numbers), entities and CDATA are decoded, each text piece
 * trimmed. Bounded: at most `maxBytes` of text, 64 levels deep, 100 000 nodes.
 */

const MAX_DEPTH = 64;
const MAX_NODES = 100_000;
/** The parser's own words for an attribute or a text node in its object model, as the feeds were read with. */
const ATTRIBUTE = "@_";
const TEXT = "#text";

/** Why a document is not one `parseXml` reads (one line; what follows names no part of it). */
export const XML_REFUSED = "Expected well-formed XML without a DTD or entity declarations";

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `text` as an `XmlNode` tree under a document node (name ""): each element's attributes (null prototype), its child
 * elements in the order the parser groups them (same-named ones together, at the first one's place), and its own text,
 * its pieces joined as the parser joins them. A refusal is a `HouseholdError` in fixed words (`XML_REFUSED`), or says the
 * bound passed.
 */
export function parseXml(text: string, options: { maxBytes: number }): XmlNode {
  if (typeof text !== "string") throw new HouseholdError(XML_REFUSED);
  const maxBytes = Number.isSafeInteger(options?.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 0;
  if (Buffer.byteLength(text, "utf8") > maxBytes) throw new HouseholdError(`The XML is larger than ${maxBytes} bytes`);
  if (/<!DOCTYPE|<!ENTITY/i.test(text) || XMLValidator.validate(text) !== true) throw new HouseholdError(XML_REFUSED);
  const parsed: unknown = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, parseAttributeValue: false }).parse(text);
  let nodes = 0;
  const node = (name: string, value: unknown, depth: number): XmlNode => {
    if (depth > MAX_DEPTH) throw new HouseholdError(`The XML is nested deeper than ${MAX_DEPTH} levels`);
    if (++nodes > MAX_NODES) throw new HouseholdError(`The XML has more than ${MAX_NODES} elements`);
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    const children: XmlNode[] = [];
    let own = "";
    if (!record(value)) return Object.freeze({ name, attrs: Object.freeze(attrs), children: Object.freeze(children) as XmlNode[], text: value === undefined || value === null ? "" : String(value) });
    for (const [key, inner] of Object.entries(value)) {
      if (key.startsWith(ATTRIBUTE)) attrs[key.slice(ATTRIBUTE.length)] = String(inner);
      else if (key === TEXT) own = String(inner);
      else for (const each of Array.isArray(inner) ? inner : [inner]) children.push(node(key, each, depth + 1));
    }
    return Object.freeze({ name, attrs: Object.freeze(attrs), children: Object.freeze(children) as XmlNode[], text: own });
  };
  return node("", record(parsed) ? parsed : {}, 0);
}
