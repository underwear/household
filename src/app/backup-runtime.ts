import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostHomeStorage } from "../infra/home-storage";
import type { MicrosandboxRuntime } from "../infra/microsandbox-runtime";
import type { BorrowedPin } from "../infra/microsandbox-paths";
import type { StorageRuntime } from "../infra/runtime";
import type { Paths } from "../infra/paths";
import type { BackupDeps } from "./backup";
import { microvmRuntime } from "./runtime-services";
import { homesRoot } from "./homes";

/** Backups use the same VM lifecycle and host home directories as the daemon. */
export function backupRuntime(paths: Paths, deps: {
  pets?: Pick<MicrosandboxRuntime, "machine" | "listMachines" | "pause" | "unpause" | "cancel"> & Partial<Pick<MicrosandboxRuntime, "mountedShares">>;
  homes?: StorageRuntime & { cancel(): void };
  /** A running daemon's pin (`askDaemonMicrosandbox`): its msb storage, not a snapshot of this command's own. */
  pinned?: BorrowedPin;
  /**
   * An import's: nothing written in the state dir before the import has checked everything. Its own msb pin goes in a
   * folder of its own that `close` removes, and it chooses no gateway ports (`microvmRuntime`'s `outside`).
   */
  outside?: boolean;
} = {}): BackupDeps["runtime"] & { cancel(): void; close(): void } {
  const pinDir = deps.outside && !deps.pets && !deps.pinned ? mkdtempSync(join(tmpdir(), "household-msb-pin-")) : undefined;
  const close = () => { if (pinDir) rmSync(pinDir, { recursive: true, force: true }); };
  let pets: Pick<MicrosandboxRuntime, "machine" | "listMachines" | "pause" | "unpause" | "cancel"> & Partial<Pick<MicrosandboxRuntime, "mountedShares">>;
  try { pets = deps.pets ?? microvmRuntime(paths, deps.pinned, {}, pinDir ? { pinDir } : undefined); } catch (error) { close(); throw error; }
  const homes = deps.homes ?? new HostHomeStorage(homesRoot(paths));
  return {
    close,
    container: pets.machine.bind(pets),
    // By the VMs' own lifecycle, as `container`: a VM whose main job is over may still run and write a home.
    listContainers: pets.listMachines.bind(pets),
    ...(pets.mountedShares ? { mountedShares: pets.mountedShares.bind(pets) } : {}),
    pause: pets.pause.bind(pets),
    unpause: pets.unpause.bind(pets),
    volumeHasFiles: homes.volumeHasFiles.bind(homes),
    saveVolume: homes.saveVolume.bind(homes),
    loadVolume: homes.loadVolume.bind(homes),
    cancel: () => { pets.cancel(); homes.cancel(); },
  };
}
