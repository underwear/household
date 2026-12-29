import { HouseholdError } from "../core/errors";
import type { Household } from "../core/household";
import type { AgentKey } from "../core/keys";
import { markerValue, namesFacts, type CheckedSignin } from "../core/signin-facts";
import type { EditOptions } from "../infra/config-store";
import { listPlainFolder, plainEntryKind, sha256Hex } from "../infra/plain-folder";
import { CANDIDATE, DESCRIPTOR, DISPOSAL_PREFIX, listDisposals, MANIFEST, parseManifest, removeDisposal, STAGE, VERDICT, type KeyFolder } from "../infra/signin-folders";
import type { Fence, FencePermit, SigninFences } from "./signin-fences";
import type { SigninKeys, SigninStoreDef } from "./signin-keys";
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
async function editOutcome(run: (options: EditOptions) => Promise<unknown>): Promise<CommitOutcome> {
  let began = false, committed = false;
  try {
    await run({ publishing: () => { began = true; }, afterWrite: () => { committed = true; } });
    return "committed";
  } catch {
    if (committed) return "committed";
    return began ? "uncertain" : "refused";
  }
}

export class SigninCommits {
  constructor(private readonly deps: SigninCommitsDeps) {}

  private get keys(): SigninKeys { return this.deps.keys; }

  /**
   * C1–C3 (§3.5): `checked` added as key `key` of store `def`, under the attempt's fence (`saving` now) and save `op`.
   * The caller releases the fence and reloads (C4). Throws `HouseholdError` with fixed words for a refusal, an
   * uncertain outcome, or a save neither finished nor undone (its fence then left `stuck`, M2).
   */
  async commit(op: SaveOp, def: SigninStoreDef, key: string, checked: CheckedSignin, fence: Fence, origin: Origin): Promise<void> {
    const { facts } = def;
    const marker = markerValue(facts, checked.account);
    if (origin.present && origin.marker !== marker) throw new HouseholdError(NOT_SAVED_WORDS(key));
    const source = facts.id;
    const guard = () => {
      if (!this.deps.fences.holds(fence) || !op.mayWrite()) throw new HouseholdError(NOT_SAVED_WORDS(key));
    };
    await this.keys.locked(source, key, async () => {
      guard();
      const folder = this.keys.folder(def, key, guard);
      // C1: the key's folder empty (or not there); the stage, then its journal.
      const there = await folder.entries();
      if (there !== undefined && there.length > 0) throw new HouseholdError(LEFT_DATA_WORDS(key));
      try {
        for (const file of facts.files) {
          await this.keys.seam(`stage:${file.name}`, key);
          await folder.write([STAGE, file.name], checked.files[file.name]!);
        }
        await this.keys.seam("stage:manifest", key);
        const digests = Object.fromEntries(facts.files.map((file) => [file.name, sha256Hex(checked.files[file.name]!)]));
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
        outcome = await editOutcome((options) => this.deps.config.addKey(key, { provider: facts.provider, value: marker, note: facts.note }, {
          ...options, permit,
          precondition: (household) => {
            if (household.keys.some((each) => each.name === key)) return "the key was added meanwhile";
            if (this.deps.deletion(key) !== "missing") return "the key is still being removed";
            if (!this.deps.fences.holds(fence)) return "no longer wanted";
            op.rename(); // the add's rename is this save's first (a stop past its cutoff refuses it here)
            return undefined;
          },
        }));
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
        await this.install(op, def, folder, key);
      } catch {
        try {
          await this.undo(def, key, folder);
        } catch {
          this.deps.fences.move(fence, "stuck");
          throw new HouseholdError(SAVE_UNCERTAIN_WORDS(key));
        }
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
    return journal !== undefined && JSON.parse(journal.text).op === op;
  }

  /** C3's install: every staged digest preflighted, each file renamed into the empty folder (canonical last), the journal removed. */
  private async install(op: SaveOp, def: SigninStoreDef, folder: KeyFolder, key: string): Promise<void> {
    const { facts } = def;
    const journal = await folder.read([STAGE, MANIFEST]);
    const manifest = journal && parseManifest(journal.text, facts.files.map((file) => file.name));
    if (!manifest) throw new HouseholdError("its journal is gone");
    for (const file of facts.files) {
      const staged = await folder.read([STAGE, file.name], file.maxBytes);
      if (!staged || staged.digest !== manifest.files[file.name]) throw new HouseholdError("its stage changed");
    }
    const order = [...facts.files.filter((file) => file.name !== facts.canonical), facts.files.find((file) => file.name === facts.canonical)!];
    for (const file of order) {
      op.rename();
      await this.keys.seam(`install:${file.name}`, key);
      await folder.replace([STAGE, file.name], [file.name], { source: manifest.files[file.name]!, destination: "absent", max: file.maxBytes });
    }
    await this.keys.seam("install:manifest", key);
    await folder.remove([STAGE, MANIFEST]);
    // Its journal gone, the add is done: an empty stage folder left behind changes nothing.
    try { await folder.remove([STAGE]); } catch { /* removed at the next start or reset */ }
  }

  /** The stage dropped (best effort: a stage left is undone at the next start). */
  private async dropStage(folder: KeyFolder): Promise<void> {
    try { await folder.remove([STAGE]); } catch { /* the next start undoes it */ }
  }

  /**
   * Key `key`'s stage undone (H2), as a start undoes it and as a live install's exception does (M2): the whole live pair
   * looked at before anything goes. A canonical file another writer changed rules out undoing its companions (the pair
   * stays for the legacy decision, withheld when it doesn't match); otherwise the canonical file goes first, then each
   * companion whose bytes are the journal's, then the staged files, the journal last. Repeatable after a crash at each
   * unlink. Resolves `true` when there was a stage.
   */
  async undo(def: SigninStoreDef, key: string, folder: KeyFolder = this.keys.folder(def, key)): Promise<boolean> {
    const { facts } = def;
    if ((await folder.kind([STAGE])) === "absent") return false;
    const journal = await folder.read([STAGE, MANIFEST]).catch(() => undefined);
    const manifest = journal && parseManifest(journal.text, facts.files.map((file) => file.name));
    if (manifest) {
      const canonical = facts.files.find((file) => file.name === facts.canonical)!;
      const live = await folder.read([facts.canonical], canonical.maxBytes).catch(() => "unreadable" as const);
      const untouched = live !== "unreadable" && (live === undefined || live.digest === manifest.files[facts.canonical]);
      if (untouched) {
        if (live !== undefined) { await this.keys.seam("undo:canonical", key); await folder.remove([facts.canonical]); }
        for (const file of facts.files) {
          if (file.name === facts.canonical) continue;
          const there = await folder.read([file.name], file.maxBytes).catch(() => undefined);
          if (there && there.digest === manifest.files[file.name]) { await this.keys.seam(`undo:${file.name}`, key); await folder.remove([file.name]); }
        }
      }
      for (const file of facts.files) { await this.keys.seam(`undo:stage:${file.name}`, key); await folder.remove([STAGE, file.name]); }
      await this.keys.seam("undo:manifest", key);
      await folder.remove([STAGE, MANIFEST]);
    }
    await folder.remove([STAGE]);
    return true;
  }

  /**
   * A reset (A2, §3.8, H1, M1): under the key's mutex, household.yaml checked conclusively under its lock that the key
   * is still exactly what the attempt began on (present, this source's, the same marker, no removal pending), and while
   * that lock is held the life revoked and the key's whole folder moved aside to its disposal path; then that path
   * removed. The fence goes on to `saving`. Throws fixed words when the key changed (nothing changed then).
   */
  async reset(op: SaveOp, def: SigninStoreDef, key: string, fence: Fence, origin: Extract<Origin, { present: true }>): Promise<void> {
    const { facts } = def;
    const source = facts.id;
    const name = `${DISPOSAL_PREFIX}${op.id}`;
    await this.keys.locked(source, key, async () => {
      const folder = this.keys.folder(def, key, () => { if (!this.deps.fences.holds(fence) || !op.mayWrite()) throw new HouseholdError(NOT_SAVED_WORDS(key)); });
      await this.deps.config.withCurrent(async (household) => {
        const now = household.keys.find((each) => each.name === key);
        if (!now || !namesFacts(facts, now) || now.value !== origin.marker || this.deps.deletion(key) !== "missing" || !this.deps.fences.holds(fence)) throw new HouseholdError(RESET_REFUSED_WORDS(key));
        op.rename();
        this.keys.deps.lives.revoke(source, key);
        await this.keys.seam("reset:dispose", key);
        await folder.dispose(op.id);
      });
      await this.keys.seam("reset:remove", key);
      try { await removeDisposal(def.root, name); } catch { this.deps.log.warn(`key ${key}: its old sign-in data was moved aside and could not be removed yet; the next start removes it`); }
    });
    this.deps.fences.move(fence, "saving");
  }

  /**
   * A start's recovery of store `def` (§3.9 steps 2 and 3), before the first reload: disposal folders removed; every
   * key's stage undone (H2), one fixed event each; every key's quarantine decided (§3.6). Never promotes.
   */
  async recover(def: SigninStoreDef): Promise<void> {
    for (const name of await listDisposals(def.root)) {
      try { await removeDisposal(def.root, name); } catch { this.deps.log.warn(`sign-in data moved aside in ${def.facts.id} could not be removed; tried again at the next start`); }
    }
    const entries = (await listPlainFolder(def.root, [], `sign-in folder ${def.facts.id}`)) ?? [];
    for (const key of entries) {
      if (key.startsWith(".") || !/^[a-z][a-z0-9-]{0,30}$/.test(key) || (await plainEntryKind(def.root, [key], def.facts.id)) !== "folder") continue;
      await this.keys.locked(def.facts.id, key, async () => {
        if (await this.undo(def, key)) this.deps.log.warn(unfinishedSaveWords(key));
        await this.decide(def, key);
      });
    }
  }

  /**
   * Key `key`'s quarantine decided at a start (§3.6), idempotent at every unlink: a descriptor without its file, nothing
   * saved; the canonical file already the candidate, promoted (the candidate's file, the verdict, then the descriptor
   * go); the canonical file neither base nor candidate, superseded (likewise). A pending or foreign candidate stays (the
   * key withheld, `withheld`); malformed evidence stays, withheld.
   */
  private async decide(def: SigninStoreDef, key: string): Promise<void> {
    const folder = this.keys.folder(def, key);
    if ((await folder.kind([CANDIDATE])) === "absent") return;
    const found = await this.keys.quarantine(def, folder).catch(() => undefined);
    if (!found || found.malformed) return;
    const { descriptor, candidate } = found;
    const removeAll = async () => {
      await folder.remove([CANDIDATE, def.facts.canonical]);
      await folder.remove([CANDIDATE, VERDICT]);
      await folder.remove([CANDIDATE, DESCRIPTOR]);
      await folder.remove([CANDIDATE]);
    };
    if (!descriptor) {
      if (!candidate) { const left = await listPlainFolder(def.root, [key, CANDIDATE], def.facts.id); if (!left?.some((entry) => !entry.startsWith("."))) await folder.remove([CANDIDATE]); }
      return; // a candidate without its descriptor: incomplete evidence, kept and withheld
    }
    if (!candidate) { await removeAll(); return; }
    if (candidate.digest !== descriptor.candidate) return; // malformed evidence: kept, withheld
    const spec = def.facts.files.find((file) => file.name === def.facts.canonical)!;
    const live = await folder.read([def.facts.canonical], spec.maxBytes).catch(() => undefined);
    if (live?.digest === descriptor.candidate) { await removeAll(); return; }
    if (live?.digest === descriptor.base) return; // pending, or foreign with its verdict: decided at mint (`withheld`)
    await removeAll(); // superseded (an older release's write): the candidate and any verdict go
  }

  /**
   * What key `key`'s store says of a life about to be minted for `marker` (§3.6, A4): a candidate waiting (`pending`), one
   * with its verdict (`foreign`, before `pending`), evidence that can't be decided (`incomplete`), a pair one of whose
   * files is missing or whose metadata names another account (`mismatch`); none for a matching pair or no store at all.
   */
  async withheld(def: SigninStoreDef, key: StoreKey): Promise<Withheld | undefined> {
    const { facts } = def;
    const folder = this.keys.folder(def, key.key);
    if ((await folder.kind([CANDIDATE])) !== "absent") {
      const found = await this.keys.quarantine(def, folder);
      if (found.malformed || !found.descriptor || !found.candidate || found.candidate.digest !== found.descriptor.candidate) return "incomplete";
      if (found.verdict?.candidate === found.descriptor.candidate) return "foreign";
      this.keys.notePending(facts.id, key.key, found.descriptor.candidate);
      return "pending";
    }
    const canonical = facts.files.find((file) => file.name === facts.canonical)!;
    const meta = facts.files.find((file) => file.name === facts.meta.file)!;
    const live = await folder.read([facts.canonical], canonical.maxBytes);
    const metaRead = await folder.read([facts.meta.file], meta.maxBytes);
    if (!live && !metaRead) return undefined;
    if (!live || !metaRead) return "mismatch";
    let parsed: unknown;
    try { parsed = JSON.parse(metaRead.text); } catch { return "mismatch"; }
    const account = key.marker.slice(facts.marker.prefix.length);
    return parsed && typeof parsed === "object" && (parsed as Record<string, unknown>)[facts.meta.account] === account ? undefined : "mismatch";
  }
}
