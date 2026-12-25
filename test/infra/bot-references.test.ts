import { knownChannelKinds } from "../../src/app/kinds";
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { z } from "zod";
import { BOT_REFERENCE, PET_NAME_PATTERN } from "../../src/core/names";
import { CONFIG_VERSION } from "../../src/infra/config-migrations";
import { configSchemas } from "../../src/infra/config-schema";

const householdFileSchema = configSchemas([]).householdFile;
import { ConfigStore } from "../../src/infra/config-store";
import { tempDir } from "../helpers";

/** A schema's definition as zod 4 keeps it: only what the walk reads. */
interface Def { type: string; shape?: Record<string, z.ZodType>; element?: z.ZodType; innerType?: z.ZodType; in?: z.ZodType; out?: z.ZodType; options?: z.ZodType[]; left?: z.ZodType; right?: z.ZodType; keyType?: z.ZodType; valueType?: z.ZodType; items?: z.ZodType[]; getter?: () => z.ZodType; checks?: { _zod: { def: { format?: string; pattern?: RegExp } } }[] }
const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

/** Every field of household.yaml as written, by its path (`*`: any item or key; `<key>`: a map's key), with its schema. */
function fields(schema: z.ZodType, path: string[] = [], above: readonly z.ZodType[] = [], out: { path: string; schema: z.ZodType }[] = []) {
  if (above.includes(schema)) return out; // a schema within itself (lazy): walked once on each path
  out.push({ path: path.join("."), schema });
  const def = defOf(schema);
  const next = (child: z.ZodType | undefined, at: string[] = path) => { if (child) fields(child, at, [...above, schema], out); };
  for (const [key, child] of Object.entries(def.shape ?? {})) next(child, [...path, key]);
  next(def.element, [...path, "*"]);
  for (const each of def.items ?? []) next(each, [...path, "*"]);
  next(def.innerType); next(def.in); next(def.out); next(def.left); next(def.right);
  for (const option of def.options ?? []) next(option);
  next(def.keyType, [...path, "<key>"]);
  next(def.valueType, [...path, "*"]);
  if (def.getter) next(def.getter());
  return out;
}

const all = fields(householdFileSchema as unknown as z.ZodType);
const marked = [...new Set(all.filter(({ schema }) => schema.description === BOT_REFERENCE).map(({ path }) => path))].sort();

test("every household.yaml field that names a bot is marked as a bot reference: one validated as a bot's name, or named for bots, unmarked fails", () => {
  expect(marked).toEqual([
    "houses.*.channels.*.default",
    "houses.*.channels.*.pets.*",
    "houses.*.inboxes.*.pets.*",
    "houses.*.inboxes.*.quiet.*",
    "houses.*.scouts.*.routine.*",
    "houses.*.volumes.*.bots.*",
  ]);
  const botNamed = /(^|\.)(pets|bots|quiet|routine|default|parent|pet|bot|subscribers)(\.\*)?$/;
  const unmarked = all.filter(({ path, schema }) => {
    if (schema.description === BOT_REFERENCE || defOf(schema).type !== "string" || path === "houses.*.pets.<key>") return false;
    const pattern = (defOf(schema).checks ?? []).some((check) => check._zod.def.pattern?.source === PET_NAME_PATTERN.source);
    return pattern || botNamed.test(path);
  }).map(({ path }) => path);
  expect([...new Set(unmarked)]).toEqual([]);
});

/** The values at a marked path in the document as written. */
function valuesAt(doc: unknown, path: string): unknown[] {
  let here: unknown[] = [doc];
  for (const part of path.split(".")) {
    here = here.flatMap((value) => {
      if (value === null || typeof value !== "object") return [];
      if (part === "*") return Object.values(value);
      return part in value ? [(value as Record<string, unknown>)[part]] : [];
    });
  }
  return here;
}

test("a bot's deletion clears every field that names it: a bot made again under its name is in no channel, volume, routine or inbox", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}
houses:
  work:
    network: { allow: [] }
    features: { inboxes: true }
    pets:
      gone:
      stay:
    channels:
      - { kind: telegram-private, token: "123:abc", chat: 1, pets: [gone, stay], default: gone }
    volumes:
      photos: { path: /Users/me/Pictures, access: read, bots: [gone, stay] }
    capabilities:
      - { name: meter, network: { any: false, allow: [meter.example.com] } }
    scouts:
      - { name: reader, description: Meter reading, capabilities: [meter], routine: [gone, stay] }
    inboxes:
      - { name: feed, title: Releases, channel: "1", pets: [gone, stay], quiet: [gone], source: { kind: rss, url: "https://example.com/releases.atom" } }
`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  await config.load();
  const before = parse(readFileSync(path, "utf8"));
  // Each marked field holds the bot here: a new one must be filled in above, or this fails.
  for (const field of marked) expect([field, valuesAt(before, field).includes("gone")]).toEqual([field, true]);
  await config.removePet("work", "gone");
  const after = parse(readFileSync(path, "utf8"));
  for (const field of marked) expect([field, valuesAt(after, field).includes("gone")]).toEqual([field, false]);
  // The others stay as they were.
  expect(valuesAt(after, "houses.*.inboxes.*.pets.*")).toEqual(["stay"]);
  await config.addPet("work", "gone", {});
  const house = (await config.load()).houses[0]!;
  expect([house.inboxes?.[0]?.pets, house.inboxes?.[0]?.quiet, house.channels[0]?.pets, house.volumes?.[0]?.bots]).toEqual([["stay"], [], ["stay"], ["stay"]]);
});

test("a bot that alone gets an inbox's events silently is not deleted until the owner decides for that inbox", async () => {
  const path = join(tempDir(), "household.yaml");
  writeFileSync(path, `version: ${CONFIG_VERSION}\nhouses:\n  work:\n    network: { allow: [] }\n    features: { inboxes: true }\n    pets:\n      gone:\n    inboxes:\n      - { name: feed, title: Releases, channel: "1", pets: [gone], delivery: silent, source: { kind: rss, url: "https://example.com/releases.atom" } }\n`);
  const config = new ConfigStore(path, knownChannelKinds, []);
  await expect(config.removePet("work", "gone")).rejects.toThrow("the only bot of inbox feed, which delivers silently: subscribe another bot, have it announce, or remove the inbox, first");
  expect((await config.load()).houses[0]!.pets.map(({ name }) => name)).toEqual(["gone"]);
});
