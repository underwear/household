import { editOrRoute, type EditPlan } from "../src/app/config-writes";
import type { ConfigStore } from "../src/infra/config-store";
import type { Paths } from "../src/infra/paths";

/**
 * How a test's `house` command changes the config: as the CLI does (the daemon's lock first, then the running Household
 * or here), through the test's own store (ungated).
 */
export const editVia = (paths: Pick<Paths, "stateDir" | "socket" | "configFile">, config: ConfigStore) =>
  <T>(plan: EditPlan<T>) => editOrRoute({ paths, store: () => config }, plan);
