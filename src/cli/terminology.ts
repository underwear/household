/** Public CLI vocabulary, normalized to the existing config/control contract. */
const FLAGS: Record<string, string> = {
  harness: "agent", bot: "pet", bots: "pets", workspace: "house", workspaces: "houses",
};

export function normalizeCliArgs(argv: string[]): string[] {
  let positional = false;
  let value = false;
  const out: string[] = [];
  for (const arg of argv) {
    if (positional) { out.push(arg); continue; }
    if (value) {
      value = false;
      // A negative number given to a long option (`--home -1001234567890`, a Telegram group's chat): its value, as if
      // written `--home=-100…`.
      const option = out[out.length - 1]!;
      if (NEGATIVE.test(arg) && option.startsWith("--")) out[out.length - 1] = `${option}=${arg}`;
      else out.push(arg);
      continue;
    }
    if (arg === "--") { positional = true; out.push(arg); continue; }
    // A negative number where an operand goes (`house channel rm work -1001234567890`): an operand, never an option.
    if (NEGATIVE.test(arg)) { out.push(`${OPERAND}${arg}`); continue; }
    const match = /^--([^=]+)(=.*)?$/.exec(arg);
    // Every option except these booleans consumes its next token, even when it starts with --.
    const booleans = ["help", "version", "force", "local", "no-open", "now", "deleted", "follow", "problems", "json", "wait", "link", "yes", "guest", "owner"];
    if (match && match[2] === undefined && !booleans.includes(match[1]!)) value = true;
    if (["-n"].includes(arg)) value = true;
    out.push(match && FLAGS[match[1]!] ? `--${FLAGS[match[1]!]}${match[2] ?? ""}` : arg);
  }
  return out;
}

/** A negative whole number (a group's chat id): read as a value or an operand, never as options. */
const NEGATIVE = /^-\d+$/;
/** What marks an operand `normalizeCliArgs` kept from being read as an option; `operand` takes it off again. */
const OPERAND = "\uE000";

/** An operand as given (`normalizeCliArgs` marked a negative number so the option parser takes it as one). */
export const operand = (arg: string): string => (arg.startsWith(OPERAND) ? arg.slice(OPERAND.length) : arg);

export function normalizeCommand(command: string | undefined, args: string[]): { command: string | undefined; args: string[] } {
  if (command === "bot") return { command: "pet", args };
  if ((command === "workspace" || command === "house") && ["create", "add", "show", "delete", "rm", "allow", "disallow", "revoke"].includes(args[0] ?? "")) {
    const [verb, ...rest] = args;
    return { command: verb === "add" ? "create" : verb === "rm" ? "delete" : verb, args: rest };
  }
  return { command, args };
}
