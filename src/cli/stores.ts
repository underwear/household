import { DENY_WRITES } from "../app/config-writes";
import { householdConfig } from "../app/kinds";
import type { ChannelKinds } from "../core/channels";
import type { Household } from "../core/household";
import type { ConfigStore } from "../infra/config-store";

/**
 * The `house` process's own store of household.yaml: for reading only. Its every edit is refused before anything of it
 * runs (`DENY_WRITES`): a change goes through `editOrRoute` (the daemon's lock first), with a store made inside its scope.
 */
export function readingStore(configFile: string, check: (household: Household) => string[], kinds: () => ChannelKinds, prepare?: () => Promise<unknown>): ConfigStore {
  return householdConfig(configFile, check, undefined, kinds, prepare, DENY_WRITES);
}
