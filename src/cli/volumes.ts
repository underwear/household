import { createInterface } from "node:readline/promises";
import type { VolumesView, VolumeView } from "../app/web-views";
import { HouseholdError } from "../core/errors";
import { findHouse } from "../core/household";
import { describeFiles, nestingIn, VOLUME_ACCESS, type Volume, type VolumeAccess } from "../core/volumes";
import type { ConfigStore } from "../infra/config-store";
import type { EditPlan } from "../app/config-writes";
import type { Household } from "../core/household";
import { callControl } from "../infra/control-socket";
import type { Paths } from "../infra/paths";
import { UsageError } from "./usage";
import { say } from "./print";
import { ensureFolder, inspectFolder, protectedFolders, type FolderInfo } from "../infra/volume-folders";
import type { ApiAnswer, ApiCall } from "../app/daemon";
import { standaloneMsbIsolation } from "../app/runtime-services";

export const VOLUME_USAGE = `  house volume ls <workspace>    its shared folders (where, how, for which bots) and its bots' homes
  house volume add <workspace> <name> --path <folder> [--access read|write] [--bots a,b] [--note <text>] [--yes]
                                 share a folder of this computer with bots, at /volumes/<name> in their VMs
                                 (read by default; a missing folder is created; one with files asks first unless
                                 --yes); their VMs restart to mount it, their homes stay
  house volume set <workspace> <name> [--path <folder>] [--access read|write] [--bots a,b] [--note <text>] [--yes]
  house volume rm <workspace> <name>  stop sharing it: unmounted from its bots' VMs; the folder and its files stay`;

export interface VolumeValues {
  path?: string;
  access?: string;
  pets?: string;
  note?: string;
  yes?: boolean;
}

const enc = encodeURIComponent;

/** The daemon's answer to an API call, or undefined when it is not running. */
async function call<T>(paths: Paths, method: ApiCall["method"], path: string, body?: unknown): Promise<T | undefined> {
  const answer = await callControl<ApiAnswer>(paths.socket, "/api", { method, path, ...(body === undefined ? {} : { body }) } satisfies ApiCall);
  if (!answer) return undefined;
  if (answer.status >= 400) throw new HouseholdError((answer.body as { error?: string } | null)?.error ?? `daemon: HTTP ${answer.status}`);
  return answer.body as T;
}

const accessOf = (text: string | undefined): VolumeAccess | undefined => {
  if (text === undefined) return undefined;
  if (!VOLUME_ACCESS.includes(text as VolumeAccess)) throw new UsageError("--access read|write");
  return text as VolumeAccess;
};
const botsOf = (text: string | undefined) => text === undefined ? undefined : text.split(",").map((bot) => bot.trim()).filter(Boolean);

/** Says what is in the folder; a folder with files is shared only once the person says yes (or gave --yes). */
async function confirmFolder(folder: FolderInfo, yes: boolean | undefined): Promise<void> {
  say(`${folder.path}: ${describeFiles(folder)}`);
  if (folder.warning) say(`warning: ${folder.warning}`);
  if (yes || (!folder.warning && (!folder.exists || folder.files === 0))) return;
  if (!process.stdin.isTTY) throw new HouseholdError("the folder is not empty: run again with --yes to share it");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`share it with these bots? [y/N] `);
    if (!/^y(es)?$/i.test(answer.trim())) throw new HouseholdError("nothing changed");
  } finally { prompt.close(); }
}

/** A change of the config by this command: the daemon's lock first, then the running Household or here (app/config-writes.ts). */
type Edit = <T>(plan: EditPlan<T>) => Promise<{ via: "daemon" | "here"; value: T }>;

/** Whether the running Household's view of a volume holds what `volume` (as read here) does. */
const sameVolume = (view: VolumeView, volume: Volume) =>
  view.path === volume.path && view.access === volume.access && JSON.stringify(view.bots) === JSON.stringify(volume.bots) && (view.note ?? undefined) === (volume.note ?? undefined);

/** Volumes as their workspace has them in `household` (none: an unknown workspace). */
const volumeOf = (household: Household, house: string, name: string) => findHouse(household, house)?.volumes?.find((volume) => volume.name === name);

export async function runVolumes(paths: Paths, config: ConfigStore, edit: Edit, notify: () => Promise<void>, args: string[], values: VolumeValues): Promise<boolean> {
  const [verb, house, name] = args;
  if (verb === "ls" && args.length === 2) {
    const view = await call<VolumesView>(paths, "GET", `/api/houses/${enc(house!)}/volumes`);
    const volumes = view?.volumes ?? (findHouse(await config.load(), house!) ?? (() => { throw new HouseholdError(`unknown workspace '${house}'`); })()).volumes?.map((v) => ({ ...v, target: `/volumes/${v.name}`, present: true, note: v.note ?? null })) ?? [];
    if (volumes.length === 0) say("no shared folders");
    for (const v of volumes) say(`volume ${v.name}  ${v.path} → ${v.target}  ${v.access === "write" ? "read-write" : "read-only"}  bots: ${v.bots.join(", ") || "-"}${v.present ? "" : "problem" in v && v.problem === "protected" ? "  ! its bots are not started: it overlaps Household's or microsandbox's own data" : "problem" in v && v.problem === "unsafe" ? "  ! not mounted: no longer the folder that was shared" : "  ! folder missing: not mounted"}${v.note ? `  (${v.note})` : ""}`);
    for (const home of view?.homes ?? []) say(`home ${home.bot}${home.parent ? ` (sideworker of ${home.parent})` : ""}  ${home.hostPath} → ${home.guestPath}${home.sharedWith.length ? `  also in: ${home.sharedWith.map((s) => `${s.bot} at ${s.at}`).join(", ")}` : ""}`);
    return true;
  }
  if (verb === "add" && args.length === 3) {
    if (!values.path) throw new UsageError("--path is required");
    const folder = await inspectFolder(values.path, protectedFolders(paths), (share) => standaloneMsbIsolation(paths).check([share]));
    const fields = { path: folder.path, access: accessOf(values.access) ?? "read", bots: botsOf(values.pets) ?? [], ...(values.note ? { note: values.note } : {}) };
    const nested = nestingIn((await config.load()).houses, house!, name!, folder.path, fields.access);
    if (nested) throw new HouseholdError(nested);
    await confirmFolder(folder, values.yes);
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "POST", path: `/api/houses/${enc(house!)}/volumes`, body: { name, ...fields }, expects: "house", of: house! }); },
      here: async (store) => {
        // Checked again against the config as it is under the lock: another volume may have come meanwhile.
        const again = nestingIn((await store.load()).houses, house!, name!, folder.path, fields.access);
        if (again) throw new HouseholdError(again);
        await store.putVolume(house!, name!, fields, { create: true, accepted: () => ensureFolder(folder.path) });
      },
    });
    if (via === "here") await notify();
    say(`volume '${name}' shares ${folder.path} at /volumes/${name} (${fields.access === "write" ? "read-write" : "read-only"}) with ${fields.bots.join(", ") || "no bots yet"}`);
    return true;
  }
  if (verb === "set" && args.length === 3) {
    const current = volumeOf(await config.load(), house!, name!);
    if (!current) throw new HouseholdError(`unknown volume '${house}/${name}'`);
    let path = current.path;
    const access = accessOf(values.access) ?? current.access;
    if (values.path !== undefined || (access === "write" && current.access === "read")) {
      const folder = await inspectFolder(values.path ?? current.path, protectedFolders(paths), (share) => standaloneMsbIsolation(paths).check([share]));
      if (values.path === undefined && folder.path !== current.path) throw new HouseholdError(`the folder of '${name}' is no longer the one that was shared (a part of its path is a link now): give --path again`);
      if (folder.path !== current.path || access !== current.access) await confirmFolder(folder, values.yes);
      path = folder.path;
    }
    const note = values.note === undefined ? current.note : values.note || undefined;
    const fields = { path, access, bots: botsOf(values.pets) ?? current.bots, ...(note ? { note } : {}) };
    const { via } = await edit({
      daemon: async (send) => {
        // The volume as it was shown and asked about, by its revision in the running Household: one changed meanwhile
        // (here, or there before the save) is never written over with what was decided from the old one.
        const view = await call<VolumesView>(paths, "GET", `/api/houses/${enc(house!)}/volumes`);
        if (!view) throw new HouseholdError("Household holds its lock but does not answer (it is starting, or stopping): run this again once it is up or stopped (nothing was changed)");
        const shown = view.volumes.find((volume) => volume.name === name);
        if (!shown || !sameVolume(shown, current)) throw new HouseholdError(`volume '${house}/${name}' changed while you were answering: nothing changed; run it again`);
        await send({ method: "PUT", path: `/api/houses/${enc(house!)}/volumes/${enc(name!)}`, body: { ...fields, revision: shown.revision }, expects: "house", of: house! });
      },
      here: async (store) => {
        // The volume as it was shown and asked about, by its name, under the lock: one changed meanwhile is never written
        // over with what was decided from the old one.
        if (JSON.stringify(volumeOf(await store.load(), house!, name!) ?? null) !== JSON.stringify(current)) throw new HouseholdError(`volume '${house}/${name}' changed while you were answering: nothing changed; run it again`);
        // And again by the write itself, under the file's own lock (another command with another state folder may
        // have changed it since this one read it).
        await store.putVolume(house!, name!, fields, { expected: current, ...(path !== current.path ? { accepted: () => ensureFolder(path) } : {}) });
      },
    });
    if (via === "here") await notify();
    say(`volume '${name}' changed`);
    return true;
  }
  if (verb === "rm" && args.length === 3) {
    const { via } = await edit({
      daemon: async (send) => { await send({ method: "DELETE", path: `/api/houses/${enc(house!)}/volumes/${enc(name!)}`, expects: "house", of: house! }); },
      here: async (store) => { await store.removeVolume(house!, name!); },
    });
    if (via === "here") await notify();
    say(`volume '${name}' removed: unmounted from its bots; the folder and its files stay`);
    return true;
  }
  return false;
}
