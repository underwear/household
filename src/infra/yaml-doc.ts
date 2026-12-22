import { isAlias, isMap, isNode, isSeq, Pair, Scalar, visit, type Document, type Node } from "yaml";
import { HouseholdError } from "../core/errors";

/** doc.setIn cannot descend into a valueless key (`pets:` is a null scalar), so such parents become empty maps. */
export function setIn(doc: Document, path: string[], value: unknown): void {
  for (let depth = 1; depth < path.length; depth++) {
    const parent = path.slice(0, depth);
    if (doc.getIn(parent) === null) doc.setIn(parent, doc.createNode({}));
  }
  doc.setIn(path, value);
}

/** The config's `version`: the last config migration it has had; 0 when it has none (written before versions). */
export function configVersionOf(doc: Document): number {
  const version = doc.get("version");
  return typeof version === "number" && Number.isInteger(version) && version >= 0 ? version : 0;
}

/** Sets the config's `version`, as its first key: the first thing a person opening the file sees. */
export function setConfigVersion(doc: Document, version: number): void {
  if (!isMap(doc.contents)) {
    doc.contents = doc.createNode({ version }) as typeof doc.contents;
    return;
  }
  const pair = doc.contents.items.find((item) => item.key instanceof Scalar ? item.key.value === "version" : item.key === "version");
  if (pair) pair.value = new Scalar(version);
  else doc.contents.items.unshift(new Pair(new Scalar("version"), new Scalar(version)));
}

/**
 * A copy of `node` (a node of `doc`) that is the document's own: its comments, style and flow kept, no anchor in it, and
 * each alias in it replaced by such a copy of what that alias resolves to in `doc` (with the alias's own comments). A
 * YAML alias inside what it names (`&a [*a]`) has no finite copy: refused.
 */
function ownCopy(doc: Document, node: Node, within: ReadonlySet<Node> = new Set()): Node {
  if (within.has(node)) throw new HouseholdError("household.yaml has a YAML alias inside what it names: write that part out in full, then save again");
  const inside = new Set(within).add(node);
  const copied = (item: unknown) => (isNode(item) ? ownCopy(doc, item, inside) : item);
  if (isAlias(node)) {
    const target = node.resolve(doc);
    const copy = target ? ownCopy(doc, target, inside) : new Scalar(null);
    // Where it stood, as it stood there: the alias's comments, not the anchored node's.
    copy.commentBefore = node.commentBefore;
    copy.comment = node.comment;
    copy.spaceBefore = node.spaceBefore;
    return copy;
  }
  const copy = node.clone() as Node;
  copy.anchor = undefined;
  if (isMap(copy)) copy.items = (node as typeof copy).items.map((pair) => new Pair(copied(pair.key), copied(pair.value)));
  else if (isSeq(copy)) copy.items = (node as typeof copy).items.map(copied);
  return copy;
}

/**
 * Takes the anchor off `node` (a node of `doc`), each alias that resolves to it (that very node: never another one the
 * same anchor name was given) replaced by its own copy first (`ownCopy`), so changing or removing `node` changes nothing
 * else and leaves no alias without its anchor. Nothing for a node without an anchor.
 */
export function released(doc: Document, node: unknown): void {
  if (!isNode(node) || isAlias(node) || !node.anchor) return;
  visit(doc, { Alias: (_key, alias) => (alias.resolve(doc) === node ? ownCopy(doc, alias) : undefined) });
  node.anchor = undefined;
}

/**
 * Makes the node at `path`, and each one on the way to it, the document's own before an edit changes it in place or
 * replaces it, so the edit changes nothing else: an alias there (`*f`) becomes a copy of what it resolves to
 * (`ownCopy`); an anchor there (`&f`) is released (`released`): each alias resolving to that node gets a copy first.
 */
export function unshared(doc: Document, path: (string | number)[]): void {
  for (let depth = 1; depth <= path.length; depth++) {
    const at = path.slice(0, depth);
    const node = doc.getIn(at, true);
    if (isAlias(node)) doc.setIn(at, ownCopy(doc, node));
    else released(doc, node);
  }
}
