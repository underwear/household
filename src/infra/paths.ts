import { homedir } from "node:os";
import { join } from "node:path";
import { HouseholdError } from "../core/errors";

export interface Paths {
  configFile: string;
  stateDir: string;
  socket: string;
  eventLog: string;
  /** SQLite: messages to pets, channel state. */
  database: string;
  /** The values of the keys the pets run on (and the agent API's secret), mounted read-only into the gateway. */
  gatewaySecretsDir: string;
  /** Household's CA and interception certificates. The CA key never leaves this dir. */
  tlsDir: string;
}

/**
 * A folder from the environment: the default when the variable is not set. Set but empty is refused, never taken as
 * unset: a scratch run whose folder came out empty would otherwise work on the real Household.
 */
function dirFrom(env: Record<string, string | undefined>, name: string, fallback: string): string {
  const value = env[name];
  if (value === undefined) return fallback;
  if (!value.trim()) throw new HouseholdError(`${name} is set but empty: set it to a folder, or unset it for the default`);
  return value;
}

export function resolvePaths(env: Record<string, string | undefined> = process.env): Paths {
  const configDir = dirFrom(env, "HOUSEHOLD_CONFIG_DIR", join(homedir(), ".config", "household"));
  const stateDir = dirFrom(env, "HOUSEHOLD_STATE_DIR", join(homedir(), ".local", "state", "household"));
  return {
    configFile: join(configDir, "household.yaml"),
    stateDir,
    socket: join(stateDir, "household.sock"),
    eventLog: join(stateDir, "events.jsonl"),
    database: join(stateDir, "household.db"),
    gatewaySecretsDir: join(stateDir, "gateway-secrets"),
    tlsDir: join(stateDir, "tls"),
  };
}
