import { HouseholdError } from "../core/errors";
import { assertName } from "../core/names";
import { readKeyFileSync } from "./key-folders";
import { listPlainFolder, plainEntryKind, readPlainBytes, removePlainEntry, renamePlainEntry, replacePlainEntry, sha256Hex, writePlainFile, type PlainFolderSeams, type ReplaceExpect } from "./plain-folder";

/*
 * A key's sign-in folder as core's commit and quarantine use it (p68-design.md §3.5, §3.6), by infra/plain-folder.ts'
 * rules (plain folders named exactly, nothing followed, files with one name, whole writes synced):
 * - `<root>/<key>/<file>`: the live files (the canonical one and its companions);
 * - `<root>/<key>/.household-next/`: a save's stage, each file's copy, then `commit.json` (its presence: staged);
 * - `<root>/<key>/.household-candidate/`: a rotation's quarantine, `candidate.json` first, then the candidate, and
 *   `verdict.json` once a check found it another account's;
 * - `<root>/<key>/.household-reserve/`: a copy kept aside when a contested candidate was decided without a provider's
 *   check (ChatGPT's, fix round 1): the copy not chosen, then `reserve.json`; once fallen back to, `reserve.json` alone
 *   (`used`), and `failed` once that copy was refused too;
 * - `<root>/.household-disposal-<op>/`: a key's whole folder moved aside by a reset, removed after (also at a start).
 * Dot names are never a key's (core/names.ts) nor a file's (a store's names start with a letter).
 */

export const STAGE = ".household-next";
export const CANDIDATE = ".household-candidate";
export const DISPOSAL_PREFIX = ".household-disposal-";
export const MANIFEST = "commit.json";
export const DESCRIPTOR = "candidate.json";
export const VERDICT = "verdict.json";
export const RESERVE = ".household-reserve";
export const RESERVE_NOTE = "reserve.json";
/** The most bytes of a journal file (`commit.json`, `candidate.json`, `verdict.json`). */
const JOURNAL_MAX = 16_384;

const SHA = /^[0-9a-f]{64}$/;
const OP = /^[A-Za-z0-9-]{1,64}$/;

/** A save's journal (`commit.json`): its operation, key, marker and each staged file's digest. */
export interface CommitManifest { v: 1; op: string; key: string; marker: string; files: Record<string, string> }
/**
 * A rotation's quarantine descriptor: the canonical file it was based on, the candidate, the marker's account; the
 * digest of the credential its exchange spent (`baseCredential`: a copy that kept it is the candidate's base, the
 * candidate its successor, P6.9 H-A, round 1); `conflict` when the live file was no sign-in of the key as the rotation
 * came back (kept for repair, never promoted; decided again at a start once that file is a sign-in again); `contested`
 * when it was a sign-in with a third credential (both kept until verified: neither goes on local evidence).
 */
export interface CandidateDescriptor { v: 1; base: string; candidate: string; account: string; baseCredential?: string; conflict?: true; contested?: true }
/** A check's verdict on exactly one candidate. */
export interface CandidateVerdict { v: 1; candidate: string; verdict: "foreign" }

const objectOf = (text: string): Record<string, unknown> | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch { return undefined; }
};

export function parseManifest(text: string, names: readonly string[]): CommitManifest | undefined {
  const value = objectOf(text);
  if (!value || value.v !== 1 || typeof value.op !== "string" || !OP.test(value.op) || typeof value.key !== "string" || typeof value.marker !== "string") return undefined;
  const files = value.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return undefined;
  const entries = Object.entries(files as Record<string, unknown>);
  // Every file of the store, each once with a digest (M2): a subset is no journal of a whole pair.
  if (entries.length !== names.length || !entries.every(([name, digest]) => names.includes(name) && typeof digest === "string" && SHA.test(digest))) return undefined;
  return { v: 1, op: value.op, key: value.key, marker: value.marker, files: Object.fromEntries(entries) as Record<string, string> };
}

export function parseDescriptor(text: string): CandidateDescriptor | undefined {
  const value = objectOf(text);
  if (!value || value.v !== 1 || typeof value.base !== "string" || !SHA.test(value.base) || typeof value.candidate !== "string" || !SHA.test(value.candidate) || typeof value.account !== "string") return undefined;
  if (value.baseCredential !== undefined && (typeof value.baseCredential !== "string" || !SHA.test(value.baseCredential))) return undefined;
  if (value.conflict !== undefined && value.conflict !== true) return undefined;
  if (value.contested !== undefined && value.contested !== true) return undefined;
  return {
    v: 1, base: value.base, candidate: value.candidate, account: value.account,
    ...(value.baseCredential === undefined ? {} : { baseCredential: value.baseCredential }),
    ...(value.conflict ? { conflict: true as const } : {}),
    ...(value.contested ? { contested: true as const } : {}),
  };
}

/** A reserve's note: the copy kept (its digest) and the account, `used` once fallen back to, `failed` once refused too. */
export interface ReserveNote { v: 1; copy: string; account: string; used?: true; failed?: true }

export function parseReserveNote(text: string): ReserveNote | undefined {
  const value = objectOf(text);
  if (!value || value.v !== 1 || typeof value.copy !== "string" || !SHA.test(value.copy) || typeof value.account !== "string") return undefined;
  if ((value.used !== undefined && value.used !== true) || (value.failed !== undefined && value.failed !== true)) return undefined;
  return { v: 1, copy: value.copy, account: value.account, ...(value.used ? { used: true as const } : {}), ...(value.failed ? { failed: true as const } : {}) };
}

export function parseVerdict(text: string): CandidateVerdict | undefined {
  const value = objectOf(text);
  if (!value || value.v !== 1 || value.verdict !== "foreign" || typeof value.candidate !== "string" || !SHA.test(value.candidate)) return undefined;
  return { v: 1, candidate: value.candidate, verdict: "foreign" };
}

/** A file read: its text (strict UTF-8) and its bytes' digest. */
export interface ReadEntry { text: string; digest: string }

/** Key `key`'s folder in source folder `root` (`<root>/<key>/`): the name checked before it becomes a path. */
export class KeyFolder {
  readonly shown: string;
  constructor(readonly root: string, readonly key: string, private readonly seams: PlainFolderSeams = {}) {
    assertName("key", key);
    this.shown = `key '${key}'s sign-in`;
  }

  /** Its entries (the live files, `.household-next`, `.household-candidate`), or undefined when it is not there. */
  entries(): Promise<string[] | undefined> {
    return listPlainFolder(this.root, [this.key], this.shown);
  }

  /** Entry `inside` of it (a path below the key's folder): what it is, never followed. */
  kind(inside: readonly string[]): Promise<"absent" | "link" | "folder" | "file" | "other"> {
    return plainEntryKind(this.root, [this.key, ...inside], this.shown);
  }

  /** File `inside` of it, read (strict UTF-8, at most `max` bytes): its text and digest, or undefined when absent. */
  async read(inside: readonly string[], max: number = JOURNAL_MAX): Promise<ReadEntry | undefined> {
    const bytes = await readPlainBytes(this.root, [this.key, ...inside], max, this.shown, this.seams);
    if (bytes === undefined) return undefined;
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { throw new HouseholdError(`${this.shown}: a file is not UTF-8 text: not read`); }
    return { text, digest: sha256Hex(bytes) };
  }

  /** A live file read at once (the key list is built in one go): undefined when nothing usable is there. */
  readNow(file: string, max: number): string | undefined {
    return readKeyFileSync(this.root, this.key, file, max);
  }

  /** File `inside` written whole (temporary, synced, renamed, the folder synced); folders on the way made 0700. */
  write(inside: readonly string[], text: string): Promise<void> {
    return writePlainFile(this.root, [this.key, ...inside], text, this.shown, this.seams);
  }

  /** Entry `inside` removed (a folder with what is in it), its folder synced: `absent` when nothing was there. */
  remove(inside: readonly string[]): Promise<"removed" | "absent"> {
    return removePlainEntry(this.root, [this.key, ...inside], this.shown, this.seams);
  }

  /** File `from` renamed onto `to` (both below the key's folder), checked at both ends (`replacePlainEntry`). */
  replace(from: readonly string[], to: readonly string[], expect: ReplaceExpect): Promise<void> {
    return replacePlainEntry(this.root, [this.key, ...from], [this.key, ...to], expect, this.shown, this.seams);
  }

  /** The key's whole folder moved aside to its disposal path for operation `op` (atomic): `absent` when it was not there. */
  async dispose(op: string): Promise<"moved" | "absent"> {
    if (!OP.test(op)) throw new HouseholdError(`${this.shown}: not moved`);
    if ((await plainEntryKind(this.root, [this.key], this.shown)) === "absent") return "absent";
    await renamePlainEntry(this.root, [this.key], `${DISPOSAL_PREFIX}${op}`, this.shown, this.seams);
    return "moved";
  }
}

/** The disposal folders left in source folder `root` (a reset's, a crash's): their names. */
export async function listDisposals(root: string): Promise<string[]> {
  return ((await listPlainFolder(root, [], `sign-in folder ${root}`)) ?? []).filter((entry) => entry.startsWith(DISPOSAL_PREFIX) && OP.test(entry.slice(DISPOSAL_PREFIX.length)));
}

/** Disposal folder `name` of `root` removed with what is in it (links as links), its folder synced. */
export async function removeDisposal(root: string, name: string, seams: PlainFolderSeams = {}): Promise<void> {
  if (!name.startsWith(DISPOSAL_PREFIX) || !OP.test(name.slice(DISPOSAL_PREFIX.length))) throw new HouseholdError("not a disposal folder");
  await removePlainEntry(root, [name], `a sign-in being removed in ${root}`, seams);
}

/**
 * The keys of source folder `root` whose folder holds a stage or a candidate (what an import is refused over, A3), and
 * those whose folder can't be looked at (m8: said as such, never as a save under way).
 */
export async function pendingKeys(root: string): Promise<{ pending: string[]; unreadable: string[] }> {
  const entries = (await listPlainFolder(root, [], `sign-in folder ${root}`)) ?? [];
  const pending: string[] = [], unreadable: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    const kind = await plainEntryKind(root, [entry], `sign-in folder ${root}`).catch(() => "error" as const);
    if (kind === "error") { unreadable.push(entry); continue; }
    if (kind !== "folder") continue;
    const kinds = await Promise.all([STAGE, CANDIDATE].map((name) => plainEntryKind(root, [entry, name], `sign-in folder ${root}`).catch(() => "error" as const)));
    if (kinds.includes("error")) unreadable.push(entry);
    else if (kinds.some((each) => each !== "absent")) pending.push(entry);
  }
  return { pending, unreadable };
}
