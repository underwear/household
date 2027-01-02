import { HouseholdError } from "../core/errors";
import type { Household } from "../core/household";
import type { AgentKey } from "../core/keys";
import { markerValue, metaAccount, namesFacts, signinMarker, type CheckedSignin } from "../core/signin-facts";
import type { EditOptions } from "../infra/config-store";
import { listPlainFolder, plainEntryKind, RenamedNotSynced, sha256Hex } from "../infra/plain-folder";
import { CANDIDATE, DESCRIPTOR, DISPOSAL_PREFIX, listDisposals, MANIFEST, parseManifest, removeDisposal, STAGE, VERDICT, type CommitManifest, type KeyFolder } from "../infra/signin-folders";
import type { Fence, FencePermit, SigninFences } from "./signin-fences";
import { credentialDigest, type SigninKeys, type SigninStoreDef } from "./signin-keys";
import type { StoreKey, Withheld } from "./signin-lives";
import type { SaveOp } from "./signin-saves";

/*
 * Core's writes of a plugin sign-in's store besides its rotations (p68-design.md §3.5, §3.8, §3.9, with the final
 * check's H1, H2, M1, M2):
 * - `commit`, add only: into a key whose store folder is empty, a stage (`.household-next/`, then `commit.json`), then
 *   the config's add (an absent name) or its precondition alone (the signed-out key a reset left), then the install,
 *   each rename checked at both ends, the canonical file last, `commit.json` removed after. No retry under a lock, no
 *   background decision.
 * - `reset`: the key's sign-in data removed by moving its whole folder aside atomically (M1), after a conclusive check
 *   under the config's lock that the key is still exactly what the attempt began on (H1); household.yaml keeps the key.
 * - `recover`, at a start before the first reload: disposal folders removed; each stage undone by whole pair (H2):
 *   staging dropped, live files removed only where provably this save's and only while the canonical file is untouched,
 *   `commit.json` last; each quarantine decided (§3.6). Recovery never promotes (A3).
 */

/** The words of an unfinished save undone at a start: fixed (never what a file held). */
export const unfinishedSaveWords = (key: string) => `key ${key}: a sign-in didn't finish; sign in again`;
export const SAVE_UNCERTAIN_WORDS = (key: string) => `key '${key}' may or may not be saved: if it shows signed out, sign in again`;
export const NOT_SAVED_WORDS = (key: string) => `the sign-in of key '${key}' was not saved; sign in again`;
export const LEFT_DATA_WORDS = (key: string) => `key '${key}' still has sign-in data from before: house key rm ${key}`;
export const heldSaveWords = (key: string) => `key ${key}: a sign-in's save left evidence that can't be checked; the key stays unavailable until it is removed (house key rm ${key}) or signed in again`;
export const heldCandidateWords = (key: string) => `key ${key}: its sign-in's renewal can't be checked now (its file can't be read); it is kept and the key stays unavailable until a restart reads it`;
export const redundantCandidateWords = (key: string) => `key ${key}: a renewal's result left from before was the same sign-in as the copy saved outside Household meanwhile, whose token is at least as fresh: that copy is kept and used`;
export const RESET_REFUSED_WORDS = (key: string) => `key '${key}' changed while it was being signed in again: nothing was changed; sign in again`;

/** household.yaml as a commit edits and checks it. */
export interface CommitConfig {
  addKey(name: string, fields: { provider: string; value: string; note: string }, options: EditOptions & { permit?: FencePermit }): Promise<unknown>;
  /** `work` with household.yaml as it is now, under its lock (its promise awaited within it). */
  withCurrent<T>(work: (household: Household) => T): Promise<Awaited<T>>;
  /** Its keys under its lock, from a read that can tell a key is gone (throws otherwise). */
  conclusiveKeys(): Promise<readonly Pick<AgentKey, "name" | "provider" | "value">[]>;
}

export interface SigninCommitsDeps {
  keys: SigninKeys;
  fences: SigninFences;
  config: CommitConfig;
  /** Whether a removed key of this name is still being deleted (`KeyDeletions`): `there`, `missing`, `unreadable`. */
  deletion(key: string): "missing" | "there" | "unreadable";
  /** Fixed words for the owner's log. */
  log: { info(text: string): void; warn(text: string): void };
}

/** Where a sign-in began on its key: absent from household.yaml, or present as this source's sign-in with this marker. */
export type Origin = { present: false } | { present: true; marker: string };

/** A commit's outcome. */
export type CommitOutcome = "committed" | "refused" | "uncertain";

/** A config edit's outcome as the store saw it (never inferred from an error's class). */
async function editOutcome(run: (options: EditOptions) => Promise<unknown>, beforeRename?: () => void): Promise<CommitOutcome> {
  let began = false, committed = false;
  try {
    // `beforeRename` at the config's actual pre-rename point (H5): one that throws there leaves household.yaml as it was.
    await run({ publishing: () => { beforeRename?.(); began = true; }, afterWrite: () => { committed = true; } });
    return "committed";
  } catch {
    if (committed) return "committed";
    return began ? "uncertain" : "refused";
  }
}

/** What undoing a stage found: none there, undone, or held (evidence it can't decide on, kept as it is: M2). */
export type UndoOutcome = "none" | "undone" | "held";

export class SigninCommits {
  constructor(private readonly deps: SigninCommitsDeps) {}

  private get keys(): SigninKeys { return this.deps.keys; }

  /**
   * C1–C3 (§3.5): `checked` added as key `key` of store `def`, under the attempt's fence (`saving` now) and save `op`.
   * The caller releases the fence and reloads (C4). Throws `HouseholdError` with fixed words for a refusal, an
   * uncertain outcome, or a save neither finished nor undone (its fence then left `stuck`, M2). The stop's cutoff is
   * met at the actual pre-rename points (H5): a stage's own writes only while the save may write; the config's rename,
   * each install rename and the journal's unlink as renames of the save (past the grace: left for the start's undo).
   */
  async commit(op: SaveOp, def: SigninStoreDef, key: string, checked: CheckedSignin, fence: Fence, origin: Origin, note?: string): Promise<void> {
    const { facts } = def;
    const marker = markerValue(facts, checked.account);
    if (origin.present && origin.marker !== marker) throw new HouseholdError(NOT_SAVED_WORDS(key));
    const source = facts.id;
    const staging = () => { if (!this.deps.fences.holds(fence) || !op.mayWrite()) throw new HouseholdError(NOT_SAVED_WORDS(key)); };
    const renaming = () => { if (!this.deps.fences.holds(fence)) throw new HouseholdError(NOT_SAVED_WORDS(key)); op.rename(); };
    const digests = Object.fromEntries(facts.files.map((file) => [file.name, sha256Hex(checked.files[file.name]!)]));
    await this.keys.locked(source, key, async () => {
      staging();
      const folder = this.keys.folder(def, key, staging);
      // C1: the key's folder empty (or not there); the stage, then its journal.
      const there = await folder.entries();
      if (there !== undefined && there.length > 0) throw new HouseholdError(LEFT_DATA_WORDS(key));
      try {
        for (const file of facts.files) {
          await this.keys.seam(`stage:${file.name}`, key);
          await folder.write([STAGE, file.name], checked.files[file.name]!);
        }
        await this.keys.seam("stage:manifest", key);
        await folder.write([STAGE, MANIFEST], JSON.stringify({ v: 1, op: op.id, key, marker, files: digests }));
      } catch (error) {
        await this.dropStage(folder);
        throw error instanceof HouseholdError ? error : new HouseholdError(NOT_SAVED_WORDS(key));
      }
      // C2: the config's add (absent name), or its precondition alone (the signed-out key).
      await this.keys.seam("config", key);
      let outcome: CommitOutcome;
      if (!origin.present) {
        const permit: FencePermit = { fence, source, name: key, marker };
        outcome = await editOutcome((options) => this.deps.config.addKey(key, { provider: facts.provider, value: marker, note: note ?? facts.note }, {
          ...options, permit,
          precondition: (household) => {
            if (household.keys.some((each) => each.name === key)) return "the key was added meanwhile";
            if (this.deps.deletion(key) !== "missing") return "the key is still being removed";
            if (!this.deps.fences.holds(fence)) return "no longer wanted";
            return undefined;
          },
        }), () => op.rename());
      } else {
        outcome = await this.deps.config.withCurrent((household) => {
          const now = household.keys.find((each) => each.name === key);
          return now !== undefined && namesFacts(facts, now) && now.value === marker && this.deps.deletion(key) === "missing" && this.deps.fences.holds(fence) ? "committed" as const : "refused" as const;
        }).catch(() => "refused" as const);
        // The store still holds exactly this operation's stage (and nothing else).
        if (outcome === "committed" && !(await this.onlyOwnStage(folder, op.id))) outcome = "refused";
      }
      if (outcome === "uncertain") outcome = await this.conclusively(key, facts.provider, marker);
      if (outcome !== "committed") {
        await this.dropStage(folder);
        throw new HouseholdError(outcome === "refused" ? NOT_SAVED_WORDS(key) : SAVE_UNCERTAIN_WORDS(key));
      }
      // C3: the install, decided now; an exception has the start's undo run before the fence goes (M2).
      try {
        await this.install(op, def, this.keys.folder(def, key, renaming, { removals: true }), key, { op: op.id, key, marker, files: digests });
      } catch {
        let undone: UndoOutcome = "held";
        // Past the save's grace nothing more is written: its journal stays for the start's undo.
        try { if (op.mayWrite()) undone = await this.undo(def, key, this.keys.folder(def, key, staging, { removals: true }), () => op.mayWrite()); } catch { undone = "held"; }
        if (undone === "held") this.deps.fences.move(fence, "stuck");
        throw new HouseholdError(SAVE_UNCERTAIN_WORDS(key));
      }
      // The key's life (of an empty store) ends: the reload that follows mints the new one.
      this.keys.deps.lives.revoke(source, key);
    });
  }

  /** One conclusive read of household.yaml under the key's mutex: present with the marker, committed; else refused. */
  private async conclusively(key: string, provider: string, marker: string): Promise<CommitOutcome> {
    try {
      const keys = await this.deps.config.conclusiveKeys();
      const now = keys.find((each) => each.name === key);
      return now !== undefined && now.provider === provider && now.value === marker ? "committed" : "uncertain";
    } catch { return "uncertain"; }
  }

  /** Whether key `key`'s folder holds exactly a stage, journaled by operation `op`. */
  private async onlyOwnStage(folder: KeyFolder, op: string): Promise<boolean> {
    const there = await folder.entries();
    if (!there || there.length !== 1 || there[0] !== STAGE) return false;
    const journal = await folder.read([STAGE, MANIFEST]);
    try { return journal !== undefined && JSON.parse(journal.text).op === op; } catch { return false; }
  }

  /**
   * C3's install: the journal checked whole against this operation (its op, key, marker and every file's digest as C0
   * copied them: M2), every staged digest preflighted, each file renamed into the empty folder (canonical last), the
   * journal removed. Each rename and the journal's unlink are the save's renames (`folder`'s guard).
   */
  private async install(op: SaveOp, def: SigninStoreDef, folder: KeyFolder, key: string, expected: CommitManifest | { op: string; key: string; marker: string; files: Record<string, string> }): Promise<void> {
    const { facts } = def;
    const journal = await folder.read([STAGE, MANIFEST]);
    const manifest = journal && parseManifest(journal.text, facts.files.map((file) => file.name));
    if (!manifest || manifest.op !== expected.op || manifest.key !== expected.key || manifest.marker !== expected.marker || facts.files.some((file) => manifest.files[file.name] !== expected.files[file.name])) throw new HouseholdError("its journal is not this save's");
    for (const file of facts.files) {
      const staged = await folder.read([STAGE, file.name], file.maxBytes);
      if (!staged || staged.digest !== manifest.files[file.name]) throw new HouseholdError("its stage changed");
    }
    const order = [...facts.files.filter((file) => file.name !== facts.canonical), facts.files.find((file) => file.name === facts.canonical)!];
    for (const file of order) {
      await this.keys.seam(`install:${file.name}`, key);
      await folder.replace([STAGE, file.name], [file.name], { source: manifest.files[file.name]!, destination: "absent", max: file.maxBytes });
    }
    await this.keys.seam("install:manifest", key);
    // The journal's unlink is the add's last step, its guard (the save's grace) right before the unlink itself: past it
    // the journal stays and the start undoes the pair (H5).
    await folder.remove([STAGE, MANIFEST]);
    // Its journal gone, the add is done: the empty stage folder goes (tried twice; one left is no evidence: `emptyStage`).
    for (let tried = 0; tried < 2; tried++) { try { await this.keys.seam("install:stage", key); await this.keys.folder(def, key).remove([STAGE]); break; } catch { /* an empty stage is cleaned by the next look */ } }
  }

  /** The stage dropped (best effort: a stage left is undone at the next start). */
  private async dropStage(folder: KeyFolder): Promise<void> {
    try { await folder.remove([STAGE]); } catch { /* the next start undoes it */ }
  }

  /**
   * Key `key`'s stage undone (H2), as a start undoes it and as a live install's exception does (M2): the whole live pair
   * looked at before anything goes. No journal at all: a stage never installed, dropped. A journal that can't be read or
   * doesn't parse, or a canonical file that can't be read: evidence it can't decide on, kept as it is (`held`, the name
   * unavailable, nothing served). A canonical file another writer changed rules out undoing its companions (the pair
   * stays for the legacy decision); otherwise the canonical file goes first, then each companion whose bytes are the
   * journal's, then the staged files, the journal last. Repeatable after a crash at each unlink. `may`: whether it may
   * still write (a save's grace); once not, it stops, leaving the journal.
   */
  async undo(def: SigninStoreDef, key: string, folder: KeyFolder = this.keys.folder(def, key), may: () => boolean = () => true): Promise<UndoOutcome> {
    const { facts } = def;
    if ((await folder.kind([STAGE])) === "absent") return "none";
    const step = async (point: string, inside: readonly string[]) => {
      await this.keys.seam(point, key);
      if (!may()) throw new HouseholdError("past its grace");
      await folder.remove(inside);
    };
    const journalKind = await folder.kind([STAGE, MANIFEST]).catch(() => "other" as const);
    if (journalKind === "absent") {
      // An empty stage (a completed add's leftover folder) is no unfinished save: removed quietly.
      const empty = await this.emptyStage(def, key);
      await step("undo:stage", [STAGE]);
      return empty ? "none" : "undone";
    }
    let journal: { text: string } | undefined;
    try { journal = await folder.read([STAGE, MANIFEST]); } catch { return "held"; }
    const manifest = journal && parseManifest(journal.text, facts.files.map((file) => file.name));
    if (!manifest || facts.files.some((file) => manifest.files[file.name] === undefined) || manifest.key !== key) return "held";
    const canonical = facts.files.find((file) => file.name === facts.canonical)!;
    let live: { digest: string } | undefined;
    try { live = await folder.read([facts.canonical], canonical.maxBytes); } catch { return "held"; }
    const untouched = live === undefined || live.digest === manifest.files[facts.canonical];
    if (untouched) {
      if (live !== undefined) await step("undo:canonical", [facts.canonical]);
      for (const file of facts.files) {
        if (file.name === facts.canonical) continue;
        let there: { digest: string } | undefined;
        try { there = await folder.read([file.name], file.maxBytes); } catch { return "held"; }
        if (there && there.digest === manifest.files[file.name]) await step(`undo:${file.name}`, [file.name]);
      }
    }
    for (const file of facts.files) await step(`undo:stage:${file.name}`, [STAGE, file.name]);
    await step("undo:manifest", [STAGE, MANIFEST]);
    await folder.remove([STAGE]);
    return "undone";
  }

  /** Whether key `key`'s stage folder is proven empty (no journal, no staged file; a crashed write's temporary only). */
  private async emptyStage(def: SigninStoreDef, key: string): Promise<boolean> {
    try { return ((await listPlainFolder(def.root, [key, STAGE], def.facts.id)) ?? []).every((entry) => entry.startsWith(".")); } catch { return false; }
  }

  /**
   * A reset (A2, §3.8, H1, M1, M3): under the key's mutex, household.yaml checked conclusively under its lock that the key
   * is still exactly what the attempt began on (present, this source's, the same marker, no removal pending); while that
   * lock is held, the key's whole folder moved aside to its disposal path, the move being the save's first rename (its
   * guard right before it: the fence, the stop's cutoff, H5); only once it has moved is the life revoked (a failed move
   * leaves the old sign-in served). Then that path removed. The fence goes on to `saving`. Throws fixed words when the key
   * changed (nothing changed then).
   */
  async reset(op: SaveOp, def: SigninStoreDef, key: string, fence: Fence, origin: Extract<Origin, { present: true }>): Promise<void> {
    const { facts } = def;
    const source = facts.id;
    const name = `${DISPOSAL_PREFIX}${op.id}`;
    await this.keys.locked(source, key, async () => {
      const folder = this.keys.folder(def, key, () => { if (!this.deps.fences.holds(fence)) throw new HouseholdError(NOT_SAVED_WORDS(key)); op.rename(); });
      await this.deps.config.withCurrent(async (household) => {
        const now = household.keys.find((each) => each.name === key);
        if (!now || !namesFacts(facts, now) || now.value !== origin.marker || this.deps.deletion(key) !== "missing" || !this.deps.fences.holds(fence)) throw new HouseholdError(RESET_REFUSED_WORDS(key));
        if (!op.mayWrite()) throw new HouseholdError(NOT_SAVED_WORDS(key));
        await this.keys.seam("reset:dispose", key);
        // Moved with its folder's sync failing is moved (M3): its life goes all the same; only a move not done keeps it.
        try { await folder.dispose(op.id); } catch (error) { if (!(error instanceof RenamedNotSynced)) throw error; }
        this.keys.deps.lives.revoke(source, key);
        // Moved aside: whatever a stuck save left there is gone with it (a repair: round 3 #7).
        this.deps.fences.repaired(fence);
      }).catch((error: unknown) => { throw error instanceof HouseholdError ? error : new HouseholdError(RESET_REFUSED_WORDS(key)); });
      await this.keys.seam("reset:remove", key);
      try { await removeDisposal(def.root, name); } catch { this.deps.log.warn(`key ${key}: its old sign-in data was moved aside and could not be removed yet; the next start removes it`); }
    });
    this.deps.fences.move(fence, "saving");
  }

  /**
   * A start's recovery of store `def` (§3.9 steps 2 and 3), before the first reload: disposal folders removed; every
   * key's stage undone (H2), one fixed event each; every key's quarantine decided (§3.6). Never promotes. Resolves the
   * keys it had to hold (evidence it can't decide on: M2, H6): their names stay unavailable.
   */
  async recover(def: SigninStoreDef): Promise<string[]> {
    for (const name of await listDisposals(def.root)) {
      try { await removeDisposal(def.root, name); } catch { this.deps.log.warn(`sign-in data moved aside in ${def.facts.id} could not be removed; tried again at the next start`); }
    }
    const held: string[] = [];
    const entries = (await listPlainFolder(def.root, [], `sign-in folder ${def.facts.id}`)) ?? [];
    for (const key of entries) {
      if (key.startsWith(".") || !/^[a-z][a-z0-9-]{0,30}$/.test(key) || (await plainEntryKind(def.root, [key], def.facts.id)) !== "folder") continue;
      await this.keys.locked(def.facts.id, key, async () => {
        const undone = await this.undo(def, key).catch(() => "held" as const);
        if (undone === "undone") this.deps.log.warn(unfinishedSaveWords(key));
        if (undone === "held") { held.push(key); this.deps.log.warn(heldSaveWords(key)); return; }
        if ((await this.decide(def, key).catch(() => "held" as const)) === "held") { held.push(key); this.deps.log.warn(heldCandidateWords(key)); }
      });
    }
    return held;
  }

  /**
   * Key `key`'s quarantine decided at a start (§3.6), idempotent at every unlink, on positive evidence only (H6, H7): a
   * descriptor without its file, nothing saved; a foreign verdict on the candidate over an unchanged base, kept (before
   * anything else, also when candidate and base are the same bytes); the canonical file read and the candidate's (and
   * not its base's), promoted; read and neither, superseded (an older release's write: candidate and verdict go). A
   * canonical file that can't be read, or is missing, decides nothing (`held`): the candidate is kept.
   */
  private async decide(def: SigninStoreDef, key: string): Promise<"done" | "held"> {
    const folder = this.keys.folder(def, key);
    if ((await folder.kind([CANDIDATE])) === "absent") return "done";
    const found = await this.keys.quarantine(def, folder).catch(() => undefined);
    if (!found) return "held";
    if (found.malformed) return "done"; // malformed evidence: kept and withheld (`withheld`)
    const { descriptor, candidate } = found;
    const removeAll = async () => {
      await folder.remove([CANDIDATE, def.facts.canonical]);
      await folder.remove([CANDIDATE, VERDICT]);
      await folder.remove([CANDIDATE, DESCRIPTOR]);
      await folder.remove([CANDIDATE]);
    };
    if (!descriptor) {
      if (!candidate) { const left = await listPlainFolder(def.root, [key, CANDIDATE], def.facts.id); if (!left?.some((entry) => !entry.startsWith("."))) await folder.remove([CANDIDATE]); }
      return "done"; // a candidate without its descriptor: incomplete evidence, kept and withheld
    }
    if (!candidate) { await removeAll(); return "done"; }
    if (candidate.digest !== descriptor.candidate) return "done"; // malformed evidence: kept, withheld
    const spec = def.facts.files.find((file) => file.name === def.facts.canonical)!;
    let live: { text: string; digest: string } | undefined;
    try { live = await folder.read([def.facts.canonical], spec.maxBytes); } catch { return "held"; }
    // A rotation kept beside a file that is gone (H-A) stays for repair quietly; any other missing file decides nothing.
    if (!live) return descriptor.conflict ? "done" : "held";
    const foreign = found.verdict?.candidate === descriptor.candidate;
    // Unchanged since the rotation: pending (or contested, or foreign with its verdict, or kept beside a file that was no
    // sign-in and still is the same bytes): decided at mint.
    // A conflict's record is looked at whole again even over the very bytes it names (r2 M2: a file moved away and put
    // back, or repaired to what it was): it is never incomplete for good.
    if (live.digest === descriptor.base && !descriptor.conflict) return "done";
    if (live.digest === descriptor.candidate && !foreign) { await removeAll(); return "done"; } // already promoted (identical copies)
    if (live.digest === descriptor.candidate) return "done"; // foreign and equal to the live file: kept, withheld
    // A third digest (a conflict's file since repaired included: re-decided at every start until resolved). Decided by what
    // household.yaml names now (M-A: an older release's re-login may have moved the key to another account), then by
    // credential, never bytes, never deleting what may be the only valid credential on local evidence (round 1):
    // - a complete sign-in of another account than the candidate was for: the key is another account's now; the candidate
    //   and any verdict go (it can serve this key no more);
    // - a foreign candidate: it goes beside a copy of another credential than its base's, else stays as it was;
    // - the copy kept the credential the exchange spent: the candidate is its successor, rebased onto it (verified, then
    //   promoted);
    // - the copy has the candidate's own credential: redundant when its access token is at least as fresh (the candidate
    //   goes, said once), else rebased onto;
    // - a third credential: contested, both kept and both verified before either goes;
    // - anything else (half a file, no conclusive read): both kept, the key withheld for repair, neither installed.
    const current = await this.currentAccount(def, key);
    if (current === undefined || !(await this.keys.completeSignin(def, folder, live.text, current))) return "done";
    if (current !== descriptor.account) { await removeAll(); return "done"; }
    const liveCredential = credentialDigest(def.facts, live.text);
    if (foreign) {
      // The rejected credentials themselves (or the key's own base) rewritten: compared parsed, never by bytes (r2 H4): the
      // verdict stays, rebased onto the copy, the key ended as before.
      const candidateCredential = credentialDigest(def.facts, candidate.text);
      if (liveCredential !== undefined && (liveCredential === candidateCredential || liveCredential === descriptor.baseCredential)) {
        await folder.write([CANDIDATE, DESCRIPTOR], JSON.stringify({ ...descriptor, base: live.digest }));
        return "done";
      }
      // A third credential: a copy whose own file names its account (its metadata is the file) is the key's; any other
      // copy's identity is uncertain (metadata beside it is the old sign-in's): its organization checked before it is
      // served, as a contested candidate's outside copy (the rejected candidate itself never passes that check).
      if (def.facts.meta.file === def.facts.canonical) { await removeAll(); return "done"; }
      await folder.remove([CANDIDATE, VERDICT]);
      const { conflict: _c, contested: _d, ...kept } = descriptor;
      await folder.write([CANDIDATE, DESCRIPTOR], JSON.stringify({ ...kept, base: live.digest, contested: true }));
      return "done";
    }
    const relation = await this.keys.relation(def, folder, live.text, descriptor.baseCredential, candidate.text, current);
    if (relation === "unusable") return "done";
    if (relation === "redundant") {
      await removeAll();
      this.deps.log.info(redundantCandidateWords(key));
      return "done";
    }
    const { conflict: _conflict, contested: _contested, ...rest } = descriptor;
    await folder.write([CANDIDATE, DESCRIPTOR], JSON.stringify({ ...rest, base: live.digest, ...(relation === "contested" ? { contested: true } : {}) }));
    return "done";
  }

  /** The account household.yaml names now for key `key` as a sign-in of `def`, from a conclusive read; undefined otherwise. */
  private async currentAccount(def: SigninStoreDef, key: string): Promise<string | undefined> {
    try {
      const now = (await this.deps.config.conclusiveKeys()).find((each) => each.name === key);
      return now !== undefined && namesFacts(def.facts, now) ? signinMarker(def.facts).account(now.value) : undefined;
    } catch { return undefined; }
  }

  /**
   * What key `key`'s store says of a life about to be minted for `marker` (§3.6, A4, M1, M2): a stage left (`incomplete`);
   * a candidate whose descriptor names another account than the marker (`mismatch`, its verdict untouched); one with its
   * verdict (`foreign`, before `pending`); one waiting (`pending`, a contested one too: its check verifies both copies);
   * evidence that can't be decided (`incomplete`); a pair
   * one of whose files is missing or whose metadata names another account (`mismatch`); none for a matching pair or no
   * store at all.
   */
  async withheld(def: SigninStoreDef, key: StoreKey): Promise<Withheld | undefined> {
    const { facts } = def;
    const folder = this.keys.folder(def, key.key);
    const account = key.marker.slice(facts.marker.prefix.length);
    // A stage left is unresolved evidence, unless it is proven empty (a completed add's folder whose cleanup failed: #6).
    if ((await folder.kind([STAGE])) !== "absent" && !(await this.emptyStage(def, key.key))) return "incomplete";
    if ((await folder.kind([CANDIDATE])) !== "absent") {
      const found = await this.keys.quarantine(def, folder);
      if (found.malformed || !found.descriptor || !found.candidate || found.candidate.digest !== found.descriptor.candidate) return "incomplete";
      // A rotation kept beside a file that was no sign-in of the key (H-A): for repair, never decided by a check (a start
      // decides it again once that file is a sign-in).
      if (found.descriptor.conflict) return "incomplete";
      if (found.descriptor.account !== account) return "mismatch";
      // The live file neither the candidate's base nor the candidate (an older release's write left beside it): kept as
      // it is, for repair (H4), never decided by a check. A contested candidate is pending too: its check verifies both
      // copies (round 1).
      const canonicalSpec = facts.files.find((file) => file.name === facts.canonical)!;
      const liveNow = await folder.read([facts.canonical], canonicalSpec.maxBytes);
      if (!liveNow || (liveNow.digest !== found.descriptor.base && liveNow.digest !== found.descriptor.candidate)) return "incomplete";
      if (found.verdict?.candidate === found.descriptor.candidate) return "foreign";
      // The live metadata too (round 3 #3): missing, or naming another account, is a mismatch (no verification issued).
      const metaSpec = facts.files.find((file) => file.name === facts.meta.file)!;
      const metaRead = await folder.read([facts.meta.file], metaSpec.maxBytes);
      if (metaAccount(facts, metaRead?.text) !== account) return "mismatch";
      this.keys.notePending(facts.id, key.key, found.descriptor.candidate);
      return "pending";
    }
    const canonical = facts.files.find((file) => file.name === facts.canonical)!;
    const meta = facts.files.find((file) => file.name === facts.meta.file)!;
    const live = await folder.read([facts.canonical], canonical.maxBytes);
    const metaRead = await folder.read([facts.meta.file], meta.maxBytes);
    if (!live && !metaRead) return undefined;
    if (!live || !metaRead) return "mismatch";
    // Each file of the pair as the source reads it (its schema, GPT M8): one the keeper can't read is no sign-in to show
    // as signed in, said the same way everywhere.
    if (canonical.check(live.text) !== undefined || meta.check(metaRead.text) !== undefined) return "mismatch";
    return metaAccount(facts, metaRead.text) === account ? undefined : "mismatch";
  }
}
