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
  pets?: Pick<MicrosandboxRuntime, "machine" | "pause" | "unpause" | "cancel">;
  homes?: StorageRuntime & { cancel(): void };
  /** A running daemon's pin (`askDaemonMicrosandbox`): its msb storage, not a snapshot of this command's own. */
  pinned?: BorrowedPin;
} = {}): BackupDeps["runtime"] & { cancel(): void } {
  const pets = deps.pets ?? microvmRuntime(paths, deps.pinned);
  const homes = deps.homes ?? new HostHomeStorage(homesRoot(paths));
  return {
    container: pets.machine.bind(pets),
    pause: pets.pause.bind(pets),
    unpause: pets.unpause.bind(pets),
    volumeHasFiles: homes.volumeHasFiles.bind(homes),
    saveVolume: homes.saveVolume.bind(homes),
    loadVolume: homes.loadVolume.bind(homes),
    cancel: () => { pets.cancel(); homes.cancel(); },
  };
}
