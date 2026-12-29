import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

/**
 * Whether this is a compiled house (`bun build --compile`, a release archive), not `bun src/cli/main.ts` in a
 * checkout: its sources then live in Bun's virtual filesystem.
 */
export const COMPILED = import.meta.url.startsWith("file:///$bunfs/");

/**
 * A release archive, unpacked: `bin/house` (this binary; process.execPath is its real path, links resolved), `msb/`
 * (microsandbox as its release ships it), `share/builtin-skills`, `share/web`. Only for a compiled house. It carries no
 * Codex since P6.4: ChatGPT sign-ins and their renewals run Codex in throwaway VMs of the Codex image.
 */
export const releaseBin = () => dirname(process.execPath);
export const releaseShare = () => join(releaseBin(), "..", "share");

/** Where install.sh puts Household: `releases/<tag>`, `current` (a link to one), `bin/house` (`HOUSEHOLD_HOME`). */
export const householdHome = (env: Record<string, string | undefined> = process.env) => env.HOUSEHOLD_HOME || join(homedir(), ".household");

/**
 * The installed `house` install.sh links to the current release (`<install home>/bin/house`, where `releases/<tag>/bin/house`
 * is this binary): what a login service runs, so an update changes nothing in it. None for a checkout, or a binary
 * install.sh didn't put there.
 */
export function installedHouse(execPath: string = process.execPath, compiled = COMPILED): string | undefined {
  if (!compiled) return undefined;
  const releases = dirname(dirname(dirname(execPath)));
  const link = join(dirname(releases), "bin", "house");
  return basename(releases) === "releases" && existsSync(link) ? link : undefined;
}

/**
 * What names the microsandbox CLI: `HOUSEHOLD_MSB`, a compiled house's own (its release's `msb/`), when it is there;
 * else the bare name `msb`. Only `resolveMsbExecutable` (infra/microsandbox-paths.ts) reads it: everything that runs
 * or locates msb goes through that resolver, which never takes one from a folder shared with a bot
 * (test/infra/msb-launch.test.ts holds the code to that).
 */
export function msbCandidate(env: Record<string, string | undefined> = process.env): string {
  if (env.HOUSEHOLD_MSB) return env.HOUSEHOLD_MSB;
  const own = join(releaseBin(), "..", "msb", "msb");
  return COMPILED && existsSync(own) ? own : "msb";
}
