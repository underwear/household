/** Public CLI vocabulary, normalized to the existing config/control contract. */
const FLAGS: Record<string, string> = {
  harness: "agent", bot: "pet", bots: "pets", workspace: "house", workspaces: "houses",
};

/** The options `house` takes, as `parseArgs` reads them: which take a value, and their one-letter forms. */
export type CliOptions = Readonly<Record<string, { readonly type: "string" | "boolean"; readonly short?: string }>>;

/** The arguments as the option parser takes them, and which of them `cliArgs` marked as operands (by index). */
export interface CliArgs { args: string[]; marked: ReadonlySet<number> }

/** What marks an operand `cliArgs` kept from being read as an option; only the arguments it marked lose it (`operands`). */
const OPERAND = "\uE000";
/** A negative whole number (a group's chat id): read as a value or an operand, never as options. */
const NEGATIVE = /^-\d+$/;

/**
 * The arguments with the users' words for options mapped to the contract's (`--harness` is `--agent`), and a negative
 * whole number read as what it is:
 * - after a long option that takes a value (`options`), its value (`--home -100…` as `--home=-100…`);
 * - where an operand goes, an operand (`house channel rm work -100…`), marked so the parser never reads it as options;
 * - after a one-letter option that takes a value (`-n -3`, `-fn -5`), as the parser reads it (its own message), never
 *   marked: no mark reaches an option's value.
 * Past `--` everything is as given.
 */
export function cliArgs(argv: readonly string[], options: CliOptions): CliArgs {
  const shorts = new Map(Object.values(options).flatMap((option) => (option.short ? [[option.short, option] as const] : [])));
  let positional = false;
  let value = false;
  const args: string[] = [];
  const marked = new Set<number>();
  for (const arg of argv) {
    if (positional) { args.push(arg); continue; }
    if (value) {
      value = false;
      const option = args[args.length - 1]!;
      if (NEGATIVE.test(arg) && option.startsWith("--")) args[args.length - 1] = `${option}=${arg}`;
      else args.push(arg);
      continue;
    }
    if (arg === "--") { positional = true; args.push(arg); continue; }
    if (NEGATIVE.test(arg)) { marked.add(args.length); args.push(`${OPERAND}${arg}`); continue; }
    const long = /^--([^=]+)(=.*)?$/.exec(arg);
    if (long) {
      const name = FLAGS[long[1]!] ?? long[1]!;
      // Every option but a boolean one consumes its next token, even when it starts with --.
      if (long[2] === undefined && options[name]?.type !== "boolean") value = true;
      args.push(FLAGS[long[1]!] ? `--${name}${long[2] ?? ""}` : arg);
      continue;
    }
    // A group of one-letter options (`-fn`): the last one takes the next token when it takes a value.
    if (/^-[A-Za-z]+$/.test(arg) && shorts.get(arg.at(-1)!)?.type === "string") value = true;
    args.push(arg);
  }
  return { args, marked };
}

/** `cliArgs`' arguments alone (the parser's input). */
export const normalizeCliArgs = (argv: readonly string[], options: CliOptions): string[] => cliArgs(argv, options).args;

/** The operands as given: the parser's positional tokens in order, those `cliArgs` marked with their mark taken off. */
export function operands(cli: CliArgs, tokens: readonly { kind: string; index?: number; value?: string }[]): string[] {
  return tokens.flatMap((token) => (token.kind === "positional" && token.value !== undefined ? [cli.marked.has(token.index!) ? token.value.slice(OPERAND.length) : token.value] : []));
}

export function normalizeCommand(command: string | undefined, args: string[]): { command: string | undefined; args: string[] } {
  if (command === "bot") return { command: "pet", args };
  if ((command === "workspace" || command === "house") && ["create", "add", "show", "delete", "rm", "allow", "disallow", "revoke"].includes(args[0] ?? "")) {
    const [verb, ...rest] = args;
    return { command: verb === "add" ? "create" : verb === "rm" ? "delete" : verb, args: rest };
  }
  return { command, args };
}
