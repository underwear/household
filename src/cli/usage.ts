import { HouseholdError } from "../core/errors";

/**
 * A command line that is no command: an argument or option missing, unknown or wrong. The CLI prints the message
 * and a line naming the `--help` to read (the command's own, when it has one), and exits 2; never the whole usage.
 */
export class UsageError extends HouseholdError {}

/** The word a command's lines start with in the usage, for the words that name it otherwise (the code's, old forms). */
const WORDS: Record<string, string> = {
  pet: "bot", house: "workspace", scouts: "scout", capabilities: "capability",
  create: "workspace", allow: "workspace", disallow: "workspace", show: "workspace", delete: "workspace", revoke: "workspace",
};

export const commandWord = (command: string): string => WORDS[command] ?? command;

/**
 * A command's own usage: the entries of `commands` (an entry is a line `  house <word> …` and the lines under it
 * indented further) for `command`'s word; undefined when no entry has it.
 */
export function commandUsage(commands: string, command: string | undefined): string | undefined {
  if (!command) return undefined;
  const word = commandWord(command);
  const lines: string[] = [];
  let mine = false;
  for (const line of commands.split("\n")) {
    const entry = /^ {2}house (\S+)/.exec(line);
    if (entry) mine = entry[1] === word;
    else if (!/^ {3}/.test(line)) mine = false; // an entry's own lines are indented further
    if (mine) lines.push(line);
  }
  return lines.length > 0 ? `usage:\n${lines.join("\n")}` : undefined;
}

/** The verbs of `word`'s entries in `usage` (`house bot add|set …` → add, set): the only arguments said back. */
function verbsOf(usage: string, word: string): Set<string> {
  const verbs = new Set<string>();
  for (const line of usage.split("\n")) {
    const entry = /^ {2}house (\S+) (\S+)/.exec(line);
    if (entry?.[1] === word) for (const verb of entry[2]!.split("|")) if (/^[a-z][a-z-]*$/.test(verb)) verbs.add(verb);
  }
  return verbs;
}

/**
 * `house <command> <verb> …` that matched none of its forms. Only the command, and its verb when it is one of those
 * `usage` lists, are said back: anything else typed may be a value meant for an option, or a secret.
 */
export function noSuchForm(command: string, args: readonly string[], usage: string): UsageError {
  const verb = args[0] !== undefined && verbsOf(usage, command).has(args[0]) ? ` ${args[0]}` : "";
  return new UsageError(`unknown command or missing arguments: house ${command}${verb}${args.length > (verb ? 1 : 0) ? " …" : ""}`);
}

/** A command name said back in "unknown command": only one shaped like a word, never anything else typed. */
export const spokenCommand = (command: string): string => (/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(command) ? `'${command}'` : "(not a command's name)");

/**
 * What the option parser refused, as one fixed line: the option by its own name (one of `options`, or the unknown one
 * when it is shaped like an option's name), never the value given.
 */
export function optionError(error: unknown, options: Readonly<Record<string, { type: string; short?: string }>>): UsageError {
  const { code, message } = error as { code?: string; message?: string };
  const text = message ?? "";
  if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
    const name = /^Unknown option '([^']*)'/.exec(text)?.[1] ?? "";
    return new UsageError(/^--?[a-z][a-z-]{0,23}$/.test(name) ? `unknown option ${name}` : "an unknown option");
  }
  if (code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
    const given = /^Option '(?:-[A-Za-z], )?(--?[A-Za-z][\w-]*)/.exec(text)?.[1] ?? "";
    const long = Object.entries(options).find(([long, { short }]) => given === `--${long}` || given === `-${short}`)?.[0];
    if (!long) return new UsageError("an option was given a value it does not take, or none");
    if (/argument missing/.test(text)) return new UsageError(`--${long} needs a value`);
    if (/ambiguous/.test(text)) return new UsageError(`--${long} needs a value (one starting with a dash: --${long}=<value>)`);
    if (/does not take an argument/.test(text)) return new UsageError(`--${long} takes no value`);
    return new UsageError(`--${long}: not a value it takes`);
  }
  return new UsageError("the options could not be read");
}
