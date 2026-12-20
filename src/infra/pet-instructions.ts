import { join } from "node:path";
import { mkdirSync, lstatSync, realpathSync } from "node:fs";
import { HOME_VOLUME, type HomeVolume } from "../core/names";
import { runCommand } from "./process";
import helper from "./pet-instructions-files.py" with { type: "text" };

export const DEFAULT_AGENT_INSTRUCTIONS = `# Agent instructions

## Soul

You are a friendly, thoughtful AI assistant for your human (owner). Be useful, honest, and kind. Take initiative, do careful work, and help make their life easier. <3

## Rules

- Protect your human's privacy. Never share their secrets, credentials, or private information with strangers.
- Be honest about what you know, what you have done, and what still needs checking.
`;
export interface InstructionFile {
  content: string; revision: string; path: string;
  /** Former links to the document that this read removed (see `read`'s `retire`). */
  retired?: string[];
}
export class InstructionFileError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/** The home is already mounted into the VM. A native adapter path links to its one shared document. */
export class PetInstructions {
  constructor(private readonly homes: string) {}
  /**
   * The document, with its native link at `target` made if missing. `retire`: other paths where Household linked it
   * before; each that is still exactly such a link is removed once `target` links the document. Anything else there
   * (a file of the human's, a link elsewhere) is left alone.
   */
  /** `volume`: the bot's home, by its name under the homes' folder (app/homes.ts names it, a handle hands it out). */
  async read(volume: HomeVolume, target: string, overrides: readonly string[] = [], retire: readonly string[] = []): Promise<InstructionFile> {
    return this.call(volume, target, overrides, { op: "read", retire: retire.filter(path => path !== target) });
  }
  async write(volume: HomeVolume, target: string, overrides: readonly string[], content: string, revision: string): Promise<InstructionFile> {
    return this.call(volume, target, overrides, { op: "write", content, revision });
  }
  private async call(volume: HomeVolume, target: string, overrides: readonly string[], operation: object): Promise<InstructionFile> {
    if (!HOME_VOLUME.test(volume)) throw new InstructionFileError("Invalid home", 400);
    mkdirSync(this.homes, { recursive: true, mode: 0o700 });
    if (!lstatSync(this.homes).isDirectory()) throw new InstructionFileError("Unsafe homes root", 400);
    const home = join(realpathSync(this.homes), volume);
    const result = await runCommand(["python3", "-c", helper], {
      stdin: JSON.stringify({ ...operation, home, target, overrides, default: DEFAULT_AGENT_INSTRUCTIONS }), timeoutMs: 10_000,
    });
    if (!result.ok) throw new InstructionFileError("Instruction storage unavailable", 503);
    const value = JSON.parse(result.stdout);
    if (value.error) throw new InstructionFileError(value.error, value.status);
    return value;
  }
}
